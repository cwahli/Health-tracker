#!/usr/bin/env node
/**
 * E20a — Item Reliability Signals (measure only, zero production edits).
 * Collects View 1 (Arm B v0.2 tiles + rich per-item signals 2a/2b/2c + box_2d)
 * plus View 2 (zoomed/shifted tiles) and View 3 (macro/wide) for 3-pass agreement (2d).
 * Dataset: 36 images (26 locked v2.6 + 10 v27_online_candidates), Vercel 1214.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, sharp, providerConfig, ANTI_LOOP_RULE,
  call1214Guarded, loadDataset,
} from '../e19/e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TILE_DIR = '/var/tmp/e20a_tiles';
fs.mkdirSync(TILE_DIR, { recursive: true });
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

const V1_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image tile, with reliability metadata.',
  'FOOD ONLY: exclude shelves, fridge walls, appliances, empty containers, utensils, hands, prices alone, logos without food, signage, and non-food products.',
  'Collapse identical adjacent facings into ONE entry.',
  'For EACH item return:',
  '- "name": specific readable brand+product or clear food type',
  '- "confidence": float 0..1 that this exact name is correct',
  '- "candidate_count": int >=1 (how many plausible different food identities could match this region)',
  '- "alt_names": array of up to 3 alternative plausible names (empty [] if unambiguous)',
  '- "evidence": exact SHORT visible text/logo quoted from the package/label, or "" if no text is legible',
  '- "box_2d": approximate [ymin, xmin, ymax, xmax] normalized 0..1000 inside THIS tile',
  'Also return "unidentified_regions": [{"desc":"<short>","box_2d":[y0,x0,y1,x1]}] for food-like items you cannot name.',
  'If no edible food or beverage is clearly visible, return {"items":[],"unidentified_regions":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const V1_USER = 'List every distinct edible food/drink item with confidence, candidate_count, alt_names (<=3), evidence (quoted text or ""), and tile box_2d [y0,x0,y1,x1]. Return ONLY valid JSON.';

const LEAN_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image view.',
  'FOOD ONLY: exclude shelves, appliances, empty containers, utensils, hands, prices alone, signage, and non-food products.',
  'Collapse identical adjacent facings into ONE entry. If no food is visible, return {"items":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const LEAN_USER = 'List every distinct edible food or beverage item visible. Return ONLY valid JSON: {"items":["<name>", ...]}.';

function listPriceCost(c, fallbackPrompt = 700) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}

function planView1(w, h) {
  if (h > w) {
    const sh = Math.round(h * 0.45), maxT = Math.max(0, h - sh);
    return [0, Math.round(maxT / 2), maxT].map((top, i) => ({ id: `v1_s${i+1}`, left: 0, top, width: w, height: sh, maxPx: 1024, q: 85 }));
  }
  const tw = Math.round(w * 0.58), th = Math.round(h * 0.58), maxL = w - tw, maxT = h - th;
  return [
    { id: 'v1_t11', left: 0, top: 0, width: tw, height: th, maxPx: 1024, q: 85 },
    { id: 'v1_t12', left: maxL, top: 0, width: tw, height: th, maxPx: 1024, q: 85 },
    { id: 'v1_t21', left: 0, top: maxT, width: tw, height: th, maxPx: 1024, q: 85 },
    { id: 'v1_t22', left: maxL, top: maxT, width: tw, height: th, maxPx: 1024, q: 85 },
  ];
}
function planView2(w, h) {
  if (h > w) {
    const sh = Math.round(h * 0.36), maxT = Math.max(0, h - sh);
    return [0, Math.round(maxT / 3), Math.round(2 * maxT / 3), maxT].map((top, i) => ({ id: `v2_s${i+1}`, left: 0, top, width: w, height: sh, maxPx: 1024, q: 85 }));
  }
  const tw = Math.round(w * 0.42), th = Math.round(h * 0.58), maxL = w - tw, maxT = h - th;
  const xs = [0, Math.round(maxL / 2), maxL];
  const out = [];
  for (const [ri, top] of [[0, 0], [1, maxT]]) {
    for (let ci = 0; ci < 3; ci += 1) out.push({ id: `v2_r${ri}c${ci}`, left: xs[ci], top, width: tw, height: th, maxPx: 1024, q: 85 });
  }
  return out;
}
function planView3(w, h) {
  if (h > w) {
    const sh = Math.round(h * 0.60), maxT = Math.max(0, h - sh);
    return [0, maxT].map((top, i) => ({ id: `v3_h${i+1}`, left: 0, top, width: w, height: sh, maxPx: 1024, q: 85 }));
  }
  return [{ id: 'v3_full', left: 0, top: 0, width: w, height: h, maxPx: 1280, q: 85 }];
}

function mapBoxToFull(tileBox, tile, fullW, fullH) {
  if (!Array.isArray(tileBox) || tileBox.length < 4) return null;
  let [y0, x0, y1, x1] = tileBox.slice(0, 4).map(Number);
  if ([y0, x0, y1, x1].some((v) => !Number.isFinite(v))) return null;
  y0 = Math.max(0, Math.min(1000, y0)); y1 = Math.max(0, Math.min(1000, y1));
  x0 = Math.max(0, Math.min(1000, x0)); x1 = Math.max(0, Math.min(1000, x1));
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  const fy0 = (tile.top + (y0 / 1000) * tile.height) / fullH * 1000;
  const fy1 = (tile.top + (y1 / 1000) * tile.height) / fullH * 1000;
  const fx0 = (tile.left + (x0 / 1000) * tile.width) / fullW * 1000;
  const fx1 = (tile.left + (x1 / 1000) * tile.width) / fullW * 1000;
  return [Math.round(fy0 * 10) / 10, Math.round(fx0 * 10) / 10, Math.round(fy1 * 10) / 10, Math.round(fx1 * 10) / 10];
}

function parseStrings(parsed) {
  const arr = Array.isArray(parsed?.items) ? parsed.items : [];
  return arr.map((x) => typeof x === 'string' ? x.trim() : String(x?.name ?? x?.label ?? '').trim()).filter(Boolean);
}

async function runTiles(im, plan, sys, usr, maxTokens, isRich) {
  const meta = await sharp(im.file).metadata();
  const t0 = Date.now();
  const results = await Promise.all(plan.map(async (tile) => {
    const buf = await sharp(im.file)
      .extract({ left: tile.left, top: tile.top, width: tile.width, height: tile.height })
      .resize({ width: tile.maxPx, height: tile.maxPx, fit: 'inside' })
      .jpeg({ quality: tile.q }).toBuffer();
    const r = await call1214Guarded({ system: sys, user: usr, imageB64: buf.toString('base64'), maxTokens, timeoutMs: 45000 });
    const cost = listPriceCost(r, isRich ? 850 : 694);
    if (!isRich) {
      return {
        tile_id: tile.id, latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
        valid: r.raw_valid_json, loop: r.loop_detected, trunc: r.truncated,
        prompt_tokens: r.prompt_tokens, output_tokens: r.output_tokens, cost_usd: Number(cost.toFixed(7)),
        items: parseStrings(r.parsed),
      };
    }
    const rawItems = Array.isArray(r.parsed?.items) ? r.parsed.items : [];
    const items = rawItems.map((it) => {
      const name = String(typeof it === 'string' ? it : (it?.name ?? it?.label ?? '')).trim();
      if (!name) return null;
      const conf = Number.isFinite(Number(it?.confidence)) ? Math.max(0, Math.min(1, Number(it.confidence))) : null;
      const candCount = Number.isFinite(Number(it?.candidate_count)) ? Math.max(1, Math.round(Number(it.candidate_count))) : 1;
      const altNames = Array.isArray(it?.alt_names) ? it.alt_names.map((a) => String(a || '').trim()).filter(Boolean).slice(0, 3) : [];
      const evidence = String(it?.evidence ?? '').trim();
      const boxFull = mapBoxToFull(it?.box_2d, tile, meta.width, meta.height);
      return { name, confidence: conf, candidate_count: candCount, alt_names: altNames, evidence, box_2d: boxFull, tile_id: tile.id };
    }).filter(Boolean);
    const rawUnid = Array.isArray(r.parsed?.unidentified_regions) ? r.parsed.unidentified_regions : [];
    const unid = rawUnid.map((u) => ({
      desc: String(u?.desc || 'unidentified').trim(),
      box_2d: mapBoxToFull(u?.box_2d, tile, meta.width, meta.height),
      tile_id: tile.id,
    }));
    return {
      tile_id: tile.id, latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
      valid: r.raw_valid_json, loop: r.loop_detected, trunc: r.truncated,
      prompt_tokens: r.prompt_tokens, output_tokens: r.output_tokens, cost_usd: Number(cost.toFixed(7)),
      items, unidentified_regions: unid,
    };
  }));
  return {
    tile_count: plan.length,
    wall_ms: Date.now() - t0,
    parallel_ms: Math.max(...results.map((x) => x.latency_ms)),
    sum_ms: results.reduce((s, x) => s + x.latency_ms, 0),
    cost_usd: Number(results.reduce((s, x) => s + x.cost_usd, 0).toFixed(7)),
    invalid_tiles: results.filter((x) => !x.valid).length,
    loop_tiles: results.filter((x) => x.loop).length,
    tiles: results,
  };
}

async function main() {
  const all = loadDataset();
  const images = all.filter((im) => im.dataset === 'v26' || im.dataset === 'v27_online');
  console.log(`E20a running on ${images.length} images (26 v2.6 + 10 v27_online), provider=${PROVIDER.provider}, model=${PROVIDER.model}`);

  // Warm-up discarded
  const wb = await sharp(images[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const results = {};
  let idx = 0, done = 0;
  async function worker() {
    while (idx < images.length) {
      const my = idx++;
      const im = images[my];
      const meta = await sharp(im.file).metadata();
      const [v1, v2, v3] = await Promise.all([
        runTiles(im, planView1(meta.width, meta.height), V1_SYSTEM, V1_USER, 2560, true),
        runTiles(im, planView2(meta.width, meta.height), LEAN_SYSTEM, LEAN_USER, 1536, false),
        runTiles(im, planView3(meta.width, meta.height), LEAN_SYSTEM, LEAN_USER, 1536, false),
      ]);
      results[im.id] = {
        id: im.id, dataset: im.dataset, scene_type: im.scene_type, file: im.file,
        orig_size: [meta.width, meta.height],
        view1: v1, view2: v2, view3: v3,
      };
      done += 1;
      console.log(`  [E20a] ${done}/${images.length} ${im.id} v1=${v1.tiles.reduce((s,t)=>s+t.items.length,0)} (${v1.parallel_ms}ms, lp=${v1.loop_tiles}) v2=${v2.tiles.reduce((s,t)=>s+t.items.length,0)} v3=${v3.tiles.reduce((s,t)=>s+t.items.length,0)}`);
    }
  }
  await Promise.all([worker(), worker()]);

  const out = {
    locked_sha256: LOCK_SHA, provider: PROVIDER.provider, model: PROVIDER.model,
    image_count: images.length, results,
  };
  const outPath = path.join(OUT_DIR, 'e20a_raw.json');
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`Saved ${outPath}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
