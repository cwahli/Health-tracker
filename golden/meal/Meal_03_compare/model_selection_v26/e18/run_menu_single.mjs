#!/usr/bin/env node
/**
 * Menu single-pass full-res comparison (1280px, 1 call/menu) on Vercel vs E18 tiled menus.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WT, sharp, call1214, parseJsonObject, norm, buildGt, r4, median, pct, providerConfig } from '../e15_e16a/e15_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
process.env.BENCH_PROVIDER = process.env.BENCH_PROVIDER || 'vercel';
const PROVIDER = providerConfig();

const SYSTEM = [
  'You are reading a printed restaurant/beverage menu or banner.',
  'List EVERY distinct dish or beverage name visible on the menu. Exclude section headers, addresses, phone numbers, and prices alone.',
  'Return ONLY valid JSON: {"items":["<dish or drink name>", ...]}.',
].join('\n');
const USER = 'Read every dish and beverage item on this menu. Return {"items":["..."]}.';

function tokenSet(s) { return new Set(norm(s).split(' ').filter((w) => w.length >= 2)); }
function dishMatch(pred, gtName) {
  const p = norm(pred), g = norm(gtName);
  if (!p || !g) return false;
  if (p === g || p.includes(g) || g.includes(p)) return true;
  const tp = tokenSet(p), tg = tokenSet(g);
  if (!tp.size || !tg.size) return false;
  let hit = 0;
  for (const w of tg) if (tp.has(w)) hit += 1;
  return (hit / tg.size) >= 0.6 && (hit / Math.min(tp.size, tg.size)) >= 0.6;
}

async function main() {
  const { manifest } = buildGt();
  const menuItems = manifest.menu_group?.items || [];
  const menus = [
    ['MENU_S3_P1', 'golden/meal/Meal_03_compare/set3_restaurant_menu_page1.jpg'],
    ['MENU_S3_P2', 'golden/meal/Meal_03_compare/set3_restaurant_menu_page2.jpg'],
    ['MENU_S4_BEV', 'golden/meal/Meal_03_compare/set4_juice_and_beverage_list.jpg'],
    ['MENU_S5_BANNER', 'golden/meal/Meal_03_compare/set5_restaurant_banner_menu.jpg'],
  ];

  // Warm-up discarded
  const warmBuf = await sharp(path.join(WT, menus[0][1])).resize({ width: 1280, height: 1280, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
  await call1214({ system: SYSTEM, user: USER, imageB64: warmBuf.toString('base64'), maxTokens: 4096, timeoutMs: 45000 });

  let hits = 0, totalGt = 0, totalPreds = 0;
  const perMenu = [];
  const lats = [];
  for (const [id, rel] of menus) {
    const buf = await sharp(path.join(WT, rel)).resize({ width: 1280, height: 1280, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
    const r = await call1214({ system: SYSTEM, user: USER, imageB64: buf.toString('base64'), maxTokens: 4096, timeoutMs: 45000 });
    const obj = parseJsonObject(r.raw);
    const preds = (Array.isArray(obj.items) ? obj.items : []).map((x) => typeof x === 'string' ? x : String(x?.name || x?.label || '')).filter(Boolean);
    const gts = menuItems.filter((it) => path.basename(it.source_image || '') === path.basename(rel));
    const used = new Set();
    let fHit = 0;
    for (const g of gts) {
      const pi = preds.findIndex((p, i) => !used.has(i) && dishMatch(p, g.food_name));
      if (pi >= 0) { used.add(pi); fHit += 1; }
    }
    hits += fHit; totalGt += gts.length; totalPreds += preds.length; lats.push(r.totalMs);
    perMenu.push({ id, gt: gts.length, preds: preds.length, hits: fHit, recall: r4(gts.length ? fHit / gts.length : 0), latency_ms: r.totalMs, ttft_ms: r.ttftMs, output_tokens: r.outputTokens, items: preds });
    console.log(`menu single ${id}: ${fHit}/${gts.length} (${r4(fHit / gts.length)}) preds=${preds.length} lat=${r.totalMs}ms`);
  }
  const rec = totalGt ? hits / totalGt : 0;
  const prec = totalPreds ? hits / totalPreds : 0;
  const out = {
    provider: PROVIDER.provider, model: PROVIDER.model, resolution: 1280,
    gt: totalGt, preds: totalPreds, hits,
    dish_recall: r4(rec), precision: r4(prec), f1: r4((rec + prec) > 0 ? (2 * rec * prec) / (rec + prec) : 0),
    latency_ms: { p50: median(lats), p95: pct(lats, 0.95) },
    per_menu: perMenu,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'menu_single_scores.json'), JSON.stringify(out, null, 2));
  console.log('MENU SINGLE:', out.hits + '/' + out.gt, out.dish_recall, 'p50=', out.latency_ms.p50, 'ms');
}
main().catch((e) => { console.error(e); process.exit(1); });
