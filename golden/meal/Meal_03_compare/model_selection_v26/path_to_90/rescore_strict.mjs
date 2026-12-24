#!/usr/bin/env node
/**
 * Step 1.2 — Re-score existing saved Track-2 & Track-1 outputs using the
 * tightened product_type_aliases_strict.json (honest Product-Type baseline).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
const manifest = JSON.parse(fs.readFileSync('/var/tmp/benchmark-v26/benchmark_manifest.json', 'utf8'));
const flags = JSON.parse(fs.readFileSync(path.join(MS, 'audit_v26_ceiling/unidentifiable_gt.json'), 'utf8'));
const exactAliases = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/aliases_all26_fixed.json'), 'utf8'));
const strictTypeDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'product_type_aliases_strict.json'), 'utf8'));
const oldTypeDoc = JSON.parse(fs.readFileSync(path.join(MS, 'audit_v26_ceiling/product_type_aliases.json'), 'utf8'));
const raw2 = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/raw_track2_all26.json'), 'utf8'));
const raw1 = JSON.parse(fs.readFileSync(path.join(MS, 'raw_track1.json'), 'utf8'));

const flaggedSet = new Set(flags.flagged.map((f) => `${f.image_id}|${f.item_no}`));
const exactByKey = new Map(exactAliases.items.map((a) => [`${a.image_id}|${a.item_no}`, a.aliases]));
const strictByKey = new Map(strictTypeDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, a.type_aliases]));
const oldByKey = new Map(oldTypeDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, a.type_aliases]));
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const aliasMatch = (pred, al) => { const p = norm(pred); if (!p) return false; return (al || []).some((a) => { const an = norm(a); return an && (an === p || an.includes(p) || p.includes(an)); }); };
const r4 = (x) => Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null;
function groupFor(imageId) {
  if (/^FRG_/.test(imageId)) return 'Home';
  if (['BRD_04', 'BSC_04', 'FRZ_04'].includes(imageId)) return 'Close-up';
  return 'Wide-dense';
}
const gtRows = [];
for (const im of manifest.images) for (const it of im.items) {
  const key = `${im.image_id}|${it.item_no}`;
  gtRows.push({ key, image_id: im.image_id, item_no: it.item_no, food_name: it.food_name, box_2d: it.box_2d, group: groupFor(im.image_id), cleaned: !flaggedSet.has(key), exact: exactByKey.get(key) || [], strict: strictByKey.get(key) || [], old: oldByKey.get(key) || [] });
}
const gtByFrame = new Map();
for (const g of gtRows) { if (!gtByFrame.has(g.image_id)) gtByFrame.set(g.image_id, []); gtByFrame.get(g.image_id).push(g); }
const MODELS = ['deepseek-v4.1-flash-1214', 'gemini-3.5-flash-lite', 'deepseek-v4.1-flash-1017'];

function scoreTrack2(model) {
  const calls = raw2.calls.filter((c) => c.model === model && c.key !== 'warmup' && c.validJson);
  const predMap = new Map();
  for (const c of calls) {
    const rep = c.key.includes('|r1') ? 1 : 2;
    const m = new Map();
    for (const p of c.parsed?.items || []) { const cell = Number(p.cell); if (!m.has(cell)) m.set(cell, String(p.label || '').trim()); }
    predMap.set(`${c.gridId}|${rep}`, m);
  }
  const out = {};
  for (const [label, field] of [['exact', 'exact'], ['strict_type', 'strict'], ['old_type', 'old']]) {
    for (const cleanedSet of [false, true]) {
      const perGroup = {}; let hits = 0, total = 0;
      for (const g of gtRows) {
        if (cleanedSet && !g.cleaned) continue;
        for (const grid of raw2.grids) {
          if (grid.frameId !== g.image_id) continue;
          const cellObj = grid.cells.find((c) => c.item_no === g.item_no);
          if (!cellObj) continue;
          for (const rep of [1, 2]) {
            const pred = predMap.get(`${grid.gridId}|${rep}`)?.get(cellObj.cell) || '';
            const ok = aliasMatch(pred, g[field]);
            total += 1; if (ok) hits += 1;
            perGroup[g.group] = perGroup[g.group] || { hits: 0, total: 0 };
            perGroup[g.group].total += 1; if (ok) perGroup[g.group].hits += 1;
          }
        }
      }
      out[`${label}|${cleanedSet ? 'cleaned' : 'all184'}`] = {
        recall: r4(total ? hits / total : 0), hits, total,
        by_group: Object.fromEntries(Object.entries(perGroup).map(([k, v]) => [k, { recall: r4(v.total ? v.hits / v.total : 0), hits: v.hits, total: v.total }])),
      };
    }
  }
  return out;
}
function normBox(raw) { if (!Array.isArray(raw) || raw.length < 4) return null; const v = raw.slice(0, 4).map(Number); if (v.some((x) => !Number.isFinite(x))) return null; let [y0, x0, y1, x1] = v; if (y0 > y1) [y0, y1] = [y1, y0]; if (x0 > x1) [x0, x1] = [x1, x0]; return [y0, x0, y1, x1]; }
function centreInside(box, gtBox) { const cy = (box[0] + box[2]) / 2, cx = (box[1] + box[3]) / 2; return cy >= gtBox[0] && cy <= gtBox[2] && cx >= gtBox[1] && cx <= gtBox[3]; }
function scoreTrack1(model) {
  const calls = raw1.calls.filter((c) => c.model === model && c.key !== 'warmup');
  const out = {};
  for (const [label, field] of [['exact', 'exact'], ['strict_type', 'strict'], ['old_type', 'old']]) {
    for (const cleanedSet of [false, true]) {
      const perGroup = {}; let hits = 0, total = 0;
      for (const c of calls) {
        const frameId = c.key.split('|r')[0];
        const gts = (gtByFrame.get(frameId) || []).filter((g) => !cleanedSet || g.cleaned);
        if (!gts.length) continue;
        const preds = c.validJson ? (c.parsed?.items || []).map((p) => ({ label: String(p.label || ''), box: normBox(p.box_2d ?? p.box2d) })).filter((p) => p.box) : [];
        for (const g of gts) { total += 1; perGroup[g.group] = perGroup[g.group] || { hits: 0, total: 0 }; perGroup[g.group].total += 1; }
        const candidates = [];
        gts.forEach((g, gi) => preds.forEach((p, pi) => { if (centreInside(p.box, g.box_2d) && aliasMatch(p.label, g[field])) candidates.push({ gi, pi, g }); }));
        const usedG = new Set(), usedP = new Set();
        for (const cand of candidates) { if (usedG.has(cand.gi) || usedP.has(cand.pi)) continue; usedG.add(cand.gi); usedP.add(cand.pi); hits += 1; perGroup[cand.g.group].hits += 1; }
      }
      out[`${label}|${cleanedSet ? 'cleaned' : 'all184'}`] = {
        recall: r4(total ? hits / total : 0), hits, total,
        by_group: Object.fromEntries(Object.entries(perGroup).map(([k, v]) => [k, { recall: r4(v.total ? v.hits / v.total : 0), hits: v.hits, total: v.total }])),
      };
    }
  }
  return out;
}

const out = {
  benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
  description: 'Honest baseline rescore with tightened product_type_aliases_strict.json vs old product_type_aliases.json.',
  cleaned_subset: { total: gtRows.length, flagged: flaggedSet.size, cleaned: gtRows.filter((g) => g.cleaned).length },
  track2: {}, track1: {},
};
for (const m of MODELS) { out.track2[m] = scoreTrack2(m); out.track1[m] = scoreTrack1(m); }
fs.writeFileSync(path.join(__dirname, 'strict_baseline_scores.json'), JSON.stringify(out, null, 2) + '\n');

const cell = (d, key, group) => {
  const x = d[key]; if (!x) return '-';
  return group === 'overall' ? `${x.recall} (${x.hits}/${x.total})` : (x.by_group?.[group]?.recall ?? '-');
};
const md = [
  '# Step 1 — Strict Product-Type Baseline Rescore (leaks removed)',
  '',
  '- Exact SKU = `aliases_all26_fixed.json`; strict Product Type = `product_type_aliases_strict.json`.',
  '- Old Product Type shown for before/after comparison only.',
  '',
  '## Track 2 (cleaned GT N=116 & all 184)',
  '',
  '| Model | Level | All 184 | Cleaned overall | Home | Close-up | Wide-dense |',
  '|---|---|---|---|---|---|---|',
  ...MODELS.flatMap((m) => [
    `| ${m} | Exact SKU | ${cell(out.track2[m], 'exact|all184', 'overall')} | ${cell(out.track2[m], 'exact|cleaned', 'overall')} | ${cell(out.track2[m], 'exact|cleaned', 'Home')} | ${cell(out.track2[m], 'exact|cleaned', 'Close-up')} | ${cell(out.track2[m], 'exact|cleaned', 'Wide-dense')} |`,
    `| ${m} | Strict Product Type | ${cell(out.track2[m], 'strict_type|all184', 'overall')} | ${cell(out.track2[m], 'strict_type|cleaned', 'overall')} | ${cell(out.track2[m], 'strict_type|cleaned', 'Home')} | ${cell(out.track2[m], 'strict_type|cleaned', 'Close-up')} | ${cell(out.track2[m], 'strict_type|cleaned', 'Wide-dense')} |`,
    `| ${m} | Old Product Type (leaky) | ${cell(out.track2[m], 'old_type|all184', 'overall')} | ${cell(out.track2[m], 'old_type|cleaned', 'overall')} | ${cell(out.track2[m], 'old_type|cleaned', 'Home')} | ${cell(out.track2[m], 'old_type|cleaned', 'Close-up')} | ${cell(out.track2[m], 'old_type|cleaned', 'Wide-dense')} |`,
  ]),
  '',
  '## Track 1 (10-frame whole-frame, cleaned GT & all GT)',
  '',
  '| Model | Level | All GT | Cleaned overall | Home | Close-up | Wide-dense |',
  '|---|---|---|---|---|---|---|',
  ...MODELS.flatMap((m) => [
    `| ${m} | Exact SKU | ${cell(out.track1[m], 'exact|all184', 'overall')} | ${cell(out.track1[m], 'exact|cleaned', 'overall')} | ${cell(out.track1[m], 'exact|cleaned', 'Home')} | ${cell(out.track1[m], 'exact|cleaned', 'Close-up')} | ${cell(out.track1[m], 'exact|cleaned', 'Wide-dense')} |`,
    `| ${m} | Strict Product Type | ${cell(out.track1[m], 'strict_type|all184', 'overall')} | ${cell(out.track1[m], 'strict_type|cleaned', 'overall')} | ${cell(out.track1[m], 'strict_type|cleaned', 'Home')} | ${cell(out.track1[m], 'strict_type|cleaned', 'Close-up')} | ${cell(out.track1[m], 'strict_type|cleaned', 'Wide-dense')} |`,
  ]),
  '',
];
fs.writeFileSync(path.join(__dirname, 'strict_baseline.md'), md.join('\n'));
console.log('strict baseline rescore written');
