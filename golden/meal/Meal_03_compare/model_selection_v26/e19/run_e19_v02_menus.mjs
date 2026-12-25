#!/usr/bin/env node
/**
 * E19 v0.2 — Exact-normU dedupe rerun on 4 menus + poster_01 (Arms A, B, D_B).
 * Compares Before (E19 v0.1 Jaccard 0.65) vs After (E19 v0.2 exact-normU).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sharp, buildGt, r4, median, pct, providerConfig,
  ANTI_LOOP_RULE, ONLINE_DIR, dedupeExactNormU, dedupeSmartV02, isTextList,
  dishMatchU, call1214Guarded,
} from './e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TILE_DIR = '/var/tmp/e19_tiles';
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

const MENU_SYSTEM = [
  'You are reading a printed restaurant/beverage menu or banner.',
  'List EVERY distinct dish or beverage name visible on the menu. Exclude section headers, addresses, phone numbers, and prices alone.',
  'If no menu dishes or drinks are visible, return {"items":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const MENU_USER = 'Read every dish and beverage item on this menu. Return ONLY valid JSON: {"items":["..."]}.';

const E18_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image tile.',
  'The tile may come from ANY scene: supermarket shelf, fridge/freezer, printed menu, brochure/flyer, restaurant table with dishes, or street poster.',
  'FOOD ONLY: exclude shelves, fridge walls, appliances, empty containers, utensils, hands, prices alone, logos without food, and non-food products.',
  'Be as specific as legible (brand + product/dish name when readable, otherwise clear food/dish type). Collapse identical adjacent facings into ONE entry.',
  'If no edible food or beverage is clearly visible, return {"items":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const E18_USER = 'List every distinct edible food or beverage item visible in this tile. Return ONLY valid JSON: {"items":["<name>", ...]}. NO bounding boxes, NO prices-only rows, NO macros.';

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

const MENU_FILES = {
  MENU_S3_P1: 'set3_restaurant_menu_page1.jpg',
  MENU_S3_P2: 'set3_restaurant_menu_page2.jpg',
  MENU_S4_BEV: 'set4_juice_and_beverage_list.jpg',
  MENU_S5_BANNER: 'set5_restaurant_banner_menu.jpg',
};
const TARGETS = [
  ...Object.entries(MENU_FILES).map(([id, fn]) => ({ id, scene: 'menu', file: path.resolve(OUT_DIR, '../..', fn) })),
  { id: 'poster_01', scene: 'poster', file: path.join(ONLINE_DIR, 'poster_01.jpg') },
];

async function main() {
  const v01Raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e19_primitives_raw.json'), 'utf8'));
  const v01Scores = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'e19_scores.json'), 'utf8'));
  const { manifest } = buildGt();
  const menuItems = manifest.menu_group?.items || [];

  // Warm-up discarded
  const wb = await sharp(TARGETS[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const specMenu = {};
  const e18Tiles = {};

  for (const t of TARGETS) {
    // 1) spec_menu_1p (save raw pre-dedupe + exact-normU)
    const buf = await sharp(t.file).resize({ width: 1280, height: 1280, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
    const r = await call1214Guarded({ system: MENU_SYSTEM, user: MENU_USER, imageB64: buf.toString('base64'), maxTokens: 2560, timeoutMs: 45000 });
    const rawItems = parseItemStrings(r.parsed);
    const deduped = dedupeExactNormU(rawItems);
    specMenu[t.id] = {
      latency_ms: r.latency_ms, ttft_ms: r.ttft_ms,
      raw_valid_json: r.raw_valid_json, truncated: r.truncated,
      loop_detected: r.loop_detected, loop_reason: r.loop_reason,
      prompt_tokens: r.prompt_tokens, cached_tokens: r.cached_tokens, output_tokens: r.output_tokens,
      cost_usd: Number(listPriceCost(r, 725).toFixed(7)),
      raw_count: rawItems.length, raw_items: rawItems,
      items: deduped,
    };

    // 2) e18_tiles (reuse cached tile JPEGs, run in parallel per image)
    const tileIds = v01Raw.e18_tiles[t.id].tiles.map((x) => x.tile_id);
    const t0 = Date.now();
    const ts = await Promise.all(tileIds.map(async (tid) => {
      const tb64 = fs.readFileSync(path.join(TILE_DIR, `${t.id}_${tid}.jpg`)).toString('base64');
      const tr = await call1214Guarded({ system: E18_SYSTEM, user: E18_USER, imageB64: tb64, maxTokens: 1536, timeoutMs: 45000 });
      const items = parseItemStrings(tr.parsed);
      return {
        tile_id: tid, latency_ms: tr.latency_ms, ttft_ms: tr.ttft_ms,
        raw_valid_json: tr.raw_valid_json, truncated: tr.truncated,
        loop_detected: tr.loop_detected, loop_reason: tr.loop_reason,
        prompt_tokens: tr.prompt_tokens, cached_tokens: tr.cached_tokens, output_tokens: tr.output_tokens,
        cost_usd: Number(listPriceCost(tr, 694).toFixed(7)),
        items,
      };
    }));
    const rawAll = ts.flatMap((x) => x.items);
    const textMode = isTextList(rawAll);
    const merged = dedupeSmartV02(rawAll, 'auto');
    e18Tiles[t.id] = {
      wall_ms: Date.now() - t0,
      parallel_ms: Math.max(...ts.map((x) => x.latency_ms)),
      tile_count: ts.length,
      is_text_list: textMode,
      any_invalid: ts.some((x) => !x.raw_valid_json),
      any_loop: ts.some((x) => x.loop_detected),
      cost_usd: Number(ts.reduce((s, x) => s + x.cost_usd, 0).toFixed(7)),
      raw_count: rawAll.length,
      merged_items: merged,
      tiles: ts,
    };
    console.log(`${t.id}: menu1p raw=${rawItems.length}->${deduped.length} (loop=${r.loop_detected}) | e18 raw=${rawAll.length}->${merged.length} textMode=${textMode} (loop=${e18Tiles[t.id].any_loop})`);
  }

  // Score A, B, D_B on 4 menus
  function scoreArm(arm) {
    let hits = 0, gtN = 0, predsN = 0;
    const perMenu = {};
    const lats = [];
    for (const mid of Object.keys(MENU_FILES)) {
      const rt = v01Raw.router_384[mid];
      const sp = specMenu[mid];
      const e18 = e18Tiles[mid];
      let items, ms, loop, inv, calls, cost;
      if (arm === 'A') {
        items = sp.items; ms = rt.latency_ms + sp.latency_ms;
        loop = sp.loop_detected; inv = !sp.raw_valid_json || !rt.raw_valid_json;
        calls = 2; cost = listPriceCost(rt, 442) + sp.cost_usd;
      } else if (arm === 'B') {
        items = e18.merged_items; ms = e18.parallel_ms;
        loop = e18.any_loop; inv = e18.any_invalid;
        calls = e18.tile_count; cost = e18.cost_usd;
      } else {
        const useSpec = rt.confidence >= 0.85 && rt.predicted === 'menu';
        items = useSpec ? dedupeExactNormU([...e18.merged_items, ...sp.items]) : e18.merged_items;
        ms = Math.max(e18.parallel_ms, rt.latency_ms + (useSpec ? sp.latency_ms : 0));
        loop = e18.any_loop || (useSpec && sp.loop_detected);
        inv = e18.any_invalid || !rt.raw_valid_json || (useSpec && !sp.raw_valid_json);
        calls = e18.tile_count + 1 + (useSpec ? 1 : 0);
        cost = e18.cost_usd + listPriceCost(rt, 442) + (useSpec ? sp.cost_usd : 0);
      }
      const gts = menuItems.filter((it) => path.basename(it.source_image || '') === MENU_FILES[mid]);
      const used = new Set();
      let fHit = 0;
      for (const g of gts) {
        const pi = items.findIndex((p, i) => !used.has(i) && dishMatchU(p, g.food_name));
        if (pi >= 0) { used.add(pi); fHit += 1; }
      }
      hits += fHit; gtN += gts.length; predsN += items.length; lats.push(ms / 1000);
      perMenu[mid] = { gt: gts.length, preds: items.length, hits: fHit, recall: r4(fHit / gts.length), precision: r4(items.length ? fHit / items.length : 0), ms, loop, inv, calls, cost: Number(cost.toFixed(6)) };
    }
    // poster_01
    const prt = v01Raw.router_384.poster_01;
    const psp = specMenu.poster_01;
    const pe18 = e18Tiles.poster_01;
    const pItems = arm === 'A' ? psp.items : pe18.merged_items; // D_B conf=0.78<0.85 -> e18 only
    return {
      gt: gtN, preds: predsN, hits,
      recall: r4(hits / gtN), precision: r4(predsN ? hits / predsN : 0),
      latency_s: { p50: r4(median(lats)), p95: r4(pct(lats, 0.95)) },
      per_menu: perMenu,
      poster_01: { items: pItems.length, loop: arm === 'A' ? psp.loop_detected : pe18.any_loop, inv: arm === 'A' ? !psp.raw_valid_json : pe18.any_invalid, ms: arm === 'A' ? prt.latency_ms + psp.latency_ms : pe18.parallel_ms },
    };
  }

  const after = { A: scoreArm('A'), B: scoreArm('B'), D_B: scoreArm('D_B') };
  const before = {
    A: { hits: v01Scores.arms.A.menu.hits, gt: 183, preds: v01Scores.arms.A.menu.preds, recall: v01Scores.arms.A.menu.recall, precision: v01Scores.arms.A.menu.precision, per_menu: v01Scores.arms.A.menu.per_frame, poster_01: v01Scores.poster_01_check.A },
    B: { hits: v01Scores.arms.B.menu.hits, gt: 183, preds: v01Scores.arms.B.menu.preds, recall: v01Scores.arms.B.menu.recall, precision: v01Scores.arms.B.menu.precision, per_menu: v01Scores.arms.B.menu.per_frame, poster_01: v01Scores.poster_01_check.B },
    D_B: { hits: v01Scores.arms.D_B.menu.hits, gt: 183, preds: v01Scores.arms.D_B.menu.preds, recall: v01Scores.arms.D_B.menu.recall, precision: v01Scores.arms.D_B.menu.precision, per_menu: v01Scores.arms.D_B.menu.per_frame, poster_01: v01Scores.poster_01_check.D_B },
  };

  const out = { provider: PROVIDER.provider, model: PROVIDER.model, dedupe: 'v0.2 exact-normU for text/menu lists', before, after, raw_spec_menu: specMenu, raw_e18_tiles: e18Tiles };
  fs.writeFileSync(path.join(OUT_DIR, 'e19_v02_menu_before_after.json'), JSON.stringify(out, null, 2));

  const fmt = (x) => `${(x * 100).toFixed(2)}%`;
  const md = [
    '# E19 v0.2 — Exact-`normU` Menu Dedupe Before vs After (4 Menus + `poster_01.jpg`)',
    '',
    '| Arm | Before (v0.1 Jaccard `0.65`) | After (v0.2 exact-`normU`) | Delta | `MENU_S3_P1` | `MENU_S3_P2` | `MENU_S4_BEV` | `MENU_S5_BANNER` | `poster_01` (items / loop) |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const a of ['A', 'B', 'D_B']) {
    const bf = before[a], af = after[a];
    const pm = af.per_menu;
    md.push(`| **${a}** | ${bf.hits}/183 (**${fmt(bf.recall)}**), prec ${fmt(bf.precision)} | **${af.hits}/183 (${fmt(af.recall)})**, prec ${fmt(af.precision)} | **${af.hits - bf.hits >= 0 ? '+' : ''}${af.hits - bf.hits}** items (${((af.recall - bf.recall)*100).toFixed(2)} pts) | ${pm.MENU_S3_P1.hits}/40 (was ${bf.per_menu.MENU_S3_P1.hits}) | ${pm.MENU_S3_P2.hits}/57 (was ${bf.per_menu.MENU_S3_P2.hits}) | ${pm.MENU_S4_BEV.hits}/30 (was ${bf.per_menu.MENU_S4_BEV.hits}) | ${pm.MENU_S5_BANNER.hits}/56 (was ${bf.per_menu.MENU_S5_BANNER.hits}) | **${af.poster_01.items}** (loop=${af.poster_01.loop}, was ${bf.poster_01.items}) |`);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'e19_v02_menu_before_after.md'), md.join('\n') + '\n');
  console.log('\n' + md.join('\n'));
}
main().catch((e) => { console.error(e); process.exit(1); });
