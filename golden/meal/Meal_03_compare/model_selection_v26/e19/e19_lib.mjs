#!/usr/bin/env node
/**
 * E19 shared v0.1 helpers (does NOT mutate frozen v0 files in e15_e16a/e16c/e18).
 * - Unicode-safe normU() + CJK-bigram tokenizeU() + dedupeItemsU()
 * - Streaming anti-loop guard call1214Guarded() (Vercel deepseek-v4.1-flash-1214)
 * - Official Vercel /models pricing calculator
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  LOCK_SHA, WT, IMAGES_DIR, sharp, buildGt, iou, r4, median, pct, providerConfig,
} from '../e15_e16a/e15_lib.mjs';

export { LOCK_SHA, WT, IMAGES_DIR, sharp, buildGt, iou, r4, median, pct, providerConfig };

export const ONLINE_DIR = '/var/tmp/v27_online_candidates';

// Official Vercel AI Gateway /models pricing for deepseek/deepseek-v4.1-flash-1214 ($ per token)
export const PRICE = {
  input_uncached: 0.00000025, // $0.25 / 1M
  input_cached: 0.000000005,  // $0.005 / 1M
  output: 0.000001,           // $1.00 / 1M
};

export const ANTI_LOOP_RULE =
  'List each distinct item ONCE; never repeat items or enumerate variants not visibly printed; close the JSON immediately when done.';

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const COMBINING_RE = /[\u0300-\u036f]/g;

/** Fold diacritics on Latin letters while preserving non-Latin scripts (CJK, Kana, Hangul, Arabic, Thai, etc.). */
export function normU(s) {
  const nfkc = String(s || '').normalize('NFKC').toLowerCase().trim();
  if (!nfkc) return '';
  // Only strip combining marks from Latin characters (keep CJK/Kana dakuten & other scripts intact)
  let folded = '';
  for (const ch of nfkc) {
    if (ch <= '\u024f') {
      folded += ch.normalize('NFD').replace(COMBINING_RE, '');
    } else {
      folded += ch;
    }
  }
  return folded.replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Tokenize Latin words (len>=2) and CJK runs as character bigrams (unigram if len==1). */
export function tokenizeU(s) {
  const n = normU(s);
  const out = new Set();
  if (!n) return out;
  for (const part of n.split(' ')) {
    if (!part) continue;
    if (CJK_RE.test(part)) {
      const chars = [...part];
      if (chars.length === 1) {
        out.add(chars[0]);
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          out.add(chars[i] + chars[i + 1]);
        }
      }
    } else if (part.length >= 2) {
      out.add(part);
    }
  }
  return out;
}

export function jaccardU(a, b) {
  const ta = tokenizeU(a), tb = tokenizeU(b);
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const w of ta) if (tb.has(w)) hit += 1;
  return hit / (ta.size + tb.size - hit);
}

/** Unicode-safe dedupe keeping the more specific phrasing on >=0.65 Jaccard match. */
export function dedupeItemsU(rawItems) {
  const kept = [];
  for (const item of rawItems || []) {
    const clean = String(typeof item === 'string' ? item : (item?.label ?? item?.name ?? item?.dish ?? item?.food_name ?? ''))
      .replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const cn = normU(clean);
    if (!cn) continue;
    // Require at least 2 codepoints for pure Latin noise, allow 1+ char CJK words if meaningful
    if (!CJK_RE.test(cn) && cn.length < 2) continue;
    const idx = kept.findIndex((k) => {
      const kn = normU(k);
      if (kn === cn) return true;
      // Avoid merging very short distinct CJK dish names like 羊骨 / 羊皮 / 羊肝
      if (CJK_RE.test(cn) && CJK_RE.test(kn) && [...cn].length <= 4 && [...kn].length <= 4) {
        return kn === cn;
      }
      return jaccardU(k, clean) >= 0.65;
    });
    if (idx < 0) {
      kept.push(clean);
    } else if (clean.length > kept[idx].length) {
      kept[idx] = clean;
    }
  }
  return kept;
}

export function aliasMatchU(pred, aliases) {
  const p = normU(pred);
  if (!p) return false;
  return (aliases || []).some((a) => {
    const an = normU(a);
    return an && (an === p || an.includes(p) || p.includes(an));
  });
}

export function dishMatchU(pred, gtName) {
  const p = normU(pred), g = normU(gtName);
  if (!p || !g) return false;
  if (p === g || p.includes(g) || g.includes(p)) return true;
  const tp = tokenizeU(p), tg = tokenizeU(g);
  if (!tp.size || !tg.size) return false;
  let hit = 0;
  for (const w of tg) if (tp.has(w)) hit += 1;
  return (hit / tg.size) >= 0.6 && (hit / Math.min(tp.size, tg.size)) >= 0.6;
}

