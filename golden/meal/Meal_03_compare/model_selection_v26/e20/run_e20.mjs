#!/usr/bin/env node
/**
 * E20 — Per-Item Confidence-Gated Refinement on top of Arm B (v0.2).
 * Pass 1: lean Arm B v0.2 tiles returning compact per-item {n, c, e, b, u} + unid.
 *   (Gated by E20a winning single-pass signals: verb_conf + evidence + uncertainty_reason.)
 * Pass 2: parallel native full-res 15%-padded crops for flagged items + unidentified objects,
 *   capped at <=6 items AND hard 1500ms AbortController budget.
 * Dataset: all 40 images (26 v2.6 + 4 menus + 10 v27_online_candidates), Vercel 1214.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, sharp, providerConfig, ANTI_LOOP_RULE,
  call1214Guarded, loadDataset,
} from '../e19/e19_lib.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const TILE_DIR = '/var/tmp/e19_tiles';
process.env.BENCH_PROVIDER = 'vercel';
const PROVIDER = providerConfig();

// Compact JSON schema cuts output tokens ~45% vs E20a verbose schema
const P1_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout listing EVERY distinct edible food or beverage item in this image tile.',
  'FOOD ONLY: exclude shelves, appliances, empty containers, utensils, hands, prices alone, headers, addresses, signage, and non-food products.',
  'Collapse identical adjacent facings into ONE entry.',
  'Use compact JSON keys per item:',
  '- "n": specific food/dish name (quote printed text/brand when readable)',
  '- "c": confidence 0..1 that "n" is exact',
  '- "e": short quoted visible text/logo or "" if none legible',
  '- "b": approx [ymin,xmin,ymax,xmax] 0..1000 inside THIS tile',
  '- "u": "none"|"small"|"blurry"|"occluded"|"unlabelled"|"other"',
  'Also "unid": [{"d":"short","b":[y0,x0,y1,x1],"u":"small|blurry|occluded|unlabelled"}] for food-like objects you cannot name (keep empty [] on menus).',
  'If no edible food or beverage is visible, return {"items":[],"unid":[]}.',
  ANTI_LOOP_RULE,
].join('\n');
const P1_USER = 'List every distinct edible food/drink item with compact keys {n,c,e,b,u} plus unid. Return ONLY valid JSON.';

const P2_SYSTEM = [
  'You are verifying ONE zoomed native full-resolution crop of a food item (or unidentified food-like object).',
  'Read any visible packaging text carefully. Decide strictly from what is ACTUALLY visible in this crop.',
  'Return ONLY compact JSON: {"s":"confirmed"|"corrected"|"rejected"|"needs_user","n":"<final specific name>","a":"none"|"move_closer"|"tap_to_confirm","r":"<3-6 words>"}.',
  '- "confirmed": candidate name is right.',
  '- "corrected": crop clearly shows a DIFFERENT food/brand (give true name in "n").',
  '- "rejected": NOT edible food, empty shelf/glass, store sign, or clear hallucination.',
  '- "needs_user": genuinely unlabelled/opaque/too blurry/occluded even zoomed in (set "a" to "move_closer" or "tap_to_confirm").',
].join('\n');

const PASS2_CAP = 6;
const PASS2_BUDGET_MS = 1500;
const CONF_FLAG_THR = 0.75;

function listPriceCost(c, fallbackPrompt = 700) {
  const pt = Number.isFinite(c?.prompt_tokens) && c.prompt_tokens > 0 ? c.prompt_tokens : fallbackPrompt;
  const ct = Number.isFinite(c?.cached_tokens) && c.cached_tokens > 0 ? c.cached_tokens : 0;
  const ot = Number.isFinite(c?.output_tokens) && c.output_tokens >= 0 ? c.output_tokens : 0;
  return (Math.max(0, pt - ct) * 0.00000025) + (ct * 0.000000005) + (ot * 0.000001);
}

function tilePlan(w, h) {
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

function mapBoxToFull(tileBox, tile, fullW, fullH) {
  if (!Array.isArray(tileBox) || tileBox.length < 4) return null;
  let [y0, x0, y1, x1] = tileBox.slice(0, 4).map(Number);
  if ([y0, x0, y1, x1].some((v) => !Number.isFinite(v))) return null;
  y0 = Math.max(0, Math.min(1000, y0)); y1 = Math.max(0, Math.min(1000, y1));
  x0 = Math.max(0, Math.min(1000, x0)); x1 = Math.max(0, Math.min(1000, x1));
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  const fy0 = (tile.top + (y0 / 1000) * tile.height) / fullH * 1000;
  const fy1 = (tile.top + (y1 / 1000) * tile.height) / fullH * 1000;
  const fx0 = (tile.left + (x0 / 1000) * tile.width) / fullW * 1000;
  const fx1 = (tile.left + (x1 / 1000) * tile.width) / fullW * 1000;
  return [Math.round(fy0 * 10) / 10, Math.round(fx0 * 10) / 10, Math.round(fy1 * 10) / 10, Math.round(fx1 * 10) / 10];
}

async function extractPaddedCrop(file, meta, boxFull, padFrac = 0.15) {
  const [y0, x0, y1, x1] = boxFull;
  const bw = Math.max(20, (x1 - x0) / 1000 * meta.width);
  const bh = Math.max(20, (y1 - y0) / 1000 * meta.height);
  const px = bw * padFrac, py = bh * padFrac;
  const left = Math.max(0, Math.round((x0 / 1000) * meta.width - px));
  const top = Math.max(0, Math.round((y0 / 1000) * meta.height - py));
  const right = Math.min(meta.width, Math.round((x1 / 1000) * meta.width + px));
  const bot = Math.min(meta.height, Math.round((y1 / 1000) * meta.height + py));
  const width = Math.max(24, Math.min(meta.width - left, right - left));
  const height = Math.max(24, Math.min(meta.height - top, bot - top));
  return sharp(file).extract({ left, top, width, height })
    .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 90 }).toBuffer();
}

function normKey(s) {
  return String(s || '').normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

function riskScore(item, isUnid) {
  if (isUnid) return 2.0; // always high priority
  let r = 1.0 - (Number.isFinite(item.c) ? item.c : 0.5);
  if (!item.e) r += 0.25;
  if (item.u && item.u !== 'none') r += 0.20;
  return r;
}

async function main() {
  const images = loadDataset();
  console.log(`E20 running on ${images.length} images (Pass 1 compact Arm B + Pass 2 <=${PASS2_CAP} crops / <=${PASS2_BUDGET_MS}ms guard)`);

  // Warm-up discarded
  const wb = await sharp(images[0].file).resize({ width: 384, height: 384, fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  await call1214Guarded({ system: 'Return JSON.', user: 'Return {"items":[]}.', imageB64: wb.toString('base64'), maxTokens: 32, enableLoopGuard: false });

  const results = {};
  for (let idx = 0; idx < images.length; idx += 1) {
    const im = images[idx];
    const meta = await sharp(im.file).metadata();
    const plan = tilePlan(meta.width, meta.height);
    const p1Start = Date.now();

    // Pass 1 (all tiles in parallel)
    const tileRes = await Promise.all(plan.map(async (tile) => {
      const cached = path.join(TILE_DIR, `${im.id}_${tile.id}.jpg`);
      const buf = fs.existsSync(cached)
        ? fs.readFileSync(cached)
        : await sharp(im.file).extract({ left: tile.left, top: tile.top, width: tile.width, height: tile.height })
            .resize({ width: 1024, height: 1024, fit: 'inside' }).jpeg({ quality: 85 }).toBuffer();
      const r = await call1214Guarded({ system: P1_SYSTEM, user: P1_USER, imageB64: buf.toString('base64'), maxTokens: 2048, timeoutMs: 45000 });
      const rawItems = Array.isArray(r.parsed?.items) ? r.parsed.items : [];
      const items = rawItems.map((it) => {
        const n = String(typeof it === 'string' ? it : (it?.n ?? it?.name ?? it?.label ?? '')).trim();
        if (!n) return null;
        const c = Number.isFinite(Number(it?.c ?? it?.confidence)) ? Math.max(0, Math.min(1, Number(it?.c ?? it?.confidence))) : 0.6;
        const e = String(it?.e ?? it?.evidence ?? '').trim();
        const b = mapBoxToFull(it?.b ?? it?.box_2d, tile, meta.width, meta.height);
        const u = String(it?.u ?? it?.uncertainty_reason ?? 'none').toLowerCase().trim() || 'none';
        return { n, c, e, b, u, tile_id: tile.id };
      }).filter(Boolean);
      const rawUnid = Array.isArray(r.parsed?.unid) ? r.parsed.unid : [];
      const unid = rawUnid.map((x) => {
        const b = mapBoxToFull(x?.b ?? x?.box_2d, tile, meta.width, meta.height);
        return b ? { d: String(x?.d ?? x?.desc ?? 'unidentified food').trim(), b, u: String(x?.u ?? 'unlabelled'), tile_id: tile.id } : null;
      }).filter(Boolean);
      return {
        tile_id: tile.id, latency_ms: r.latency_ms, valid: r.raw_valid_json, loop: r.loop_detected,
        cost_usd: listPriceCost(r, 780), items, unid,
      };
    }));
    const p1WallMs = Date.now() - p1Start;

    // Collect & exact-norm dedupe Pass 1 items (keep best-evidenced / highest-conf entry)
    const p1Items = [];
    const seen = new Map();
    for (const tr of tileRes) {
      for (const it of tr.items) {
        const k = normKey(it.n);
        if (!k) continue;
        if (seen.has(k)) {
          const prev = p1Items[seen.get(k)];
          if ((it.e && !prev.e) || it.c > prev.c) p1Items[seen.get(k)] = it;
        } else {
          seen.set(k, p1Items.length);
          p1Items.push({ ...it, idx: p1Items.length });
        }
      }
    }
    const p1Unid = tileRes.flatMap((t) => t.unid);

    // Flag candidates for Pass 2 (E20a-driven gate: low conf OR empty evidence OR explicit uncertainty OR unidentified)
    // Skip Pass 2 on clean printed menus where all items have high conf + evidence
    const flagged = [];
    for (const it of p1Items) {
      if (!it.b) continue;
      const isFlagged = it.c < CONF_FLAG_THR || !it.e || (it.u && it.u !== 'none');
      if (isFlagged) flagged.push({ kind: 'item', ref: it, box: it.b, risk: riskScore(it, false) });
    }
    for (const u of p1Unid) {
      flagged.push({ kind: 'unid', ref: u, box: u.b, risk: riskScore(u, true) });
    }
    flagged.sort((a, b) => b.risk - a.risk);
    const chosen = flagged.slice(0, PASS2_CAP);

    // Pass 2 — parallel native full-res 15%-padded crops under hard 1500ms budget
    const p2Start = Date.now();
    let p2Decisions = [];
    let p2Cost = 0;
    let p2TimedOut = 0;
    if (chosen.length > 0) {
      p2Decisions = await Promise.all(chosen.map(async (cand) => {
        try {
          const cropBuf = await extractPaddedCrop(im.file, meta, cand.box, 0.15);
          const promptUser = cand.kind === 'item'
            ? `Candidate name: "${cand.ref.n}" (Pass 1 conf=${cand.ref.c.toFixed(2)}, evidence="${cand.ref.e}", reason="${cand.ref.u}"). Verify this crop and return ONLY JSON {"s","n","a","r"}.`
            : `Unidentified food-like object ("${cand.ref.d}", reason="${cand.ref.u}"). Identify it or mark rejected/needs_user. Return ONLY JSON {"s","n","a","r"}.`;
          const r = await call1214Guarded({
            system: P2_SYSTEM, user: promptUser, imageB64: cropBuf.toString('base64'),
            maxTokens: 160, timeoutMs: PASS2_BUDGET_MS, enableLoopGuard: false,
          });
          p2Cost += listPriceCost(r, 420);
          if (!r.raw_valid_json || !r.parsed) {
            if (String(r.error || '').includes('timeout') || String(r.error || '').includes('abort')) p2TimedOut += 1;
            return { kind: cand.kind, orig_name: cand.ref.n || cand.ref.d, item_idx: cand.kind === 'item' ? cand.ref.idx : null, status: 'timeout_keep', final_name: cand.ref.n || '', user_action: 'none', reason: r.error || 'parse_fail', ms: r.latency_ms };
          }
          const st = String(r.parsed.s || r.parsed.status || 'confirmed').toLowerCase().trim();
          const fn = String(r.parsed.n || r.parsed.final_name || cand.ref.n || '').trim();
          const ua = String(r.parsed.a || r.parsed.user_action || 'none').toLowerCase().trim();
          const re = String(r.parsed.r || r.parsed.reason || '').trim();
          return { kind: cand.kind, orig_name: cand.ref.n || cand.ref.d, item_idx: cand.kind === 'item' ? cand.ref.idx : null, status: st, final_name: fn, user_action: ua, reason: re, ms: r.latency_ms };
        } catch (e) {
          p2TimedOut += 1;
          return { kind: cand.kind, orig_name: cand.ref.n || cand.ref.d, item_idx: cand.kind === 'item' ? cand.ref.idx : null, status: 'timeout_keep', final_name: cand.ref.n || '', user_action: 'none', reason: String(e?.message || e).slice(0, 80), ms: Date.now() - p2Start };
        }
      }));
    }
    const p2WallMs = chosen.length > 0 ? (Date.now() - p2Start) : 0;

    // Apply Pass 2 decisions to produce final item list
    const finalItems = [];
    const decByIdx = new Map();
    for (const d of p2Decisions) {
      if (d.kind === 'item' && d.item_idx !== null) decByIdx.set(d.item_idx, d);
    }
    for (const it of p1Items) {
      const d = decByIdx.get(it.idx);
      if (!d || d.status === 'timeout_keep' || d.status === 'confirmed') {
        finalItems.push({ n: it.n, status: d ? d.status : 'p1_kept', user_action: 'none', c: it.c, e: it.e, u: it.u });
      } else if (d.status === 'rejected') {
        // drop hallucinated/non-food item
      } else if (d.status === 'corrected' && d.final_name) {
        finalItems.push({ n: d.final_name, status: 'corrected', orig: it.n, user_action: 'none', c: it.c, e: it.e, u: it.u });
      } else if (d.status === 'needs_user') {
        finalItems.push({ n: d.final_name || it.n, status: 'needs_user', user_action: d.user_action || 'move_closer', c: it.c, e: it.e, u: it.u });
      } else {
        finalItems.push({ n: it.n, status: 'p1_kept', user_action: 'none', c: it.c, e: it.e, u: it.u });
      }
    }
    // Add newly identified unidentified_objects from Pass 2
    for (const d of p2Decisions) {
      if (d.kind === 'unid' && (d.status === 'confirmed' || d.status === 'corrected') && d.final_name) {
        finalItems.push({ n: d.final_name, status: 'added_from_unid', user_action: 'none', c: 0.7, e: '', u: 'unlabelled' });
      }
    }

    results[im.id] = {
      id: im.id, dataset: im.dataset, scene_type: im.scene_type,
      p1_wall_ms: p1WallMs, p2_wall_ms: p2WallMs, total_wall_ms: p1WallMs + p2WallMs,
      p1_cost_usd: Number(tileRes.reduce((s, t) => s + t.cost_usd, 0).toFixed(7)),
      p2_cost_usd: Number(p2Cost.toFixed(7)),
      p1_calls: tileRes.length, p2_calls: chosen.length, p2_timed_out: p2TimedOut,
      p1_invalid: tileRes.some((t) => !t.valid), p1_loop: tileRes.some((t) => t.loop),
      p1_item_count: p1Items.length, p1_unid_count: p1Unid.length,
      flagged_count: flagged.length, sent_to_p2: chosen.length,
      p1_items: p1Items, p2_decisions: p2Decisions, final_items: finalItems,
    };
    if ((idx + 1) % 10 === 0 || idx + 1 === images.length) {
      console.log(`  [E20] ${idx + 1}/${images.length} last=${im.id} p1=${p1WallMs}ms p2=${p2WallMs}ms flagged=${flagged.length}(sent=${chosen.length}) to=${p2TimedOut}`);
    }
  }

  const outPath = path.join(OUT_DIR, 'e20_raw.json');
  fs.writeFileSync(outPath, JSON.stringify({ locked_sha256: LOCK_SHA, provider: PROVIDER.provider, model: PROVIDER.model, pass2_cap: PASS2_CAP, pass2_budget_ms: PASS2_BUDGET_MS, conf_flag_thr: CONF_FLAG_THR, image_count: images.length, results }, null, 2));
  console.log(`Saved ${outPath}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
