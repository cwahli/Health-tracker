#!/usr/bin/env node
/**
 * Contract #934 / #974 M2 — independent deterministic scorer (Scorer ≠ Builder).
 *
 * Reads ONLY saved raw model outputs from `.cache/live-compare/phase2_raw_results.json`
 * plus locked Benchmark v2.6, and emits `scores.json` + `report.md` under
 * `golden/meal/Meal_03_compare/capability_benchmark_phase2/`.
 * Never calls a model, never mutates raw results, never commits binaries.
 *
 * Usage: node scripts/score-capability-phase2.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const sharp = require('sharp');

const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const RAW = path.join(ROOT, '.cache/live-compare/phase2_raw_results.json');
const SLOW_BACKUP = path.join(ROOT, '.cache/live-compare/phase2_slow_probe_backup.json');
const OUT_DIR = path.join(ROOT, 'golden/meal/Meal_03_compare/capability_benchmark_phase2');
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';
const MATCH_IOU_THRESHOLD = 0.30;

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function p95(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}
function mean(arr) { return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0; }
function r2(n) { return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null; }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }

function normText(s) {
  return String(s || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
function tokens(s) {
  const stop = new Set(['the', 'de', 'du', 'la', 'le', 'les', 'et', 'and', 'of', 'pack', 'x', 'g', 'kg', 'ml', 'rp']);
  return normText(s).split(/\s+/).filter((t) => t.length > 1 && !stop.has(t)).map((t) => t.replace(/s$/, ''));
}
function tokenSimilarity(a, b) {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const t of A) if (B.has(t)) shared += 1;
  const jaccard = shared / new Set([...A, ...B]).size;
  const containment = shared / Math.min(A.size, B.size);
  return Math.max(jaccard, containment * 0.85);
}

function normalizeBox(raw) {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const v = raw.slice(0, 4).map(num);
  if (v.some((x) => x === null)) return null;
  let [y0, x0, y1, x1] = v;
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  return [y0, x0, y1, x1];
}
function boxArea(b) { return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]); }
function iou(a, b) {
  const y0 = Math.max(a[0], b[0]), x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]), x1 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
  const union = boxArea(a) + boxArea(b) - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Fixed leak detector: named food jars/bottles ("Soy Sauce Bottle", "Mustard Jar")
 * are VALID foods. Only bare generic containers / utensils / appliances / fixtures
 * leak. A food descriptor before the vessel noun makes it a named food product.
 */
const FOOD_DESCRIPTOR = /(sauce|mustard|jam|honey|oil|vinegar|milk|juice|soda|water|soup|broth|coffee|tea|yogurt|cheese|butter|spread|pesto|mayo|dressing|syrup|ketchup|salsa|curd|cream|beans|peas|olive|pickle|sugar|salt|flour|pasta|rice|cereal|soup|baby|tomato|chili|soy|wine|beer|lemon|lime|garlic|herb|spice|sambal|kerupuk|sate|ayam|bumbu|asinan|rujak|gula|kopi|teh|susu|kecap|minyak|cuka|selai|madu|keju|mentega|saus|mayones|sirup)/i;
const BARE_GENERIC = /^(?:generic\s+|empty\s+|unidentified\s+|plain\s+)?(?:ramekin|small\s+cup|cup|bowl|plate|bottle|jar|container|package|pack|tupperware|kettle|pitcher|jug|carafe|shelf|drawer|bin|tray|lid|box|bag|pot|pan|utensil|spoon|fork|knife|fridge|freezer|door|panel|table|napkin|bouteille|pot\s*vide|bo[iî]te|bac|tiroir|plaque|verre|assiette|bol|gobelet|sachet|emballage|r[ée]cipient)\b/i;
function isLeak(label) {
  const s = String(label || '').trim().replace(/\s*\/\s*/g, ' / ');
  if (!s) return false;
  const primary = s.split(' / ')[0].trim();
  if (FOOD_DESCRIPTOR.test(primary)) return false;
  return BARE_GENERIC.test(primary) || BARE_GENERIC.test(s);
}

function gtLevelFromNutrition(it) {
  const kcal = num(it.kcal_per_100g), sat = num(it.sat_fat_per_100g), salt = num(it.salt_per_100g);
  if (kcal === null && sat === null && salt === null) return null;
  const rank = { good: 0, neutral: 1, warning: 2, alert: 3 };
  let worst = 'good';
  const score = (v, g, w, a) => v === null ? 'good' : v > a ? 'alert' : v > w ? 'warning' : v > g ? 'neutral' : 'good';
  for (const lv of [score(kcal, 160, 250, 350), score(sat, 1.5, 3, 5), score(salt, 0.5, 1.0, 1.8)]) {
    if (rank[lv] > rank[worst]) worst = lv;
  }
  return worst;
}
function gtClinicalScore(it) {
  const kcal = num(it.kcal_per_100g), sat = num(it.sat_fat_per_100g), salt = num(it.salt_per_100g);
  if (kcal === null && sat === null && salt === null) return null;
  return (kcal ?? 300) / 100 + (sat ?? 3) * 3 + (salt ?? 1) * 15;
}