export function calcCostUsd(usage, gatewayCost) {
  if (gatewayCost !== null && gatewayCost !== undefined && Number.isFinite(Number(gatewayCost))) {
    return Number(gatewayCost);
  }
  if (!usage) return 0;
  const promptTok = Number(usage.prompt_tokens) || 0;
  const cachedTok = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0) || 0;
  const uncachedTok = Math.max(0, promptTok - cachedTok);
  const outTok = Number(usage.completion_tokens) || 0;
  return (uncachedTok * PRICE.input_uncached) + (cachedTok * PRICE.input_cached) + (outTok * PRICE.output);
}

/**
 * Extract completed string or object entries from the `"items":[...]` JSON array
 * while streaming. Returns normalized array of strings.
 */
function extractStreamItems(raw) {
  const keyIdx = raw.search(/"items"\s*:\s*\[/);
  if (keyIdx < 0) return [];
  const start = raw.indexOf('[', keyIdx);
  if (start < 0) return [];
  const items = [];
  let i = start + 1;
  const n = raw.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(raw[i])) i += 1;
    if (i >= n || raw[i] === ']') break;
    if (raw[i] === '"') {
      let j = i + 1;
      let escaped = false;
      while (j < n) {
        const ch = raw[j];
        if (escaped) { escaped = false; j += 1; continue; }
        if (ch === '\\') { escaped = true; j += 1; continue; }
        if (ch === '"') break;
        j += 1;
      }
      if (j >= n) break; // incomplete string
      try {
        items.push(JSON.parse(raw.slice(i, j + 1)));
      } catch { /* skip malformed */ }
      i = j + 1;
    } else if (raw[i] === '{') {
      let j = i + 1, depth = 1, inStr = false, escaped = false;
      while (j < n && depth > 0) {
        const ch = raw[j];
        if (inStr) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inStr = false;
        } else {
          if (ch === '"') inStr = true;
          else if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
        }
        j += 1;
      }
      if (depth !== 0) break; // incomplete object
      try {
        const obj = JSON.parse(raw.slice(i, j));
        items.push(obj);
      } catch { /* skip malformed */ }
      i = j;
    } else {
      break;
    }
  }
  return items;
}

function itemLabel(x) {
  if (typeof x === 'string') return x.trim();
  if (x && typeof x === 'object') return String(x.label ?? x.name ?? x.dish ?? x.food_name ?? '').trim();
  return '';
}

function detectLoopReason(items) {
  if (items.length < 3) return null;
  const labels = items.map((x) => normU(itemLabel(x))).filter(Boolean);
  if (labels.length < 3) return null;

  // Rule 1: any normalized item appears >= 3 times
  const counts = new Map();
  for (const l of labels) {
    const c = (counts.get(l) || 0) + 1;
    if (c >= 3) return `repeat_item_3x:${l.slice(0, 32)}`;
    counts.set(l, c);
  }

  // Rule 2: exact 2-5 item cycle repeats consecutively
  const len = labels.length;
  for (let k = 2; k <= 5; k += 1) {
    if (len >= k * 2) {
      let same = true;
      for (let j = 0; j < k; j += 1) {
        if (labels[len - 1 - j] !== labels[len - 1 - j - k]) { same = false; break; }
      }
      if (same) return `cycle_${k}:${labels.slice(len - k).join('|').slice(0, 48)}`;
    }
  }

  // Rule 3: >12 items sharing same 3-char non-Latin prefix in a 20-item sliding window
  const win = labels.slice(-20);
  if (win.length >= 13) {
    const prefCounts = new Map();
    for (const l of win) {
      const noSpace = l.replace(/\s+/g, '');
      const chars = [...noSpace];
      if (chars.length >= 3 && CJK_RE.test(noSpace)) {
        const pref = chars.slice(0, 3).join('');
        const c = (prefCounts.get(pref) || 0) + 1;
        if (c > 12) return `cjk_prefix_loop:${pref}(${c}/20)`;
        prefCounts.set(pref, c);
      }
    }
  }
  return null;
}

export function parseJsonSafe(raw) {
  let s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  const body = s.slice(a, b + 1);
  try { return JSON.parse(body); } catch {
    try { return JSON.parse(body.replace(/,\s*([}\]])/g, '$1')); } catch { return null; }
  }
}

/**
 * Streaming Vercel deepseek-v4.1-flash-1214 call with anti-loop guard & usage/cost tracking.
 * Always returns an object (never throws on loop abort or JSON parse failure).
 */
