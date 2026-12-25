#!/usr/bin/env node
/**
 * v0.3.2 Track 1 Step 1.3:
 * Score reg_6_v031 temporal rules (1_of_1, 1_of_3, 2_of_3, 1_of_5, 2_of_5)
 * across ALL 4 videos (live_food.mp4, Bread.mp4, Biscuit.mp4, Frozen.mp4 +
 * Shelf 14-window aggregate) using fixed v031_lib.mjs semantic merge
 * (no bare 'bread', 'biscuit', 'ice cream' groups).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGt, aliasMatchU, r4 } from '../e19/e19_lib.mjs';
import { dedupeVisualSemantic, labelsMatchSemantic } from './v031_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const shelfRaw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'v032_reg6_shelf_temporal_raw.json'), 'utf8'));
const liveRaw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'v031_reg6_livefood_temporal.json'), 'utf8'));
const centerRaw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_regions_raw.json'), 'utf8')).modes.reg_6;
const ov = JSON.parse(fs.readFileSync(path.join(OUT_DIR, '../e19/gt_additions_v27_overlay.json'), 'utf8'));
const { gtRows } = buildGt();

const ovByFrame = new Map();
for (const a of (ov.additions || [])) {
  if (!ovByFrame.has(a.frameId)) ovByFrame.set(a.frameId, []);
  ovByFrame.get(a.frameId).push(a.proposed_item);
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
}

// Normalize per-window items dictionary across shelf & live_food
const allWins = {};
const vidOf = {};
for (const [fid, fdict] of Object.entries(shelfRaw.by_win)) {
  vidOf[fid] = shelfRaw.videos[fid];
  allWins[fid] = {};
  for (const tg of ['m08', 'm04', 'p00', 'p04', 'p08']) {
    const rawItems = tg === 'p00' ? centerRaw[fid].items : (fdict[tg]?.items || []);
    allWins[fid][tg] = dedupeVisualSemantic(rawItems, 0.55);
  }
}
for (const [fid, fdict] of Object.entries(liveRaw.by_win)) {
  vidOf[fid] = 'live_food.mp4';
  allWins[fid] = {};
  for (const tg of ['m08', 'm04', 'p00', 'p04', 'p08']) {
    const rawItems = tg === 'p00' ? centerRaw[fid].items : (fdict[tg] || []);
    allWins[fid][tg] = dedupeVisualSemantic(rawItems, 0.55);
  }
}

// Latency/reliability/cost stats for the 56 newly run shelf neighbor frames
const shelfNeighborStats = [];
let invCount = 0, loopCount = 0, truncCount = 0, errCount = 0, totalCalls = 0, totalCost = 0;
for (const [fid, fdict] of Object.entries(shelfRaw.by_win)) {
  for (const tg of ['m08', 'm04', 'p04', 'p08']) {
    const r = fdict[tg];
    if (!r) continue;
    shelfNeighborStats.push(r.wall_ms);
    if (r.any_invalid) invCount += 1;
    if (r.any_loop) loopCount += 1;
    if (r.any_trunc) truncCount += 1;
    if (r.any_error) errCount += 1;
    totalCalls += r.calls || 0;
    totalCost += r.cost_usd || 0;
  }
}
const shelfLatency = {
  frames: shelfNeighborStats.length,
  calls: totalCalls,
  p50_ms: pct(shelfNeighborStats, 0.5),
  p95_ms: pct(shelfNeighborStats, 0.95),
  invalid_frames: invCount,
  loop_frames: loopCount,
  trunc_frames: truncCount,
  error_frames: errCount,
  cost_total_usd: Number(totalCost.toFixed(6)),
  cost_per_frame_usd: Number((totalCost / Math.max(1, shelfNeighborStats.length)).toFixed(6)),
};

const groups = [
  ['Bread.mp4 (4w)', Object.keys(allWins).filter((f) => vidOf[f] === 'Bread.mp4').sort()],
  ['Biscuit.mp4 (5w)', Object.keys(allWins).filter((f) => vidOf[f] === 'Biscuit.mp4').sort()],
  ['Frozen.mp4 (5w)', Object.keys(allWins).filter((f) => vidOf[f] === 'Frozen.mp4').sort()],
  ['Shelf_all (14w)', Object.keys(allWins).filter((f) => vidOf[f] !== 'live_food.mp4').sort()],
  ['live_food.mp4 (11w)', Object.keys(allWins).filter((f) => vidOf[f] === 'live_food.mp4').sort()],
];

const rules = [
  ['1_of_1', ['p00'], 1],
  ['1_of_3', ['m04', 'p00', 'p04'], 1],
  ['2_of_3', ['m04', 'p00', 'p04'], 2],
  ['1_of_5', ['m08', 'm04', 'p00', 'p04', 'p08'], 1],
  ['2_of_5', ['m08', 'm04', 'p00', 'p04', 'p08'], 2],
];

const results = {};
for (const [gName, fids] of groups) {
  results[gName] = {};
  console.log(`\n=== ${gName} ===`);
  for (const [rName, tags, kMin] of rules) {
    let rH = 0, rG = 0, rP = 0, rM = 0;
    let oH = 0, oG = 0, oM = 0;
    for (const fid of fids) {
      const fdict = allWins[fid];
      const clusters = [];
      for (const tg of tags) {
        const touched = new Set();
        for (const it of (fdict[tg] || [])) {
          const ci = clusters.findIndex((cl) => labelsMatchSemantic(cl.n, it.n, 0.55));
          if (ci < 0) { touched.add(clusters.length); clusters.push({ n: it.n, cnt: 1 }); }
          else {
            if (it.n.length > clusters[ci].n.length) clusters[ci].n = it.n;
            if (!touched.has(ci)) { touched.add(ci); clusters[ci].cnt += 1; }
          }
        }
      }
      const kept = clusters.filter((c) => c.cnt >= kMin).map((c) => c.n);
      rP += kept.length;
      for (const [withOv, acc] of [[false, 'raw'], [true, 'ov']]) {
        const gts = gtRows.filter((r) => r.image_id === fid && r.cleaned).map((r) =>
          (withOv && fid === 'FRG_02' && String(r.food_name).includes('Moutarde de Dijon'))
            ? { exact: ['peanut butter', 'pate a tartiner aux cacahuetes'], type: ['peanut butter', 'nut butter'] }
            : { exact: r.exact, type: r.type }
        );
        if (withOv && ovByFrame.has(fid)) for (const p of ovByFrame.get(fid)) gts.push({ exact: [p], type: [p] });
        const used = new Set();
        let h = 0;
        for (const g of gts) {
          let pi = kept.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
          if (pi >= 0) { used.add(pi); h += 1; }
          else {
            pi = kept.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
            if (pi >= 0) { used.add(pi); h += 1; }
          }
        }
        if (acc === 'raw') { rH += h; rG += gts.length; rM += used.size; }
        else { oH += h; oG += gts.length; oM += used.size; }
      }
    }
    const row = {
      raw: { hits: rH, gt: rG, preds: rP, recall: r4(rH / rG), prec: r4(rP ? rM / rP : 0) },
      ov: { hits: oH, gt: oG, preds: rP, recall: r4(oH / oG), prec: r4(rP ? oM / rP : 0) },
    };
    results[gName][rName] = row;
    console.log(`  ${rName.padEnd(7)} raw=${String(rH).padStart(2)}/${String(rG).padStart(2)} (${(row.raw.recall*100).toFixed(1)}%, p=${(row.raw.prec*100).toFixed(1)}%, N=${rP}) | ov=${String(oH).padStart(2)}/${String(oG).padStart(2)} (${(row.ov.recall*100).toFixed(1)}%, p=${(row.ov.prec*100).toFixed(1)}%)`);
  }
}

const out = {
  version: 'v0.3.2',
  synonym_fix: 'Removed bare generic bread, biscuit, ice cream groups from v031_lib.mjs',
  shelf_neighbor_latency: shelfLatency,
  results,
};
fs.writeFileSync(path.join(OUT_DIR, 'v032_temporal_summary.json'), JSON.stringify(out, null, 2));

const lines = [
  '# v0.3.2 `reg_6_v031` Temporal Evaluation (4 Videos, Fixed Synonyms)',
  '',
  `- Shelf neighbor run: **${shelfLatency.frames} frames / ${shelfLatency.calls} Vercel 1214 calls**, p50 **${shelfLatency.p50_ms} ms**, p95 **${shelfLatency.p95_ms} ms**, invalid **${shelfLatency.invalid_frames}**, loops **${shelfLatency.loop_frames}**, trunc **${shelfLatency.trunc_frames}**, errors **${shelfLatency.error_frames}**, list-price cost **$${shelfLatency.cost_per_frame_usd}/frame**.`,
  '- Synonym fix: dropped bare `bread`, `biscuit`, `ice cream` groups from `e22/v031_lib.mjs`.',
  '',
  '| Video | Rule | Raw Recall | Raw Prec | Preds | v2.7 Overlay Recall | v2.7 Overlay Prec |',
  '|---|---|---:|---:|---:|---:|---:|',
];
for (const [gName] of groups) {
  for (const [rName] of rules) {
    const r = results[gName][rName];
    lines.push(`| ${gName} | \`${rName}\` | ${r.raw.hits}/${r.raw.gt} (${(r.raw.recall*100).toFixed(1)}%) | ${(r.raw.prec*100).toFixed(1)}% | ${r.raw.preds} | ${r.ov.hits}/${r.ov.gt} (${(r.ov.recall*100).toFixed(1)}%) | ${(r.ov.prec*100).toFixed(1)}% |`);
  }
}
fs.writeFileSync(path.join(OUT_DIR, 'v032_report.md'), lines.join('\n') + '\n');
console.log('\nLATENCY:', JSON.stringify(shelfLatency));
