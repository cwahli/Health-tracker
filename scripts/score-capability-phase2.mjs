#!/usr/bin/env node
/**
 * Contract #934 M2 — independent deterministic scorer for Phase 2 raw outputs.
 * Reads raw_results.json (model outputs saved by bench-capability-phase2.mjs)
 * and the locked Benchmark v2.6 manifest from .cache, writes scores.json and
 * report.md under golden/meal/Meal_03_compare/capability_benchmark_phase2/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const OUT_DIR = path.join(ROOT, 'golden/meal/Meal_03_compare/capability_benchmark_phase2');
const RAW = path.join(OUT_DIR, 'raw_results.json');

const manifest = JSON.parse(fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'), 'utf8'));
const raw = JSON.parse(fs.readFileSync(RAW, 'utf8'));
const gtByImage = {};
for (const im of manifest.images) {
  const items = manifest.inventory.filter((r) => r.image_id === im.image_id);
  gtByImage[im.image_id] = { image: im, items };
}
const menuSources = {
  menu_page1: 'set3_restaurant_menu_page1.jpg',
  menu_page2: 'set3_restaurant_menu_page2.jpg',
  menu_set4: 'set4_juice_and_beverage_list.jpg',
  menu_set5: 'set5_restaurant_banner_menu.jpg',
};
const menuByName = {};
for (const it of (manifest.menu_group?.items || [])) {
  const base = path.basename(it.source_image || '');
  if (!menuByName[base]) menuByName[base] = [];
  menuByName[base].push(it);
}
const GENERIC = /\b(container|ramekin|cup|bowl|plate|tupperware|package|pack|shelf|door|drawer|bottle|jar)\b/i;

function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function tokens(s) { return new Set(norm(s).split(' ').filter((w) => w.length > 2)); }
function nameOverlap(a, b) {
  const ta = tokens(a); const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let hit = 0; for (const w of ta) if (tb.has(w)) hit += 1;
  return hit / Math.min(ta.size, tb.size);
}
function iou(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return 0;
  const [ay0, ax0, ay1, ax1] = a.map(Number); const [by0, bx0, by1, bx1] = b.map(Number);
  const y0 = Math.max(ay0, by0), x0 = Math.max(ax0, bx0), y1 = Math.min(ay1, by1), x1 = Math.min(ax1, bx1);
  if (y1 <= y0 || x1 <= x0) return 0;
  const inter = (y1 - y0) * (x1 - x0);
  const area = (z) => Math.max(0, Number(z[2]) - Number(z[0])) * Math.max(0, Number(z[3]) - Number(z[1]));
  return inter / (area(a) + area(b) - inter);
}
function pct(arr, p) { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); const i = Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1)); return s[i]; }
function median(arr) { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; }
function r2(n) { return n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100; }

function boxValid(b) {
  return Array.isArray(b) && b.length === 4 && b.every((n) => Number.isFinite(Number(n))) && b[0] >= 0 && b[1] >= 0 && b[2] <= 1000 && b[3] <= 1000 && b[2] > b[0] && b[3] > b[1];
}

function scoreFrame(result) {
  const gt = gtByImage[result.imageId];
  if (!gt) return { error: 'no gt' };
  const predItems = Array.isArray(result.parsed?.items) ? result.parsed.items : [];
  const ranked = Array.isArray(result.parsed?.ranked) ? result.parsed.ranked : [];
  const rankedById = new Map(ranked.map((r) => [r.id, r]));
  const matched = new Set();
  const pairIoUs = [];
  let namingHits = 0; let matchedCount = 0;
  const nutr = { kcal: [], sat: [], salt: [] };
  for (const p of predItems) {
    let best = -1; let bestIou = 0;
    gt.items.forEach((g, gi) => { if (matched.has(gi)) return; const v = iou(p.box_2d, g.box_2d); if (v > bestIou) { bestIou = v; best = gi; } });
    if (best >= 0 && bestIou >= 0.5) {
      matched.add(best); pairIoUs.push(bestIou); matchedCount += 1;
      if (nameOverlap(p.label, gt.items[best].food_name) >= 0.34) namingHits += 1;
      const rr = rankedById.get(p.id);
      const ap = rr?.approxNutrients;
      if (ap) {
        if (gt.items[best].kcal_per_100g != null && Number.isFinite(Number(ap.calories))) nutr.kcal.push([Number(ap.calories), Number(gt.items[best].kcal_per_100g)]);
        if (gt.items[best].sat_fat_per_100g != null && Number.isFinite(Number(ap.saturatedFat))) nutr.sat.push([Number(ap.saturatedFat), Number(gt.items[best].sat_fat_per_100g)]);
        if (gt.items[best].salt_per_100g != null && Number.isFinite(Number(ap.sodium))) nutr.salt.push([Number(ap.sodium), Number(gt.items[best].salt_per_100g)]);
      }
    }
  }
  let duplicatePairs = 0;
  for (let i = 0; i < predItems.length; i += 1) for (let j = i + 1; j < predItems.length; j += 1) if (iou(predItems[i].box_2d, predItems[j].box_2d) > 0.5) duplicatePairs += 1;
  const invalidBoxes = predItems.filter((p) => !boxValid(p.box_2d)).length;
  const leaks = predItems.filter((p) => GENERIC.test(String(p.label || ''))).length;
  const mae = (pairs) => pairs.length ? pairs.reduce((s, [a, b]) => s + Math.abs(a - b), 0) / pairs.length : null;
  const mape = (pairs) => pairs.filter(([, b]) => b > 0).length ? pairs.filter(([, b]) => b > 0).reduce((s, [a, b]) => s + Math.abs(a - b) / b, 0) / pairs.filter(([, b]) => b > 0).length : null;
  return {
    gtCount: gt.items.length,
    predCount: predItems.length,
    matched: matchedCount,
    recall: gt.items.length ? matchedCount / gt.items.length : (predItems.length === 0 ? 1 : 0),
    namingPrecision: matchedCount ? namingHits / matchedCount : null,
    duplicatePairs,
    invalidBoxes,
    leaks,
    meanIoU: pairIoUs.length ? pairIoUs.reduce((s, v) => s + v, 0) / pairIoUs.length : null,
    pctIoU50: matchedCount ? 1 : 0,
    kcalMae: r2(mae(nutr.kcal)), kcalMape: r2(mape(nutr.kcal)),
    satMae: r2(mae(nutr.sat)), satMape: r2(mape(nutr.sat)),
    saltMae: r2(mae(nutr.salt)), saltMape: r2(mape(nutr.salt)),
    nutritionPairs: nutr.kcal.length,
    emptyFp: result.imageId === 'FRG_11' ? predItems.length : 0,
    parseOk: result.parseError ? 0 : 1,
    latency: result.latency_ms ?? null,
    ttfi: result.ttfi_ms ?? null,
    tokens: (result.usage?.total_tokens) || (result.usage?.pass1?.total_tokens || 0) + (result.usage?.pass2?.total_tokens || 0),
    hasRecommended: Boolean(result.parsed?.recommendedId),
  };
}

function scoreMenu(result) {
  const file = menuSources[result.imageId];
  const expected = menuByName[file] || [];
  const predItems = Array.isArray(result.parsed?.items) ? result.parsed.items : [];
  const matched = new Set(); let hits = 0; let ocrHits = 0;
  for (const p of predItems) {
    let best = -1; let bestOv = 0;
    expected.forEach((e, ei) => { if (matched.has(ei)) return; const ov = nameOverlap(p.label, e.food_name); if (ov > bestOv) { bestOv = ov; best = ei; } });
    if (best >= 0 && bestOv >= 0.34) { matched.add(best); hits += 1; ocrHits += bestOv; }
  }
  return {
    dishRecall: expected.length ? hits / expected.length : null,
    matchedDishes: hits,
    expectedDishes: expected.length,
    ocrErrorRate: hits ? 1 - ocrHits / hits : null,
    predCount: predItems.length,
    parseOk: result.parseError ? 0 : 1,
    latency: result.latency_ms ?? null,
    tokens: result.usage?.total_tokens || 0,
  };
}

const results = raw.results || {};
const shelfConfigs = raw.meta.shelf_configs || [];
const menuConfigs = raw.meta.menu_configs || [];
const frameIds = manifest.images.map((i) => i.image_id);
const menuIds = Object.keys(menuSources);
const missing = [];
for (const cfg of shelfConfigs) for (const fid of frameIds) if (!results[`${fid}|${cfg.id}`]) missing.push(`${fid}|${cfg.id}`);
for (const cfg of menuConfigs) for (const mid of menuIds) if (!results[`${mid}|${cfg.id}`]) missing.push(`${mid}|${cfg.id}`);

const perConfig = [];
for (const cfg of shelfConfigs) {
  const rows = frameIds.map((fid) => results[`${fid}|${cfg.id}`]).filter(Boolean).map((r) => (r.error ? { error: r.error, imageId: r.imageId } : scoreFrame(r)));
  const ok = rows.filter((r) => !r.error);
  const agg = {
    config: cfg.id, model: cfg.model, thinking: cfg.thinking, resolution: cfg.resolution, pass: cfg.pass,
    frames: ok.length,
    recall: r2(ok.reduce((s, r) => s + r.recall, 0) / Math.max(1, ok.length)),
    namingPrecision: r2(ok.reduce((s, r) => s + (r.namingPrecision || 0), 0) / Math.max(1, ok.length)),
    meanIoU: r2(ok.reduce((s, r) => s + (r.meanIoU || 0), 0) / Math.max(1, ok.length)),
    duplicates: ok.reduce((s, r) => s + r.duplicatePairs, 0),
    invalidBoxes: ok.reduce((s, r) => s + r.invalidBoxes, 0),
    leaks: ok.reduce((s, r) => s + r.leaks, 0),
    emptyFp: ok.reduce((s, r) => s + r.emptyFp, 0),
    kcalMae: r2(ok.reduce((s, r) => s + (r.kcalMae || 0), 0) / Math.max(1, ok.filter((r) => r.kcalMae != null).length)),
    satMae: r2(ok.reduce((s, r) => s + (r.satMae || 0), 0) / Math.max(1, ok.filter((r) => r.satMae != null).length)),
    saltMae: r2(ok.reduce((s, r) => s + (r.saltMae || 0), 0) / Math.max(1, ok.filter((r) => r.saltMae != null).length)),
    medianLatencyMs: median(ok.map((r) => r.latency).filter((x) => x != null)),
    p95LatencyMs: pct(ok.map((r) => r.latency).filter((x) => x != null), 0.95),
    avgTokens: r2(ok.reduce((s, r) => s + (r.tokens || 0), 0) / Math.max(1, ok.length)),
    parseSuccessRate: r2(ok.reduce((s, r) => s + r.parseOk, 0) / Math.max(1, ok.length)),
    errors: rows.filter((r) => r.error).length,
  };
  perConfig.push(agg);
}
const menuScores = [];
for (const cfg of menuConfigs) {
  const rows = menuIds.map((mid) => results[`${mid}|${cfg.id}`]).filter(Boolean).map((r) => (r.error ? { error: r.error } : scoreMenu(r)));
  const ok = rows.filter((r) => !r.error);
  menuScores.push({
    config: cfg.id, model: cfg.model, resolution: cfg.resolution,
    dishRecall: r2(ok.reduce((s, r) => s + (r.dishRecall || 0), 0) / Math.max(1, ok.length)),
    ocrErrorRate: r2(ok.reduce((s, r) => s + (r.ocrErrorRate || 0), 0) / Math.max(1, ok.length)),
    parseSuccessRate: r2(ok.reduce((s, r) => s + r.parseOk, 0) / Math.max(1, ok.length)),
    medianLatencyMs: median(ok.map((r) => r.latency).filter((v) => v != null)),
    errors: rows.length - ok.length,
  });
}
const winner = [...perConfig].sort((a, b) => (b.recall - a.recall) || (b.meanIoU - a.meanIoU) || (a.medianLatencyMs - b.medianLatencyMs))[0];
const scores = { benchmark_sha256: raw.meta.benchmark_sha256, generated_at: new Date().toISOString(), missing_cells: missing, missing_count: missing.length, per_config: perConfig, menu_scores: menuScores, recommended: winner };
fs.writeFileSync(path.join(OUT_DIR, 'scores.json'), JSON.stringify(scores, null, 2) + '\n');

const md = [];
md.push('# Phase 2 Capability Benchmark Scorecard (Contract #934 M2)\n');
md.push(`Benchmark SHA-256: \`${scores.benchmark_sha256}\`\n`);
md.push(`Missing matrix cells: **${missing.length}**\n`);
md.push('## Shelf matrix (26 frames, resolution 640)\n');
md.push('| config | model | thinking | pass | recall | naming precision | mean IoU | duplicates | invalid boxes | leaks | FRG_11 FP | kcal MAE | sat MAE | salt MAE | median ms | p95 ms | parse ok | errors |');
md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const x of perConfig) md.push(`| ${x.config} | ${x.model} | ${x.thinking} | ${x.pass} | ${x.recall} | ${x.namingPrecision} | ${x.meanIoU} | ${x.duplicates} | ${x.invalidBoxes} | ${x.leaks} | ${x.emptyFp} | ${x.kcalMae} | ${x.satMae} | ${x.saltMae} | ${x.medianLatencyMs} | ${x.p95LatencyMs} | ${x.parseSuccessRate} | ${x.errors} |`);
md.push('\n## Menu Still track\n');
md.push('| config | model | resolution | dish recall | OCR error rate | parse ok | median ms | errors |');
md.push('|---|---|---|---|---|---|---|---|');
for (const x of menuScores) md.push(`| ${x.config} | ${x.model} | ${x.resolution} | ${x.dishRecall} | ${x.ocrErrorRate} | ${x.parseSuccessRate} | ${x.medianLatencyMs} | ${x.errors} |`);
md.push('\n## Recommended Production Config\n');
const fallbackModel = winner?.model === 'deepseek-v4.1-flash-1017' ? 'deepseek-v4.1-flash-1214' : 'deepseek-v4.1-flash-1017';
md.push(`- Primary shelf config: **${winner?.config || 'n/a'}** (model ${winner?.model}, thinking ${winner?.thinking}, ${winner?.pass}, ${winner?.resolution}px) with recall ${winner?.recall}, mean IoU ${winner?.meanIoU}.`);
md.push(`- Fallback model: **${fallbackModel}** (second model in matrix).`);
const bestMenu = [...menuScores].sort((a, b) => (b.dishRecall - a.dishRecall) || (a.medianLatencyMs - b.medianLatencyMs))[0];
md.push(`- Menu resolution: **${bestMenu?.config || 'n/a'}** (${bestMenu?.resolution}px, dish recall ${bestMenu?.dishRecall}, parse ok ${bestMenu?.parseSuccessRate}; 640/1024/1280 tested).`);
md.push(`- Prompt fixes: keep explicit per-100 g nutrition hint in Phase 2 evaluation; tighten box rule for duplicate suppression.`);
md.push('\n## Notes\n- Builder ≠ Scorer: raw model outputs are saved in `raw_results.json`; this scorecard is computed deterministically by `scripts/score-capability-phase2.mjs`.');
md.push('- Nutrition values are scored only where ground truth is non-null (FRG_11 empty frame has 0 GT items and must yield 0 predictions).');
fs.writeFileSync(path.join(OUT_DIR, 'report.md'), md.join('\n') + '\n');
console.log(`scored ${perConfig.length} shelf configs, ${menuScores.length} menu configs, missing ${missing.length}`);
console.log(`winner: ${winner?.config}`);
if (missing.length) { console.log('MISSING:', missing.slice(0, 10).join(', ')); }
