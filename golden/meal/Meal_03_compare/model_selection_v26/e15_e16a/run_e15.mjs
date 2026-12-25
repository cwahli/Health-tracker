#!/usr/bin/env node
/**
 * E15 — Aspect-preserving tight packed grid (all 26 frames, 184 GT items,
 * max 6 crops/grid, 0% padding, 28px header above each crop, 12px dark gutter,
 * long edge <=1280px, JPEG q88), 1 warm-up discarded + 1 full pass,
 * deepseek-v4.1-flash-1214 only, concurrency 3.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  LOCK_SHA, MANIFEST_PATH, IMAGES_DIR, GRID_DIR, OUT_DIR, WT,
  loadManifest, sharp, call1214, parseJsonObject, sleep, extractTightCrop, buildPackedGrid, providerConfig,
} from './e15_lib.mjs';

const CONCURRENCY = Math.max(1, Number(process.env.BENCH_CONCURRENCY || 3));
const OUT_SUFFIX = process.env.BENCH_OUT_SUFFIX || '';
const PROVIDER = providerConfig();

const SYSTEM = [
  'You are a Vision Scout identifying distinct packaged food/beverage products in numbered crop cells.',
  'EVALUATION ONLY (NON-ADDITIVE): candidate identities only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
].join('\n');

const USER = [
  'You receive ONE grid image containing up to 6 tightly cropped numbered cells (#1..#N).',
  'Each cell has a high-contrast header bar with its cell number ABOVE the crop. The crops do NOT overlap.',
  'Inspect EACH numbered cell INDEPENDENTLY and identify the packaged food/beverage product shown in that cell from its packaging/appearance.',
  'Never repeat or copy a neighbour\'s label; each cell is a different product. If a cell is blank, omit it.',
  'Return ONLY valid JSON: {"items":[{"cell":1,"name":"<specific product name>"},...]}.',
  'No bounding boxes, no ranks, no nutrients, no commentary.',
].join('\n');

function parseGridResponse(raw) {
  const obj = parseJsonObject(raw);
  const items = Array.isArray(obj.items) ? obj.items : [];
  const byCell = {};
  for (const it of items) {
    const cell = Number(it?.cell ?? it?.index);
    const name = String(it?.name ?? it?.label ?? '').trim();
    if (Number.isFinite(cell) && name && !(cell in byCell)) byCell[cell] = name;
  }
  return byCell;
}

async function main() {
  const t0 = Date.now();
  const manifest = loadManifest();
  fs.mkdirSync(GRID_DIR, { recursive: true });

  // Build batches of <=6 per frame.
  const grids = [];
  for (const im of manifest.images) {
    if (!im.items.length) continue;
    const framePath = path.join(IMAGES_DIR, im.image_filename);
    const meta = await sharp(framePath).metadata();
    const sorted = [...im.items].sort((a, b) => a.item_no - b.item_no);
    let batchNo = 0;
    for (let i = 0; i < sorted.length; i += 6) {
      batchNo += 1;
      const batch = sorted.slice(i, i + 6);
      const gridItems = [];
      for (const it of batch) {
        const c = await extractTightCrop(framePath, it.box_2d, meta);
        gridItems.push({ item_no: it.item_no, label: it.food_name, cropBuf: c.buf, cropW: c.width, cropH: c.height, native_crop_px: [c.left, c.top, c.width, c.height] });
      }
      const packed = await buildPackedGrid(gridItems, { maxLongEdge: 1280, targetRowH: 400 });
      const gridId = `${im.image_id}_g${batchNo}`;
      const jpgPath = path.join(GRID_DIR, `${gridId}.jpg`);
      fs.writeFileSync(jpgPath, packed.jpeg);
      grids.push({
        gridId, frameId: im.image_id, batch: batchNo, cells: packed.cells.map((c) => ({
          cell: c.cell, item_no: c.item_no, food_name: batch.find((b) => b.item_no === c.item_no).food_name,
          cell_px: { x: c.x, y: c.y, w: c.w, h: c.h, header_h: c.header_h, crop_w: c.crop_w, crop_h: c.crop_h },
        })),
        width: packed.width, height: packed.height, layout: packed.layout,
        jpgPath, jpegBytes: packed.jpeg.length,
        b64: packed.jpeg.toString('base64'),
      });
    }
  }
  console.log(`built ${grids.length} grids for ${manifest.images.filter((im) => im.items.length).length} non-empty frames`);

  const promptMeta = { system: SYSTEM, user: USER };
  const callGrid = async (grid) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const r = await call1214({ system: SYSTEM, user: USER, imageB64: grid.b64, maxTokens: 8192 });
        let byCell = {}, valid = false, err = null;
        try { byCell = parseGridResponse(r.raw); valid = true; } catch (e) { err = String(e.message); }
        const rec = {
          gridId: grid.gridId, frameId: grid.frameId, cell_count: grid.cells.length,
          cells: grid.cells.map((c) => ({ cell: c.cell, item_no: c.item_no })),
          labels_by_cell: byCell, valid_json: valid, parse_error: err,
          raw: String(r.raw || '').slice(0, 8000),
          latency_ms: r.totalMs, ttft_ms: r.ttftMs, output_tokens: r.outputTokens,
          http_status: r.httpStatus, provider: r.provider, served_model: r.servedModel || null, error: null,
        };
        if (valid) return rec;
        if (attempt === 3) return rec;
      } catch (e) {
        if (attempt === 3) {
          return {
            gridId: grid.gridId, frameId: grid.frameId, cell_count: grid.cells.length,
            cells: grid.cells.map((c) => ({ cell: c.cell, item_no: c.item_no })),
            labels_by_cell: {}, valid_json: false, parse_error: null, raw: '',
            latency_ms: 0, ttft_ms: null, output_tokens: null, http_status: e.status || 0,
            error: String(e.message || e).slice(0, 300),
          };
        }
        const retryable = !e.status || e.status === 429 || e.status >= 500;
        if (!retryable) {
          return {
            gridId: grid.gridId, frameId: grid.frameId, cell_count: grid.cells.length,
            cells: grid.cells.map((c) => ({ cell: c.cell, item_no: c.item_no })),
            labels_by_cell: {}, valid_json: false, parse_error: null, raw: '',
            latency_ms: 0, ttft_ms: null, output_tokens: null, http_status: e.status || 0,
            error: String(e.message || e).slice(0, 300),
          };
        }
        await sleep(800 * (attempt + 1));
      }
    }
  };

  // 1 discarded warm-up
  const warmup = await callGrid(grids[0]);
  console.log(`warm-up ${warmup.gridId} json=${warmup.valid_json} ${warmup.latency_ms}ms (discarded)`);

  // 1 full pass, concurrency BENCH_CONCURRENCY (default 3)
  const results = new Array(grids.length);
  let idx = 0;
  let doneCount = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (true) {
      const my = idx++;
      if (my >= grids.length) return;
      const grid = grids[my];
      const rec = await callGrid(grid);
      results[my] = rec;
      doneCount += 1;
      console.log(`grid ${doneCount}/${grids.length} ${rec.gridId} cells=${rec.cell_count} json=${rec.valid_json} ${rec.latency_ms}ms${rec.error ? ' ERR' : ''}`);
    }
  }));

  const out = {
    benchmark_sha256: LOCK_SHA,
    experiment: 'E15',
    model: 'deepseek-v4.1-flash-1214',
    provider: PROVIDER.provider,
    requested_model: PROVIDER.model,
    input_spec: 'tight native crops 0% padding from /var/tmp/benchmark-v26/images, <=6 crops/grid, aspect-preserving 2-row shelf layout target row height 400px, 28px high-contrast header ABOVE each crop labelled #1..#N, 12px dark gutter, canvas long edge <=1280px, JPEG q88',
    prompt: promptMeta,
    repeat: 1,
    warmup_discarded: { gridId: warmup.gridId, valid_json: warmup.valid_json, latency_ms: warmup.latency_ms, ttft_ms: warmup.ttft_ms, raw: warmup.raw, error: warmup.error },
    concurrency: CONCURRENCY,
    wall_ms: Date.now() - t0,
    call_wall_ms: Date.now() - t0,
    grid_count: grids.length,
    grids: grids.map(({ b64, ...rest }) => rest),
    calls: results,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'e15_grids.json'), JSON.stringify({
    benchmark_sha256: LOCK_SHA,
    grid_dir: GRID_DIR,
    grids: grids.map(({ b64, ...rest }) => rest),
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT_DIR, `e15_raw${OUT_SUFFIX}.json`), JSON.stringify(out, null, 2) + '\n');
  console.log('E15 DONE', OUT_SUFFIX || '(default)', 'provider', PROVIDER.provider, 'walls', out.wall_ms, 'ms calls', results.length, 'valid', results.filter((r) => r.valid_json).length);
}

main().catch((e) => { console.error(e); process.exit(1); });
