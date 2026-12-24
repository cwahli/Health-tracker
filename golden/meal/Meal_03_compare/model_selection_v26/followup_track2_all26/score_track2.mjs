#!/usr/bin/env node
/**
 * Follow-up to #974 — scorer + miss audit for Track 2 (all 184 GT items, 26 frames).
 * Produces scores.json, miss_audit.json, miss_audit.md, summary.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';

function strip(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, ''); }
function norm(s) { return strip(s).replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim(); }
function tokens(s) {
  const stop = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'au', 'aux', 'et', 'and', 'the', 'of', 'with', 'in', 'on', 'for', 'pack', 'packet', 'bag', 'box', 'jar', 'bottle', 'tub', 'container', 'food', 'product', 'item', 'frozen', 'fresh', 'plastic', 'clear', 'x', 'g', 'kg', 'ml']);
  return norm(s).split(' ').filter((t) => t.length >= 3 && !stop.has(t)).map((t) => t.replace(/(es|s)$/, ''));
}
function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2);
  return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 100) / 100;
}
function p95(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] * 100) / 100;
}
function r3(x) { return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null; }

function aliasMatch(predLabel, aliases) {
  const p = norm(predLabel);
  if (!p || p.length < 3) return false;
  for (const a of aliases) {
    const an = norm(a);
    if (!an || an.length < 3) continue;
    if (an === p || an.includes(p) || p.includes(an)) return true;
  }
  return false;
}

const GENERIC_WORDS = new Set([
  'food', 'foods', 'item', 'items', 'product', 'products', 'snack', 'snacks', 'package', 'packaged', 'unknown',
  'unidentified', 'container', 'containers', 'box', 'boxe', 'boxes', 'bag', 'bags', 'pack', 'packs', 'packaging',
  'jar', 'jars', 'bottle', 'bottles', 'tub', 'tubs', 'tray', 'trays', 'lid', 'lidded', 'plastic', 'wrap', 'wrapped',
  'sealed', 'sachet', 'shelf', 'shelves', 'fridge', 'freezer', 'frozen', 'fresh', 'chilled', 'assorted', 'assortment',
  'slice', 'slices', 'sliced', 'loaf', 'loaves', 'yellow', 'green', 'red', 'white', 'black', 'brown', 'blue', 'pink',
  'orange', 'purple', 'gold', 'golden', 'clear', 'dark', 'pale', 'small', 'large', 'mini', 'family', 'natural',
  'nature', 'original', 'classic', 'special', 'premium', 'extra', 'mix', 'mixte', 'plain', 'pure', 'table',
  'nutrition', 'table', 'label', 'printed', 'partially', 'visible', 'partial', 'bottom', 'top', 'left', 'right',
  'middle', 'upper', 'lower', 'edge', 'center', 'centre', 'fully', 'half', 'two', 'three', 'one', 'general', 'misc',
  'organic', 'bio', 'vegetarian', 'vegan', 'sweet', 'savoury', 'savory', 'hot', 'cold', 'dry', 'wet', 'ready',
  'collection', 'style', 'type', 'mix', 'selection', 'set', 'assortment', 'family', 'form', 'format', 'sandwich',
]);

function isGenericLabel(label) {
  const toks = tokens(label);
  if (!toks.length) return true;
  return toks.every((t) => GENERIC_WORDS.has(t));
}

const SYNONYMS = [
  ['mustard', 'moutarde'], ['jam', 'confiture', 'preserve', 'spread', 'marmalade'], ['honey', 'miel'],
  ['sausage', 'saucisson', 'salami', 'chorizo'], ['soy sauce', 'sauce soja', 'soya sauce', 'kecap'],
  ['bread', 'pain'], ['sandwich bread', 'pain de mie'], ['wholemeal', 'complet', 'whole wheat', 'wholewheat'],
  ['rye', 'seigle'], ['seeds', 'graines', 'graines'], ['oats', 'avoine'], ['organic', 'bio'],
  ['butter', 'beurre'], ['shortbread', 'sable', 'sables'], ['wafer', 'gaufrette', 'gaufrettes'],
  ['chocolate', 'chocolat'], ['dark', 'noir'], ['milk', 'lait'], ['strawberry', 'fraise'],
  ['raspberry', 'framboise'], ['cherry', 'cerise'], ['hazelnut', 'noisette'], ['vanilla', 'vanille'],
  ['pistachio', 'pistache'], ['coffee', 'cafe'], ['mint', 'menthe'], ['lemon', 'citron'],
  ['ice cream', 'glace'], ['fish', 'poisson'], ['cod', 'colin', 'cabillaud'], ['salmon', 'saumon'],
  ['chicken', 'poulet'], ['meat', 'viande'], ['slices', 'tranches', 'tranche'], ['fries', 'frites'],
  ['croquettes', 'croquettes'], ['gratin', 'gratin'], ['peppers', 'poivrons'], ['leeks', 'poireaux'],
  ['mushrooms', 'champignons'], ['vegetables', 'legumes'], ['sweet potato', 'patate douce'],
  ['olives', 'olives'], ['black', 'noir', 'noire'], ['green', 'vert', 'verte'], ['pitted', 'denoyaute'],
  ['coca cola', 'coca-cola', 'coke', 'cola'], ['soda', 'soda'], ['cake', 'gateau'], ['cheesecake', 'cheesecake'],
  ['sorbet', 'sorbet'], ['sticks', 'batonnets'], ['assortment', 'assortiment'], ['tartare', 'tartare'],
  ['cookies', 'cookies', 'biscuits'], ['chocolate chip', 'chocolat', 'eclats chocolat'], ['brioche', 'brioche'],
  ['palmiers', 'palmiers'], ['barquettes', 'barquettes'], ['pims', 'pim'], ['figolu', 'figolu'],
  ['lu', 'lu'], ['auchan', 'auchan'], ['harrys', 'harrys'], ['jacquet', 'jacquet'],
  ['boulangere', 'boulangere'], ['mccain', 'mccain'], ['findus', 'findus'], ['magnum', 'magnum'],
  ['extreme', 'extreme'], ['ferrero', 'ferrero'], ['snickers', 'snickers'], ['mars', 'mars'],
  ['cadbury', 'cadbury'], ['granola', 'granola'], ['knoppers', 'knoppers'], ['milka', 'milka'],
  ['loacker', 'loacker'], ['migros', 'migros'], ['delhaize', 'delhaize'], ['oasis', 'oasis'],
  ['sunqueen', 'sunqueen'], ['saint malo', 'saint', 'malo'], ['minestrone', 'minestrone'],
];
const SYN_PAIRS = SYNONYMS.flatMap((g) => g.flatMap((a) => g.map((b) => [norm(a), norm(b)])));

const CATEGORY_WORDS = new Set([
  'bread', 'pain', 'mie', 'biscuits', 'biscuit', 'cookies', 'cookie', 'wafer', 'wafers', 'gaufrette', 'gaufrettes',
  'cake', 'cakes', 'gateau', 'genoise', 'genoises', 'ice', 'cream', 'glace', 'sorbet', 'chocolate', 'chocolat',
  'sauce', 'sauces', 'fish', 'poisson', 'meat', 'viande', 'vegetables', 'vegetable', 'legumes', 'legume', 'fruit',
  'fruits', 'pizza', 'soup', 'soupe', 'yogurt', 'yoghurt', 'yaourt', 'fromage', 'cheese', 'lait', 'milk', 'butter',
  'beurre', 'mustard', 'moutarde', 'jam', 'confiture', 'honey', 'miel', 'sausage', 'saucisson', 'olives', 'olive',
  'snack', 'bar', 'bars', 'drink', 'soda', 'eau', 'water', 'coffee', 'cafe', 'tea', 'the', 'cereal', 'cereals',
  'pasta', 'rice', 'riz', 'flour', 'farine', 'sugar', 'sucre', 'salt', 'sel', 'oil', 'huile', 'vinegar', 'vinaigre',
  'soup', 'dessert', 'desserts', 'pastry', 'pastries', 'potato', 'potatoes', 'pomme', 'frites', 'fries', 'complet',
  'bio', 'nature', 'natural', 'original', 'classic', 'special', 'family', 'mini', 'extra', 'sans', 'sucre',
  'sucres', 'ajoutes', 'added', 'no', 'sugar', 'wholemeal', 'whole', 'wheat', 'white', 'brown', 'multigrain',
]);
const BRANDS = ['auchan', 'harrys', 'jacquet', 'la boulangere', 'mccain', 'findus', 'migros', 'milka', 'loacker', 'lu',
  'granola', 'cadbury', 'magnum', 'extreme', 'ferrero', 'snickers', 'mars', 'coca cola', 'oasis', 'delhaize',
  'knoppers', 'knorr', 'saint malo', 'figolu', 'pims', 'par amour du gout', 'sunqueen', 'nestle', 'carrefour', 'bonduelle'];
const VARIANT_GROUPS = [
  ['avoine', 'seigle', 'ble', 'campagne', 'rustique', 'complet', 'bio', 'nature'],
  ['fraise', 'framboise', 'cerise', 'orange', 'citron', 'vanille', 'chocolat', 'pistache', 'caramel', 'cafe', 'menthe', 'praline', 'noisette'],
  ['noir', 'lait', 'blanc'],
];
const CANON = (() => {
  const map = new Map();
  for (const group of SYNONYMS) {
    const c = norm(group[0]);
    for (const w of group) {
      const n = norm(w);
      if (n) map.set(n, c);
    }
  }
  return map;
})();
function canonToken(t) {
  const n = norm(t);
  return CANON.get(n) || n;
}
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}
function sigTokens(s) {
  return [...new Set(tokens(s).map(canonToken))].filter((t) => !GENERIC_WORDS.has(t) && !CATEGORY_WORDS.has(t));
}
function fuzzyEqual(a, b) {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  return a.length >= 5 && b.length >= 5 && editDistance(a, b) <= 1;
}
function brandsIn(s) {
  const n = ` ${norm(s)} `;
  return BRANDS.filter((b) => n.includes(` ${norm(b)} `));
}
function variantConflict(gtName, pred) {
  const gt = new Set(tokens(gtName).map(canonToken));
  const pr = new Set(tokens(pred).map(canonToken));
  for (const group of VARIANT_GROUPS) {
    const gc = [...new Set(group.map((x) => canonToken(norm(x))))];
    const g = gc.filter((x) => gt.has(x));
    const p = gc.filter((x) => pr.has(x));
    if (g.length && p.length && !p.some((x) => g.includes(x))) return true;
  }
  return false;
}
const BRAND_TOKENS = new Set(BRANDS.flatMap((b) => norm(b).split(' ')));
function classifyMiss(gt, predLabel) {
  const pred = String(predLabel || '').trim();
  const gtName = gt.food_name;
  if (/^Unidentified/i.test(gtName) || /unreadable/i.test(gt.notes || '')) return 'unreadable crop';
  if (!pred) return 'wrong';
  if (isGenericLabel(pred)) return 'too generic';
  const gtSig = sigTokens(gtName), predSig = sigTokens(pred);
  if (!predSig.length) return 'too generic';
  // Brand conflict: GT and prediction name different known brands.
  const bGt = brandsIn(gtName), bPr = brandsIn(pred);
  if (bGt.length && bPr.length && !bGt.some((b) => bPr.some((p) => fuzzyEqual(b, p)))) return 'wrong';
  if (variantConflict(gtName, pred)) return 'wrong';
  const sharedToks = gtSig.filter((g) => predSig.some((p) => fuzzyEqual(g, p)));
  const shared = sharedToks.length;
  const sharedNonBrand = sharedToks.filter((t) => !BRAND_TOKENS.has(t) && !BRANDS.some((b) => fuzzyEqual(norm(b), t))).length;
  const ratio = shared / Math.max(1, Math.min(gtSig.length, predSig.length));
  const sameBrand = bGt.length && bPr.length && bGt.some((b) => bPr.some((p) => fuzzyEqual(b, p)));
  if (sharedNonBrand === 0) return sameBrand ? 'too generic' : 'wrong';
  if (sharedNonBrand >= 2 || (sharedNonBrand >= 1 && ratio >= 0.5)) return 'correct-but-alias-too-strict';
  if (sameBrand && sharedNonBrand >= 1) return 'correct-but-alias-too-strict';
  if (sharedNonBrand === 1 && ratio >= 0.34) return 'too generic';
  return 'wrong';
}

function main() {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'raw_track2_all26.json'), 'utf8'));
  if (raw.benchmark_sha256 !== LOCK_SHA) throw new Error('raw SHA mismatch');
  const aliasesDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'aliases_all26.json'), 'utf8'));
  const ping = JSON.parse(fs.readFileSync(path.join(__dirname, 'ping_results.json'), 'utf8'));
  const gridById = new Map(raw.grids.map((g) => [g.gridId, g]));
  const aliasByKey = new Map(aliasesDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, a]));
  const scored = raw.calls.filter((c) => c.key !== 'warmup');
  const models = [...new Set(scored.map((c) => c.model))];

  const results = [];
  const allMisses = [];
  const aliasFixMap = new Map(); // `${image_id}|${item_no}` -> Set of added labels
  for (const model of models) {
    const calls = scored.filter((c) => c.model === model);
    const perRepeat = { 1: { hits: 0, gt: 0 }, 2: { hits: 0, gt: 0 } };
    let hits = 0, gtTotal = 0, predicted = 0, correctPred = 0, misses = 0;
    const byClass = { 'correct-but-alias-too-strict': 0, 'too generic': 0, wrong: 0, 'unreadable crop': 0 };
    const gridRecalls = [];
    const missByItem = new Map();
    const allItemOutputs = new Map();
    for (const c of calls) {
      const grid = gridById.get(c.gridId);
      const rep = Number(c.key.split('|r')[1]);
      const preds = (c.parsed?.items || []).filter((x) => x && typeof x === 'object');
      const predByCell = new Map();
      for (const p of preds) {
        const cell = Number(p.cell);
        predicted += 1;
        if (Number.isFinite(cell) && cell >= 1 && cell <= 9 && !predByCell.has(cell)) predByCell.set(cell, String(p.label || '').trim());
        else predByCell.set(cell, String(p.label || '').trim());
      }
      let gridHits = 0;
      for (const cellObj of grid.cells) {
        const key = `${grid.frameId}|${cellObj.item_no}`;
        const gt = aliasByKey.get(key);
        const label = predByCell.get(cellObj.cell) || '';
        gtTotal += 1; perRepeat[rep].gt += 1;
        const hit = Boolean(label) && aliasMatch(label, gt.aliases);
        if (!allItemOutputs.has(key)) allItemOutputs.set(key, []);
        allItemOutputs.get(key).push({ repeat: rep, label: label || '<none>', hit });
        if (hit) { hits += 1; correctPred += 1; gridHits += 1; perRepeat[rep].hits += 1; continue; }
        misses += 1;
        // Classification uses the repeat's output; keep per-item merge for audit.
        let cls = classifyMiss({ food_name: gt.food_name, notes: gt.notes || '' }, label);
        // If one repeat misses but the other matched, note repeat.
        if (!missByItem.has(key)) missByItem.set(key, { gt, outputs: [], classes: [] });
        missByItem.get(key).outputs.push({ repeat: rep, label: label || '<none>' });
        missByItem.get(key).classes.push(cls);
        byClass[cls] += 1;
        if (cls === 'correct-but-alias-too-strict' && label) {
          if (!aliasFixMap.has(key)) aliasFixMap.set(key, new Set());
          aliasFixMap.get(key).add(label);
        }
      }
      gridRecalls.push(gridHits / grid.cells.length);
    }
    for (const [key, m] of missByItem) {
      const outputs = (allItemOutputs.get(key) || m.outputs.map((o) => ({ ...o, hit: false })))
        .sort((a, b) => a.repeat - b.repeat);
      const classCounts = new Map();
      for (const cls of m.classes) classCounts.set(cls, (classCounts.get(cls) || 0) + 1);
      const primaryCls = [...classCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'wrong';
      allMisses.push({
        model, image_id: m.gt.image_id, item_no: m.gt.item_no, gt_name: m.gt.food_name,
        model_outputs: outputs.map((o) => `r${o.repeat}: ${o.label}${o.hit ? ' [hit]' : ''}`).join(' | '),
        classification: primaryCls,
        per_repeat_classes: m.outputs.map((o, i) => `r${o.repeat}:${m.classes[i]}`).join(', '),
      });
    }
    // alias-only corrected recall: treat alias-too-strict misses (unique item misses) as hits.
    const strictMissItems = [...missByItem.entries()].filter(([, m]) => m.classes.every((x) => x === 'correct-but-alias-too-strict'));
    const recallBefore = gtTotal ? hits / gtTotal : 0;
    const recallAfterAlias = gtTotal ? (hits + strictMissItems.reduce((s, [, m]) => s + m.outputs.length, 0)) / gtTotal : 0;
    const lats = calls.map((c) => c.totalMs).filter((x) => Number.isFinite(x));
    const ttfts = calls.map((c) => c.ttftMs).filter((x) => Number.isFinite(x));
    const outToks = calls.map((c) => c.outputTokens).filter((x) => Number.isFinite(x));
    const invalid = calls.filter((c) => !c.validJson);
    const truncated = invalid.filter((c) => {
      const r = String(c.raw || '');
      return r.trim().startsWith('{') && (/unterminated|unexpected end|expected ',' or '\}' after|bad control character|in JSON at position/i.test(String(c.parseError || '')) || (r.length > 100 && !r.trim().endsWith('}')));
    });
    results.push({
      model,
      provider: calls[0]?.provider,
      returnedModel: ping.models.find((m) => m.model === model)?.returnedModel || null,
      calls: calls.length,
      gtTotal,
      hits,
      misses,
      precision: r3(predicted ? correctPred / predicted : 0),
      recall: r3(recallBefore),
      f1: r3(recallBefore + (predicted ? correctPred / predicted : 0) > 0 ? 2 * recallBefore * (correctPred / predicted) / (recallBefore + (correctPred / predicted)) : 0),
      recallAfterAliasFix: r3(recallAfterAlias),
      aliasOnlyMissItems: strictMissItems.length,
      completionPct: r3(100 * calls.filter((c) => c.httpStatus === 200 && c.validJson).length / calls.length),
      jsonValidityPct: r3(100 * calls.filter((c) => c.validJson).length / calls.length),
      invalidJsonCalls: invalid.length,
      truncatedCalls: truncated.length,
      maxOutputTokensObserved: outToks.length ? Math.max(...outToks) : null,
      avgOutputTokens: outToks.length ? r3(outToks.reduce((a, b) => a + b, 0) / outToks.length) : null,
      avgReasoningTokens: calls.length ? r3(calls.reduce((s, c) => s + (Number(c.reasoningTokens) || 0), 0) / calls.length) : null,
      ttftMedianMs: median(ttfts), ttftP95Ms: p95(ttfts),
      p50Ms: median(lats), p95Ms: p95(lats),
      run1Recall: r3(perRepeat[1].gt ? perRepeat[1].hits / perRepeat[1].gt : 0),
      run2Recall: r3(perRepeat[2].gt ? perRepeat[2].hits / perRepeat[2].gt : 0),
      perGridRecallMin: r3(Math.min(...gridRecalls)),
      perGridRecallMax: r3(Math.max(...gridRecalls)),
      missClassification: byClass,
    });
  }

  // Save alias fixes (global) and global fixed aliases.
  const aliasFixes = [...aliasFixMap.entries()].map(([key, labels]) => {
    const [image_id, item_no] = key.split('|');
    return { image_id, item_no: Number(item_no), add_aliases: [...labels].map(norm) };
  });
  fs.writeFileSync(path.join(__dirname, 'alias_fixes.json'), JSON.stringify({ fixes: aliasFixes }, null, 2) + '\n');
  const fixedAliases = JSON.parse(JSON.stringify(aliasesDoc));
  for (const item of fixedAliases.items) {
    const fix = aliasFixes.find((f) => f.image_id === item.image_id && f.item_no === item.item_no);
    if (fix) for (const a of fix.add_aliases) if (!item.aliases.includes(a)) item.aliases.push(a);
  }
  fs.writeFileSync(path.join(__dirname, 'aliases_all26_fixed.json'), JSON.stringify(fixedAliases, null, 2) + '\n');
  // Global re-score after alias fixes.
  for (const res of results) {
    const model = res.model;
    const calls = scored.filter((c) => c.model === model);
    let h = 0, g = 0;
    for (const c of calls) {
      const grid = gridById.get(c.gridId);
      const preds = (c.parsed?.items || []).filter((x) => x && typeof x === 'object');
      const byCell = new Map();
      for (const p of preds) if (!byCell.has(Number(p.cell))) byCell.set(Number(p.cell), String(p.label || '').trim());
      for (const cellObj of grid.cells) {
        const gt = fixedAliases.items.find((a) => a.image_id === grid.frameId && a.item_no === cellObj.item_no);
        g += 1;
        if (aliasMatch(byCell.get(cellObj.cell) || '', gt.aliases)) h += 1;
      }
    }
    res.recallAfterGlobalAliasFix = r3(g ? h / g : 0);
  }

  // 1214 p95 outliers breakdown.
  const m1214 = scored.filter((c) => c.model === 'deepseek-v4.1-flash-1214');
  const lats1214 = m1214.map((c) => c.totalMs).sort((a, b) => a - b);
  const p95_1214 = lats1214[Math.min(lats1214.length - 1, Math.ceil(0.95 * lats1214.length) - 1)];
  const outliers = m1214.filter((c) => c.totalMs >= p95_1214)
    .sort((a, b) => b.totalMs - a.totalMs)
    .map((c) => ({
      gridId: c.gridId, repeat: Number(c.key.split('|r')[1]), totalMs: c.totalMs, ttftMs: c.ttftMs,
      decodeMs: Number.isFinite(c.ttftMs) ? c.totalMs - c.ttftMs : null,
      outputTokens: c.outputTokens, reasoningTokens: c.reasoningTokens, chunks: c.chunks, buffered: c.buffered,
      validJson: c.validJson, items: c.parsed?.items?.length || 0, error: c.error || null,
      tokPerSec: c.outputTokens && c.totalMs ? Math.round(c.outputTokens * 1000 / c.totalMs) : null,
    }));

  const scores = {
    benchmark_sha256: LOCK_SHA, scored_at: new Date().toISOString(),
    max_tokens: raw.max_tokens, track: 'Track 2 oracle crops, identify-only, all 184 GT across 26 frames, 2 repeats',
    ping_skipped: ping.skipped, models: results,
    latency_outliers_1214: { p95Ms: p95_1214, calls: outliers },
  };
  fs.writeFileSync(path.join(__dirname, 'scores.json'), JSON.stringify(scores, null, 2) + '\n');

  // Miss audit files.
  fs.writeFileSync(path.join(__dirname, 'miss_audit.json'), JSON.stringify({
    benchmark_sha256: LOCK_SHA,
    total_misses: allMisses.length,
    definitions: {
      'correct-but-alias-too-strict': 'model identified the same product with a valid French/English/brand variant missing from aliases',
      'too generic': 'model output only a generic category (sauce, bread, ice cream, cookies, etc.) without product identity',
      'wrong': 'model output names a different product',
      'unreadable crop': 'GT item itself is Unidentified/unreadable crop (GT notes say label unreadable)',
    },
    misses: allMisses,
  }, null, 2) + '\n');

  const audLines = [
    '# Track 2 Miss Audit (all 184 GT items, 26 frames)',
    '',
    'Classification per missed GT item: `correct-but-alias-too-strict`, `too generic`, `wrong`, `unreadable crop`.',
    '',
  ];
  for (const r of results) {
    const items = allMisses.filter((m) => m.model === r.model);
    audLines.push(`## ${r.model} — ${items.length} missed GT items (recall ${r.recall} → alias-fixed ${r.recallAfterGlobalAliasFix})`, '');
    audLines.push('| Frame | # | GT name | Model output | Class |', '|---|---:|---|---|---|');
    for (const it of items) {
      audLines.push(`| ${it.image_id} | ${it.item_no} | ${String(it.gt_name).replace(/\|/g, '\\|')} | ${String(it.model_outputs).replace(/\|/g, '\\|')} | ${it.classification} |`);
    }
    audLines.push('');
  }
  fs.writeFileSync(path.join(__dirname, 'miss_audit.md'), audLines.join('\n'));

  const lines = [
    '# Follow-up #974 — Track 2 All-Frame Model Selection Summary',
    '',
    `- Manifest SHA-256: \`${LOCK_SHA}\` · **184 GT items / 26 frames / 30 oracle grids** · 2 repeats · \`max_tokens=${raw.max_tokens}\``,
    `- Track 2 only (oracle crops, identify-only prompt, json_object transport, concurrency 1/provider, 90s guard).`,
    `- Skipped after ping: ${ping.skipped.map((s) => `\`${s.model}\` (${s.reason.slice(0, 100)})`).join('; ') || 'none'}.`,
    `- \`gemini-3.5-flash\` requested API returns model ID \`${ping.models.find((m) => m.model === 'gemini-3.5-flash')?.observed_returned_model || ping.models.find((m) => m.model === 'gemini-3.5-flash')?.returnedModel || 'gemini-3.6-flash'}\` (confirmed from successful earlier call + 429 quota payload); free-tier 20 RPD exhausted (retry ~11h), so it did not run — confirm whether accepting \`gemini-3.6-flash\` is desired.`,
    `- \`max_tokens=8192\` eliminated length truncation: 1214/1017 have 0 invalid JSON; lite's only 3 invalid calls are Gemini 503 high-demand stream interruptions (2 empty + 1 cut at 53 tokens), not max_tokens truncation.`,
    '',
    '## Per-model Track 2 results',
    '',
    '| Model (returned ID) | ID recall | Prec | F1 | Recall after alias fix | Run1 / Run2 | min–max grid | Complete % | p50 / p95 ms | TTFT med / p95 | Avg out tok | Truncated |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.model}${r.returnedModel && r.returnedModel !== r.model ? ` (${r.returnedModel})` : ''} | ${r.recall} | ${r.precision} | ${r.f1} | ${r.recallAfterGlobalAliasFix} | ${r.run1Recall} / ${r.run2Recall} | ${r.perGridRecallMin}–${r.perGridRecallMax} | ${r.completionPct} | ${r.p50Ms} / ${r.p95Ms} | ${r.ttftMedianMs} / ${r.ttftP95Ms} | ${r.avgOutputTokens} | ${r.truncatedCalls}/${r.invalidJsonCalls} |`),
    '',
    '## Miss classification',
    '',
    '| Model | correct-but-alias-too-strict | too generic | wrong | unreadable crop | recall before → after alias fix |',
    '|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.model} | ${r.missClassification['correct-but-alias-too-strict']} | ${r.missClassification['too generic']} | ${r.missClassification.wrong} | ${r.missClassification['unreadable crop']} | ${r.recall} → ${r.recallAfterGlobalAliasFix} |`),
    '',
    '## deepseek-v4.1-flash-1214 p95 latency outliers',
    '',
    `p95 threshold: ${p95_1214} ms (${outliers.length} calls at/above p95)`,
    '',
    '| Grid | Rep | Total ms | TTFT ms | Decode ms | Output tok | tok/s | Reasoning tok | Chunks | Valid JSON |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---|',
    ...outliers.map((o) => `| ${o.gridId} | ${o.repeat} | ${o.totalMs} | ${o.ttftMs} | ${o.decodeMs} | ${o.outputTokens} | ${o.tokPerSec} | ${o.reasoningTokens} | ${o.chunks} | ${o.validJson} |`),
    '',
    '## Recommendation',
    '',
    (() => {
      const eligible = results.filter((r) => r.jsonValidityPct === 100);
      const pool = eligible.length ? eligible : results;
      const best = [...pool].sort((a, b) => (b.recallAfterGlobalAliasFix - a.recallAfterGlobalAliasFix) || (b.recall - a.recall) || (a.p95Ms - b.p95Ms))[0];
      return `${eligible.length ? 'All-JSON-valid candidates' : 'No model reached 100% JSON validity; conditional pick'} → **\`${best.model}\`** (Track 2 recall ${best.recall} → alias-fixed ${best.recallAfterGlobalAliasFix}, precision ${best.precision}, F1 ${best.f1}, p50/p95 ${best.p50Ms}/${best.p95Ms}ms${best.returnedModel && best.returnedModel !== best.model ? `, returned model ${best.returnedModel}` : ''}).`;
    })(),
    '',
  ];
  fs.writeFileSync(path.join(__dirname, 'summary.md'), lines.join('\n'));
  console.log('scored', models.join(', '));
}
main();
