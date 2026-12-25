#!/usr/bin/env node
/**
 * Lean Arm B + confidence only (NO boxes, NO evidence, NO uncertainty_reason, NO unid).
 * Minimal schema: {"items":[{"n":"<name>","c":<0..1>}]}
 * Runs on ALL 40 images, 1 frame at a time (uncontended latency), Vercel 1214.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, sharp, providerConfig, ANTI_LOOP_RULE,
  call1214Guarded, loadDataset,
} from '../e19/e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TILE_DIR = '/var/tmp/e19_tiles';
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

const SYS = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image tile.',
  'FOOD ONLY: exclude shelves, fridge walls, appliances, empty containers, utensils, hands, prices alone, headers, addresses, signage, and non-food products.',
  'Be as specific as legible (brand + product/dish name when readable, otherwise clear food/dish type). Collapse identical adjacent facings into ONE entry.',
  'For each item give "n" (name) and "c" (confidence 0..1 that "n" is exact). If no food is visible, return {"items":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const USER = 'List every distinct edible food/drink item with confidence. Return ONLY valid JSON: {"items":[{"n":"<name>","c":0.9}]}.';

function listPriceCost(c, fallbackPrompt = 700) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}
function tilePlan(w, h) {
  if (h > w) {
    const sh = Math.round(h * 0.45), maxT = Math.max(0, h - sh);
    return [0, Math.round(maxT / 2), maxT].map((top, i) => ({ id: `strip${i + 1}`, left: 0, top, width: w, height: sh }));
  }
  const tw = Math.round(w * 0.58), th = Math.round(h * 0.58), maxL = w - tw, maxT = h - th;
  return [
    { id: 't11', left: 0, top: 0, width: tw, height: th },
    { id: 't12', left: maxL, top: 0, width: tw, height: th },
    { id: 't21', left: 0, top: maxT, width: tw, height: th },
    { id: 't22', left: maxL, top: maxT, width: tw, height: th },
  ];
}
function normKey(s) { return String(s || '').normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' '); }

export async function runImageLeanConf(file, idHint = null, maxPx = 1024, blurSigma = 0) {
  const meta = await sharp(file).metadata();
  const plan = tilePlan(meta.width, meta.height);
  const t0 = Date.now();
  const ts = await Promise.all(plan.map(async (tile) => {
    const cached = (!blurSigma && maxPx === 1024 && idHint) ? path.join(TILE_DIR, `${idHint}_${tile.id}.jpg`) : null;
    let buf;
    if (cached && fs.existsSync(cached)) {
      buf = fs.readFileSync(cached);
    } else {
      let pipeline = sharp(file).extract({ left: tile.left, top: tile.top, width: tile.width, height: tile.height })
        .resize({ width: maxPx, height: maxPx, fit: 'inside' });
      if (blurSigma > 0) pipeline = pipeline.blur(blurSigma);
      buf = await pipeline.jpeg({ quality: 85 }).toBuffer();
    }
    const r = await call1214Guarded({ system: SYS, user: USER, imageB64: buf.toString('base64'), maxTokens: 1536, timeoutMs: 45000 });
    const rawItems = Array.isArray(r.parsed?.items) ? r.parsed.items : [];
    const items = rawItems.map((it) => {
      const n = String(typeof it === 'string' ? it : (it?.n ?? it?.name ?? it?.label ?? '')).trim();
      if (!n) return null;
      const c = Number.isFinite(Number(it?.c ?? it?.confidence)) ? Math.max(0, Math.min(1, Number(it?.c ?? it?.confidence))) : 0.6;
      return { n, c };
    }).filter(Boolean);
    return {
      tile_id: tile.id, latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
      valid: r.raw_valid_json, loop: r.loop_detected, trunc: r.truncated,
      prompt_tokens: r.prompt_tokens, output_tokens: r.output_tokens,
      cost_usd: Number(listPriceCost(r, 700).toFixed(7)),
      items,
    };
  }));
  const wallMs = Date.now() - t0;
  // Dedupe exact normKey keeping highest conf
  const items = [];
  const seen = new Map();
  for (const t of ts) {
    for (const it of t.items) {
      const k = normKey(it.n);
      if (!k) continue;
      if (seen.has(k)) {
        if (it.c > items[seen.get(k)].c) items[seen.get(k)] = it;
      } else {
        seen.set(k, items.length);
        items.push(it);
      }
    }
  }
  return {
    wall_ms: wallMs, tile_count: ts.length,
    cost_usd: Number(ts.reduce((s, t) => s + t.cost_usd, 0).toFixed(7)),
    any_invalid: ts.some((t) => !t.valid), any_loop: ts.some((t) => t.loop),
    items, tiles: ts,
  };
}

async function main() {
  const images = loadDataset();
  console.log(`Lean Arm B + conf running on ${images.length} images (1 frame at a time)`);
  const wb = await sharp(images[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const results = {};
  for (let i = 0; i < images.length; i += 1) {
    const im = images[i];
    const r = await runImageLeanConf(im.file, im.id, 1024, 0);
    results[im.id] = { id: im.id, dataset: im.dataset, scene_type: im.scene_type, ...r };
    if ((i + 1) % 10 === 0 || i + 1 === images.length) {
      console.log(`  [Lean+Conf] ${i + 1}/${images.length} last=${im.id} n=${r.items.length} wall=${r.wall_ms}ms lp=${r.any_loop}`);
    }
  }
  const outPath = path.join(OUT_DIR, 'lean_conf_raw.json');
  fs.writeFileSync(outPath, JSON.stringify({ locked_sha256: LOCK_SHA, provider: PROVIDER.provider, model: PROVIDER.model, image_count: images.length, results }, null, 2));
  console.log(`Saved ${outPath}`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