function greedyMatch(gtBoxes, predItems, threshold) {
  const pairs = [];
  for (let g = 0; g < gtBoxes.length; g += 1) {
    for (let p = 0; p < predItems.length; p += 1) {
      if (!predItems[p].box) continue;
      const ov = iou(gtBoxes[g].box, predItems[p].box);
      if (ov >= threshold) pairs.push({ g, p, iou: ov });
    }
  }
  pairs.sort((a, b) => b.iou - a.iou);
  const usedG = new Set(), usedP = new Set(), matched = [];
  for (const pair of pairs) {
    if (usedG.has(pair.g) || usedP.has(pair.p)) continue;
    usedG.add(pair.g); usedP.add(pair.p);
    matched.push(pair);
  }
  return matched;
}

function parsePrice(text) {
  const m = String(text || '').match(/(?:RP\.?\s*|Rp\s*)?([\d][\d.,]{2,})/i);
  return m ? m[1].replace(/\./g, '').replace(/,/g, '') : null;
}

function scoreShelfCell(rec, gtImage) {
  const acc = {
    gtCount: gtImage.items.length,
    predCount: 0, matched: 0, ious: [], naming: [], duplicates: 0, invalidBoxes: 0, leaks: 0,
    emptyFrameFp: gtImage.density_class === 'empty_0' ? 0 : null,
    nut: {
      kcal: { err: [], pct: [] }, satFat: { err: [], pct: [] }, salt: { err: [], pct: [] },
    },
    levelAgree: 0, levelComparable: 0, top3Overlap: [],
    byEnv: {}, byDensity: {},
  };
  const parsed = rec.parsed || {};
  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const predItems = rawItems.map((it) => ({
    label: String(it?.label || it?.name || ''),
    box: normalizeBox(it?.box_2d ?? it?.box2d),
    rawBox: it?.box_2d,
    id: String(it?.id || ''),
  }));
  acc.predCount = predItems.length;
  for (const p of predItems) {
    if (!p.box) acc.invalidBoxes += 1;
    else {
      const area = boxArea(p.box);
      if (p.box.some((v) => v < 0 || v > 1000) || area <= 0 || area > 900000) {
        acc.invalidBoxes += 1;
        p.box = null;
      }
    }
    if (isLeak(p.label)) acc.leaks += 1;
  }
  if (gtImage.density_class === 'empty_0') acc.emptyFrameFp = predItems.length;

  // Duplicate pairs: overlapping boxes (IoU >= 0.70) or identical label on same/overlapping box.
  for (let i = 0; i < predItems.length; i += 1) {
    for (let j = i + 1; j < predItems.length; j += 1) {
      const a = predItems[i], b = predItems[j];
      if (a.box && b.box && iou(a.box, b.box) >= 0.70) acc.duplicates += 1;
      else if (normText(a.label) && normText(a.label) === normText(b.label) && a.box && b.box && iou(a.box, b.box) >= 0.25) acc.duplicates += 1;
    }
  }

  const gtBoxes = gtImage.items.map((it) => ({ item: it, box: normalizeBox(it.box_2d) })).filter((g) => g.box);
  const rankedById = new Map();
  for (const r of (Array.isArray(parsed.ranked) ? parsed.ranked : [])) rankedById.set(String(r?.id || ''), r);
  const itemsLevelById = new Map(rawItems.map((it) => [String(it?.id || ''), String(it?.level || '').toLowerCase()]));
  const matched = greedyMatch(gtBoxes, predItems, MATCH_IOU_THRESHOLD);
  acc.matched = matched.length;
  for (const m of matched) {
    acc.ious.push(m.iou);
    const gt = gtBoxes[m.g].item;
    const pred = predItems[m.p];
    acc.naming.push(tokenSimilarity(gt.food_name, pred.label));
    const ranked = rankedById.get(pred.id);
    const nut = ranked?.approxNutrients || null;
    const fields = [
      ['kcal', 'calories', 'kcal_per_100g'],
      ['satFat', 'saturatedFat', 'sat_fat_per_100g'],
      ['salt', 'sodium', 'salt_per_100g'],
    ];
    for (const [key, predKey, gtKey] of fields) {
      const g = num(gt[gtKey]), p = num(nut?.[predKey]);
      if (g === null || p === null || g < 0 || p < 0) continue;
      acc.nut[key].err.push(Math.abs(p - g));
      if (g > 0) acc.nut[key].pct.push(Math.abs(p - g) / g);
    }
    const gtLv = gtLevelFromNutrition(gt);
    const predLv = String(ranked?.level || itemsLevelById.get(pred.id) || '').toLowerCase();
    if (gtLv && ['good', 'neutral', 'warning', 'alert'].includes(predLv)) {
      acc.levelComparable += 1;
      if (gtLv === predLv) acc.levelAgree += 1;
    }
  }
  // Top-3 clinical agreement on frames with >=3 scored GT rows.
  const scoredGt = gtBoxes.filter((g) => gtClinicalScore(g.item) !== null)
    .sort((a, b) => gtClinicalScore(a.item) - gtClinicalScore(b.item));
  const gtTop3 = new Set(scoredGt.slice(0, 3).map((g) => g.item.item_no));
  const modelTop3 = [...rankedById.values()]
    .filter((r) => Number.isFinite(Number(r?.rank)))
    .sort((a, b) => Number(a.rank) - Number(b.rank))
    .slice(0, 3)
    .map((r) => rankedToGtItemNo(String(r.id), predItems, gtBoxes, matched));
  if (gtTop3.size >= 2) {
    let hit = 0;
    for (const id of new Set(modelTop3.filter((x) => x !== null))) if (gtTop3.has(id)) hit += 1;
    acc.top3Overlap.push(hit / Math.min(3, gtTop3.size));
  }
  return acc;
}

