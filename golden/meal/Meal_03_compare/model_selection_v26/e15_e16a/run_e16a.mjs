#!/usr/bin/env node
/**
 * E16a — Single full-frame 1024px lean Pass-1 grounding call (1214) ->
 * conditional E15 aspect-preserving packed-grid Pass-2 (<=6 tight native crops,
 * 0% padding) on the 10 Track-1 frames. Skip Pass-2 when Pass-1 returns 0 items.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  LOCK_SHA, IMAGES_DIR, GRID_DIR, OUT_DIR, TRACK1_FRAMES,
  loadManifest, sharp, call1214, parseJsonObject, sleep, clampBox, iou,
  extractTightCrop, buildPackedGrid, providerConfig,
} from './e15_lib.mjs';

const FRAME_CONCURRENCY = Math.max(1, Number(process.env.BENCH_FRAME_CONCURRENCY || 2));
const P2_CONCURRENCY = Math.max(0, Number(process.env.BENCH_P2_CONCURRENCY || 0));
const ALL_P2 = process.env.BENCH_ALL_P2 === '1';
const OUT_SUFFIX = process.env.BENCH_OUT_SUFFIX || '';
const PROVIDER = providerConfig();
let p2Active = 0;
const p2Waiters = [];
async function acquireP2() {
  if (P2_CONCURRENCY <= 0) return;
  if (p2Active < P2_CONCURRENCY) { p2Active += 1; return; }
  await new Promise((resolve) => p2Waiters.push(resolve));
  p2Active += 1;
}
function releaseP2() {
  if (P2_CONCURRENCY <= 0) return;
  p2Active -= 1;
  const next = p2Waiters.shift();
  if (next) next();
}

const P1_SYSTEM = [
  'You are a Vision Scout localizing distinct visible food/beverage products in one grocery/fridge frame.',
  'EVALUATION ONLY (NON-ADDITIVE): candidate boxes only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
].join('\n');
const P1_USER = [
  'Ground every distinct visible food/beverage product in this image with a tight box and a short coarse name.',
  'Collapse identical facings of the SAME product into ONE box (the frontmost facing).',
  'Skip fridge walls, shelves, appliances, empty/unlabelled containers and hands.',
  'If the scene is a menu/banner/table dishes/packaged shelf, set scene_type accordingly; on an empty scene set scene_type "empty" and return items:[].',
  'Return ONLY valid JSON: {"scene_type":"menu_or_banner|table_dishes|packaged_shelf|empty","items":[{"label":"<short coarse name>","box_2d":[y0,x0,y1,x1]}]}.',
  'box_2d is normalized 0-1000 RELATIVE TO THIS FULL FRAME (y vertical, x horizontal). No commentary, no nutrients, no ranking.',
].join('\n');

const P2_SYSTEM = [
  'You are a Vision Scout identifying products in numbered tightly cropped cells from a grocery/fridge frame.',
  'EVALUATION ONLY (NON-ADDITIVE): candidate identities only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
].join('\n');
const P2_USER = [
  'You receive ONE grid image containing up to 6 tightly cropped numbered cells (#1..#N) from the native frame.',
  'Each cell has a high-contrast header bar with its cell number ABOVE the crop; crops do NOT overlap.',
  'Inspect EACH numbered cell INDEPENDENTLY. Upgrade its coarse label to an exact SKU/product name from the packaging/appearance.',
  'If a cell is NOT a food/beverage product (fridge wall, shelf, appliance, empty/unlabelled container, hand), set "is_food": false and name "".',
  'Never repeat or copy a neighbour\'s label. Return ONLY valid JSON: {"items":[{"cell":1,"name":"<specific product name>","is_food":true},...]}.',
  'No bounding boxes, no ranks, no nutrients, no commentary.',
].join('\n');

function parseP1(raw) {
  const obj = parseJsonObject(raw);
  const scene = String(obj.scene_type || '').trim();
  const items = Array.isArray(obj.items) ? obj.items : [];
  return {
    scene_type: scene,
    items: items.map((it) => ({
      label: String(it?.label ?? it?.name ?? '').trim(),
      box_2d: clampBox(it?.box_2d ?? it?.box2d),
    })).filter((it) => it.box_2d),
  };
}
function parseP2(raw) {
  const obj = parseJsonObject(raw);
  const items = Array.isArray(obj.items) ? obj.items : [];
  const byCell = {};
  for (const it of items) {
    const cell = Number(it?.cell ?? it?.index);
    if (!Number.isFinite(cell) || cell in byCell) continue;
    const isFood = it?.is_food === false ? false : true;
    byCell[cell] = { name: String(it?.name ?? it?.label ?? '').trim(), is_food: isFood };
  }
  return byCell;
}

async function withRetry(fn, maxAttempts = 4) {
  let last;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try { return await fn(); } catch (e) {
      last = e;
      const retryable = !e.status || e.status === 429 || e.status >= 500;
      if (!retryable || attempt === maxAttempts - 1) throw e;
      await sleep(800 * (attempt + 1));
    }
  }
  throw last;
}

function dedupeBoxes(boxes, iouThr = 0.6) {
  const kept = [];
  for (const b of boxes) {
    if (!kept.some((k) => iou(k.box_2d, b.box_2d) > iouThr)) kept.push(b);
  }
  return kept;
}

async function main() {
  const t0 = Date.now();
  const manifest = loadManifest();
  const p2Dir = path.join(GRID_DIR, 'e16a');
  fs.mkdirSync(p2Dir, { recursive: true });

  const results = new Array(TRACK1_FRAMES.length);
  let nextIdx = 0;

  const processFrame = async (frameId) => {
    const tFrame0 = Date.now();
    const im = manifest.images.find((x) => x.image_id === frameId);
    const framePath = path.join(IMAGES_DIR, im.image_filename);
    const meta = await sharp(framePath).metadata();
    const frameJpeg = await sharp(framePath)
      .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 }).toBuffer();
    const frameMeta = await sharp(frameJpeg).metadata();

    // ---- Pass 1: one lean full-frame grounding call (retry invalid JSON like E15) ----
    const p1Started = Date.now();
    let p1Rec = null;
    let p1Attempts = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      p1Attempts = attempt + 1;
      try {
        const r = await call1214({ system: P1_SYSTEM, user: P1_USER, imageB64: frameJpeg.toString('base64'), maxTokens: 8192 });
        let parsed = { scene_type: '', items: [] }, valid = false, err = null;
        try { parsed = parseP1(r.raw); valid = true; } catch (e) { err = String(e.message); }
        p1Rec = { ...r, parsed, valid_json: valid, parse_error: err };
        if (valid) break;
        if (attempt < 2) await sleep(500);
      } catch (e) {
        const retryable = !e.status || e.status === 429 || e.status >= 500;
        if (attempt === 2 || !retryable) {
          p1Rec = { raw: '', ttftMs: null, totalMs: Math.round(Date.now() - p1Started), httpStatus: e.status || 0, outputTokens: null, parsed: { scene_type: '', items: [] }, valid_json: false, parse_error: null, error: String(e.message || e).slice(0, 300) };
          break;
        }
        await sleep(800 * (attempt + 1));
      }
    }
    const p1Ms = Date.now() - p1Started;
    const rawBoxes = p1Rec.parsed.items.map((it, i) => ({ id: `b${i + 1}`, label: it.label, box_2d: it.box_2d }));
    const deduped = dedupeBoxes(rawBoxes, 0.6);
    const capped = ALL_P2 ? deduped : deduped.slice(0, 12); // default: max 2 grids x 6 crops
    const pass1 = {
      frameId,
      frame_1024: { width: frameMeta.width, height: frameMeta.height },
      scene_type: p1Rec.parsed.scene_type,
      items: capped,
      raw_items: rawBoxes,
      raw_box_count: rawBoxes.length,
      deduped_box_count: deduped.length,
      dropped_over_12_cap: Math.max(0, deduped.length - capped.length),
      valid_json: p1Rec.valid_json,
      attempts: p1Attempts,
      parse_error: p1Rec.parse_error || null,
      raw: String(p1Rec.raw || '').slice(0, 20000),
      latency_ms: p1Ms,
      ttft_ms: p1Rec.ttftMs,
      output_tokens: p1Rec.outputTokens ?? null,
      http_status: p1Rec.httpStatus ?? 200,
      provider: p1Rec.provider || PROVIDER.provider, served_model: p1Rec.servedModel || null,
      error: p1Rec.error || null,
    };

    // ---- Pass 2: conditional E15 packed-grid calls (skip if 0 items) ----
    const p2Started = Date.now();
    const p2Calls = [];
    const p2LabelsByBox = {};
    if (capped.length > 0) {
      const grids = [];
      for (let i = 0; i < capped.length; i += 6) {
        const batch = capped.slice(i, i + 6);
        const gridItems = [];
        for (const b of batch) {
          const c = await extractTightCrop(framePath, b.box_2d, meta);
          gridItems.push({ item_no: b.id, label: b.label, cropBuf: c.buf, cropW: c.width, cropH: c.height, native_crop_px: [c.left, c.top, c.width, c.height] });
        }
        const packed = await buildPackedGrid(gridItems, { maxLongEdge: 1280, targetRowH: 400 });
        const gridNo = grids.length + 1;
        const gridId = `${frameId}_p2_g${gridNo}`;
        const jpgPath = path.join(p2Dir, `${gridId}.jpg`);
        fs.writeFileSync(jpgPath, packed.jpeg);
        grids.push({ gridId, gridNo, frameId, batch: batch.map((b) => b.id), cells: packed.cells, width: packed.width, height: packed.height, layout: packed.layout, b64: packed.jpeg.toString('base64'), jpgPath, jpegBytes: packed.jpeg.length });
      }
      await Promise.all(grids.map(async (grid) => {
        let rec = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await acquireP2();
            let r;
            try {
              r = await call1214({ system: P2_SYSTEM, user: P2_USER, imageB64: grid.b64, maxTokens: 8192 });
            } finally { releaseP2(); }
            let byCell = {}, valid = false, err = null;
            try { byCell = parseP2(r.raw); valid = true; } catch (e) { err = String(e.message); }
            rec = { ...r, byCell, valid_json: valid, parse_error: err };
            if (valid) break;
            if (attempt < 2) await sleep(500);
          } catch (e) {
            const retryable = !e.status || e.status === 429 || e.status >= 500;
            if (attempt === 2 || !retryable) {
              rec = { raw: '', ttftMs: null, totalMs: 0, httpStatus: e.status || 0, outputTokens: null, byCell: {}, valid_json: false, parse_error: null, error: String(e.message || e).slice(0, 300) };
              break;
            }
            await sleep(800 * (attempt + 1));
          }
        }
        const cellToBox = new Map(grid.cells.map((c) => [c.cell, c.item_no]));
        for (const [cell, val] of Object.entries(rec.byCell)) {
          const boxId = cellToBox.get(Number(cell));
          if (boxId) p2LabelsByBox[boxId] = { name: val.name, is_food: val.is_food, cell: Number(cell), gridId: grid.gridId };
        }
        p2Calls.push({
          gridId: grid.gridId, frameId, batch: grid.batch,
          cells: grid.cells.map((c) => ({ cell: c.cell, box_id: c.item_no })),
          width: grid.width, height: grid.height, layout: grid.layout,
          labels_by_cell: Object.fromEntries(Object.entries(rec.byCell).map(([c, v]) => [c, { name: v.name, is_food: v.is_food }])),
          valid_json: rec.valid_json, parse_error: rec.parse_error || null,
          raw: String(rec.raw || '').slice(0, 8000),
          latency_ms: rec.totalMs, ttft_ms: rec.ttftMs, output_tokens: rec.outputTokens ?? null,
          http_status: rec.httpStatus ?? 200,
          provider: rec.provider || PROVIDER.provider, served_model: rec.servedModel || null,
          error: rec.error || null,
        });
      }));
    }
    const p2Ms = Date.now() - p2Started;
    const totalMs = Date.now() - tFrame0;

    let jsonFileWritten = false;
    const rec = {
      frameId,
      gt_count: im.items.length,
      density_class: im.density_class,
      environment: im.environment,
      pass1: {
        scene_type: pass1.scene_type,
        items: pass1.items,
        raw_items: pass1.raw_items,
        raw_box_count: pass1.raw_box_count,
        deduped_box_count: pass1.deduped_box_count,
        dropped_over_12_cap: pass1.dropped_over_12_cap,
        valid_json: pass1.valid_json, attempts: pass1.attempts, parse_error: pass1.parse_error,
        raw: pass1.raw, latency_ms: pass1.latency_ms, ttft_ms: pass1.ttft_ms,
        output_tokens: pass1.output_tokens, http_status: pass1.http_status, error: pass1.error,
      },
      pass2: {
        grid_count: p2Calls.length,
        calls: p2Calls,
        labels_by_box: p2LabelsByBox,
        latency_ms: p2Ms,
      },
      timing: { pass1_ms: p1Ms, pass2_ms: p2Ms, total_ms: totalMs },
      file_written_marker: jsonFileWritten,
    };
    results[TRACK1_FRAMES.indexOf(frameId)] = rec;
    console.log(`frame ${frameId} p1boxes=${pass1.items.length} (raw ${pass1.raw_box_count}) scene=${pass1.scene_type} p2grids=${p2Calls.length} p1=${p1Ms}ms p2=${p2Ms}ms total=${totalMs}ms`);
    return rec;
  };

  await Promise.all(Array.from({ length: FRAME_CONCURRENCY }, async () => {
    while (true) {
      const my = nextIdx++;
      if (my >= TRACK1_FRAMES.length) return;
      await processFrame(TRACK1_FRAMES[my]);
    }
  }));

  const out = {
    benchmark_sha256: LOCK_SHA,
    experiment: 'E16a',
    model: 'deepseek-v4.1-flash-1214',
    provider: PROVIDER.provider,
    requested_model: PROVIDER.model,
    input_spec: `Pass-1: single full frame resized 1024px long edge JPEG q85, lean grounding-only schema (scene_type + label/box_2d), max_tokens 8192; Pass-2 conditional E15 aspect-preserving packed-grid calls per frame (<=6 tight native crops, 0% padding, header #cell, 12px gutter, 28px bar, long edge <=1280, q88) upgrading labels and dropping is_food:false${ALL_P2 ? '; ALL deduped Pass-1 boxes on rerun, no 12-box cap' : '; Pass-1 boxes deduped IoU>0.6 and capped to 12 (2 grids)'}`,
    prompts: { pass1: { system: P1_SYSTEM, user: P1_USER }, pass2: { system: P2_SYSTEM, user: P2_USER } },
    frames: TRACK1_FRAMES,
    concurrency: FRAME_CONCURRENCY,
    pass2_concurrency: P2_CONCURRENCY || null,
    wall_ms: Date.now() - t0,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, `e16a_raw${OUT_SUFFIX}.json`), JSON.stringify(out, null, 2) + '\n');
  console.log('E16a DONE', OUT_SUFFIX || '(default)', 'provider', PROVIDER.provider, 'wall', out.wall_ms, 'ms');
}

main().catch((e) => { console.error(e); process.exit(1); });
