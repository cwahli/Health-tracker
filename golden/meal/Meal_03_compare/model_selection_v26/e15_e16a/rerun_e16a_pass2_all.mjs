#!/usr/bin/env node
/**
 * E16a Pass-2 re-run on ALL deduped Pass-1 boxes (no 12-box cap).
 * Reuses e16a_raw.json Pass-1 outputs, splits all deduped boxes into as many
 * E15 packed grids (<=6 crops) as needed, runs Pass-2 calls in parallel.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  LOCK_SHA, IMAGES_DIR, GRID_DIR, OUT_DIR,
  loadManifest, sharp, call1214, parseJsonObject, sleep, clampBox, iou,
  extractTightCrop, buildPackedGrid,
} from './e15_lib.mjs';

const CONCURRENCY = 3;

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
function dedupeBoxes(boxes, iouThr = 0.6) {
  const kept = [];
  for (const b of boxes) if (!kept.some((k) => iou(k.box_2d, b.box_2d) > iouThr)) kept.push(b);
  return kept;
}

async function main() {
  const t0 = Date.now();
  const rawPath = path.join(OUT_DIR, 'e16a_raw.json');
  const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
  const manifest = loadManifest();
  const p2Dir = path.join(GRID_DIR, 'e16a_allp2');
  fs.mkdirSync(p2Dir, { recursive: true });
  const P2_SYSTEM = raw.prompts.pass2.system;
  const P2_USER = raw.prompts.pass2.user;

  const grids = [];
  const frameState = new Map();
  for (const fr of raw.results) {
    const im = manifest.images.find((x) => x.image_id === fr.frameId);
    const framePath = path.join(IMAGES_DIR, im.image_filename);
    const meta = await sharp(framePath).metadata();
    const deduped = dedupeBoxes(fr.pass1.raw_items || [], 0.6);
    const labelsByBox = {};
    frameState.set(fr.frameId, { fr, deduped, labelsByBox, grids: [], newCalls: [] });
    if (!deduped.length) continue;
    let gridNo = 0;
    for (let i = 0; i < deduped.length; i += 6) {
      gridNo += 1;
      const batch = deduped.slice(i, i + 6);
      const gridItems = [];
      for (const b of batch) {
        const c = await extractTightCrop(framePath, b.box_2d, meta);
        gridItems.push({ item_no: b.id, label: b.label, cropBuf: c.buf, cropW: c.width, cropH: c.height, native_crop_px: [c.left, c.top, c.width, c.height] });
      }
      const packed = await buildPackedGrid(gridItems, { maxLongEdge: 1280, targetRowH: 400 });
      const gridId = `${fr.frameId}_allp2_g${gridNo}`;
      const jpgPath = path.join(p2Dir, `${gridId}.jpg`);
      fs.writeFileSync(jpgPath, packed.jpeg);
      const g = { gridId, gridNo, frameId: fr.frameId, batch: batch.map((b) => b.id), cells: packed.cells, width: packed.width, height: packed.height, layout: packed.layout, b64: packed.jpeg.toString('base64'), jpgPath };
      grids.push(g);
      frameState.get(fr.frameId).grids.push(g);
    }
  }
  console.log(`built ${grids.length} Pass-2 grids for all ${raw.results.reduce((s, r) => s + frameState.get(r.frameId).deduped.length, 0)} deduped Pass-1 boxes`);

  const callGrid = async (grid) => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        const r = await call1214({ system: P2_SYSTEM, user: P2_USER, imageB64: grid.b64, maxTokens: 8192 });
        let byCell = {}, valid = false, err = null;
        try { byCell = parseP2(r.raw); valid = true; } catch (e) { err = String(e.message); }
        const rec = {
          gridId: grid.gridId, frameId: grid.frameId, batch: grid.batch,
          cells: grid.cells.map((c) => ({ cell: c.cell, box_id: c.item_no })),
          width: grid.width, height: grid.height, layout: grid.layout,
          labels_by_cell: Object.fromEntries(Object.entries(byCell).map(([c, v]) => [c, { name: v.name, is_food: v.is_food }])),
          valid_json: valid, parse_error: err,
          raw: String(r.raw || '').slice(0, 8000),
          latency_ms: r.totalMs, ttft_ms: r.ttftMs, output_tokens: r.outputTokens ?? null,
          http_status: r.httpStatus ?? 200, error: null,
        };
        if (valid || attempt === 7) return rec;
      } catch (e) {
        const retryable = !e.status || e.status === 429 || e.status >= 500;
        if (attempt === 7 || !retryable) {
          return {
            gridId: grid.gridId, frameId: grid.frameId, batch: grid.batch,
            cells: grid.cells.map((c) => ({ cell: c.cell, box_id: c.item_no })),
            width: grid.width, height: grid.height, layout: grid.layout,
            labels_by_cell: {}, valid_json: false, parse_error: null, raw: '',
            latency_ms: 0, ttft_ms: null, output_tokens: null, http_status: e.status || 0,
            error: String(e.message || e).slice(0, 300),
          };
        }
        await sleep(1200 * (attempt + 1));
      }
    }
  };

  const callResults = new Array(grids.length);
  let idx = 0, done = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (true) {
      const my = idx++;
      if (my >= grids.length) return;
      const rec = await callGrid(grids[my]);
      callResults[my] = rec;
      done += 1;
      console.log(`pass2 ${done}/${grids.length} ${rec.gridId} boxes=${rec.batch.length} json=${rec.valid_json} ${rec.latency_ms}ms${rec.error ? ' ERR' : ''}`);
    }
  }));

  // Attach calls to frames
  for (const rec of callResults) {
    const st = frameState.get(rec.frameId);
    const cellToBox = new Map(rec.cells.map((c) => [c.cell, c.box_id]));
    for (const [cell, val] of Object.entries(rec.labels_by_cell || {})) {
      const boxId = cellToBox.get(Number(cell));
      if (boxId) st.labelsByBox[boxId] = { name: val.name, is_food: val.is_food, cell: Number(cell), gridId: rec.gridId };
    }
    st.newCalls.push(rec);
  }
  for (const st of frameState.values()) st.newCalls = st.newCalls || [];

  const results = raw.results.map((fr) => {
    const st = frameState.get(fr.frameId);
    const p2Calls = st.newCalls;
    const p2Ms = p2Calls.reduce((m, c) => Math.max(m, c.latency_ms || 0), 0);
    return {
      ...fr,
      pass1: {
        ...fr.pass1,
        items: st.deduped,
        deduped_box_count: st.deduped.length,
        dropped_over_12_cap: 0,
        original_capped_items: fr.pass1.items,
      },
      pass2: {
        grid_count: p2Calls.length,
        calls: p2Calls,
        labels_by_box: st.labelsByBox,
        latency_ms: p2Ms,
      },
      timing: { ...fr.timing, pass2_ms: p2Ms, total_ms: fr.timing.pass1_ms + p2Ms },
    };
  });

  const out = {
    ...raw,
    experiment: 'E16a-all-pass2',
    note: 'Pass-2 rerun on ALL deduped Pass-1 boxes (IoU>0.6 dedupe) with no 12-box cap; original Pass-1 calls reused from e16a_raw.json.',
    pass2_concurrency: CONCURRENCY,
    pass2_rerun_wall_ms: Date.now() - t0,
    pass2_grid_count: grids.length,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'e16a_raw_allp2.json'), JSON.stringify(out, null, 2) + '\n');
  console.log('E16a all-Pass2 DONE grids', grids.length, 'valid', callResults.filter((c) => c.valid_json).length, 'wall', out.pass2_rerun_wall_ms);
}

main().catch((e) => { console.error(e); process.exit(1); });
