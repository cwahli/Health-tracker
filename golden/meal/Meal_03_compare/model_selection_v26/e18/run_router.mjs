#!/usr/bin/env node
/**
 * Cheap 384px scene-type router benchmark (Contract #934 / #974 multi-scene).
 * Classifies all 26 locked v2.6 frames + 4 menu stills + reusable golden/meal/
 * repo photos + curated v2.7 online candidates (shelf, fridge, menu, table,
 * poster, empty).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WT, IMAGES_DIR, sharp, call1214, parseJsonObject, buildGt, r4, median, pct, providerConfig } from '../e15_e16a/e15_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ONLINE_DIR = '/var/tmp/v27_online_candidates';
const CONCURRENCY = Math.max(1, Number(process.env.ROUTER_CONCURRENCY || '4'));

process.env.BENCH_PROVIDER = process.env.BENCH_PROVIDER || 'vercel';
const PROVIDER = providerConfig();

const SYSTEM = [
  'Classify this photo into EXACTLY ONE scene_type for food identification routing:',
  '- "shelf": supermarket/grocery store aisle, chilled/frozen display, retail packaged food shelves',
  '- "fridge": home refrigerator interior or home freezer drawer',
  '- "menu": printed restaurant menu, menu board, cafe beverage list, or hanging menu banner',
  '- "brochure": supermarket flyer, promotional food leaflet, weekly ad, or multi-item food brochure',
  '- "table": restaurant or dining table with plated dishes / served meal',
  '- "poster": large street poster, billboard, wall/window food advertisement',
  '- "empty": empty shelf/fridge/drawer or scene with no identifiable food/menu/poster',
  'Return ONLY valid JSON: {"scene_type":"shelf|fridge|menu|brochure|table|poster|empty","has_food":true|false,"confidence":0.0-1.0}.',
].join('\n');
const USER = 'Classify the scene_type of this image. JSON only.';

async function main() {
  const { manifest } = buildGt();
  const items = [];
  for (const im of manifest.images) {
    const expected = im.image_id === 'FRG_11' ? 'empty' : (String(im.environment || '').startsWith('supermarket') ? 'shelf' : 'fridge');
    items.push({ id: im.image_id, dataset: 'v26', expected, file: path.join(IMAGES_DIR, im.image_filename) });
  }
  const repoExtras = [
    ['MENU_S3_P1', 'menu_stills', 'menu', 'golden/meal/Meal_03_compare/set3_restaurant_menu_page1.jpg'],
    ['MENU_S3_P2', 'menu_stills', 'menu', 'golden/meal/Meal_03_compare/set3_restaurant_menu_page2.jpg'],
    ['MENU_S4_BEV', 'menu_stills', 'menu', 'golden/meal/Meal_03_compare/set4_juice_and_beverage_list.jpg'],
    ['MENU_S5_BANNER', 'menu_stills', 'menu', 'golden/meal/Meal_03_compare/set5_restaurant_banner_menu.jpg'],
    ['REPO_SHELF_SET1', 'repo_golden', 'shelf', 'golden/meal/Meal_03_compare/set1_saybread_bakery_shelf.jpg'],
    ['REPO_SHELF_SET6', 'repo_golden', 'shelf', 'golden/meal/Meal_03_compare/set6_supermarket_chip_aisle_shelf.jpg'],
    ['REPO_TABLE_GACOAN', 'repo_golden', 'table', 'golden/meal/Meal_04_log/06_menu_receipt_log/photos/06_indonesian_menu_page_1.jpg'],
    ['REPO_TABLE_STEAK1', 'repo_golden', 'table', 'golden/meal/Meal_02/09_steak_fish_chips_1.jpg'],
    ['REPO_TABLE_FISH2', 'repo_golden', 'table', 'golden/meal/Meal_02/09_steak_fish_chips_2.jpg'],
    ['REPO_TABLE_WRAP', 'repo_golden', 'table', 'golden/meal/Meal_02/01_yolk_panini_wrap.jpg'],
    ['REPO_TABLE_SOUP', 'repo_golden', 'table', 'golden/meal/Meal_01/photo_02.jpg'],
    ['REPO_TABLE_SNACKS', 'repo_golden', 'table', 'golden/meal/Meal_01/photo_03.jpg'],
  ];
  for (const [id, dataset, expected, rel] of repoExtras) {
    const fp = path.join(WT, rel);
    if (fs.existsSync(fp)) items.push({ id, dataset, expected, file: fp });
  }
  const srcPath = path.join(ONLINE_DIR, 'sources.json');
  if (fs.existsSync(srcPath)) {
    const srcs = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
    for (const s of srcs) {
      const fp = path.join(ONLINE_DIR, s.file);
      if (fs.existsSync(fp)) {
        items.push({ id: s.file.replace(/\.[^.]+$/, ''), dataset: 'v27_online', expected: s.scene_type, file: fp });
      }
    }
  }

  // Warm-up discarded
  const warmBuf = await sharp(items[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214({ system: SYSTEM, user: USER, imageB64: warmBuf.toString('base64'), maxTokens: 128, timeoutMs: 30000 });

  let idx = 0;
  const results = [];
  async function worker() {
    while (idx < items.length) {
      const my = idx++;
      const it = items[my];
      let pred = 'error', hasFood = null, conf = null, lat = null, ttft = null, err = null;
      try {
        const buf = await sharp(it.file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
        const r = await call1214({ system: SYSTEM, user: USER, imageB64: buf.toString('base64'), maxTokens: 128, timeoutMs: 30000 });
        const obj = parseJsonObject(r.raw);
        pred = String(obj.scene_type || '').toLowerCase().trim();
        hasFood = Boolean(obj.has_food);
        conf = Number(obj.confidence);
        lat = r.totalMs; ttft = r.ttftMs;
      } catch (e) {
        err = String(e.message || e).slice(0, 180);
      }
      results[my] = { ...it, predicted: pred, has_food: hasFood, confidence: conf, correct: pred === it.expected, latency_ms: lat, ttft_ms: ttft, error: err };
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  const byScene = {};
  const byDataset = {};
  for (const r of results) {
    const s = byScene[r.expected] ||= { total: 0, correct: 0, confusions: {} };
    s.total += 1; if (r.correct) s.correct += 1; else s.confusions[r.predicted] = (s.confusions[r.predicted] || 0) + 1;
    const d = byDataset[r.dataset] ||= { total: 0, correct: 0 };
    d.total += 1; if (r.correct) d.correct += 1;
  }
  for (const v of Object.values(byScene)) v.accuracy = r4(v.total ? v.correct / v.total : 0);
  for (const v of Object.values(byDataset)) v.accuracy = r4(v.total ? v.correct / v.total : 0);
  const lats = results.map((r) => r.latency_ms).filter((x) => Number.isFinite(x) && x > 0);
  const tts = results.map((r) => r.ttft_ms).filter((x) => Number.isFinite(x) && x > 0);
  const out = {
    provider: PROVIDER.provider, model: PROVIDER.model, resolution: 384,
    total_images: results.length,
    latency_ms: { p50: median(lats), p95: pct(lats, 0.95) },
    ttft_ms: { p50: median(tts), p95: pct(tts, 0.95) },
    by_dataset: byDataset,
    by_scene: byScene,
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'router_scores.json'), JSON.stringify(out, null, 2));
  console.log(JSON.stringify({ total: out.total_images, lat_p50: out.latency_ms.p50, lat_p95: out.latency_ms.p95, by_dataset: out.by_dataset, by_scene: out.by_scene }, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
