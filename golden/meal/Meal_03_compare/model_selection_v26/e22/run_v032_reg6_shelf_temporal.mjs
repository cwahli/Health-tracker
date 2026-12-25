#!/usr/bin/env node
/**
 * v0.3.2 Track 1 Step 1.3:
 * Run frozen reg_6_v031 (6 physical 10%-overlap crops, <=1024px, JPEG q85,
 * parallel per frame, max_tokens 1536, thinking off, relaxed small/distant-text
 * wording, streaming loop guard) on Bread.mp4 (4w), Biscuit.mp4 (5w), Frozen.mp4 (5w)
 * neighbor keyframes (14 windows x 4 offsets = 56 frames; center p00 reused from
 * e22_regions_raw.json). Incremental checkpointing after each frame.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sharp, providerConfig, ANTI_LOOP_RULE, call1214Guarded, r4 } from '../e19/e19_lib.mjs';
import { dedupeVisualSemantic } from './v031_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN_PATH = '/var/tmp/e20b_videos/windows_all25.json';
const OUT_PATH = path.join(OUT_DIR, 'v032_reg6_shelf_temporal_raw.json');
process.env.BENCH_PROVIDER = 'vercel';

const REG_SYS = [
  'You are a Clinical Dietitian & Vision Scout scanning ONE cropped region of a food image.',
  'List EVERY distinct edible food or beverage item clearly visible in this region, including small or distant printed product text when legible, with confidence "c" (0..1 that the name is exact).',
  'FOOD ONLY: exclude shelves, appliances, empty containers, utensils, hands, prices alone, headers, addresses, signage, and non-food products.',
  'If no edible food is visible, return {"status":"empty","items":[]}. Only return {"status":"unreadable","items":[]} when NO characters or food identity are legible at all.',
  'Otherwise return {"status":"item","items":[{"n":"<name>","c":0.9}]}. Collapse identical adjacent facings.',
  ANTI_LOOP_RULE,
].join('\n');
const REG_USER = 'List every distinct edible food/drink item in this region (including small/distant legible text) with confidence. Return ONLY valid JSON.';

function listPriceCost(c, fallbackPrompt = 700) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}

function gridRegions(w, h, rows, cols, overlapFrac = 0.10) {
  const stepW = w / cols, stepH = h / rows, padW = stepW * overlapFrac, padH = stepH * overlapFrac;
  const out = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const left = Math.max(0, Math.round(c * stepW - (c > 0 ? padW / 2 : 0)));
      const top = Math.max(0, Math.round(r * stepH - (r > 0 ? padH / 2 : 0)));
      const right = Math.min(w, Math.round((c + 1) * stepW + (c < cols - 1 ? padW / 2 : 0)));
      const bot = Math.min(h, Math.round((r + 1) * stepH + (r < rows - 1 ? padH / 2 : 0)));
      out.push({ region: `r${r}c${c}`, left, top, width: Math.max(16, right - left), height: Math.max(16, bot - top) });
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
  const isPortrait = meta.height >= meta.width;
  const regs = gridRegions(meta.width, meta.height, isPortrait ? 3 : 2, isPortrait ? 2 : 3, 0.10);
  const t0 = Date.now();
  const res = await Promise.all(regs.map(async (rg) => {
    const buf = await sharp(file)
      .extract({ left: rg.left, top: rg.top, width: rg.width, height: rg.height })
      .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    const call = await call1214Guarded({
      system: REG_SYS,
      user: REG_USER,
      imageB64: buf.toString('base64'),
      maxTokens: 1536,
      enableLoopGuard: true,
    });
    const rawItems = parseObjs(call.parsed?.items);
    return {
      region: rg.region,
      status: call.parsed?.status || null,
      ttft_ms: call.ttft_ms ?? null,
      total_ms: call.total_ms ?? null,
      invalid: Boolean(call.invalid),
      loop_guarded: Boolean(call.loop_guarded),
      truncated: Boolean(call.truncated),
      error: call.error || null,
      cost_usd: r4(listPriceCost(call)),
      prompt_tokens: call.prompt_tokens ?? null,
      cached_tokens: call.cached_tokens ?? null,
      output_tokens: call.output_tokens ?? null,
      raw_items: rawItems,
    };
  }));
  const wall_ms = Date.now() - t0;
  const allRaw = res.flatMap((r) => r.raw_items);
  const deduped = dedupeVisualSemantic(allRaw, 0.55);
  return {
    wall_ms,
    calls: res.length,
    cost_usd: Number(res.reduce((s, r) => s + (r.cost_usd || 0), 0).toFixed(7)),
    any_invalid: res.some((r) => r.invalid),
    any_loop: res.some((r) => r.loop_guarded),
    any_trunc: res.some((r) => r.truncated),
    any_error: res.some((r) => Boolean(r.error)),
    raw_count: allRaw.length,
    deduped_count: deduped.length,
    boundary_dups_removed: allRaw.length - deduped.length,
    items: deduped,
    regions: res,
  };
}

async function main() {
  const cfg = providerConfig();
  const wraw = JSON.parse(fs.readFileSync(WIN_PATH, 'utf8'));
  const wlist = Array.isArray(wraw) ? wraw : wraw.windows;
  const shelfWins = wlist.filter((w) => /^(Bread|Biscuit|Frozen)\.mp4$/i.test(w.source_video));
  const centerRaw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e22_regions_raw.json'), 'utf8')).modes.reg_6;

  // Resume checkpoint if present
  let state = {
    provider: cfg.provider,
    model: cfg.model,
    route: 'reg_6_v031',
    params: { overlap: 0.10, max_dim: 1024, jpeg_q: 85, max_tokens: 1536, thinking: 'disabled', reasoning_effort: 'none' },
    videos: {},
    by_win: {},
  };
  if (fs.existsSync(OUT_PATH)) {
    state = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
  }

  for (const w of shelfWins) {
    state.videos[w.frameId] = w.source_video;
    if (!state.by_win[w.frameId]) state.by_win[w.frameId] = {};
    if (!state.by_win[w.frameId].p00) {
      const c = centerRaw[w.frameId];
      state.by_win[w.frameId].p00 = {
        reused_from: 'e22_regions_raw.json',
        wall_ms: c.wall_ms,
        calls: c.calls,
        cost_usd: c.cost_usd,
        any_invalid: c.any_invalid,
        any_loop: c.any_loop,
        any_trunc: c.any_trunc,
        items: dedupeVisualSemantic(c.items, 0.55),
      };
    }
  }

  const jobs = [];
  for (const w of shelfWins) {
    for (const tg of ['m08', 'm04', 'p04', 'p08']) {
      if (!state.by_win[w.frameId][tg]) jobs.push({ fid: w.frameId, video: w.source_video, tg, path: w.frames[tg].path });
    }
  }
  console.log(`shelfWins=${shelfWins.length}, pending neighbor frames=${jobs.length}`);

  if (jobs.length > 0) {
    // Discard 1 warmup call
    const wb = await sharp(jobs[0].path).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
    await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });
  }

  let idx = 0, done = 0;
  async function worker() {
    while (idx < jobs.length) {
      const my = idx++;
      const j = jobs[my];
      const r = await runReg6(j.path);
      state.by_win[j.fid][j.tg] = r;
      done += 1;
      fs.writeFileSync(OUT_PATH, JSON.stringify(state, null, 2));
      if (done % 7 === 0 || done === jobs.length) {
        console.log(`  [reg6-shelf] ${done}/${jobs.length} last=${j.fid}/${j.tg} (${r.wall_ms}ms, items=${r.deduped_count}, inv=${r.any_invalid}, loop=${r.any_loop})`);
      }
    }
  }
  await Promise.all([worker(), worker()]);
  console.log('DONE:', OUT_PATH);
}
main().catch((e) => { console.error(e); process.exit(1); });