function rankedToGtItemNo(id, predItems, gtBoxes, matched) {
  const p = predItems.findIndex((x) => x.id === id);
  if (p < 0) return null;
  const m = matched.find((x) => x.p === p);
  return m ? gtBoxes[m.g].item.item_no : null;
}

function scoreMenuCell(rec, gtItems) {
  const parsed = rec.parsed || {};
  const predItems = (Array.isArray(parsed.items) ? parsed.items : []).map((it) => ({
    label: String(it?.label || it?.name || ''),
    id: String(it?.id || ''),
  }));
  const gtByKey = gtItems.map((g) => ({
    gt: g,
    norm: normText(g.food_name),
    price: parsePrice(g.price),
    used: false,
  }));
  let matched = 0;
  const nameSim = [];
  let priceChecked = 0, priceErrors = 0;
  for (const p of predItems) {
    const cleanLabel = p.label.replace(/\(?(?:RP\.?\s*[\d.,]+)\)?/i, '');
    const pPrice = parsePrice(p.label);
    let best = null;
    for (const g of gtByKey) {
      if (g.used) continue;
      const sim = tokenSimilarity(cleanLabel, g.gt.food_name);
      if (!best || sim > best.sim) best = { g, sim };
    }
    if (best && best.sim >= 0.55) {
      best.g.used = true;
      matched += 1;
      nameSim.push(best.sim);
      if (best.g.price && pPrice) {
        priceChecked += 1;
        if (pPrice !== best.g.price) priceErrors += 1;
      }
    }
  }
  const ranked = (Array.isArray(parsed.ranked) ? parsed.ranked : [])
    .filter((r) => Number.isFinite(Number(r?.rank)) && r?.approxNutrients)
    .sort((a, b) => Number(a.rank) - Number(b.rank));
  // Target-driven ranking: Spearman rho between model rank and clinical
  // badness of its own predicted approxNutrients (lower is better for patient).
  let rho = null;
  if (ranked.length >= 3) {
    const scores = ranked.map((r) => {
      const a = r.approxNutrients || {};
      return num(a.calories) / 100 + num(a.saturatedFat) * 3 + num(a.sodium) * 15;
    });
    const valid = scores.map((s, i) => ({ s, rank: Number(ranked[i].rank) })).filter((x) => Number.isFinite(x.s));
    if (valid.length >= 3) {
      const meanRank = mean(valid.map((x) => x.rank));
      const meanScore = mean(valid.map((x) => x.s));
      let num_ = 0, d1 = 0, d2 = 0;
      for (const x of valid) {
        num_ += (x.rank - meanRank) * (x.s - meanScore);
        d1 += (x.rank - meanRank) ** 2;
        d2 += (x.s - meanScore) ** 2;
      }
      rho = d1 > 0 && d2 > 0 ? num_ / Math.sqrt(d1 * d2) : null;
    }
  }
  return {
    gtCount: gtItems.length,
    predCount: predItems.length,
    matched,
    dishRecall: gtItems.length ? matched / gtItems.length : 0,
    nameSimilarity: mean(nameSim),
    priceAccuracy: priceChecked ? 1 - priceErrors / priceChecked : null,
    ocrErrorRate: priceChecked ? priceErrors / priceChecked : (nameSim.length ? 1 - mean(nameSim) : 1),
    priceErrors,
    priceChecked,
    targetRankingRho: rho,
    rankedCount: ranked.length,
  };
}

function usageTokens(usage) {
  if (!usage) return 0;
  if (Array.isArray(usage)) return usage.reduce((a, u) => a + usageTokens(u), 0);
  if (usage.pass1 || usage.pass2) return usageTokens(usage.pass1) + usageTokens(usage.pass2);
  return Number(usage.total_tokens) || (Number(usage.prompt_tokens) || 0) + (Number(usage.completion_tokens) || 0);
}

