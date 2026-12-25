#!/usr/bin/env node
/**
 * Canonical buildGt() scorer for E22 4-video temporal agreement & promotion rule sweep.
 * Exact apples-to-apples N_clean=85 shelf, N_clean=31 fridge (matching e19/e22_regions_scores).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGt, aliasMatchU, normU, r4 } from '../e19/e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const temp = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_temporal_raw.json'), 'utf8'));
const { gtRows, manifest } = buildGt();
const vidMap = new Map(manifest.images.map((im) => [im.image_id, im.source_video || '']));

const rules = [
  ['1_of_1 (single)', ['p00'], 1],
  ['1_of_3 (union)', ['m04', 'p00', 'p04'], 1],
  ['2_of_3', ['m04', 'p00', 'p04'], 2],
  ['3_of_3', ['m04', 'p00', 'p04'], 3],
  ['1_of_5 (union)', ['m08', 'm04', 'p00', 'p04', 'p08'], 1],
  ['2_of_5', ['m08', 'm04', 'p00', 'p04', 'p08'], 2],
  ['3_of_5', ['m08', 'm04', 'p00', 'p04', 'p08'], 3],
  ['4_of_5', ['m08', 'm04', 'p00', 'p04', 'p08'], 4],
];

const results = {};
const md = [
  '# E22 Canonical 4-Video Temporal Promotion Sweep (`buildGt()`, `N_clean=85` shelf / `N_clean=31` fridge)',
  '',
  '| Rule | `fridge` (`N=31`) | `shelf` (`N=85`) | `live_food` | `Bread` (`18`) | `Biscuit` (`35`) | `Frozen` (`32`) |',
  '|---|---|---|---|---|---|---|',
];

for (const [label, tags, kMin] of rules) {
  const bySc = { fridge: { h: 0, g: 0, p: 0, m: 0 }, shelf: { h: 0, g: 0, p: 0, m: 0 } };
  const byVid = {};
  for (const [fid, w] of Object.entries(temp.windows)) {
    const gts = gtRows.filter((r) => r.image_id === fid && r.cleaned);
    const sc = vidMap.get(fid) === 'live_food.mp4' ? 'fridge' : 'shelf';
    const vid = vidMap.get(fid);
    if (!byVid[vid]) byVid[vid] = { h: 0, g: 0 };

    // Count in how many frames of `tags` each normalized item appears
    const counts = new Map();
    const display = new Map();
    for (const tg of tags) {
      const seenInFrame = new Set();
      for (const it of (w.frames[tg]?.items || [])) {
        const k = normU(it.n);
        if (!k || seenInFrame.has(k)) continue;
        seenInFrame.add(k);
        counts.set(k, (counts.get(k) || 0) + 1);
        if (!display.has(k) || it.n.length > display.get(k).length) display.set(k, it.n);
      }
    }
    const kept = [...counts.entries()].filter(([, c]) => c >= kMin).map(([k]) => display.get(k));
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
    byVid[vid].h += hits; byVid[vid].g += gts.length;
  }
  const f = bySc.fridge, s = bySc.shelf;
  results[label] = {
    fridge: { hits: f.h, gt: f.g, recall: r4(f.h / f.g), prec: r4(f.p ? f.m / f.p : 0) },
    shelf: { hits: s.h, gt: s.g, recall: r4(s.h / s.g), prec: r4(s.p ? s.m / s.p : 0) },
    by_video: Object.fromEntries(Object.entries(byVid).map(([k, v]) => [k, { hits: v.h, gt: v.g, recall: r4(v.h / v.g) }])),
  };
  const fv = (n) => byVid[n] ? `${byVid[n].h}/${byVid[n].g} (${(byVid[n].h / byVid[n].g * 100).toFixed(1)}%)` : '-';
  md.push(`| **\`${label}\`** | ${f.h}/${f.g} (**${(f.h/f.g*100).toFixed(1)}%**), p=${(f.m/Math.max(1,f.p)*100).toFixed(1)}% | ${s.h}/${s.g} (**${(s.h/s.g*100).toFixed(1)}%**), p=${(s.m/Math.max(1,s.p)*100).toFixed(1)}% | ${fv('live_food.mp4')} | ${fv('Bread.mp4')} | ${fv('Biscuit.mp4')} | ${fv('Frozen.mp4')} |`);
}
fs.writeFileSync(path.join(OUT_DIR, 'e22_temporal_canonical.json'), JSON.stringify(results, null, 2));
console.log(md.join('\n'));
