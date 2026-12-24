#!/usr/bin/env node
/**
 * Task 2 — Clean the Answer Key (flag, do not delete).
 * Partitions all 184 GT rows into:
 *  - 29 explicit `Unidentified*` rows
 *  - visually unidentifiable / wrong-label GT rows found by visual inspection of all 184 crops
 * Writes unidentifiable_gt.json + unidentifiable_gt.md and a contact sheet outside git.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST = '/var/tmp/benchmark-v26/benchmark_manifest.json';
const CROPS = '/var/tmp/benchmark-v26';

// Additional visually flagged rows (0-based inventory order in manifest.images order).
const ADDITIONAL = {
  5: 'blurry/side-view yellow pack; no readable La Boulangère / Toustique clue',
  10: 'gt_label_mismatch: crop shows La Boulangère Bio Complète, not Harrys Extra Moelleux Complet',
  26: 'multi-product box: several bread loaves/packs in one 346x346 box',
  42: 'gt_label_mismatch: crop shows LU LULU (Ourson) box, not LU Lait & Chocolat',
  61: 'blurry yellow side panel / back-of-pack fine print; no readable product name',
  74: 'multi-product box: 3 overlapping olive pouches (black-olive bag + white pack + red pouch)',
  76: 'multi-product box (2 jars) + gt_label_mismatch: checkered-lid jar is a Chinese sauce/paste jar, not confiture',
  77: 'gt_label_mismatch: dark jar with red lid is a Chinese cooking paste jar (label: water, soybean oil, wheat flour, salt), not sweet pâte/confiture',
  83: 'partial yellow/green pouch edge; blurry green text, no readable product name',
  84: 'multi-item/ambiguous: crop mostly Basque burnt cheesecake slice + yellow lid rim; not a distinct prepared-food container',
  88: 'lid-only/glare sliver: only blurry yellow plastic lid, no container body/contents',
  89: 'unlabelled home container, blurry yellow lid/content; no readable clue',
  90: 'unlabelled blurry brown lidded box; no readable clue',
  93: 'lid-only sliver: only yellow plastic lid top, no container body/contents',
  95: 'narrow sliver/back nutrition panel of green produce bag; no readable brand/product name',
  96: 'crop mostly empty fridge wall + tiny blurry checkered-lid edge at bottom',
  97: 'gt_label_mismatch / multi-product overlap: box captures the checkered-lid Chinese sauce jar (overlaps FRG_05#5 box), not a honey jar (Miel de Fleurs)',
  98: 'crop mostly empty wall + blurry red lid edge at bottom',
  99: 'back-of-pack nutrition label only; brand/product name unreadable',
  100: 'crop mostly empty wall + partial red lid at bottom edge',
  101: 'back-of-pack nutrition table only; no readable product name/brand',
  107: 'frosted opaque bulk bag; contents not visually identifiable as fish fillets, no readable clue',
  110: 'back-of-pack Italian ingredient fine print; no readable product title/brand',
  111: 'back-of-pack nutrition table only; no readable product title/brand',
  112: 'unlabelled dark brown frozen mass in clear plastic; ambiguous (could be meat/berries/mushrooms)',
  119: 'folded green/white bag showing only "1kg"; no readable product name/contents',
  124: 'folded bag side / Dutch ingredient fine print + arm; no readable product name',
  126: 'unlabelled dark blurry frozen block; no readable clue (could be meat or mushrooms)',
  128: 'multi-product box (2 jars) + gt_label_mismatch: top checkered-lid jar is a Chinese sauce/oil jar (Olitalia/Lee Kum Kee style), not confiture',
  130: 'gt_label_mismatch: dark jar red lid is Chinese cooking paste (柱侯酱/甜面酱), not sweet pâte/confiture',
  133: 'back-of-pack nutrition table only; no readable product name/brand',
  147: 'gt_label_mismatch: crop shows Magnum chocolate ice cream bars box, not L\'Angelys Chocolat',
  150: 'gt_label_mismatch: crop shows Extrême Vanille Praliné ice-cream boxes (overlapping GT box of FRZ_01#10), not Auchan Crème Brûlée',
  151: 'blurry/partial: blurry Extrême box, variant "Café" unreadable (looks like Vanille/Praliné neighbour)',
  152: 'sliver: 184x50 crop is almost entirely shelf rail + top edge of blue box, no readable clue',
  155: 'gt_label_mismatch: crop shows Franchard poultry liver pâté tins (FRANCHARD / pâté de foie de volaille), not ice cream tubs with gold lid',
  159: 'gt_label_mismatch: crop shows Snickers boxes, not Mars Ice Cream',
  160: 'heavy blur/glare: mostly white/grey blur with partial logo edge, product unreadable',
  174: 'blurry box side panels; no readable Findus brand / Gratin Dauphinois name',
};

function projectW(box) { return Math.round((box[3] - box[1]) / 1000 * 1080); }
function projectH(box) { return Math.round((box[2] - box[0]) / 1000 * 1920); }

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const rows = [];
for (const im of manifest.images) {
  for (const it of im.items) {
    rows.push({ image_id: im.image_id, item_no: it.item_no, food_name: it.food_name, notes: it.notes || '', box_2d: it.box_2d, crop_filename: it.crop_filename });
  }
}

const flagged = [];
rows.forEach((r, idx) => {
  const explicit = /^Unidentified/i.test(r.food_name);
  const w = projectW(r.box_2d), h = projectH(r.box_2d);
  if (explicit) {
    flagged.push({
      idx, image_id: r.image_id, item_no: r.item_no, crop_filename: r.crop_filename,
      crop_path: `${CROPS}/${r.crop_filename}`, crop_px: { width: w, height: h },
      gt_name: r.food_name, flag_type: 'explicit_unidentified_row',
      reason: 'GT row literally named "Unidentified ..." in benchmark_manifest.json',
    });
  } else if (Object.prototype.hasOwnProperty.call(ADDITIONAL, idx)) {
    flagged.push({
      idx, image_id: r.image_id, item_no: r.item_no, crop_filename: r.crop_filename,
      crop_path: `${CROPS}/${r.crop_filename}`, crop_px: { width: w, height: h },
      gt_name: r.food_name, flag_type: 'additional_visually_unidentifiable_or_wrong_gt',
      reason: ADDITIONAL[idx],
    });
  }
});

const explicitCount = flagged.filter((f) => f.flag_type === 'explicit_unidentified_row').length;
const additionalCount = flagged.filter((f) => f.flag_type !== 'explicit_unidentified_row').length;
const cleanCount = rows.length - flagged.length;
const out = {
  manifest_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
  total_gt_rows: rows.length,
  explicit_unidentified_rows: explicitCount,
  additional_flagged_rows: additionalCount,
  total_flagged_rows: flagged.length,
  cleaned_identifiable_subset: cleanCount,
  estimated_human_ceiling: Number((cleanCount / rows.length).toFixed(4)),
  notes: 'Explicit Unidentified* rows counted from manifest; additional rows flagged by visual inspection of all 184 native crops (contact sheet uploaded outside git to Drive phase2_results/audit_v26_ceiling/). Rows are FLAGGED, not deleted.',
  flagged,
};
fs.writeFileSync(path.join(__dirname, 'unidentifiable_gt.json'), JSON.stringify(out, null, 2) + '\n');

const md = [
  '# Unidentifiable / Wrong-Label GT Rows (v2.6, 184 rows)',
  '',
  `- Total GT rows: **${rows.length}**`,
  `- Explicit \`Unidentified*\` rows: **${explicitCount}**`,
  `- Additional visually unidentifiable / wrong-label rows: **${additionalCount}**`,
  `- Total flagged: **${flagged.length}** → **Cleaned identifiable subset N_clean = ${cleanCount} / ${rows.length}**`,
  `- Estimated human ceiling on these 1080×1920 video frames: **${(cleanCount / rows.length * 100).toFixed(1)}%** (${cleanCount}/${rows.length})`,
  '',
  '| Idx | Frame # | Crop | Px | GT name | Flag | Reason |',
  '|---:|---|---|---|---|---|---|',
  ...flagged.map((f) => `| ${f.idx} | ${f.image_id}#${f.item_no} | \`${f.crop_filename}\` | ${f.crop_px.width}x${f.crop_px.height} | ${String(f.gt_name).replace(/\|/g, '\\|')} | ${f.flag_type === 'explicit_unidentified_row' ? 'explicit' : 'additional'} | ${f.reason.replace(/\|/g, '\\|')} |`),
  '',
];
fs.writeFileSync(path.join(__dirname, 'unidentifiable_gt.md'), md.join('\n'));
console.log(`flagged ${flagged.length} (explicit ${explicitCount} + additional ${additionalCount}) → N_clean=${cleanCount}/${rows.length} ceiling=${(cleanCount / rows.length * 100).toFixed(1)}%`);
