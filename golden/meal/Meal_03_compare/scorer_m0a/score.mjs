#!/usr/bin/env node
/**
 * Independent scorer for Contract #934 / card #935 (Live Compare M0a).
 * Grades raw bench output against golden/meal/Meal_03_compare/expected.json.
 * Does NOT reuse the builder's scoreRun(); own matching + aggregation.
 *
 * Rules (stated in the report):
 *  - name normalization: lowercase, strip punctuation, tokens length > 1
 *  - match rule: token Jaccard >= 0.40, greedy one-to-one (best pairs first)
 *  - tier -> level: 1 good, 2 neutral, 3 warning, 4 alert
 *  - nutrient keys: the 10 patient allowance keys, only expected > 0
 */
import fs from 'node:fs';
import path from 'node:path';

const RAW_DIR = process.argv[2];
const EXPECTED_PATH = process.argv[3];
const J_THRESHOLD = 0.4;
const ALLOWANCE = ['calories', 'saturatedFat', 'sodium', 'protein', 'carbohydrates', 'totalFibre', 'potassium', 'solubleFibre', 'addedSugar', 'transFat'];
const TIER_LEVEL = { 1: 'good', 2: 'neutral', 3: 'warning', 4: 'alert' };

if (!RAW_DIR || !EXPECTED_PATH) {
  console.error('usage: node score.mjs <rawDir> <expected.json>');
  process.exit(1);
}

function tokens(s) {
  return new Set(
    String(s || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 1),
  );
}
function jaccard(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}
function iou(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return null;
  const [ay0, ax0, ay1, ax1] = a.map(Number);
  const [by0, bx0, by1, bx1] = b.map(Number);
  const y0 = Math.max(ay0, by0), x0 = Math.max(ax0, bx0);
  const y1 = Math.min(ay1, by1), x1 = Math.min(ax1, bx1);
  if (y1 <= y0 || x1 <= x0) return 0;
  const inter = (y1 - y0) * (x1 - x0);
  const areaA = Math.max(0, ay1 - ay0) * Math.max(0, ax1 - ax0);
  const areaB = Math.max(0, by1 - by0) * Math.max(0, bx1 - bx0);
  return inter / (areaA + areaB - inter || 1);
}
function greedyMatch(expNames, liveLabels) {
  const pairs = [];
  expNames.forEach((n, ei) => liveLabels.forEach((l, li) => {
    const j = jaccard(n, l);
    if (j >= J_THRESHOLD) pairs.push({ ei, li, j });
  }));
  pairs.sort((a, b) => b.j - a.j);
  const usedE = new Set(), usedL = new Set(), out = [];
  for (const p of pairs) {
    if (usedE.has(p.ei) || usedL.has(p.li)) continue;
    usedE.add(p.ei); usedL.add(p.li); out.push(p);
  }
  return out;
}
function groupTierFromName(name) {
  const m = String(name || '').match(/Tier\s*([1-4])/i);
  return m ? Number(m[1]) : null;
}
function stats(arr) {
  const a = arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return { n: 0 };
  const q = (p) => {
    const idx = (a.length - 1) * p;
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (idx - lo);
  };
  return {
    n: a.length,
    median: +q(0.5).toFixed(2),
    p25: +q(0.25).toFixed(2),
    p75: +q(0.75).toFixed(2),
    min: +a[0].toFixed(2),
    max: +a[a.length - 1].toFixed(2),
    mean: +(a.reduce((s, x) => s + x, 0) / a.length).toFixed(2),
  };
}

const expectedAll = JSON.parse(fs.readFileSync(EXPECTED_PATH, 'utf8'));
const rawFiles = fs.readdirSync(RAW_DIR).filter((f) => f.endsWith('.json')).sort();

const perRun = [];
const allKeyErrors = Object.fromEntries(ALLOWANCE.map((k) => [k, []]));

