#!/usr/bin/env node
/**
 * E19 v0.2 Final Scorer & Report:
 * Compares A (v0.2), B (v0.2 fresh), C (retuned <=40% escalation), and D_B (true parallel + v0.2)
 * on the SAME 40 images, SAME 1:1 matcher, and SAME pre-declared decision rule.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_SHA, buildGt, r4, median, pct, aliasMatchU, dishMatchU } from './e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const v01Raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e19_primitives_raw.json'), 'utf8'));
const v02Menus = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e19_v02_menu_before_after.json'), 'utf8'));
const retune = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e19_v02_retune_raw.json'), 'utf8'));
const { gtRows, manifest } = buildGt();

const MENU_FILES = {
  MENU_S3_P1: 'set3_restaurant_menu_page1.jpg',
  MENU_S3_P2: 'set3_restaurant_menu_page2.jpg',
  MENU_S4_BEV: 'set4_juice_and_beverage_list.jpg',
  MENU_S5_BANNER: 'set5_restaurant_banner_menu.jpg',
};
const menuItems = manifest.menu_group?.items || [];
const images = v01Raw.images;
const v26Shelf = images.filter((x) => x.dataset === 'v26' && x.scene_type === 'shelf').map((x) => x.id);
const v26Fridge = images.filter((x) => x.dataset === 'v26' && x.scene_type === 'fridge').map((x) => x.id);
const v26Menus = Object.keys(MENU_FILES);

function listPriceCost(c, fallbackPrompt = 700) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}

function getArmFrame(arm, id) {
  if (arm === 'C') {
    const c = retune.arm_C[id];
    return { items: c.items, ms: c.wall_ms, calls: c.calls, cost: c.cost_usd, inv: c.any_invalid, loop: c.any_loop, esc: c.escalated };
  }
  if (arm === 'D_B') {
    const d = retune.arm_D_B[id];
    return { items: d.items, ms: d.wall_ms, calls: d.calls, cost: d.cost_usd, inv: d.any_invalid, loop: d.any_loop, esc: false, spec: d.spec_fired };
  }
  if (arm === 'B') {
    const d = retune.arm_D_B[id];
    // For menus use v02Menus B (already exact-normU rerun); for shelf/fridge/empty use fresh B-only branch inside parallel run
    if (v02Menus.raw_e18_tiles[id]) {
      const m = v02Menus.raw_e18_tiles[id];
      return { items: m.merged_items, ms: m.parallel_ms, calls: m.tile_count, cost: m.cost_usd, inv: m.any_invalid, loop: m.any_loop, esc: false };
    }
    return { items: d.b_only_items, ms: d.b_only_wall_ms, calls: d.b_only_calls, cost: d.b_only_cost_usd, inv: d.b_only_invalid, loop: d.b_only_loop, esc: false };
  }
  if (arm === 'A') {
    const rt = v01Raw.router_384[id];
    const rMs = rt.latency_ms, rCost = listPriceCost(rt, 442), rInv = !rt.raw_valid_json;
    if (rt.predicted === 'menu' && v02Menus.raw_spec_menu[id]) {
      const m = v02Menus.raw_spec_menu[id];
      return { items: m.items, ms: rMs + m.latency_ms, calls: 2, cost: rCost + m.cost_usd, inv: rInv || !m.raw_valid_json, loop: m.loop_detected, esc: false };
    }
    if (rt.predicted === 'shelf' && v01Raw.spec_shelf_e16c[id]) {
      const s = v01Raw.spec_shelf_e16c[id];
      const sc = s.grids.reduce((sum, g) => sum + listPriceCost(g, 713), 0);
      return { items: s.merged_items, ms: rMs + s.parallel_ms, calls: 1 + s.grid_count, cost: rCost + sc, inv: rInv || s.any_invalid, loop: s.any_loop, esc: false };
    }
    if (rt.predicted === 'empty') {
      return { items: [], ms: rMs, calls: 1, cost: rCost, inv: rInv, loop: false, esc: false };
    }
    const e = v01Raw.e18_tiles[id];
    const ec = e.tiles.reduce((sum, t) => sum + listPriceCost(t, 694), 0);
    return { items: e.merged_items, ms: rMs + e.parallel_ms, calls: 1 + e.tile_count, cost: rCost + ec, inv: rInv || e.any_invalid, loop: e.any_loop, esc: false };
  }
  throw new Error('bad arm ' + arm);
}

function scorePack(arm, fids) {
  const outs = fids.map((id) => ({ id, ...getArmFrame(arm, id) }));
  let ex = 0, st = 0, gtN = 0, preds = 0, matched = 0;
  const perFrame = {};
  for (const o of outs) {
    const gts = gtRows.filter((r) => r.image_id === o.id && r.cleaned);
    gtN += gts.length; preds += o.items.length;
    const used = new Set(); let fEx = 0, fSt = 0;
    for (const g of gts) {
      let pi = o.items.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
      if (pi >= 0) { used.add(pi); fEx += 1; fSt += 1; }
      else {
        pi = o.items.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
        if (pi >= 0) { used.add(pi); fSt += 1; }
      }
    }
    ex += fEx; st += fSt; matched += used.size;
    perFrame[o.id] = { gt: gts.length, preds: o.items.length, exact: fEx, strict: fSt, ms: o.ms, calls: o.calls, cost: Number(o.cost.toFixed(6)), esc: o.esc, inv: o.inv, loop: o.loop };
  }
  const lats = outs.map((o) => o.ms / 1000);
  return {
    frames: fids.length, gt: gtN, preds, exact_hits: ex, strict_hits: st,
    exact_recall: r4(ex / gtN), strict_recall: r4(st / gtN),
    precision_strict: r4(preds ? matched / preds : 0),
    latency_s: { p50: r4(median(lats)), p95: r4(pct(lats, 0.95)) },
    calls_per_frame: r4(outs.reduce((s, o) => s + o.calls, 0) / outs.length),
    cost_usd_per_frame: Number((outs.reduce((s, o) => s + o.cost, 0) / outs.length).toFixed(6)),
    invalid_frames: outs.filter((o) => o.inv).length,
    loop_frames: outs.filter((o) => o.loop).length,
    escalation_rate: r4(outs.filter((o) => o.esc).length / outs.length),
    per_frame: perFrame,
  };
}

function scoreMenu(arm) {
  const outs = v26Menus.map((id) => ({ id, ...getArmFrame(arm, id) }));
  let hits = 0, gtN = 0, preds = 0;
  const perFrame = {};
  for (const o of outs) {
    const gts = menuItems.filter((it) => path.basename(it.source_image || '') === MENU_FILES[o.id]);
    const used = new Set(); let fHit = 0;
    for (const g of gts) {
      const pi = o.items.findIndex((p, i) => !used.has(i) && dishMatchU(p, g.food_name));
      if (pi >= 0) { used.add(pi); fHit += 1; }
    }
    hits += fHit; gtN += gts.length; preds += o.items.length;
    perFrame[o.id] = { gt: gts.length, preds: o.items.length, hits: fHit, ms: o.ms, calls: o.calls, cost: Number(o.cost.toFixed(6)), esc: o.esc, inv: o.inv, loop: o.loop };
  }
  const lats = outs.map((o) => o.ms / 1000);
  return {
    frames: outs.length, gt: gtN, preds, hits,
    recall: r4(hits / gtN), precision: r4(preds ? hits / preds : 0),
    latency_s: { p50: r4(median(lats)), p95: r4(pct(lats, 0.95)) },
    calls_per_frame: r4(outs.reduce((s, o) => s + o.calls, 0) / outs.length),
    cost_usd_per_frame: Number((outs.reduce((s, o) => s + o.cost, 0) / outs.length).toFixed(6)),
    invalid_frames: outs.filter((o) => o.inv).length,
    loop_frames: outs.filter((o) => o.loop).length,
    escalation_rate: r4(outs.filter((o) => o.esc).length / outs.length),
    per_frame: perFrame,
  };
}

const ARMS = ['A', 'B', 'C', 'D_B'];
const armsOut = {};
for (const a of ARMS) {
  const shelf = scorePack(a, v26Shelf);
  const fridge = scorePack(a, v26Fridge);
  const menu = scoreMenu(a);
  const em = getArmFrame(a, 'FRG_11');
  const worst = Math.min(shelf.strict_recall, fridge.strict_recall, menu.recall);
  const worstScene = worst === shelf.strict_recall ? 'shelf' : worst === fridge.strict_recall ? 'fridge' : 'menu';
  const meetsLat = shelf.latency_s.p50 <= 3.0 && fridge.latency_s.p50 <= 3.0 && menu.latency_s.p50 <= 6.0;
  const meetsEmpty = em.items.length === 0;
  armsOut[a] = {
    worst_scene_recall: worst, worst_scene: worstScene,
    total_clean_hits_out_of_299: shelf.strict_hits + fridge.strict_hits + menu.hits,
    eligible: meetsLat && meetsEmpty,
    shelf, fridge, menu,
    empty: { fp: em.items.length, latency_s: r4(em.ms / 1000), calls: em.calls, cost_usd: Number(em.cost.toFixed(6)), esc: em.esc },
    poster_01: (() => {
      const p = getArmFrame(a, 'poster_01');
      return { items: p.items.length, latency_s: r4(p.ms / 1000), loop: p.loop, inv: p.inv, esc: p.esc };
    })(),
  };
}

const SIMP = { B: 1, C: 2, A: 3, D_B: 4 };
const elig = ARMS.filter((a) => armsOut[a].eligible);
const pool = elig.length ? elig : ARMS;
const bestWorst = Math.max(...pool.map((a) => armsOut[a].worst_scene_recall));
const bestTotal = Math.max(...pool.map((a) => armsOut[a].total_clean_hits_out_of_299));
const finalists = pool.filter((a) => (bestWorst - armsOut[a].worst_scene_recall) <= 0.05 && (bestTotal - armsOut[a].total_clean_hits_out_of_299) <= 5)
  .sort((x, y) => SIMP[x] - SIMP[y]);
const winner = finalists[0] || pool.sort((x, y) => armsOut[y].worst_scene_recall - armsOut[x].worst_scene_recall)[0];

const scores = {
  locked_sha256: LOCK_SHA,
  arm_c_conf_threshold: retune.arm_c_conf_threshold,
  arm_c_global_escalation: `${retune.arm_c_escalated}/${retune.total_images} (${(retune.arm_c_escalation_rate * 100).toFixed(1)}%)`,
  arms: armsOut,
  decision: { eligible_arms: elig, best_worst_scene_recall: bestWorst, best_total_clean_hits: bestTotal, finalists_within_5_items: finalists, winner },
};
fs.writeFileSync(path.join(OUT_DIR, 'e19_v02_scores.json'), JSON.stringify(scores, null, 2));

const fmt = (x) => `${(x * 100).toFixed(2)}%`;
let md = [
  '# E19 v0.2 — Retuned Arm C (`≤40%` Escalation) + True Parallel `D_B` + Exact-`normU` Menu Dedupe',
  '',
  `- **Dataset:** Same 40 images, Vercel \`deepseek/deepseek-v4.1-flash-1214\`, uniform \`/models\` list-price cost, locked v2.6 SHA-256 untouched.`,
  `- **Arm C calibrated rule (content-driven, NO scene label):** escalate \`adaptive_p1 → e18_tiles\` iff \`loop_detected || !raw_valid_json || confidence < ${retune.arm_c_conf_threshold}\` → actual global escalation = **${scores.arm_c_global_escalation}**.`,
  `- **Arm D_B true parallel:** measured real wall-clock of \`E18 tiles || (router_384 + YOLO hidden) → specialist\` (1 frame at a time, no self-contention).`,
  '',
  '## Headline Comparison (Same Pre-Declared Rule — NO Blended Score)',
  '| Arm | Worst-Scene Recall | Total Hits (/299) | `shelf` 14f (`N=85`) | `fridge` 11f (`N=31`) | `menu` 4 stills (`N=183`) | `empty` | `poster_01` | Eligible (≤3s live / ≤6s still / 0 FP) |',
  '|---|---:|---:|---|---|---|---|---|---|',
];
for (const a of ARMS) {
  const r = armsOut[a];
  md.push(`| **${a}** | **${fmt(r.worst_scene_recall)}** (\`${r.worst_scene}\`) | ${r.total_clean_hits_out_of_299} | ${r.shelf.strict_hits}/85 (**${fmt(r.shelf.strict_recall)}**), ${r.shelf.latency_s.p50}/${r.shelf.latency_s.p95}s | ${r.fridge.strict_hits}/31 (**${fmt(r.fridge.strict_recall)}**), ${r.fridge.latency_s.p50}/${r.fridge.latency_s.p95}s | ${r.menu.hits}/183 (**${fmt(r.menu.recall)}**), ${r.menu.latency_s.p50}/${r.menu.latency_s.p95}s | **${r.empty.fp} FP** (${r.empty.latency_s}s) | ${r.poster_01.items} (loop=${r.poster_01.loop}) | **${r.eligible ? 'YES' : 'NO'}** |`);
}
md = md.concat([
  '',
  '## Reliability, Escalation, Calls & Cost per Frame',
  '| Arm | Scene | p50 / p95 (s) | Invalid | Loops | Esc Rate | Calls/Frame | Cost/Frame ($) |',
  '|---|---|---:|---:|---:|---:|---:|---:|',
]);
for (const a of ARMS) {
  for (const s of ['shelf', 'fridge', 'menu']) {
    const d = armsOut[a][s];
    md.push(`| ${a} | \`${s}\` | ${d.latency_s.p50} / ${d.latency_s.p95} | ${d.invalid_frames}/${d.frames} | ${d.loop_frames}/${d.frames} | ${fmt(d.escalation_rate)} | ${d.calls_per_frame} | \$${d.cost_usd_per_frame.toFixed(6)} |`);
  }
}
md = md.concat([
  '',
  '## Pre-Declared Decision Result',
  `- **Eligible arms:** \`${elig.join(', ')}\``,
  `- **Best worst-scene recall:** **${fmt(bestWorst)}**`,
  `- **Finalists within 5 items:** \`${finalists.join(', ')}\``,
  `- **WINNER: Arm \`${winner}\`**`,
  '',
]);
fs.writeFileSync(path.join(OUT_DIR, 'e19_v02_report.md'), md.join('\n'));
console.log(md.join('\n'));
