#!/usr/bin/env node
/**
 * E20b 4-part diagnostic suite on 13 representative frames:
 *   7 fridge miss frames: FRG_02, FRG_03, FRG_04, FRG_05, FRG_06, FRG_09, FRG_12
 *   5 shelf frames:       BRD_01, BSC_01, BSC_03, FRZ_01, FRZ_02
 *   1 empty control:      FRG_11
 *
 * (i)   Degradation test: clean 1024px (reused) vs downscaled 512px vs blurred (Gaussian sigma=2.5 @ 1024px)
 * (ii)  Slot-per-region judging: fixed 6-slot grid (top/mid/bot x left/right) -> item|empty|unreadable
 * (iii) Count-first prompting: {"estimated_food_count": int, "items":[{"n","c"}]}
 * (iv)  Small reasoning budget: reasoning_effort="low", max_tokens=1536, timeoutMs=25000
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, sharp, providerConfig, ANTI_LOOP_RULE,
  call1214Guarded, loadDataset, parseJsonSafe,
} from '../e19/e19_lib.mjs';
import { runImageLeanConf } from './run_lean_conf.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TILE_DIR = '/var/tmp/e19_tiles';
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

const DIAG_IDS = [
  'FRG_02', 'FRG_03', 'FRG_04', 'FRG_05', 'FRG_06', 'FRG_09', 'FRG_12',
  'BRD_01', 'BSC_01', 'BSC_03', 'FRZ_01', 'FRZ_02',
  'FRG_11',
];

const SLOT_SYS = [
  'You are scanning a food image tile divided mentally into 6 equal regions (3 rows x 2 cols): top_left, top_right, mid_left, mid_right, bot_left, bot_right.',
  'For EACH of the 6 regions, list every distinct edible food/beverage item visible in it, or mark status "empty" (no food) or "unreadable" (food present but obscured/unlabelled/blurry).',
  'Return ONLY valid JSON: {"slots":[{"slot":"top_left","status":"item|empty|unreadable","items":["..."]}, ...]}.',
  ANTI_LOOP_RULE,
].join('\n');
const SLOT_USER = 'Judge all 6 regions (top_left, top_right, mid_left, mid_right, bot_left, bot_right). Return ONLY valid JSON.';

const COUNT_SYS = [
  'You are a Clinical Dietitian & Vision Scout.',
  'FIRST estimate the total number of distinct edible food or beverage products/items visible in this tile ("estimated_food_count").',
  'THEN list EVERY distinct item up to that count (brand+product or clear food type). Exclude non-food, shelves, empty containers, prices alone.',
  'Return ONLY valid JSON: {"estimated_food_count":<int>,"items":[{"n":"<name>","c":0.9}]}.',
  ANTI_LOOP_RULE,
].join('\n');
const COUNT_USER = 'First count distinct edible items, then list every one with confidence. Return ONLY valid JSON.';

const REASON_SYS = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item visible in this image tile.',
  'FOOD ONLY: exclude shelves, fridge walls, appliances, empty containers, utensils, hands, prices alone, signage, and non-food products.',
  'Collapse identical adjacent facings into ONE entry. If no food is visible, return {"items":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const REASON_USER = 'List every distinct edible food/drink item visible. Return ONLY valid JSON: {"items":[{"n":"<name>","c":0.9}]}.';

function listPriceCost(c, fallbackPrompt = 700) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}

/** Direct streaming call with reasoning_effort='low' (NO thinking:{type:'disabled'}). */
async function callReasoningLow(imageB64, maxTokens = 1536, timeoutMs = 25000) {
  const cfg = providerConfig();
  const body = {
    model: cfg.model,
    messages: [
      { role: 'system', content: REASON_SYS },
      { role: 'user', content: [{ type: 'text', text: REASON_USER }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageB64}` } }] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxTokens,
    temperature: 0.1,
    reasoning_effort: 'low',
    response_format: { type: 'json_object' },
  };
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout_25s')), timeoutMs);
  let raw = '', usage = null, err = null, ttft = null;
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) err = `HTTP ${res.status}`;
    else {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const p = line.slice(5).trim();
          if (!p || p === '[DONE]') continue;
          let ev; try { ev = JSON.parse(p); } catch { continue; }
          if (ev.error) { err = JSON.stringify(ev.error).slice(0, 160); continue; }
          if (ev.usage) usage = ev.usage;
          const d = ev.choices?.[0]?.delta?.content;
          if (typeof d === 'string' && d) { raw += d; if (ttft === null) ttft = Date.now() - t0; }
        }
      }
    }
  } catch (e) {
    err = String(e?.message || e).slice(0, 120);
  } finally {
    clearTimeout(timer);
  }
  const ms = Date.now() - t0;
  const parsed = !err ? parseJsonSafe(raw) : null;
  const reasoningTok = Number(usage?.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  const cost = listPriceCost({ prompt_tokens: usage?.prompt_tokens, cached_tokens: usage?.prompt_tokens_details?.cached_tokens, output_tokens: usage?.completion_tokens ?? Math.round(raw.length / 2.8) }, 720);
  return { latency_ms: ms, ttft_ms: ttft, valid: parsed !== null && !err, error: err, reasoning_tokens: reasoningTok, output_tokens: usage?.completion_tokens ?? null, cost_usd: Number(cost.toFixed(7)), items: (Array.isArray(parsed?.items) ? parsed.items : []).map((x) => ({ n: String(typeof x === 'string' ? x : (x?.n ?? x?.name ?? '')).trim(), c: Number(x?.c ?? 0.7) })).filter((x) => x.n) };
}

async function runCustomTiles(im, sys, usr) {
  const t0 = Date.now();
  const tileIds = ['strip1', 'strip2', 'strip3'];
  const ts = await Promise.all(tileIds.map(async (tid) => {
    const b64 = fs.readFileSync(path.join(TILE_DIR, `${im.id}_${tid}.jpg`)).toString('base64');
    const r = await call1214Guarded({ system: sys, user: usr, imageB64: b64, maxTokens: 1536, timeoutMs: 45000 });
    return { tid, r };
  }));
  return { wall_ms: Date.now() - t0, ts };
}

async function main() {
  const all = loadDataset();
  const byId = new Map(all.map((x) => [x.id, x]));
  const leanClean = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'lean_conf_raw.json'), 'utf8')).results;
  console.log(`E20b 4-part suite running on ${DIAG_IDS.length} diagnostic frames`);

  const out = { clean_1024: {}, deg_512: {}, deg_blur25: {}, slot_6region: {}, count_first: {}, reasoning_low: {} };
  for (let i = 0; i < DIAG_IDS.length; i += 1) {
    const fid = DIAG_IDS[i];
    const im = byId.get(fid);
    out.clean_1024[fid] = leanClean[fid];

    // (i) Degradation
    out.deg_512[fid] = await runImageLeanConf(im.file, null, 512, 0);
    out.deg_blur25[fid] = await runImageLeanConf(im.file, null, 1024, 2.5);

    // (ii) Slot-per-region
    const sl = await runCustomTiles(im, SLOT_SYS, SLOT_USER);
    const slItems = [];
    let unreadableSlots = 0;
    for (const { r } of sl.ts) {
      for (const s of (Array.isArray(r.parsed?.slots) ? r.parsed.slots : [])) {
        if (s?.status === 'unreadable') unreadableSlots += 1;
        for (const nm of (Array.isArray(s?.items) ? s.items : [])) {
          const clean = String(nm || '').trim();
          if (clean) slItems.push(clean);
        }
      }
    }
    out.slot_6region[fid] = {
      wall_ms: sl.wall_ms, cost_usd: Number(sl.ts.reduce((s, x) => s + listPriceCost(x.r, 720), 0).toFixed(7)),
      any_invalid: sl.ts.some((x) => !x.r.raw_valid_json), any_loop: sl.ts.some((x) => x.r.loop_detected),
      unreadable_slots: unreadableSlots, items: [...new Set(slItems)],
    };

    // (iii) Count-first
    const cf = await runCustomTiles(im, COUNT_SYS, COUNT_USER);
    let estSum = 0; const cfItems = [];
    for (const { r } of cf.ts) {
      estSum += Number(r.parsed?.estimated_food_count) || 0;
      for (const it of (Array.isArray(r.parsed?.items) ? r.parsed.items : [])) {
        const n = String(typeof it === 'string' ? it : (it?.n ?? it?.name ?? '')).trim();
        if (n) cfItems.push({ n, c: Number(it?.c ?? 0.7) });
      }
    }
    out.count_first[fid] = {
      wall_ms: cf.wall_ms, cost_usd: Number(cf.ts.reduce((s, x) => s + listPriceCost(x.r, 720), 0).toFixed(7)),
      any_invalid: cf.ts.some((x) => !x.r.raw_valid_json), any_loop: cf.ts.some((x) => x.r.loop_detected),
      estimated_food_count_sum: estSum, listed_count: cfItems.length, items: cfItems,
    };

    // (iv) Reasoning effort = 'low'
    const t0 = Date.now();
    const rs = await Promise.all(['strip1', 'strip2', 'strip3'].map((tid) => {
      const b64 = fs.readFileSync(path.join(TILE_DIR, `${fid}_${tid}.jpg`)).toString('base64');
      return callReasoningLow(b64, 1536, 25000);
    }));
    out.reasoning_low[fid] = {
      wall_ms: Date.now() - t0,
      cost_usd: Number(rs.reduce((s, x) => s + x.cost_usd, 0).toFixed(7)),
      reasoning_tokens_sum: rs.reduce((s, x) => s + x.reasoning_tokens, 0),
      any_invalid: rs.some((x) => !x.valid),
      timeouts: rs.filter((x) => String(x.error || '').includes('timeout')).length,
      errors: rs.map((x) => x.error).filter(Boolean),
      items: rs.flatMap((x) => x.items),
    };

    console.log(`  [E20b] ${i + 1}/${DIAG_IDS.length} ${fid}: deg512=${out.deg_512[fid].items.length} blur=${out.deg_blur25[fid].items.length} slot=${out.slot_6region[fid].items.length}(unr=${unreadableSlots}) count=${cfItems.length}/est=${estSum} rLow=${out.reasoning_low[fid].items.length}(rtok=${out.reasoning_low[fid].reasoning_tokens_sum}, to=${out.reasoning_low[fid].timeouts})`);
  }

  const outPath = path.join(OUT_DIR, 'e20b_suite_raw.json');
  fs.writeFileSync(outPath, JSON.stringify({ locked_sha256: LOCK_SHA, provider: PROVIDER.provider, model: PROVIDER.model, diag_ids: DIAG_IDS, suite: out }, null, 2));
  console.log(`Saved ${outPath}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
