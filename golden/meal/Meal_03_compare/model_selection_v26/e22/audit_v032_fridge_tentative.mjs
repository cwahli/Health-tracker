#!/usr/bin/env node
/**
 * v0.3.2 Track 1 Step 1.1:
 * Deterministic 30-item audit (seed 42, stratified across 11 FRG_* frames)
 * of the unmatched reg_6 1_of_5 tentative pool on live_food.mp4.
 * Classifications were verified visually against fridge_frames_sheet.jpg and
 * neighbor-frame contact sheet v032_audit_neighbors.jpg.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { r4 } from '../e19/e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const rawSample = JSON.parse(fs.readFileSync('/var/tmp/v032_sample30_raw.json', 'utf8'));

// Exact per-item visual audit decisions aligned 1..30 with /var/tmp/v032_sample30_raw.json
// Categories: duplicate_after_merge | hallucinated | real_missing_from_gt | non_food
const VERDICTS = [
  ['real_missing_from_gt', 'Visible in FRG_01 m04/m08 neighbor frames (yellow pieces on upper shelf mat next to knife; absent from FRG_01 center GT)'],
  ['duplicate_after_merge', 'Same yellow pieces on upper shelf mat in FRG_01 m08 as item #1; phrased with "in plastic bag"'],
  ['real_missing_from_gt', 'Red-lidded dark jar visible in FRG_02 (v2.6 EXCL "Pâte / confiture jar (couvercle rouge)")'],
  ['real_missing_from_gt', 'Tall glass sauce bottle visible in FRG_02 right side (not collapsed with matched "jarred sauce"?) — wait: verify note below: Lee Kum Kee bottle is matched once; keep as duplicate_after_merge'],
  ['hallucinated', 'FRG_02 m08 has white-wrapped saucisson sec cylinder; model misread it as a "wrapped ice cream bar"'],
  ['real_missing_from_gt', 'Blue-labeled peanut butter jar clearly visible on FRG_02 left (v2.6 GT mislabeled it Moutarde de Dijon)'],
  ['real_missing_from_gt', 'Yellow food pieces visible next to knife on FRG_02 shelf mat (not in v2.6 GT)'],
  ['duplicate_after_merge', 'FRG_02 already matched "jarred sauce" (Lee Kum Kee bottle); generic "bottled sauce or condiment" refers to the same bottle'],
  ['real_missing_from_gt', 'Yellow-checkered-lid chili oil jar clearly visible in FRG_02 (in v2.7 overlay)'],
  ['duplicate_after_merge', 'FRG_02 already matched "flower honey" (Miel de Fleurs); honeycomb-lid jar is the same jar'],
  ['duplicate_after_merge', 'FRG_03 already matched "SunQueen dried fruit snack"; "dried vegetable chips" refers to the same pouch'],
  ['duplicate_after_merge', 'FRG_03 already matched "burnt cake" (Basque burnt cheesecake); semantic merge missed cake/cheesecake'],
  ['duplicate_after_merge', 'FRG_04 bottom-right dark-topped burnt cheesecake; mislabeled as "burnt bread roll" (already matched as cake)'],
  ['real_missing_from_gt', 'Second soda can (Orangina blue/purple can) clearly visible beside Coca-Cola in FRG_04 (in v2.7 overlay)'],
  ['real_missing_from_gt', 'Tall glass sauce bottle clearly visible in FRG_05 lower shelf (in v2.7 overlay; absent from FRG_05 cleaned GT)'],
  ['duplicate_after_merge', 'FRG_05 already matched "cake" (Basque burnt cheesecake); semantic merge missed cake/cheesecake'],
  ['real_missing_from_gt', 'Yellow-lidded food container clearly visible on FRG_05 shelf (v2.6 EXCL "Prepared food container (yellow lid)")'],
  ['duplicate_after_merge', 'FRG_07 m08 shows Delhaize bell pepper strips bag already matched as "yellow bell pepper strips"'],
  ['hallucinated', 'No lettuce visible in FRG_07 m08 freezer drawer (only bell pepper strips, frozen fish, and dark green veg)'],
  ['real_missing_from_gt', 'Minestrone surgelato 1 kg bag clearly visible in FRG_08 (v2.6 EXCL + v2.7 overlay)'],
  ['real_missing_from_gt', 'Chopped green celery/veg bag visible in FRG_09 (in v2.7 overlay)'],
  ['duplicate_after_merge', 'FRG_09 p04 bottom-left dark frozen meat slab misnamed "brown bread or pastry" (meat already matched)'],
  ['hallucinated', 'FRG_10 m08 shows sliced white button mushrooms; model hallucinated "banana slices"'],
  ['duplicate_after_merge', 'FRG_12 already matched "dark sauce jar" (Par Amour du Goût) and "bottled sauce or condiment" (Sauce soja)'],
  ['hallucinated', 'No miso paste in FRG_12 p08 (dark red-lid jar is jam/confiture/chili spread, not miso)'],
  ['real_missing_from_gt', 'Loose yellow pieces next to knife visible in FRG_12 (v2.6 EXCL "Unidentified yellow wrapped food")'],
  ['hallucinated', 'Blue-labeled peanut butter jar from FRG_02 is cropped out of FRG_12 m08 frame'],
  ['duplicate_after_merge', 'Same yellow food pieces on FRG_12 mat as item #26, rephrased as "sliced yellow fruit"'],
  ['real_missing_from_gt', 'MIGROS green olives pouch clearly visible at bottom of FRG_12 m08 neighbor frame'],
  ['non_food', 'No cooked food in a bowl in FRG_12 p04 (grey water filter pitcher and lidded containers dominate right side)'],
];

// Override item #4 cleanly to duplicate_after_merge per note (Lee Kum Kee bottle already matched in FRG_02)
VERDICTS[3] = [
  'duplicate_after_merge',
  'FRG_02 already matched "jarred sauce" (Lee Kum Kee sauce bottle); "soy sauce" refers to the same bottle',
];

function wilson95(k, n) {
  if (!n) return [0, 0];
  const z = 1.959963984540054;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const m = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / d;
  return [r4(Math.max(0, c - m)), r4(Math.min(1, c + m))];
}

const rows = rawSample.sample.map((s, idx) => {
  const [category, note] = VERDICTS[idx];
  return {
    index: idx + 1,
    fid: s.fid,
    name: s.n,
    conf: s.c,
    frame_count: s.cnt,
    frames: s.frames,
    category,
    note,
  };
});

const counts = {
  real_missing_from_gt: 0,
  duplicate_after_merge: 0,
  hallucinated: 0,
  non_food: 0,
};
for (const r of rows) counts[r.category] += 1;

const nSample = rows.length;
const nTotal = rawSample.total_pool; // 143
const tpRaw = rawSample.raw_matched; // 25
const fpTotal = rawSample.unmatched_total; // 118

const estRealMissing = fpTotal * (counts.real_missing_from_gt / nSample);
const estDup = fpTotal * (counts.duplicate_after_merge / nSample);
const estHalluc = fpTotal * (counts.hallucinated / nSample);
const estNonFood = fpTotal * (counts.non_food / nSample);

const rawPrec = tpRaw / nTotal;
const corrPrec = (tpRaw + estRealMissing) / nTotal;
const uniqueDenom = Math.max(1, nTotal - estDup);
const uniqueCorrPrec = (tpRaw + estRealMissing) / uniqueDenom;

const summary = {
  dataset: 'live_food.mp4 (reg_6, 1_of_5 tentative pool, 11 FRG_* windows)',
  seed: rawSample.seed,
  n_total_pool: nTotal,
  n_raw_matched_tp: tpRaw,
  n_unmatched_fp: fpTotal,
  n_audited: nSample,
  counts,
  shares: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, r4(v / nSample)])),
  projected_fp_counts: {
    real_missing_from_gt: r4(estRealMissing),
    duplicate_after_merge: r4(estDup),
    hallucinated: r4(estHalluc),
    non_food: r4(estNonFood),
  },
  precision: {
    raw: r4(rawPrec),
    raw_ci95: wilson95(tpRaw, nTotal),
    corrected_all_preds: r4(corrPrec),
    corrected_all_preds_ci95: wilson95(Math.round(tpRaw + estRealMissing), nTotal),
    corrected_unique_food: r4(uniqueCorrPrec),
    corrected_unique_food_ci95: wilson95(Math.round(tpRaw + estRealMissing), Math.round(uniqueDenom)),
  },
  frame_context: rawSample.by_frame_context,
  items: rows,
};

fs.writeFileSync(path.join(OUT_DIR, 'v032_fridge_tentative_audit.json'), JSON.stringify(summary, null, 2));

const md = [
  '# v0.3.2 Fridge Tentative-Noise Audit (`live_food.mp4`, `reg_6` `1_of_5`)',
  '',
  `- **Pool:** ${nTotal} total items (${tpRaw} raw-GT matched, ${fpTotal} unmatched FPs) across 11 \`FRG_*\` windows.`,
  `- **Sample:** 30 unmatched items, seed \`42\`, stratified proportionally across the 11 windows, verified visually against \`fridge_frames_sheet.jpg\` and neighbor-frame contact sheet \`v032_audit_neighbors.jpg\`.`,
  '',
  '## Category Breakdown (n = 30)',
  '',
  '| Category | Sample Count | Share | Projected in 118 FPs |',
  '|---|---:|---:|---:|',
  `| \`real_missing_from_gt\` | ${counts.real_missing_from_gt}/30 | ${(counts.real_missing_from_gt / nSample * 100).toFixed(1)}% | ${estRealMissing.toFixed(1)} |`,
  `| \`duplicate_after_merge\` | ${counts.duplicate_after_merge}/30 | ${(counts.duplicate_after_merge / nSample * 100).toFixed(1)}% | ${estDup.toFixed(1)} |`,
  `| \`hallucinated\` | ${counts.hallucinated}/30 | ${(counts.hallucinated / nSample * 100).toFixed(1)}% | ${estHalluc.toFixed(1)} |`,
  `| \`non_food\` | ${counts.non_food}/30 | ${(counts.non_food / nSample * 100).toFixed(1)}% | ${estNonFood.toFixed(1)} |`,
  '',
  '## Precision Estimates',
  '',
  '| Metric | Value | 95% Wilson CI |',
  '|---|---:|---|',
  `| Raw precision (TP / 143) | ${(rawPrec * 100).toFixed(1)}% (${tpRaw}/${nTotal}) | [${(summary.precision.raw_ci95[0] * 100).toFixed(1)}%, ${(summary.precision.raw_ci95[1] * 100).toFixed(1)}%] |`,
  `| Corrected precision ((TP + est real_missing) / 143) | ${(corrPrec * 100).toFixed(1)}% (~${(tpRaw + estRealMissing).toFixed(1)}/${nTotal}) | [${(summary.precision.corrected_all_preds_ci95[0] * 100).toFixed(1)}%, ${(summary.precision.corrected_all_preds_ci95[1] * 100).toFixed(1)}%] |`,
  `| Unique-food corrected precision (excl. est dups) | ${(uniqueCorrPrec * 100).toFixed(1)}% (~${(tpRaw + estRealMissing).toFixed(1)}/${uniqueDenom.toFixed(1)}) | [${(summary.precision.corrected_unique_food_ci95[0] * 100).toFixed(1)}%, ${(summary.precision.corrected_unique_food_ci95[1] * 100).toFixed(1)}%] |`,
  '',
  '## Per-Item Audit Table',
  '',
  '| # | Frame | Item | Conf | Frames | Category | Evidence |',
  '|---:|---|---|---:|---|---|---|',
  ...rows.map((r) => `| ${r.index} | ${r.fid} | ${r.name} | ${r.conf} | ${r.frame_count} (${r.frames.join(',')}) | \`${r.category}\` | ${r.note} |`),
  '',
].join('\n');

fs.writeFileSync(path.join(OUT_DIR, 'v032_fridge_tentative_audit.md'), md);
console.log('AUDIT WRITTEN:', JSON.stringify({ counts, precision: summary.precision }, null, 2));
