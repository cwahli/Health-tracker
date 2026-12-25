#!/usr/bin/env node
/**
 * v0.3.1 Step 1 & Step 2:
 * 1) Semantic temporal precision fix on all 4 videos (raw v2.6 cleaned_gt AND v2.7 overlay),
 *    comparing before (E22 exact-normU) vs after (v0.3.1 semantic).
 * 2) Region border-dedupe duplicate % audit per scene for slot_6region and reg_6.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGt, aliasMatchU, dishMatchU, r4, loadDataset } from '../e19/e19_lib.mjs';
import { labelsMatchSemantic, dedupeVisualSemantic, dedupeTextExact } from './v031_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const OVERLAY_PATH = path.resolve(OUT_DIR, '../e19/gt_additions_v27_overlay.json');
const temp = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_temporal_raw.json'), 'utf8'));
const exactBefore = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_temporal_canonical.json'), 'utf8'));
const regRaw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_regions_raw.json'), 'utf8'));
const overlay = JSON.parse(fs.readFileSync(OVERLAY_PATH, 'utf8'));
const { gtRows, manifest } = buildGt();
const images = loadDataset();
const vidMap = new Map(manifest.images.map((im) => [im.image_id, im.source_video || '']));

const ovByFrame = new Map();
for (const a of overlay.additions || []) {
  if (!ovByFrame.has(a.frameId)) ovByFrame.set(a.frameId, []);
  ovByFrame.get(a.frameId).push(a.proposed_item);
}

function getGt(fid, withOverlay) {
  const base = gtRows.filter((r) => r.image_id === fid && r.cleaned).map((r) => {
    if (withOverlay && fid === 'FRG_02' && String(r.food_name).includes('Moutarde de Dijon')) {
      return { exact: ['peanut butter', 'pate a tartiner aux cacahuetes', 'crunchy peanut butter'], type: ['peanut butter', 'nut butter', 'spread'], food_name: 'Peanut butter 525g (v2.7 fix)' };
    }
    return { exact: r.exact, type: r.type, food_name: r.food_name };
  });
  if (withOverlay && ovByFrame.has(fid)) {
    for (const p of ovByFrame.get(fid)) base.push({ exact: [p], type: [p], food_name: p });
  }
  return base;
}

// ── Step 1: Semantic Temporal Sweep ──
const rules = [
  ['1_of_1 (single)', ['p00'], 1],
  ['1_of_3 (union)', ['m04', 'p00', 'p04'], 1],
  ['2_of_3', ['m04', 'p00', 'p04'], 2],
  ['1_of_5 (union)', ['m08', 'm04', 'p00', 'p04', 'p08'], 1],
  ['2_of_5', ['m08', 'm04', 'p00', 'p04', 'p08'], 2],
  ['3_of_5', ['m08', 'm04', 'p00', 'p04', 'p08'], 3],
];

const temporalOut = {};
for (const withOv of [false, true]) {
  const tag = withOv ? 'with_v27_overlay' : 'raw_v26_clean';
  temporalOut[tag] = {};
  for (const [label, frames, kMin] of rules) {
    const bySc = { fridge: { h: 0, g: 0, p: 0, m: 0 }, shelf: { h: 0, g: 0, p: 0, m: 0 } };
    const byVid = {};
    for (const [fid, w] of Object.entries(temp.windows)) {
      const gts = getGt(fid, withOv);
      const vid = vidMap.get(fid);
      const sc = vid === 'live_food.mp4' ? 'fridge' : 'shelf';
      if (!byVid[vid]) byVid[vid] = { h: 0, g: 0, p: 0, m: 0 };

      // Build semantic clusters across the window's frames (count distinct frames supporting each cluster)
      const clusters = [];
      for (const ft of frames) {
        const frameItems = dedupeVisualSemantic(w.frames[ft]?.items || [], 0.55);
        const touched = new Set();
        for (const it of frameItems) {
          const idx = clusters.findIndex((cl) => labelsMatchSemantic(cl.n, it.n, 0.55));
          if (idx < 0) {
            touched.add(clusters.length);
            clusters.push({ n: it.n, c: it.c, frameCount: 1 });
          } else {
            if (it.n.length > clusters[idx].n.length) clusters[idx].n = it.n;
            if (it.c > clusters[idx].c) clusters[idx].c = it.c;
            if (!touched.has(idx)) {
              touched.add(idx);
              clusters[idx].frameCount += 1;
            }
          }
        }
      }
      const kept = clusters.filter((cl) => cl.frameCount >= kMin).map((cl) => cl.n);
      const used = new Set(); let hits = 0;
      for (const g of gts) {
        let pi = kept.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
        if (pi >= 0) { used.add(pi); hits += 1; }
        else {
          pi = kept.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
          if (pi >= 0) { used.add(pi); hits += 1; }
        }
      }
      bySc[sc].h += hits; bySc[sc].g += gts.length; bySc[sc].p += kept.length; bySc[sc].m += used.size;
      byVid[vid].h += hits; byVid[vid].g += gts.length; byVid[vid].p += kept.length; byVid[vid].m += used.size;
    }
    const f = bySc.fridge, s = bySc.shelf;
    temporalOut[tag][label] = {
      fridge: { hits: f.h, gt: f.g, preds: f.p, recall: r4(f.h / f.g), prec: r4(f.p ? f.m / f.p : 0) },
      shelf: { hits: s.h, gt: s.g, preds: s.p, recall: r4(s.h / s.g), prec: r4(s.p ? s.m / s.p : 0) },
      by_video: Object.fromEntries(Object.entries(byVid).map(([k, v]) => [k, { hits: v.h, gt: v.g, recall: r4(v.h / v.g), prec: r4(v.p ? v.m / v.p : 0) }])),
    };
  }
}

// ── Step 2: Border Dedupe Audit (slot_6region vs reg_6) ──
const MENU_FILES = {
  MENU_S3_P1: 'set3_restaurant_menu_page1.jpg',
  MENU_S3_P2: 'set3_restaurant_menu_page2.jpg',
  MENU_S4_BEV: 'set4_juice_and_beverage_list.jpg',
  MENU_S5_BANNER: 'set5_restaurant_banner_menu.jpg',
};
const menuItems = manifest.menu_group?.items || [];

const dedupeAudit = {};
for (const mode of ['slot_6region', 'reg_6']) {
  const mo = regRaw.modes[mode];
  dedupeAudit[mode] = {};
  for (const sc of ['shelf', 'fridge', 'menu', 'v27_online']) {
    const fids = images.filter((x) => (sc === 'v27_online' ? x.dataset === 'v27_online' : (x.dataset !== 'v27_online' && x.scene_type === sc))).map((x) => x.id);
    let rawTot = 0, v02Tot = 0, v031Tot = 0;
    let rawH = 0, rawG = 0, rawM = 0, ovH = 0, ovG = 0, ovM = 0;
    for (const fid of fids) {
      const rec = mo[fid];
      const isText = (sc === 'menu' || fid === 'poster_01');
      const v031Items = isText ? dedupeTextExact(rec.items) : dedupeVisualSemantic(rec.items, 0.55);
      rawTot += rec.raw_count;
      v02Tot += rec.deduped_count;
      v031Tot += v031Items.length;
      const names = v031Items.map((x) => x.n);
      if (sc === 'shelf' || sc === 'fridge') {
        for (const [withOv, acc] of [[false, 'raw'], [true, 'ov']]) {
          const gts = getGt(fid, withOv);
          const used = new Set(); let h = 0;
          for (const g of gts) {
            let pi = names.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
            if (pi >= 0) { used.add(pi); h += 1; }
            else {
              pi = names.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
              if (pi >= 0) { used.add(pi); h += 1; }
            }
          }
          if (acc === 'raw') { rawH += h; rawG += gts.length; rawM += used.size; }
          else { ovH += h; ovG += gts.length; ovM += used.size; }
        }
      } else if (sc === 'menu') {
        const gts = menuItems.filter((it) => path.basename(it.source_image || '') === MENU_FILES[fid]);
        const used = new Set(); let h = 0;
        for (const g of gts) {
          const pi = names.findIndex((p, i) => !used.has(i) && dishMatchU(p, g.food_name));
          if (pi >= 0) { used.add(pi); h += 1; }
        }
        rawH += h; rawG += gts.length; rawM += used.size;
      }
    }
    dedupeAudit[mode][sc] = {
      frames: fids.length,
      raw_total: rawTot, v02_deduped: v02Tot, v031_deduped: v031Tot,
      total_dup_pct: r4(rawTot ? (rawTot - v031Tot) / rawTot : 0),
      extra_semantic_dups_removed: v02Tot - v031Tot,
      raw_clean: rawG ? { hits: rawH, gt: rawG, recall: r4(rawH / rawG), prec: r4(v031Tot ? rawM / v031Tot : 0) } : null,
      with_overlay: ovG ? { hits: ovH, gt: ovG, recall: r4(ovH / ovG), prec: r4(v031Tot ? ovM / v031Tot : 0) } : null,
    };
  }
}

const out = { temporal_before_exact: exactBefore, temporal_after_semantic: temporalOut, region_dedupe_audit: dedupeAudit };
fs.writeFileSync(path.join(OUT_DIR, 'v031_temporal_and_dedupe.json'), JSON.stringify(out, null, 2));

console.log('=== STEP 1: SEMANTIC TEMPORAL (BEFORE exact-normU -> AFTER semantic) ===');
for (const [label] of rules) {
  const bf = exactBefore[label];
  const r = temporalOut.raw_v26_clean[label];
  const o = temporalOut.with_v27_overlay[label];
  console.log(`${label.padEnd(16)} | FRG raw: ${r.fridge.hits}/${r.fridge.gt} (${(r.fridge.recall*100).toFixed(1)}%, p=${(r.fridge.prec*100).toFixed(1)}%) [was ${bf ? bf.fridge.hits+'/'+bf.fridge.gt+' p='+(bf.fridge.prec*100).toFixed(1)+'%' : '-'}] | ov: ${o.fridge.hits}/${o.fridge.gt} (${(o.fridge.recall*100).toFixed(1)}%, p=${(o.fridge.prec*100).toFixed(1)}%)`);
  console.log(`${''.padEnd(16)} | SHF raw: ${r.shelf.hits}/${r.shelf.gt} (${(r.shelf.recall*100).toFixed(1)}%, p=${(r.shelf.prec*100).toFixed(1)}%) [was ${bf ? bf.shelf.hits+'/'+bf.shelf.gt+' p='+(bf.shelf.prec*100).toFixed(1)+'%' : '-'}] | ov: ${o.shelf.hits}/${o.shelf.gt} (${(o.shelf.recall*100).toFixed(1)}%, p=${(o.shelf.prec*100).toFixed(1)}%)`);
}
console.log('\n=== STEP 2: REGION BORDER DEDUPE AUDIT (slot_6region vs reg_6) ===');
for (const m of ['slot_6region', 'reg_6']) {
  for (const sc of ['shelf', 'fridge', 'menu', 'v27_online']) {
    const d = dedupeAudit[m][sc];
    const rc = d.raw_clean ? `rec=${(d.raw_clean.recall*100).toFixed(1)}% prec=${(d.raw_clean.prec*100).toFixed(1)}%` : '';
    const ov = d.with_overlay ? `| ov rec=${(d.with_overlay.recall*100).toFixed(1)}% prec=${(d.with_overlay.prec*100).toFixed(1)}%` : '';
    console.log(`  ${String(m).padEnd(12)} ${String(sc).padEnd(10)} raw=${String(d.raw_total).padEnd(4)} -> v02=${String(d.v02_deduped).padEnd(3)} -> v031=${String(d.v031_deduped).padEnd(3)} | dup=${(d.total_dup_pct*100).toFixed(1)}% (+${d.extra_semantic_dups_removed} sem) | ${rc} ${ov}`);
  }
}
