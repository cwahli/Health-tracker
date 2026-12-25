#!/usr/bin/env node
/**
 * Evaluate /var/tmp/v27_online_candidates/poster_01.jpg through:
 * 1) Menu single-pass 1280px (maxTokens 4096 = frozen v0, plus 8192 check if truncated)
 * 2) E18 overlapping tiles (2x2 @ 1024px, maxTokens 4096)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sharp, call1214, parseJsonObject, norm, providerConfig } from '../e15_e16a/e15_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const IMG = '/var/tmp/v27_online_candidates/poster_01.jpg';
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

const MENU_SYSTEM = [
  'You are reading a printed restaurant/beverage menu or banner.',
  'List EVERY distinct dish or beverage name visible on the menu. Exclude section headers, addresses, phone numbers, and prices alone.',
  'Return ONLY valid JSON: {"items":["<dish or drink name>", ...]}.',
].join('\n');
const MENU_USER = 'Read every dish and beverage item on this menu. Return {"items":["..."]}.';

const UNIVERSAL_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image tile.',
  'The tile may come from ANY scene: supermarket shelf, fridge/freezer, printed menu, brochure/flyer, restaurant table with dishes, or street poster.',
  'FOOD ONLY: exclude shelves, fridge walls, appliances, empty containers, utensils, hands, prices alone, logos without food, and non-food products.',
  'Be as specific as legible (brand + product/dish name when readable, otherwise clear food/dish type). Collapse identical adjacent facings into ONE entry.',
  'If no edible food or beverage is clearly visible, return {"items":[]}.',
].join('\n');
const UNIVERSAL_USER = [
  'List every distinct edible food or beverage item visible in this tile.',
  'Return ONLY valid JSON: {"items":["<specific food/product/dish name>", ...]}.',
  'NO bounding boxes, NO prices-only rows, NO macros, NO commentary.',
].join('\n');

function tilePlan(width, height) {
  if (height > width) {
    const sh = Math.round(height * 0.45);
    const maxTop = Math.max(0, height - sh);
    return [0, Math.round(maxTop / 2), maxTop].map((top, i) => ({ id: `strip${i + 1}`, left: 0, top, width, height: sh }));
  }
  const tw = Math.round(width * 0.58), th = Math.round(height * 0.58);
  const maxL = Math.max(0, width - tw), maxT = Math.max(0, height - th);
  return [
    { id: 't11', left: 0, top: 0, width: tw, height: th },
    { id: 't12', left: maxL, top: 0, width: tw, height: th },
    { id: 't21', left: 0, top: maxT, width: tw, height: th },
    { id: 't22', left: maxL, top: maxT, width: tw, height: th },
  ];
}
function tokens(s) { return new Set(norm(s).split(' ').filter((w) => w.length >= 2)); }
function jaccard(a, b) {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let hit = 0; for (const w of ta) if (tb.has(w)) hit += 1;
  return hit / (ta.size + tb.size - hit);
}
function dedupe(arr) {
  const kept = [];
  for (const x of arr) {
    const c = String(x || '').replace(/\s+/g, ' ').trim();
    if (!c || c.length < 2) continue;
    const idx = kept.findIndex((k) => norm(k) === norm(c) || jaccard(k, c) >= 0.65);
    if (idx < 0) kept.push(c);
    else if (c.length > kept[idx].length) kept[idx] = c;
  }
  return kept;
}
function parseList(raw) {
  const obj = parseJsonObject(raw);
  const arr = Array.isArray(obj.items) ? obj.items : [];
  return arr.map((x) => typeof x === 'string' ? x : String(x?.name ?? x?.label ?? x?.dish ?? '').trim()).filter(Boolean);
}

async function runSingle(buf, maxTokens) {
  try {
    const r = await call1214({ system: MENU_SYSTEM, user: MENU_USER, imageB64: buf.toString('base64'), maxTokens, timeoutMs: 60000 });
    let items = [], valid = false, err = null;
    try { items = parseList(r.raw); valid = true; } catch (e) { err = String(e.message || e); }
    return { max_tokens: maxTokens, valid_json: valid, error: err, latency_ms: r.totalMs, ttft_ms: r.ttftMs, output_tokens: r.outputTokens, count: items.length, items, raw_head: valid ? undefined : r.raw.slice(0, 300), raw_tail: valid ? undefined : r.raw.slice(-300) };
  } catch (e) {
    return { max_tokens: maxTokens, valid_json: false, error: String(e.message || e), count: 0, items: [] };
  }
}

async function main() {
  const meta = await sharp(IMG).metadata();
  console.log(`poster_01.jpg dims=${meta.width}x${meta.height}`);

  // Warm-up tiny check? skip, just run single-pass 4096 (frozen menu route)
  const spBuf = await sharp(IMG).resize({ width: 1280, height: 1280, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
  const sp4096 = await runSingle(spBuf, 4096);
  console.log(`single-pass 4096: valid=${sp4096.valid_json} items=${sp4096.count} lat=${sp4096.latency_ms}ms tok=${sp4096.output_tokens} err=${sp4096.error || 'none'}`);

  // E18 tiled (2x2 @ 1024px)
  const plan = tilePlan(meta.width, meta.height);
  const tileResults = await Promise.all(plan.map(async (t) => {
    const tb = await sharp(IMG).extract({ left: t.left, top: t.top, width: t.width, height: t.height })
      .resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
    try {
      const tr = await call1214({ system: UNIVERSAL_SYSTEM, user: UNIVERSAL_USER, imageB64: tb.toString('base64'), maxTokens: 4096, timeoutMs: 45000 });
      let items = [], valid = false, err = null;
      try { items = parseList(tr.raw); valid = true; } catch (e) { err = String(e.message || e); }
      console.log(`tile ${t.id}: valid=${valid} items=${items.length} lat=${tr.totalMs}ms tok=${tr.outputTokens} err=${err || 'none'}`);
      return { tile_id: t.id, valid_json: valid, error: err, latency_ms: tr.totalMs, ttft_ms: tr.ttftMs, output_tokens: tr.outputTokens, count: items.length, items, raw_head: valid ? undefined : tr.raw.slice(0, 200), raw_tail: valid ? undefined : tr.raw.slice(-200) };
    } catch (e) {
      return { tile_id: t.id, valid_json: false, error: String(e.message || e), count: 0, items: [] };
    }
  }));
  const allRaw = tileResults.flatMap((t) => t.items || []);
  const merged = dedupe(allRaw);
  const out = {
    image: IMG,
    dimensions: { width: meta.width, height: meta.height },
    provider: PROVIDER.provider,
    model: PROVIDER.model,
    menu_single_pass_1280_4096: sp4096,
    e18_tiled: {
      tile_count: plan.length,
      valid_tiles: tileResults.filter((x) => x.valid_json).length,
      parallel_est_ms: Math.max(...tileResults.map((x) => x.latency_ms || 0)),
      sum_ms: tileResults.reduce((s, x) => s + (x.latency_ms || 0), 0),
      merged_count: merged.length,
      merged_items: merged,
      tiles: tileResults,
    },
  };
  fs.writeFileSync(path.join(OUT_DIR, 'poster01_eval.json'), JSON.stringify(out, null, 2));
  console.log(`E18 tiled: ${out.e18_tiled.valid_tiles}/4 valid, merged=${merged.length} items, parallel=${out.e18_tiled.parallel_est_ms}ms`);
  console.log('E18 items:', JSON.stringify(merged));
}
main().catch((e) => { console.error(e); process.exit(1); });
