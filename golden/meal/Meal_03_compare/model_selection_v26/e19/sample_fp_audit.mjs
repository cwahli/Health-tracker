#!/usr/bin/env node
/**
 * Sample 30 shelf + 30 fridge false positives (Arm B unmatched vs cleaned_gt, seed 42, stratified)
 * Cross-check against locked v2.6 all_gt (68 flagged unidentifiable) and same-frame predictions,
 * and build labeled source-frame contact sheets in /var/tmp/e19_fp_audit/ for visual QA.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGt, sharp, IMAGES_DIR, aliasMatchU, normU, jaccardU } from './e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHEET_DIR = '/var/tmp/e19_fp_audit';
fs.mkdirSync(SHEET_DIR, { recursive: true });

const raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e19_primitives_raw.json'), 'utf8'));
const { gtRows, manifest } = buildGt();
const imgMeta = new Map(manifest.images.map((im) => [im.image_id, im]));

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function collectFps(sceneType) {
  const fids = raw.images.filter((x) => x.dataset === 'v26' && x.scene_type === sceneType).map((x) => x.id);
  const byFrame = {};
  for (const fid of fids) {
    const preds = raw.e18_tiles[fid]?.merged_items || [];
    const cleanGts = gtRows.filter((r) => r.image_id === fid && r.cleaned);
    const unidGts = gtRows.filter((r) => r.image_id === fid && !r.cleaned);
    const used = new Set();
    for (const g of cleanGts) {
      let pi = preds.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
      if (pi >= 0) used.add(pi);
      else {
        pi = preds.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
        if (pi >= 0) used.add(pi);
      }
    }
    const fps = [];
    for (let i = 0; i < preds.length; i += 1) {
      if (used.has(i)) continue;
      const p = preds[i];
      const matchesUnid = unidGts.find((g) => aliasMatchU(p, g.exact) || aliasMatchU(p, g.type));
      const matchedCleanAlso = cleanGts.find((g) => aliasMatchU(p, g.exact) || aliasMatchU(p, g.type));
      // Best similarity to any OTHER pred in this frame
      let bestSim = 0, bestOther = '';
      for (let j = 0; j < preds.length; j += 1) {
        if (i === j) continue;
        const sim = jaccardU(p, preds[j]);
        if (sim > bestSim) { bestSim = sim; bestOther = preds[j]; }
      }
      const n = normU(p);
      fps.push({
        frameId: fid, pred: p, pred_index: i,
        total_preds_in_frame: preds.length,
        matches_unidentifiable_gt: matchesUnid ? matchesUnid.food_name : null,
        also_matches_cleaned_gt: matchedCleanAlso ? matchedCleanAlso.food_name : null,
        best_other_pred_sim: Math.round(bestSim * 1000) / 1000,
        best_other_pred: bestOther,
        norm: n,
      });
    }
    byFrame[fid] = fps;
  }
  return byFrame;
}

function stratifiedSample(byFrame, k, seed) {
  const rng = mulberry32(seed);
  const fids = Object.keys(byFrame).sort();
  const buckets = Object.fromEntries(fids.map((f) => [f, shuffle(byFrame[f], rng)]));
  const picked = [];
  // Round-robin across frames until k reached
  while (picked.length < k) {
    let added = false;
    for (const f of fids) {
      if (picked.length >= k) break;
      if (buckets[f].length > 0) {
        picked.push(buckets[f].shift());
        added = true;
      }
    }
    if (!added) break;
  }
  return picked.sort((a, b) => a.frameId.localeCompare(b.frameId) || a.pred_index - b.pred_index);
}

const shelfAll = collectFps('shelf');
const fridgeAll = collectFps('fridge');
const shelfTot = Object.values(shelfAll).reduce((s, a) => s + a.length, 0);
const fridgeTot = Object.values(fridgeAll).reduce((s, a) => s + a.length, 0);
const shelf30 = stratifiedSample(shelfAll, 30, 42);
const fridge30 = stratifiedSample(fridgeAll, 30, 42);

console.log(`SHELF unmatched vs cleaned_gt: ${shelfTot} -> sampled ${shelf30.length}`);
shelf30.forEach((x, i) => console.log(`  S${String(i+1).padStart(2,'0')} [${x.frameId}] "${x.pred}" | unid=${x.matches_unidentifiable_gt || '-'} | cleanAlso=${x.also_matches_cleaned_gt || '-'} | sim=${x.best_other_pred_sim} ("${x.best_other_pred}")`));
console.log(`\nFRIDGE unmatched vs cleaned_gt: ${fridgeTot} -> sampled ${fridge30.length}`);
fridge30.forEach((x, i) => console.log(`  F${String(i+1).padStart(2,'0')} [${x.frameId}] "${x.pred}" | unid=${x.matches_unidentifiable_gt || '-'} | cleanAlso=${x.also_matches_cleaned_gt || '-'} | sim=${x.best_other_pred_sim} ("${x.best_other_pred}")`));

fs.writeFileSync('/var/tmp/e19_fp_audit/sampled_60.json', JSON.stringify({
  seed: 42, shelf_total_unmatched: shelfTot, fridge_total_unmatched: fridgeTot,
  shelf_sample: shelf30, fridge_sample: fridge30,
}, null, 2));

// Build contact sheets of unique source frames referenced by each sample
async function makeFrameSheet(fids, outPath, title) {
  const uniq = [...new Set(fids)].sort();
  const CW = 360, CH = 640, COLS = 5, ROWS = Math.ceil(uniq.length / COLS);
  const comps = [];
  for (let i = 0; i < uniq.length; i += 1) {
    const fid = uniq[i];
    const im = imgMeta.get(fid);
    const fp = path.join(IMAGES_DIR, im.image_filename);
    const buf = await sharp(fp).resize(CW - 12, CH - 46, { fit: 'contain', background: '#111' }).toBuffer();
    const md = await sharp(buf).metadata();
    const ox = (i % COLS) * CW, oy = Math.floor(i / COLS) * CH;
    comps.push({ input: buf, left: ox + Math.round((CW - md.width) / 2), top: oy + 36 });
    const svg = Buffer.from(
      `<svg width="${CW}" height="${CH}" xmlns="http://www.w3.org/2000/svg">` +
      `<rect x="1" y="1" width="${CW-2}" height="${CH-2}" fill="none" stroke="#666" stroke-width="2"/>` +
      `<rect x="2" y="2" width="${CW-4}" height="32" fill="#000"/>` +
      `<text x="10" y="24" fill="#ffd166" font-size="18" font-weight="700" font-family="Arial,sans-serif">${fid} (${title})</text></svg>`
    );
    comps.push({ input: svg, left: ox, top: oy });
  }
  await sharp({ create: { width: COLS * CW, height: ROWS * CH, channels: 3, background: '#111' } })
    .composite(comps).jpeg({ quality: 82 }).toFile(outPath);
  console.log('Saved sheet:', outPath, 'frames=', uniq.length);
}
await makeFrameSheet(shelf30.map((x) => x.frameId), path.join(SHEET_DIR, 'shelf_frames_sheet.jpg'), 'shelf');
await makeFrameSheet(fridge30.map((x) => x.frameId), path.join(SHEET_DIR, 'fridge_frames_sheet.jpg'), 'fridge');
