#!/usr/bin/env node
/**
 * Task 3 — Exhaustive audit of ALL named deepseek-v4.1-flash-1214 Track 2
 * run-1 misses (62 named items; 23 explicit Unidentified* rows separated first).
 * Each named miss is classified into exactly one of 5 buckets after visual
 * inspection of every crop.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
const manifest = JSON.parse(fs.readFileSync('/var/tmp/benchmark-v26/benchmark_manifest.json', 'utf8'));
const aliases = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/aliases_all26.json'), 'utf8'));
const raw = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/raw_track2_all26.json'), 'utf8'));

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const aliasMatch = (pred, al) => { const p = norm(pred); if (!p) return false; return al.some((a) => { const an = norm(a); return an && (an === p || an.includes(p) || p.includes(an)); }); };

// Bucket + concise visual-audit evidence for every named run-1 miss.
const CLASS = {
  'BRD_01|4': ['level_of_detail_mismatch', 'La Boulangère brand/bread right; output Bio/Campagne vs GT Avoine & Graines sub-variant'],
  'BSC_02|1': ['alias_too_strict', 'r1 "Génoise fourrée fraise" = same strawberry genoise; r2 exact text already hit'],
  'BSC_02|2': ['alias_too_strict', 'r1 "Génoise fourrée orange" = same orange genoise; r2 exact text already hit'],
  'BSC_02|3': ['level_of_detail_mismatch', 'Génoise cake right; output omits Cerise variant (r1 "Génoise fourrée", r2 "Génoise")'],
  'BSC_02|5': ['gt_wrong_or_unidentifiable', 'crop shows LU LULU (Ourson) box, not LU Lait & Chocolat — GT label wrong'],
  'BSC_03|6': ['level_of_detail_mismatch', 'LU chocolate biscuit right; output LU Pims vs GT LU P\'tit Choco sub-variant'],
  'BSC_03|10': ['model_genuinely_wrong', 'readable Knoppers Family Pack crop; output "Knorr Family Pack 15x bouillon cubes" (wrong brand/category)'],
  'BSC_04|3': ['gt_wrong_or_unidentifiable', 'blurry yellow back/side panel, no readable product name (visually unidentifiable GT crop)'],
  'FRG_02|2': ['gt_wrong_or_unidentifiable', 'crop is Chinese chilli sauce jar with checkered lid, not jam/confiture — GT label wrong; model right'],
  'FRG_02|3': ['gt_wrong_or_unidentifiable', 'crop is Chinese cooking paste jar (wheat flour/soybean oil label), not sweet pâte/confiture — GT label wrong'],
  'FRG_02|4': ['model_genuinely_wrong', 'readable Lee Kum Kee bottle crop (LKK URL); output "oil/vinegar" (wrong sauce category)'],
  'FRG_02|6': ['model_genuinely_wrong', 'wrapped dry sausage crop; output "white wrapped snack bar with chocolate swirl" (wrong category)'],
  'FRG_03|2': ['model_genuinely_wrong', 'readable SUNQUEEN salad bag crop; output "Savoieenne green snack bag" (wrong brand/category)'],
  'FRG_03|3': ['alias_too_strict', 'yellow/green snack pouch; output "Green and yellow snack bag" matches GT "Yellow snack/produce pouch" descriptor'],
  'FRG_03|4': ['gt_wrong_or_unidentifiable', 'crop is Basque burnt cheesecake slice + yellow lid rim (multi-item / GT label wrong)'],
  'FRG_03|5': ['level_of_detail_mismatch', 'Par Amour du Goût red-lid jar recognised visually ("Yellow jar with red lid"); brand/text detail omitted'],
  'FRG_04|2': ['model_genuinely_wrong', 'readable Oasis Tropical blue can; output "Red Bull Energy Drink can" (wrong brand/category)'],
  'FRG_04|3': ['gt_wrong_or_unidentifiable', 'lid-only/glare yellow-lid sliver, no container contents (visually unidentifiable GT crop)'],
  'FRG_04|4': ['gt_wrong_or_unidentifiable', 'unlabelled blurry yellow-lid home container, no readable clue (GT generic)'],
  'FRG_04|5': ['gt_wrong_or_unidentifiable', 'unlabelled blurry brown lidded box, no readable clue (GT generic)'],
  'FRG_04|6': ['level_of_detail_mismatch', 'same dark-topped yellow-crumb cake/pastry; output "black sesame or charcoal pastry" vs GT chocolate cake flavour/variant'],
  'FRG_05|2': ['alias_too_strict', 'output "Yellow plastic container with bright yellow lid" is exact semantic match to GT "Prepared food container (yellow lid)"'],
  'FRG_05|3': ['model_genuinely_wrong', 'readable burnt cheesecake crop; outputs "yellow-lidded jar..." / "cheese wheel with black rind and yellow wax" (wrong food identity)'],
  'FRG_05|4': ['gt_wrong_or_unidentifiable', 'narrow sliver of green produce bag/back panel; no readable brand (visually unidentifiable GT crop)'],
  'FRG_05|5': ['gt_wrong_or_unidentifiable', 'crop mostly empty wall + tiny blurry checkered-lid edge (GT box wrong/unidentifiable)'],
  'FRG_05|6': ['gt_wrong_or_unidentifiable', 'GT box captures the checkered-lid Chinese jar (overlaps FRG_05#5 box), not a honey jar — GT label/box wrong; model right about checkered lid'],
  'FRG_05|7': ['gt_wrong_or_unidentifiable', 'crop mostly empty wall + blurry red lid edge (GT box wrong/unidentifiable)'],
  'FRG_05|8': ['level_of_detail_mismatch', 'recognised same tall bottle with red cap/neck label; omitted soy-sauce identity (detail level too low)'],
  'FRG_05|9': ['gt_wrong_or_unidentifiable', 'crop mostly empty wall + partial red lid edge (GT box wrong/unidentifiable)'],
  'FRG_05|10': ['gt_wrong_or_unidentifiable', 'back-of-pack nutrition table only, no readable product name (visually unidentifiable GT crop)'],
  'FRG_05|11': ['model_genuinely_wrong', 'wrapped dry sausage crop; output "instant noodle cup" (wrong category)'],
  'FRG_06|2': ['model_genuinely_wrong', 'white frozen fish fillets visible in clear bag; output "white plastic container" (wrong category)'],
  'FRG_07|1': ['grid_bleed_or_badge_occluded', 'FRG_07_g1 grid collapse: model output "frozen cauliflower" repeated for cells 1,2,3; cell1 GT is fish fillets'],
  'FRG_07|2': ['grid_bleed_or_badge_occluded', 'FRG_07_g1 grid collapse: readable red Delhaize pepper bag called "frozen cauliflower in bag" (neighbour label repeated)'],
  'FRG_08|1': ['gt_wrong_or_unidentifiable', 'back-of-pack Italian ingredient fine print; no readable product title/brand (unidentifiable GT crop)'],
  'FRG_08|2': ['gt_wrong_or_unidentifiable', 'back-of-pack nutrition table only; no readable product name (unidentifiable GT crop)'],
  'FRG_08|3': ['gt_wrong_or_unidentifiable', 'unlabelled dark brown frozen mass in clear plastic; ambiguous (GT meat not verifiable from crop)'],
  'FRG_09|2': ['level_of_detail_mismatch', 'clear bag of chopped green vegetables = leeks; output "Frozen chopped green vegetables" (coarser but nutrition-equivalent product type)'],
  'FRG_09|5': ['grid_bleed_or_badge_occluded', 'FRG_09_g1 grid collapse: "Frozen green beans" repeated across cells 5,6,7; cell5 is Légumes anciens bag'],
  'FRG_09|6': ['grid_bleed_or_badge_occluded', 'FRG_09_g1 grid collapse: "Frozen green beans 1kg bag" repeated across cells 5,6,7; cell6 is Frozen vegetable pack 1kg'],
  'FRG_10|2': ['model_genuinely_wrong', 'readable clear bag of chopped leeks; output "Frozen green beans and cauliflower florets" (wrong vegetables)'],
  'FRG_10|3': ['level_of_detail_mismatch', 'frozen green vegetable mix crop; output "Frozen broccoli florets" (single-variant detail vs mix)'],
  'FRG_10|4': ['alias_too_strict', 'output "Frozen green vegetable bag (back label)" describes GT "Frozen vegetable pack 1 kg (left)" — near-synonym missed by aliases'],
  'FRG_10|5': ['level_of_detail_mismatch', 'frozen vegetable bag with brown label right; output omits "anciens / ENTIÈRES" variant'],
  'FRG_10|6': ['gt_wrong_or_unidentifiable', 'unlabelled dark blurry frozen block (looks like morel mushrooms); GT "Viande surgelée (500 g)" not verifiable from crop'],
  'FRG_12|1': ['gt_wrong_or_unidentifiable', 'crop contains two jars + Chinese sauce/oil jar (Olitalia/Lee Kum Kee style), not confiture — GT label/box wrong'],
  'FRG_12|3': ['gt_wrong_or_unidentifiable', 'crop is Chinese dark cooking paste jar (柱侯酱/甜面酱), not pâte/confiture — GT label wrong; model right'],
  'FRG_12|5': ['alias_too_strict', 'brand "PAR AMOUR DU GOUT" visible; r2 "L\'amour du goût canned food" same brand variant missed by alias list'],
  'FRG_12|6': ['gt_wrong_or_unidentifiable', 'back-of-pack nutrition table only; no readable product name (unidentifiable GT crop)'],
  'FRG_12|7': ['model_genuinely_wrong', 'wrapped dry sausage with "Saucisson sec" print; output "white packaged food roll" / "sachet of sugar (Sucre)" (wrong category)'],
  'FRZ_01|12': ['gt_wrong_or_unidentifiable', 'crop shows Magnum chocolate ice-cream bars box, not L\'Angelys Chocolat — GT label/box wrong; named in brief as FRZ_01 bleed candidate, A/B single-crop confirms crop content'],
  'FRZ_01|13': ['alias_too_strict', 'L\'Angelys Vanille box; output "Angel\'s ice cream" = English/transliterated brand variant missed by aliases'],
  'FRZ_01|14': ['model_genuinely_wrong', 'readable FERRERO COLLECTION box; output "Mövenpick Collection ice cream" (wrong brand/category)'],
  'FRZ_01|15': ['gt_wrong_or_unidentifiable', 'crop shows Extrême Vanille Praliné boxes (overlapping FRZ_01#10 GT box), not Auchan Crème Brûlée — GT label/box wrong'],
  'FRZ_01|16': ['level_of_detail_mismatch', 'Extrême brand box visible but blurry Extrême variant (Café unreadable, looks like Vanille/Praliné); sub-variant detail mismatch'],
  'FRZ_01|17': ['gt_wrong_or_unidentifiable', '184x50 crop is almost entirely shelf rail + top edge of blue box, no readable clue (unidentifiable sliver)'],
  'FRZ_01|18': ['grid_bleed_or_badge_occluded', 'FRZ_01_g2 cell shift: cell8 (Extrême Menthe) and cell9 (Magnum Mini x10) labels swapped; rotated Magnum Mini text not read'],
  'FRZ_02|1': ['gt_wrong_or_unidentifiable', 'crop shows Franchard poultry liver pâté tins (FRANCHARD label), not ice cream — GT label wrong; model right'],
  'FRZ_02|2': ['level_of_detail_mismatch', 'Bio white tubs right; output "Bio yaourt nature" vs GT Auchan Bio Glace Pot (same Bio dairy tub, product-form variant)'],
  'FRZ_02|5': ['gt_wrong_or_unidentifiable', 'crop shows Snickers boxes, not Mars Ice Cream — GT label/box wrong; model right'],
  'FRZ_04|1': ['grid_bleed_or_badge_occluded', 'FRZ_04_g1 grid collapse: "Kartoffelchips (potato chips)" repeated for cells 1,3,4,5; cell1 is upside-down McCain Noisette'],
  'FRZ_04|4': ['grid_bleed_or_badge_occluded', 'FRZ_04_g1 grid collapse: "Kartoffelchips (potato chips)" repeated across cells 1,3,4,5; cell4 is Findus Gratin Dauphinois boxes'],
  'FRZ_05|3': ['alias_too_strict', 'Findus Colin d\'Alaska Format Familial visible; output "Colin d\'Alaska format familial" exact product variant missed by alias list'],
};

const manifestRows = [];
for (const im of manifest.images) for (const it of im.items) manifestRows.push({ image_id: im.image_id, item_no: it.item_no, food_name: it.food_name, notes: it.notes || '', box_2d: it.box_2d, crop_filename: it.crop_filename });
const rowMap = new Map(manifestRows.map((r) => [`${r.image_id}|${r.item_no}`, r]));
const gridById = new Map(raw.grids.map((g) => [g.gridId, g]));
const aliasByKey = new Map(aliases.items.map((a) => [`${a.image_id}|${a.item_no}`, a]));

const predsByGridRep = {};
for (const c of raw.calls.filter((x) => x.model === 'deepseek-v4.1-flash-1214' && x.key !== 'warmup')) {
  const rep = c.key.includes('|r1') ? 1 : 2;
  predsByGridRep[c.gridId] = predsByGridRep[c.gridId] || { 1: new Map(), 2: new Map() };
  const m = new Map();
  for (const p of c.parsed?.items || []) { const cell = Number(p.cell); if (!m.has(cell)) m.set(cell, String(p.label || '').trim()); }
  predsByGridRep[c.gridId][rep] = m;
}

const explicitMisses = [];
const namedMisses = [];
for (const g of raw.grids) {
  for (const cellObj of g.cells) {
    const key = `${g.frameId}|${cellObj.item_no}`;
    const a = aliasByKey.get(key);
    const r = rowMap.get(key);
    const out1 = predsByGridRep[g.gridId]?.[1]?.get(cellObj.cell) || '';
    if (aliasMatch(out1, a.aliases)) continue; // run-1 miss only
    const out2 = predsByGridRep[g.gridId]?.[2]?.get(cellObj.cell) || '';
    const w = Math.round((r.box_2d[3] - r.box_2d[1]) / 1000 * 1080);
    const h = Math.round((r.box_2d[2] - r.box_2d[0]) / 1000 * 1920);
    const entry = {
      key, image_id: g.frameId, item_no: cellObj.item_no, gridId: g.gridId, cell: cellObj.cell,
      crop_filename: r.crop_filename, crop_px: `${w}x${h}`, gt_name: r.food_name,
      model_output_r1: out1 || '<none>', model_output_r2: out2 || '<none>',
    };
    if (/^Unidentified/i.test(r.food_name)) explicitMisses.push(entry);
    else namedMisses.push(entry);
  }
}

const missingClass = namedMisses.filter((m) => !CLASS[m.key]);
if (missingClass.length) throw new Error(`unclassified named misses: ${missingClass.map((m) => m.key).join(', ')}`);

const bucketCounts = {};
for (const m of namedMisses) {
  const [bucket, evidence] = CLASS[m.key];
  m.bucket = bucket;
  m.evidence = evidence;
  bucketCounts[bucket] = (bucketCounts[bucket] || 0) + 1;
}

const out = {
  benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
  model: 'deepseek-v4.1-flash-1214',
  run: 1,
  total_run1_misses: explicitMisses.length + namedMisses.length,
  explicit_unidentified_gt_rows: explicitMisses.length,
  named_misses_audited: namedMisses.length,
  bucket_counts: bucketCounts,
  buckets: {
    gt_wrong_or_unidentifiable: 'GT label wrong or box is sliver/glare/multi-item/visually unidentifiable',
    alias_too_strict: 'Model got exact product right, alias list missed it',
    level_of_detail_mismatch: 'Nutrition-equivalent product type/brand right, differed on flavor/sub-variant/detail level',
    grid_bleed_or_badge_occluded: 'Model repeated a neighbour cell label, shifted cell index, or badge covered brand logo',
    model_genuinely_wrong: 'Readable crop, genuinely wrong food/nutrition category',
  },
  explicit_misses: explicitMisses,
  named_misses: namedMisses,
};
fs.writeFileSync(path.join(__dirname, 'miss_audit_60_named.json'), JSON.stringify(out, null, 2) + '\n');

const md = [
  '# Task 3 — Exhaustive Audit of ALL Named `deepseek-v4.1-flash-1214` Misses (Track 2 run 1)',
  '',
  `- Run-1 misses total: **${out.total_run1_misses}** = ${explicitMisses.length} explicit \`Unidentified*\` GT rows + **${namedMisses.length}** named GT misses audited visually (every one).`,
  '',
  '## Bucket breakdown (named misses)',
  '',
  '| Bucket | Count | % of named misses |',
  '|---|---:|---:|',
  ...Object.entries(out.buckets).map(([b, desc]) => `| \`${b}\` | ${bucketCounts[b] || 0} | ${((bucketCounts[b] || 0) / namedMisses.length * 100).toFixed(1)}% |`),
  '',
  '## Full table (all named misses)',
  '',
  '| Frame # | Crop | Px | GT name | Model r1 | Model r2 | Bucket | Evidence |',
  '|---|---|---|---|---|---|---|---|',
  ...namedMisses.map((m) => `| ${m.key.replace(/\|/g, '\\|')} | \`${m.crop_filename.split('/').pop()}\` | ${m.crop_px} | ${m.gt_name.replace(/\|/g, '\\|')} | ${m.model_output_r1.replace(/\|/g, '\\|')} | ${m.model_output_r2.replace(/\|/g, '\\|')} | \`${m.bucket}\` | ${m.evidence.replace(/\|/g, '\\|')} |`),
  '',
  '## Separated explicit `Unidentified*` GT rows (not in the 5-bucket named audit)',
  '',
  '| Frame # | Crop | Px | GT name | Model r1 | Model r2 |',
  '|---|---|---|---|---|---|',
  ...explicitMisses.map((m) => `| ${m.image_id}#${m.item_no} | \`${m.crop_filename.split('/').pop()}\` | ${m.crop_px} | ${m.gt_name.replace(/\|/g, '\\|')} | ${m.model_output_r1.replace(/\|/g, '\\|')} | ${m.model_output_r2.replace(/\|/g, '\\|')} |`),
  '',
];
fs.writeFileSync(path.join(__dirname, 'miss_audit_60_named.md'), md.join('\n'));
console.log('audited', namedMisses.length, 'named misses; buckets', JSON.stringify(bucketCounts));