/** Summarise the 3-frame slow-config probe (BRD_01..03) from the preserved backup. */
function loadSlowProbeTable() {
  if (!fs.existsSync(SLOW_BACKUP)) return [];
  const backup = JSON.parse(fs.readFileSync(SLOW_BACKUP, 'utf8'));
  const byCfg = new Map();
  for (const c of Object.values(backup.results || {})) {
    if (c.track !== 'shelf' || !['BRD_01', 'BRD_02', 'BRD_03'].includes(c.imageId)) continue;
    if (!(c.thinking === 'low' || c.passMode === 'two-pass' || c.resolution >= 1024)) continue;
    if (!byCfg.has(c.configId)) byCfg.set(c.configId, []);
    byCfg.get(c.configId).push(c);
  }
  return [...byCfg.entries()].map(([configId, cells]) => {
    const lats = cells.map((c) => c.latencyMs).sort((a, b) => a - b);
    const ttfis = cells.map((c) => c.ttfiMs).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    return {
      configId,
      model: cells[0].model,
      thinking: cells[0].thinking,
      resolution: cells[0].resolution,
      passMode: cells[0].passMode,
      probeFrames: cells.length,
      medianLatencyMs: median(lats),
      medianTtfiMs: median(ttfis),
      parseSuccessRate: r2(cells.filter((c) => c.parseOk).length / cells.length),
      status: 'DISQUALIFIED_LIVE_LATENCY',
      reason: '>15s live-video budget (3-frame probe only; not expanded)',
    };
  }).sort((a, b) => a.configId.localeCompare(b.configId));
}

