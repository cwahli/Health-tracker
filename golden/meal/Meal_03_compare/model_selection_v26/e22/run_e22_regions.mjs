#!/usr/bin/env node
/**
 * E22 — Full 40-image region benchmark (Vercel deepseek-v4.1-flash-1214, v0.2 normalizer):
 * Compares 5 configurations (ALL returning per-item confidence {"n","c"} + unreadable flags):
 *  - slot_6region: E18 strips (portrait 3 strips / landscape 2x2) with 6 mental slots per strip
 *  - reg_4:        physical 2x2 grid (~10% overlap)
 *  - reg_6:        physical 3x2 (portrait) / 2x3 (landscape) grid (~10% overlap)
 *  - reg_9:        physical 3x3 grid (~10% overlap)
 *  - reg_adaptive: starts from reg_4; splits any dense/loop/invalid region into 2x2 (~10% overlap)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, sharp, providerConfig, ANTI_LOOP_RULE,
  call1214Guarded, loadDataset, dedupeSmartV02, normU,
} from '../e19/e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TILE_DIR = '/var/tmp/e19_tiles';
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

const SLOT_SYS = [
  'You are scanning a food image tile divided mentally into 6 equal regions (3 rows x 2 cols): top_left, top_right, mid_left, mid_right, bot_left, bot_right.',
  'For EACH of the 6 regions, list every distinct edible food/beverage item visible in it with confidence "c" (0..1), or mark status "empty" (no food) or "unreadable" (food present but obscured/unlabelled/blurry).',
  'FOOD ONLY: exclude shelves, appliances, empty containers, utensils, hands, prices alone, headers, addresses, signage, and non-food products. Collapse identical adjacent facings.',
  'Return ONLY valid JSON: {"slots":[{"slot":"top_left","status":"item|empty|unreadable","items":[{"n":"<name>","c":0.9}]}, ...]}.',
  ANTI_LOOP_RULE,
].join('\n');
const SLOT_USER = 'Judge all 6 regions (top_left, top_right, mid_left, mid_right, bot_left, bot_right). Return ONLY valid JSON.';

const REG_SYS = [
  'You are a Clinical Dietitian & Vision Scout scanning ONE cropped region of a food image.',
  'List EVERY distinct edible food or beverage item clearly visible in this region, with confidence "c" (0..1 that the name is exact).',
  'FOOD ONLY: exclude shelves, appliances, empty containers, utensils, hands, prices alone, headers, addresses, signage, and non-food products.',
  'If no edible food is visible, return {"status":"empty","items":[]}. If food is present but unlabelled/too blurry/occluded to name, return {"status":"unreadable","items":[]}.',
  'Otherwise return {"status":"item","items":[{"n":"<name>","c":0.9}]}. Collapse identical adjacent facings.',
  ANTI_LOOP_RULE,
].join('\n');
const REG_USER = 'List every distinct edible food/drink item in this region with confidence. Return ONLY valid JSON.';

function listPriceCost(c, fallbackPrompt = 700) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}

/** Generate physical grid with ~overlapFrac overlap between adjacent cells. */
function gridRegions(x0, y0, w, h, rows, cols, overlapFrac = 0.10, prefix = 'r') {
  // Each cell covers step + overlap (capped inside parent bounds)
  const stepW = w / cols;
  const stepH = h / rows;
  const padW = stepW * overlapFrac;
  const padH = stepH * overlapFrac;
  const out = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const left = Math.max(x0, Math.round(x0 + c * stepW - (c > 0 ? padW / 2 : 0)));
      const top = Math.max(y0, Math.round(y0 + r * stepH - (r > 0 ? padH / 2 : 0)));
      const right = Math.min(x0 + w, Math.round(x0 + (c + 1) * stepW + (c < cols - 1 ? padW / 2 : 0)));
      const bot = Math.min(y0 + h, Math.round(y0 + (r + 1) * stepH + (r < rows - 1 ? padH / 2 : 0)));
      out.push({ id: `${prefix}_${r}${c}`, left, top, width: Math.max(16, right - left), height: Math.max(16, bot - top) });
    }
  }
  return out;
}

