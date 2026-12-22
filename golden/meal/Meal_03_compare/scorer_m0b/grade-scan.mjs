#!/usr/bin/env node
/**
 * Independent Part-2 grading for M0b:
 *  - draws emitted box_2d from bench_report.json onto the keyframes
 *    (contact sheets, one per 4 keyframes, row1=1024px, row2=1280px) so box
 *    alignment can be judged visually;
 *  - recomputes group recall with the scorer's OWN keyword ground truth
 *    (hand-checked against the keyframe contact sheet) and with the builder's
 *    KEYFRAME_EXPECTATIONS, using a stricter matcher (whole-token or stem
 *    containment, not builder's both-way substring);
 *  - recomputes box validity (0..1000, y1>y0, x1>x0, sane area) independently.
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, '../../../..');
const CACHE = path.join(ROOT, '.cache/live-compare');
const REPORT = path.join(ROOT, 'golden/meal/Meal_03_compare/m0b/bench_report.json');

// ---- scorer's own visual ground truth (hand-checked vs sheet_keyframes.jpg) ----
const MY_GROUPS = {
  kf01: { groups: [['olive'], ['cheese', 'feta'], ['salami', 'cured', 'meat']], note: 'green + black olive packs, cream cheese/feta wedge, cured-meat pack left' },
  kf02: { groups: [['honey', 'jam', 'mustard', 'spread', 'sauce'], ['bottle', 'oil', 'vinegar'], ['saucisson', 'sausage', 'cured']], note: 'mustard/honey/sauce jars, oil bottle, saucisson roll, spread roll' },
  kf03: { groups: [['cake', 'pastry', 'cheesecake'], ['container', 'tub', 'butter'], ['vegetable', 'salad', 'pouch', 'bag']], note: 'burnt cheesecake, yellow/teal containers, SUNQUEEN produce pouch' },
  kf04: { groups: [['can', 'cola', 'soda'], ['cake', 'cheesecake'], ['container', 'tub']], note: 'Coca-Cola + blue can, burnt cheesecake, containers below' },
  kf05: { groups: [['fish', 'fillet'], ['chicken', 'meat'], ['frozen', 'pack', 'bag']], note: 'yellow chicken pieces left, white fish fillet bag right' },
  kf06: { groups: [['potato', 'fries', 'chips'], ['frozen', 'bag'], ['meat']], note: 'red frozen fries bag in Full Open Box drawer' },
  kf07: { groups: [], nearEmpty: true, maxItems: 2, note: 'near-empty white drawer lid' },
  kf08: { groups: [['vegetable', 'green', 'scallion', 'leek'], ['mushroom'], ['meat', 'chestnut']], note: 'green frozen veg packs + mushrooms + meat' },
  kf09: { groups: [['mushroom'], ['meat', 'beef'], ['vegetable', 'green'], ['shrimp', 'prawn']], note: 'mushroom pack, red meat, green veg; shrimp pack only if actually visible' },
  kf10: { groups: [], empty: true, maxItems: 0, note: 'empty metal panel' },
  kf11: { groups: [], empty: true, maxItems: 0, note: 'empty drawer' },
  kf12: { groups: [['honey', 'jam', 'mustard', 'spread', 'sauce'], ['bottle', 'oil'], ['saucisson', 'sausage']], note: 'top-shelf jars revisit: honey/mustard/jam, oil bottle, saucisson' },
};

// builder's expectations (copied verbatim from scripts/bench-live-compare-m0b.mjs for comparison)
const BUILDER_GROUPS = {
  kf01: [['olive'], ['feta', 'cheese'], ['salami', 'chorizo', 'sausage', 'meat'], ['dip', 'hummus', 'pesto', 'tzatziki']],
  kf02: [['olive'], ['jam', 'honey', 'mustard', 'sauce', 'pesto', 'tahini', 'spread'], ['mayonnaise', 'mayo', 'dressing', 'sauce'], ['bottle', 'oil', 'vinegar', 'soy', 'juice']],
  kf03: [['bun', 'bread', 'cake', 'pastry'], ['container', 'tub', 'butter', 'margarine', 'spread'], ['bag', 'salad', 'vegetable', 'lettuce', 'greens']],
  kf04: [['can', 'soda', 'cola', 'drink', 'energy']],
  kf05: [['fish', 'salmon', 'fillet', 'chicken', 'meat'], ['pack', 'bag', 'wrap', 'dumpling', 'frozen', 'fillet']],
  kf06: [['fries', 'potato', 'chips', 'frozen', 'vegetable', 'mix', 'bag']],
  kf07: [],
  kf08: [['pea', 'bean', 'broccoli', 'cauliflower', 'vegetable', 'spinach', 'green', 'mixed']],
  kf09: [['shrimp', 'prawn', 'seafood'], ['meat', 'beef', 'pork', 'chicken', 'steak', 'ribs']],
  kf10: [],
  kf11: [],
  kf12: [['olive'], ['jam', 'honey', 'mustard', 'sauce', 'pesto', 'tahini', 'spread'], ['mayonnaise', 'mayo', 'dressing', 'sauce'], ['bottle', 'oil', 'vinegar', 'soy', 'juice']],
};

function toks(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((t) => t.length > 1);
}
// strict-ish match: token equality OR one contains the other with len>=4 stem overlap
function groupHit(label, keywords) {
  const T = toks(label);
  return keywords.some((kw) => T.some((t) => t === kw || (t.length >= 4 && kw.length >= 4 && (t.startsWith(kw.slice(0, 4)) || kw.startsWith(t.slice(0, 4))))));
}
function validBox(b) {
  if (!Array.isArray(b) || b.length !== 4) return false;
  const [y0, x0, y1, x1] = b.map(Number);
  if (![y0, x0, y1, x1].every((v) => Number.isFinite(v) && v >= 0 && v <= 1000)) return false;
  if (y1 <= y0 || x1 <= x0) return false;
  const area = ((y1 - y0) * (x1 - x0)) / 1e6;
  return area >= 0.004 && area <= 0.85;
}

const report = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
const rows = report.scan.rows;

// ---------- recall recomputation ----------
const recall = [];
for (const r of rows) {
  const my = MY_GROUPS[r.keyframeId];
  const mine = my.groups.filter((g) => r.labels.some((l) => groupHit(l, g))).length;
  const bExp = BUILDER_GROUPS[r.keyframeId] || [];
  const bFound = bExp.filter((g) => r.labels.some((l) => groupHit(l, g))).length;
  recall.push({
    keyframeId: r.keyframeId, resolution: r.resolution, items: r.items,
    myGroups: my.groups.length, myFound: mine, myRecall: my.groups.length ? round(mine / my.groups.length, 2) : null,
    builderGroups: bExp.length, builderFoundStrict: bFound, builderRecallStrict: bExp.length ? round(bFound / bExp.length, 2) : null,
    builderRecallLoose: r.groupRecall,
    labels: r.labels,
  });
}
function round(n, d = 2) { return Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n; }

const agg = (rs) => {
  const withG = rs.filter((x) => x.myGroups > 0);
  const mean = (a) => (a.length ? round(a.reduce((s, x) => s + x, 0) / a.length, 3) : null);
  return {
    n: rs.length,
    meanMyRecall: mean(withG.map((x) => x.myRecall)),
    medianMyRecall: withG.length ? round([...withG].map((x) => x.myRecall).sort((a, b) => a - b)[Math.floor(withG.length / 2)], 2) : null,
    meanBuilderStrict: mean(withG.map((x) => x.builderRecallStrict)),
    meanBuilderLoose: mean(withG.map((x) => x.builderRecallLoose)),
    emptyPass: rs.filter((x) => MY_GROUPS[x.keyframeId].empty).map((x) => ({ id: x.keyframeId, items: x.items })),
  };
};
const byRes = {};
for (const res of report.scan.resolutions) byRes[res] = agg(recall.filter((x) => x.resolution === res));

// ---------- box overlay sheets ----------
async function overlaySheet(keyframeIds, out) {
  const cw = 210, ch = 373, labelH = 20, pad = 4;
  const cols = keyframeIds.length;
  const cells = [];
  for (let row = 0; row < 2; row++) {
    const res = report.scan.resolutions[row];
    for (let c = 0; c < cols; c++) {
      const id = keyframeIds[c];
      const kf = JSON.parse(fs.readFileSync(path.join(CACHE, 'keyframes/manifest.json'), 'utf8')).keyframes.find((k) => k.id === id);
      const rowRes = rows.find((r) => r.keyframeId === id && r.resolution === res);
      const boxes = rowRes?.itemsDetail || [];
      const sx = cw / 720, sy = ch / 1280;
      const svgParts = boxes.map((b, i) => {
        const [y0, x0, y1, x1] = b.box_2d;
        const x = (x0 / 1000) * cw, y = (y0 / 1000) * ch, w = ((x1 - x0) / 1000) * cw, h = ((y1 - y0) / 1000) * ch;
        const ly = Math.max(14, y + 14);
        return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#ff2d55" stroke-width="3"/><text x="${x + 3}" y="${ly}" font-family="sans-serif" font-size="13" fill="#ff2d55" stroke="#000" stroke-width="2" paint-order="stroke">#${i + 1}</text>`;
      }).join('');
      const buf = await sharp(path.join(CACHE, kf.file)).resize(cw, ch, { fit: 'cover' }).composite([{ input: Buffer.from(`<svg width="${cw}" height="${ch}" xmlns="http://www.w3.org/2000/svg">${svgParts}</svg>`), top: 0, left: 0 }]).jpeg({ quality: 86 }).toBuffer();
      const x = pad + c * (cw + pad);
      const y = pad + row * (ch + labelH + pad) + labelH;
      cells.push({ input: Buffer.from(`<svg width="${cw}" height="${labelH}" xmlns="http://www.w3.org/2000/svg"><rect width="${cw}" height="${labelH}" fill="#111"/><text x="3" y="15" font-family="sans-serif" font-size="13" fill="#fff">${id}@${res}px (${boxes.length})</text></svg>`), left: x, top: pad + row * (ch + labelH + pad) });
      cells.push({ input: buf, left: x, top: y });
    }
  }
  const W = cols * (cw + pad) + pad;
  const H = 2 * (ch + labelH + pad) + pad;
  await sharp({ create: { width: W, height: H, channels: 3, background: '#000' } }).composite(cells).jpeg({ quality: 90 }).toFile(out);
  console.log('wrote', out);
}

const groups = [['kf01', 'kf02', 'kf03', 'kf04'], ['kf05', 'kf06', 'kf07', 'kf08'], ['kf09', 'kf10', 'kf11', 'kf12']];
for (let i = 0; i < groups.length; i++) await overlaySheet(groups[i], path.join(HERE, `boxes_sheet_${i + 1}.jpg`));

fs.writeFileSync(path.join(HERE, 'recall-verify.json'), JSON.stringify({ recall, byRes }, null, 2));
console.log('\nRecall recomputation (scorer ground truth vs builder groups, strict matcher):');
console.log('| kf | res | items | myRecall | builderStrict | builderLooseReported |');
for (const r of recall) console.log(`| ${r.keyframeId} | ${r.resolution} | ${r.items} | ${r.myRecall ?? '-'} | ${r.builderRecallStrict ?? '-'} | ${r.builderRecallLoose ?? '-'} |`);
console.log('\nBy resolution:', JSON.stringify(byRes, null, 2));
