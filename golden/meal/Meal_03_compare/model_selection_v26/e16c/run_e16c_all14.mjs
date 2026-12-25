#!/usr/bin/env node
/**
 * E16c-all14 — Frozen Pipeline v0 Shelf Route head-to-head vs E18 on ALL 14
 * supermarket frames (N_clean=85, all=120) plus FRG_11 empty control.
 *
 * Uses frozen params: conf=0.15, min_area=0.002, max_area=0.45, nms_iou=0.55,
 * rank_by=area_conf, cap_k=30 -> 3x3 320px grids -> Vercel deepseek-v4.1-flash-1214.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, IMAGES_DIR, sharp, call1214, parseJsonObject, iou, aliasMatch,
  r4, median, pct, buildGt, providerConfig,
} from '../e15_e16a/e15_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DET_FILE = path.join(OUT_DIR, 'det_raw_yolo11n_all26_c005.json');
const GRID_DIR = '/var/tmp/e16c_all14_grids';
const SUPER_FRAMES = [
  'BRD_01', 'BRD_02', 'BRD_03', 'BRD_04',
  'BSC_01', 'BSC_02', 'BSC_03', 'BSC_04', 'BSC_05',
  'FRZ_01', 'FRZ_02', 'FRZ_03', 'FRZ_04', 'FRZ_05',
];
const FRAMES = [...SUPER_FRAMES, 'FRG_11'];

const CONF_MIN = 0.15;
const MIN_AREA = 0.002;
const MAX_AREA = 0.45;
const NMS_IOU = 0.55;
const CAP_K = 30;
const CONCURRENCY = Math.max(1, Number(process.env.E16C_CONCURRENCY || '4'));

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

function filterBoxesDetailed(rawItems) {
  const afterConfArea = rawItems.filter((b) => b.conf >= CONF_MIN && areaFrac(b.box_2d) >= MIN_AREA && areaFrac(b.box_2d) <= MAX_AREA);
  const afterNms = nmsBoxes(afterConfArea, NMS_IOU);
  afterNms.sort((a, b) => (b.conf * (areaFrac(b.box_2d) ** 0.35)) - (a.conf * (areaFrac(a.box_2d) ** 0.35)));
  const kept = afterNms.slice(0, CAP_K);
  return { rawItems, afterConfArea, afterNms, kept };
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

function scoreSubset(subset, byFrame, detByFrame, thr, overlay) {
  let detKept = 0, exact = 0, strict = 0;
  let neverDetected = 0, droppedConfArea = 0, droppedNms = 0, droppedCap = 0, idMiss = 0;
  const misses = [];
  const perFrame = {};
  for (const r of subset) {
    const fid = r.image_id;
    const rawDet = detByFrame.get(fid).items;
    const { afterConfArea, afterNms, kept } = filterBoxesDetailed(rawDet);
    const labels = byFrame[fid].labels_by_box || {};
    const pf = perFrame[fid] ||= {
      gt: 0, det_kept: 0, exact: 0, strict: 0,
      never_detected: 0, dropped_conf_area: 0, dropped_nms: 0, dropped_cap: 0, id_miss: 0,
    };
    pf.gt += 1;

    const keptCand = kept
      .map((b, i) => ({ b, box_id: `${fid}_b${i}`, ov: iou(b.box_2d, r.box_2d) }))
      .sort((a, b) => b.ov - a.ov);
    const topKept = keptCand.find((x) => x.ov >= thr);

    if (topKept) {
      detKept += 1; pf.det_kept += 1;
      const label = labels[topKept.box_id]?.label || '';
      const okE = !!label && aliasMatch(label, overlay ? r.v27.exact : r.exact);
      const okT = okE || (!!label && aliasMatch(label, overlay ? r.v27.type : r.type));
      if (okE) { exact += 1; pf.exact += 1; }
      if (okT) { strict += 1; pf.strict += 1; }
      else {
        idMiss += 1; pf.id_miss += 1;
        misses.push({
          frameId: fid, crop_id: r.crop_id || r.item_id, gt_name: r.food_name, type_name: r.type_name,
          reason: 'id_miss', subreason: label ? 'wrong_label' : 'blank_label',
          best_kept_iou: r4(topKept.ov), pred_label: label,
        });
      }
      continue;
    }

    const bestRaw = rawDet.reduce((m, b) => Math.max(m, iou(b.box_2d, r.box_2d)), 0);
    const bestCA = afterConfArea.reduce((m, b) => Math.max(m, iou(b.box_2d, r.box_2d)), 0);
    const bestNms = afterNms.reduce((m, b) => Math.max(m, iou(b.box_2d, r.box_2d)), 0);
    let subreason = 'never_detected_by_yolo';
    if (bestNms >= thr) { subreason = 'dropped_by_cap'; droppedCap += 1; pf.dropped_cap += 1; }
    else if (bestCA >= thr) { subreason = 'dropped_by_nms'; droppedNms += 1; pf.dropped_nms += 1; }
    else if (bestRaw >= thr) { subreason = 'dropped_by_conf_or_area'; droppedConfArea += 1; pf.dropped_conf_area += 1; }
    else { neverDetected += 1; pf.never_detected += 1; }
    misses.push({
      frameId: fid, crop_id: r.crop_id || r.item_id, gt_name: r.food_name, type_name: r.type_name,
      reason: 'detector_miss', subreason,
      best_raw_iou: r4(bestRaw), best_conf_area_iou: r4(bestCA), best_nms_iou: r4(bestNms), best_kept_iou: r4(keptCand[0]?.ov || 0),
    });
  }
  const n = subset.length;
  return {
    total: n,
    det_kept_hits: detKept,
    det_kept_recall: r4(detKept / n),
    exact_hits: exact,
    exact_recall: r4(exact / n),
    strict_type_hits: strict,
    strict_type_recall: r4(strict / n),
    id_accuracy_on_kept: detKept ? r4(strict / detKept) : 0,
    miss_breakdown: {
      detector_miss_total: neverDetected + droppedConfArea + droppedNms + droppedCap,
      never_detected_by_yolo: neverDetected,
      dropped_by_conf_or_area: droppedConfArea,
      dropped_by_nms: droppedNms,
      dropped_by_cap: droppedCap,
      id_miss: idMiss,
    },
    per_frame: perFrame,
    misses,
  };
}

async function main() {
  fs.mkdirSync(GRID_DIR, { recursive: true });
  const { gtRows, manifest } = buildGt();
  const det = JSON.parse(fs.readFileSync(DET_FILE, 'utf8'));
  const detByFrame = new Map(det.results.map((r) => [r.frameId, r]));
  const imageById = new Map(manifest.images.map((im) => [im.image_id, im]));
  const yoloTimes = SUPER_FRAMES.map((f) => detByFrame.get(f).timing.total_ms);
  const yoloMed = median(yoloTimes);

  const jobs = [];
  const byFrame = {};
  for (const fid of FRAMES) {
    const im = imageById.get(fid);
    const framePath = path.join(IMAGES_DIR, im.image_filename);
    const meta = await sharp(framePath).metadata();
    const { rawItems, afterConfArea, afterNms, kept } = filterBoxesDetailed(detByFrame.get(fid).items);
    byFrame[fid] = {
      raw_boxes: rawItems.length,
      after_conf_area: afterConfArea.length,
      after_nms: afterNms.length,
      kept_boxes: kept.length,
      grids: Math.ceil(kept.length / 9),
      yolo_ms: detByFrame.get(fid).timing.total_ms,
      calls: [],
      labels_by_box: {},
    };
    for (let s = 0; s < kept.length; s += 9) {
      const slice = kept.slice(s, s + 9).map((box, k) => ({ box, box_id: `${fid}_b${s + k}`, cell: k + 1 }));
      const buf = await buildGrid(framePath, meta, slice);
      const gridId = `${fid}_g${Math.floor(s / 9) + 1}`;
      const gridPath = path.join(GRID_DIR, `${gridId}.jpg`);
      fs.writeFileSync(gridPath, buf);
      jobs.push({ frameId: fid, gridId, gridPath, cells: slice.map((c) => ({ cell: c.cell, box_id: c.box_id, box_2d: c.box.box_2d, conf: c.box.conf })) });
    }
  }
  console.log(`E16c-all14 built ${jobs.length} grids across 14 supermarket + FRG_11 (FRG_11 kept=${byFrame.FRG_11.kept_boxes})`);

  const warmB64 = fs.readFileSync(jobs[0].gridPath).toString('base64');
  await call1214({ system: ORACLE_SYSTEM, user: ORACLE_USER, imageB64: warmB64, maxTokens: 4096, timeoutMs: 45000 });
  console.log('Warm-up complete (discarded)');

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

  const rawOut = {
    locked_sha256: LOCK_SHA,
    provider: PROVIDER.provider,
    model: PROVIDER.model,
    yolo_model_sha256: det.model_sha256,
    yolo_median_ms_per_frame: yoloMed,
    selected: { conf: CONF_MIN, min_area: MIN_AREA, max_area: MAX_AREA, nms_iou: NMS_IOU, rank_by: 'area_conf', cap_k: CAP_K },
    concurrency: CONCURRENCY,
    frames: FRAMES,
    total_grids: jobs.length,
    total_boxes: SUPER_FRAMES.reduce((s, f) => s + byFrame[f].kept_boxes, 0),
    wall_ms: wallMs,
    by_frame: byFrame,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'e16c_all14_raw.json'), JSON.stringify(rawOut, null, 2));

  const rows = gtRows.filter((r) => SUPER_FRAMES.includes(r.image_id));
  const cleanRows = rows.filter((r) => r.cleaned);
  const frameWallMs = SUPER_FRAMES.map((f) => {
    const lats = byFrame[f].calls.map((c) => c.latency_ms || 0);
    return Math.round(byFrame[f].yolo_ms + (lats.length ? Math.max(...lats) : 0));
  });
  const callLats = results.map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
  const callTts = results.map((c) => c.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
  const stalls = results.filter((c) => Number.isFinite(c.ttft_ms) && c.ttft_ms > 10000).length;
  const validJson = results.filter((c) => c.valid_json).length;

  const scores = {
    locked_sha256: LOCK_SHA,
    provider: PROVIDER.provider,
    model: PROVIDER.model,
    yolo_model_sha256: det.model_sha256,
    yolo_median_ms_per_frame: yoloMed,
    selected: rawOut.selected,
    frames: SUPER_FRAMES.length,
    total_boxes: rawOut.total_boxes,
    total_grids: rawOut.total_grids,
    valid_json: validJson,
    stalls_ttft_gt_10s: stalls,
    frg11_raw_boxes: byFrame.FRG_11.raw_boxes,
    frg11_fp: byFrame.FRG_11.kept_boxes,
    wall_ms: wallMs,
    latency_call_ms: { p50: median(callLats), p95: pct(callLats, 0.95) },
    ttft_ms: { p50: median(callTts), p95: pct(callTts, 0.95) },
    latency_frame_parallel_ms: { p50: median(frameWallMs), p95: pct(frameWallMs, 0.95), per_frame: Object.fromEntries(SUPER_FRAMES.map((f, i) => [f, frameWallMs[i]])) },
    v26: {
      cleaned_gt: {
        iou025: scoreSubset(cleanRows, byFrame, detByFrame, 0.25, false),
        iou050: scoreSubset(cleanRows, byFrame, detByFrame, 0.50, false),
      },
      all_gt: {
        iou025: scoreSubset(rows, byFrame, detByFrame, 0.25, false),
        iou050: scoreSubset(rows, byFrame, detByFrame, 0.50, false),
      },
    },
    v27_overlay: {
      cleaned_gt: {
        iou025: scoreSubset(cleanRows, byFrame, detByFrame, 0.25, true),
        iou050: scoreSubset(cleanRows, byFrame, detByFrame, 0.50, true),
      },
      all_gt: {
        iou025: scoreSubset(rows, byFrame, detByFrame, 0.25, true),
        iou050: scoreSubset(rows, byFrame, detByFrame, 0.50, true),
      },
    },
  };
  fs.writeFileSync(path.join(OUT_DIR, 'e16c_all14_scores.json'), JSON.stringify(scores, null, 2));
  console.log('\n=== E16c-all14 SUMMARY ===');
  console.log(JSON.stringify({
    boxes: scores.total_boxes, grids: scores.total_grids, valid_json: `${scores.valid_json}/${scores.total_grids}`,
    stalls: scores.stalls_ttft_gt_10s, frg11_fp: scores.frg11_fp, wall_ms: scores.wall_ms,
    call_lat: scores.latency_call_ms, frame_parallel_lat: { p50: scores.latency_frame_parallel_ms.p50, p95: scores.latency_frame_parallel_ms.p95 },
    v26_clean_025: {
      det: `${scores.v26.cleaned_gt.iou025.det_kept_hits}/85`,
      exact: `${scores.v26.cleaned_gt.iou025.exact_hits}/85 (${(scores.v26.cleaned_gt.iou025.exact_recall*100).toFixed(2)}%)`,
      strict: `${scores.v26.cleaned_gt.iou025.strict_type_hits}/85 (${(scores.v26.cleaned_gt.iou025.strict_type_recall*100).toFixed(2)}%)`,
      id_acc: scores.v26.cleaned_gt.iou025.id_accuracy_on_kept,
      misses: scores.v26.cleaned_gt.iou025.miss_breakdown,
    },
    v26_clean_050: {
      det: `${scores.v26.cleaned_gt.iou050.det_kept_hits}/85`,
      exact: `${scores.v26.cleaned_gt.iou050.exact_hits}/85`,
      strict: `${scores.v26.cleaned_gt.iou050.strict_type_hits}/85`,
      misses: scores.v26.cleaned_gt.iou050.miss_breakdown,
    },
    v26_all_025: {
      exact: `${scores.v26.all_gt.iou025.exact_hits}/120`,
      strict: `${scores.v26.all_gt.iou025.strict_type_hits}/120`,
      misses: scores.v26.all_gt.iou025.miss_breakdown,
    },
    v27_clean_025: {
      exact: `${scores.v27_overlay.cleaned_gt.iou025.exact_hits}/85`,
      strict: `${scores.v27_overlay.cleaned_gt.iou025.strict_type_hits}/85`,
      misses: scores.v27_overlay.cleaned_gt.iou025.miss_breakdown,
    },
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
