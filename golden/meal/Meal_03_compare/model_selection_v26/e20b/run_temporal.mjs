#!/usr/bin/env node
/**
 * Real-video temporal agreement across 5 consecutive keyframes (t-0.8, t-0.4, t, t+0.4, t+0.8)
 * on live_food.mp4 (11 FRG_*) and Bread.mp4 (4 BRD_*).
 * Reuses center frame t from lean_conf_raw.json (zero extra calls beyond normal live scanning!).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCK_SHA, providerConfig, sharp, call1214Guarded } from '../e19/e19_lib.mjs';
import { runImageLeanConf } from './run_lean_conf.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN_PATH = '/var/tmp/e20b_videos/windows.json';
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

async function main() {
  const { windows } = JSON.parse(fs.readFileSync(WIN_PATH, 'utf8'));
  const centerRaw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'lean_conf_raw.json'), 'utf8')).results;
  console.log(`Temporal run: ${windows.length} windows x 4 neighbor keyframes = ${windows.length * 4} frames`);

  const wb = await sharp(windows[0].frames.m04.path).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const jobs = [];
  for (const w of windows) {
    for (const tag of ['m08', 'm04', 'p04', 'p08']) {
      jobs.push({ frameId: w.frameId, tag, ts: w.frames[tag].ts, path: w.frames[tag].path });
    }
  }
  const byWin = Object.fromEntries(windows.map((w) => [w.frameId, {
    frameId: w.frameId, source_video: w.source_video, center_t: w.center_t,
    frames: { p00: { ts: w.center_t, reused_from_lean_conf: true, items: centerRaw[w.frameId].items, wall_ms: centerRaw[w.frameId].wall_ms, cost_usd: centerRaw[w.frameId].cost_usd } },
  }]));

  let idx = 0, done = 0;
  async function worker() {
    while (idx < jobs.length) {
      const my = idx++;
      const j = jobs[my];
      const r = await runImageLeanConf(j.path, null, 1024, 0);
      byWin[j.frameId].frames[j.tag] = { ts: j.ts, reused_from_lean_conf: false, items: r.items, wall_ms: r.wall_ms, cost_usd: r.cost_usd, any_invalid: r.any_invalid, any_loop: r.any_loop };
      done += 1;
      if (done % 15 === 0 || done === jobs.length) console.log(`  [Temporal] ${done}/${jobs.length} last=${j.frameId}_${j.tag}`);
    }
  }
  await Promise.all([worker(), worker()]);

  const outPath = path.join(OUT_DIR, 'temporal_raw.json');
  fs.writeFileSync(outPath, JSON.stringify({ locked_sha256: LOCK_SHA, provider: PROVIDER.provider, model: PROVIDER.model, window_count: windows.length, windows: byWin }, null, 2));
  console.log(`Saved ${outPath}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
