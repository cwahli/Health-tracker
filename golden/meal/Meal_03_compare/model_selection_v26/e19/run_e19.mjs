#!/usr/bin/env node
/**
 * E19 — Universal vs Routed Benchmark (Primitives Runner).
 * Runs shared primitives ONCE per image via Vercel deepseek-v4.1-flash-1214
 * with v0.1 fixes (Unicode normU/dedupeItemsU + streaming loop guard).
 * Accepts optional --manifest <path> for future v2.7 rerun.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, sharp, iou, median, pct, r4, providerConfig,
  ANTI_LOOP_RULE, dedupeItemsU, call1214Guarded, loadDataset,
} from './e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const GRID_DIR = '/var/tmp/e19_grids';
const TILE_DIR = '/var/tmp/e19_tiles';
const DET_V26_PATH = path.resolve(OUT_DIR, '../e16c/det_raw_yolo11n_all26_c005.json');
const DET_EXTRA_PATH = path.join(OUT_DIR, 'det_yolo11n_extra14.json');

process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();
const CONCURRENCY = Math.max(1, Number(process.env.E19_CONCURRENCY || '4'));

const argIdx = process.argv.indexOf('--manifest');
const MANIFEST_ARG = argIdx >= 0 ? process.argv[argIdx + 1] : null;
const OUT_FILE = process.env.E19_OUT || path.join(OUT_DIR, 'e19_primitives_raw.json');

// Prompts (with ANTI_LOOP_RULE appended to list prompts)
const ROUTER_SYSTEM = [
  'You are a fast scene classifier for a food-identification camera.',
  'Classify the image into EXACTLY ONE scene_type:',
  '- "shelf": supermarket/grocery store aisle, chiller, or glass-door freezer with retail packaged goods',
  '- "fridge": home refrigerator or home freezer interior',
  '- "menu": printed restaurant/cafe/takeaway menu board, laminated sheet, or beverage list (mainly text rows)',
  '- "brochure": printed grocery promo flyer, catalog, or discount leaflet',
  '- "table": dining table / tray / counter with plated dishes, bowls, or drinks to eat',
  '- "poster": outdoor/street/storefront food banner, wall poster, or food-court sign',
  '- "empty": no edible food or beverage clearly visible (empty shelf/fridge, non-food bay, bare table)',
  'Return ONLY valid JSON: {"scene_type":"<one of the 7>","has_food":<true|false>,"confidence":<0..1>}.',
].join('\n');
const ROUTER_USER = 'Classify this image into one scene_type. Return ONLY {"scene_type":"...","has_food":true/false,"confidence":0.0}.';

const E18_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image tile.',
  'The tile may come from ANY scene: supermarket shelf, fridge/freezer, printed menu, brochure/flyer, restaurant table with dishes, or street poster.',
  'FOOD ONLY: exclude shelves, fridge walls, appliances, empty containers, utensils, hands, prices alone, logos without food, and non-food products.',
  'Be as specific as legible (brand + product/dish name when readable, otherwise clear food/dish type). Collapse identical adjacent facings into ONE entry.',
  'If no edible food or beverage is clearly visible, return {"items":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const E18_USER = 'List every distinct edible food or beverage item visible in this tile. Return ONLY valid JSON: {"items":["<name>", ...]}. NO bounding boxes, NO prices-only rows, NO macros.';

const ADAPTIVE_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image.',
  'Works on ANY food image (packaged goods, home fridge, printed text list/menu, plated meal, flyer, or outdoor poster). Do NOT assume or output a scene label.',
  'FOOD ONLY: exclude shelves, appliances, empty containers, utensils, hands, prices alone, section headers, addresses, and non-food products.',
  'Be as specific as legible (brand + product/dish name when readable, otherwise clear food/dish type). Collapse identical adjacent facings into ONE entry.',
  'If no edible food or beverage is clearly visible, return {"items":[],"dense_or_small_text":false,"confidence":0.95}.',
  'Also set "dense_or_small_text": true if any food labels or dish text are too small, crowded, blurry, or numerous (>12 items) to read confidently at this single view.',
  'Set "confidence": 0..1 reflecting your confidence that ALL visible edible items were read accurately without missing small/distant items.',
  ANTI_LOOP_RULE,
].join('\n');
const ADAPTIVE_USER = 'List every distinct edible food or beverage item. Return ONLY valid JSON: {"items":["<name>", ...],"dense_or_small_text":true/false,"confidence":0.0}.';

const MENU_SYSTEM = [
  'You are reading a printed restaurant/beverage menu or banner.',
  'List EVERY distinct dish or beverage name visible on the menu. Exclude section headers, addresses, phone numbers, and prices alone.',
  'If no menu dishes or drinks are visible, return {"items":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const MENU_USER = 'Read every dish and beverage item on this menu. Return ONLY valid JSON: {"items":["..."]}.';

const SHELF_GRID_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout identifying foods in numbered retail crop grids (Mode D).',
  'EVALUATION ONLY (NON-ADDITIVE): candidate choices only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
  'Read the bold cell index 1..9 shown in each grid cell and identify the food/product in that cell.',
  ANTI_LOOP_RULE,
].join('\n');
const SHELF_GRID_USER = 'RETAIL CROP GRID: a 3x3 grid of numbered crop cells (1..9). Some cells may be empty. Return ONLY valid JSON: {"items":[{"cell":<int 1..9>,"label":"<specific food product name>"}]}. Omit blank cells.';

// Frozen E16c filter params
const CONF_MIN = 0.15, MIN_AREA = 0.002, MAX_AREA = 0.45, NMS_IOU = 0.55, CAP_K = 30;
const areaFrac = (box) => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]) / 1e6;
function nmsBoxes(boxes, thr) {
  const sorted = [...boxes].sort((a, b) => b.conf - a.conf);
  const kept = [];
  for (const b of sorted) {
    if (kept.some((k) => iou(b.box_2d, k.box_2d) > thr)) continue;
    kept.push(b);
  }
  return kept;
}
function filterE16c(rawItems) {
  let list = (rawItems || []).filter((b) => b.conf >= CONF_MIN && areaFrac(b.box_2d) >= MIN_AREA && areaFrac(b.box_2d) <= MAX_AREA);
  list = nmsBoxes(list, NMS_IOU);
  list.sort((a, b) => (b.conf * (areaFrac(b.box_2d) ** 0.35)) - (a.conf * (areaFrac(a.box_2d) ** 0.35)));
  return list.slice(0, CAP_K);
}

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

async function buildGrid(framePath, meta, entries) {
  const CELL = 320, W = CELL * 3, H = CELL * 3;
  const composites = [];
  for (let k = 0; k < entries.length; k += 1) {
    const { box } = entries[k];
    const [y0, x0, y1, x1] = box.box_2d.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
    const left = Math.min(Math.round((x0 / 1000) * meta.width), meta.width - 2);
    const top = Math.min(Math.round((y0 / 1000) * meta.height), meta.height - 2);
    const width = Math.max(2, Math.min(meta.width - left, Math.round(((x1 - x0) / 1000) * meta.width)));
    const height = Math.max(2, Math.min(meta.height - top, Math.round(((y1 - y0) / 1000) * meta.height)));
    const crop = await sharp(framePath).extract({ left, top, width, height })
      .resize(CELL - 16, CELL - 16, { fit: 'contain', background: '#101010' }).toBuffer();
    const col = k % 3, row = Math.floor(k / 3);
    composites.push({ input: crop, left: col * CELL + 8, top: row * CELL + 8 });
    const badge = Buffer.from(
      `<svg width="${CELL}" height="${CELL}" xmlns="http://www.w3.org/2000/svg">` +
      `<rect x="4" y="4" width="44" height="44" rx="6" fill="#000" fill-opacity="0.82"/>` +
      `<text x="26" y="37" fill="#fff" font-size="32" font-weight="900" text-anchor="middle" font-family="Arial,sans-serif">${k + 1}</text>` +
      `<rect x="0" y="0" width="${CELL}" height="${CELL}" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="2"/></svg>`,
    );
    composites.push({ input: badge, left: col * CELL, top: row * CELL });
  }
  return sharp({ create: { width: W, height: H, channels: 3, background: '#101010' } })
    .composite(composites).jpeg({ quality: 85 }).toBuffer();
}

function parseItemStrings(parsed) {
  const arr = Array.isArray(parsed?.items) ? parsed.items : [];
  return arr.map((x) => {
    if (typeof x === 'string') return x.trim();
    return String(x?.label ?? x?.name ?? x?.dish ?? x?.food_name ?? '').trim();
  }).filter(Boolean);
}

async function runPool(tasks, fn, label) {
  const out = new Array(tasks.length);
  let idx = 0, done = 0;
  async function worker() {
    while (idx < tasks.length) {
      const my = idx++;
      out[my] = await fn(tasks[my], my);
      done += 1;
      if (done % 20 === 0 || done === tasks.length) {
        console.log(`  [${label}] ${done}/${tasks.length}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, tasks.length)) }, () => worker()));
  return out;
}

async function main() {
  fs.mkdirSync(GRID_DIR, { recursive: true });
  fs.mkdirSync(TILE_DIR, { recursive: true });
  const images = loadDataset({ manifestPath: MANIFEST_ARG });
  const byId = new Map(images.map((im) => [im.id, im]));
  console.log(`E19 loaded ${images.length} images (provider=${PROVIDER.provider}, model=${PROVIDER.model}, conc=${CONCURRENCY})`);

  // Load merged YOLO11n detections
  const detMap = new Map();
  for (const r of JSON.parse(fs.readFileSync(DET_V26_PATH, 'utf8')).results) detMap.set(r.frameId, r);
  if (fs.existsSync(DET_EXTRA_PATH)) {
    for (const r of JSON.parse(fs.readFileSync(DET_EXTRA_PATH, 'utf8')).results) detMap.set(r.frameId, r);
  }

  // Warm-up call discarded
  const warmBuf = await sharp(images[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: ROUTER_SYSTEM, user: ROUTER_USER, imageB64: warmBuf.toString('base64'), maxTokens: 64, timeoutMs: 25000, enableLoopGuard: false });
  console.log('Warm-up complete (discarded)');

  const tStart = Date.now();

  // 1) router_384 (all 40)
  const routerList = await runPool(images, async (im) => {
    const buf = await sharp(im.file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
    const r = await call1214Guarded({ system: ROUTER_SYSTEM, user: ROUTER_USER, imageB64: buf.toString('base64'), maxTokens: 128, timeoutMs: 30000, enableLoopGuard: false });
    const scenePred = String(r.parsed?.scene_type || 'error').toLowerCase().trim();
    const conf = Number.isFinite(Number(r.parsed?.confidence)) ? Number(r.parsed.confidence) : 0;
    return {
      id: im.id, expected: im.scene_type, predicted: scenePred,
      has_food: Boolean(r.parsed?.has_food), confidence: conf,
      correct: scenePred === im.scene_type,
      latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
      raw_valid_json: r.raw_valid_json, loop_detected: r.loop_detected,
      prompt_tokens: r.prompt_tokens, cached_tokens: r.cached_tokens, output_tokens: r.output_tokens,
      usage_exact: r.usage_exact, cost_usd: r.cost_usd, error: r.error,
    };
  }, 'router_384');

  // 2) e18_tiles (all 40)
  const tileJobs = [];
  const metaById = new Map();
  for (const im of images) {
    const meta = await sharp(im.file).metadata();
    metaById.set(im.id, meta);
    const plan = tilePlan(meta.width, meta.height);
    for (const t of plan) {
      const tb = await sharp(im.file).extract({ left: t.left, top: t.top, width: t.width, height: t.height })
        .resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
      const tp = path.join(TILE_DIR, `${im.id}_${t.id}.jpg`);
      fs.writeFileSync(tp, tb);
      tileJobs.push({ id: im.id, tile_id: t.id, path: tp });
    }
  }
  console.log(`Built ${tileJobs.length} E18 tiles`);
  const tileRes = await runPool(tileJobs, async (j) => {
    const b64 = fs.readFileSync(j.path).toString('base64');
    const r = await call1214Guarded({ system: E18_SYSTEM, user: E18_USER, imageB64: b64, maxTokens: 1536, timeoutMs: 45000 });
    const items = parseItemStrings(r.parsed);
    return {
      id: j.id, tile_id: j.tile_id, latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
      raw_valid_json: r.raw_valid_json, truncated: r.truncated,
      loop_detected: r.loop_detected, loop_reason: r.loop_reason,
      recovered_from_loop: r.recovered_from_loop,
      prompt_tokens: r.prompt_tokens, cached_tokens: r.cached_tokens, output_tokens: r.output_tokens,
      usage_exact: r.usage_exact, cost_usd: r.cost_usd, error: r.error,
      items,
    };
  }, 'e18_tiles');

  const e18ById = {};
  for (const im of images) {
    const ts = tileRes.filter((x) => x.id === im.id);
    const rawItems = ts.flatMap((x) => x.items);
    e18ById[im.id] = {
      tile_count: ts.length,
      parallel_ms: Math.max(...ts.map((x) => x.latency_ms || 0)),
      sum_ms: ts.reduce((s, x) => s + (x.latency_ms || 0), 0),
      cost_usd: Number(ts.reduce((s, x) => s + (x.cost_usd || 0), 0).toFixed(7)),
      any_invalid: ts.some((x) => !x.raw_valid_json),
      any_loop: ts.some((x) => x.loop_detected),
      invalid_tiles: ts.filter((x) => !x.raw_valid_json).length,
      loop_tiles: ts.filter((x) => x.loop_detected).length,
      merged_items: dedupeItemsU(rawItems),
      raw_item_count: rawItems.length,
      tiles: ts,
    };
  }

  // 3) adaptive_p1 (all 40, NO scene label)
  const adaptiveList = await runPool(images, async (im) => {
    const buf = await sharp(im.file).resize({ width: 1280, height: 1280, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
    const r = await call1214Guarded({ system: ADAPTIVE_SYSTEM, user: ADAPTIVE_USER, imageB64: buf.toString('base64'), maxTokens: 2560, timeoutMs: 45000 });
    const items = dedupeItemsU(parseItemStrings(r.parsed));
    const denseFlag = r.parsed?.dense_or_small_text === true;
    const conf = Number.isFinite(Number(r.parsed?.confidence)) ? Number(r.parsed.confidence) : 0;
    return {
      id: im.id, scene_type: im.scene_type, latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
      raw_valid_json: r.raw_valid_json, truncated: r.truncated,
      loop_detected: r.loop_detected, loop_reason: r.loop_reason,
      recovered_from_loop: r.recovered_from_loop,
      dense_or_small_text: denseFlag, confidence: conf,
      prompt_tokens: r.prompt_tokens, cached_tokens: r.cached_tokens, output_tokens: r.output_tokens,
      usage_exact: r.usage_exact, cost_usd: r.cost_usd, error: r.error,
      items,
    };
  }, 'adaptive_p1');

  // 4) spec_menu_1p (menus + posters + wrong-route: 14 shelf + 11 fridge + FRG_11 = 32)
  const menuTargets = images.filter((im) =>
    im.scene_type === 'menu' || im.scene_type === 'poster' || im.dataset === 'v26'
  );
  const menuList = await runPool(menuTargets, async (im) => {
    const buf = await sharp(im.file).resize({ width: 1280, height: 1280, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
    const r = await call1214Guarded({ system: MENU_SYSTEM, user: MENU_USER, imageB64: buf.toString('base64'), maxTokens: 2560, timeoutMs: 45000 });
    const items = dedupeItemsU(parseItemStrings(r.parsed));
    return {
      id: im.id, scene_type: im.scene_type, latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
      raw_valid_json: r.raw_valid_json, truncated: r.truncated,
      loop_detected: r.loop_detected, loop_reason: r.loop_reason,
      recovered_from_loop: r.recovered_from_loop,
      prompt_tokens: r.prompt_tokens, cached_tokens: r.cached_tokens, output_tokens: r.output_tokens,
      usage_exact: r.usage_exact, cost_usd: r.cost_usd, error: r.error,
      items,
    };
  }, 'spec_menu_1p');

  // 5) spec_shelf_e16c (all 17 shelves + FRG_11 + 11 fridge + 4 menu = 33)
  const shelfTargets = images.filter((im) =>
    im.scene_type === 'shelf' || im.scene_type === 'empty' || im.scene_type === 'fridge' && im.dataset === 'v26' || im.scene_type === 'menu'
  );
  const gridJobs = [];
  const shelfMeta = {};
  for (const im of shelfTargets) {
    const det = detMap.get(im.id);
    if (!det) { console.warn(`Missing YOLO det for ${im.id}`); continue; }
    const kept = filterE16c(det.items);
    const meta = metaById.get(im.id);
    shelfMeta[im.id] = {
      yolo_ms: det.timing.total_ms,
      raw_boxes: det.items.length,
      kept_boxes: kept.length,
      grid_count: Math.ceil(kept.length / 9),
      cells: [],
    };
    for (let s = 0; s < kept.length; s += 9) {
      const slice = kept.slice(s, s + 9).map((box, k) => ({ box, box_id: `${im.id}_b${s + k}`, cell: k + 1 }));
      const buf = await buildGrid(im.file, meta, slice);
      const gridId = `${im.id}_g${Math.floor(s / 9) + 1}`;
      const gp = path.join(GRID_DIR, `${gridId}.jpg`);
      fs.writeFileSync(gp, buf);
      gridJobs.push({ id: im.id, gridId, path: gp, cells: slice.map((c) => ({ cell: c.cell, box_id: c.box_id, box_2d: c.box.box_2d, conf: c.box.conf })) });
    }
  }
  console.log(`Built ${gridJobs.length} E16c grids across ${shelfTargets.length} targets`);
  const gridRes = await runPool(gridJobs, async (j) => {
    const b64 = fs.readFileSync(j.path).toString('base64');
    const r = await call1214Guarded({ system: SHELF_GRID_SYSTEM, user: SHELF_GRID_USER, imageB64: b64, maxTokens: 1536, timeoutMs: 45000, enableLoopGuard: false });
    const rawItems = Array.isArray(r.parsed?.items) ? r.parsed.items : [];
    const byCell = {};
    for (const it of rawItems) {
      const cell = Number(it?.cell ?? it?.index);
      const label = String(it?.label ?? it?.name ?? '').trim();
      if (Number.isFinite(cell) && label && !(cell in byCell)) byCell[cell] = label;
    }
    return {
      id: j.id, gridId: j.gridId, cells: j.cells,
      latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
      raw_valid_json: r.raw_valid_json, truncated: r.truncated,
      loop_detected: r.loop_detected, loop_reason: r.loop_reason,
      recovered_from_loop: r.recovered_from_loop,
      prompt_tokens: r.prompt_tokens, cached_tokens: r.cached_tokens, output_tokens: r.output_tokens,
      usage_exact: r.usage_exact, cost_usd: r.cost_usd, error: r.error,
      by_cell: byCell,
    };
  }, 'spec_shelf_e16c');

  const shelfById = {};
  for (const im of shelfTargets) {
    const m = shelfMeta[im.id];
    const gs = gridRes.filter((x) => x.id === im.id);
    const labelsByBox = {};
    const rawLabels = [];
    for (const g of gs) {
      for (const c of g.cells) {
        const lbl = g.by_cell[c.cell] || '';
        labelsByBox[c.box_id] = { label: lbl, conf: c.conf, box_2d: c.box_2d };
        if (lbl) rawLabels.push(lbl);
      }
    }
    const maxGridMs = gs.length ? Math.max(...gs.map((x) => x.latency_ms || 0)) : 0;
    shelfById[im.id] = {
      yolo_ms: m.yolo_ms,
      raw_boxes: m.raw_boxes,
      kept_boxes: m.kept_boxes,
      grid_count: gs.length,
      parallel_ms: Math.round(m.yolo_ms + maxGridMs),
      sum_ms: Math.round(m.yolo_ms + gs.reduce((s, x) => s + (x.latency_ms || 0), 0)),
      cost_usd: Number(gs.reduce((s, x) => s + (x.cost_usd || 0), 0).toFixed(7)),
      any_invalid: gs.some((x) => !x.raw_valid_json),
      any_loop: gs.some((x) => x.loop_detected),
      invalid_grids: gs.filter((x) => !x.raw_valid_json).length,
      loop_grids: gs.filter((x) => x.loop_detected).length,
      merged_items: dedupeItemsU(rawLabels),
      raw_item_count: rawLabels.length,
      labels_by_box: labelsByBox,
      grids: gs,
    };
  }

  const wallMs = Date.now() - tStart;
  const out = {
    locked_sha256: MANIFEST_ARG ? null : LOCK_SHA,
    provider: PROVIDER.provider,
    model: PROVIDER.model,
    concurrency: CONCURRENCY,
    wall_ms: wallMs,
    image_count: images.length,
    images,
    router_384: Object.fromEntries(routerList.map((x) => [x.id, x])),
    e18_tiles: e18ById,
    adaptive_p1: Object.fromEntries(adaptiveList.map((x) => [x.id, x])),
    spec_menu_1p: Object.fromEntries(menuList.map((x) => [x.id, x])),
    spec_shelf_e16c: shelfById,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(`\nE19 primitives complete in ${(wallMs / 1000).toFixed(1)}s -> ${OUT_FILE}`);
  console.log(`  router correct: ${routerList.filter((x) => x.correct).length}/${routerList.length}`);
  console.log(`  e18 loops: ${tileRes.filter((x) => x.loop_detected).length}/${tileRes.length} tiles, invalid: ${tileRes.filter((x) => !x.raw_valid_json).length}/${tileRes.length}`);
  console.log(`  adaptive loops: ${adaptiveList.filter((x) => x.loop_detected).length}/${adaptiveList.length}, invalid: ${adaptiveList.filter((x) => !x.raw_valid_json).length}/${adaptiveList.length}`);
  console.log(`  menu loops: ${menuList.filter((x) => x.loop_detected).length}/${menuList.length}, invalid: ${menuList.filter((x) => !x.raw_valid_json).length}/${menuList.length}`);
  console.log(`  shelf loops: ${gridRes.filter((x) => x.loop_detected).length}/${gridRes.length} grids, invalid: ${gridRes.filter((x) => !x.raw_valid_json).length}/${gridRes.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
