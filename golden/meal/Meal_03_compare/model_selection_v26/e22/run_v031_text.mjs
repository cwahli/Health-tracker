#!/usr/bin/env node
/**
 * v0.3.1 Step 3 — Poster / text-heavy wording fix rerun:
 * Rerun poster_01 + MENU_S5_BANNER (set5) + MENU_S3_P1 + MENU_S3_P2 + MENU_S4_BEV
 * with BOTH slot_6region_v031 and reg_6_v031 text wording:
 *   "Read ALL legible printed text, including small or distant menu, banner, or poster dish names;
 *    ONLY mark a slot/region 'unreadable' when NO characters are legible at all."
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sharp, providerConfig, ANTI_LOOP_RULE, ONLINE_DIR, call1214Guarded, buildGt, dishMatchU, r4 } from '../e19/e19_lib.mjs';
import { dedupeTextExact } from './v031_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TILE_DIR = '/var/tmp/e19_tiles';
process.env.BENCH_PROVIDER = 'vercel';

const SLOT_TEXT_SYS = [
  'You are reading a text-heavy food menu, banner, brochure, or outdoor food poster divided mentally into 6 equal regions: top_left, top_right, mid_left, mid_right, bot_left, bot_right.',
  'Read ALL legible printed food or dish text in each region, including SMALL OR DISTANT menu, banner, or poster dish names.',
  'ONLY mark a slot "unreadable" when NO characters are legible at all; if no food/dish text appears, mark "empty".',
  'Exclude section headers, prices alone, addresses, and phone numbers. Return ONLY valid JSON:',
  '{"slots":[{"slot":"top_left","status":"item|empty|unreadable","items":[{"n":"<dish name>","c":0.9}]}, ...]}.',
  ANTI_LOOP_RULE,
].join('\n');
const SLOT_TEXT_USER = 'Read ALL legible food/dish text in all 6 regions (including small/distant text). Return ONLY valid JSON.';

const REG_TEXT_SYS = [
  'You are reading ONE cropped region of a food menu, banner, brochure, or outdoor food poster.',
  'Read ALL legible printed food or dish text in this region, including SMALL OR DISTANT menu, banner, or poster dish names.',
  'ONLY mark status "unreadable" when NO characters are legible at all; if no food/dish text appears, mark "empty".',
  'Exclude section headers, prices alone, addresses, and phone numbers. Return ONLY valid JSON:',
  '{"status":"item|empty|unreadable","items":[{"n":"<dish name>","c":0.9}]}.',
  ANTI_LOOP_RULE,
].join('\n');
const REG_TEXT_USER = 'Read ALL legible food/dish text in this region (including small/distant text). Return ONLY valid JSON.';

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
      out.push({ id: `r_${r}${c}`, left, top, width: Math.max(16, right - left), height: Math.max(16, bot - top) });
    }
  }
  return out;
}
function e18Plan(w, h) {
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
function parseObjs(arr) {
  return (Array.isArray(arr) ? arr : []).map((x) => {
    const n = String(typeof x === 'string' ? x : (x?.n ?? x?.name ?? x?.label ?? '')).trim();
    if (!n) return null;
    const c = Number.isFinite(Number(x?.c ?? x?.confidence)) ? Math.max(0, Math.min(1, Number(x?.c ?? x?.confidence))) : 0.8;
    return { n, c };
  }).filter(Boolean);
}

const MENU_FILES = {
  MENU_S3_P1: 'set3_restaurant_menu_page1.jpg',
  MENU_S3_P2: 'set3_restaurant_menu_page2.jpg',
  MENU_S4_BEV: 'set4_juice_and_beverage_list.jpg',
  MENU_S5_BANNER: 'set5_restaurant_banner_menu.jpg',
};
const TARGETS = [
  ...Object.entries(MENU_FILES).map(([id, fn]) => ({ id, file: path.resolve(OUT_DIR, '../..', fn), isMenu: true })),
  { id: 'poster_01', file: path.join(ONLINE_DIR, 'poster_01.jpg'), isMenu: false },
];

async function main() {
  const { manifest } = buildGt();
  const menuItems = manifest.menu_group?.items || [];
  const wb = await sharp(TARGETS[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const out = { slot_6region_v031: {}, reg_6_v031: {} };
  for (const t of TARGETS) {
    const meta = await sharp(t.file).metadata();
    const isP = meta.height > meta.width;

    // 1) slot_6region_v031
    const sPlan = e18Plan(meta.width, meta.height);
    const t0 = Date.now();
    const sRes = await Promise.all(sPlan.map(async (tile) => {
      const cached = path.join(TILE_DIR, `${t.id}_${tile.id}.jpg`);
      const buf = fs.existsSync(cached)
        ? fs.readFileSync(cached)
        : await sharp(t.file).extract({ left: tile.left, top: tile.top, width: tile.width, height: tile.height }).resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
      const r = await call1214Guarded({ system: SLOT_TEXT_SYS, user: SLOT_TEXT_USER, imageB64: buf.toString('base64'), maxTokens: 2048, timeoutMs: 45000 });
      const rawObjs = (Array.isArray(r.parsed?.slots) ? r.parsed.slots : []).flatMap((s) => parseObjs(s?.items));
      return { ms: r.latency_ms, valid: r.raw_valid_json, loop: r.loop_detected, cost: listPriceCost(r, 760), items: rawObjs };
    }));
    const sRaw = sRes.flatMap((x) => x.items);
    const sDed = dedupeTextExact(sRaw);
    out.slot_6region_v031[t.id] = {
      wall_ms: Date.now() - t0, calls: sRes.length,
      cost_usd: Number(sRes.reduce((s, x) => s + x.cost, 0).toFixed(7)),
      any_invalid: sRes.some((x) => !x.valid), any_loop: sRes.some((x) => x.loop),
      raw_count: sRaw.length, deduped_count: sDed.length, items: sDed,
    };

    // 2) reg_6_v031
    const rPlan = gridRegions(meta.width, meta.height, isP ? 3 : 2, isP ? 2 : 3, 0.10);
    const t1 = Date.now();
    const rRes = await Promise.all(rPlan.map(async (reg) => {
      const buf = await sharp(t.file).extract({ left: reg.left, top: reg.top, width: reg.width, height: reg.height }).resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
      const r = await call1214Guarded({ system: REG_TEXT_SYS, user: REG_TEXT_USER, imageB64: buf.toString('base64'), maxTokens: 1536, timeoutMs: 45000 });
      return { ms: r.latency_ms, valid: r.raw_valid_json, loop: r.loop_detected, cost: listPriceCost(r, 680), items: parseObjs(r.parsed?.items) };
    }));
    const rRaw = rRes.flatMap((x) => x.items);
    const rDed = dedupeTextExact(rRaw);
    out.reg_6_v031[t.id] = {
      wall_ms: Date.now() - t1, calls: rRes.length,
      cost_usd: Number(rRes.reduce((s, x) => s + x.cost, 0).toFixed(7)),
      any_invalid: rRes.some((x) => !x.valid), any_loop: rRes.some((x) => x.loop),
      raw_count: rRaw.length, deduped_count: rDed.length, items: rDed,
    };

    for (const m of ['slot_6region_v031', 'reg_6_v031']) {
      if (!t.isMenu) {
        console.log(`  ${String(m).padEnd(18)} ${String(t.id).padEnd(15)} items=${out[m][t.id].deduped_count} (raw=${out[m][t.id].raw_count}) ms=${out[m][t.id].wall_ms} lp=${out[m][t.id].any_loop}`);
      } else {
        const gts = menuItems.filter((it) => path.basename(it.source_image || '') === MENU_FILES[t.id]);
        const items = out[m][t.id].items.map((x) => x.n);
        const used = new Set(); let hits = 0;
        for (const g of gts) {
          const pi = items.findIndex((p, i) => !used.has(i) && dishMatchU(p, g.food_name));
          if (pi >= 0) { used.add(pi); hits += 1; }
        }
        let frag = 0;
        for (let i = 0; i < items.length; i += 1) {
          if (used.has(i)) continue;
          if (items[i].length <= 16 && gts.some((g) => g.food_name.toLowerCase().includes(items[i].toLowerCase()))) frag += 1;
        }
        out[m][t.id].hits = hits; out[m][t.id].gt = gts.length; out[m][t.id].recall = r4(hits / gts.length); out[m][t.id].prec = r4(items.length ? hits / items.length : 0); out[m][t.id].frag = frag;
        console.log(`  ${String(m).padEnd(18)} ${String(t.id).padEnd(15)} ${hits}/${gts.length} (${(hits/gts.length*100).toFixed(1)}%) p=${(hits/Math.max(1,items.length)*100).toFixed(1)}% frag=${frag} ms=${out[m][t.id].wall_ms} lp=${out[m][t.id].any_loop}`);
      }
    }
  }
  fs.writeFileSync(path.join(OUT_DIR, 'v031_text_raw.json'), JSON.stringify(out, null, 2));
  console.log('Saved v031_text_raw.json');
}
main().catch((e) => { console.error(e); process.exit(1); });