function e18TilePlan(w, h) {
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

function parseItemObjs(arr) {
  return (Array.isArray(arr) ? arr : []).map((x) => {
    if (typeof x === 'string') {
      const n = x.trim();
      return n ? { n, c: 0.7 } : null;
    }
    const n = String(x?.n ?? x?.name ?? x?.label ?? '').trim();
    if (!n) return null;
    const c = Number.isFinite(Number(x?.c ?? x?.confidence)) ? Math.max(0, Math.min(1, Number(x?.c ?? x?.confidence))) : 0.7;
    return { n, c };
  }).filter(Boolean);
}

function dedupeObjSmart(rawObjs, sceneType) {
  // Use v0.2 dedupeSmartV02 on names, keeping highest confidence for surviving canonical name
  const rawNames = rawObjs.map((x) => x.n);
  const mode = (sceneType === 'menu') ? 'text' : 'auto';
  const keptNames = dedupeSmartV02(rawNames, mode);
  const maxConf = new Map();
  for (const o of rawObjs) {
    const k = normU(o.n);
    if (!k) continue;
    if (!maxConf.has(k) || o.c > maxConf.get(k)) maxConf.set(k, o.c);
  }
  return keptNames.map((n) => ({ n, c: maxConf.get(normU(n)) ?? 0.7 }));
}

export async function runSlot6OnImage(file, idHint, sceneType) {
  const meta = await sharp(file).metadata();
  const plan = e18TilePlan(meta.width, meta.height);
  const t0 = Date.now();
  const ts = await Promise.all(plan.map(async (tile) => {
    const cached = idHint ? path.join(TILE_DIR, `${idHint}_${tile.id}.jpg`) : null;
    const buf = (cached && fs.existsSync(cached))
      ? fs.readFileSync(cached)
      : await sharp(file).extract({ left: tile.left, top: tile.top, width: tile.width, height: tile.height })
          .resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
    const r = await call1214Guarded({ system: SLOT_SYS, user: SLOT_USER, imageB64: buf.toString('base64'), maxTokens: 2048, timeoutMs: 45000 });
    const slots = Array.isArray(r.parsed?.slots) ? r.parsed.slots : [];
    const items = [];
    let unr = 0;
    for (const s of slots) {
      if (String(s?.status || '').toLowerCase() === 'unreadable') unr += 1;
      items.push(...parseItemObjs(s?.items));
    }
    return {
      tile_id: tile.id, latency_ms: r.latency_ms, valid: r.raw_valid_json, loop: r.loop_detected,
      trunc: r.truncated, cost_usd: listPriceCost(r, 760), unreadable_slots: unr, items,
    };
  }));
  const rawObjs = ts.flatMap((t) => t.items);
  const merged = dedupeObjSmart(rawObjs, sceneType);
  return {
    wall_ms: Date.now() - t0,
    calls: ts.length,
    cost_usd: Number(ts.reduce((s, t) => s + t.cost_usd, 0).toFixed(7)),
    any_invalid: ts.some((t) => !t.valid),
    any_loop: ts.some((t) => t.loop),
    any_trunc: ts.some((t) => t.trunc),
    unreadable_count: ts.reduce((s, t) => s + t.unreadable_slots, 0),
    raw_count: rawObjs.length,
    deduped_count: merged.length,
    boundary_dups_removed: rawObjs.length - merged.length,
    items: merged,
  };
}

async function runPhysRegions(file, meta, regs, sceneType) {
  const t0 = Date.now();
  const rs = await Promise.all(regs.map(async (reg) => {
    const buf = await sharp(file).extract({ left: reg.left, top: reg.top, width: reg.width, height: reg.height })
      .resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
    const r = await call1214Guarded({ system: REG_SYS, user: REG_USER, imageB64: buf.toString('base64'), maxTokens: 1536, timeoutMs: 45000 });
    const status = String(r.parsed?.status || '').toLowerCase();
    const items = parseItemObjs(r.parsed?.items);
    return {
      reg, latency_ms: r.latency_ms, valid: r.raw_valid_json, loop: r.loop_detected,
      trunc: r.truncated, cost_usd: listPriceCost(r, 680),
      status: status || (items.length ? 'item' : 'empty'), items,
    };
  }));
  return { wall_ms: Date.now() - t0, regions: rs };
}

function summarizePhys(rsList, wallMs, sceneType) {
  const rawObjs = rsList.flatMap((x) => x.items);
  const merged = dedupeObjSmart(rawObjs, sceneType);
  return {
    wall_ms: wallMs,
    calls: rsList.length,
    cost_usd: Number(rsList.reduce((s, x) => s + x.cost_usd, 0).toFixed(7)),
    any_invalid: rsList.some((x) => !x.valid),
    any_loop: rsList.some((x) => x.loop),
    any_trunc: rsList.some((x) => x.trunc),
    unreadable_count: rsList.filter((x) => x.status === 'unreadable').length,
    raw_count: rawObjs.length,
    deduped_count: merged.length,
    boundary_dups_removed: rawObjs.length - merged.length,
    items: merged,
  };
}

async function main() {
  const images = loadDataset();
  console.log(`E22 region benchmark running on ${images.length} images (slot_6region, reg_4, reg_6, reg_9, reg_adaptive)`);

  // Warm-up discarded
  const wb = await sharp(images[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const out = { slot_6region: {}, reg_4: {}, reg_6: {}, reg_9: {}, reg_adaptive: {} };
  for (let i = 0; i < images.length; i += 1) {
    const im = images[i];
    const meta = await sharp(im.file).metadata();
    const isPortrait = meta.height > meta.width;

    // 1) slot_6region (E18 strips + 6 mental slots + conf)
    out.slot_6region[im.id] = await runSlot6OnImage(im.file, im.id, im.scene_type);

    // 2) reg_4 (2x2 ~10% overlap)
    const r4Plan = gridRegions(0, 0, meta.width, meta.height, 2, 2, 0.10, 'r4');
    const r4Res = await runPhysRegions(im.file, meta, r4Plan, im.scene_type);
    out.reg_4[im.id] = summarizePhys(r4Res.regions, r4Res.wall_ms, im.scene_type);

    // 3) reg_adaptive (reuse non-dense reg_4 cells; split dense/loop/invalid into 2x2)
    const denseCells = r4Res.regions.filter((x) => x.items.length >= 12 || x.loop || !x.valid);
    if (denseCells.length === 0) {
      out.reg_adaptive[im.id] = { ...out.reg_4[im.id], split_cells: 0, extra_calls: 0 };
    } else {
      const subPlan = denseCells.flatMap((d) => gridRegions(d.reg.left, d.reg.top, d.reg.width, d.reg.height, 2, 2, 0.10, `sub_${d.reg.id}`));
      const subRes = await runPhysRegions(im.file, meta, subPlan, im.scene_type);
      const keepRegs = r4Res.regions.filter((x) => !denseCells.includes(x));
      const combined = [...keepRegs, ...subRes.regions];
      const sm = summarizePhys(combined, r4Res.wall_ms + subRes.wall_ms, im.scene_type);
      out.reg_adaptive[im.id] = { ...sm, split_cells: denseCells.length, extra_calls: subRes.regions.length };
    }

    // 4) reg_6 (3x2 portrait / 2x3 landscape ~10% overlap)
    const r6Plan = gridRegions(0, 0, meta.width, meta.height, isPortrait ? 3 : 2, isPortrait ? 2 : 3, 0.10, 'r6');
    const r6Res = await runPhysRegions(im.file, meta, r6Plan, im.scene_type);
    out.reg_6[im.id] = summarizePhys(r6Res.regions, r6Res.wall_ms, im.scene_type);

    // 5) reg_9 (3x3 ~10% overlap)
    const r9Plan = gridRegions(0, 0, meta.width, meta.height, 3, 3, 0.10, 'r9');
    const r9Res = await runPhysRegions(im.file, meta, r9Plan, im.scene_type);
    out.reg_9[im.id] = summarizePhys(r9Res.regions, r9Res.wall_ms, im.scene_type);

    if ((i + 1) % 8 === 0 || i + 1 === images.length) {
      console.log(`  [E22] ${i + 1}/${images.length} last=${im.id} s6=${out.slot_6region[im.id].deduped_count}(${out.slot_6region[im.id].wall_ms}ms) r4=${out.reg_4[im.id].deduped_count} ad=${out.reg_adaptive[im.id].deduped_count}(spl=${out.reg_adaptive[im.id].split_cells}) r6=${out.reg_6[im.id].deduped_count} r9=${out.reg_9[im.id].deduped_count}`);
    }
  }

  const outPath = path.join(OUT_DIR, 'e22_regions_raw.json');
  fs.writeFileSync(outPath, JSON.stringify({ locked_sha256: LOCK_SHA, provider: PROVIDER.provider, model: PROVIDER.model, image_count: images.length, modes: out }, null, 2));
  console.log(`Saved ${outPath}`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
