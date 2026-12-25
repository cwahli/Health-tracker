#!/usr/bin/env node
/**
 * E15 scorer — v2.6 cleaned (N=116) + v2.7 overlay, strict product-type aliases,
 * breakdown by Home / Close-up / Wide-dense / Supermarket, grid-bleed check on
 * 7 previously collapsed items, latency/JSON metrics, PASS gate verdict.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  LOCK_SHA, OUT_DIR, buildGt, aliasMatch, norm, r4, median, pct, iou,
} from './e15_lib.mjs';

const RAW_FILE = process.argv[2] || 'e15_raw.json';
const SCORE_FILE = process.argv[3] || 'e15_scores.json';
const raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, RAW_FILE), 'utf8'));
const { gtRows } = buildGt();

// grid/cell lookup per GT key
const cellByKey = new Map();
for (const g of raw.grids) for (const c of g.cells) cellByKey.set(`${g.frameId}|${c.item_no}`, { gridId: g.gridId, cell: c.cell, cellCount: g.cells.length });
const callByGrid = new Map(raw.calls.map((c) => [c.gridId, c]));
const predFor = (row) => {
  const loc = cellByKey.get(row.key);
  if (!loc) return null;
  const call = callByGrid.get(loc.gridId);
  if (!call || !call.valid_json) return null;
  return { label: call.labels_by_cell?.[String(loc.cell)] ?? call.labels_by_cell?.[loc.cell] ?? '', loc, call };
};

function scoreSet({ overlay = false, cleanedOnly = true, filter = () => true }) {
  const rows = gtRows.filter((r) => (!cleanedOnly || r.cleaned) && filter(r));
  const acc = {
    total: rows.length,
    exact: 0, type: 0,
    groups: {}, supermarket: { total: 0, exact: 0, type: 0 },
  };
  for (const r of rows) {
    const p = predFor(r);
    const label = p?.label || '';
    const ex = overlay ? r.v27.exact : r.exact;
    const ty = overlay ? r.v27.type : r.type;
    const okE = p ? aliasMatch(label, ex) : false;
    const okT = okE || (p ? aliasMatch(label, ty) : false);
    if (okE) acc.exact += 1;
    if (okT) acc.type += 1;
    for (const [name, bucket] of [[r.group, acc.groups[r.group] ||= { total: 0, exact: 0, type: 0 }]]) {
      bucket.total += 1; if (okE) bucket.exact += 1; if (okT) bucket.type += 1;
    }
    if (String(r.environment || '').startsWith('supermarket')) {
      acc.supermarket.total += 1; if (okE) acc.supermarket.exact += 1; if (okT) acc.supermarket.type += 1;
    }
  }
  const pctOf = (h, t) => r4(t ? h / t : 0);
  return {
    total: acc.total,
    exact_hits: acc.exact, exact_recall: pctOf(acc.exact, acc.total),
    strict_type_hits: acc.type, strict_type_recall: pctOf(acc.type, acc.total),
    by_group: Object.fromEntries(Object.entries(acc.groups).map(([g, v]) => [g, { total: v.total, exact_hits: v.exact, exact_recall: pctOf(v.exact, v.total), strict_type_hits: v.type, strict_type_recall: pctOf(v.type, v.total) }])),
    supermarket: { total: acc.supermarket.total, exact_hits: acc.supermarket.exact, exact_recall: pctOf(acc.supermarket.exact, acc.supermarket.total), strict_type_hits: acc.supermarket.type, strict_type_recall: pctOf(acc.supermarket.type, acc.supermarket.total) },
  };
}

const metrics = {
  v26: {
    cleaned_n116: scoreSet({ overlay: false, cleanedOnly: true }),
    all184: scoreSet({ overlay: false, cleanedOnly: false }),
  },
  v27_overlay: {
    cleaned_n116: scoreSet({ overlay: true, cleanedOnly: true }),
    all184: scoreSet({ overlay: true, cleanedOnly: false }),
  },
};

// Grid-bleed check: 7 previously collapsed items
const BLEED_KEYS = ['FRG_07|1', 'FRG_07|2', 'FRG_09|5', 'FRG_09|6', 'FRZ_01|18', 'FRZ_04|1', 'FRZ_04|4'];
const bleed = BLEED_KEYS.map((key) => {
  const r = gtRows.find((x) => x.key === key);
  const p = predFor(r);
  const label = p?.label || '';
  let duplicateInGrid = false;
  let duplicateWithCell = null;
  if (p) {
    for (const [cell, other] of Object.entries(p.call.labels_by_cell || {})) {
      if (Number(cell) === p.loc.cell) continue;
      if (norm(other) && norm(other) === norm(label)) { duplicateInGrid = true; duplicateWithCell = Number(cell); break; }
    }
  }
  return {
    key, food_name: r.food_name, gridId: p?.loc.gridId || cellByKey.get(key)?.gridId || null, cell: p?.loc.cell ?? null,
    label, valid_json: !!p,
    duplicate_label_in_grid: duplicateInGrid, duplicate_with_cell: duplicateWithCell,
    v26_exact: p ? aliasMatch(label, r.exact) : false,
    v26_strict_type: p ? (aliasMatch(label, r.exact) || aliasMatch(label, r.type)) : false,
    v27_exact: p ? aliasMatch(label, r.v27.exact) : false,
    v27_strict_type: p ? (aliasMatch(label, r.v27.exact) || aliasMatch(label, r.v27.type)) : false,
  };
});
const collapseRepeats = bleed.filter((b) => b.duplicate_label_in_grid).length;
const bleedExactV26 = bleed.filter((b) => b.v26_exact).length;
const bleedTypeV26 = bleed.filter((b) => b.v26_strict_type).length;

// Latency / JSON
const lat = raw.calls.map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
const ttft = raw.calls.map((c) => c.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
const valid = raw.calls.filter((c) => c.valid_json).length;
const STALL_TTFT_MS = 10000;
const stalledCalls = raw.calls.filter((c) => Number.isFinite(c.ttft_ms) && c.ttft_ms > STALL_TTFT_MS);
const nonStalledLat = raw.calls.filter((c) => Number.isFinite(c.ttft_ms) && c.ttft_ms <= STALL_TTFT_MS).map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
const latency = {
  ok_calls: raw.calls.length,
  valid_json: valid,
  json_valid_rate: r4(raw.calls.length ? valid / raw.calls.length : 0),
  latency_ms: { p50: median(lat), p95: pct(lat, 0.95), mean: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null, min: Math.min(...lat), max: Math.max(...lat) },
  ttft_ms: { p50: median(ttft), p95: pct(ttft, 0.95) },
  stalled_ttft_gt_10s: {
    threshold_ms: STALL_TTFT_MS,
    count: stalledCalls.length,
    calls: stalledCalls.map((c) => ({ gridId: c.gridId, frameId: c.frameId, ttft_ms: c.ttft_ms, latency_ms: c.latency_ms })),
    non_stalled_latency_ms: { calls: nonStalledLat.length, p50: median(nonStalledLat), p95: pct(nonStalledLat, 0.95), mean: nonStalledLat.length ? Math.round(nonStalledLat.reduce((a, b) => a + b, 0) / nonStalledLat.length) : null },
  },
  grid_count: raw.calls.length,
  total_wall_ms_including_warmup: raw.wall_ms,
};

const gates = {
  strict_type_ge_88_v26_cleaned: metrics.v26.cleaned_n116.strict_type_recall >= 0.88,
  strict_type_ge_88_v27_cleaned: metrics.v27_overlay.cleaned_n116.strict_type_recall >= 0.88,
  supermarket_ge_92_v26_cleaned: metrics.v26.cleaned_n116.supermarket.strict_type_recall >= 0.92,
  supermarket_ge_92_v27_cleaned: metrics.v27_overlay.cleaned_n116.supermarket.strict_type_recall >= 0.92,
  p50_le_3s: (latency.latency_ms.p50 ?? 99999) <= 3000,
  zero_grid_collapse_repeats: collapseRepeats === 0,
};
gates.all_pass_v26 = gates.strict_type_ge_88_v26_cleaned && gates.supermarket_ge_92_v26_cleaned && gates.p50_le_3s && gates.zero_grid_collapse_repeats;
gates.all_pass_v27 = gates.strict_type_ge_88_v27_cleaned && gates.supermarket_ge_92_v27_cleaned && gates.p50_le_3s && gates.zero_grid_collapse_repeats;

const baseline = {
  description: 'd99527ee 3x3 grid baseline (1214, Track 2, 2 repeats) v2.6 cleaned N=116',
  exact_recall: 0.7931, strict_type_recall: 0.8362, p50_ms: 2800,
};
const out = {
  benchmark_sha256: LOCK_SHA,
  experiment: 'E15',
  baseline,
  metrics,
  grid_bleed_check: { keys: BLEED_KEYS, collapse_repeats: collapseRepeats, exact_hits_v26: bleedExactV26, strict_type_hits_v26: bleedTypeV26, items: bleed },
  latency,
  gates,
};
fs.writeFileSync(path.join(OUT_DIR, SCORE_FILE), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