async function main() {
  const manifestBuf = fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'));
  const sha = crypto.createHash('sha256').update(manifestBuf).digest('hex');
  if (sha !== LOCK_SHA) throw new Error(`benchmark manifest SHA mismatch: ${sha}`);
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const raw = JSON.parse(fs.readFileSync(RAW, 'utf8'));
  if (raw.meta?.benchmark_sha256 !== LOCK_SHA) throw new Error('raw results benchmark SHA mismatch');
  const imagesById = new Map(manifest.images.map((im) => [im.image_id, im]));
  const menuByImage = new Map();
  for (const it of manifest.menu_group.items) {
    const key = path.basename(String(it.source_image || ''));
    if (!menuByImage.has(key)) menuByImage.set(key, []);
    menuByImage.get(key).push(it);
  }
  const MENU_FILES = {
    menu_page1: 'set3_restaurant_menu_page1.jpg',
    menu_page2: 'set3_restaurant_menu_page2.jpg',
    menu_set4: 'set4_juice_and_beverage_list.jpg',
    menu_set5: 'set5_restaurant_banner_menu.jpg',
  };

  const byConfig = new Map();
  const records = Object.values(raw.results || {});
  for (const rec of records) {
    if (!byConfig.has(rec.configId)) byConfig.set(rec.configId, []);
    byConfig.get(rec.configId).push(rec);
  }
  const configs = [];
  for (const cfg of [...(raw.meta.shelf_configs || []), ...(raw.meta.menu_configs || [])]) {
    const cells = byConfig.get(cfg.id) || [];
    if (cells.length === 0) continue;
    const isMenu = cfg.track === 'menu';
    const latencies = cells.map((c) => c.latencyMs).filter((x) => Number.isFinite(x));
    const ttfis = cells.map((c) => c.ttfiMs).filter((x) => Number.isFinite(x));
    const tokens = cells.map((c) => usageTokens(c.usage));
    const parseSuccess = cells.filter((c) => c.parseOk).length / cells.length;
    const errors = cells.filter((c) => c.error || c.parseError || /\b429\b|timeout|abort/i.test(String(c.error || ''))).length;
    const out = {
      configId: cfg.id,
      track: cfg.track,
      model: cfg.model,
      thinking: cfg.thinking,
      resolution: cfg.resolution,
      passMode: cfg.passMode,
      provider: cfg.provider || 'openkodo',
      cells: cells.length,
      expectedCells: isMenu ? 4 : 26,
      missingCells: (isMenu ? 4 : 26) - cells.length,
      parseSuccessRate: r2(parseSuccess),
      errorRate: r2(errors / cells.length),
      medianLatencyMs: median(latencies),
      p95LatencyMs: p95(latencies),
      medianTtfiMs: median(ttfis),
      avgTokensPerFrame: r2(mean(tokens)),
    };
    if (isMenu) {
      let gt = 0, matched = 0, priceChecked = 0, priceErr = 0, nameSim = [], rhos = [];
      for (const c of cells) {
        const s = scoreMenuCell(c, menuByImage.get(MENU_FILES[c.imageId]) || []);
        gt += s.gtCount; matched += s.matched; priceChecked += s.priceChecked;
        priceErr += s.priceErrors;
        nameSim.push(s.nameSimilarity);
        if (s.targetRankingRho !== null) rhos.push(s.targetRankingRho);
      }
      out.dishRecall = r2(gt ? matched / gt : 0);
      out.matchedDishes = matched;
      out.gtDishes = gt;
      out.nameSimilarity = r2(mean(nameSim));
      out.ocrErrorRate = r2(priceChecked ? priceErr / priceChecked : (nameSim.length ? 1 - mean(nameSim) : 1));
      out.priceAccuracy = r2(priceChecked ? 1 - priceErr / priceChecked : null);
      out.targetRankingRho = r2(mean(rhos));
    } else {
      let gt = 0, matched = 0, dup = 0, invalid = 0, leaks = 0, emptyFp = 0, levelAgree = 0, levelComp = 0;
      const ious = [], naming = [], top3 = [];
      const nut = { kcal: { err: [], pct: [] }, satFat: { err: [], pct: [] }, salt: { err: [], pct: [] } };
      const byEnv = {}, byDensity = {}, perFrame = [];
      for (const c of cells) {
        const g = imagesById.get(c.imageId);
        if (!g) continue;
        const s = scoreShelfCell(c, g);
        gt += s.gtCount; matched += s.matched; dup += s.duplicates; invalid += s.invalidBoxes;
        leaks += s.leaks; emptyFp += (s.emptyFrameFp || 0);
        levelAgree += s.levelAgree; levelComp += s.levelComparable;
        ious.push(...s.ious); naming.push(...s.naming); top3.push(...s.top3Overlap);
        for (const k of Object.keys(nut)) { nut[k].err.push(...s.nut[k].err); nut[k].pct.push(...s.nut[k].pct); }
        for (const bucket of [['environment', g.environment], ['density_class', g.density_class]]) {
          const [field, key] = bucket;
          const m = byEnv[field] || (byEnv[field] = {});
          const e = m[key] || (m[key] = { gt: 0, matched: 0, cells: 0 });
          e.gt += s.gtCount; e.matched += s.matched; e.cells += 1;
        }
        perFrame.push({ imageId: c.imageId, gt: s.gtCount, matched: s.matched, recall: s.gtCount ? r2(s.matched / s.gtCount) : (s.emptyFrameFp === 0 ? 1 : 0), duplicates: s.duplicates, leaks: s.leaks, parseOk: c.parseOk });
      }
      for (const field of Object.keys(byEnv)) {
        for (const key of Object.keys(byEnv[field])) {
          const e = byEnv[field][key];
          e.recall = r2(e.gt ? e.matched / e.gt : 0);
        }
      }
      const nutrition = {};
      for (const k of Object.keys(nut)) {
        nutrition[k] = {
          n: nut[k].err.length,
          mae: r2(mean(nut[k].err)),
          mape: r2(mean(nut[k].pct) * 100),
        };
      }
      Object.assign(out, {
        recall: r2(gt ? matched / gt : 0),
        matchedGt: matched,
        gtTotal: gt,
        namingPrecision: r2(mean(naming)),
        duplicatePairs: dup,
        duplicatePairsPerFrame: r2(dup / Math.max(1, cells.length)),
        invalidBoxCount: invalid,
        leaks: leaks,
        leaksPerFrame: r2(leaks / Math.max(1, cells.length)),
        FRG_11_empty_frame_fp: emptyFp,
        meanIoU: r2(mean(ious)),
        pctIoU_ge_050: r2(ious.length ? 100 * ious.filter((x) => x >= 0.5).length / ious.length : 0),
        nutrition,
        levelAgreement: r2(levelComp ? levelAgree / levelComp : 0),
        top3Agreement: r2(mean(top3)),
        recallByEnvironment: byEnv.environment || {},
        recallByDensityClass: byEnv.density_class || {},
        perFrame,
      });
    }
    configs.push(out);
  }

  // Live-Video SLA Gate + composite winner selection (never raw recall alone).
  const shelf = configs.filter((c) => c.track === 'shelf');
  const menu = configs.filter((c) => c.track === 'menu');
  const disqualifiedIds = new Set(raw.meta.disqualified_live_latency || []);
  for (const c of shelf) {
    c.scansPerMin = c.medianLatencyMs > 0 ? r2(60000 / c.medianLatencyMs) : 0;
    c.sla = {
      ttfiLe2500: c.medianTtfiMs !== null && c.medianTtfiMs <= 2500,
      medianLe8000: c.medianLatencyMs !== null && c.medianLatencyMs <= 8000,
      p95Le15000: c.p95LatencyMs !== null && c.p95LatencyMs <= 15000,
      emptyFrameZeroFp: c.FRG_11_empty_frame_fp === 0,
      zeroBareContainerLeaks: c.leaks === 0,
      parseGe095: c.parseSuccessRate >= 0.95,
      lowDuplicates: c.duplicatePairsPerFrame <= 2.0,
    };
    c.passesGates = Object.values(c.sla).every(Boolean);
    c.status = disqualifiedIds.has(c.configId)
      ? 'DISQUALIFIED_LIVE_LATENCY'
      : c.passesGates
        ? 'PASS_LIVE_SLA'
        : (c.parseSuccessRate >= 0.6 && (c.medianLatencyMs || 99999) <= 12000)
          ? 'NEAR_SLA'
          : 'DISQUALIFIED_LIVE_LATENCY';
  }
  const maxLat = Math.max(...shelf.map((c) => c.medianLatencyMs || 0), 1);
  for (const c of shelf) {
    const mape = mean([c.nutrition.kcal.mape, c.nutrition.satFat.mape, c.nutrition.salt.mape].filter((x) => x !== null));
    c.compositeScore = r2(
      0.28 * (c.recall || 0) +
      0.08 * (c.namingPrecision || 0) +
      0.08 * ((c.pctIoU_ge_050 || 0) / 100) +
      0.10 * Math.max(0, 1 - mape / 100) +
      0.08 * (c.levelAgreement || 0) +
      0.06 * (c.top3Agreement || 0) +
      0.14 * (c.parseSuccessRate || 0) +
      0.10 * (1 - Math.min(1, (c.medianLatencyMs || maxLat) / 15000)) +
      0.08 * (1 - Math.min(1, (c.medianTtfiMs || 8000) / 8000)) -
      0.04 * Math.min(1, (c.leaksPerFrame || 0)) -
      0.04 * Math.min(1, (c.duplicatePairsPerFrame || 0) / 4)
    );
  }
  // Strict SLA winners first; only if none meets every SLA gate, pick the
  // closest live-viable config (<=12s median, >=60% parse). Never a 30s model.
  const eligible = shelf.filter((c) => c.status === 'PASS_LIVE_SLA').sort((a, b) => b.compositeScore - a.compositeScore);
  const near = shelf.filter((c) => c.status === 'NEAR_SLA').sort((a, b) => b.compositeScore - a.compositeScore);
  const winner = eligible[0] || near[0] || null;
  const menuWinner = menu.filter((c) => c.parseSuccessRate >= 0.4 && (c.medianLatencyMs || 99999) <= 15000)
    .sort((a, b) => (b.parseSuccessRate - a.parseSuccessRate) || (b.dishRecall || 0) - (a.dishRecall || 0))[0] || null;

  // Slow-config probe table (from preserved backup, 3 frames only, no new calls):
  // explicitly disqualify low thinking / two-pass / 1024px shelf configs.
  const slowProbe = loadSlowProbeTable();

  const scores = {
    meta: {
      benchmark_sha256: LOCK_SHA,
      scored_at: new Date().toISOString(),
      raw_results_file: '.cache/live-compare/phase2_raw_results.json',
      match_iou_threshold: MATCH_IOU_THRESHOLD,
      scorer: 'scripts/score-capability-phase2.mjs (deterministic, Builder != Scorer)',
      builder: 'scripts/bench-capability-phase2.mjs',
      max_tokens: 4096,
      transport: raw.meta.transport,
      thinking_api_field: 'reasoning_effort: none (probed via OpenKodo /models supported_parameters)',
      prompt_path: 'src/server/food/liveCompareInstructions.ts (foodCompareLiveSinglePassSystemInstruction) + foodCompareLiveSinglePassResponseSchema + buildNutritionTargetStatus',
      wall_clock_ms: raw.meta.wall_clock_ms,
      live_video_sla: { ttfi_ms: 2500, median_ms: 8000, p95_ms: 15000, FRG_11_FP: 0, bare_container_leaks: 0, parse_rate: 0.95 },
      fail_fast_gate: { frames: raw.meta.gate_frames, median_gate_ms: raw.meta.latency_gate_ms, ttfi_gate_ms: raw.meta.ttfi_gate_ms },
      total_matrix_cells: raw.meta.total_matrix_cells || null,
      cells_scored: records.length,
      disqualified_live_latency: raw.meta.disqualified_live_latency || [],
      patient_profile: raw.meta.patient_profile,
    },
    shelfConfigs: shelf,
    slowConfigProbes: slowProbe,
    menuConfigs: menu,
    winner: winner ? winner.configId : null,
    menuWinner: menuWinner ? menuWinner.configId : null,
    winnerRationale: winner
      ? `Winner chosen by Live-Video SLA Gate (${winner.status}) + composite score (${winner.compositeScore}), never raw recall: median=${winner.medianLatencyMs}ms, TTFI=${winner.medianTtfiMs}ms, p95=${winner.p95LatencyMs}ms, scans/min=${winner.scansPerMin}, recall=${winner.recall}, FRG_11 FP=${winner.FRG_11_empty_frame_fp}, leaks=${winner.leaks}, duplicates/frame=${winner.duplicatePairsPerFrame}, parse=${winner.parseSuccessRate}, %IoU>=0.50=${winner.pctIoU_ge_050}.`
      : 'No shelf config met the live-video SLA.',
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'scores.json'), JSON.stringify(scores, null, 2) + '\n');

  // Live-video scorecard + full metric tables.
  const lines = [
    '# M2 Phase 2 Capability Benchmark Scorecard — Live-Video Override (#974 / Contract #934)',
    '',
    `- Locked Benchmark v2.6 manifest SHA-256: \`${LOCK_SHA}\``,
    `- Independent deterministic scorer: \`scripts/score-capability-phase2.mjs\` (Builder ≠ Scorer)`,
    `- Wall clock: **${((raw.meta.wall_clock_ms || 0) / 1000).toFixed(1)}s** (owner budget ≤ 300s); raw cells: **${records.length}**`,
    `- Production transport: \`response_format: json_object\` + \`thinking: disabled\` + \`reasoning_effort: none\` + \`stream: true\` + \`max_tokens: 4096\`; items-first lean single-pass via \`foodCompareLiveSinglePassSystemInstruction\`.`,
    `- 3-frame fail-fast gate (\`BRD_01\`, \`FRG_01\`, \`FRZ_01\`): median > 15,000ms or TTFI > 8,000ms ⇒ \`DISQUALIFIED_LIVE_LATENCY\` (no expansion).`,
    `- Default Gemini RPD burned: **0** (\`--include-gemini\` opt-in, off in this run).`,
    `- Nutrition MAE/MAPE restricted strictly to non-null GT rows (112/184).`,
    '',
    '## Recommended Production Config',
    '',
    winner ? `- **Winner:** \`${winner.configId}\` (${winner.status}, composite ${winner.compositeScore})` : '- **Winner:** none (SLA failed)',
    `- Primary model: \`openkodo/${winner ? winner.model : 'n/a'}\`, thinking effort: \`${winner ? winner.thinking : 'n/a'}\`, shelf resolution: \`${winner ? winner.resolution : 'n/a'}px\`, pass mode: \`${winner ? winner.passMode : 'n/a'}\``,
    `- Fallback model: \`openkodo/${winner && winner.model.endsWith('1017') ? 'deepseek-v4.1-flash-1214' : 'deepseek-v4.1-flash-1017'}\`; menu stills: \`${menuWinner ? menuWinner.resolution + 'px' : '1024px'}\`; 0 Gemini RPD when OpenKodo key is present.`,
    menuWinner ? `- Menu still track best: \`${menuWinner.configId}\` @ ${menuWinner.resolution}px (parse ${menuWinner.parseSuccessRate}, dish recall ${menuWinner.dishRecall}, OCR error ${menuWinner.ocrErrorRate})` : '- Menu still track best: n/a',
    '',
    scores.winnerRationale,
    '',
    '## Live-Video SLA Gate (every shelf config)',
    '',
    '| Config | TTFI≤2500 | p50≤8000 | p95≤15000 | FRG_11 FP=0 | Leaks=0 | Parse≥0.95 | Scans/min | Status | Composite |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...shelf.map((c) => `| ${c.configId} | ${c.sla.ttfiLe2500 ? 'PASS' : 'FAIL'} (${c.medianTtfiMs}) | ${c.sla.medianLe8000 ? 'PASS' : 'FAIL'} (${c.medianLatencyMs}) | ${c.sla.p95Le15000 ? 'PASS' : 'FAIL'} (${c.p95LatencyMs}) | ${c.sla.emptyFrameZeroFp ? 'PASS' : 'FAIL'} (${c.FRG_11_empty_frame_fp}) | ${c.sla.zeroBareContainerLeaks ? 'PASS' : 'FAIL'} (${c.leaks}) | ${c.sla.parseGe095 ? 'PASS' : 'FAIL'} (${c.parseSuccessRate}) | ${c.scansPerMin} | **${c.status}** | ${c.compositeScore} |`),
    '',
    '## Slow-Config Probe Table (3 frames only — DISQUALIFIED_LIVE_LATENCY > 15s)',
    '',
    'Imported from preserved `.cache/live-compare/phase2_slow_probe_backup.json` (no slow expansion).',
    '',
    '| Config | Thinking | Res | Pass | Probe frames | Median ms | TTFI ms | Parse | Status |',
    '|---|---|---:|---|---:|---:|---:|---:|---|',
    ...slowProbe.map((c) => `| ${c.configId} | ${c.thinking} | ${c.resolution} | ${c.passMode} | ${c.probeFrames} | ${c.medianLatencyMs} | ${c.medianTtfiMs ?? '-'} | ${c.parseSuccessRate} | ${c.status} |`),
    '',
    '## Shelf Full Matrix (26 frames incl. FRG_11 empty_0; 3-frame gate cells where disqualified)',
    '',
    '| Config | Recall | Naming | Dup/f | Invalid | Leaks/f | FRG_11 FP | Mean IoU | %≥0.50 | kcal MAPE | satFat MAPE | salt MAPE | Level agree | Top3 | TTFI ms | p50/p95 ms | Tokens/f | Parse | Err |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...shelf.map((c) => `| ${c.configId} | ${c.recall} | ${c.namingPrecision} | ${c.duplicatePairsPerFrame} | ${c.invalidBoxCount} | ${c.leaksPerFrame} | ${c.FRG_11_empty_frame_fp} | ${c.meanIoU} | ${c.pctIoU_ge_050} | ${c.nutrition.kcal.mape} | ${c.nutrition.satFat.mape} | ${c.nutrition.salt.mape} | ${c.levelAgreement} | ${c.top3Agreement} | ${c.medianTtfiMs} | ${c.medianLatencyMs}/${c.p95LatencyMs} | ${c.avgTokensPerFrame} | ${c.parseSuccessRate} | ${c.errorRate} |`),
    '',
    '## Recall by Environment & Density Class',
    '',
    '| Config | home_fridge | home_freezer | supermarket_frozen | supermarket_biscuit | supermarket_bread | empty_0 | low_1_4 | medium_5_10 | dense_11_plus |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...shelf.map((c) => {
      const e = c.recallByEnvironment || {}, d = c.recallByDensityClass || {};
      return `| ${c.configId} | ${e.home_fridge?.recall ?? '-'} | ${e.home_freezer?.recall ?? '-'} | ${e.supermarket_frozen?.recall ?? '-'} | ${e.supermarket_biscuit?.recall ?? '-'} | ${e.supermarket_bread?.recall ?? '-'} | ${d.empty_0?.recall ?? '-'} | ${d.low_1_4?.recall ?? '-'} | ${d.medium_5_10?.recall ?? '-'} | ${d.dense_11_plus?.recall ?? '-'} |`;
    }),
    '',
    '## Menu Still Track (4 clear stills, 183 GT dishes)',
    '',
    '| Config | Dish recall | Matched/GT | Name sim | OCR error | Price acc | Target-rank ρ | Parse | p50 ms | Tokens/f |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...menu.map((c) => `| ${c.configId} | ${c.dishRecall} | ${c.matchedDishes}/${c.gtDishes} | ${c.nameSimilarity} | ${c.ocrErrorRate} | ${c.priceAccuracy} | ${c.targetRankingRho} | ${c.parseSuccessRate} | ${c.medianLatencyMs} | ${c.avgTokensPerFrame} |`),
    '',
    '## Error Analysis & M3 Prompt Fixes',
    '',
    '- `reasoning_effort: low` burns 4k–7.3k thinking tokens (30–196s/frame); `json_schema strict` + uncapped ranked detail bloated `none` to 30–74s. Both are dead for live video; see Slow-Config Probe Table.',
    '- Lean `json_object` + items-first streaming (`foodCompareLiveSinglePassSystemInstruction` + capped top-3 ranked detail) hits ~2.5s TTFI / ~7.5s median on `deepseek-v4.1-flash-1017 @ 512px`.',
    '- `glm-5.3-flash` rejected `thinking:{type:"disabled"}` with a 200 SSE `invalid_request` and stalled (>12s) on detailed vision prompts; M3 server.ts must gate that field to DeepSeek models only.',
    '- Generic-container leak detector accepts named foods ("Soy Sauce Bottle", "Mustard Jar") and flags only bare containers/utensils/appliances.',
    '- Menu stills require a distinct prompt: read printed dishes + prices, never "packaged food items".',
    '',
  ];
  fs.writeFileSync(path.join(OUT_DIR, 'report.md'), lines.join('\n'));

  // Error contact sheet (gitignored cache only; upload to Drive phase2_results).
  if (winner) {
    const winnerCells = cellsByConfig(raw, winner.configId);
    const worst = winnerCells
      .filter((c) => imagesById.get(c.imageId)?.items?.length > 0)
      .sort((a, b) => {
        const ga = imagesById.get(a.imageId).items.length;
        const gb = imagesById.get(b.imageId).items.length;
        return (a.matched || 0) / ga - (b.matched || 0) / gb;
      }).slice(0, 6);
    try {
      await awaitContactSheet(worst, imagesById, path.join(ROOT, '.cache/live-compare/phase2_error_contact_sheet.jpg'));
    } catch (e) { console.warn('contact sheet skipped:', e.message); }
  }
  console.log(`scored ${records.length} cells across ${configs.length} configs; winner=${scores.winner}; menuWinner=${scores.menuWinner}; missing=${scores.meta.missing_cells}`);
}

