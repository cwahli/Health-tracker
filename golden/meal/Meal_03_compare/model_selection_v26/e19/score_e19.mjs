#!/usr/bin/env node
/**
 * E19 Deterministic Scorer & Report Generator — Universal vs Routed (Arms A, B, C, D(B), D(C), E=SKIP).
 * Fair apples-to-apples 1:1 item-list matcher across ALL arms + separate @IoU>=0.25 localized score for A shelf.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, buildGt, iou, r4, median, pct,
  dedupeItemsU, aliasMatchU, dishMatchU,
} from './e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RAW_FILE = process.env.E19_RAW || path.join(OUT_DIR, 'e19_primitives_raw.json');
const raw = JSON.parse(fs.readFileSync(RAW_FILE, 'utf8'));
const { gtRows, manifest } = buildGt();

const MENU_FILES = {
  MENU_S3_P1: 'set3_restaurant_menu_page1.jpg',
  MENU_S3_P2: 'set3_restaurant_menu_page2.jpg',
  MENU_S4_BEV: 'set4_juice_and_beverage_list.jpg',
  MENU_S5_BANNER: 'set5_restaurant_banner_menu.jpg',
};
const menuItems = manifest.menu_group?.items || [];

const images = raw.images;
const v26Shelf = images.filter((x) => x.dataset === 'v26' && x.scene_type === 'shelf').map((x) => x.id);
const v26Fridge = images.filter((x) => x.dataset === 'v26' && x.scene_type === 'fridge').map((x) => x.id);
const v26Empty = ['FRG_11'];
const v26Menus = Object.keys(MENU_FILES);
const onlineImages = images.filter((x) => x.dataset === 'v27_online');


// Uniform Vercel /models list-price cost ($0.25/1M uncached in, $0.005/1M cached in, $1.00/1M out)
// Avoids mixing token-pass gateway.cost (~10x lower) with list-price fallback on loop-aborted calls.
function listPriceCost(callObj, fallbackPrompt = 700) {
  const pt = Number.isFinite(callObj?.prompt_tokens) && callObj.prompt_tokens > 0 ? callObj.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(callObj?.cached_tokens) && callObj.cached_tokens > 0 ? callObj.cached_tokens : 0;
  const ot = Number.isFinite(callObj?.output_tokens) && callObj.output_tokens >= 0 ? callObj.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}
function objListCost(obj, key, fallbackPrompt = 700) {
  if (key && Array.isArray(obj?.[key])) {
    return Number(obj[key].reduce((s, c) => s + listPriceCost(c, fallbackPrompt), 0).toFixed(7));
  }
  return Number(listPriceCost(obj, fallbackPrompt).toFixed(7));
}

function callCountFor(kind, id) {
  if (kind === 'router') return 1;
  if (kind === 'e18') return raw.e18_tiles[id].tile_count;
  if (kind === 'adaptive_p1') return 1;
  if (kind === 'menu') return 1;
  if (kind === 'shelf') return raw.spec_shelf_e16c[id].grid_count;
  return 0;
}

// Assemble per-image output for each Arm
function evalArmOnImage(arm, id, forceRoute = null) {
  const rt = raw.router_384[id];
  const e18 = raw.e18_tiles[id];
  const ap1 = raw.adaptive_p1[id];
  const specMenu = raw.spec_menu_1p[id];
  const specShelf = raw.spec_shelf_e16c[id];

  const runSpecialist = (routeName) => {
    if (routeName === 'shelf' && specShelf) {
      return {
        items: specShelf.merged_items,
        ms: specShelf.parallel_ms,
        calls: specShelf.grid_count,
        cost: objListCost(specShelf, 'grids', 713),
        any_invalid: specShelf.any_invalid,
        any_loop: specShelf.any_loop,
        route: 'shelf',
      };
    }
    if (routeName === 'menu' && specMenu) {
      return {
        items: specMenu.items,
        ms: specMenu.latency_ms,
        calls: 1,
        cost: objListCost(specMenu, null, 725),
        any_invalid: !specMenu.raw_valid_json,
        any_loop: specMenu.loop_detected,
        route: 'menu',
      };
    }
    if (routeName === 'empty') {
      return { items: [], ms: 0, calls: 0, cost: 0, any_invalid: false, any_loop: false, route: 'empty' };
    }
    return {
      items: e18.merged_items,
      ms: e18.parallel_ms,
      calls: e18.tile_count,
      cost: objListCost(e18, 'tiles', 694),
      any_invalid: e18.any_invalid,
      any_loop: e18.any_loop,
      route: 'e18',
    };
  };

  if (arm === 'A') {
    const routeName = forceRoute || rt.predicted;
    const sp = runSpecialist(routeName);
    const routerMs = forceRoute ? 0 : rt.latency_ms;
    const routerCalls = forceRoute ? 0 : 1;
    const routerCost = forceRoute ? 0 : objListCost(rt, null, 442);
    return {
      items: sp.items,
      latency_ms: Math.round(routerMs + sp.ms),
      calls: routerCalls + sp.calls,
      cost_usd: Number((routerCost + sp.cost).toFixed(7)),
      any_invalid: (!forceRoute && !rt.raw_valid_json) || sp.any_invalid,
      any_loop: sp.any_loop,
      escalated: false,
      specialist_fired: routeName === 'shelf' || routeName === 'menu',
      route_used: routeName,
    };
  }

  if (arm === 'B') {
    return {
      items: e18.merged_items,
      latency_ms: Math.round(e18.parallel_ms),
      calls: e18.tile_count,
      cost_usd: objListCost(e18, 'tiles', 694),
      any_invalid: e18.any_invalid,
      any_loop: e18.any_loop,
      escalated: false,
      specialist_fired: false,
      route_used: 'e18',
    };
  }

  if (arm === 'C') {
    const escalateReasons = [];
    if (ap1.loop_detected) escalateReasons.push('loop');
    if (!ap1.raw_valid_json) escalateReasons.push('invalid_json');
    if (ap1.dense_or_small_text) escalateReasons.push('dense_flag');
    if (ap1.confidence < 0.85) escalateReasons.push('low_conf');
    if (ap1.items.length >= 12) escalateReasons.push('count>=12');
    const escalate = escalateReasons.length > 0;
    const items = escalate ? dedupeItemsU([...ap1.items, ...e18.merged_items]) : ap1.items;
    return {
      items,
      latency_ms: Math.round(ap1.latency_ms + (escalate ? e18.parallel_ms : 0)),
      calls: 1 + (escalate ? e18.tile_count : 0),
      cost_usd: Number((objListCost(ap1, null, 929) + (escalate ? objListCost(e18, 'tiles', 694) : 0)).toFixed(7)),
      any_invalid: !ap1.raw_valid_json || (escalate && e18.any_invalid),
      any_loop: ap1.loop_detected || (escalate && e18.any_loop),
      escalated: escalate,
      escalate_reasons: escalateReasons,
      specialist_fired: false,
      route_used: escalate ? 'adaptive->e18' : 'adaptive_p1',
    };
  }

  if (arm === 'D_B' || arm === 'D_C') {
    const base = evalArmOnImage(arm === 'D_B' ? 'B' : 'C', id);
    const routeName = forceRoute || ((rt.confidence >= 0.85 && (rt.predicted === 'shelf' || rt.predicted === 'menu')) ? rt.predicted : null);
    if (!routeName || routeName === 'empty') {
      const rMs = forceRoute ? 0 : rt.latency_ms;
      const rCalls = forceRoute ? 0 : 1;
      const rCost = forceRoute ? 0 : objListCost(rt, null, 442);
      return {
        ...base,
        latency_ms: Math.round(Math.max(base.latency_ms, rMs)),
        calls: base.calls + rCalls,
        cost_usd: Number((base.cost_usd + rCost).toFixed(7)),
        specialist_fired: false,
        route_used: base.route_used + '+none',
      };
    }
    const sp = runSpecialist(routeName);
    const rMs = forceRoute ? 0 : rt.latency_ms;
    const rCalls = forceRoute ? 0 : 1;
    const rCost = forceRoute ? 0 : objListCost(rt, null, 442);
    const merged = dedupeItemsU([...base.items, ...sp.items]);
    return {
      items: merged,
      latency_ms: Math.round(Math.max(base.latency_ms, rMs + sp.ms)),
      calls: base.calls + rCalls + sp.calls,
      cost_usd: Number((base.cost_usd + rCost + sp.cost).toFixed(7)),
      any_invalid: base.any_invalid || (!forceRoute && !rt.raw_valid_json) || sp.any_invalid,
      any_loop: base.any_loop || sp.any_loop,
      escalated: base.escalated,
      specialist_fired: true,
      route_used: `${base.route_used}+${routeName}`,
    };
  }
  throw new Error(`unknown arm ${arm}`);
}

function scorePackScene(arm, frameIds, forceRoute = null) {
  const outputs = frameIds.map((id) => ({ id, ...evalArmOnImage(arm, id, forceRoute) }));
  const evalGtSet = (cleanOnly) => {
    let exHits = 0, tyHits = 0, gtN = 0, totalPreds = 0, matchedPreds = 0;
    const perFrame = {};
    for (const o of outputs) {
      const gts = gtRows.filter((r) => r.image_id === o.id && (!cleanOnly || r.cleaned));
      gtN += gts.length;
      totalPreds += o.items.length;
      const used = new Set();
      let fEx = 0, fTy = 0;
      for (const g of gts) {
        let pi = o.items.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
        if (pi >= 0) { used.add(pi); fEx += 1; fTy += 1; }
        else {
          pi = o.items.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
          if (pi >= 0) { used.add(pi); fTy += 1; }
        }
      }
      exHits += fEx; tyHits += fTy; matchedPreds += used.size;
      perFrame[o.id] = { gt: gts.length, preds: o.items.length, exact: fEx, strict: fTy, ms: o.latency_ms, calls: o.calls, cost: o.cost_usd, route: o.route_used };
    }
    return {
      gt: gtN, preds: totalPreds,
      exact_hits: exHits, exact_recall: r4(gtN ? exHits / gtN : 0),
      strict_hits: tyHits, strict_recall: r4(gtN ? tyHits / gtN : 0),
      precision_strict: r4(totalPreds ? matchedPreds / totalPreds : 0),
      per_frame: perFrame,
    };
  };
  const lats = outputs.map((o) => o.latency_ms / 1000);
  const calls = outputs.map((o) => o.calls);
  const costs = outputs.map((o) => o.cost_usd);
  return {
    frames: frameIds.length,
    clean: evalGtSet(true),
    all_gt: evalGtSet(false),
    latency_s: { p50: r4(median(lats)), p95: r4(pct(lats, 0.95)) },
    calls_per_frame: r4(calls.reduce((a, b) => a + b, 0) / calls.length),
    cost_usd_per_frame: Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(6)),
    invalid_frames: outputs.filter((o) => o.any_invalid).length,
    loop_frames: outputs.filter((o) => o.any_loop).length,
    escalation_rate: r4(outputs.filter((o) => o.escalated).length / outputs.length),
    specialist_fire_rate: r4(outputs.filter((o) => o.specialist_fired).length / outputs.length),
  };
}

function scoreMenuScene(arm, forceRoute = null) {
  const outputs = v26Menus.map((id) => ({ id, ...evalArmOnImage(arm, id, forceRoute) }));
  let hits = 0, gtN = 0, predsN = 0;
  const perFrame = {};
  for (const o of outputs) {
    const fn = MENU_FILES[o.id];
    const gts = menuItems.filter((it) => path.basename(it.source_image || '') === fn);
    const used = new Set();
    let fHit = 0;
    for (const g of gts) {
      const pi = o.items.findIndex((p, i) => !used.has(i) && dishMatchU(p, g.food_name));
      if (pi >= 0) { used.add(pi); fHit += 1; }
    }
    hits += fHit; gtN += gts.length; predsN += o.items.length;
    perFrame[o.id] = { gt: gts.length, preds: o.items.length, hits: fHit, ms: o.latency_ms, calls: o.calls, cost: o.cost_usd, route: o.route_used, invalid: o.any_invalid, loop: o.any_loop };
  }
  const lats = outputs.map((o) => o.latency_ms / 1000);
  const calls = outputs.map((o) => o.calls);
  const costs = outputs.map((o) => o.cost_usd);
  return {
    frames: outputs.length,
    gt: gtN, preds: predsN, hits,
    recall: r4(gtN ? hits / gtN : 0),
    precision: r4(predsN ? hits / predsN : 0),
    latency_s: { p50: r4(median(lats)), p95: r4(pct(lats, 0.95)) },
    calls_per_frame: r4(calls.reduce((a, b) => a + b, 0) / calls.length),
    cost_usd_per_frame: Number((costs.reduce((a, b) => a + b, 0) / costs.length).toFixed(6)),
    invalid_frames: outputs.filter((o) => o.any_invalid).length,
    loop_frames: outputs.filter((o) => o.any_loop).length,
    escalation_rate: r4(outputs.filter((o) => o.escalated).length / outputs.length),
    specialist_fire_rate: r4(outputs.filter((o) => o.specialist_fired).length / outputs.length),
    per_frame: perFrame,
  };
}

function scoreEmpty(arm, forceRoute = null) {
  const o = evalArmOnImage(arm, 'FRG_11', forceRoute);
  return {
    fp: o.items.length, items: o.items, latency_s: r4(o.latency_ms / 1000),
    calls: o.calls, cost_usd: o.cost_usd, invalid: o.any_invalid, loop: o.any_loop,
    escalated: o.escalated, route_used: o.route_used,
  };
}

function scoreOnlineScene(arm) {
  const byScene = {};
  for (const scene of ['shelf', 'fridge', 'table', 'poster']) {
    const ids = onlineImages.filter((x) => x.scene_type === scene).map((x) => x.id);
    if (!ids.length) continue;
    const outputs = ids.map((id) => ({ id, ...evalArmOnImage(arm, id) }));
    const lats = outputs.map((o) => o.latency_ms / 1000);
    byScene[scene] = {
      frames: ids.length,
      items_avg: r4(outputs.reduce((s, o) => s + o.items.length, 0) / outputs.length),
      latency_s: { p50: r4(median(lats)), p95: r4(pct(lats, 0.95)) },
      calls_per_frame: r4(outputs.reduce((s, o) => s + o.calls, 0) / outputs.length),
      cost_usd_per_frame: Number((outputs.reduce((s, o) => s + o.cost_usd, 0) / outputs.length).toFixed(6)),
      invalid_frames: outputs.filter((o) => o.any_invalid).length,
      loop_frames: outputs.filter((o) => o.any_loop).length,
      escalation_rate: r4(outputs.filter((o) => o.escalated).length / outputs.length),
      per_frame: Object.fromEntries(outputs.map((o) => [o.id, { items: o.items.length, ms: o.latency_ms, calls: o.calls, cost: o.cost_usd, invalid: o.any_invalid, loop: o.any_loop, route: o.route_used }])),
    };
  }
  return byScene;
}

// Separate box-localized @IoU>=0.25 check for Arm A's shelf specialist
function scoreShelfLocalized() {
  const cleanRows = gtRows.filter((r) => v26Shelf.includes(r.image_id) && r.cleaned);
  let det = 0, ex = 0, st = 0;
  for (const r of cleanRows) {
    const labels = raw.spec_shelf_e16c[r.image_id]?.labels_by_box || {};
    const cands = Object.values(labels).map((v) => ({ v, ov: iou(v.box_2d, r.box_2d) })).sort((a, b) => b.ov - a.ov);
    const top = cands.find((x) => x.ov >= 0.25);
    if (top) {
      det += 1;
      const okE = top.v.label && aliasMatchU(top.v.label, r.exact);
      const okT = okE || (top.v.label && aliasMatchU(top.v.label, r.type));
      if (okE) ex += 1;
      if (okT) st += 1;
    }
  }
  return { gt: cleanRows.length, det_hits: det, exact_hits: ex, strict_hits: st, strict_recall: r4(st / cleanRows.length), exact_recall: r4(ex / cleanRows.length) };
}

const ARMS = ['A', 'B', 'C', 'D_B', 'D_C'];
const results = {};
for (const arm of ARMS) {
  const shelf = scorePackScene(arm, v26Shelf);
  const fridge = scorePackScene(arm, v26Fridge);
  const menu = scoreMenuScene(arm);
  const empty = scoreEmpty(arm);
  const online = scoreOnlineScene(arm);
  const worst = Math.min(shelf.clean.strict_recall, fridge.clean.strict_recall, menu.recall);
  const worstScene = worst === shelf.clean.strict_recall ? 'shelf' : worst === fridge.clean.strict_recall ? 'fridge' : 'menu';
  const meetsLive = shelf.latency_s.p50 <= 3.0 && fridge.latency_s.p50 <= 3.0;
  const meetsStill = menu.latency_s.p50 <= 6.0;
  const meetsEmpty = empty.fp === 0;
  const totalCleanHits = shelf.clean.strict_hits + fridge.clean.strict_hits + menu.hits;
  results[arm] = {
    worst_scene_recall: worst,
    worst_scene: worstScene,
    total_clean_hits_out_of_299: totalCleanHits,
    meets_latency_budget: meetsLive && meetsStill,
    meets_latency_p95: shelf.latency_s.p95 <= 3.0 && fridge.latency_s.p95 <= 3.0 && menu.latency_s.p95 <= 6.0,
    meets_empty_zero_fp: meetsEmpty,
    eligible: meetsLive && meetsStill && meetsEmpty,
    shelf, fridge, menu, empty, online,
  };
}

// Wrong-route stress test (A, D_B, D_C)
const stress = {};
for (const arm of ['A', 'D_B', 'D_C']) {
  stress[arm] = {
    shelf_forced_menu: scorePackScene(arm, v26Shelf, 'menu'),
    fridge_forced_shelf: scorePackScene(arm, v26Fridge, 'shelf'),
    menu_forced_shelf: scoreMenuScene(arm, 'shelf'),
    empty_forced_shelf: scoreEmpty(arm, 'shelf'),
    empty_forced_menu: scoreEmpty(arm, 'menu'),
    poster_01_forced_menu: (() => {
      const o = evalArmOnImage(arm, 'poster_01', 'menu');
      return { items: o.items.length, sample: o.items.slice(0, 8), ms: o.latency_ms, invalid: o.any_invalid, loop: o.any_loop, route: o.route_used };
    })(),
  };
}

// Pre-declared decision rule: highest worst_scene_recall within <=3s live / <=6s still & empty FP==0;
// tie-break within 5 items -> simpler design (B < C < A < D_B < D_C)
const SIMPLICITY = { B: 1, C: 2, A: 3, D_B: 4, D_C: 5 };
const eligible = ARMS.filter((a) => results[a].eligible);
const pool = eligible.length ? eligible : ARMS;
const bestWorst = Math.max(...pool.map((a) => results[a].worst_scene_recall));
// Within 5 items on the worst scene (or total? report both, check worst-scene item delta)
const bestWorstItems = Math.max(...pool.map((a) => {
  const s = results[a].worst_scene;
  return s === 'shelf' ? results[a].shelf.clean.strict_hits : s === 'fridge' ? results[a].fridge.clean.strict_hits : results[a].menu.hits;
}));
const bestTotalHits = Math.max(...pool.map((a) => results[a].total_clean_hits_out_of_299));
const finalists = pool.filter((a) => {
  const pctGap = (bestWorst - results[a].worst_scene_recall);
  const totalGap = bestTotalHits - results[a].total_clean_hits_out_of_299;
  return pctGap <= 0.05 && totalGap <= 5;
}).sort((x, y) => SIMPLICITY[x] - SIMPLICITY[y]);

const decision = {
  rule: 'Highest worst_scene_recall within <=3.0s/frame live (shelf, fridge p50) and <=6.0s/frame still (menu p50), empty FP==0; if within 5 items, pick simpler (B < C < A < D_B < D_C).',
  eligible_arms: eligible,
  best_worst_scene_recall: bestWorst,
  best_total_clean_hits: bestTotalHits,
  finalists_within_5_items: finalists,
  winner: finalists[0] || pool.sort((x, y) => results[y].worst_scene_recall - results[x].worst_scene_recall)[0],
};

const shelfLoc = scoreShelfLocalized();
const poster01Check = Object.fromEntries(ARMS.map((arm) => {
  const o = evalArmOnImage(arm, 'poster_01');
  return [arm, { route: o.route_used, items: o.items.length, ms: o.latency_ms, invalid: o.any_invalid, loop: o.any_loop, sample: o.items.slice(0, 10) }];
}));

const out = {
  locked_sha256: raw.locked_sha256,
  provider: raw.provider,
  model: raw.model,
  wall_ms: raw.wall_ms,
  arm_e_status: 'SKIPPED — no generic open-vocab food/text region detector installed on VPS2 (only SKU-110K retail-pack YOLO11n/s ONNX + onnxruntime; no ultralytics/torch/transformers/OCR).',
  router_accuracy_40: {
    correct: Object.values(raw.router_384).filter((x) => x.correct).length,
    total: Object.keys(raw.router_384).length,
    p50_ms: median(Object.values(raw.router_384).map((x) => x.latency_ms)),
    p95_ms: pct(Object.values(raw.router_384).map((x) => x.latency_ms), 0.95),
    misroutes: Object.values(raw.router_384).filter((x) => !x.correct).map((x) => ({ id: x.id, exp: x.expected, pred: x.predicted, conf: x.confidence })),
  },
  shelf_localized_iou025_arm_a: shelfLoc,
  poster_01_check: poster01Check,
  arms: results,
  wrong_route_stress: stress,
  decision,
};

fs.writeFileSync(path.join(OUT_DIR, 'e19_scores.json'), JSON.stringify(out, null, 2));

// Markdown summary
const fmtP = (x) => `${(x * 100).toFixed(2)}%`;
let md = [
  '# E19 — Universal vs Routed Benchmark (`deepseek/deepseek-v4.1-flash-1214` via Vercel + v0.1 Fixes)',
  '',
  `- **Dataset:** 40 images (26 locked v2.6 + 4 menus + 10 \`v27_online_candidates\`), locked v2.6 SHA-256 untouched (\`${LOCK_SHA}\`).`,
  `- **Router 384px:** ${out.router_accuracy_40.correct}/${out.router_accuracy_40.total} (${fmtP(out.router_accuracy_40.correct/out.router_accuracy_40.total)}), \`${out.router_accuracy_40.p50_ms} ms\` p50 / \`${out.router_accuracy_40.p95_ms} ms\` p95. Misroutes: \`${JSON.stringify(out.router_accuracy_40.misroutes)}\`.`,
  `- **Arm E (Generic region proposals):** **SKIPPED** (${out.arm_e_status}).`,
  `- **Arm A \`shelf\` box-localized \`@IoU>=0.25\` (separate from list-level table):** **${shelfLoc.strict_hits}/${shelfLoc.gt} (${fmtP(shelfLoc.strict_recall)})** Strict, **${shelfLoc.exact_hits}/${shelfLoc.gt} (${fmtP(shelfLoc.exact_recall)})** Exact, \`${shelfLoc.det_hits}/${shelfLoc.gt}\` boxes kept.`,
  '',
  '## 1. Per-Scene Headline Comparison (Apples-to-Apples 1:1 Item-List Matcher — NO Blended Score)',
  '| Arm | Worst-Scene Recall | Total Clean Hits (/299) | `shelf` 14f (`N=85` clean) | `fridge` 11f (`N=31` clean) | `menu` 4 stills (`N=183`) | `empty` `FRG_11` FP | Eligible (≤3s live / ≤6s still / 0 FP) |',
  '|---|---:|---:|---|---|---|---|---|',
];
for (const a of ARMS) {
  const r = results[a];
  md.push(`| **${a}** | **${fmtP(r.worst_scene_recall)}** (\`${r.worst_scene}\`) | ${r.total_clean_hits_out_of_299} | ${r.shelf.clean.strict_hits}/85 (**${fmtP(r.shelf.clean.strict_recall)}**), prec ${fmtP(r.shelf.clean.precision_strict)}, ${r.shelf.latency_s.p50}/${r.shelf.latency_s.p95}s | ${r.fridge.clean.strict_hits}/31 (**${fmtP(r.fridge.clean.strict_recall)}**), prec ${fmtP(r.fridge.clean.precision_strict)}, ${r.fridge.latency_s.p50}/${r.fridge.latency_s.p95}s | ${r.menu.hits}/183 (**${fmtP(r.menu.recall)}**), prec ${fmtP(r.menu.precision)}, ${r.menu.latency_s.p50}/${r.menu.latency_s.p95}s | **${r.empty.fp}** (${r.empty.latency_s}s) | **${r.eligible ? 'YES' : 'NO'}** |`);
}

md = md.concat([
  '',
  '## 2. Reliability, Calls, Escalation & Cost per Frame',
  '| Arm | Scene | p50 / p95 (s) | Invalid Frames | Loop Frames | Calls/Frame | Cost/Frame ($) | Escalation / Spec Rate |',
  '|---|---|---:|---:|---:|---:|---:|---:|',
]);
for (const a of ARMS) {
  for (const s of ['shelf', 'fridge', 'menu']) {
    const d = results[a][s];
    md.push(`| ${a} | \`${s}\` | ${d.latency_s.p50} / ${d.latency_s.p95} | ${d.invalid_frames}/${d.frames} | ${d.loop_frames}/${d.frames} | ${d.calls_per_frame} | \$${d.cost_usd_per_frame.toFixed(6)} | ${fmtP(d.escalation_rate)} / ${fmtP(d.specialist_fire_rate)} |`);
  }
}

md = md.concat([
  '',
  '## 3. Wrong-Route Stress Test (Arms A vs D_B vs D_C)',
  '| Stress Scenario | Arm A (Routed) | Arm D_B (E18 + Spec) | Arm D_C (Adaptive + Spec) |',
  '|---|---|---|---|',
  `| \`shelf\` (14f) forced → \`menu\` | ${stress.A.shelf_forced_menu.clean.strict_hits}/85 (**${fmtP(stress.A.shelf_forced_menu.clean.strict_recall)}**) | ${stress.D_B.shelf_forced_menu.clean.strict_hits}/85 (**${fmtP(stress.D_B.shelf_forced_menu.clean.strict_recall)}**) | ${stress.D_C.shelf_forced_menu.clean.strict_hits}/85 (**${fmtP(stress.D_C.shelf_forced_menu.clean.strict_recall)}**) |`,
  `| \`fridge\` (11f) forced → \`shelf\` (YOLO) | ${stress.A.fridge_forced_shelf.clean.strict_hits}/31 (**${fmtP(stress.A.fridge_forced_shelf.clean.strict_recall)}**) | ${stress.D_B.fridge_forced_shelf.clean.strict_hits}/31 (**${fmtP(stress.D_B.fridge_forced_shelf.clean.strict_recall)}**) | ${stress.D_C.fridge_forced_shelf.clean.strict_hits}/31 (**${fmtP(stress.D_C.fridge_forced_shelf.clean.strict_recall)}**) |`,
  `| \`menu\` (4 stills) forced → \`shelf\` (YOLO) | ${stress.A.menu_forced_shelf.hits}/183 (**${fmtP(stress.A.menu_forced_shelf.recall)}**) | ${stress.D_B.menu_forced_shelf.hits}/183 (**${fmtP(stress.D_B.menu_forced_shelf.recall)}**) | ${stress.D_C.menu_forced_shelf.hits}/183 (**${fmtP(stress.D_C.menu_forced_shelf.recall)}**) |`,
  `| \`empty\` (\`FRG_11\`) forced → \`shelf\` | ${stress.A.empty_forced_shelf.fp} FP | ${stress.D_B.empty_forced_shelf.fp} FP | ${stress.D_C.empty_forced_shelf.fp} FP |`,
  `| \`empty\` (\`FRG_11\`) forced → \`menu\` | ${stress.A.empty_forced_menu.fp} FP | ${stress.D_B.empty_forced_menu.fp} FP | ${stress.D_C.empty_forced_menu.fp} FP |`,
  `| \`poster_01.jpg\` forced → \`menu\` | ${stress.A.poster_01_forced_menu.items} items (loop=${stress.A.poster_01_forced_menu.loop}, inv=${stress.A.poster_01_forced_menu.invalid}) | ${stress.D_B.poster_01_forced_menu.items} items (loop=${stress.D_B.poster_01_forced_menu.loop}, inv=${stress.D_B.poster_01_forced_menu.invalid}) | ${stress.D_C.poster_01_forced_menu.items} items (loop=${stress.D_C.poster_01_forced_menu.loop}, inv=${stress.D_C.poster_01_forced_menu.invalid}) |`,
  '',
  '## 4. `v27_online_candidates` Operational Summary & `poster_01.jpg` CJK Fix Check',
  '| Arm | `poster_01.jpg` items / route / loop | `shelf_01..03` avg items / p50s | `fridge_01..03` avg items / p50s | `table_01..02` avg items / p50s | `poster_01..02` avg items / p50s |',
  '|---|---|---|---|---|---|',
]);
for (const a of ARMS) {
  const p = poster01Check[a];
  const o = results[a].online;
  md.push(`| ${a} | **${p.items}** (\`${p.route}\`, loop=${p.loop}, inv=${p.invalid}) | ${o.shelf.items_avg} / ${o.shelf.latency_s.p50}s | ${o.fridge.items_avg} / ${o.fridge.latency_s.p50}s | ${o.table.items_avg} / ${o.table.latency_s.p50}s | ${o.poster.items_avg} / ${o.poster.latency_s.p50}s |`);
}

md = md.concat([
  '',
  '## 5. Pre-Declared Decision Result',
  `- **Rule:** ${decision.rule}`,
  `- **Eligible arms:** \`${decision.eligible_arms.join(', ')}\``,
  `- **Best worst-scene recall:** **${fmtP(decision.best_worst_scene_recall)}**`,
  `- **Finalists within 5 items:** \`${decision.finalists_within_5_items.join(', ')}\``,
  `- **WINNER: Arm \`${decision.winner}\`**`,
  '',
]);

fs.writeFileSync(path.join(OUT_DIR, 'e19_report.md'), md.join('\n'));
console.log(md.join('\n'));