for (const file of rawFiles) {
  const raw = JSON.parse(fs.readFileSync(path.join(RAW_DIR, file), 'utf8'));
  const expected = expectedAll.find((e) => e.setNum === raw.setNum);
  const out = raw.out || {};
  const liveItems = Array.isArray(out.items) ? out.items : [];
  const ranked = Array.isArray(out.ranked) ? out.ranked : [];
  const expItems = expected?.data?.items || [];
  const expGroups = expected?.data?.groups || [];
  const expNames = expItems.map((i) => i.name).filter(Boolean);
  const liveLabels = liveItems.map((i) => i.label || '');

  // --- label matching (greedy 1:1, J >= 0.4) ---
  const matches = greedyMatch(expNames, liveLabels);
  const labelRecall = expNames.length ? matches.length / expNames.length : null;
  const labelPrecision = liveLabels.length ? matches.length / liveLabels.length : null;
  const expToLiveItem = new Map(matches.map((m) => [m.ei, liveItems[m.li]]));
  const expToJ = new Map(matches.map((m) => [m.ei, m.j]));

  // --- top pick ---
  const recItem = liveItems.find((i) => i.id === out.recommendedId);
  const recJ = recItem ? jaccard(recItem.label, expected?.data?.recommendedOption) : 0;
  const topPick = recJ >= J_THRESHOLD ? 1 : 0;
  const recRanked = ranked.find((r) => r.id === out.recommendedId);
  const recRank = recRanked ? recRanked.rank : null;

  // --- tier agreement over matched (expected item -> live item) pairs that are ranked ---
  const rankedById = new Map(ranked.map((r) => [r.id, r]));
  const tierPairs = [];
  matches.forEach((m) => {
    const expItem = expItems[m.ei];
    const liveItem = liveItems[m.li];
    const r = rankedById.get(liveItem.id);
    if (!r) return;
    let tier = expItem?.tier;
    if (!tier) {
      // fallback: tier prefix of the group containing this expected item
      const gi = expGroups.find((g) => (g.scoutItemIndices || []).includes(m.ei));
      tier = gi ? groupTierFromName(gi.groupName) : null;
    }
    if (!tier) return;
    tierPairs.push({ expName: expItem.name, liveLabel: liveItem.label, j: m.j, expectedLevel: TIER_LEVEL[tier], liveLevel: r.level, agree: TIER_LEVEL[tier] === r.level });
  });
  const tierAgreeRate = tierPairs.length ? tierPairs.filter((p) => p.agree).length / tierPairs.length : null;
  const tierAdjacentRate = tierPairs.length ? tierPairs.filter((p) => {
    const order = ['good', 'neutral', 'warning', 'alert'];
    return Math.abs(order.indexOf(p.expectedLevel) - order.indexOf(p.liveLevel)) <= 1;
  }).length / tierPairs.length : null;

  // --- nutrient error: per expected group, best-matching ranked live entry via member item names ---
  const groupNutrients = [];
  for (const g of expGroups) {
    const memberIdxs = g.scoutItemIndices || [];
    const candidates = [];
    for (const ei of memberIdxs) {
      const liveItem = expToLiveItem.get(ei);
      const r = liveItem ? rankedById.get(liveItem.id) : null;
      if (r) candidates.push({ r, j: expToJ.get(ei) });
    }
    if (!candidates.length) continue;
    candidates.sort((a, b) => b.j - a.j);
    const r = candidates[0].r;
    const errs = {};
    for (const k of ALLOWANCE) {
      const ev = Number(g.averageNutrients?.[k]);
      const lv = Number(r.approxNutrients?.[k]);
      if (!(ev > 0) || !Number.isFinite(lv)) continue;
      const rel = Math.abs(lv - ev) / ev;
      errs[k] = rel;
      allKeyErrors[k].push(rel);
    }
    const vals = Object.values(errs);
    groupNutrients.push({
      groupName: g.groupName,
      matchedRanked: r.id,
      keys: Object.keys(errs).length,
      mape: vals.length ? vals.reduce((s, x) => s + x, 0) / vals.length : null,
      errs,
    });
  }
  const groupMapes = groupNutrients.map((g) => g.mape).filter((x) => typeof x === 'number');
  const nutrientMape = groupMapes.length ? groupMapes.reduce((s, x) => s + x, 0) / groupMapes.length : null;

  // --- box IoU: per expected group vs the matched live item with the best J ---
  const boxIous = [];
  for (const g of expGroups) {
    const memberIdxs = g.scoutItemIndices || [];
    let best = null;
    for (const ei of memberIdxs) {
      const liveItem = expToLiveItem.get(ei);
      if (!liveItem) continue;
      const j = expToJ.get(ei);
      if (!best || j > best.j) best = { liveItem, j };
    }
    if (!best) continue;
    const v = iou(g.boundingBox2D, best.liveItem.box_2d);
    if (v !== null) boxIous.push(v);
  }
  const boxIou = boxIous.length ? boxIous.reduce((s, x) => s + x, 0) / boxIous.length : null;

  perRun.push({
    file, setNum: raw.setNum, resolution: raw.resolution, wallMs: raw.wallMs,
    items: liveItems.length, ranked: ranked.length,
    expectedItems: expNames.length, matched: matches.length,
    labelRecall, labelPrecision, topPick, recJ: +recJ.toFixed(2), recRank,
    tierPairs: tierPairs.length, tierAgreeRate, tierAdjacentRate,
    groupsExpected: expGroups.length, groupsNutrientMatched: groupNutrients.length,
    nutrientMape, boxGroups: boxIous.length, boxIou,
    groupNutrients,
  });
}

