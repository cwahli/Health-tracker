#!/usr/bin/env node
/**
 * E16c — Time-boxed Shelf Route: filtered YOLO11n SKU-110K boxes -> 3x3 grids
 * -> deepseek/deepseek-v4.1-flash-1214 on Vercel AI Gateway.
 *
 * Reuses e16b/det_raw_yolo11n_c005.json (zero YOLO rerun needed).
 * Zero production edits; locked v2.6 manifest verified untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, IMAGES_DIR, sharp, call1214, parseJsonObject, iou, buildGt, providerConfig,
} from '../e15_e16a/e15_lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = __dirname;
const DET_FILE = path.resolve(OUT_DIR, '../e16b/det_raw_yolo11n_c005.json');
const GRID_DIR = '/var/tmp/e16c_grids';
const FRAMES = ['BRD_01', 'BRD_04', 'BSC_03', 'BSC_04', 'FRZ_01', 'FRZ_04', 'FRG_11'];
const SUPER_FRAMES = FRAMES.filter((f) => f !== 'FRG_11');

const CONF_MIN = Number(process.env.E16C_CONF || '0.15');
const MIN_AREA = Number(process.env.E16C_MIN_AREA || '0.002');
const MAX_AREA = Number(process.env.E16C_MAX_AREA || '0.45');
const NMS_IOU = Number(process.env.E16C_NMS_IOU || '0.55');
const CAP_K = Number(process.env.E16C_CAP_K || '30');
const CONCURRENCY = Math.max(1, Number(process.env.E16C_CONCURRENCY || '3'));
const YOLO_MEDIAN_MS = 104.0;

// Force Vercel unless overridden
process.env.BENCH_PROVIDER = process.env.BENCH_PROVIDER || 'vercel';
const PROVIDER = providerConfig();

const ORACLE_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout identifying foods in numbered retail crop grids (Mode D).',
  'EVALUATION ONLY (NON-ADDITIVE): candidate choices only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
  'Read the bold cell index 1..9 shown in each grid cell and identify the food/product in that cell.',
].join('\n');
const ORACLE_USER = [
  'RETAIL CROP GRID: a 3x3 grid of numbered crop cells (1..9). Some cells may be empty.',
  'Identify the food/product shown in each numbered cell by reading the packaging or product appearance.',
  'Return ONLY valid JSON: {"items":[{"cell":<int 1..9>,"label":"<specific food product name>"}]}.',
  'NO bounding boxes, NO ranks, NO nutrients, NO commentary. Omit blank cells.',
].join('\n');

const areaFrac = (box) => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]) / 1e6;

function nmsBoxes(boxes, thr) {
  const sorted = [...boxes].sort((a, b) => b.conf - a.conf);
  const kept = [];
  for (const b of sorted) {
    if (kept.some((k) => iou(b.box_2d, k.box_2d) > thr)) continue;
    kept.push(b);
  }
  return kept;
}

function filterBoxes(rawItems, { conf, minArea, maxArea, nmsThr, rankBy, capK }) {
  let list = rawItems.filter((b) => b.conf >= conf && areaFrac(b.box_2d) >= minArea && areaFrac(b.box_2d) <= maxArea);
  list = nmsBoxes(list, nmsThr);
  if (rankBy === 'area_conf') {
    list.sort((a, b) => (b.conf * (areaFrac(b.box_2d) ** 0.35)) - (a.conf * (areaFrac(a.box_2d) ** 0.35)));
  } else {
    list.sort((a, b) => b.conf - a.conf);
  }
  return capK ? list.slice(0, capK) : list;
}

function sweepOffline(detByFrame, gtRows) {
  const configs = [];
  for (const rankBy of ['conf', 'area_conf']) {
    for (const conf of [0.15, 0.20, 0.25, 0.30, 0.35]) {
      for (const capK of [18, 24, 30, 0]) {
        let totBoxes = 0, frg11Fp = 0, grids = 0;
        let c25 = 0, c50 = 0, cTot = 0, a25 = 0, a50 = 0, aTot = 0;
        const perFrame = {};
        for (const fid of FRAMES) {
          const filt = filterBoxes(detByFrame.get(fid).items, {
            conf, minArea: MIN_AREA, maxArea: MAX_AREA, nmsThr: NMS_IOU, rankBy, capK: capK || null,
          });
          perFrame[fid] = filt.length;
          if (fid === 'FRG_11') { frg11Fp = filt.length; continue; }
          totBoxes += filt.length;
          grids += Math.ceil(filt.length / 9);
          const allGt = gtRows.filter((r) => r.image_id === fid);
          const cleanGt = allGt.filter((r) => r.cleaned);
          for (const [set, isClean] of [[allGt, false], [cleanGt, true]]) {
            const u25 = new Set(), u50 = new Set();
            for (const b of filt) {
              let b25 = 0, bi25 = -1, b50 = 0, bi50 = -1;
              set.forEach((g, gi) => {
                const iv = iou(b.box_2d, g.box_2d);
                if (!u25.has(gi) && iv >= 0.25 && iv > b25) { b25 = iv; bi25 = gi; }
                if (!u50.has(gi) && iv >= 0.50 && iv > b50) { b50 = iv; bi50 = gi; }
              });
              if (bi25 >= 0) u25.add(bi25);
              if (bi50 >= 0) u50.add(bi50);
            }
            if (isClean) { c25 += u25.size; c50 += u50.size; cTot += set.length; }
            else { a25 += u25.size; a50 += u50.size; aTot += set.length; }
          }
        }
        configs.push({
          rank_by: rankBy, conf, cap_k: capK || null, total_boxes: totBoxes, grids,
          grids_per_frame: Math.round((grids / SUPER_FRAMES.length) * 100) / 100,
          frg11_fp: frg11Fp,
          clean_box_25: c25, clean_box_50: c50, clean_gt: cTot,
          clean_recall_25: Math.round((c25 / cTot) * 10000) / 10000,
          clean_recall_50: Math.round((c50 / cTot) * 10000) / 10000,
          all_box_25: a25, all_box_50: a50, all_gt: aTot,
          all_recall_25: Math.round((a25 / aTot) * 10000) / 10000,
          all_recall_50: Math.round((a50 / aTot) * 10000) / 10000,
          per_frame: perFrame,
        });
      }
    }
  }
  return configs;
}

async function buildGrid(framePath, meta, entries) {
  const CELL = 320, W = CELL * 3, H = CELL * 3;
  const composites = [];
  for (let k = 0; k < entries.length; k += 1) {
    const { box } = entries[k];
    const [y0, x0, y1, x1] = box.box_2d.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
    const left = Math.min(Math.round((x0 / 1000) * meta.width), meta.width - 2);
    const top = Math.min(Math.round((y0 / 1000) * meta.height), meta.height - 2);
    const width = Math.max(2, Math.min(meta.width - left, Math.round(((x1 - x0) / 1000) * meta.width)));
    const height = Math.max(2, Math.min(meta.height - top, Math.round(((y1 - y0) / 1000) * meta.height)));
    const crop = await sharp(framePath).extract({ left, top, width, height })
      .resize(CELL - 16, CELL - 16, { fit: 'contain', background: '#101010' }).toBuffer();
    const col = k % 3, row = Math.floor(k / 3);
    composites.push({ input: crop, left: col * CELL + 8, top: row * CELL + 8 });
    const badge = Buffer.from(
      `<svg width="${CELL}" height="${CELL}" xmlns="http://www.w3.org/2000/svg">` +
      `<rect x="4" y="4" width="44" height="44" rx="6" fill="#000" fill-opacity="0.82"/>` +
      `<text x="26" y="37" fill="#fff" font-size="32" font-weight="900" text-anchor="middle" font-family="Arial,sans-serif">${k + 1}</text>` +
      `<rect x="0" y="0" width="${CELL}" height="${CELL}" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="2"/></svg>`,
    );
    composites.push({ input: badge, left: col * CELL, top: row * CELL });
  }
  return sharp({ create: { width: W, height: H, channels: 3, background: '#101010' } })
    .composite(composites).jpeg({ quality: 85 }).toBuffer();
}

function parseIdentify(raw) {
  const obj = parseJsonObject(raw);
  const items = Array.isArray(obj.items) ? obj.items : [];
  const byCell = {};
  for (const it of items) {
    const cell = Number(it?.cell ?? it?.index);
    const label = String(it?.label ?? it?.name ?? '').trim();
    if (Number.isFinite(cell) && !(cell in byCell)) byCell[cell] = label;
  }
  return byCell;
}

async function main() {
  fs.mkdirSync(GRID_DIR, { recursive: true });
  const { gtRows, manifest } = buildGt();
  const det = JSON.parse(fs.readFileSync(DET_FILE, 'utf8'));
  const detByFrame = new Map(det.results.map((r) => [r.frameId, r]));
  const imageById = new Map(manifest.images.map((im) => [im.image_id, im]));

  // 1) Offline Pareto sweep
  const sweep = sweepOffline(detByFrame, gtRows);
  fs.writeFileSync(path.join(OUT_DIR, 'e16c_sweep.json'), JSON.stringify({
    locked_sha256: LOCK_SHA, min_area: MIN_AREA, max_area: MAX_AREA, nms_iou: NMS_IOU,
    selected: { conf: CONF_MIN, rank_by: 'area_conf', cap_k: CAP_K },
    configs: sweep,
  }, null, 2));
  console.log(`E16c sweep saved (${sweep.length} configs). Running selected: conf=${CONF_MIN}, rank=area_conf, cap_k=${CAP_K}, provider=${PROVIDER.provider}, model=${PROVIDER.model}`);

  // 2) Build grids for selected config
  const jobs = [];
  const byFrame = {};
  for (const fid of FRAMES) {
    const im = imageById.get(fid);
    const framePath = path.join(IMAGES_DIR, im.image_filename);
    const meta = await sharp(framePath).metadata();
    const filt = filterBoxes(detByFrame.get(fid).items, {
      conf: CONF_MIN, minArea: MIN_AREA, maxArea: MAX_AREA, nmsThr: NMS_IOU, rankBy: 'area_conf', capK: CAP_K,
    });
    byFrame[fid] = { box_count: filt.length, grids: Math.ceil(filt.length / 9), calls: [], labels_by_box: {} };
    for (let s = 0; s < filt.length; s += 9) {
      const slice = filt.slice(s, s + 9).map((box, k) => ({ box, box_id: `${fid}_b${s + k}`, cell: k + 1 }));
      const buf = await buildGrid(framePath, meta, slice);
      const gridId = `${fid}_g${Math.floor(s / 9) + 1}`;
      const gridPath = path.join(GRID_DIR, `${gridId}.jpg`);
      fs.writeFileSync(gridPath, buf);
      jobs.push({ frameId: fid, gridId, gridPath, cells: slice.map((c) => ({ cell: c.cell, box_id: c.box_id, box_2d: c.box.box_2d, conf: c.box.conf })) });
    }
  }
  console.log(`E16c built ${jobs.length} grids across ${FRAMES.length} frames (FRG_11 boxes=${byFrame.FRG_11.box_count})`);

  // 3) Warm-up call discarded
  const warmB64 = fs.readFileSync(jobs[0].gridPath).toString('base64');
  await call1214({ system: ORACLE_SYSTEM, user: ORACLE_USER, imageB64: warmB64, maxTokens: 4096, timeoutMs: 45000 });
  console.log('E16c warm-up complete (discarded)');

  // 4) Run grid calls on Vercel with concurrency=CONCURRENCY
  const t0 = Date.now();
  const results = [];
  let idx = 0;
  async function worker() {
    while (idx < jobs.length) {
      const my = idx++;
      const job = jobs[my];
      const b64 = fs.readFileSync(job.gridPath).toString('base64');
      let r, byCell = {}, validJson = false, errMsg = null;
      try {
        r = await call1214({ system: ORACLE_SYSTEM, user: ORACLE_USER, imageB64: b64, maxTokens: 4096, timeoutMs: 45000 });
        byCell = parseIdentify(r.raw);
        validJson = true;
      } catch (e) {
        errMsg = String(e.message || e).slice(0, 240);
      }
      const rec = {
        frameId: job.frameId, gridId: job.gridId, cells: job.cells,
        provider: r?.provider || PROVIDER.provider, servedModel: r?.servedModel || null,
        latency_ms: r?.totalMs ?? null, ttft_ms: r?.ttftMs ?? null,
        output_tokens: r?.outputTokens ?? null, valid_json: validJson,
        error: errMsg, by_cell: byCell, raw: r?.raw || '',
      };
      results[my] = rec;
      byFrame[job.frameId].calls.push(rec);
      for (const c of job.cells) {
        byFrame[job.frameId].labels_by_box[c.box_id] = { label: byCell[c.cell] || '', conf: c.conf, box_2d: c.box_2d };
      }
      console.log(`  [${my + 1}/${jobs.length}] ${job.gridId} cells=${job.cells.length} json=${validJson} lat=${rec.latency_ms}ms ttft=${rec.ttft_ms}ms`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const wallMs = Date.now() - t0;

  const out = {
    locked_sha256: LOCK_SHA,
    provider: PROVIDER.provider,
    model: PROVIDER.model,
    selected: { conf: CONF_MIN, min_area: MIN_AREA, max_area: MAX_AREA, nms_iou: NMS_IOU, rank_by: 'area_conf', cap_k: CAP_K },
    yolo_median_ms_per_frame: YOLO_MEDIAN_MS,
    concurrency: CONCURRENCY,
    frames: FRAMES,
    total_grids: jobs.length,
    total_boxes: SUPER_FRAMES.reduce((s, f) => s + byFrame[f].box_count, 0),
    wall_ms: wallMs,
    by_frame: byFrame,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'e16c_raw.json'), JSON.stringify(out, null, 2));
  console.log(`E16c done: ${jobs.length} grids in ${wallMs}ms (wall/6 = ${(wallMs / 6).toFixed(0)}ms)`);
}

main().catch((e) => { console.error(e); process.exit(1); });
