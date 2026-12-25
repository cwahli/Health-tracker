#!/usr/bin/env node
/**
 * E18 — Scene-Agnostic Baseline: full-res overlapping tiles -> identify-only
 * (no boxes, no macros, food/drink items only) via deepseek-v4.1-flash-1214
 * on Vercel AI Gateway, merge + dedupe per image.
 *
 * Runs on all 26 locked v2.6 frames (shelf=14, fridge=11, empty=FRG_11)
 * plus the 4 existing menu stills (183 GT dishes).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, WT, IMAGES_DIR, sharp, call1214, parseJsonObject, norm, buildGt, providerConfig,
} from '../e15_e16a/e15_lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = __dirname;
const TILE_DIR = '/var/tmp/e18_tiles';
const CONCURRENCY = Math.max(1, Number(process.env.E18_CONCURRENCY || '4'));

process.env.BENCH_PROVIDER = process.env.BENCH_PROVIDER || 'vercel';
const PROVIDER = providerConfig();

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
    // 3 overlapping horizontal strips (~45% height each, ~20% overlap between neighbours)
    const sh = Math.round(height * 0.45);
    const maxTop = Math.max(0, height - sh);
    const tops = [0, Math.round(maxTop / 2), maxTop];
    return tops.map((top, i) => ({
      id: `strip${i + 1}`, left: 0, top, width, height: sh,
    }));
  }
  // 2x2 overlapping tiles (~58% width/height each, ~16% overlap)
  const tw = Math.round(width * 0.58);
  const th = Math.round(height * 0.58);
  const maxL = Math.max(0, width - tw);
  const maxT = Math.max(0, height - th);
  return [
    { id: 't11', left: 0, top: 0, width: tw, height: th },
    { id: 't12', left: maxL, top: 0, width: tw, height: th },
    { id: 't21', left: 0, top: maxT, width: tw, height: th },
    { id: 't22', left: maxL, top: maxT, width: tw, height: th },
  ];
}

function tokens(s) {
  return new Set(norm(s).split(' ').filter((w) => w.length >= 2));
}
function jaccard(a, b) {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const w of ta) if (tb.has(w)) hit += 1;
  return hit / (ta.size + tb.size - hit);
}

function dedupeItems(rawItems) {
  const kept = [];
  for (const item of rawItems) {
    const clean = String(item || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 2) continue;
    const cn = norm(clean);
    if (!cn) continue;
    const idx = kept.findIndex((k) => {
      const kn = norm(k);
      return kn === cn || jaccard(k, clean) >= 0.65;
    });
    if (idx < 0) {
      kept.push(clean);
    } else if (clean.length > kept[idx].length) {
      // keep the more specific phrasing
      kept[idx] = clean;
    }
  }
  return kept;
}

function sceneTypeForFrame(im) {
  if (im.image_id === 'FRG_11' || im.density_class === 'empty_0') return 'empty';
  if (String(im.environment || '').startsWith('supermarket')) return 'shelf';
  return 'fridge';
}

function parseList(raw) {
  const obj = parseJsonObject(raw);
  const arr = Array.isArray(obj.items) ? obj.items : [];
  return arr.map((x) => {
    if (typeof x === 'string') return x;
    return String(x?.name ?? x?.label ?? x?.dish ?? x?.food_name ?? '').trim();
  }).filter(Boolean);
}

async function main() {
  fs.mkdirSync(TILE_DIR, { recursive: true });
  const { manifest } = buildGt();

  const targets = [];
  for (const im of manifest.images) {
    targets.push({
      id: im.image_id,
      scene_type: sceneTypeForFrame(im),
      environment: im.environment,
      file: path.join(IMAGES_DIR, im.image_filename),
      source_rel: `images/${im.image_filename}`,
    });
  }
  const menuFiles = [
    ['MENU_S3_P1', 'golden/meal/Meal_03_compare/set3_restaurant_menu_page1.jpg'],
    ['MENU_S3_P2', 'golden/meal/Meal_03_compare/set3_restaurant_menu_page2.jpg'],
    ['MENU_S4_BEV', 'golden/meal/Meal_03_compare/set4_juice_and_beverage_list.jpg'],
    ['MENU_S5_BANNER', 'golden/meal/Meal_03_compare/set5_restaurant_banner_menu.jpg'],
  ];
  for (const [id, rel] of menuFiles) {
    targets.push({
      id,
      scene_type: 'menu',
      environment: 'restaurant_menu',
      file: path.join(WT, rel),
      source_rel: rel,
    });
  }

  // Cut all tiles first
  const tileJobs = [];
  const byTarget = {};
  for (const t of targets) {
    const meta = await sharp(t.file).metadata();
    const plan = tilePlan(meta.width, meta.height);
    byTarget[t.id] = {
      id: t.id, scene_type: t.scene_type, environment: t.environment, source_rel: t.source_rel,
      orig_size: [meta.width, meta.height], tile_count: plan.length, tiles: [], raw_items: [], merged_items: [],
    };
    for (const p of plan) {
      const tilePath = path.join(TILE_DIR, `${t.id}_${p.id}.jpg`);
      await sharp(t.file)
        .extract({ left: p.left, top: p.top, width: p.width, height: p.height })
        .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toFile(tilePath);
      tileJobs.push({ targetId: t.id, scene_type: t.scene_type, tileId: p.id, tilePath });
    }
  }
  console.log(`E18 prepared ${tileJobs.length} tiles across ${targets.length} images (provider=${PROVIDER.provider}, model=${PROVIDER.model})`);

  // 1 warm-up call discarded
  const warmB64 = fs.readFileSync(tileJobs[0].tilePath).toString('base64');
  await call1214({ system: UNIVERSAL_SYSTEM, user: UNIVERSAL_USER, imageB64: warmB64, maxTokens: 4096, timeoutMs: 45000 });
  console.log('E18 warm-up complete (discarded)');

  // Run all tiles with bounded concurrency
  const t0 = Date.now();
  let idx = 0;
  const results = [];
  async function worker() {
    while (idx < tileJobs.length) {
      const my = idx++;
      const job = tileJobs[my];
      const b64 = fs.readFileSync(job.tilePath).toString('base64');
      let r, items = [], validJson = false, errMsg = null;
      try {
        r = await call1214({ system: UNIVERSAL_SYSTEM, user: UNIVERSAL_USER, imageB64: b64, maxTokens: 4096, timeoutMs: 45000 });
        items = parseList(r.raw);
        validJson = true;
      } catch (e) {
        errMsg = String(e.message || e).slice(0, 240);
      }
      const rec = {
        targetId: job.targetId, scene_type: job.scene_type, tileId: job.tileId,
        provider: r?.provider || PROVIDER.provider, servedModel: r?.servedModel || null,
        latency_ms: r?.totalMs ?? null, ttft_ms: r?.ttftMs ?? null,
        output_tokens: r?.outputTokens ?? null, valid_json: validJson,
        error: errMsg, items, raw: r?.raw || '',
      };
      results[my] = rec;
      byTarget[job.targetId].tiles.push(rec);
      if ((my + 1) % 10 === 0 || my === tileJobs.length - 1) {
        console.log(`  [${my + 1}/${tileJobs.length}] ${job.targetId}/${job.tileId} items=${items.length} json=${validJson} lat=${rec.latency_ms}ms`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const wallMs = Date.now() - t0;

  // Merge + dedupe per target
  for (const t of targets) {
    const bt = byTarget[t.id];
    const allRaw = bt.tiles.flatMap((x) => x.items || []);
    bt.raw_items = allRaw;
    bt.merged_items = dedupeItems(allRaw);
    bt.frame_wall_ms = Math.max(...bt.tiles.map((x) => x.latency_ms || 0), 0);
    bt.frame_sum_ms = bt.tiles.reduce((s, x) => s + (x.latency_ms || 0), 0);
  }

  fs.writeFileSync(path.join(OUT_DIR, 'e18_raw.json'), JSON.stringify({
    locked_sha256: LOCK_SHA,
    provider: PROVIDER.provider,
    model: PROVIDER.model,
    concurrency: CONCURRENCY,
    tile_spec: 'portrait: 3 horizontal strips (45% H, ~20% overlap, 1024px q85); landscape: 2x2 tiles (58%, ~16% overlap, 1024px q85)',
    wall_ms: wallMs,
    total_images: targets.length,
    total_tiles: tileJobs.length,
    by_target: byTarget,
    results,
  }, null, 2));
  console.log(`E18 done: ${tileJobs.length} tiles / ${targets.length} images in ${wallMs}ms`);
}

main().catch((e) => { console.error(e); process.exit(1); });
