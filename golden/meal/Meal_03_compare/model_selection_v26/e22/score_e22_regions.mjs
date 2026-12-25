#!/usr/bin/env node
/**
 * E22 canonical scorer — exact apples-to-apples comparison of slot_6region, reg_4,
 * reg_6, reg_9, reg_adaptive vs E19 v0.2 Arm B using buildGt() from e15_lib.mjs.
 * Also reports: boundary duplicates, menu/poster line-split audit, unreadable flags,
 * Item 4 check (BSC_03/BSC_01/BSC_04/FRZ_02 truncation + verb_conf AUROC), and decision rule.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_SHA, buildGt, r4, median, pct, aliasMatchU, dishMatchU, loadDataset } from '../e19/e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RAW_PATH = path.join(OUT_DIR, 'e22_regions_raw.json');
const E19_SCORES = path.resolve(OUT_DIR, '../e19/e19_v02_scores.json');

const raw = JSON.parse(fs.readFileSync(RAW_PATH, 'utf8'));
const e19B = JSON.parse(fs.readFileSync(E19_SCORES, 'utf8')).arms.B;
const { gtRows, manifest } = buildGt();
const images = loadDataset();

const MENU_FILES = {
  MENU_S3_P1: 'set3_restaurant_menu_page1.jpg',
  MENU_S3_P2: 'set3_restaurant_menu_page2.jpg',
  MENU_S4_BEV: 'set4_juice_and_beverage_list.jpg',
  MENU_S5_BANNER: 'set5_restaurant_banner_menu.jpg',
};
const menuItems = manifest.menu_group?.items || [];

const shelfIds = images.filter((x) => x.dataset === 'v26' && x.scene_type === 'shelf').map((x) => x.id);
const fridgeIds = images.filter((x) => x.dataset === 'v26' && x.scene_type === 'fridge').map((x) => x.id);
const menuIds = Object.keys(MENU_FILES);
const onlineIds = images.filter((x) => x.dataset === 'v27_online').map((x) => x.id);

function aurocMW(scores, labels) {
  const n = scores.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => scores[a] - scores[b]);
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && scores[idx[j + 1]] === scores[idx[i]]) j += 1;
    const r = 0.5 * (i + j) + 1;
    for (let k = i; k <= j; k += 1) ranks[idx[k]] = r;
    i = j + 1;
  }
  let pos = 0, neg = 0, sumPos = 0;
  for (let k = 0; k < n; k += 1) {
    if (labels[k] === 1) { pos += 1; sumPos += ranks[k]; } else neg += 1;
  }
  if (!pos || !neg) return null;
  return r4((sumPos - pos * (pos + 1) / 2) / (pos * neg));
}

function scorePack(modeObj, fids) {
  let ex = 0, st = 0, gtN = 0, preds = 0, matched = 0, rawTot = 0, dupRem = 0, unrTot = 0, unrMissed = 0;
  const lats = [], costs = [];
  let inv = 0, lp = 0, tr = 0, callsTot = 0;
  for (const fid of fids) {
    const rec = modeObj[fid];
    const items = rec.items.map((x) => x.n);
    const gts = gtRows.filter((r) => r.image_id === fid && r.cleaned);
    gtN += gts.length; preds += items.length;
    rawTot += rec.raw_count; dupRem += rec.boundary_dups_removed;
    unrTot += rec.unreadable_count || 0;
    callsTot += rec.calls;
    lats.push(rec.wall_ms / 1000); costs.push(rec.cost_usd);
    if (rec.any_invalid) inv += 1;
    if (rec.any_loop) lp += 1;
    if (rec.any_trunc) tr += 1;
    const used = new Set(); let fMiss = 0;
    for (const g of gts) {
      let pi = items.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
      if (pi >= 0) { used.add(pi); ex += 1; st += 1; }
      else {
        pi = items.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
        if (pi >= 0) { used.add(pi); st += 1; }
        else fMiss += 1;
      }
    }
    matched += used.size;
    if (fMiss > 0 && (rec.unreadable_count || 0) > 0) unrMissed += Math.min(fMiss, rec.unreadable_count);
  }
  return {
    frames: fids.length, gt: gtN, preds, exact_hits: ex, strict_hits: st,
    exact_recall: r4(ex / gtN), strict_recall: r4(st / gtN),
    precision_strict: r4(preds ? matched / preds : 0),
    boundary_dup_count: dupRem, boundary_dup_pct: r4(rawTot ? dupRem / rawTot : 0),
    unreadable_flags: unrTot, missed_gt_on_flagged_frames: unrMissed,
    latency_s: { p50: r4(median(lats)), p95: r4(pct(lats, 0.95)) },
    calls_per_frame: r4(callsTot / fids.length),
    cost_usd_per_frame: Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(6)),
    invalid_frames: inv, loop_frames: lp, trunc_frames: tr,
  };
}

function scoreMenu(modeObj) {
  let hits = 0, gtN = 0, preds = 0, rawTot = 0, dupRem = 0, splitFrag = 0, callsTot = 0;
  const lats = [], costs = [], perMenu = {};
  let inv = 0, lp = 0;
  for (const fid of menuIds) {
    const rec = modeObj[fid];
    const items = rec.items.map((x) => x.n);
    const gts = menuItems.filter((it) => path.basename(it.source_image || '') === MENU_FILES[fid]);
    gtN += gts.length; preds += items.length;
    rawTot += rec.raw_count; dupRem += rec.boundary_dups_removed;
    callsTot += rec.calls;
    lats.push(rec.wall_ms / 1000); costs.push(rec.cost_usd);
    if (rec.any_invalid) inv += 1;
    if (rec.any_loop) lp += 1;
    const used = new Set(); let fHit = 0;
    for (const g of gts) {
      const pi = items.findIndex((p, i) => !used.has(i) && dishMatchU(p, g.food_name));
      if (pi >= 0) { used.add(pi); fHit += 1; }
    }
    hits += fHit;
    // Count unmatched predictions that are short/partial fragments of a GT dish (line-split indicator)
    let fFrag = 0;
    for (let i = 0; i < items.length; i += 1) {
      if (used.has(i)) continue;
      const p = items[i];
      if (p.length <= 16 && gts.some((g) => g.food_name.toLowerCase().includes(p.toLowerCase()))) fFrag += 1;
    }
    splitFrag += fFrag;
    perMenu[fid] = { hits: fHit, gt: gts.length, preds: items.length, frag: fFrag, ms: rec.wall_ms };
  }
  return {
    frames: menuIds.length, gt: gtN, preds, hits,
    recall: r4(hits / gtN), precision: r4(preds ? hits / preds : 0),
    boundary_dup_count: dupRem, boundary_dup_pct: r4(rawTot ? dupRem / rawTot : 0),
    suspected_split_fragments: splitFrag,
    latency_s: { p50: r4(median(lats)), p95: r4(pct(lats, 0.95)) },
    calls_per_frame: r4(callsTot / menuIds.length),
    cost_usd_per_frame: Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(6)),
    invalid_frames: inv, loop_frames: lp, per_menu: perMenu,
  };
}

function confCalibration(modeObj) {
  const scores = [], labels = [];
  for (const fid of [...shelfIds, ...fridgeIds, 'FRG_11']) {
    const rec = modeObj[fid];
    const gts = gtRows.filter((r) => r.image_id === fid && r.cleaned);
    for (const it of rec.items) {
      const ok = fid !== 'FRG_11' && gts.some((g) => aliasMatchU(it.n, g.exact) || aliasMatchU(it.n, g.type));
      scores.push(-it.c);
      labels.push(ok ? 0 : 1);
    }
  }
  const bins = [
    { label: '[0.00,0.55)', lo: 0, hi: 0.55, n: 0, err: 0 },
    { label: '[0.55,0.75)', lo: 0.55, hi: 0.75, n: 0, err: 0 },
    { label: '[0.75,0.90)', lo: 0.75, hi: 0.90, n: 0, err: 0 },
    { label: '[0.90,1.00]', lo: 0.90, hi: 1.01, n: 0, err: 0 },
  ];
  for (let i = 0; i < scores.length; i += 1) {
    const c = -scores[i];
    const b = bins.find((x) => c >= x.lo && c < x.hi);
    if (b) { b.n += 1; if (labels[i] === 1) b.err += 1; }
  }
  for (const b of bins) b.error_rate = r4(b.n ? b.err / b.n : 0);
  return { n: scores.length, auroc_error: aurocMW(scores, labels), bins };
}

const MODES = ['slot_6region', 'reg_4', 'reg_6', 'reg_9', 'reg_adaptive'];
const results = {};
for (const m of MODES) {
  const mo = raw.modes[m];
  const shelf = scorePack(mo, shelfIds);
  const fridge = scorePack(mo, fridgeIds);
  const menu = scoreMenu(mo);
  const em = mo.FRG_11;
  const p01 = mo.poster_01;
  const onLats = onlineIds.map((id) => mo[id].wall_ms / 1000);
  const worst = Math.min(shelf.strict_recall, fridge.strict_recall, menu.recall);
  const eligible = shelf.latency_s.p50 <= 3.0 && fridge.latency_s.p50 <= 3.0 && menu.latency_s.p50 <= 6.0 && em.deduped_count === 0;
  const hard4 = ['BSC_03', 'BSC_01', 'BSC_04', 'FRZ_02'].map((f) => ({ id: f, trunc: mo[f].any_trunc, inv: mo[f].any_invalid, lp: mo[f].any_loop, n: mo[f].deduped_count }));
  results[m] = {
    worst_scene_recall: worst,
    total_clean_hits_out_of_299: shelf.strict_hits + fridge.strict_hits + menu.hits,
    eligible,
    shelf, fridge, menu,
    empty: { fp: em.deduped_count, latency_s: r4(em.wall_ms / 1000) },
    poster_01: { items: p01.deduped_count, loop: p01.any_loop, inv: p01.any_invalid, ms: p01.wall_ms, boundary_dups: p01.boundary_dups_removed },
    online_latency_s: { p50: r4(median(onLats)), p95: r4(pct(onLats, 0.95)) },
    hard4_check: hard4,
    conf_calibration: confCalibration(mo),
  };
}

const SIMP = { slot_6region: 1, reg_4: 2, reg_6: 3, reg_adaptive: 4, reg_9: 5 };
const elig = MODES.filter((m) => results[m].eligible);
const pool = elig.length ? elig : MODES;
const bestWorst = Math.max(...pool.map((m) => results[m].worst_scene_recall));
const bestTot = Math.max(...pool.map((m) => results[m].total_clean_hits_out_of_299));
const finalists = pool.filter((m) => (bestWorst - results[m].worst_scene_recall) <= 0.05 && (bestTot - results[m].total_clean_hits_out_of_299) <= 5)
  .sort((a, b) => SIMP[a] - SIMP[b]);
const winner = finalists[0] || [...pool].sort((a, b) => results[b].worst_scene_recall - results[a].worst_scene_recall)[0];

const out = { locked_sha256: LOCK_SHA, e19_v02_arm_b_ref: e19B, modes: results, decision: { eligible_arms: elig, best_worst: bestWorst, best_total: bestTot, finalists, winner } };
fs.writeFileSync(path.join(OUT_DIR, 'e22_regions_scores.json'), JSON.stringify(out, null, 2));

const fmt = (x) => `${(x * 100).toFixed(2)}%`;
let md = [
  '# E22 — Full 40-Image Region Benchmark (`slot_6region` vs `reg_4` / `reg_6` / `reg_9` / `reg_adaptive`)',
  '',
  `- **Canonical scorer:** \`buildGt()\` from \`e15_lib.mjs\` + \`aliasMatchU\` / \`dishMatchU\` / \`dedupeSmartV02\`.`,
  `- **Baseline ref — E19 v0.2 Arm B:** \`shelf\` \`84/85 (98.82%)\` \`2.1/12.6s\` (\`\$0.00125\`) · \`fridge\` \`21/31 (67.74%)\` \`0.8/1.6s\` (\`\$0.00053\`) · \`menu\` \`180/183 (98.36%)\` \`3.7/6.7s\` (\`\$0.00114\`) · \`empty\` \`0 FP\`.`,
  '',
  '## 1. Per-Scene Headline Comparison',
  '| Mode | Worst-Scene | Hits (/299) | `shelf` 14f (`N=85`) | `fridge` 11f (`N=31`) | `menu` 4 (`N=183`) | `empty` | `poster_01` | Eligible |',
  '|---|---:|---:|---|---|---|---|---|---|',
];
for (const m of MODES) {
  const r = results[m];
  md.push(`| **${m}** | **${fmt(r.worst_scene_recall)}** | ${r.total_clean_hits_out_of_299} | ${r.shelf.strict_hits}/85 (**${fmt(r.shelf.strict_recall)}**), p=${fmt(r.shelf.precision_strict)}, ${r.shelf.latency_s.p50}/${r.shelf.latency_s.p95}s | ${r.fridge.strict_hits}/31 (**${fmt(r.fridge.strict_recall)}**), p=${fmt(r.fridge.precision_strict)}, ${r.fridge.latency_s.p50}/${r.fridge.latency_s.p95}s | ${r.menu.hits}/183 (**${fmt(r.menu.recall)}**), frag=${r.menu.suspected_split_fragments}, ${r.menu.latency_s.p50}/${r.menu.latency_s.p95}s | **${r.empty.fp} FP** | ${r.poster_01.items} (lp=${r.poster_01.loop}) | **${r.eligible ? 'YES' : 'NO'}** |`);
}
md = md.concat([
  '',
  '## 2. Boundary Duplicates, Unreadable Flags, Truncations & Cost/Frame',
  '| Mode | `shelf` Dup % | `fridge` Dup % | `menu` Dup % | `shelf`/`fridge` Unread Flags | `shelf` Inv/Loop/Trunc | Calls/fr (`s`/`f`/`m`) | Cost/fr (`s`/`f`/`m`) | `conf` AUROC |',
  '|---|---:|---:|---:|---|---|---|---:|---:|',
]);
for (const m of MODES) {
  const r = results[m];
  md.push(`| ${m} | ${fmt(r.shelf.boundary_dup_pct)} (${r.shelf.boundary_dup_count}) | ${fmt(r.fridge.boundary_dup_pct)} (${r.fridge.boundary_dup_count}) | ${fmt(r.menu.boundary_dup_pct)} (${r.menu.boundary_dup_count}) | ${r.shelf.unreadable_flags} / ${r.fridge.unreadable_flags} | ${r.shelf.invalid_frames}/${r.shelf.loop_frames}/${r.shelf.trunc_frames} | ${r.shelf.calls_per_frame}/${r.fridge.calls_per_frame}/${r.menu.calls_per_frame} | \$${r.shelf.cost_usd_per_frame.toFixed(5)}/\$${r.fridge.cost_usd_per_frame.toFixed(5)}/\$${r.menu.cost_usd_per_frame.toFixed(5)} | **${r.conf_calibration.auroc_error}** |`);
}
md = md.concat([
  '',
  '## 3. Item 4 Check — Hard 4 Shelf Frames (`BSC_03, BSC_01, BSC_04, FRZ_02`)',
  ...MODES.map((m) => `- **${m}:** \`${JSON.stringify(results[m].hard4_check)}\` · \`conf\` AUROC = **\`${results[m].conf_calibration.auroc_error}\`** (\`N=${results[m].conf_calibration.n}\`)`),
  '',
  '## 4. Winner',
  `- **Eligible:** \`${elig.join(', ')}\` · **Finalists (≤5 items):** \`${finalists.join(', ')}\` · **WINNER: \`${winner}\`**`,
  '',
]);
fs.writeFileSync(path.join(OUT_DIR, 'e22_regions_report.md'), md.join('\n'));
console.log(md.join('\n'));
