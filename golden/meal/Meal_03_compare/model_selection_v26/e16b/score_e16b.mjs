#!/usr/bin/env node
/**
 * E16b scorer — detector gates + end-to-end detector -> existing 3x3 identify
 * recall on supermarket Track-1 frames (all GT & cleaned, v2.6 + v2.7 overlay).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, buildGt, aliasMatch, r4, median, pct, iou,
} from '../e15_e16a/e15_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const IDENT_FILE = process.argv[2] || 'e16b_identify_raw.json';
const DET_SCORE_FILE = process.argv[3] || 'det_scores_yolo11n.json';
const OUT_FILE = process.argv[4] || 'e16b_scores.json';
const raw = JSON.parse(fs.readFileSync(path.resolve(OUT_DIR, IDENT_FILE), 'utf8'));
const detScores = JSON.parse(fs.readFileSync(path.resolve(OUT_DIR, DET_SCORE_FILE), 'utf8'));
const { gtRows } = buildGt();
const frameSet = new Set(raw.frames);
const superFrames = [...frameSet].filter((fid) => String((gtRows.find((r) => r.image_id === fid)?.environment) || '').startsWith('supermarket'));
const superSet = new Set(superFrames);
const rows = gtRows.filter((r) => superSet.has(r.image_id));

// Rebuild detector boxes per frame from identify grid cell metadata.
const boxesByFrame = new Map();
for (const fid of raw.frames) {
  const list = [];
  for (const call of raw.by_frame?.[fid]?.calls || []) {
    for (const c of call.cells || []) list.push({ id: c.box_id, box_2d: c.box_2d, conf: c.conf });
  }
  boxesByFrame.set(fid, list);
}
const labelsByFrame = new Map(raw.frames.map((fid) => [fid, raw.by_frame?.[fid]?.labels_by_box || {}]));

function e2eBucket(gtSubset, overlay) {
  const out = { total: gtSubset.length };
  for (const thrName of ['025', '050']) {
    const thr = thrName === '025' ? 0.25 : 0.5;
    let ex = 0, ty = 0;
    const byGroup = {}, byFrame = {};
    for (const r of gtSubset) {
      const boxes = boxesByFrame.get(r.image_id) || [];
      const labels = labelsByFrame.get(r.image_id) || {};
      const cand = boxes.map((b) => ({ b, ov: iou(b.box_2d, r.box_2d) })).sort((a, b) => b.ov - a.ov || String(a.b.id).localeCompare(String(b.b.id)));
      const top = cand.find((x) => x.ov >= thr);
      const label = top ? (labels[top.b.id]?.label || '') : '';
      const exAliases = overlay ? r.v27.exact : r.exact;
      const tyAliases = overlay ? r.v27.type : r.type;
      const okE = !!label && aliasMatch(label, exAliases);
      const okT = okE || (!!label && aliasMatch(label, tyAliases));
      if (okE) ex += 1;
      if (okT) ty += 1;
      const g = byGroup[r.group] ||= { total: 0, exact: 0, type: 0 };
      g.total += 1; if (okE) g.exact += 1; if (okT) g.type += 1;
      const pf = byFrame[r.image_id] ||= { total: 0, exact: 0, type: 0 };
      pf.total += 1; if (okE) pf.exact += 1; if (okT) pf.type += 1;
    }
    const ratio = (h, t) => r4(t ? h / t : 0);
    out[`iou${thrName}`] = {
      exact_hits: ex, exact_recall: ratio(ex, gtSubset.length),
      strict_type_hits: ty, strict_type_recall: ratio(ty, gtSubset.length),
      by_group: Object.fromEntries(Object.entries(byGroup).map(([k, v]) => [k, { total: v.total, exact_hits: v.exact, exact_recall: ratio(v.exact, v.total), strict_type_hits: v.type, strict_type_recall: ratio(v.type, v.total) }])),
      by_frame: Object.fromEntries(Object.entries(byFrame).map(([k, v]) => [k, { total: v.total, exact_hits: v.exact, exact_recall: ratio(v.exact, v.total), strict_type_hits: v.type, strict_type_recall: ratio(v.type, v.total) }])),
    };
  }
  return out;
}

const end_to_end = {
  v26: { all_gt: e2eBucket(rows, false), cleaned_gt: e2eBucket(rows.filter((r) => r.cleaned), false) },
  v27_overlay: { all_gt: e2eBucket(rows, true), cleaned_gt: e2eBucket(rows.filter((r) => r.cleaned), true) },
};

// FRZ_04 per-item detector + identify trace (all GT rows on that frame).
const frzRows = rows.filter((r) => r.image_id === 'FRZ_04');
const frzBoxes = boxesByFrame.get('FRZ_04') || [];
const frzLabels = labelsByFrame.get('FRZ_04') || {};
const frzTrace = frzRows.map((r) => {
  const cand = frzBoxes.map((b) => ({ b, ov: iou(b.box_2d, r.box_2d) })).sort((a, b) => b.ov - a.ov);
  const best = cand[0] || null;
  const top50 = cand.find((x) => x.ov >= 0.5) || null;
  const label = top50 ? (frzLabels[top50.b.id]?.label || '') : '';
  const okE = !!label && aliasMatch(label, r.exact);
  const okT = okE || (!!label && aliasMatch(label, r.type));
  return {
    item_no: r.item_no, food_name: r.food_name, cleaned: r.cleaned,
    best_iou: best ? r4(best.ov) : 0,
    box_hit_050: !!top50,
    cell_label: label || null,
    v26_exact: okE, v26_strict_type: okT,
  };
});

const calls = raw.results || [];
const lats = calls.map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
const tts = calls.map((c) => c.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
const stalled = calls.filter((c) => Number.isFinite(c.ttft_ms) && c.ttft_ms > 10000);
const ns = calls.filter((c) => Number.isFinite(c.ttft_ms) && c.ttft_ms <= 10000).map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
const valid = calls.filter((c) => c.valid_json).length;
const frg11 = raw.by_frame?.FRG_11 || { grid_count: 0, calls: [], labels_by_box: {} };

const out = {
  benchmark_sha256: LOCK_SHA,
  experiment: 'E16b',
  model: 'deepseek-v4.1-flash-1214',
  provider: raw.provider || 'openkodo',
  identify_file: IDENT_FILE,
  detector_score_file: DET_SCORE_FILE,
  supermarket_frames: superFrames,
  json_validity: { calls: calls.length, valid_json: valid, valid_rate: r4(calls.length ? valid / calls.length : 0) },
  detector: {
    conf_threshold: detScores.conf_threshold,
    iou_threshold: detScores.iou_threshold,
    threads: detScores.threads,
    supermarket_all_gt: detScores.supermarket.all_gt,
    supermarket_cleaned_gt: detScores.supermarket.cleaned_gt,
    overall_all_track1: detScores.overall_all_track1,
    timing_ms: detScores.timing_ms,
    gates: detScores.gates,
  },
  end_to_end,
  controls: {
    FRZ_04: {
      box_count: frzBoxes.length,
      grid_count: raw.by_frame?.FRZ_04?.grid_count || 0,
      clean_items_detected_at_050: frzTrace.filter((x) => x.cleaned && x.box_hit_050).length,
      clean_items_count: frzTrace.filter((x) => x.cleaned).length,
      trace: frzTrace,
    },
    FRG_11: {
      box_count: boxesByFrame.get('FRG_11')?.length || 0,
      grid_count: frg11.grid_count,
      calls: frg11.calls.length,
      fp_count: boxesByFrame.get('FRG_11')?.length || 0,
    },
  },
  latency: {
    grids: calls.length,
    raw_latency_ms: { p50: median(lats), p95: pct(lats, 0.95), mean: lats.length ? Math.round(lats.reduce((a, b) => a + b, 0) / lats.length) : null, max: lats.length ? Math.max(...lats) : null },
    ttft_ms: { p50: median(tts), p95: pct(tts, 0.95) },
    stalled_ttft_gt_10s: { count: stalled.length, calls: stalled.map((c) => ({ gridId: c.gridId, frameId: c.frameId, ttft_ms: c.ttft_ms, latency_ms: c.latency_ms })) },
    non_stalled_latency_ms: { calls: ns.length, p50: median(ns), p95: pct(ns, 0.95), mean: ns.length ? Math.round(ns.reduce((a, b) => a + b, 0) / ns.length) : null },
    identify_wall_ms: raw.wall_ms,
  },
};
fs.writeFileSync(path.resolve(OUT_DIR, OUT_FILE), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify({
  detector_gates: out.detector.gates,
  e2e_v26: { cleaned: end_to_end.v26.cleaned_gt, all: end_to_end.v26.all_gt },
  e2e_v27: { cleaned: end_to_end.v27_overlay.cleaned_gt, all: end_to_end.v27_overlay.all_gt },
  controls: out.controls.FRZ_04.trace,
  frg11: out.controls.FRG_11,
  latency: out.latency,
}, null, 2));
