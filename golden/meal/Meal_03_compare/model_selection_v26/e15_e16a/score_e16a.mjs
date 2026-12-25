#!/usr/bin/env node
/**
 * E16a scorer — Pass-1 box recall @IoU>=0.25/0.50 overall + Home/Close-up/Wide-dense,
 * Close-up/Medium (4-10 GT items) gate, FRG_06 box count, FRG_11 FP count,
 * end-to-end Pass-1 -> Pass-2 Exact-SKU / Strict Product-Type recall at @0.25/0.50
 * (all GT & cleaned N, v2.6 cleaned + v2.7 overlay), wall latency per frame.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  LOCK_SHA, OUT_DIR, TRACK1_FRAMES, buildGt, aliasMatch, r4, median, pct, iou,
} from './e15_lib.mjs';

const RAW_FILE = process.argv[2] || 'e16a_raw.json';
const SCORE_FILE = process.argv[3] || 'e16a_scores.json';
const raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, RAW_FILE), 'utf8'));
const { gtRows } = buildGt();
const frameSet = new Set(TRACK1_FRAMES);
const rows = gtRows.filter((r) => frameSet.has(r.image_id));
const densitySet = new Set(['medium_5_10']);
const mediumFrames = new Set(rows.reduce((acc, r) => acc, []));
for (const id of TRACK1_FRAMES) {
  const imRows = rows.filter((r) => r.image_id === id);
  if (imRows.length >= 4 && imRows.length <= 10) mediumFrames.add(id);
}
const byFrame = new Map(raw.results.map((r) => [r.frameId, r]));

const isMedium = (r) => mediumFrames.has(r.image_id) && r.group !== 'Home'; // Close-up/Medium group subset
const isMediumAllFrames = (r) => mediumFrames.has(r.image_id);

function detBucket(boxKey) {
  return (gtSubset) => {
    const acc = {
      total: gtSubset.length, hits25: 0, hits50: 0,
      by_group: {}, by_medium: { total: 0, hits25: 0, hits50: 0 },
      per_frame: {},
    };
    for (const r of gtSubset) {
      const fr = byFrame.get(r.image_id);
      const boxes = fr.pass1[boxKey] || [];
      const best = boxes.reduce((m, b) => Math.max(m, iou(b.box_2d, r.box_2d)), 0);
      const ok25 = best >= 0.25, ok50 = best >= 0.5;
      if (ok25) acc.hits25 += 1;
      if (ok50) acc.hits50 += 1;
      const g = acc.by_group[r.group] ||= { total: 0, hits25: 0, hits50: 0 };
      g.total += 1; if (ok25) g.hits25 += 1; if (ok50) g.hits50 += 1;
      if (isMediumAllFrames(r)) { acc.by_medium.total += 1; if (ok25) acc.by_medium.hits25 += 1; if (ok50) acc.by_medium.hits50 += 1; }
      const pf = acc.per_frame[r.image_id] ||= { total: 0, hits25: 0, hits50: 0 };
      pf.total += 1; if (ok25) pf.hits25 += 1; if (ok50) pf.hits50 += 1;
    }
    return {
      total: acc.total,
      hits_iou025: acc.hits25, recall_iou025: r4(acc.total ? acc.hits25 / acc.total : 0),
      hits_iou050: acc.hits50, recall_iou050: r4(acc.total ? acc.hits50 / acc.total : 0),
      by_group: Object.fromEntries(Object.entries(acc.by_group).map(([k, v]) => [k, { total: v.total, hits_iou025: v.hits25, recall_iou025: r4(v.total ? v.hits25 / v.total : 0), hits_iou050: v.hits50, recall_iou050: r4(v.total ? v.hits50 / v.total : 0) }])),
      closeup_medium_4to10: { total: acc.by_medium.total, hits_iou025: acc.by_medium.hits25, recall_iou025: r4(acc.by_medium.total ? acc.by_medium.hits25 / acc.by_medium.total : 0), hits_iou050: acc.by_medium.hits50, recall_iou050: r4(acc.by_medium.total ? acc.by_medium.hits50 / acc.by_medium.total : 0) },
      per_frame: Object.fromEntries(Object.entries(acc.per_frame).map(([id, v]) => [id, { total: v.total, hits_iou025: v.hits25, recall_iou025: r4(v.total ? v.hits25 / v.total : 0), hits_iou050: v.hits50, recall_iou050: r4(v.total ? v.hits50 / v.total : 0) }])),
    };
  };
}

const detection = {
  raw_pass1_boxes: {
    all_gt: detBucket('raw_items')(rows),
    cleaned_gt: detBucket('raw_items')(rows.filter((r) => r.cleaned)),
  },
  pipeline_deduped_capped_boxes: {
    all_gt: detBucket('items')(rows),
    cleaned_gt: detBucket('items')(rows.filter((r) => r.cleaned)),
  },
};

function e2eBucket(gtSubset, overlay) {
  const out = { total: gtSubset.length };
  for (const thrName of ['025', '050']) {
    const thr = thrName === '025' ? 0.25 : 0.5;
    let ex = 0, ty = 0;
    const byGroup = {}, byMedium = { total: 0, exact: 0, type: 0 };
    let dense = gtSubset.filter((r) => ['dense_11_plus'].includes(r.density_class)).length;
    for (const r of gtSubset) {
      const fr = byFrame.get(r.image_id);
      const boxes = (fr.pass1.items || []).map((b) => ({ b, ov: iou(b.box_2d, r.box_2d) })).sort((a, b) => b.ov - a.ov || a.b.id.localeCompare(b.b.id));
      const top = boxes.find((x) => x.ov >= thr);
      let label = '';
      if (top) {
        const rec = fr.pass2.labels_by_box?.[top.b.id];
        if (rec && rec.is_food !== false && rec.name) label = rec.name;
      }
      const exAliases = overlay ? r.v27.exact : r.exact;
      const tyAliases = overlay ? r.v27.type : r.type;
      const okE = !!label && aliasMatch(label, exAliases);
      const okT = okE || (!!label && aliasMatch(label, tyAliases));
      if (okE) ex += 1;
      if (okT) ty += 1;
      const g = byGroup[r.group] ||= { total: 0, exact: 0, type: 0 };
      g.total += 1; if (okE) g.exact += 1; if (okT) g.type += 1;
      if (isMediumAllFrames(r)) { byMedium.total += 1; if (okE) byMedium.exact += 1; if (okT) byMedium.type += 1; }
    }
    const ratio = (h, t) => r4(t ? h / t : 0);
    out[`iou${thrName}`] = {
      exact_hits: ex, exact_recall: ratio(ex, gtSubset.length),
      strict_type_hits: ty, strict_type_recall: ratio(ty, gtSubset.length),
      by_group: Object.fromEntries(Object.entries(byGroup).map(([k, v]) => [k, { total: v.total, exact_hits: v.exact, exact_recall: ratio(v.exact, v.total), strict_type_hits: v.type, strict_type_recall: ratio(v.type, v.total) }])),
      closeup_medium_4to10: { total: byMedium.total, exact_hits: byMedium.exact, exact_recall: ratio(byMedium.exact, byMedium.total), strict_type_hits: byMedium.type, strict_type_recall: ratio(byMedium.type, byMedium.total) },
    };
  }
  return out;
}

const end_to_end = {
  v26: { all_gt: e2eBucket(rows, false), cleaned_gt: e2eBucket(rows.filter((r) => r.cleaned), false) },
  v27_overlay: { all_gt: e2eBucket(rows, true), cleaned_gt: e2eBucket(rows.filter((r) => r.cleaned), true) },
};

const controls = {
  FRG_06: { gt_count: rows.filter((r) => r.image_id === 'FRG_06').length, pass1_boxes_raw: byFrame.get('FRG_06').pass1.raw_box_count, pass1_boxes_pipeline: byFrame.get('FRG_06').pass1.items.length, pass2_grids: byFrame.get('FRG_06').pass2.grid_count },
  FRG_11: { gt_count: rows.filter((r) => r.image_id === 'FRG_11').length, scene_type: byFrame.get('FRG_11').pass1.scene_type, pass1_fp_raw: byFrame.get('FRG_11').pass1.raw_box_count, pass1_fp_pipeline: byFrame.get('FRG_11').pass1.items.length, pass2_calls: byFrame.get('FRG_11').pass2.grid_count },
};

const STALL_TTFT_MS = 10000;
const p1Calls = raw.results.map((r) => ({ frameId: r.frameId, ttft_ms: r.pass1.ttft_ms, latency_ms: r.pass1.latency_ms }));
const p2CallRecs = [];
for (const r of raw.results) for (const c of (r.pass2.calls || [])) p2CallRecs.push({ frameId: r.frameId, gridId: c.gridId, ttft_ms: c.ttft_ms, latency_ms: c.latency_ms });
function latStats(list, thrCheck = true) {
  const lats = list.map((x) => x.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
  const tts = list.map((x) => x.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
  const stalled = list.filter((x) => Number.isFinite(x.ttft_ms) && x.ttft_ms > STALL_TTFT_MS);
  const ns = list.filter((x) => Number.isFinite(x.ttft_ms) && x.ttft_ms <= STALL_TTFT_MS).map((x) => x.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
  return {
    calls: list.length,
    raw_latency_ms: { p50: median(lats), p95: pct(lats, 0.95), mean: lats.length ? Math.round(lats.reduce((a, b) => a + b, 0) / lats.length) : null },
    ttft_ms: { p50: median(tts), p95: pct(tts, 0.95) },
    stalled_ttft_gt_10s: { threshold_ms: STALL_TTFT_MS, count: stalled.length, calls: stalled },
    non_stalled_latency_ms: { calls: ns.length, p50: median(ns), p95: pct(ns, 0.95), mean: ns.length ? Math.round(ns.reduce((a, b) => a + b, 0) / ns.length) : null },
  };
}
const latency = {
  stall_breakdown: {
    pass1: latStats(p1Calls),
    pass2: latStats(p2CallRecs),
    all_calls: latStats([...p1Calls, ...p2CallRecs]),
  },
  per_frame: Object.fromEntries(TRACK1_FRAMES.map((id) => {
    const r = byFrame.get(id);
    return [id, { pass1_ms: r.timing.pass1_ms, pass2_ms: r.timing.pass2_ms, total_ms: r.timing.total_ms, pass1_boxes: r.pass1.raw_box_count, pass2_grids: r.pass2.grid_count, pass1_attempts: r.pass1.attempts ?? null }];
  })),
  stats: (() => {
    const t1 = TRACK1_FRAMES.map((id) => byFrame.get(id).timing.pass1_ms);
    const t2 = TRACK1_FRAMES.map((id) => byFrame.get(id).timing.pass2_ms);
    const tt = TRACK1_FRAMES.map((id) => byFrame.get(id).timing.total_ms);
    const mean = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
    return {
      pass1_ms: { mean: mean(t1), p50: median(t1), p95: pct(t1, 0.95), max: Math.max(...t1) },
      pass2_ms: { mean: mean(t2), p50: median(t2), p95: pct(t2, 0.95), max: Math.max(...t2) },
      total_ms: { mean: mean(tt), p50: median(tt), p95: pct(tt, 0.95), max: Math.max(...tt), frames_le_6000ms: tt.filter((x) => x <= 6000).length, frames_total: tt.length },
    };
  })(),
};

const boxJsonValid = raw.results.filter((r) => r.pass1.valid_json).length;
const p2Calls = raw.results.flatMap((r) => r.pass2.calls || []);
const p2Valid = p2Calls.filter((c) => c.valid_json).length;
const p1Lat = raw.results.map((r) => r.pass1.latency_ms).filter((x) => Number.isFinite(x));
const p1Ttft = raw.results.map((r) => r.pass1.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
const p2Lat = p2Calls.map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);

const cuMediumRecall25 = detection.raw_pass1_boxes.all_gt.closeup_medium_4to10.recall_iou025;
const gates = {
  closeup_medium_box_recall_ge_80_at_iou025: cuMediumRecall25 >= 0.80,
  frg06_boxes_gt_0: controls.FRG_06.pass1_boxes_raw > 0,
  frg11_zero_fp: controls.FRG_11.pass1_fp_raw === 0,
  total_wall_le_6s_per_frame_mean: latency.stats.total_ms.mean <= 6000,
  total_wall_le_6s_per_frame_p50: latency.stats.total_ms.p50 <= 6000,
};
gates.all_pass = gates.closeup_medium_box_recall_ge_80_at_iou025 && gates.frg06_boxes_gt_0 && gates.frg11_zero_fp && gates.total_wall_le_6s_per_frame_mean;
const pivotSignal = !gates.closeup_medium_box_recall_ge_80_at_iou025 || !gates.frg06_boxes_gt_0;

const out = {
  benchmark_sha256: LOCK_SHA,
  experiment: 'E16a',
  model: raw.model || 'deepseek-v4.1-flash-1214',
  provider: raw.provider || 'openkodo',
  requested_model: raw.requested_model || raw.model || null,
  frames: TRACK1_FRAMES,
  pass2_rerun_wall_ms: raw.pass2_rerun_wall_ms || null,
  closeup_medium_frame_ids: [...mediumFrames],
  json_validity: { pass1_calls: raw.results.length, pass1_valid_json: boxJsonValid, pass1_valid_rate: r4(boxJsonValid / raw.results.length), pass2_calls: p2Calls.length, pass2_valid_json: p2Valid, pass2_valid_rate: r4(p2Calls.length ? p2Valid / p2Calls.length : 0) },
  detection,
  end_to_end,
  controls,
  latency,
  call_latency: {
    pass1_ms: { p50: median(p1Lat), p95: pct(p1Lat, 0.95), mean: p1Lat.length ? Math.round(p1Lat.reduce((a, b) => a + b, 0) / p1Lat.length) : null },
    pass1_ttft_ms: { p50: median(p1Ttft), p95: pct(p1Ttft, 0.95) },
    pass2_ms: { p50: median(p2Lat), p95: pct(p2Lat, 0.95), mean: p2Lat.length ? Math.round(p2Lat.reduce((a, b) => a + b, 0) / p2Lat.length) : null },
  },
  gates,
  pivot_signal: pivotSignal ? 'TRIGGER E16b (retail-pack shelf detector)' : null,
  total_wall_ms: raw.wall_ms,
};
fs.writeFileSync(path.join(OUT_DIR, SCORE_FILE), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
