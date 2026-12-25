#!/usr/bin/env node
/**
 * E16c deterministic scorer — Strict Type >= Exact on supermarket Track-1 frames + FRG_11.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_SHA, buildGt, aliasMatch, r4, median, pct, iou } from '../e15_e16a/e15_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e16c_raw.json'), 'utf8'));
const { gtRows } = buildGt();
const superFrames = raw.frames.filter((f) => f !== 'FRG_11');
const rows = gtRows.filter((r) => superFrames.includes(r.image_id));

function scoreCap(capLimit) {
  const boxesByFrame = new Map();
  const labelsByFrame = new Map();
  let usedBoxes = 0, usedGrids = 0;
  for (const fid of superFrames) {
    const allCells = [];
    for (const call of raw.by_frame[fid].calls) {
      for (const c of call.cells) allCells.push(c);
    }
    const kept = capLimit ? allCells.slice(0, capLimit) : allCells;
    usedBoxes += kept.length;
    usedGrids += Math.ceil(kept.length / 9);
    boxesByFrame.set(fid, kept);
    labelsByFrame.set(fid, raw.by_frame[fid].labels_by_box || {});
  }
  const res = { cap_k: capLimit || raw.selected.cap_k, boxes: usedBoxes, grids: usedGrids, grids_per_frame: r4(usedGrids / superFrames.length) };
  for (const [ver, overlay] of [['v26', false], ['v27_overlay', true]]) {
    res[ver] = {};
    for (const [subsetName, subset] of [['all_gt', rows], ['cleaned_gt', rows.filter((r) => r.cleaned)]]) {
      const out = { total: subset.length };
      for (const [tn, thr] of [['iou025', 0.25], ['iou050', 0.50]]) {
        let ex = 0, ty = 0, det = 0;
        const byFrame = {};
        for (const r of subset) {
          const boxes = boxesByFrame.get(r.image_id) || [];
          const labels = labelsByFrame.get(r.image_id) || {};
          const cand = boxes.map((b) => ({ b, ov: iou(b.box_2d, r.box_2d) })).sort((a, b) => b.ov - a.ov);
          const top = cand.find((x) => x.ov >= thr);
          if (top) det += 1;
          const label = top ? (labels[top.b.box_id]?.label || '') : '';
          const okE = !!label && aliasMatch(label, overlay ? r.v27.exact : r.exact);
          const okT = okE || (!!label && aliasMatch(label, overlay ? r.v27.type : r.type));
          if (okE) ex += 1;
          if (okT) ty += 1;
          const pf = byFrame[r.image_id] ||= { total: 0, det: 0, exact: 0, type: 0 };
          pf.total += 1; if (top) pf.det += 1; if (okE) pf.exact += 1; if (okT) pf.type += 1;
        }
        out[tn] = {
          det_hits: det, det_recall: r4(det / subset.length),
          exact_hits: ex, exact_recall: r4(ex / subset.length),
          strict_type_hits: ty, strict_type_recall: r4(ty / subset.length),
          by_frame: byFrame,
        };
      }
      res[ver][subsetName] = out;
    }
  }
  return res;
}

const calls = raw.results || [];
const lats = calls.map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
const tts = calls.map((c) => c.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
const stalls = calls.filter((c) => Number.isFinite(c.ttft_ms) && c.ttft_ms > 10000).length;
const validJson = calls.filter((c) => c.valid_json).length;

const scores = {
  locked_sha256: LOCK_SHA,
  provider: raw.provider,
  model: raw.model,
  selected: raw.selected,
  frg11_boxes: raw.by_frame.FRG_11.box_count,
  frg11_fp: raw.by_frame.FRG_11.box_count,
  calls: calls.length,
  valid_json: validJson,
  stalls_ttft_gt_10s: stalls,
  wall_ms: raw.wall_ms,
  est_parallel_ms_per_frame: Math.round(raw.yolo_median_ms_per_frame + (raw.wall_ms / superFrames.length)),
  latency_ms: { p50: median(lats), p95: pct(lats, 0.95) },
  ttft_ms: { p50: median(tts), p95: pct(tts, 0.95) },
  by_cap: {
    cap18: scoreCap(18),
    cap24: scoreCap(24),
    cap30: scoreCap(30),
  },
};

fs.writeFileSync(path.join(OUT_DIR, 'e16c_scores.json'), JSON.stringify(scores, null, 2));
console.log(JSON.stringify({
  calls: scores.calls, valid_json: scores.valid_json, stalls: scores.stalls_ttft_gt_10s,
  wall_ms: scores.wall_ms, est_ms_per_frame: scores.est_parallel_ms_per_frame,
  lat_p50: scores.latency_ms.p50, lat_p95: scores.latency_ms.p95, frg11_fp: scores.frg11_fp,
  cap30_v26_clean_025: scores.by_cap.cap30.v26.cleaned_gt.iou025,
  cap30_v26_clean_050: scores.by_cap.cap30.v26.cleaned_gt.iou050,
  cap24_v26_clean_025: scores.by_cap.cap24.v26.cleaned_gt.iou025,
  cap18_v26_clean_025: scores.by_cap.cap18.v26.cleaned_gt.iou025,
}, null, 2));