export async function call1214Guarded({
  system, user, imageB64, maxTokens = 2560, timeoutMs = 45000, enableLoopGuard = true,
}) {
  const cfg = providerConfig();
  const body = {
    model: cfg.model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: [
        { type: 'text', text: user },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageB64}` } },
      ] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxTokens,
    temperature: 0.1,
    thinking: { type: 'disabled' },
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
  };
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  let raw = '', usage = null, ttftMs = null, servedModel = null, finishReason = null;
  let gatewayCost = null, loopReason = null, httpStatus = null, netError = null;
  let lastCheckedLen = 0;

  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    httpStatus = res.status;
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      netError = `HTTP ${res.status}: ${txt.slice(0, 200)}`;
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const handle = (line) => {
        const s = line.trim();
        if (!s.startsWith('data:')) return;
        const p = s.slice(5).trim();
        if (!p || p === '[DONE]') return;
        let ev; try { ev = JSON.parse(p); } catch { return; }
        if (ev.error) { netError = JSON.stringify(ev.error).slice(0, 200); return; }
        if (ev.model) servedModel = ev.model;
        if (ev.usage) usage = ev.usage;
        const gwCost = ev.choices?.[0]?.delta?.provider_metadata?.gateway?.cost
          ?? ev.provider_metadata?.gateway?.cost
          ?? ev.usage?.cost;
        if (gwCost !== undefined && gwCost !== null && Number.isFinite(Number(gwCost))) {
          gatewayCost = Number(gwCost);
        }
        const fr = ev.choices?.[0]?.finish_reason;
        if (fr) finishReason = fr;
        const d = ev.choices?.[0]?.delta?.content;
        if (typeof d === 'string' && d) {
          raw += d;
          if (ttftMs === null) ttftMs = Date.now() - started;
          if (enableLoopGuard && raw.length - lastCheckedLen >= 40) {
            lastCheckedLen = raw.length;
            const streamItems = extractStreamItems(raw);
            const reason = detectLoopReason(streamItems);
            if (reason) {
              loopReason = reason;
              ctrl.abort(new Error(`loop_guard:${reason}`));
            }
          }
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          handle(buf.slice(0, nl).replace(/\r$/, ''));
          buf = buf.slice(nl + 1);
        }
      }
      if (buf.trim()) handle(buf);
    }
  } catch (e) {
    if (!loopReason) {
      netError = String(e?.message || e).slice(0, 200);
    }
  } finally {
    clearTimeout(timer);
  }

  const totalMs = Date.now() - started;
  const parsed = !loopReason ? parseJsonSafe(raw) : null;
  const rawValidJson = parsed !== null && !netError && !loopReason;
  const truncated = finishReason === 'length';
  let recovered = false;
  let finalObj = parsed;
  let recoveredEntries = [];

  if (!rawValidJson) {
    recoveredEntries = extractStreamItems(raw);
    if (recoveredEntries.length > 0) {
      recovered = true;
      finalObj = { items: recoveredEntries };
    }
  }

  // Estimate completion tokens if aborted mid-stream before final usage SSE chunk
  const estOutTok = usage?.completion_tokens ?? Math.max(0, Math.round(raw.length / 2.8));
  const estPromptTok = usage?.prompt_tokens ?? null;
  const costUsd = usage
    ? calcCostUsd(usage, gatewayCost)
    : ((estPromptTok || 1200) * PRICE.input_uncached + estOutTok * PRICE.output);

  return {
    provider: cfg.provider,
    model: cfg.model,
    served_model: servedModel,
    http_status: httpStatus,
    latency_ms: totalMs,
    ttft_ms: ttftMs,
    finish_reason: finishReason,
    raw_valid_json: rawValidJson,
    truncated,
    loop_detected: Boolean(loopReason),
    loop_reason: loopReason,
    recovered_from_loop: recovered && (Boolean(loopReason) || truncated || !rawValidJson),
    usage_exact: Boolean(usage),
    prompt_tokens: usage?.prompt_tokens ?? null,
    cached_tokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
    output_tokens: usage?.completion_tokens ?? estOutTok,
    gateway_cost_usd: gatewayCost,
    cost_usd: Number(costUsd.toFixed(7)),
    error: netError,
    parsed: finalObj,
    raw: raw.length > 6000 ? raw.slice(0, 3000) + '\n...<TRUNC>...\n' + raw.slice(-2000) : raw,
  };
}

/** Load fixed E19 40-image dataset (or custom --manifest for future v2.7 rerun). */
export function loadDataset({ manifestPath = null } = {}) {
  if (manifestPath) {
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const dir = path.dirname(manifestPath);
    return m.images.map((im) => ({
      id: im.image_id,
      dataset: 'custom_manifest',
      scene_type: im.scene_type,
      file: path.isAbsolute(im.filename || im.image_filename || '')
        ? (im.filename || im.image_filename)
        : path.join(dir, 'images', im.filename || im.image_filename),
      has_gt: true,
    }));
  }

  const { manifest } = buildGt();
  const images = [];
  for (const im of manifest.images) {
    const scene = (im.image_id === 'FRG_11' || im.density_class === 'empty_0')
      ? 'empty'
      : String(im.environment || '').startsWith('supermarket') ? 'shelf' : 'fridge';
    images.push({
      id: im.image_id,
      dataset: 'v26',
      scene_type: scene,
      file: path.join(IMAGES_DIR, im.image_filename),
      has_gt: true,
    });
  }
  const menus = [
    ['MENU_S3_P1', 'golden/meal/Meal_03_compare/set3_restaurant_menu_page1.jpg'],
    ['MENU_S3_P2', 'golden/meal/Meal_03_compare/set3_restaurant_menu_page2.jpg'],
    ['MENU_S4_BEV', 'golden/meal/Meal_03_compare/set4_juice_and_beverage_list.jpg'],
    ['MENU_S5_BANNER', 'golden/meal/Meal_03_compare/set5_restaurant_banner_menu.jpg'],
  ];
  for (const [id, rel] of menus) {
    images.push({ id, dataset: 'v26_menu', scene_type: 'menu', file: path.join(WT, rel), has_gt: true });
  }
  const srcs = JSON.parse(fs.readFileSync(path.join(ONLINE_DIR, 'sources.json'), 'utf8'));
  for (const s of srcs) {
    images.push({
      id: path.basename(s.file, path.extname(s.file)),
      dataset: 'v27_online',
      scene_type: s.scene_type,
      file: path.join(ONLINE_DIR, s.file),
      has_gt: false,
    });
  }
  return images;
}

const PKG_WORDS_RE = /\b(jar|bottle|bag|pack|box|can|tub|loaf|tin|carton|pouch|wrapped|sliced|frozen|bar|roll|rolls|biscuit|biscuits|bread|cheese|sausage|spread|sauce|oil|honey|mustard|yogurt|milk|ice\s*cream)\b/i;

/** v0.2: exact-normU dedupe for printed menus/text lists (preserves distinct pairs like PAKET AYAM vs PAKET UDUK AYAM). */
export function dedupeExactNormU(rawItems) {
  const kept = [];
  const indexByNorm = new Map();
  for (const item of rawItems || []) {
    const clean = String(typeof item === 'string' ? item : (item?.label ?? item?.name ?? item?.dish ?? item?.food_name ?? ''))
      .replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const cn = normU(clean);
    if (!cn) continue;
    if (!CJK_RE.test(cn) && cn.length < 2) continue;
    const idx = indexByNorm.get(cn);
    if (idx === undefined) {
      indexByNorm.set(cn, kept.length);
      kept.push(clean);
    } else if (clean.length > kept[idx].length) {
      kept[idx] = clean;
    }
  }
  return kept;
}

/** Content-driven text/menu-list detector (no scene label). */
export function isTextList(rawItems) {
  const strs = (rawItems || []).map((item) =>
    String(typeof item === 'string' ? item : (item?.label ?? item?.name ?? item?.dish ?? item?.food_name ?? '')).trim()
  ).filter(Boolean);
  if (strs.length < 18) return false;
  let pkgHits = 0, capsOrCjk = 0;
  for (const s of strs) {
    if (PKG_WORDS_RE.test(s)) pkgHits += 1;
    const letters = s.replace(/[^\p{L}]/gu, '');
    const isAllCaps = letters.length >= 4 && letters === letters.toUpperCase() && /[A-Z]/.test(letters);
    if (isAllCaps || CJK_RE.test(s)) capsOrCjk += 1;
  }
  const pkgFrac = pkgHits / strs.length;
  const capsCjkFrac = capsOrCjk / strs.length;
  return (pkgFrac < 0.15) && (capsCjkFrac >= 0.30 || strs.length >= 25);
}

/** v0.2 smart dedupe: exact-normU for text/menu lists, Jaccard >= 0.65 for visual items. */
export function dedupeSmartV02(rawItems, mode = 'auto') {
  if (mode === 'text') return dedupeExactNormU(rawItems);
  if (mode === 'visual') return dedupeItemsU(rawItems);
  return isTextList(rawItems) ? dedupeExactNormU(rawItems) : dedupeItemsU(rawItems);
}
