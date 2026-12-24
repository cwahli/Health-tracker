#!/usr/bin/env node
/**
 * Step 3 scorer — Stage-1 localization -> Stage-2 padded-crop+context
 * end-to-end on the 10 Track-1 frames.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
const manifest = JSON.parse(fs.readFileSync('/var/tmp/benchmark-v26/benchmark_manifest.json', 'utf8'));
const flags = JSON.parse(fs.readFileSync(path.join(MS, 'audit_v26_ceiling/unidentifiable_gt.json'), 'utf8'));
const exactDoc = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/aliases_all26_fixed.json'), 'utf8'));
const strictDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'product_type_aliases_strict.json'), 'utf8'));
const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, 'strict_baseline_scores.json'), 'utf8'));
const boxesDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'step3_localization_boxes.json'), 'utf8'));
const rawLoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'step3_localization_raw.json'), 'utf8'));
const ident = JSON.parse(fs.readFileSync(path.join(__dirname, 'step3_identify_raw.json'), 'utf8'));
const rawTrack1 = JSON.parse(fs.readFileSync(path.join(MS, 'raw_track1.json'), 'utf8'));

const FRAMES = ['FRG_02', 'FRG_05', 'FRG_06', 'BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11'];
const flaggedSet = new Set(flags.flagged.map((f) => `${f.image_id}|${f.item_no}`));
const exactByKey = new Map(exactDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, a.aliases]));
const typeByKey = new Map(strictDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, a.type_aliases]));
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const aliasMatch = (pred, al) => { const p = norm(pred); if (!p) return false; return (al || []).some((a) => { const an = norm(a); return an && (an === p || an.includes(p) || p.includes(an)); }); };
const r4 = (x) => Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null;
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2); return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10; };
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] * 10) / 10; };
const iou = (a, b) => { const y0 = Math.max(a[0], b[0]), x0 = Math.max(a[1], b[1]), y1 = Math.min(a[2], b[2]), x1 = Math.min(a[3], b[3]); const inter = Math.max(0, y1 - y0) * Math.max(0, x1 - x0); const area = (z) => Math.max(0, z[2] - z[0]) * Math.max(0, z[3] - z[1]); const u = area(a) + area(b) - inter; return u > 0 ? inter / u : 0; };
function groupFor(id) { if (/^FRG_/.test(id)) return 'Home'; if (['BRD_04', 'BSC_04', 'FRZ_04'].includes(id)) return 'Close-up'; return 'Wide-dense'; }

// Index Stage-2 labels by frame+box id.
const identByBox = new Map();
for (const c of ident.calls) identByBox.set(`${c.frame_id}|${c.box_id}`, c);

const gtByFrame = new Map();
for (const id of FRAMES) {
  const im = manifest.images.find((x) => x.image_id === id);
  gtByFrame.set(id, im.items.map((it) => ({
    key: `${id}|${it.item_no}`, image_id: id, item_no: it.item_no, food_name: it.food_name,
    box_2d: it.box_2d, group: groupFor(id), cleaned: !flaggedSet.has(`${id}|${it.item_no}`),
    exact: exactByKey.get(`${id}|${it.item_no}`) || [], type: typeByKey.get(`${id}|${it.item_no}`) || [],
  })));
}

const metrics = {
  detection: { all: {}, cleaned: {} },
  end_to_end: { all: {}, cleaned: {} },
};
for (const cleanedSet of [false, true]) {
  const setKey = cleanedSet ? 'cleaned' : 'all';
  let detTot = 0, det25 = 0, det50 = 0;
  let e2eTot = 0, e2eExact50 = 0, e2eType50 = 0, e2eExact25 = 0, e2eType25 = 0;
  const detGroups = {}, e2eGroups = {};
  let frg11FpMerged = 0, frg11FpRaw = 0;
  for (const id of FRAMES) {
    const boxes = boxesDoc.frames[id].merged_boxes.map((b) => ({ ...b })); // full Stage-1 NMS boxes for detection recall
    const boxesWithIdent = ident.calls.filter((c) => c.frame_id === id).map((c) => ({ id: c.box_id, box_2d: c.box_2d }));
    if (id === 'FRG_11') { frg11FpMerged += boxes.length; frg11FpRaw += rawLoc.raw.filter((c) => c.frameId === id).reduce((s, c) => s + (c.items_frame?.length || 0), 0); }
    const gts = gtByFrame.get(id).filter((g) => !cleanedSet || g.cleaned);
    if (!gts.length) continue;
    const grp = groupFor(id);
    detGroups[grp] = detGroups[grp] || { total: 0, r25: 0, r50: 0 };
    e2eGroups[grp] = e2eGroups[grp] || { total: 0, exact: 0, type: 0, exact25: 0, type25: 0 };
    for (const g of gts) {
      detTot += 1; e2eTot += 1; detGroups[grp].total += 1; e2eGroups[grp].total += 1;
      // Detection recall on FULL Stage-1 merged boxes (411).
      const detScored = boxes.map((b) => ({ b, ov: iou(b.box_2d, g.box_2d) })).sort((a, b) => b.ov - a.ov);
      if (detScored.some((x) => x.ov >= 0.25)) { det25 += 1; detGroups[grp].r25 += 1; }
      if (detScored.some((x) => x.ov >= 0.5)) { det50 += 1; detGroups[grp].r50 += 1; }
      // End-to-end on boxes that received Stage-2 identification (top-8/tile capped set).
      const e2eScored = boxesWithIdent.map((b) => ({ b, ov: iou(b.box_2d, g.box_2d), rec: identByBox.get(`${id}|${b.id}`) })).sort((a, b) => b.ov - a.ov);
      const e50 = e2eScored.find((x) => x.ov >= 0.5 && x.rec && x.rec.valid_json);
      const e25 = e2eScored.find((x) => x.ov >= 0.25 && x.rec && x.rec.valid_json);
      if (e50) {
        if (aliasMatch(e50.rec.label, g.exact)) { e2eExact50 += 1; e2eGroups[grp].exact += 1; }
        if (aliasMatch(e50.rec.label, g.type)) { e2eType50 += 1; e2eGroups[grp].type += 1; }
      }
      if (e25) {
        if (aliasMatch(e25.rec.label, g.exact)) { e2eExact25 += 1; e2eGroups[grp].exact25 += 1; }
        if (aliasMatch(e25.rec.label, g.type)) { e2eType25 += 1; e2eGroups[grp].type25 += 1; }
      }
    }
  }
  metrics.detection[setKey] = {
    gt_total: detTot,
    recall_iou_025: r4(detTot ? det25 / detTot : 0), hits_iou_025: det25,
    recall_iou_050: r4(detTot ? det50 / detTot : 0), hits_iou_050: det50,
    by_group: Object.fromEntries(Object.entries(detGroups).map(([k, v]) => [k, { total: v.total, recall_iou_025: r4(v.total ? v.r25 / v.total : 0), recall_iou_050: r4(v.total ? v.r50 / v.total : 0) }])),
    frg11_fp_merged_boxes: frg11FpMerged, frg11_fp_raw_boxes: frg11FpRaw,
  };
  metrics.end_to_end[setKey] = {
    gt_total: e2eTot,
    exact_sku_recall_iou050: r4(e2eTot ? e2eExact50 / e2eTot : 0), exact_hits_iou050: e2eExact50,
    strict_product_type_recall_iou050: r4(e2eTot ? e2eType50 / e2eTot : 0), strict_type_hits_iou050: e2eType50,
    exact_sku_recall_iou025: r4(e2eTot ? e2eExact25 / e2eTot : 0), exact_hits_iou025: e2eExact25,
    strict_product_type_recall_iou025: r4(e2eTot ? e2eType25 / e2eTot : 0), strict_type_hits_iou025: e2eType25,
    by_group: Object.fromEntries(Object.entries(e2eGroups).map(([k, v]) => [k, { total: v.total, exact_recall: r4(v.total ? v.exact / v.total : 0), strict_type_recall: r4(v.total ? v.type / v.total : 0), exact_recall_iou025: r4(v.total ? v.exact25 / v.total : 0), strict_type_recall_iou025: r4(v.total ? v.type25 / v.total : 0) }])),
  };
}

// old Track-1 whole-frame baseline (1214, 10 frames) latencies & recalls from strict_baseline.
const oldCalls = rawTrack1.calls.filter((c) => c.model === 'deepseek-v4.1-flash-1214' && c.key !== 'warmup');
const oldLat = oldCalls.map((c) => c.totalMs).filter((x) => Number.isFinite(x));
const oldR1Lat = oldCalls.filter((c) => c.key.endsWith('|r1')).map((c) => c.totalMs);
const oldBaseExactCleaned = baseline.track1['deepseek-v4.1-flash-1214']?.['exact|cleaned']?.recall ?? null;
const oldBaseTypeCleaned = baseline.track1['deepseek-v4.1-flash-1214']?.['strict_type|cleaned']?.recall ?? null;
const oldBaseExactAll = baseline.track1['deepseek-v4.1-flash-1214']?.['exact|all184']?.recall ?? null;
const oldBaseTypeAll = baseline.track1['deepseek-v4.1-flash-1214']?.['strict_type|all184']?.recall ?? null;

const identLat = ident.calls.map((c) => c.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
const identTtft = ident.calls.map((c) => c.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
const out = {
  benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
  pipeline: 'Stage-1 2x2 overlapping-tile box-only localization (deepseek-v4.1-flash-1214, max_tokens=2048, reasoning none, NMS IoU>0.5 -> Stage-2 padded-crop+context identifier 1214, 2 images per call)',
  frames: FRAMES,
  localization: {
    method: boxesDoc.method, merged_boxes_total: FRAMES.reduce((s, id) => s + boxesDoc.frames[id].merged_box_count, 0),
    stage2_capped_boxes_total: ident.calls.length,
    stage2_cap_rule: 'top-8 largest merged boxes per source tile by area (facing collapse for bounded Stage-2); detection recall computed on full 411 Stage-1 boxes',
    stage1_wall_ms: boxesDoc.wall_ms,
    per_frame_boxes: Object.fromEntries(FRAMES.map((id) => [id, { tiles: boxesDoc.frames[id].tiles.length, raw_boxes: boxesDoc.frames[id].raw_box_count, merged_boxes: boxesDoc.frames[id].merged_box_count }])),
  },
  stage2_identification: {
    calls: ident.calls.length, valid_json: ident.calls.filter((c) => c.valid_json).length,
    valid_rate: r4(ident.calls.length ? ident.calls.filter((c) => c.valid_json).length / ident.calls.length : 0),
    identify_wall_ms: ident.identify_wall_ms,
    total_wall_ms_estimate: (boxesDoc.wall_ms || 0) + (ident.identify_wall_ms || 0) + 110000, // +~110s for the first 30-call partial Stage-2 pass (resumed)
    latency_ms: { p50: median(identLat), p95: pct(identLat, 0.95), mean: identLat.length ? Math.round(identLat.reduce((a, b) => a + b, 0) / identLat.length) : null },
    ttft_ms: { p50: median(identTtft), p95: pct(identTtft, 0.95) },
  },
  metrics,
  old_track1_baseline: {
    model: 'deepseek-v4.1-flash-1214', frames: 10, repeats: 2,
    exact_sku_recall_all: oldBaseExactAll, exact_sku_recall_cleaned: oldBaseExactCleaned,
    strict_product_type_recall_all: oldBaseTypeAll, strict_product_type_recall_cleaned: oldBaseTypeCleaned,
    wall_latency_ms_per_call_median: median(oldLat), p95: pct(oldLat, 0.95), mean: oldLat.length ? Math.round(oldLat.reduce((a, b) => a + b, 0) / oldLat.length) : null,
    estimated_10frame_total_ms_single_repeat: oldR1Lat.reduce((a, b) => a + b, 0),
  },
  delta_vs_old_track1: {
    exact_cleaned_delta: r4((metrics.end_to_end.cleaned.exact_sku_recall_iou050 ?? 0) - (oldBaseExactCleaned ?? 0)),
    strict_type_cleaned_delta: r4((metrics.end_to_end.cleaned.strict_product_type_recall_iou050 ?? 0) - (oldBaseTypeCleaned ?? 0)),
    exact_all_delta: r4((metrics.end_to_end.all.exact_sku_recall_iou050 ?? 0) - (oldBaseExactAll ?? 0)),
    strict_type_all_delta: r4((metrics.end_to_end.all.strict_product_type_recall_iou050 ?? 0) - (oldBaseTypeAll ?? 0)),
  },
};
fs.writeFileSync(path.join(__dirname, 'step3_end_to_end_scores.json'), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify({ detection: metrics.detection, end_to_end: metrics.end_to_end, stage2: out.stage2_identification, old: out.old_track1_baseline, delta: out.delta_vs_old_track1 }, null, 2));
