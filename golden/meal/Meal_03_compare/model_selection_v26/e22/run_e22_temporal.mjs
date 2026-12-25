#!/usr/bin/env node
/**
 * E22 Step 3 — Run the winning region setting across all 25 v2.6 food-bearing
 * temporal windows (4 videos: live_food.mp4, Bread.mp4, Biscuit.mp4, Frozen.mp4).
 * Reuses center frame t from e22_regions_raw.json (zero redundant calls!).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_SHA, sharp, providerConfig, ANTI_LOOP_RULE, call1214Guarded, dedupeSmartV02, normU } from '../e19/e19_lib.mjs';
import { runSlot6OnImage } from './run_e22_regions.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN_PATH = '/var/tmp/e20b_videos/windows_all25.json';
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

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
      out.push({ id: `r_${r}${c}`, left, top, width: Math.max(16, right - left), height: Math.max(16, bot - top) });
    }
  }
  return out;
}
function listPriceCost(c, fallbackPrompt = 680) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}
function parseItemObjs(arr) {
  return (Array.isArray(arr) ? arr : []).map((x) => {
    const n = String(typeof x === 'string' ? x : (x?.n ?? x?.name ?? x?.label ?? '')).trim();
    if (!n) return null;
    const c = Number.isFinite(Number(x?.c ?? x?.confidence)) ? Math.max(0, Math.min(1, Number(x?.c ?? x?.confidence))) : 0.7;
    return { n, c };
  }).filter(Boolean);
}

async function runModeOnFrame(mode, file) {
  if (mode === 'slot_6region') return runSlot6OnImage(file, null, 'auto');
  const meta = await sharp(file).metadata();
  const isP = meta.height > meta.width;
  const regs = mode === 'reg_4' ? gridRegions(meta.width, meta.height, 2, 2, 0.10)
    : mode === 'reg_6' ? gridRegions(meta.width, meta.height, isP ? 3 : 2, isP ? 2 : 3, 0.10)
    : gridRegions(meta.width, meta.height, 3, 3, 0.10);
  const t0 = Date.now();
  const rs = await Promise.all(regs.map(async (reg) => {
    const buf = await sharp(file).extract({ left: reg.left, top: reg.top, width: reg.width, height: reg.height })
      .resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
    const r = await call1214Guarded({ system: REG_SYS, user: REG_USER, imageB64: buf.toString('base64'), maxTokens: 1536, timeoutMs: 45000 });
    return { cost_usd: listPriceCost(r, 680), valid: r.raw_valid_json, loop: r.loop_detected, items: parseItemObjs(r.parsed?.items) };
  }));
  const rawObjs = rs.flatMap((x) => x.items);
  const kept = dedupeSmartV02(rawObjs.map((x) => x.n), 'auto');
  const mc = new Map();
  for (const o of rawObjs) { const k = normU(o.n); if (k && (!mc.has(k) || o.c > mc.get(k))) mc.set(k, o.c); }
  return {
    wall_ms: Date.now() - t0, calls: rs.length,
    cost_usd: Number(rs.reduce((s, x) => s + x.cost_usd, 0).toFixed(7)),
    any_invalid: rs.some((x) => !x.valid), any_loop: rs.some((x) => x.loop),
    items: kept.map((n) => ({ n, c: mc.get(normU(n)) ?? 0.7 })),
  };
}

async function main() {
  const scores = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_regions_scores.json'), 'utf8'));
  const argIdx = process.argv.indexOf('--mode');
  const MODE = argIdx >= 0 ? process.argv[argIdx + 1] : scores.decision.winner;
  const EFFECTIVE_MODE = MODE === 'reg_adaptive' ? 'reg_4' : MODE;
  console.log(`E22 temporal running with mode=${MODE} (effective=${EFFECTIVE_MODE}) across 25 windows x 4 neighbors = 100 frames`);

  const { windows } = JSON.parse(fs.readFileSync(WIN_PATH, 'utf8'));
  const centerRaw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_regions_raw.json'), 'utf8')).modes[MODE];

  const wb = await sharp(windows[0].frames.m04.path).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const byWin = Object.fromEntries(windows.map((w) => [w.frameId, {
    frameId: w.frameId, source_video: w.source_video, center_t: w.center_t,
    frames: { p00: { ts: w.center_t, reused: true, items: centerRaw[w.frameId].items, wall_ms: centerRaw[w.frameId].wall_ms, cost_usd: centerRaw[w.frameId].cost_usd } },
  }]));

  const jobs = [];
  for (const w of windows) for (const tag of ['m08', 'm04', 'p04', 'p08']) jobs.push({ frameId: w.frameId, tag, ts: w.frames[tag].ts, path: w.frames[tag].path });

  let idx = 0, done = 0;
  async function worker() {
    while (idx < jobs.length) {
      const my = idx++; const j = jobs[my];
      const r = await runModeOnFrame(EFFECTIVE_MODE, j.path);
      byWin[j.frameId].frames[j.tag] = { ts: j.ts, reused: false, items: r.items, wall_ms: r.wall_ms, cost_usd: r.cost_usd, any_invalid: r.any_invalid, any_loop: r.any_loop };
      done += 1;
      if (done % 20 === 0 || done === jobs.length) console.log(`  [E22-Temp] ${done}/${jobs.length} last=${j.frameId}_${j.tag}`);
    }
  }
  await Promise.all([worker(), worker()]);

  const outPath = path.join(OUT_DIR, 'e22_temporal_raw.json');
  fs.writeFileSync(outPath, JSON.stringify({ locked_sha256: LOCK_SHA, mode: MODE, window_count: windows.length, windows: byWin }, null, 2));
  console.log(`Saved ${outPath}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
