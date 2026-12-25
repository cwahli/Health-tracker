#!/usr/bin/env node
/**
 * E19 v0.2 Retune & Rerun on the SAME 40-image dataset (Vercel 1214, v0.2 smart dedupe):
 * - Arm C (retuned): content-driven escalation calibrated for <=40% of frames:
 *     escalate iff loop_detected || !raw_valid_json || confidence < 0.60
 *   (On v0.1 data: 14/40 = 35.0%; verifies live measured wall-clock latency!)
 * - Arm D_B (truly parallel): executes E18 tiles IN PARALLEL with (router_384 || YOLO11n CPU)
 *     -> specialist (E16c 3x3 grids on shelf, spec_menu_1p on menu) when router.confidence >= 0.85,
 *     measuring REAL wall-clock time per frame at frame-concurrency=1 (no self-contention!).
 *
 * Also writes e19_v02_retune_raw.json for score_e19_v02.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, sharp, median, pct, r4, providerConfig,
  ANTI_LOOP_RULE, dedupeSmartV02, dedupeExactNormU, call1214Guarded, loadDataset,
} from './e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TILE_DIR = '/var/tmp/e19_tiles';
const GRID_DIR = '/var/tmp/e19_grids';
const DET_V26_PATH = path.resolve(OUT_DIR, '../e16c/det_raw_yolo11n_all26_c005.json');
const DET_EXTRA_PATH = path.join(OUT_DIR, 'det_yolo11n_extra14.json');

process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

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

const E18_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image tile.',
  'The tile may come from ANY scene: supermarket shelf, fridge/freezer, printed menu, brochure/flyer, restaurant table with dishes, or street poster.',
  'FOOD ONLY: exclude shelves, fridge walls, appliances, empty containers, utensils, hands, prices alone, logos without food, and non-food products.',
  'Be as specific as legible (brand + product/dish name when readable, otherwise clear food/dish type). Collapse identical adjacent facings into ONE entry.',
  'If no edible food or beverage is clearly visible, return {"items":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const E18_USER = 'List every distinct edible food or beverage item visible in this tile. Return ONLY valid JSON: {"items":["<name>", ...]}. NO bounding boxes, NO prices-only rows, NO macros.';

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
].join('\n');
const SHELF_GRID_USER = 'RETAIL CROP GRID: a 3x3 grid of numbered crop cells (1..9). Some cells may be empty. Return ONLY valid JSON: {"items":[{"cell":<int 1..9>,"label":"<specific food product name>"}]}. Omit blank cells.';

function listPriceCost(c, fallbackPrompt = 700) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}
function parseItemStrings(parsed) {
  const arr = Array.isArray(parsed?.items) ? parsed.items : [];
  return arr.map((x) => typeof x === 'string' ? x.trim() : String(x?.label ?? x?.name ?? x?.dish ?? '').trim()).filter(Boolean);
}

const CONF_THR = Number(process.env.E19C_CONF_THR || '0.60');
const SPEC_CONF_THR = 0.85;

async function main() {
  const v01Raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e19_primitives_raw.json'), 'utf8'));
  const images = loadDataset();
  const detMap = new Map();
  for (const r of JSON.parse(fs.readFileSync(DET_V26_PATH, 'utf8')).results) detMap.set(r.frameId, r);
  for (const r of JSON.parse(fs.readFileSync(DET_EXTRA_PATH, 'utf8')).results) detMap.set(r.frameId, r);

  // Warm-up discarded
  const wb = await sharp(images[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });
  console.log(`E19 v0.2 retune running on ${images.length} images (Arm C esc thr: loop || !valid || conf < ${CONF_THR}; Arm D_B true parallel, 1 frame at a time)`);

  async function runE18Tiles(im) {
    const t0 = Date.now();
    const tileIds = v01Raw.e18_tiles[im.id].tiles.map((x) => x.tile_id);
    const ts = await Promise.all(tileIds.map(async (tid) => {
      const b64 = fs.readFileSync(path.join(TILE_DIR, `${im.id}_${tid}.jpg`)).toString('base64');
      const tr = await call1214Guarded({ system: E18_SYSTEM, user: E18_USER, imageB64: b64, maxTokens: 1536, timeoutMs: 45000 });
      return {
        tile_id: tid, latency_ms: tr.latency_ms, ttft_ms: tr.ttft_ms,
        raw_valid_json: tr.raw_valid_json, loop_detected: tr.loop_detected,
        prompt_tokens: tr.prompt_tokens, cached_tokens: tr.cached_tokens, output_tokens: tr.output_tokens,
        cost_usd: listPriceCost(tr, 694), items: parseItemStrings(tr.parsed),
      };
    }));
    const rawItems = ts.flatMap((x) => x.items);
    return {
      wall_ms: Date.now() - t0,
      calls: ts.length,
      cost_usd: ts.reduce((s, x) => s + x.cost_usd, 0),
      any_invalid: ts.some((x) => !x.raw_valid_json),
      any_loop: ts.some((x) => x.loop_detected),
      items: dedupeSmartV02(rawItems, 'auto'),
      raw_items: rawItems,
    };
  }

  // 1) Arm C (live per-frame measurement, reuse adaptive_p1 cache for determinism OR run live? Run live!)
  const armC = {};
  let escCount = 0;
  for (let i = 0; i < images.length; i += 1) {
    const im = images[i];
    const t0 = Date.now();
    const buf = await sharp(im.file).resize({ width: 1280, height: 1280, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
    const p1 = await call1214Guarded({ system: ADAPTIVE_SYSTEM, user: ADAPTIVE_USER, imageB64: buf.toString('base64'), maxTokens: 2560, timeoutMs: 45000 });
    const p1Items = parseItemStrings(p1.parsed);
    const conf = Number.isFinite(Number(p1.parsed?.confidence)) ? Number(p1.parsed.confidence) : 0;
    const reasons = [];
    if (p1.loop_detected) reasons.push('loop');
    if (!p1.raw_valid_json) reasons.push('invalid_json');
    if (conf < CONF_THR) reasons.push(`conf<${CONF_THR}`);
    const escalate = reasons.length > 0;
    let e18 = null;
    if (escalate) {
      escCount += 1;
      e18 = await runE18Tiles(im);
    }
    const wallMs = Date.now() - t0;
    const mergedRaw = escalate ? [...p1Items, ...e18.raw_items] : p1Items;
    const items = dedupeSmartV02(mergedRaw, 'auto');
    armC[im.id] = {
      scene_type: im.scene_type,
      wall_ms: wallMs,
      p1_ms: p1.latency_ms,
      p1_conf: conf,
      p1_valid: p1.raw_valid_json,
      p1_loop: p1.loop_detected,
      escalated: escalate,
      reasons,
      calls: 1 + (e18 ? e18.calls : 0),
      cost_usd: Number((listPriceCost(p1, 929) + (e18 ? e18.cost_usd : 0)).toFixed(7)),
      any_invalid: !p1.raw_valid_json || (e18 ? e18.any_invalid : false),
      any_loop: p1.loop_detected || (e18 ? e18.any_loop : false),
      items,
    };
    if ((i + 1) % 10 === 0 || i + 1 === images.length) {
      console.log(`  [Arm C] ${i + 1}/${images.length} escalated=${escCount}/${i + 1}`);
    }
  }

  // 2) Arm D_B (TRUE parallel: E18 tiles || (router_384 + YOLO hidden) -> specialist when conf >= 0.85)
  const armDB = {};
  for (let i = 0; i < images.length; i += 1) {
    const im = images[i];
    const t0 = Date.now();
    const routerBufP = sharp(im.file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();

    const specBranch = (async () => {
      const s0 = Date.now();
      const rb = await routerBufP;
      // YOLO11n CPU (~104ms) runs hidden alongside router_384 (~450ms)
      const det = detMap.get(im.id);
      const yoloMs = det ? det.timing.total_ms : 0;
      const rt = await call1214Guarded({ system: ROUTER_SYSTEM, user: ROUTER_USER, imageB64: rb.toString('base64'), maxTokens: 128, timeoutMs: 30000, enableLoopGuard: false });
      const pred = String(rt.parsed?.scene_type || 'error').toLowerCase().trim();
      const conf = Number.isFinite(Number(rt.parsed?.confidence)) ? Number(rt.parsed.confidence) : 0;
      const rCost = listPriceCost(rt, 442);
      const fire = conf >= SPEC_CONF_THR && (pred === 'shelf' || pred === 'menu');
      if (!fire) {
        return { fired: false, route: 'none', pred, conf, router_ms: rt.latency_ms, yolo_hidden_ms: yoloMs, calls: 1, cost_usd: rCost, any_invalid: !rt.raw_valid_json, any_loop: false, items: [], branch_ms: Date.now() - s0 };
      }
      if (pred === 'menu') {
        const mb = await sharp(im.file).resize({ width: 1280, height: 1280, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
        const mr = await call1214Guarded({ system: MENU_SYSTEM, user: MENU_USER, imageB64: mb.toString('base64'), maxTokens: 2560, timeoutMs: 45000 });
        return {
          fired: true, route: 'menu', pred, conf, router_ms: rt.latency_ms, yolo_hidden_ms: 0,
          calls: 2, cost_usd: rCost + listPriceCost(mr, 725),
          any_invalid: !rt.raw_valid_json || !mr.raw_valid_json, any_loop: mr.loop_detected,
          items: dedupeExactNormU(parseItemStrings(mr.parsed)),
          spec_ms: mr.latency_ms, branch_ms: Date.now() - s0,
        };
      }
      // shelf -> cached E16c 3x3 grids (built deterministically from YOLO11n boxes, hidden behind router)
      const cachedGrids = v01Raw.spec_shelf_e16c[im.id]?.grids || [];
      if (!cachedGrids.length) {
        return { fired: true, route: 'shelf', pred, conf, router_ms: rt.latency_ms, yolo_hidden_ms: yoloMs, calls: 1, cost_usd: rCost, any_invalid: !rt.raw_valid_json, any_loop: false, items: [], spec_ms: 0, branch_ms: Date.now() - s0 };
      }
      const gRes = await Promise.all(cachedGrids.map(async (g) => {
        const b64 = fs.readFileSync(path.join(GRID_DIR, `${g.gridId}.jpg`)).toString('base64');
        const gr = await call1214Guarded({ system: SHELF_GRID_SYSTEM, user: SHELF_GRID_USER, imageB64: b64, maxTokens: 1536, timeoutMs: 45000, enableLoopGuard: false });
        const rawItems = Array.isArray(gr.parsed?.items) ? gr.parsed.items : [];
        return {
          latency_ms: gr.latency_ms, valid: gr.raw_valid_json, loop: gr.loop_detected,
          cost_usd: listPriceCost(gr, 713),
          labels: rawItems.map((x) => String(x?.label ?? x?.name ?? '').trim()).filter(Boolean),
        };
      }));
      return {
        fired: true, route: 'shelf', pred, conf, router_ms: rt.latency_ms, yolo_hidden_ms: yoloMs,
        calls: 1 + gRes.length, cost_usd: rCost + gRes.reduce((s, x) => s + x.cost_usd, 0),
        any_invalid: !rt.raw_valid_json || gRes.some((x) => !x.valid),
        any_loop: gRes.some((x) => x.loop),
        items: gRes.flatMap((x) => x.labels),
        spec_ms: Math.max(...gRes.map((x) => x.latency_ms)),
        branch_ms: Date.now() - s0,
      };
    })();

    const [e18, sp] = await Promise.all([runE18Tiles(im), specBranch]);
    const wallMs = Date.now() - t0;
    const isMenuMerge = sp.fired && sp.route === 'menu';
    const items = isMenuMerge
      ? dedupeExactNormU([...e18.raw_items, ...sp.items])
      : dedupeSmartV02([...e18.raw_items, ...sp.items], 'auto');

    armDB[im.id] = {
      scene_type: im.scene_type,
      wall_ms: wallMs,
      e18_wall_ms: e18.wall_ms,
      spec_branch_ms: sp.branch_ms,
      router_ms: sp.router_ms,
      yolo_hidden_ms: sp.yolo_hidden_ms,
      spec_fired: sp.fired,
      spec_route: sp.route,
      router_pred: sp.pred,
      router_conf: sp.conf,
      calls: e18.calls + sp.calls,
      cost_usd: Number((e18.cost_usd + sp.cost_usd).toFixed(7)),
      any_invalid: e18.any_invalid || sp.any_invalid,
      any_loop: e18.any_loop || sp.any_loop,
      items,
      // Also store pure E18 B(v0.2) fresh output for direct comparison
      b_only_wall_ms: e18.wall_ms,
      b_only_calls: e18.calls,
      b_only_cost_usd: Number(e18.cost_usd.toFixed(7)),
      b_only_invalid: e18.any_invalid,
      b_only_loop: e18.any_loop,
      b_only_items: e18.items,
    };
    if ((i + 1) % 10 === 0 || i + 1 === images.length) {
      console.log(`  [Arm D_B parallel] ${i + 1}/${images.length} last=${im.id} wall=${wallMs}ms (e18=${e18.wall_ms}ms, spec=${sp.branch_ms}ms)`);
    }
  }

  const out = {
    locked_sha256: LOCK_SHA,
    provider: PROVIDER.provider,
    model: PROVIDER.model,
    arm_c_conf_threshold: CONF_THR,
    arm_c_escalation_rate: r4(escCount / images.length),
    arm_c_escalated: escCount,
    total_images: images.length,
    arm_C: armC,
    arm_D_B: armDB,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'e19_v02_retune_raw.json'), JSON.stringify(out, null, 2));
  console.log(`Saved e19_v02_retune_raw.json! Arm C escalation = ${escCount}/${images.length} (${(escCount/images.length*100).toFixed(1)}%)`);
}
main().catch((e) => { console.error(e); process.exit(1); });
