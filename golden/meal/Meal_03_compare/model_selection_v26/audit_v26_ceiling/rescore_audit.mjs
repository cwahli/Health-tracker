#!/usr/bin/env node
/**
 * Task 5 — Dual-level rescore on cleaned GT for BOTH Track 2 (all 26 frames,
 * oracle grids) and Track 1 (10-frame whole-frame 1024px).
 * Levels: Exact SKU (aliases_all26_fixed.json) vs Product Type
 *         (product_type_aliases.json).
 * Sets:   All 184 GT rows vs Cleaned identifiable subset (unidentifiable_gt.json).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
const manifest = JSON.parse(fs.readFileSync('/var/tmp/benchmark-v26/benchmark_manifest.json', 'utf8'));
const flags = JSON.parse(fs.readFileSync(path.join(__dirname, 'unidentifiable_gt.json'), 'utf8'));
const exactAliases = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/aliases_all26_fixed.json'), 'utf8'));
const typeAliasesDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'product_type_aliases.json'), 'utf8'));
const raw2 = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/raw_track2_all26.json'), 'utf8'));
const raw1 = JSON.parse(fs.readFileSync(path.join(MS, 'raw_track1.json'), 'utf8'));

const flaggedSet = new Set(flags.flagged.map((f) => `${f.image_id}|${f.item_no}`));
const exactByKey = new Map(exactAliases.items.map((a) => [`${a.image_id}|${a.item_no}`, a.aliases]));
const typeByKey = new Map(typeAliasesDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, a.type_aliases]));

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const aliasMatch = (pred, al) => { const p = norm(pred); if (!p) return false; return (al || []).some((a) => { const an = norm(a); return an && (an === p || an.includes(p) || p.includes(an)); }); };
const r4 = (x) => Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null;

function groupFor(imageId) {
  if (/^FRG_/.test(imageId)) return 'Home';
  if (['BRD_04', 'BSC_04', 'FRZ_04'].includes(imageId)) return 'Close-up';
  return 'Wide-dense';
}

const gtRows = [];
for (const im of manifest.images) {
  for (const it of im.items) {
    const key = `${im.image_id}|${it.item_no}`;
    const w = Math.round((it.box_2d[3] - it.box_2d[1]) / 1000 * 1080);
    const h = Math.round((it.box_2d[2] - it.box_2d[0]) / 1000 * 1920);
    gtRows.push({
      key, image_id: im.image_id, item_no: it.item_no, food_name: it.food_name, box_2d: it.box_2d,
      group: groupFor(im.image_id), cleaned: !flaggedSet.has(key),
      exact: exactByKey.get(key) || [], type: typeByKey.get(key) || [],
    });
  }
}
const gtByFrame = new Map();
for (const g of gtRows) { if (!gtByFrame.has(g.image_id)) gtByFrame.set(g.image_id, []); gtByFrame.get(g.image_id).push(g); }
const gridById = new Map(raw2.grids.map((g) => [g.gridId, g]));

const MODELS = ['deepseek-v4.1-flash-1214', 'gemini-3.5-flash-lite', 'deepseek-v4.1-flash-1017'];

// ---------- Track 2 ----------
function scoreTrack2(model) {
  const calls = raw2.calls.filter((c) => c.model === model && c.key !== 'warmup' && c.validJson);
  const predsByGridRep = new Map();
  for (const c of calls) {
    const rep = c.key.includes('|r1') ? 1 : 2;
    const m = new Map();
    for (const p of c.parsed?.items || []) { const cell = Number(p.cell); if (!m.has(cell)) m.set(cell, String(p.label || '').trim()); }
    predsByGridRep.set(`${c.gridId}|${rep}`, m);
  }
  const repeats = [1, 2];
  const totals = {};
  const add = (bucket, cleanedSet, level, group) => {
    const k = `${level}|${cleanedSet ? 'cleaned' : 'all184'}|${group}`;
    if (!totals[k]) totals[k] = { hits: 0, total: 0 };
    return totals[k];
  };
  const detail = {};
  for (const level of ['exact', 'type']) {
    for (const cleanedSet of [false, true]) {
      const perGroup = {};
      let hits = 0, total = 0;
      for (const g of gtRows) {
        if (cleanedSet && !g.cleaned) continue;
        for (const grid of raw2.grids) {
          if (grid.frameId !== g.image_id) continue;
          const cellObj = grid.cells.find((c) => c.item_no === g.item_no);
          if (!cellObj) continue;
          for (const rep of repeats) {
            const pred = predsByGridRep.get(`${grid.gridId}|${rep}`)?.get(cellObj.cell) || '';
            const ok = aliasMatch(pred, level === 'exact' ? g.exact : g.type);
            total += 1; if (ok) hits += 1;
            const grp = g.group;
            perGroup[grp] = perGroup[grp] || { hits: 0, total: 0 };
            perGroup[grp].total += 1; if (ok) perGroup[grp].hits += 1;
          }
        }
      }
      detail[`${level}|${cleanedSet ? 'cleaned' : 'all184'}`] = {
        recall: r4(total ? hits / total : 0), hits, total,
        by_group: Object.fromEntries(Object.entries(perGroup).map(([k, v]) => [k, { recall: r4(v.total ? v.hits / v.total : 0), hits: v.hits, total: v.total }])),
      };
    }
  }
  return detail;
}

// ---------- Track 1 ----------
function centreInside(box, gtBox) {
  if (!box || !gtBox) return false;
  const cy = (box[0] + box[2]) / 2, cx = (box[1] + box[3]) / 2;
  return cy >= gtBox[0] && cy <= gtBox[2] && cx >= gtBox[1] && cx <= gtBox[3];
}
function normBox(raw) {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const v = raw.slice(0, 4).map(Number);
  if (v.some((x) => !Number.isFinite(x))) return null;
  let [y0, x0, y1, x1] = v;
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  return [y0, x0, y1, x1];
}
function scoreTrack1(model) {
  // Include failed/invalid-JSON calls: failures count as misses so every model
  // shares the same denominator (10 frames x 2 repeats x GT items).
  const calls = raw1.calls.filter((c) => c.model === model && c.key !== 'warmup');
  const detail = {};
  for (const level of ['exact', 'type']) {
    for (const cleanedSet of [false, true]) {
      const perGroup = {};
      let hits = 0, total = 0;
      for (const c of calls) {
        const frameId = c.key.split('|r')[0];
        const gts = (gtByFrame.get(frameId) || []).filter((g) => !cleanedSet || g.cleaned);
        if (!gts.length) continue;
        const preds = c.validJson
          ? (c.parsed?.items || []).map((p) => ({ label: String(p.label || ''), box: normBox(p.box_2d ?? p.box2d) })).filter((p) => p.box)
          : [];
        for (const g of gts) {
          total += 1;
          perGroup[g.group] = perGroup[g.group] || { hits: 0, total: 0 };
          perGroup[g.group].total += 1;
        }
        const candidates = [];
        gts.forEach((g, gi) => preds.forEach((p, pi) => {
          if (!centreInside(p.box, g.box_2d)) return;
          if (!aliasMatch(p.label, level === 'exact' ? g.exact : g.type)) return;
          candidates.push({ gi, pi, g });
        }));
        const usedG = new Set(), usedP = new Set();
        for (const cand of candidates) {
          if (usedG.has(cand.gi) || usedP.has(cand.pi)) continue;
          usedG.add(cand.gi); usedP.add(cand.pi);
          hits += 1;
          perGroup[cand.g.group].hits += 1;
        }
      }
      detail[`${level}|${cleanedSet ? 'cleaned' : 'all184'}`] = {
        recall: r4(total ? hits / total : 0), hits, total,
        by_group: Object.fromEntries(Object.entries(perGroup).map(([k, v]) => [k, { recall: r4(v.total ? v.hits / v.total : 0), hits: v.hits, total: v.total }])),
      };
    }
  }
  return detail;
}

const out = {
  benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
  cleaned_subset: { total: gtRows.length, flagged: flaggedSet.size, cleaned: gtRows.filter((g) => g.cleaned).length, ceiling: r4(gtRows.filter((g) => g.cleaned).length / gtRows.length) },
  group_mapping: { Home: 'all FRG_* home frames (excl. empty FRG_11)', 'Close-up': 'BRD_04, BSC_04, FRZ_04', 'Wide-dense': 'all remaining supermarket frames (incl. BRD_01, BSC_03, FRZ_01)' },
  track2: {}, track1: {},
};
for (const model of MODELS) {
  out.track2[model] = scoreTrack2(model);
  out.track1[model] = scoreTrack1(model);
}
fs.writeFileSync(path.join(__dirname, 'rescore_scores.json'), JSON.stringify(out, null, 2) + '\n');

function fmtCell(detail, level, set, group) {
  const k = `${level}|${set}`;
  const d = detail[k];
  if (!d) return '-';
  if (group === 'overall') return `${d.recall} (${d.hits}/${d.total})`;
  const g = d.by_group[group];
  return g ? `${g.recall}` : '-';
}

const md = [
  '# Task 5 — Dual-Level Rescore on Cleaned GT (Track 2 + Track 1)',
  '',
  `- Cleaned identifiable GT subset: **N_clean = ${out.cleaned_subset.cleaned} / ${gtRows.length}** (flagged=${flaggedSet.size}; ceiling ${(out.cleaned_subset.ceiling * 100).toFixed(1)}%).`,
  '- Levels: **Exact SKU** (`aliases_all26_fixed.json`) vs **Product Type** (`product_type_aliases.json`, nutrition-equivalent).',
  '- Track 2: all 26 frames / 30 grids / 2 repeats. Track 1: saved 10-frame whole-frame 1024px calls (2 repeats), with box-centre-inside-GT-box + alias requirement.',
  '- Group mapping: Home = all FRG_* non-empty frames; Close-up = BRD_04, BSC_04, FRZ_04; Wide-dense = remaining supermarket frames (BRD_01, BSC_03, FRZ_01 included; Track 1 has only the original 10-frame groups).',
  '',
  '## Track 2 — Cleaned GT (N_clean=116) and All-184 recall at both levels',
  '',
  '| Model | Level | All 184 overall | Cleaned overall | Cleaned Home | Cleaned Close-up | Cleaned Wide-dense |',
  '|---|---|---|---|---|---|---|',
  ...MODELS.flatMap((m) => ['exact', 'type'].map((level) => `| ${m} | ${level === 'exact' ? 'Exact SKU' : 'Product Type'} | ${fmtCell(out.track2[m], level, 'all184', 'overall')} | ${fmtCell(out.track2[m], level, 'cleaned', 'overall')} | ${fmtCell(out.track2[m], level, 'cleaned', 'Home')} | ${fmtCell(out.track2[m], level, 'cleaned', 'Close-up')} | ${fmtCell(out.track2[m], level, 'cleaned', 'Wide-dense')} |`)),
  '',
  '## Track 1 — Cleaned GT (10-frame subset) and All-184 recall at both levels',
  '',
  '| Model | Level | All GT overall | Cleaned overall | Cleaned Home | Cleaned Close-up | Cleaned Wide-dense |',
  '|---|---|---|---|---|---|---|',
  ...MODELS.flatMap((m) => ['exact', 'type'].map((level) => `| ${m} | ${level === 'exact' ? 'Exact SKU' : 'Product Type'} | ${fmtCell(out.track1[m], level, 'all184', 'overall')} | ${fmtCell(out.track1[m], level, 'cleaned', 'overall')} | ${fmtCell(out.track1[m], level, 'cleaned', 'Home')} | ${fmtCell(out.track1[m], level, 'cleaned', 'Close-up')} | ${fmtCell(out.track1[m], level, 'cleaned', 'Wide-dense')} |`)),
  '',
  '## Key observations',
  '',
  '- Product-Type rescore credits nutrition-equivalent brand/flavour/variant mismatches; Exact-SKU is the strict identity ceiling.',
  '- Cleaned-GT rescore removes unidentifiable/wrong-label rows from the denominator (N_clean=116/184), exposing the true floor of visual identifiability on these 1080×1920 video frames.',
  '- Track 1 (whole-frame 1024px) vs Track 2 (oracle crop grids): gap shows localization/crop-oracle advantage vs whole-frame detection/box-centre constraint.',
  '',
];
fs.writeFileSync(path.join(__dirname, 'summary.md'), md.join('\n'));
console.log('rescore done; N_clean', out.cleaned_subset.cleaned);
