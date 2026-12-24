#!/usr/bin/env node
/**
 * Step 2 scorer — padded crop+context ablation on cleaned GT N_clean=116.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
const flags = JSON.parse(fs.readFileSync(path.join(MS, 'audit_v26_ceiling/unidentifiable_gt.json'), 'utf8'));
const flaggedSet = new Set(flags.flagged.map((f) => `${f.image_id}|${f.item_no}`));
const exactDoc = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/aliases_all26_fixed.json'), 'utf8'));
const strictDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'product_type_aliases_strict.json'), 'utf8'));
const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, 'strict_baseline_scores.json'), 'utf8'));
const exactByKey = new Map(exactDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, a.aliases]));
const typeByKey = new Map(strictDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, a.type_aliases]));
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const aliasMatch = (pred, al) => { const p = norm(pred); if (!p) return false; return (al || []).some((a) => { const an = norm(a); return an && (an === p || an.includes(p) || p.includes(an)); }); };
const r4 = (x) => Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null;
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2); return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10; };
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] * 10) / 10; };

function scoreModel(file, modelKey) {
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const calls = raw.calls || [];
  const totalGt = 116;
  let exactHits = 0, typeHits = 0, valid = 0, errs = 0;
  const byGroup = {};
  for (const c of calls) {
    if (c.valid_json) valid += 1; else errs += 1;
    const key = `${c.image_id}|${c.item_no}`;
    const ex = exactByKey.get(key) || [];
    const ty = typeByKey.get(key) || [];
    const okE = c.valid_json && aliasMatch(c.label, ex);
    const okT = c.valid_json && aliasMatch(c.label, ty);
    if (okE) exactHits += 1;
    if (okT) typeHits += 1;
    byGroup[c.group] = byGroup[c.group] || { total: 0, exact: 0, type: 0 };
    byGroup[c.group].total += 1;
    if (okE) byGroup[c.group].exact += 1;
    if (okT) byGroup[c.group].type += 1;
  }
  const latencies = calls.map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
  const ttfts = calls.map((c) => c.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
  const outToks = calls.map((c) => c.usage?.completion_tokens).filter((x) => Number.isFinite(x));
  // Simulated 6-item parallel batch wall time (max latency per consecutive batch of 6).
  const batches = [];
  for (let i = 0; i < calls.length; i += 6) {
    const chunk = calls.slice(i, i + 6).map((c) => c.latency_ms || 0);
    batches.push(Math.max(...chunk));
  }
  // Monte Carlo 500 random 6-item batches
  const mc = [];
  if (latencies.length) {
    let seed = 42;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 500; i += 1) {
      const sample = [];
      for (let j = 0; j < 6; j += 1) sample.push(latencies[Math.floor(rnd() * latencies.length)]);
      mc.push(Math.max(...sample));
    }
  }
  const cleanBase = baseline.track2[modelKey]?.exact_cleaned || null;
  const cleanStrictBase = baseline.track2[modelKey]?.strict_type_cleaned || null;
  // baseline stored keys are like 'exact|cleaned'
  const baseExact = baseline.track2[modelKey]?.['exact|cleaned']?.recall ?? null;
  const baseStrict = baseline.track2[modelKey]?.['strict_type|cleaned']?.recall ?? null;
  const complete = calls.length === totalGt;
  return {
    model: raw.model,
    complete,
    calls: calls.length,
    expected_calls: totalGt,
    completed_calls: raw.completed_calls ?? calls.length,
    stopped_reason: raw.stopped_reason || null,
    valid_json: valid,
    errors: errs,
    valid_rate: r4(calls.length ? valid / calls.length : 0),
    exact_recall: complete ? r4(exactHits / totalGt) : null,
    strict_product_type_recall: complete ? r4(typeHits / totalGt) : null,
    partial_exact_rate_on_completed: !complete && calls.length ? r4(exactHits / calls.length) : null,
    exact_hits: exactHits,
    strict_type_hits: typeHits,
    by_group: Object.fromEntries(Object.entries(byGroup).map(([g, v]) => [g, { total: v.total, exact_recall: r4(v.total ? v.exact / v.total : 0), strict_type_recall: r4(v.total ? v.type / v.total : 0) }])),
    baseline_grid_exact_cleaned: baseExact,
    baseline_grid_strict_type_cleaned: baseStrict,
    delta_exact_vs_grid: baseExact !== null ? r4((totalGt ? exactHits / totalGt : 0) - baseExact) : null,
    delta_strict_type_vs_grid: baseStrict !== null ? r4((totalGt ? typeHits / totalGt : 0) - baseStrict) : null,
    latency_ms: { p50: median(latencies), p95: pct(latencies, 0.95), mean: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null, min: latencies.length ? Math.min(...latencies) : null, max: latencies.length ? Math.max(...latencies) : null },
    ttft_ms: { p50: median(ttfts), p95: pct(ttfts, 0.95) },
    avg_output_tokens: outToks.length ? r4(outToks.reduce((a, b) => a + b, 0) / outToks.length) : null,
    simulated_6_item_batch_wall_ms: {
      consecutive_batches_mean: Math.round(batches.reduce((a, b) => a + b, 0) / Math.max(1, batches.length)),
      consecutive_batches_max: Math.max(...batches),
      monte_carlo_median: median(mc),
      monte_carlo_p95: pct(mc, 0.95),
    },
  };
}

const results = [];
for (const [file, key] of [['step2_raw_1214.json', 'deepseek-v4.1-flash-1214'], ['step2_raw_lite.json', 'gemini-3.5-flash-lite']]) {
  const s = scoreModel(path.join(__dirname, file), key);
  if (s) results.push(s);
}
fs.writeFileSync(path.join(__dirname, 'step2_padded_scores.json'), JSON.stringify({
  benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
  setup: 'cleaned identifiable subset N=116, 1 repeat, 2 images/call (384px frame context + 15%-padded native crop capped 512px long edge, no badge)',
  models: results,
}, null, 2) + '\n');
console.log(JSON.stringify(results, null, 2));