// ---------- aggregates ----------
function agg(runs) {
  return {
    n: runs.length,
    labelRecall: stats(runs.map((r) => r.labelRecall)),
    labelPrecision: stats(runs.map((r) => r.labelPrecision)),
    topPick: runs.length ? +(runs.reduce((s, r) => s + r.topPick, 0) / runs.length).toFixed(2) : null,
    tierAgree: stats(runs.map((r) => r.tierAgreeRate)),
    tierAdjacent: stats(runs.map((r) => r.tierAdjacentRate)),
    nutrientMape: stats(runs.map((r) => r.nutrientMape)),
    boxIou: stats(runs.map((r) => r.boxIou)),
  };
}
const resolutions = [...new Set(perRun.map((r) => r.resolution))].sort((a, b) => a - b);
const byRes = {};
for (const res of resolutions) byRes[res] = agg(perRun.filter((r) => r.resolution === res));
const overall = agg(perRun);

const worstKey = Object.entries(allKeyErrors)
  .map(([k, v]) => ({ key: k, ...stats(v) }))
  .filter((x) => x.n > 0)
  .sort((a, b) => b.median - a.median);

const result = { runs: perRun, byRes, overall, perKeyError: worstKey };
fs.writeFileSync(path.join(path.dirname(RAW_DIR), 'scores.json'), JSON.stringify(result, null, 2));

// per-set summary (average across resolutions per set)
const sets = [...new Set(perRun.map((r) => r.setNum))].sort((a, b) => a - b);
console.log('| Set | Items (exp/live) | Matched | Recall | Precision | Top pick | Tier agree (n) | Nutri MAPE (groups) | Box IoU (groups) |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const s of sets) {
  const rs = perRun.filter((r) => r.setNum === s);
  const avg = (f) => {
    const v = rs.map(f).filter((x) => typeof x === 'number');
    return v.length ? (v.reduce((a, b) => a + b, 0) / v.length) : null;
  };
  const fmt = (x) => (typeof x === 'number' ? x.toFixed(2) : '-');
  const exp = rs[0].expectedItems;
  const live = rs.map((r) => r.items).join('/');
  console.log(`| ${s} | ${exp}/${live} | ${rs.map((r) => r.matched).join('/')} | ${fmt(avg((r) => r.labelRecall))} | ${fmt(avg((r) => r.labelPrecision))} | ${rs.map((r) => r.topPick).join('/')} | ${fmt(avg((r) => r.tierAgreeRate))} (${rs.map((r) => r.tierPairs).join('/')}) | ${fmt(avg((r) => r.nutrientMape))} (${rs.map((r) => r.groupsNutrientMatched).join('/')}) | ${fmt(avg((r) => r.boxIou))} (${rs.map((r) => r.boxGroups).join('/')}) |`);
}
console.log('\nAggregates per resolution:');
for (const res of resolutions) {
  const a = byRes[res];
  console.log(`- ${res}px: n=${a.n} recall=${JSON.stringify(a.labelRecall)} precision=${JSON.stringify(a.labelPrecision)} topPick=${a.topPick} tierAgree=${JSON.stringify(a.tierAgree)} nutrientMape=${JSON.stringify(a.nutrientMape)} boxIoU=${JSON.stringify(a.boxIou)}`);
}
console.log('\nOverall:');
console.log(JSON.stringify(overall, null, 2));
console.log('\nPer-key relative error (median desc):');
for (const k of worstKey) console.log(`- ${k.key}: n=${k.n} median=${k.median} p75=${k.p75} max=${k.max}`);
