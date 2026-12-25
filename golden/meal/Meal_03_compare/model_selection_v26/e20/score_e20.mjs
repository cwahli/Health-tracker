#!/usr/bin/env node
/**
 * E20 Scorer — Before (Pass 1) vs After (Pass 1 + Pass 2) per scene,
 * raw v2.6 cleaned_gt AND with gt_additions_v27_overlay.json,
 * calibration check, hallucination rejections vs false rejections, and target PASS/FAIL.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_SHA, buildGt, r4, median, pct, aliasMatchU, dishMatchU, dedupeSmartV02 } from '../e19/e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RAW_PATH = path.join(OUT_DIR, 'e20_raw.json');
const OVERLAY_PATH = path.resolve(OUT_DIR, '../e19/gt_additions_v27_overlay.json');
const E19_V02_SCORES = path.resolve(OUT_DIR, '../e19/e19_v02_scores.json');

const raw = JSON.parse(fs.readFileSync(RAW_PATH, 'utf8'));
const overlay = JSON.parse(fs.readFileSync(OVERLAY_PATH, 'utf8'));
const e19B = JSON.parse(fs.readFileSync(E19_V02_SCORES, 'utf8')).arms.B;
const { gtRows, manifest } = buildGt();

const MENU_FILES = {
  MENU_S3_P1: 'set3_restaurant_menu_page1.jpg',
  MENU_S3_P2: 'set3_restaurant_menu_page2.jpg',
  MENU_S4_BEV: 'set4_juice_and_beverage_list.jpg',
  MENU_S5_BANNER: 'set5_restaurant_banner_menu.jpg',
};
const menuItems = manifest.menu_group?.items || [];

const overlayByFrame = new Map();
for (const a of overlay.additions || []) {
  if (!overlayByFrame.has(a.frameId)) overlayByFrame.set(a.frameId, []);
  overlayByFrame.get(a.frameId).push(a.proposed_item);
}

function getFrameGt(fid, withOverlay) {
  const base = gtRows.filter((r) => r.image_id === fid && r.cleaned).map((r) => {
    if (withOverlay && fid === 'FRG_02' && String(r.food_name).includes('Moutarde de Dijon')) {
      return { exact: ['peanut butter', 'pate a tartiner aux cacahuetes', 'crunchy peanut butter'], type: ['peanut butter', 'nut butter', 'spread'], food_name: 'Peanut butter 525g (v2.7 fix)' };
    }
    return { exact: r.exact, type: r.type, food_name: r.food_name };
  });
  if (withOverlay && overlayByFrame.has(fid)) {
    for (const item of overlayByFrame.get(fid)) {
      base.push({ exact: [item], type: [item], food_name: item });
    }
  }
  return base;
}

function scorePackItems(fids, itemGetter, withOverlay) {
  let ex = 0, st = 0, gtN = 0, predsN = 0, matchedN = 0;
  for (const fid of fids) {
    const preds = itemGetter(raw.results[fid]);
    const gts = getFrameGt(fid, withOverlay);
    gtN += gts.length; predsN += preds.length;
    const used = new Set();
    for (const g of gts) {
      let pi = preds.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
      if (pi >= 0) { used.add(pi); ex += 1; st += 1; }
      else {
        pi = preds.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
        if (pi >= 0) { used.add(pi); st += 1; }
      }
    }
    matchedN += used.size;
  }
  return {
    gt: gtN, preds: predsN, exact_hits: ex, strict_hits: st,
    exact_recall: r4(gtN ? ex / gtN : 0),
    strict_recall: r4(gtN ? st / gtN : 0),
    precision_strict: r4(predsN ? matchedN / predsN : 0),
  };
}

function scoreMenuItems(itemGetter) {
  const fids = Object.keys(MENU_FILES);
  let hits = 0, gtN = 0, predsN = 0;
  for (const fid of fids) {
    const preds = itemGetter(raw.results[fid]);
    const gts = menuItems.filter((it) => path.basename(it.source_image || '') === MENU_FILES[fid]);
    gtN += gts.length; predsN += preds.length;
    const used = new Set();
    for (const g of gts) {
      const pi = preds.findIndex((p, i) => !used.has(i) && dishMatchU(p, g.food_name));
      if (pi >= 0) { used.add(pi); hits += 1; }
    }
  }
  return { gt: gtN, preds: predsN, hits, recall: r4(gtN ? hits / gtN : 0), precision: r4(predsN ? hits / predsN : 0) };
}

const vals = Object.values(raw.results);
const shelfIds = vals.filter((x) => x.dataset === 'v26' && x.scene_type === 'shelf').map((x) => x.id);
const fridgeIds = vals.filter((x) => x.dataset === 'v26' && x.scene_type === 'fridge').map((x) => x.id);
const menuIds = Object.keys(MENU_FILES);

const getP1 = (r) => dedupeSmartV02(r.p1_items.map((x) => x.n), r.scene_type === 'menu' ? 'text' : 'auto');
const getP2 = (r) => dedupeSmartV02(r.final_items.map((x) => x.n), r.scene_type === 'menu' ? 'text' : 'auto');

// Pass-1 calibration check (v2.6 shelf + fridge + empty + menus)
const bins = [
  { label: '[0.00, 0.55)', lo: 0, hi: 0.55, n: 0, err: 0 },
  { label: '[0.55, 0.75)', lo: 0.55, hi: 0.75, n: 0, err: 0 },
  { label: '[0.75, 0.90)', lo: 0.75, hi: 0.90, n: 0, err: 0 },
  { label: '[0.90, 1.00]', lo: 0.90, hi: 1.01, n: 0, err: 0 },
];
for (const fid of [...shelfIds, ...fridgeIds, 'FRG_11']) {
  const r = raw.results[fid];
  const gts = getFrameGt(fid, true);
  for (const it of r.p1_items) {
    const ok = fid !== 'FRG_11' && gts.some((g) => aliasMatchU(it.n, g.exact) || aliasMatchU(it.n, g.type));
    const b = bins.find((x) => it.c >= x.lo && it.c < x.hi);
    if (b) { b.n += 1; if (!ok) b.err += 1; }
  }
}
for (const b of bins) b.error_rate = r4(b.n ? b.err / b.n : 0);

// Pass-2 decision & hallucination rejection audit
let p2Counts = { confirmed: 0, corrected: 0, rejected: 0, needs_user: 0, timeout_keep: 0, added_from_unid: 0 };
let rejTrueHalluc = 0, rejMatchedGt = 0;
const rejExamples = [];
for (const r of vals) {
  const gts = r.dataset === 'v26' ? getFrameGt(r.id, true) : null;
  for (const d of r.p2_decisions) {
    if (d.status in p2Counts) p2Counts[d.status] += 1;
    if (d.kind === 'unid' && (d.status === 'confirmed' || d.status === 'corrected')) p2Counts.added_from_unid += 1;
    if (d.status === 'rejected' && d.kind === 'item') {
      const matched = gts && gts.some((g) => aliasMatchU(d.orig_name, g.exact) || aliasMatchU(d.orig_name, g.type));
      if (matched) rejMatchedGt += 1;
      else rejTrueHalluc += 1;
      if (rejExamples.length < 15) rejExamples.push({ frameId: r.id, orig: d.orig_name, reason: d.reason, matched_gt: Boolean(matched) });
    }
  }
}

function sceneBlock(ids, kind) {
  const recs = ids.map((id) => raw.results[id]);
  const p1L = recs.map((r) => r.p1_wall_ms / 1000);
  const totL = recs.map((r) => r.total_wall_ms / 1000);
  const totItems = recs.reduce((s, r) => s + r.p1_item_count, 0);
  const totFlag = recs.reduce((s, r) => s + r.flagged_count, 0);
  const totSent = recs.reduce((s, r) => s + r.sent_to_p2, 0);
  const totTO = recs.reduce((s, r) => s + r.p2_timed_out, 0);
  const cost = recs.reduce((s, r) => s + r.p1_cost_usd + r.p2_cost_usd, 0) / recs.length;
  const out = {
    frames: recs.length,
    flagged_pct: r4(totItems ? totFlag / totItems : 0),
    flagged_count: totFlag, sent_to_p2: totSent, timed_out_p2: totTO,
    p1_latency_s: { p50: r4(median(p1L)), p95: r4(pct(p1L, 0.95)) },
    total_latency_s: { p50: r4(median(totL)), p95: r4(pct(totL, 0.95)) },
    delta_p50_s: r4(median(totL) - median(p1L)),
    delta_p95_s: r4(pct(totL, 0.95) - pct(p1L, 0.95)),
    avg_cost_usd: Number(cost.toFixed(6)),
    invalid_frames: recs.filter((r) => r.p1_invalid).length,
    loop_frames: recs.filter((r) => r.p1_loop).length,
  };
  if (kind === 'pack') {
    out.raw_before = scorePackItems(ids, getP1, false);
    out.raw_after = scorePackItems(ids, getP2, false);
    out.overlay_before = scorePackItems(ids, getP1, true);
    out.overlay_after = scorePackItems(ids, getP2, true);
  } else if (kind === 'menu') {
    out.before = scoreMenuItems(getP1);
    out.after = scoreMenuItems(getP2);
  }
  return out;
}

const shelf = sceneBlock(shelfIds, 'pack');
const fridge = sceneBlock(fridgeIds, 'pack');
const menu = sceneBlock(menuIds, 'menu');
const empty = {
  fp_before: getP1(raw.results.FRG_11).length,
  fp_after: getP2(raw.results.FRG_11).length,
  latency_s: r4(raw.results.FRG_11.total_wall_ms / 1000),
};
const onlineIds = vals.filter((x) => x.dataset === 'v27_online').map((x) => x.id);
const online = sceneBlock(onlineIds, 'online');

const targets = {
  fridge_recall_ge_85_raw: fridge.raw_after.strict_recall >= 0.85,
  fridge_recall_ge_85_overlay: fridge.overlay_after.strict_recall >= 0.85,
  fridge_p95_le_3_2s: fridge.total_latency_s.p95 <= 3.2,
  shelf_delta_p50_le_1s: shelf.delta_p50_s <= 1.0,
  shelf_delta_p95_le_1s: shelf.delta_p95_s <= 1.0,
  menu_delta_p50_le_1s: menu.delta_p50_s <= 1.0,
  menu_delta_p95_le_1s: menu.delta_p95_s <= 1.0,
  empty_zero_fp: empty.fp_after === 0,
};

const out = {
  locked_sha256: LOCK_SHA,
  calibration_p1_bins: bins,
  pass2_decision_counts: p2Counts,
  hallucinations_rejected: rejTrueHalluc,
  false_rejections_matched_gt: rejMatchedGt,
  rejection_examples: rejExamples,
  scenes: { shelf, fridge, menu, empty, v27_online: online },
  targets,
  e19_v02_arm_b_latency_ref: {
    shelf: e19B.shelf.latency_s, fridge: e19B.fridge.latency_s, menu: e19B.menu.latency_s,
  },
};
fs.writeFileSync(path.join(OUT_DIR, 'e20_scores.json'), JSON.stringify(out, null, 2));

const fmt = (x) => `${(x * 100).toFixed(2)}%`;
const md = [
  '# E20 — Per-Item Confidence-Gated Refinement on Arm B (v0.2)',
  '',
  `- **Gate (chosen from E20a):** Flag item if \`conf < 0.75 || !evidence || uncertainty_reason !== 'none'\` + all \`unidentified_objects\`. Parallel native full-res 15%-padded crops, capped at **≤6 items / ≤1.5 s**.`,
  `- **Pass-2 actions (40 images):** \`confirmed=${p2Counts.confirmed}\`, \`corrected=${p2Counts.corrected}\`, \`rejected=${p2Counts.rejected}\`, \`needs_user=${p2Counts.needs_user}\`, \`timeout_keep=${p2Counts.timeout_keep}\`, \`added_from_unid=${p2Counts.added_from_unid}\`.`,
  `- **Hallucination rejection audit:** **${rejTrueHalluc}** non-GT/hallucinated items rejected vs **${rejMatchedGt}** false rejections (matched GT/overlay).`,
  '',
  '## 1. Pass-1 Calibration Check (v2.6 `shelf` + `fridge` + `empty`)',
  '| Confidence Bin | N | Errors | Error Rate |',
  '|---|---:|---:|---:|',
  ...bins.map((b) => `| \`${b.label}\` | ${b.n} | ${b.err} | **${fmt(b.error_rate)}** |`),
  '',
  '## 2. Before (Pass 1) vs After (Pass 1 + Pass 2) — Per Scene',
  '| Scene | Raw Recall (Before → After) | Raw Prec (B → A) | Overlay Recall (B → A) | Flagged % (Sent / TO) | p50 / p95 Before (s) | p50 / p95 After (s) | Delta p50 / p95 |',
  '|---|---|---|---|---|---:|---:|---:|',
  `| \`shelf\` (14f) | ${shelf.raw_before.strict_hits}/85 (**${fmt(shelf.raw_before.strict_recall)}**) → ${shelf.raw_after.strict_hits}/85 (**${fmt(shelf.raw_after.strict_recall)}**) | ${fmt(shelf.raw_before.precision_strict)} → ${fmt(shelf.raw_after.precision_strict)} | ${shelf.overlay_before.strict_hits}/${shelf.overlay_before.gt} (${fmt(shelf.overlay_before.strict_recall)}) → ${shelf.overlay_after.strict_hits}/${shelf.overlay_after.gt} (${fmt(shelf.overlay_after.strict_recall)}) | ${fmt(shelf.flagged_pct)} (${shelf.sent_to_p2} / ${shelf.timed_out_p2}) | ${shelf.p1_latency_s.p50} / ${shelf.p1_latency_s.p95} | ${shelf.total_latency_s.p50} / ${shelf.total_latency_s.p95} | +${shelf.delta_p50_s} / +${shelf.delta_p95_s} |`,
  `| \`fridge\` (11f) | ${fridge.raw_before.strict_hits}/31 (**${fmt(fridge.raw_before.strict_recall)}**) → ${fridge.raw_after.strict_hits}/31 (**${fmt(fridge.raw_after.strict_recall)}**) | ${fmt(fridge.raw_before.precision_strict)} → ${fmt(fridge.raw_after.precision_strict)} | ${fridge.overlay_before.strict_hits}/${fridge.overlay_before.gt} (${fmt(fridge.overlay_before.strict_recall)}) → ${fridge.overlay_after.strict_hits}/${fridge.overlay_after.gt} (${fmt(fridge.overlay_after.strict_recall)}) | ${fmt(fridge.flagged_pct)} (${fridge.sent_to_p2} / ${fridge.timed_out_p2}) | ${fridge.p1_latency_s.p50} / ${fridge.p1_latency_s.p95} | ${fridge.total_latency_s.p50} / ${fridge.total_latency_s.p95} | +${fridge.delta_p50_s} / +${fridge.delta_p95_s} |`,
  `| \`menu\` (4 stills) | ${menu.before.hits}/183 (**${fmt(menu.before.recall)}**) → ${menu.after.hits}/183 (**${fmt(menu.after.recall)}**) | ${fmt(menu.before.precision)} → ${fmt(menu.after.precision)} | — | ${fmt(menu.flagged_pct)} (${menu.sent_to_p2} / ${menu.timed_out_p2}) | ${menu.p1_latency_s.p50} / ${menu.p1_latency_s.p95} | ${menu.total_latency_s.p50} / ${menu.total_latency_s.p95} | +${menu.delta_p50_s} / +${menu.delta_p95_s} |`,
  `| \`empty\` (\`FRG_11\`) | ${empty.fp_before} FP → **${empty.fp_after} FP** | — | — | — | — | ${empty.latency_s}s | — |`,
  `| \`v27_online\` (10f) | — | — | — | ${fmt(online.flagged_pct)} (${online.sent_to_p2} / ${online.timed_out_p2}) | ${online.p1_latency_s.p50} / ${online.p1_latency_s.p95} | ${online.total_latency_s.p50} / ${online.total_latency_s.p95} | +${online.delta_p50_s} / +${online.delta_p95_s} |`,
  '',
  '## 3. Target Check',
  `- \`fridge >= 85% recall\` (raw / overlay): **${targets.fridge_recall_ge_85_raw ? 'PASS' : 'FAIL'}** (\`${fmt(fridge.raw_after.strict_recall)}\`) / **${targets.fridge_recall_ge_85_overlay ? 'PASS' : 'FAIL'}** (\`${fmt(fridge.overlay_after.strict_recall)}\`)`,
  `- \`fridge p95 <= 3.2 s\`: **${targets.fridge_p95_le_3_2s ? 'PASS' : 'FAIL'}** (\`${fridge.total_latency_s.p95} s\`)`,
  `- \`shelf latency delta <= +1.0 s\` (p50 / p95): **${targets.shelf_delta_p50_le_1s ? 'PASS' : 'FAIL'}** (\`+${shelf.delta_p50_s} s\`) / **${targets.shelf_delta_p95_le_1s ? 'PASS' : 'FAIL'}** (\`+${shelf.delta_p95_s} s\`)`,
  `- \`menu latency delta <= +1.0 s\` (p50 / p95): **${targets.menu_delta_p50_le_1s ? 'PASS' : 'FAIL'}** (\`+${menu.delta_p50_s} s\`) / **${targets.menu_delta_p95_le_1s ? 'PASS' : 'FAIL'}** (\`+${menu.delta_p95_s} s\`)`,
  `- \`empty == 0 FP\`: **${targets.empty_zero_fp ? 'PASS' : 'FAIL'}**`,
  '',
  `- **Cost/frame (uniform Vercel list price):** \`shelf\` \$${shelf.avg_cost_usd.toFixed(6)}, \`fridge\` \$${fridge.avg_cost_usd.toFixed(6)}, \`menu\` \$${menu.avg_cost_usd.toFixed(6)}.`,
  `- **Reference E19 v0.2 Arm B (lean):** \`shelf\` ${e19B.shelf.latency_s.p50}/${e19B.shelf.latency_s.p95}s, \`fridge\` ${e19B.fridge.latency_s.p50}/${e19B.fridge.latency_s.p95}s, \`menu\` ${e19B.menu.latency_s.p50}/${e19B.menu.latency_s.p95}s.`,
  '- **Video-frame resolution design:** See `SESSION_INVENTORY_REFINEMENT_DESIGN.md`.',
];
fs.writeFileSync(path.join(OUT_DIR, 'e20_report.md'), md.join('\n') + '\n');
console.log(md.join('\n'));