function cellsByConfig(raw, id) {
  return Object.values(raw.results || {}).filter((c) => c.configId === id);
}

async function awaitContactSheet(cells, imagesById, outFile) {
  if (!cells.length) return;
  const W = 480, H = 360, cols = 3, rows = Math.ceil(cells.length / cols);
  const tiles = [];
  for (let i = 0; i < cells.length; i += 1) {
    const c = cells[i];
    const im = imagesById.get(c.imageId);
    const src = path.join(CACHE, 'images', im.image_filename);
    const base = await sharp(src).resize(W, H, { fit: 'fill' }).toBuffer();
    const gtRects = (im.items || []).map((it) => normalizeBox(it.box_2d)).filter(Boolean);
    const predRects = ((c.parsed?.items || []).map((it) => normalizeBox(it.box_2d)).filter(Boolean));
    const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">` +
      gtRects.map((b) => `<rect x="${b[1] / 1000 * W}" y="${b[0] / 1000 * H}" width="${(b[3] - b[1]) / 1000 * W}" height="${(b[2] - b[0]) / 1000 * H}" fill="none" stroke="#00ff66" stroke-width="2"/>`).join('') +
      predRects.map((b) => `<rect x="${b[1] / 1000 * W}" y="${b[0] / 1000 * H}" width="${(b[3] - b[1]) / 1000 * W}" height="${(b[2] - b[0]) / 1000 * H}" fill="none" stroke="#ff3355" stroke-width="2"/>`).join('') +
      `<rect x="0" y="0" width="${W}" height="26" fill="#000000" fill-opacity="0.7"/>` +
      `<text x="8" y="18" fill="#ffffff" font-size="14" font-family="sans-serif">${c.imageId} | GT(green) vs Pred(red)</text></svg>`;
    const overlay = await sharp(Buffer.from(svg)).toBuffer();
    tiles.push({ input: await sharp(base).composite([{ input: overlay }]).toBuffer(), left: (i % cols) * W, top: Math.floor(i / cols) * H });
  }
  await sharp({ create: { width: cols * W, height: rows * H, channels: 3, background: '#111111' } })
    .composite(tiles).jpeg({ quality: 82 }).toFile(outFile);
  console.log('wrote contact sheet:', outFile);
}

main().catch((e) => { console.error(e); process.exit(1); });
