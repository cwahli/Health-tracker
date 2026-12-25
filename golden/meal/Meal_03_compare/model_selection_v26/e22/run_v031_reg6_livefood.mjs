#!/usr/bin/env node
/**
 * Verify winning visual scanner `reg_6` (6 physical 10%-overlap crops)
 * on live_food.mp4 (11 FRG_* windows x 4 neighbor keyframes = 44 frames;
 * center t reused from e22_regions_raw.json). Scored with semantic + exact-normU.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sharp, providerConfig, ANTI_LOOP_RULE, call1214Guarded, buildGt, aliasMatchU, r4 } from '../e19/e19_lib.mjs';
import { dedupeVisualSemantic, labelsMatchSemantic } from './v031_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN_PATH = '/var/tmp/e20b_videos/windows_all25.json';
process.env.BENCH_PROVIDER = 'vercel';

const REG_SYS = [
  'You are a Clinical Dietitian & Vision Scout scanning ONE cropped region of a food image.',
  'List EVERY distinct edible food or beverage item clearly visible in this region, with confidence "c" (0..1 that the name is exact).',
  'FOOD ONLY: exclude shelves, appliances, empty containers, utensils, hands, prices alone, headers, addresses, signage, and non-food products.',
  'If no edible food is visible, return {"status":"empty","items":[]}. If food is present but unlabelled/too blurry/occluded to name, return {"status":"unreadable","items":[]}.',
  'Otherwise return {"status":"item","items":[{"n":"<name>","c":0.9}]}. Collapse identical adjacent facings.',
  ANTI_LOOP_RULE,
].join('\n');
const REG_USER = 'List every distinct edible food/drink item in this region with confidence. Return ONLY valid JSON.';

function gridRegions(w, h, rows, cols, overlapFrac = 0.10) {
  const stepW = w / cols, stepH = h / rows, padW = stepW * overlapFrac, padH = stepH * overlapFrac;
  const out = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const left = Math.max(0, Math.round(c * stepW - (c > 0 ? padW / 2 : 0)));
      const top = Math.max(0, Math.round(r * stepH - (r > 0 ? padH / 2 : 0)));
      const right = Math.min(w, Math.round((c + 1) * stepW + (c < cols - 1 ? padW / 2 : 0)));
      const bot = Math.min(h, Math.round((r + 1) * stepH + (r < rows - 1 ? padH / 2 : 0)));
      out.push({ left, top, width: Math.max(16, right - left), height: Math.max(16, bot - top) });
    }
  }
  return out;
}
function parseObjs(arr) {
  return (Array.isArray(arr) ? arr : []).map((x) => {
    const n = String(typeof x === 'string' ? x : (x?.n ?? x?.name ?? x?.label ?? '')).trim();
    return n ? { n, c: Number.isFinite(Number(x?.c)) ? Number(x.c) : 0.7 } : null;
  }).filter(Boolean);
}

async function runReg6(file) {
  const meta = await sharp(file).metadata();
  const isP = meta.height > meta.width;
  const regs = gridRegions(meta.width, meta.height, isP ? 3 : 2, isP ? 2 : 3, 0.10);
  const t0 = Date.now();
  const rs = await Promise.all(regs.map(async (reg) => {
    const buf = await sharp(file).extract(reg).resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
    const r = await call1214Guarded({ system: REG_SYS, user: REG_USER, imageB64: buf.toString('base64'), maxTokens: 1536, timeoutMs: 45000 });
    return parseObjs(r.parsed?.items);
  }));
  return { wall_ms: Date.now() - t0, items: dedupeVisualSemantic(rs.flat(), 0.55) };
}

async function main() {
  const { windows } = JSON.parse(fs.readFileSync(WIN_PATH, 'utf8'));
  const frgWins = windows.filter((w) => w.source_video === 'live_food.mp4');
  const centerRaw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_regions_raw.json'), 'utf8')).modes.reg_6;
  const { gtRows } = buildGt();
  const overlay = JSON.parse(fs.readFileSync(path.resolve(OUT_DIR, '../e19/gt_additions_v27_overlay.json'), 'utf8'));
  const ovByFrame = new Map();
  for (const a of overlay.additions || []) { if (!ovByFrame.has(a.frameId)) ovByFrame.set(a.frameId, []); ovByFrame.get(a.frameId).push(a.proposed_item); }

  const wb = await sharp(frgWins[0].frames.m04.path).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const byWin = Object.fromEntries(frgWins.map((w) => [w.frameId, { p00: dedupeVisualSemantic(centerRaw[w.frameId].items, 0.55) }]));
  const jobs = [];
  for (const w of frgWins) for (const tg of ['m08', 'm04', 'p04', 'p08']) jobs.push({ fid: w.frameId, tg, path: w.frames[tg].path });

  let idx = 0, done = 0;
  async function worker() {
    while (idx < jobs.length) {
      const my = idx++; const j = jobs[my];
      const r = await runReg6(j.path);
      byWin[j.fid][j.tg] = r.items;
      done += 1;
      if (done % 15 === 0 || done === jobs.length) console.log('  [reg6-livefood]', done + '/' + jobs.length);
    }
  }
  await Promise.all([worker(), worker()]);

  const rules = [
    ['1_of_1 (single)', ['p00'], 1],
    ['1_of_3 (union)', ['m04', 'p00', 'p04'], 1],
    ['2_of_3', ['m04', 'p00', 'p04'], 2],
    ['1_of_5 (union)', ['m08', 'm04', 'p00', 'p04', 'p08'], 1],
    ['2_of_5', ['m08', 'm04', 'p00', 'p04', 'p08'], 2],
  ];
  const scored = {};
  for (const [label, tags, kMin] of rules) {
    let rH = 0, rG = 0, rP = 0, rM = 0, oH = 0, oG = 0, oM = 0;
    for (const [fid, fdict] of Object.entries(byWin)) {
      const clusters = [];
      for (const tg of tags) {
        const touched = new Set();
        for (const it of (fdict[tg] || [])) {
          const ci = clusters.findIndex((cl) => labelsMatchSemantic(cl.n, it.n, 0.55));
          if (ci < 0) { touched.add(clusters.length); clusters.push({ n: it.n, cnt: 1 }); }
          else { if (it.n.length > clusters[ci].n.length) clusters[ci].n = it.n; if (!touched.has(ci)) { touched.add(ci); clusters[ci].cnt += 1; } }
        }
      }
      const kept = clusters.filter((c) => c.cnt >= kMin).map((c) => c.n);
      rP += kept.length;
      for (const [withOv, acc] of [[false, 'raw'], [true, 'ov']]) {
        const gts = gtRows.filter((r) => r.image_id === fid && r.cleaned).map((r) => (withOv && fid === 'FRG_02' && String(r.food_name).includes('Moutarde de Dijon')) ? { exact: ['peanut butter', 'pate a tartiner aux cacahuetes'], type: ['peanut butter', 'nut butter'] } : { exact: r.exact, type: r.type });
        if (withOv && ovByFrame.has(fid)) for (const p of ovByFrame.get(fid)) gts.push({ exact: [p], type: [p] });
        const used = new Set(); let h = 0;
        for (const g of gts) {
          let pi = kept.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
          if (pi >= 0) { used.add(pi); h += 1; }
          else { pi = kept.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type)); if (pi >= 0) { used.add(pi); h += 1; } }
        }
        if (acc === 'raw') { rH += h; rG += gts.length; rM += used.size; }
        else { oH += h; oG += gts.length; oM += used.size; }
      }
    }
    scored[label] = {
      raw: { hits: rH, gt: rG, preds: rP, recall: r4(rH / rG), prec: r4(rP ? rM / rP : 0) },
      ov: { hits: oH, gt: oG, preds: rP, recall: r4(oH / oG), prec: r4(rP ? oM / rP : 0) },
    };
    console.log(`  reg_6 ${label.padEnd(16)} raw=${rH}/${rG} (${(rH/rG*100).toFixed(1)}%, p=${(rM/Math.max(1,rP)*100).toFixed(1)}%) | ov=${oH}/${oG} (${(oH/oG*100).toFixed(1)}%, p=${(oM/Math.max(1,rP)*100).toFixed(1)}%)`);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'v031_reg6_livefood_temporal.json'), JSON.stringify({ windows: frgWins.length, scored, by_win: byWin }, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
