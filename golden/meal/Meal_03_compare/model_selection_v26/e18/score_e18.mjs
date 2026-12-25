#!/usr/bin/env node
/**
 * E18 deterministic scorer — STRICTLY per scene type (NO blended score!).
 * Scene types: shelf (14 frames + 6-frame E16b/c subset), fridge (11 frames),
 * empty (FRG_11), menu (4 stills / 183 GT dishes).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_SHA, buildGt, aliasMatch, norm, r4, median, pct } from '../e15_e16a/e15_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e18_raw.json'), 'utf8'));
const { gtRows, manifest } = buildGt();

function tokenSet(s) {
  return new Set(norm(s).split(' ').filter((w) => w.length >= 2));
}
function dishMatch(pred, gtName) {
  const p = norm(pred), g = norm(gtName);
  if (!p || !g) return false;
  if (p === g || p.includes(g) || g.includes(p)) return true;
  const tp = tokenSet(p), tg = tokenSet(g);
  if (!tp.size || !tg.size) return false;
  let hit = 0;
  for (const w of tg) if (tp.has(w)) hit += 1;
  return (hit / tg.size) >= 0.6 && (hit / Math.min(tp.size, tg.size)) >= 0.6;
}

function scorePackScene(frameIds, label) {
  const set = new Set(frameIds);
  const allGt = gtRows.filter((r) => set.has(r.image_id));
  const cleanGt = allGt.filter((r) => r.cleaned);

  const evalSet = (gtList, overlay) => {
    let exHits = 0, tyHits = 0, matchedPreds = 0, totalPreds = 0;
    const perFrame = {};
    for (const fid of frameIds) {
      const preds = raw.by_frame?.[fid]?.merged_items || raw.by_target?.[fid]?.merged_items || [];
      totalPreds += preds.length;
      const gts = gtList.filter((r) => r.image_id === fid);
      const usedPred = new Set();
      let fEx = 0, fTy = 0;
      for (const g of gts) {
        const exA = overlay ? g.v27.exact : g.exact;
        const tyA = overlay ? g.v27.type : g.type;
        let pi = preds.findIndex((p, i) => !usedPred.has(i) && aliasMatch(p, exA));
        if (pi >= 0) {
          usedPred.add(pi); fEx += 1; fTy += 1;
        } else {
          // Allow matching against already-used pred? No, 1:1 matching keeps precision honest
          pi = preds.findIndex((p, i) => !usedPred.has(i) && aliasMatch(p, tyA));
          if (pi >= 0) { usedPred.add(pi); fTy += 1; }
        }
      }
      exHits += fEx; tyHits += fTy; matchedPreds += usedPred.size;
      perFrame[fid] = { gt: gts.length, preds: preds.length, exact: fEx, type: fTy };
    }
    const gtN = gtList.length;
    const exRec = gtN ? exHits / gtN : 0;
    const tyRec = gtN ? tyHits / gtN : 0;
    const prec = totalPreds ? matchedPreds / totalPreds : 0;
    const f1 = (tyRec + prec) > 0 ? (2 * tyRec * prec) / (tyRec + prec) : 0;
    return {
      gt: gtN, preds: totalPreds,
      exact_hits: exHits, exact_recall: r4(exRec),
      strict_type_hits: tyHits, strict_type_recall: r4(tyRec),
      precision_strict_vs_this_gt: r4(prec), f1_strict_vs_this_gt: r4(f1),
      per_frame: perFrame,
    };
  };

  const targets = frameIds.map((fid) => raw.by_target[fid]).filter(Boolean);
  const frameWalls = targets.map((t) => t.frame_wall_ms);
  const frameSums = targets.map((t) => t.frame_sum_ms);
  const tileCalls = targets.flatMap((t) => t.tiles || []);
  const stalls = tileCalls.filter((c) => Number.isFinite(c.ttft_ms) && c.ttft_ms > 10000).length;
  const validJson = tileCalls.filter((c) => c.valid_json).length;

  return {
    scene: label,
    frames: frameIds.length,
    tile_calls: tileCalls.length,
    valid_json: validJson,
    stalls_ttft_gt_10s: stalls,
    latency_frame_parallel_ms: { p50: median(frameWalls), p95: pct(frameWalls, 0.95) },
    latency_frame_sum_ms: { p50: median(frameSums), p95: pct(frameSums, 0.95) },
    v26: { cleaned_gt: evalSet(cleanGt, false), all_gt: evalSet(allGt, false) },
    v27_overlay: { cleaned_gt: evalSet(cleanGt, true), all_gt: evalSet(allGt, true) },
  };
}

function scoreMenuScene() {
  const menuItems = (manifest.menu_group?.items || []);
  const mapById = {
    MENU_S3_P1: 'set3_restaurant_menu_page1.jpg',
    MENU_S3_P2: 'set3_restaurant_menu_page2.jpg',
    MENU_S4_BEV: 'set4_juice_and_beverage_list.jpg',
    MENU_S5_BANNER: 'set5_restaurant_banner_menu.jpg',
  };
  let hits = 0, totalGt = 0, totalPreds = 0;
  const perMenu = {};
  const frameWalls = [];
  const tileCalls = [];
  for (const [id, baseName] of Object.entries(mapById)) {
    const bt = raw.by_target[id];
    const preds = bt?.merged_items || [];
    const gts = menuItems.filter((it) => path.basename(it.source_image || '') === baseName);
    const used = new Set();
    let fHit = 0;
    for (const g of gts) {
      const pi = preds.findIndex((p, i) => !used.has(i) && dishMatch(p, g.food_name));
      if (pi >= 0) { used.add(pi); fHit += 1; }
    }
    hits += fHit; totalGt += gts.length; totalPreds += preds.length;
    perMenu[id] = { gt: gts.length, preds: preds.length, hits: fHit, recall: r4(gts.length ? fHit / gts.length : 0), frame_parallel_ms: bt?.frame_wall_ms || null, tiles: bt?.tile_count || 0 };
    if (bt) { frameWalls.push(bt.frame_wall_ms); tileCalls.push(...(bt.tiles || [])); }
  }
  const rec = totalGt ? hits / totalGt : 0;
  const prec = totalPreds ? hits / totalPreds : 0;
  const f1 = (rec + prec) > 0 ? (2 * rec * prec) / (rec + prec) : 0;
  return {
    scene: 'menu',
    frames: 4,
    gt: totalGt,
    preds: totalPreds,
    hits,
    dish_recall: r4(rec),
    precision: r4(prec),
    f1: r4(f1),
    tile_calls: tileCalls.length,
    valid_json: tileCalls.filter((c) => c.valid_json).length,
    stalls_ttft_gt_10s: tileCalls.filter((c) => Number.isFinite(c.ttft_ms) && c.ttft_ms > 10000).length,
    latency_frame_parallel_ms: { p50: median(frameWalls), p95: pct(frameWalls, 0.95) },
    per_menu: perMenu,
  };
}

const allTargets = Object.values(raw.by_target);
const shelfFrames = allTargets.filter((t) => t.scene_type === 'shelf').map((t) => t.id);
const fridgeFrames = allTargets.filter((t) => t.scene_type === 'fridge').map((t) => t.id);
const shelf6Frames = ['BRD_01', 'BRD_04', 'BSC_03', 'BSC_04', 'FRZ_01', 'FRZ_04'];
const emptyTarget = raw.by_target.FRG_11;

const scores = {
  locked_sha256: LOCK_SHA,
  provider: raw.provider,
  model: raw.model,
  tile_spec: raw.tile_spec,
  wall_ms: raw.wall_ms,
  note: 'Per-scene scoring against 90% target. NO single blended score.',
  scenes: {
    shelf_all14: scorePackScene(shelfFrames, 'shelf (all 14 supermarket frames)'),
    shelf_e16c_6: scorePackScene(shelf6Frames, 'shelf (6-frame E16b/E16c subset)'),
    fridge_all11: scorePackScene(fridgeFrames, 'fridge (11 home fridge/freezer frames)'),
    empty_frg11: {
      scene: 'empty (FRG_11)',
      tile_calls: emptyTarget.tiles.length,
      raw_items: emptyTarget.raw_items.length,
      merged_items: emptyTarget.merged_items.length,
      false_positives: emptyTarget.merged_items,
      pass_zero_fp: emptyTarget.merged_items.length === 0,
      latency_frame_parallel_ms: emptyTarget.frame_wall_ms,
    },
    menu_4stills: scoreMenuScene(),
  },
};

fs.writeFileSync(path.join(OUT_DIR, 'e18_scores.json'), JSON.stringify(scores, null, 2));
console.log(JSON.stringify({
  shelf14_clean: scores.scenes.shelf_all14.v26.cleaned_gt.strict_type_recall + ' (' + scores.scenes.shelf_all14.v26.cleaned_gt.strict_type_hits + '/' + scores.scenes.shelf_all14.v26.cleaned_gt.gt + ')',
  shelf6_clean: scores.scenes.shelf_e16c_6.v26.cleaned_gt.strict_type_recall + ' (' + scores.scenes.shelf_e16c_6.v26.cleaned_gt.strict_type_hits + '/' + scores.scenes.shelf_e16c_6.v26.cleaned_gt.gt + ')',
  fridge11_clean: scores.scenes.fridge_all11.v26.cleaned_gt.strict_type_recall + ' (' + scores.scenes.fridge_all11.v26.cleaned_gt.strict_type_hits + '/' + scores.scenes.fridge_all11.v26.cleaned_gt.gt + ')',
  empty_fp: scores.scenes.empty_frg11.merged_items,
  menu_recall: scores.scenes.menu_4stills.dish_recall + ' (' + scores.scenes.menu_4stills.hits + '/' + scores.scenes.menu_4stills.gt + ')',
  lat_shelf14_p50: scores.scenes.shelf_all14.latency_frame_parallel_ms.p50,
  lat_fridge11_p50: scores.scenes.fridge_all11.latency_frame_parallel_ms.p50,
  lat_menu_p50: scores.scenes.menu_4stills.latency_frame_parallel_ms.p50,
}, null, 2));
