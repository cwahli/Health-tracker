#!/usr/bin/env node
/**
 * Contract #934 follow-up — Live Compare two-pass progressive streaming latency bench.
 *
 * Compares the full single-pass compare_live scan against the two-pass
 * progressive pass1 (lean box/rank/level schema streamed item-by-item) +
 * background pass2 clinical enrichment across 512/640/768/1024px long edges
 * on the live_food_720p keyframes and two golden menu images.
 *
 * Also measures the server.ts skipThinking before/after latency (default
 * dynamic thinking vs explicit thinkingBudget:0 with MINIMAL fallback).
 *
 * Direct Gemini adapter mirrors server.ts config/fallback; zero barcode /
 * Open Food Facts / external catalog calls. GEMINI_API_KEY is read from env or
 * loaded at runtime from /home/agentuser/apps/Health-tracker/.env (never printed).
 *
 * Usage:
 *   node --import tsx scripts/bench-live-compare-latency.mjs \
 *     --keyframes=kf02,kf05,kf08,kf10 --resolutions=512,640,768,1024 \
 *     --modes=full,progressive --out=.cache/live-compare/latency_bench.json \
 *     --mdOut=golden/meal/Meal_03_compare/live_speed_latency_bench.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, '.cache/live-compare');

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : true;
}

const RESOLUTIONS = String(arg('resolutions', '512,640,768,1024')).split(',').map(Number).filter((n) => n > 0);
const KEYFRAMES = String(arg('keyframes', 'kf02,kf05,kf08,kf10')).split(',').map((s) => s.trim()).filter(Boolean);
const MODES = String(arg('modes', 'full,progressive')).split(',').map((s) => s.trim()).filter(Boolean);
const MODEL = String(arg('model', 'gemini-3.5-flash-lite'));
const OUT = path.resolve(ROOT, String(arg('out', '.cache/live-compare/latency_bench.json')));
const MD_OUT = path.resolve(ROOT, String(arg('mdOut', 'golden/meal/Meal_03_compare/live_speed_latency_bench.md')));
const SKIP_THINKING_PROBE = arg('thinkingProbe', '1') !== '0';
const DRY = Boolean(arg('dry', false));
const RESUME = arg('resume', '0') === '1';
// Contract #934 speed addendum: opt-in OpenKodo OpenAI-compatible vision
// harness (DeepSeek + Z.ai GLM candidate D) + zero-RPD Live WebSocket probes.
const OPENKODO_BENCH = arg('openkodo', '1') !== '0';
const OPENKODO_RESOLUTIONS = String(arg('openkodoResolutions', arg('resolutions', '512,640,768,1024')))
  .split(',').map(Number).filter((n) => n > 0);
const OPENKODO_MODES = String(arg('openkodoModes', 'single,full')).split(',').map((s) => s.trim()).filter(Boolean);
const OPENKODO_MODEL_EXPLICIT = process.argv.slice(2).some((a) => a === '--openkodoModel' || a.startsWith('--openkodoModel='));
const OPENKODO_MODEL = String(arg('openkodoModel', 'deepseek-v4.1-flash-1214'));
// Addendum 2 (zero new key): test glm-5.3-flash (natively multimodal) as
// candidate D in the same run as deepseek-v4.1-flash-1214.
const OPENKODO_MODELS = String(arg('openkodoModels', OPENKODO_MODEL_EXPLICIT ? OPENKODO_MODEL : 'deepseek-v4.1-flash-1214,glm-5.3-flash'))
  .split(',').map((s) => s.trim()).filter(Boolean);
const OPENKODO_BASE = String(arg('openkodoBase', process.env.OPENKODO_BASE_URL || 'https://api.openkodo.dev/v1')).replace(/\/+$/, '');
const LIVE_PROBE = arg('liveProbe', '1') !== '0';
const LIVE_PROBE_MODEL = String(arg('liveProbeModel', 'gemini-3.8-live'));
// Addendum 2: drop-in gemini-live-1 voice upgrade probe on BidiGenerateContent.
const LIVE_VOICE_PROBE = arg('liveVoiceProbe', '1') !== '0';
const LIVE_VOICE_PROBE_MODELS = String(arg('liveVoiceModels', 'gemini-live-1'))
  .split(',').map((s) => s.trim()).filter(Boolean);
const LIVE_VOICE_THINKING = String(arg('liveVoiceThinking', 'omit'));
const GEMINI_BENCH = arg('gemini', '1') !== '0';

const MENU_IMAGES = [
  { id: 'menu1', file: 'golden/meal/Meal_03_compare/set3_restaurant_menu_page1.jpg', groups: [] },
  { id: 'menu2', file: 'golden/meal/Meal_03_compare/set3_restaurant_menu_page2.jpg', groups: [] },
];

const BENCH_PROFILE = {
  name: 'Clinical Benchmark Patient', age: 38, gender: 'male', weight: 78, height: 175, language: 'en',
  dailyNutrientTargets: {
    calories: 1800, saturatedFat: 20, sodium: 2300, protein: 120, carbohydrates: 200,
    totalFibre: 30, addedSugar: 30, potassium: 3500, solubleFibre: 7, transFat: 0,
  },
  topNutrientsToMonitor: ['saturatedFat', 'addedSugar', 'calories', 'sodium', 'protein'],
  threeDayExcesses: {
    saturatedFat: 38, addedSugar: 50, calories: 39, sodium: 30,
    protein: -17, totalFibre: -26, carbohydrates: 32,
  },
};

// Same M0b keyframe expectation groups (recall / empty-ghost scoring).
const KEYFRAME_EXPECTATIONS = {
  kf01: { groups: [['olive'], ['feta', 'cheese'], ['salami', 'chorizo', 'sausage', 'meat'], ['dip', 'hummus', 'pesto', 'tzatziki']] },
  kf02: { groups: [['olive'], ['jam', 'honey', 'mustard', 'sauce', 'pesto', 'tahini', 'spread'], ['mayonnaise', 'mayo', 'dressing', 'sauce'], ['bottle', 'oil', 'vinegar', 'soy', 'juice']] },
  kf03: { groups: [['bun', 'bread', 'cake', 'pastry'], ['container', 'tub', 'butter', 'margarine', 'spread'], ['bag', 'salad', 'vegetable', 'lettuce', 'greens']] },
  kf04: { groups: [['can', 'soda', 'cola', 'drink', 'energy']] },
  kf05: { groups: [['fish', 'salmon', 'fillet', 'chicken', 'meat'], ['pack', 'bag', 'wrap', 'dumpling', 'frozen', 'fillet']] },
  kf06: { groups: [['fries', 'potato', 'chips', 'frozen', 'vegetable', 'mix', 'bag']] },
  kf07: { groups: [], nearEmpty: true, maxItems: 2 },
  kf08: { groups: [['pea', 'bean', 'broccoli', 'cauliflower', 'vegetable', 'spinach', 'green', 'mixed']] },
  kf09: { groups: [['shrimp', 'prawn', 'seafood'], ['meat', 'beef', 'pork', 'chicken', 'steak', 'ribs']] },
  kf10: { groups: [], empty: true, maxItems: 0 },
  kf11: { groups: [], empty: true, maxItems: 0 },
  kf12: { groups: [['olive'], ['jam', 'honey', 'mustard', 'sauce', 'pesto', 'tahini', 'spread'], ['mayonnaise', 'mayo', 'dressing', 'sauce'], ['bottle', 'oil', 'vinegar', 'soy', 'juice']] },
};

function loadGeminiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  if (process.env.GOOGLE_API_KEY) return process.env.GOOGLE_API_KEY;
  const envPath = '/home/agentuser/apps/Health-tracker/.env';
  if (fs.existsSync(envPath)) {
    const text = fs.readFileSync(envPath, 'utf8');
    const m = text.match(/^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*(.*)\s*$/m);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
  }
  throw new Error('GEMINI_API_KEY not set and not found in /home/agentuser/apps/Health-tracker/.env');
}

async function resizedPayload(fileAbs, longEdge) {
  const buf = fs.readFileSync(fileAbs);
  const meta = await sharp(buf).metadata();
  const long = Math.max(meta.width || 1, meta.height || 1);
  const scale = longEdge / long;
  const resized = scale < 1
    ? await sharp(buf).resize({ width: Math.round((meta.width || 1) * scale), withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()
    : buf;
  return { dataUrl: `data:image/jpeg;base64,${resized.toString('base64')}`, bytes: resized.length, width: meta.width, height: meta.height };
}

function tokens(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length > 1);
}
function groupFound(label, keywords) {
  const toks = tokens(label);
  return keywords.some((kw) => toks.some((tok) => tok === kw || tok.includes(kw) || kw.includes(tok)));
}
function round(n, d = 2) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return n;
  const p = 10 ** d;
  return Math.round(n * p) / p;
}
const avg = (arr) => (arr.length ? round(arr.reduce((a, b) => a + b, 0) / arr.length, 1) : null);
const p95 = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return round(s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], 1);
};

function isThinkingRejection(err) {
  // gemini-3.5-flash-lite rejects an explicit thinkingBudget:0 with a generic
  // 400 INVALID_ARGUMENT ("Request contains an invalid argument."), so any
  // 400 is treated as a possible thinking-config rejection and retried with
  // thinkingLevel MINIMAL / default thinking before surfacing the error.
  const msg = String(err?.message || err || '');
  const status = Number(err?.status || err?.code || 0);
  if (status === 400) return true;
  return /(?:400|INVALID_ARGUMENT|Bad Request)/i.test(msg)
    && /(?:thinking|budget|invalid argument|INVALID_ARGUMENT|Bad Request)/i.test(msg);
}

function isQuotaExhaustedError(err) {
  // Daily (RPD) exhaustion only — a transient per-minute 429 should still
  // retry normally. Gemini's daily 429 carries the day quota metric or a
  // multi-hour retry delay; RPM 429s say "per minute" and retry in seconds.
  const msg = typeof err === 'string' ? err : String(err?.message || err || '');
  if (/per day limit exceeded|GenerateRequestsPerDay|per day.*FreeTier|daily.*(?:limit|quota).*exceed/i.test(msg)) return true;
  const retry = msg.match(/retry in\s+([0-9.]+)\s*([hms])/i);
  if (retry) {
    const n = Number(retry[1]);
    const unit = retry[2].toLowerCase();
    if (unit === 'h' || (unit === 'm' && n >= 30)) return true;
  }
  return false;
}

function makeAdapter(ai, model) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withTimeout = (p, ms, label) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} after ${ms}ms`)), ms);
    Promise.resolve(p).then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
  let usage = null;
  const debugLog = [];
  // Remember which skipThinking shape this model accepts so subsequent calls
  // skip the rejected thinkingBudget:0 attempt (saves latency + RPM quota).
  let skipThinkingMode = null; // 'budget0' | 'minimal' | 'none'
  async function callOnce(args, cfg, stream) {
    const t0 = Date.now();
    const parts = (args.imagePayloads || []).map((p) => ({
      inlineData: { mimeType: 'image/jpeg', data: String(p).replace(/^data:[^;]+;base64,/, '') },
    }));
    parts.push({ text: args.promptText });
    const config = {
      systemInstruction: args.systemInstruction,
      responseMimeType: args.responseMimeType,
      responseSchema: args.responseSchema,
      temperature: args.temperature,
      maxOutputTokens: args.maxOutputTokens,
      ...(cfg.thinkingConfig ? { thinkingConfig: cfg.thinkingConfig } : {}),
    };
    if (!stream) {
      const res = await withTimeout(
        ai.models.generateContent({ model, contents: [{ role: 'user', parts }], config }),
        40000, 'gemini_nonstream_timeout',
      );
      usage = res.usageMetadata || null;
      return res.text || '';
    }
    const str = await withTimeout(
      ai.models.generateContentStream({ model, contents: [{ role: 'user', parts }], config }),
      15000, 'gemini_stream_open_timeout',
    );
    let text = '';
    try {
      const collect = (async () => {
        for await (const chunk of str) {
          const t = typeof chunk?.text === 'function' ? chunk.text() : chunk?.text;
          if (!t) continue;
          text += t;
          if (args.onStream) args.onStream(t, false);
          if (chunk?.usageMetadata) usage = chunk.usageMetadata;
        }
      })();
      await withTimeout(collect, 45000, 'gemini_stream_timeout');
    } catch (e) {
      // Gemini SDK throws when an SSE stream closes mid-buffer; if chunks were
      // already delivered, the streamed items remain valid Pass 1 input.
      if (/Incomplete JSON segment at the end/i.test(String(e?.message || e)) && text.trim()) {
        debugLog.push({ stage: args.logStagePrefix || 'probe', streamTruncatedRecovered: true, chars: text.length });
      } else {
        throw e;
      }
    }
    return text;
  }
  async function withThinkingFallback(args, stream, forceDefaultThinking = false) {
    const attempts = [];
    if (forceDefaultThinking) {
      attempts.push({});
    } else if (args.skipThinking) {
      if (skipThinkingMode === 'minimal') {
        attempts.push({ thinkingConfig: { thinkingLevel: 'MINIMAL' } });
        attempts.push({});
      } else if (skipThinkingMode === 'none') {
        attempts.push({});
      } else {
        attempts.push({ thinkingConfig: { thinkingBudget: 0 } });
        attempts.push({ thinkingConfig: { thinkingLevel: 'MINIMAL' } });
        attempts.push({});
      }
    } else {
      attempts.push({});
      attempts.push({ thinkingConfig: { thinkingLevel: 'MINIMAL' } });
      attempts.push({});
    }
    let lastErr;
    const attemptStart = Date.now();
    for (let i = 0; i < attempts.length; i++) {
      try {
        const out = await callOnce(args, attempts[i], stream);
        if (args.skipThinking && !forceDefaultThinking) {
          if (attempts[i].thinkingConfig?.thinkingLevel === 'MINIMAL') skipThinkingMode = 'minimal';
          else if (attempts[i].thinkingConfig?.thinkingBudget === 0) skipThinkingMode = 'budget0';
          else skipThinkingMode = 'none';
        }
        return out;
      } catch (e) {
        lastErr = e;
        debugLog.push({ stage: args.logStagePrefix || 'probe', attempt: i, ms: Date.now() - attemptStart, err: String(e?.message || e).slice(0, 120) });
        const nextIsThinking = i + 1 < attempts.length;
        if (isQuotaExhaustedError(e)) throw e;
        if (/gemini_(?:nonstream|stream_open|stream)_timeout/i.test(String(e?.message || e))) throw e;
        if (nextIsThinking && (isThinkingRejection(e) || /thinking/i.test(String(e?.message || '')))) {
          continue;
        }
        throw e;
      }
    }
    throw lastErr;
  }
  async function callUnifiedLLM(args) {
    const stream = typeof args.onStream === 'function';
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await withThinkingFallback(args, stream, Boolean(args.__defaultThinking));
      } catch (e) {
        lastErr = e;
        const msg = String(e?.message || e);
        if (isQuotaExhaustedError(e)) {
          debugLog.push({ stage: args.logStagePrefix || 'probe', quotaExhausted: true, err: msg.slice(0, 160) });
          throw e;
        }
        if (/gemini_(?:nonstream|stream_open|stream)_timeout/i.test(msg)) {
          debugLog.push({ stage: args.logStagePrefix || 'probe', hardTimeout: true, err: msg.slice(0, 160) });
          throw e;
        }
        const retryable = /429|503|500|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|quota|deadline|timeout|fetch failed/i.test(msg);
        debugLog.push({ stage: args.logStagePrefix || 'probe', outerAttempt: attempt, err: msg.slice(0, 160), retryable });
        if (!retryable || attempt === 2) throw e;
        await sleep(4000 * (attempt + 1));
      }
    }
    throw lastErr;
  }
  return { callUnifiedLLM, getUsage: () => usage, debugLog };
}

function loadOpenKodoKey() {
  if (process.env.OPENKODO_API_KEY && process.env.OPENKODO_API_KEY.trim()) return process.env.OPENKODO_API_KEY.trim();
  const cfgPath = path.join(process.env.HOME || '/home/agentuser', '.config/opencode/opencode.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const key = cfg?.provider?.openkodo?.options?.apiKey;
      if (typeof key === 'string' && key.trim()) return key.trim();
    } catch { /* ignore unreadable local config */ }
  }
  return '';
}

function makeOpenKodoAdapter({ key, base, model, thinkingModes = ['disabled', 'default', 'minimal'] }) {
  const debugLog = [];
  let usage = null;
  let thinkingMode = thinkingModes[0];
  const thinkingRejections = [];
  const bodyThinking = (mode) => {
    if (mode === 'disabled') return { type: 'disabled' };
    if (mode === 'minimal') return { type: 'minimal' };
    return undefined; // default / omitted
  };
  async function callUnifiedLLM(args) {
    const started = Date.now();
    const content = [{ type: 'text', text: args.promptText || '' }];
    for (const p of args.imagePayloads || []) {
      if (!p) continue;
      const url = typeof p === 'string'
        ? p
        : (p.dataUrl || p.url || `data:${p.mimeType || 'image/jpeg'};base64,${p.data}`);
      content.push({ type: 'image_url', image_url: { url } });
    }
    const stream = typeof args.onStream === 'function';
    let lastErr = null;
    for (let ti = 0; ti < thinkingModes.length; ti += 1) {
      const mode = thinkingMode && thinkingModes.includes(thinkingMode) ? thinkingMode : thinkingModes[ti];
      const body = {
        model,
        stream,
        max_tokens: args.maxOutputTokens || 4096,
        temperature: typeof args.temperature === 'number' ? args.temperature : 0.1,
        messages: [
          ...(args.systemInstruction ? [{ role: 'system', content: args.systemInstruction }] : []),
          { role: 'user', content },
        ],
      };
      const thinking = bodyThinking(mode);
      if (thinking) body.thinking = thinking;
      if (stream) body.stream_options = { include_usage: true };
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 90000);
      try {
        const res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const err = new Error(`OpenKodo HTTP ${res.status}: ${text.slice(0, 240)}`);
          err.status = res.status;
          const thinkingReject = (res.status === 400 || res.status === 422)
            && /(?:thinking|reasoning|invalid.*(?:type|param)|required)/i.test(text);
          debugLog.push({
            stage: args.logStagePrefix || 'openkodo',
            status: res.status,
            ms: Date.now() - started,
            thinkingMode: mode,
            thinkingRejected: thinkingReject,
            error: text.slice(0, 160),
          });
          if (thinkingReject && ti + 1 < thinkingModes.length) {
            const next = thinkingModes[ti + 1];
            thinkingRejections.push({ from: mode, to: next, status: res.status, error: text.slice(0, 160) });
            thinkingMode = next;
            lastErr = err;
            continue;
          }
          throw err;
        }
        thinkingMode = mode;
        if (!stream) {
          const j = await res.json();
          usage = j.usage || null;
          const t = j.choices?.[0]?.message?.content || '';
          const reasoning = j.choices?.[0]?.message?.reasoning_content || '';
          const endMs = Date.now() - started;
          debugLog.push({
            stage: args.logStagePrefix || 'openkodo',
            ms: endMs,
            endMs,
            chars: String(t).length,
            reasoningChars: String(reasoning).length,
            thinkingMode: mode,
            usage,
          });
          return typeof t === 'string' ? t : JSON.stringify(t);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let text = '';
        let reasoning = '';
        let finish = null;
        let firstStreamTokenAt = null;
        let firstContentAt = null;
        let lastTokenAt = null;
        let chunkCount = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let j;
            try { j = JSON.parse(payload); } catch { continue; }
            chunkCount += 1;
            const now = Date.now() - started;
            if (firstStreamTokenAt === null) firstStreamTokenAt = now;
            if (j.usage) usage = j.usage;
            const ch = j.choices?.[0];
            if (!ch) continue;
            if (ch.finish_reason) finish = ch.finish_reason;
            const delta = ch.delta?.content;
            if (delta) {
              if (firstContentAt === null) firstContentAt = now;
              lastTokenAt = now;
              const t = typeof delta === 'string' ? delta : JSON.stringify(delta);
              text += t;
              if (args.onStream) args.onStream(t, false);
            }
            const reasoningDelta = ch.delta?.reasoning_content;
            if (reasoningDelta) {
              lastTokenAt = now;
              reasoning += typeof reasoningDelta === 'string' ? reasoningDelta : JSON.stringify(reasoningDelta);
            }
          }
        }
        const endMs = Date.now() - started;
        debugLog.push({
          stage: args.logStagePrefix || 'openkodo',
          ms: endMs,
          endMs,
          firstChunkAt: firstContentAt,
          firstStreamTokenAt,
          firstContentAt,
          lastTokenAt,
          streamEndMs: endMs,
          chunkCount,
          finish,
          chars: text.length,
          reasoningChars: reasoning.length,
          thinkingMode: mode,
          usage,
        });
        return text;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new Error('OpenKodo: no thinking mode succeeded');
  }
  return {
    callUnifiedLLM,
    getUsage: () => usage,
    debugLog,
    getThinkingMode: () => thinkingMode,
    thinkingRejections,
  };
}

function boxStats(items) {
  const list = Array.isArray(items) ? items : [];
  let valid = 0;
  let tight = 0;
  let fullFrame = 0;
  let areaSum = 0;
  let areaN = 0;
  for (const it of list) {
    const b = it?.box_2d;
    if (!Array.isArray(b) || b.length !== 4) continue;
    const [ymin, xmin, ymax, xmax] = b.map(Number);
    const ok = [ymin, xmin, ymax, xmax].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000)
      && ymax > ymin && xmax > xmin;
    if (!ok) continue;
    valid += 1;
    const areaPct = ((ymax - ymin) * (xmax - xmin)) / 10000;
    areaSum += areaPct;
    areaN += 1;
    if (areaPct <= 35) tight += 1;
    if (areaPct > 50) fullFrame += 1;
  }
  return {
    boxCount: list.length,
    boxValid: valid,
    boxValidRate: list.length ? round(valid / list.length, 3) : null,
    boxTightCount: tight,
    boxAreaPctAvg: areaN ? round(areaSum / areaN, 1) : null,
    boxFullFrameCount: fullFrame,
  };
}

async function probeLiveSparseFrame({ apiKey, model, image, exp }) {
  const { GoogleGenAI, Modality } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: 30000, headers: { 'User-Agent': 'aistudio-build' } } });
  const probe = {
    model,
    imageId: image.id,
    transport: 'gemini-live websocket (compare_live session capacity, zero REST RPD)',
    connected: false,
    connectMs: null,
    sentAt: null,
    firstResponseMs: null,
    toolCallMs: null,
    toolName: null,
    items: [],
    labels: [],
    boxStats: boxStats([]),
    recallFound: 0,
    recallTotal: (exp.groups || []).length,
    audioChars: 0,
    textOut: '',
    error: null,
  };
  if (!apiKey) { probe.error = 'missing GEMINI_API_KEY'; return probe; }
  let session = null;
  let finishedResolve;
  const finished = new Promise((resolve) => { finishedResolve = resolve; });
  let sentAt = 0;
  let doneOnce = false;
  const finish = () => { if (!doneOnce) { doneOnce = true; try { finishedResolve(); } catch { /* ignore */ } } };
  try {
    const tConnect = Date.now();
    session = await ai.live.connect({
      model,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } } },
        systemInstruction: 'You are a live camera food scout. When you receive a camera frame and a request, call report_food_items immediately with every visible edible item and its tight box_2d [ymin,xmin,ymax,xmax] normalized 0-1000. Never invent items or box the shelf/door.',
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{
          functionDeclarations: [{
            name: 'report_food_items',
            description: 'Report every visible edible food item with its tight normalized box_2d.',
            parametersJsonSchema: {
              type: 'object',
              properties: {
                items: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      box_2d: { type: 'array', items: { type: 'integer' } },
                    },
                    required: ['label', 'box_2d'],
                  },
                },
              },
              required: ['items'],
            },
          }],
        }],
      },
      callbacks: {
        onopen: () => {
          probe.connected = true;
          probe.connectMs = Date.now() - tConnect;
        },
        onmessage: async (msg) => {
          const now = Date.now();
          if (probe.sentAt && probe.firstResponseMs === null) probe.firstResponseMs = now - probe.sentAt;
          const calls = msg?.toolCall?.functionCalls || [];
          for (const fc of calls) {
            if (fc?.name !== 'report_food_items') continue;
            probe.toolName = fc.name;
            if (probe.toolCallMs === null) probe.toolCallMs = now - probe.sentAt;
            const items = Array.isArray(fc?.args?.items) ? fc.args.items : [];
            probe.items = items.map((it) => ({
              label: String(it?.label || ''),
              box_2d: Array.isArray(it?.box_2d) ? it.box_2d.map(Number) : [],
            }));
            probe.labels = probe.items.map((it) => it.label).filter(Boolean);
            probe.boxStats = boxStats(probe.items);
            probe.recallFound = (exp.groups || []).filter((g) => probe.labels.some((l) => groupFound(l, g))).length;
            try {
              session?.sendToolResponse({
                functionResponses: [{ id: fc.id, name: fc.name, response: { ok: true, count: probe.items.length } }],
              });
            } catch { /* ignore */ }
            // One tool response is enough for the probe; finish once the
            // model completes its turn (or after a short grace below).
          }
          const sc = msg?.serverContent;
          const parts = sc?.modelTurn?.parts || [];
          for (const part of parts) {
            if (part?.inlineData?.data) probe.audioChars += String(part.inlineData.data).length;
            if (typeof part?.text === 'string') probe.textOut += part.text.slice(0, 400);
          }
          if (sc?.outputTranscription?.text) probe.textOut += sc.outputTranscription.text;
          if (sc?.turnComplete && (probe.toolCallMs !== null || probe.audioChars > 0)) finish();
        },
        onerror: (err) => {
          probe.error = String(err?.message || err).slice(0, 240);
          finish();
        },
        onclose: () => finish(),
      },
    });
    probe.sentAt = Date.now();
    sentAt = probe.sentAt;
    // Image + explicit prompt on the open Live WebSocket session as an
    // inlineData client turn (canonical Live API image input; zero REST
    // GenerateContent RPD). The previous sendRealtimeInput({video}) probe
    // returned "I cannot see any image", so send inlineData in the same turn.
    session.sendClientContent({
      turns: [{
        role: 'user',
        parts: [
          { inlineData: { data: image.base64, mimeType: 'image/jpeg' } },
          { text: 'List every visible edible food item in this camera frame as report_food_items(label, box_2d) with tight normalized 0-1000 boxes. Answer briefly by voice too.' },
        ],
      }],
      turnComplete: true,
    });
    await Promise.race([finished, new Promise((r) => setTimeout(r, 20000))]);
  } catch (err) {
    probe.error = String(err?.message || err).slice(0, 300);
  } finally {
    try { session?.close(); } catch { /* ignore */ }
  }
  if (probe.sentAt && probe.toolCallMs === null && probe.firstResponseMs === null && !probe.error) {
    probe.error = 'no_response_within_timeout';
  }
  return probe;
}

async function probeLiveVoiceCompare({ apiKey, model, thinkingStyle, manifest, profile, question }) {
  const { GoogleGenAI } = await import('@google/genai');
  const liveMod = await import('../server_gemini_live_ws.ts');
  const cleanManifest = liveMod.sanitizeCompareManifest(manifest);
  const systemInstruction = liveMod.buildCompareLiveSystemInstruction({
    profile,
    language: 'en',
    manifest: cleanManifest,
  });
  const config = liveMod.buildLiveConnectConfig({
    voice: 'Aoede',
    languageCode: 'en-US',
    systemInstruction,
    mode: 'compare_live',
  });
  if (thinkingStyle === 'minimal') config.thinkingConfig = { thinkingLevel: 'minimal' };
  if (thinkingStyle === 'omit') delete config.thinkingConfig;

  const probe = {
    model,
    mode: 'compare_live',
    transport: '/api/gemini/live-ws BidiGenerateContent (same config as relay; zero REST RPD)',
    thinkingLevel: config.thinkingConfig ? 'minimal' : 'omitted',
    connected: false,
    ready: false,
    connectMs: null,
    readyMs: null,
    setupComplete: false,
    setupCompleteMs: null,
    manifestInjected: false,
    manifestInjectionOk: false,
    manifestChars: 0,
    manifestError: null,
    question: String(question || ''),
    questionSent: false,
    firstResponseMs: null,
    firstAudioMs: null,
    firstTextMs: null,
    turnComplete: false,
    turnCompleteCount: 0,
    postToolTurnComplete: false,
    toolCalls: [],
    highlightFired: false,
    highlightIds: [],
    highlightValid: false,
    highlightMsAfterQuestion: null,
    highlightMsTotal: null,
    audioBytes: 0,
    textOut: '',
    error: null,
    pass: false,
  };
  if (!apiKey) { probe.error = 'missing GEMINI_API_KEY'; return probe; }
  let session = null;
  let doneResolve;
  const done = new Promise((resolve) => { doneResolve = resolve; });
  let finished = false;
  let followUpTimer = null;
  const finish = () => { if (!finished) { finished = true; try { doneResolve(); } catch { /* ignore */ } } };
  const started = Date.now();
  let sentQuestionAt = 0;
  const manifestIds = new Set((cleanManifest?.items || []).map((it) => it.id));
  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: 30000, headers: { 'User-Agent': 'aistudio-build' } } });
    const tConnect = Date.now();
    session = await ai.live.connect({
      model,
      config,
      callbacks: {
        onopen: () => {
          probe.connected = true;
          if (probe.connectMs === null) probe.connectMs = Date.now() - tConnect;
        },
        onmessage: (msg) => {
          const now = Date.now();
          if (probe.firstResponseMs === null) probe.firstResponseMs = now - started;
          if (msg?.setupComplete) {
            probe.setupComplete = true;
            probe.setupCompleteMs = now - started;
          }
          const calls = msg?.toolCall?.functionCalls || [];
          for (const fc of calls) {
            probe.toolCalls.push({ name: fc?.name, args: fc?.args });
            if (fc?.name === 'highlight') {
              probe.highlightFired = true;
              probe.highlightIds = Array.isArray(fc?.args?.ids) ? fc.args.ids : [];
              probe.highlightValid = probe.highlightIds.length > 0 && probe.highlightIds.every((id) => manifestIds.has(id));
              probe.highlightMsAfterQuestion = sentQuestionAt ? now - sentQuestionAt : null;
              probe.highlightMsTotal = now - started;
              try {
                session?.sendToolResponse({
                  functionResponses: [{ id: fc.id, name: fc.name, response: { ok: true, highlighted: probe.highlightIds } }],
                });
              } catch { /* ignore */ }
            }
          }
          const sc = msg?.serverContent;
          if (sc) {
            const parts = sc.modelTurn?.parts || [];
            for (const part of parts) {
              if (part?.inlineData?.data) {
                if (probe.firstAudioMs === null) probe.firstAudioMs = now - started;
                probe.audioBytes += String(part.inlineData.data).length;
              }
              if (typeof part?.text === 'string' && part.text) {
                if (probe.firstTextMs === null) probe.firstTextMs = now - started;
                probe.textOut += part.text.slice(0, 500);
              }
            }
            if (sc.outputTranscription?.text) {
              if (probe.firstTextMs === null) probe.firstTextMs = now - started;
              probe.textOut += sc.outputTranscription.text;
            }
            if (sc.turnComplete) {
              probe.turnComplete = true;
              probe.turnCompleteCount = (probe.turnCompleteCount || 0) + 1;
              // First turnComplete ends the highlight tool-call turn; if a
              // highlight fired, sendToolResponse was already queued, so keep
              // reading briefly for the spoken follow-up before closing.
              if (probe.turnCompleteCount >= 2) {
                probe.postToolTurnComplete = true;
                if (followUpTimer) { clearTimeout(followUpTimer); followUpTimer = null; }
                setTimeout(finish, 300);
              } else if (!probe.highlightFired || probe.firstAudioMs !== null || probe.textOut) {
                setTimeout(finish, 300);
              } else if (!followUpTimer) {
                // Highlight fired without spoken reply yet: wait briefly for
                // the post-toolResponse follow-up turn before closing.
                followUpTimer = setTimeout(finish, 4000);
              }
            }
          }
        },
        onerror: (err) => {
          probe.error = String(err?.message || err).slice(0, 400);
          finish();
        },
        onclose: (ev) => {
          if (probe.error === null && !probe.turnComplete) {
            probe.error = `closed before turnComplete${ev?.code ? ` (code ${ev.code})` : ''}${ev?.reason ? `: ${String(ev.reason).slice(0, 120)}` : ''}`;
          }
          finish();
        },
      },
    });
    probe.connected = true;
    if (probe.connectMs === null) probe.connectMs = Date.now() - tConnect;
    // live.connect resolved = same point the relay sends `ready` (before
    // Google's setupComplete frame arrives; recorded separately below).
    probe.ready = true;
    if (probe.readyMs === null) probe.readyMs = Date.now() - started;
    // (b) exact relay injection: sendClientContent role:user turnComplete:false.
    const injection = {
      turns: [{
        role: 'user',
        parts: [{
          text: `[COMPARE_MANIFEST_UPDATE] Latest scan manifest. Use these exact item ids for highlight(ids); call request_rescan() if the view has changed.\n${JSON.stringify(cleanManifest)}`,
        }],
      }],
      turnComplete: false,
    };
    probe.manifestChars = injection.turns[0].parts[0].text.length;
    try {
      session.sendClientContent(injection);
      probe.manifestInjected = true;
      probe.manifestInjectionOk = true;
    } catch (e) {
      probe.manifestError = String(e?.message || e).slice(0, 300);
    }
    await new Promise((r) => setTimeout(r, 600));
    // (c) owner's fridge question while the manifest is injected.
    sentQuestionAt = Date.now();
    session.sendRealtimeInput({ text: question });
    probe.questionSent = true;
    await Promise.race([done, new Promise((r) => setTimeout(r, 20000))]);
  } catch (e) {
    probe.error = String(e?.message || e).slice(0, 400);
  } finally {
    try { session?.close(); } catch { /* ignore */ }
  }
  probe.pass = probe.connected && probe.ready && probe.setupComplete && probe.manifestInjectionOk
    && !probe.error && probe.highlightFired && probe.highlightValid && probe.turnComplete;
  return probe;
}

function isWaterVesselLabel(label) {
  const text = String(label || '');
  if (/(?:\b(?:pitcher|carafe|kettle|jug|bouilloire|pichet)\b)/i.test(text)) return true;
  // Plain "water"/"water bottle|jug|pitcher" counts as water, but food labels
  // like "Water Spinach", "Watermelon", "Watercress" must never false-positive.
  return /\bwater\b/i.test(text) && !/\bwater\s*(?:spinach|cress|melon|chestnut|calamansi|dropwort|apple|pear|radish|bamboo|grass|leaf|leaves|plant|weed|sprout)/i.test(text);
}

function summarizeScan(exp, result, waterFlag) {
  const items = result?.items || [];
  const labels = items.map((i) => i.label);
  const groups = exp.groups || [];
  let found = 0;
  for (const g of groups) if (labels.some((l) => groupFound(l, g))) found += 1;
  const ranked = result?.ranked || [];
  const top = ranked.find((r) => r.rank === 1) || ranked[0] || null;
  const topItem = top ? items.find((i) => i.id === top.id) : null;
  const recItem = items.find((i) => i.id === result?.recommendedId) || topItem;
  const waterPitcherRank1 = Boolean(topItem && isWaterVesselLabel(topItem.label));
  const waterPitcherTop = waterPitcherRank1 || Boolean(recItem && isWaterVesselLabel(recItem.label));
  if (waterPitcherTop) waterFlag.count += 1;
  const emptyGhost = exp.maxItems != null && items.length > exp.maxItems ? Math.max(0, items.length - exp.maxItems) : 0;
  const boxes = boxStats(items);
  return {
    items: items.length,
    labels,
    topLabel: recItem?.label || '',
    rank1Label: topItem?.label || '',
    recallFound: found,
    recallTotal: groups.length,
    emptyGhost,
    emptyExpectation: exp.maxItems === 0,
    waterPitcherTop,
    waterPitcherRank1,
    ...boxes,
  };
}

/** Backfill TTFT / effective tok/s on older OpenKodo rows from adapter logs. */
function deriveOpenKodoMetrics(row) {
  if (!row || row.dry) return row;
  const logs = Array.isArray(row.adapterLog) ? row.adapterLog : [];
  const callLogs = logs.filter((l) => typeof l?.ms === 'number' && !l.thinkingRejected);
  const callLog = callLogs[callLogs.length - 1] || null;
  if (row.thinkingMode == null && callLog?.thinkingMode) row.thinkingMode = callLog.thinkingMode;
  const firstContent = callLog?.firstContentAt ?? callLog?.firstChunkAt ?? null;
  if (row.ttftMs == null && firstContent != null) row.ttftMs = firstContent;
  const endMs = callLog?.streamEndMs ?? callLog?.endMs ?? callLog?.ms ?? row.elapsedMs;
  if (row.streamEndMs == null && endMs != null) row.streamEndMs = endMs;
  const completion = callLog?.usage?.completion_tokens ?? null;
  if (row.completionTokens == null && completion != null) row.completionTokens = completion;
  if (row.reasoningTokens == null) {
    row.reasoningTokens = callLog?.usage?.completion_tokens_details?.reasoning_tokens ?? null;
  }
  if (row.effectiveTokPerSec == null && completion != null && row.ttftMs != null && endMs != null) {
    const windowSec = (endMs - row.ttftMs) / 1000;
    if (windowSec > 0.001) row.effectiveTokPerSec = round(completion / windowSec, 1);
  }
  if (!Array.isArray(row.thinkingRejections)) {
    row.thinkingRejections = logs.filter((l) => l?.thinkingRejected).map((l) => ({
      from: l.from ?? null, to: l.to ?? null, status: l.status ?? null, error: String(l.error || '').slice(0, 160),
    }));
  }
  return row;
}

async function run() {
  if (!fs.existsSync(path.join(CACHE_DIR, 'manifest.json'))) {
    throw new Error('missing .cache/live-compare/manifest.json; run scripts/fetch-live-compare-clip.mjs first');
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'manifest.json'), 'utf8'));
  const kfById = new Map(manifest.keyframes.map((k) => [k.id, k]));
  const images = [];
  for (const id of KEYFRAMES) {
    const k = kfById.get(id);
    if (!k) throw new Error(`unknown keyframe ${id}`);
    images.push({
      id,
      kind: 'keyframe',
      file: path.join(CACHE_DIR, k.file),
      exp: KEYFRAME_EXPECTATIONS[id] || { groups: [] },
    });
  }
  for (const m of MENU_IMAGES) {
    const file = path.join(ROOT, m.file);
    if (!fs.existsSync(file)) throw new Error(`missing golden menu image ${file}`);
    images.push({ id: m.id, kind: 'menu', file, exp: { groups: m.groups || [] } });
  }

  const ai = DRY ? null : new GoogleGenAI({ apiKey: loadGeminiKey(), httpOptions: { timeout: 35000, headers: { 'User-Agent': 'aistudio-build' } } });
  const { runLiveCompareScan, runLiveCompareScanStream } = await import('../src/server/food/liveCompareScan.ts');
  let prior = null;
  if (RESUME && fs.existsSync(OUT)) {
    try { prior = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch { prior = null; }
  }
  const rows = Array.isArray(prior?.rows) ? prior.rows.filter((r) => !r.dry) : [];
  const openkodoRows = Array.isArray(prior?.openkodoRows) ? prior.openkodoRows.map(deriveOpenKodoMetrics) : [];
  for (const r of [...rows, ...openkodoRows]) {
    if (!r || r.error) continue;
    const labels = Array.isArray(r.labels) ? r.labels : [];
    const topLabel = String(r.topLabel || '');
    const rank1Label = String(r.rank1Label || '');
    r.waterPitcherTop = isWaterVesselLabel(topLabel) || isWaterVesselLabel(rank1Label);
    r.waterPitcherRank1 = isWaterVesselLabel(rank1Label);
  }
  const geminiDone = new Set(rows.map((r) => `${r.imageId}|${r.resolution}|${r.mode}`));
  // Share one adapter per model across the whole matrix (like the long-lived
  // server process) so its remembered skipThinking shape is warm after the
  // first call and we do not pay a rejected thinkingBudget:0 attempt per row.
  const sharedAdapter = DRY ? null : makeAdapter(ai, MODEL);
  const waterFlag = { count: 0 };
  let calls = Number(prior?.apiCalls || 0);
  if (RESUME && (rows.length || openkodoRows.length)) console.log(`resume: loaded ${rows.length} gemini rows, ${openkodoRows.length} openkodo rows`);

  let geminiAborted = null;
  if (GEMINI_BENCH) {
  geminiOuter: for (const img of images) {
    for (const res of RESOLUTIONS) {
      const payloadInfo = await resizedPayload(img.file, res);
      for (const mode of MODES) {
        if (RESUME && geminiDone.has(`${img.id}|${res}|${mode}`)) continue;
        if (DRY) {
          rows.push({ imageId: img.id, kind: img.kind, resolution: res, bytes: payloadInfo.bytes, mode, dry: true });
          continue;
        }
        const adapter = sharedAdapter;
        const adapterLogStart = adapter.debugLog.length;
        const t0 = Date.now();
        let result = null;
        let events = [];
        let error = null;
        try {
          if (mode === 'full') {
            result = await runLiveCompareScan({
              imagePayloads: [payloadInfo.dataUrl],
              userProfile: BENCH_PROFILE,
              dailyNutrientTargets: BENCH_PROFILE.dailyNutrientTargets,
              engine: MODEL,
              callUnifiedLLM: adapter.callUnifiedLLM,
            });
            calls += 1;
          } else {
            const started = Date.now();
            let firstItemAt = null;
            let pass1At = null;
            let pass2At = null;
            const out = await runLiveCompareScanStream({
              imagePayloads: [payloadInfo.dataUrl],
              userProfile: BENCH_PROFILE,
              dailyNutrientTargets: BENCH_PROFILE.dailyNutrientTargets,
              engine: MODEL,
              callUnifiedLLM: adapter.callUnifiedLLM,
              runPass2: true,
              pass2Vision: false,
              // 'single' = 1 streamed HTTP call (items[] first, ranked[] in the
              // same response); 'progressive' = legacy 2-call two-pass.
              singleCall: mode === 'single',
              onEvent: (ev) => {
                events.push(ev.type);
                if (ev.type === 'item' && firstItemAt === null) firstItemAt = Date.now();
                if (ev.type === 'pass1_complete') pass1At = Date.now();
                if (ev.type === 'pass2_complete') pass2At = Date.now();
              },
            });
            calls += mode === 'single' ? 1 : 2;
            result = out.pass2 || out.pass1;
            result.meta.ttfiMs = firstItemAt === null ? null : firstItemAt - started;
            result.meta.pass1Ms = pass1At === null ? null : pass1At - started;
            result.meta.pass2Ms = pass2At === null ? null : pass2At - started;
          }
        } catch (e) {
          error = String(e?.message || e).slice(0, 300);
          if (isQuotaExhaustedError(e)) geminiAborted = error.slice(0, 300);
        }
        const summary = result ? summarizeScan(img.exp, result, waterFlag) : null;
        const row = {
          imageId: img.id,
          kind: img.kind,
          resolution: res,
          bytes: payloadInfo.bytes,
          mode,
          provider: 'gemini',
          model: MODEL,
          elapsedMs: Date.now() - t0,
          ttfiMs: mode !== 'full' ? (result?.meta?.ttfiMs ?? null) : null,
          pass1Ms: mode !== 'full' ? (result?.meta?.pass1Ms ?? null) : null,
          pass2Ms: mode !== 'full' ? (result?.meta?.pass2Ms ?? null) : null,
          totalMs: mode !== 'full' ? (result?.meta?.totalMs ?? null) : null,
          resultMs: result?.meta?.latencyMs ?? null,
          events: mode !== 'full' ? events.slice(0, 4).join(',') + (events.length > 4 ? ',…' : '') : undefined,
          adapterLog: adapter.debugLog.slice(adapterLogStart),
          error,
          ...(summary || {}),
        };
        rows.push(row);
        console.log(
          `${img.id}@${res} ${mode}: ${error ? `ERR ${error}` : `items=${summary.items} recall=${summary.recallFound}/${summary.recallTotal} ttfi=${row.ttfiMs ?? '-'}ms pass1=${row.pass1Ms ?? '-'}ms pass2=${row.pass2Ms ?? '-'}ms total=${row.elapsedMs}ms top="${summary.topLabel}"`}`,
        );
        // Persist incrementally so a long free-tier run is not lost on interruption.
        try {
          fs.writeFileSync(OUT, JSON.stringify({ partial: true, model: MODEL, updatedAt: new Date().toISOString(), rows }, null, 2));
        } catch { /* ignore */ }
        if (geminiAborted) break geminiOuter;
        await new Promise((r) => setTimeout(r, 3200));
      }
    }
  }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── OpenKodo OpenAI-compatible vision/streaming head-to-head ────────────
  const openkodoMeta = {
    enabled: OPENKODO_BENCH,
    model: `openkodo/${OPENKODO_MODEL}`,
    apiModel: OPENKODO_MODEL,
    base: OPENKODO_BASE,
    keyLoaded: false,
    modes: OPENKODO_MODES,
    resolutions: OPENKODO_RESOLUTIONS,
    calls: 0,
    aborted: null,
    error: null,
    models: [],
  };
  const openkodoMetas = [];
  if (OPENKODO_BENCH && !DRY) {
    const key = loadOpenKodoKey();
    openkodoMeta.keyLoaded = Boolean(key);
    if (!key) {
      openkodoMeta.error = 'OPENKODO_API_KEY absent (env + ~/.config/opencode/opencode.json)';
      console.log('OpenKodo skipped: key not found');
    } else {
      for (const okModel of OPENKODO_MODELS) {
        const modelTag = `openkodo/${okModel}`;
        const meta = {
          enabled: true,
          model: modelTag,
          apiModel: okModel,
          base: OPENKODO_BASE,
          keyLoaded: true,
          modes: OPENKODO_MODES,
          resolutions: OPENKODO_RESOLUTIONS,
          calls: 0,
          aborted: null,
          error: null,
          thinkingMode: null,
          thinkingRejections: [],
        };
        // Candidate D (glm-5.3-flash): try thinking:disabled first; if Z.ai
        // rejects it as thinking-required, retry omitted/default then minimal.
        const adapter = makeOpenKodoAdapter({
          key,
          base: OPENKODO_BASE,
          model: okModel,
          thinkingModes: ['disabled', 'default', 'minimal'],
        });
        const doneSet = new Set(
          openkodoRows.filter((r) => r.model === modelTag)
            .map((r) => `${r.imageId}|${r.resolution}|${r.mode}`),
        );
        let consecutive429 = 0;
        outerOk: for (const img of images) {
          for (const res of OPENKODO_RESOLUTIONS) {
            const payloadInfo = await resizedPayload(img.file, res);
            for (const mode of OPENKODO_MODES) {
              if (meta.aborted) break outerOk;
              if (RESUME && doneSet.has(`${img.id}|${res}|${mode}`)) continue;
              const adapterLogStart = adapter.debugLog.length;
              const t0 = Date.now();
              let result = null;
              let events = [];
              let error = null;
              try {
                if (mode === 'full') {
                  result = await runLiveCompareScan({
                    imagePayloads: [payloadInfo.dataUrl],
                    userProfile: BENCH_PROFILE,
                    dailyNutrientTargets: BENCH_PROFILE.dailyNutrientTargets,
                    engine: modelTag,
                    callUnifiedLLM: adapter.callUnifiedLLM,
                  });
                  meta.calls += 1;
                } else {
                  const started = Date.now();
                  let firstItemAt = null;
                  let pass1At = null;
                  let pass2At = null;
                  const out = await runLiveCompareScanStream({
                    imagePayloads: [payloadInfo.dataUrl],
                    userProfile: BENCH_PROFILE,
                    dailyNutrientTargets: BENCH_PROFILE.dailyNutrientTargets,
                    engine: modelTag,
                    callUnifiedLLM: adapter.callUnifiedLLM,
                    runPass2: true,
                    pass2Vision: false,
                    singleCall: mode === 'single',
                    onEvent: (ev) => {
                      events.push(ev.type);
                      if (ev.type === 'item' && firstItemAt === null) firstItemAt = Date.now();
                      if (ev.type === 'pass1_complete') pass1At = Date.now();
                      if (ev.type === 'pass2_complete') pass2At = Date.now();
                    },
                  });
                  meta.calls += 1;
                  result = out.pass2 || out.pass1;
                  result.meta.ttfiMs = firstItemAt === null ? null : firstItemAt - started;
                  result.meta.pass1Ms = pass1At === null ? null : pass1At - started;
                  result.meta.pass2Ms = pass2At === null ? null : pass2At - started;
                }
              } catch (e) {
                error = String(e?.message || e).slice(0, 300);
              }
              const summary = result ? summarizeScan(img.exp, result, waterFlag) : null;
              const logSlice = adapter.debugLog.slice(adapterLogStart);
              const callLogs = logSlice.filter((l) => typeof l?.ms === 'number' && !l.thinkingRejected);
              const callLog = callLogs[callLogs.length - 1] || null;
              const row = {
                imageId: img.id,
                kind: img.kind,
                resolution: res,
                bytes: payloadInfo.bytes,
                mode,
                provider: 'openkodo',
                model: modelTag,
                elapsedMs: Date.now() - t0,
                ttftMs: callLog?.firstContentAt ?? callLog?.firstChunkAt ?? null,
                streamEndMs: callLog?.streamEndMs ?? callLog?.endMs ?? callLog?.ms ?? null,
                completionTokens: callLog?.usage?.completion_tokens ?? null,
                reasoningTokens: callLog?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
                reasoningChars: callLog?.reasoningChars ?? null,
                thinkingMode: callLog?.thinkingMode ?? adapter.getThinkingMode(),
                thinkingRejections: logSlice.filter((l) => l.thinkingRejected).map((l) => ({
                  from: l.from ?? null, to: l.to ?? null, status: l.status ?? null, error: String(l.error || '').slice(0, 160),
                })),
                ttfiMs: mode !== 'full' ? (result?.meta?.ttfiMs ?? null) : null,
                pass1Ms: mode !== 'full' ? (result?.meta?.pass1Ms ?? null) : null,
                pass2Ms: mode !== 'full' ? (result?.meta?.pass2Ms ?? null) : null,
                totalMs: mode !== 'full' ? (result?.meta?.pass2Ms ?? result?.meta?.pass1Ms ?? null) : null,
                resultMs: result?.meta?.latencyMs ?? null,
                events: mode !== 'full' ? events.slice(0, 4).join(',') + (events.length > 4 ? ',…' : '') : undefined,
                adapterLog: logSlice,
                error,
                ...(summary || {}),
              };
              deriveOpenKodoMetrics(row);
              openkodoRows.push(row);
              console.log(
                `openkodo ${okModel} ${img.id}@${res} ${mode}: ${error ? `ERR ${error}` : `items=${summary.items} recall=${summary.recallFound}/${summary.recallTotal} ttft=${row.ttftMs ?? '-'}ms ttfi=${row.ttfiMs ?? '-'}ms tok/s=${row.effectiveTokPerSec ?? '-'} total=${row.elapsedMs}ms think=${row.thinkingMode} top="${summary.topLabel}"`}`,
              );
              try {
                fs.writeFileSync(OUT, JSON.stringify({ partial: true, model: MODEL, updatedAt: new Date().toISOString(), rows, openkodoRows, openkodoMeta, openkodoMetas }, null, 2));
              } catch { /* ignore */ }
              if (error && /five_hour_credit_limit|credit limit|insufficient.*credit/i.test(error)) {
                meta.aborted = error.slice(0, 200);
              } else if (error && /HTTP 429/.test(error)) {
                consecutive429 += 1;
                if (consecutive429 >= 2) meta.aborted = error.slice(0, 200);
              } else {
                consecutive429 = 0;
              }
              await sleep(1500);
            }
          }
        }
        meta.calls = openkodoRows.filter((r) => r.model === modelTag).length;
        meta.thinkingMode = adapter.getThinkingMode();
        meta.thinkingRejections = adapter.thinkingRejections.slice();
        if (meta.thinkingRejections.length && meta.thinkingMode !== 'disabled') {
          meta.thinkingFallbackNote = `thinking disabled rejected; using ${meta.thinkingMode}`;
        }
        openkodoMetas.push(meta);
      }
      openkodoMeta.models = openkodoMetas;
      if (openkodoMetas[0]) {
        Object.assign(openkodoMeta, {
          model: openkodoMetas[0].model,
          apiModel: openkodoMetas[0].apiModel,
          modes: OPENKODO_MODES,
          resolutions: OPENKODO_RESOLUTIONS,
          thinkingMode: openkodoMetas[0].thinkingMode,
          thinkingRejections: openkodoMetas[0].thinkingRejections,
        });
      }
    }
  }

  // ── Zero-RPD gemini-3.8-live sparse-frame WebSocket probe ───────────────
  let liveProbe = arg('forceLiveProbe', '0') === '1' ? null : (prior?.liveProbe || null);
  if (LIVE_PROBE && !DRY && !liveProbe) {
    try {
      const probeImage = images.find((im) => im.id === 'kf02') || images[0];
      const payloadInfo = await resizedPayload(probeImage.file, 1024);
      const base64 = payloadInfo.dataUrl.replace(/^data:[^;]+;base64,/, '');
      liveProbe = await probeLiveSparseFrame({
        apiKey: loadGeminiKey(),
        model: LIVE_PROBE_MODEL,
        image: { id: probeImage.id, base64 },
        exp: probeImage.exp,
      });
      console.log(`live sparse-frame probe ${LIVE_PROBE_MODEL} ${probeImage.id}: connected=${liveProbe.connected} toolCall=${liveProbe.toolCallMs ?? '-'}ms items=${liveProbe.items.length} recall=${liveProbe.recallFound}/${liveProbe.recallTotal} error=${liveProbe.error || 'none'}`);
    } catch (e) {
      liveProbe = { model: LIVE_PROBE_MODEL, connected: false, error: String(e?.message || e).slice(0, 300) };
      console.log(`live sparse-frame probe error: ${liveProbe.error}`);
    }
  }

  // ── gemini-live-1 drop-in voice probe on BidiGenerateContent ────────────
  // Verifies handshake ready, sendClientContent(role:user,turnComplete:false)
  // manifest injection, and highlight(ids) on the fridge question. Zero REST
  // GenerateContent RPD; same config as /api/gemini/live-ws compare_live.
  const liveVoiceProbes = Array.isArray(prior?.liveVoiceProbes) ? [...prior.liveVoiceProbes] : [];
  if (LIVE_VOICE_PROBE && !DRY) {
    const force = arg('forceLiveVoiceProbe', '0') === '1';
    const probeItems = (Array.isArray(liveProbe?.items) && liveProbe.items.length
      ? liveProbe.items
      : [
          { label: 'mustard jar', box_2d: [277, 0, 526, 298] },
          { label: 'jam jar', box_2d: [309, 301, 508, 554] },
          { label: 'sauce jar', box_2d: [301, 551, 528, 786] },
          { label: 'honey jar', box_2d: [394, 328, 552, 583] },
          { label: 'sauce bottle', box_2d: [71, 754, 514, 1000] },
          { label: 'sausage', box_2d: [484, 611, 831, 824] },
          { label: 'sliced fruit', box_2d: [549, 0, 800, 300] },
          { label: 'tub', box_2d: [620, 700, 880, 980] },
        ]).slice(0, 8).map((it, idx) => ({
          id: `kf_2_i${idx + 1}`,
          label: String(it.label || `Item ${idx + 1}`),
          box_2d: Array.isArray(it.box_2d) ? it.box_2d : [0, 0, 100, 100],
        }));
    const fridgeManifest = {
      version: 2,
      updatedAt: Date.now(),
      activeKeyframeId: 'kf_2',
      items: probeItems,
      ranked: [
        { id: probeItems[5]?.id || probeItems[0]?.id, rank: 1, level: 'good', short_reason: 'High protein, low added sugar.' },
        { id: probeItems[0]?.id, rank: 2, level: 'neutral', short_reason: 'Low calorie but high sodium.' },
        { id: probeItems[3]?.id, rank: 3, level: 'neutral', short_reason: 'Natural sugar; use sparingly.' },
      ].filter((r) => r.id),
      summary: 'Fridge door shelf: mustard, jam, sauce jars, honey, sausage, sliced fruit.',
      recommendedId: probeItems[5]?.id || probeItems[0]?.id,
    };
    const question = 'Which food in my fridge is the healthiest #1 choice for me? Call highlight(ids=[...]) with the exact manifest item id(s) you recommend, then tell me briefly.';
    for (const model of LIVE_VOICE_PROBE_MODELS) {
      const existingIdx = liveVoiceProbes.findIndex((p) => p?.model === model);
      if (!force && existingIdx >= 0) continue;
      try {
        const probe = await probeLiveVoiceCompare({
          apiKey: loadGeminiKey(),
          model,
          thinkingStyle: LIVE_VOICE_THINKING,
          manifest: fridgeManifest,
          profile: BENCH_PROFILE,
          question,
        });
        if (existingIdx >= 0) liveVoiceProbes[existingIdx] = probe; else liveVoiceProbes.push(probe);
        console.log(`live voice probe ${model}: ready=${probe.ready} connect=${probe.connectMs ?? '-'}ms manifestOk=${probe.manifestInjectionOk} highlight=${probe.highlightFired} ids=${JSON.stringify(probe.highlightIds)} afterQ=${probe.highlightMsAfterQuestion ?? '-'}ms pass=${probe.pass} error=${probe.error || 'none'}`);
      } catch (e) {
        const failed = { model, mode: 'compare_live', connected: false, ready: false, manifestInjectionOk: false, highlightFired: false, pass: false, error: String(e?.message || e).slice(0, 400) };
        if (existingIdx >= 0) liveVoiceProbes[existingIdx] = failed; else liveVoiceProbes.push(failed);
        console.log(`live voice probe ${model}: ERR ${failed.error}`);
      }
    }
  }

  // Server.ts skipThinking before/after probe: default dynamic thinking vs
  // thinkingBudget:0 (+ MINIMAL fallback) on the same 1024px keyframe.
  const thinkingProbe = Array.isArray(prior?.thinkingProbe) ? prior.thinkingProbe : [];
  if (GEMINI_BENCH && SKIP_THINKING_PROBE && !DRY && thinkingProbe.length === 0) {
    const kf = kfById.get(KEYFRAMES[0] || 'kf02');
    const payloadInfo = await resizedPayload(path.join(CACHE_DIR, kf.file), 1024);
    for (const variant of ['default_thinking', 'skip_thinking_budget0']) {
      const adapter = makeAdapter(ai, MODEL);
      const t0 = Date.now();
      const callArgs = {
        modelId: MODEL,
        systemInstruction: 'Return JSON.',
        promptText: 'List visible food items as JSON items[id,label,box_2d,rank,level].',
        imagePayloads: [payloadInfo.dataUrl],
        responseMimeType: 'application/json',
        temperature: 0.1,
        maxOutputTokens: 2048,
        skipThinking: variant !== 'default_thinking',
      };
      if (variant === 'default_thinking') callArgs.__defaultThinking = true;
      try {
        await adapter.callUnifiedLLM(callArgs);
        calls += 1;
        thinkingProbe.push({ variant, imageId: kf.id, resolution: 1024, ms: Date.now() - t0, error: null });
        console.log(`thinking probe ${variant}: ${Date.now() - t0}ms`);
      } catch (e) {
        thinkingProbe.push({ variant, imageId: kf.id, resolution: 1024, ms: Date.now() - t0, error: String(e?.message || e) });
        console.log(`thinking probe ${variant}: ERR ${String(e?.message || e)}`);
      }
      await sleep(3200);
    }
  }

  function summarizeRows(sourceRows) {
    const groups = new Map();
    for (const r of sourceRows) {
      if (r.dry) continue;
      const key = `${r.model || ''}|${r.resolution}:${r.mode}`;
      if (!groups.has(key)) groups.set(key, { model: r.model || null, resolution: r.resolution, mode: r.mode, rows: [] });
      groups.get(key).rows.push(r);
    }
    return [...groups.values()].map(({ model, resolution, mode, rows: rs }) => {
      const ok = rs.filter((r) => !r.error);
      const ttfi = ok.map((r) => r.ttfiMs).filter((n) => typeof n === 'number');
      const ttft = ok.map((r) => r.ttftMs).filter((n) => typeof n === 'number');
      const tps = ok.map((r) => r.effectiveTokPerSec).filter((n) => typeof n === 'number');
      const compTokens = ok.map((r) => r.completionTokens).filter((n) => typeof n === 'number');
      const p1 = ok.map((r) => r.pass1Ms).filter((n) => typeof n === 'number');
      const p2 = ok.map((r) => r.pass2Ms).filter((n) => typeof n === 'number');
      const tot = ok.map((r) => r.elapsedMs).filter((n) => typeof n === 'number');
      const found = ok.reduce((a, r) => a + (r.recallFound || 0), 0);
      const total = ok.reduce((a, r) => a + (r.recallTotal || 0), 0);
      const ghosts = ok.reduce((a, r) => a + (r.emptyGhost || 0), 0);
      const water = ok.filter((r) => r.waterPitcherTop).length;
      const waterRank1 = ok.filter((r) => r.waterPitcherRank1).length;
      const boxCount = ok.reduce((a, r) => a + (r.boxCount || 0), 0);
      const boxValid = ok.reduce((a, r) => a + (r.boxValid || 0), 0);
      const boxTight = ok.reduce((a, r) => a + (r.boxTightCount || 0), 0);
      const areaVals = ok.map((r) => r.boxAreaPctAvg).filter((n) => typeof n === 'number');
      const thinkingModes = [...new Set(ok.map((r) => r.thinkingMode).filter(Boolean))];
      return {
        model,
        resolution,
        mode,
        samples: rs.length,
        errors: rs.length - ok.length,
        ttftAvgMs: avg(ttft),
        ttftP95Ms: p95(ttft),
        ttfiAvgMs: avg(ttfi),
        ttfiP95Ms: p95(ttfi),
        effectiveTokPerSecAvg: avg(tps),
        completionTokensAvg: avg(compTokens),
        pass1AvgMs: avg(p1),
        pass2AvgMs: avg(p2),
        totalAvgMs: avg(tot),
        recall: total ? round(found / total, 3) : null,
        recallFound: found,
        recallTotal: total,
        emptyGhosts: ghosts,
        waterPitcherTop: water,
        waterPitcherRank1: waterRank1,
        boxValidRate: boxCount ? round(boxValid / boxCount, 3) : null,
        boxTightRate: boxCount ? round(boxTight / boxCount, 3) : null,
        boxAreaPctAvg: avg(areaVals),
        thinkingMode: thinkingModes.length ? thinkingModes.join('/') : null,
        meetsRecall: total ? found / total >= 0.70 : false,
        clean: ghosts === 0 && water === 0 && waterRank1 === 0,
      };
    });
  }

  // Aggregate Gemini matrix.
  const summary = summarizeRows(rows);
  const openkodoSummary = summarizeRows(openkodoRows);

  // Contract #934 addendum: prefer ONE streamed call per section. Pick the
  // fastest 1-call progressive config that meets recall/empty/water rules,
  // falling back to 2-call progressive only if no 1-call config qualifies.
  // Addendum: only keep one-call as the default when it actually gets under
  // the 2.5s TTFI target; otherwise split into two calls (progressive).
  const singleCandidates = summary
    .filter((s) => s.mode === 'single' && !s.errors && s.meetsRecall && s.clean && s.ttfiAvgMs != null && s.ttfiAvgMs < 2500)
    .sort((a, b) => (a.ttfiAvgMs ?? 1e9) - (b.ttfiAvgMs ?? 1e9));
  const progressiveCandidates = summary
    .filter((s) => s.mode === 'progressive' && !s.errors && s.meetsRecall && s.clean && s.ttfiAvgMs != null)
    .sort((a, b) => (a.ttfiAvgMs ?? 1e9) - (b.ttfiAvgMs ?? 1e9));
  const picked = singleCandidates[0]
    ? { ...singleCandidates[0], callMode: 'single', callsPerSection: 1 }
    : (progressiveCandidates[0] ? { ...progressiveCandidates[0], callMode: 'progressive', callsPerSection: 2 } : null);

  const bestOpenKodo = openkodoSummary
    .filter((s) => s.mode === 'single' && !s.errors && s.ttfiAvgMs != null
      && s.boxValidRate === 1 && (s.boxTightRate ?? 0) >= 0.9)
    .sort((a, b) => (a.ttfiAvgMs ?? 1e9) - (b.ttfiAvgMs ?? 1e9))[0] || null;

  const output = {
    generatedAt: new Date().toISOString(),
    model: MODEL,
    keyframes: KEYFRAMES,
    menus: MENU_IMAGES.map((m) => m.file),
    resolutions: RESOLUTIONS,
    modes: MODES,
    apiCalls: rows.filter((r) => !r.dry).length + openkodoRows.length + thinkingProbe.length,
    geminiAborted,
    rows,
    summary,
    openkodoMeta,
    openkodoMetas,
    openkodoRows,
    openkodoSummary,
    bestOpenKodo,
    liveProbe,
    liveVoiceProbes: Array.isArray(liveVoiceProbes) ? liveVoiceProbes : [],
    thinkingProbe,
    picked,
    constraints: { recallMin: 0.7, emptyGhostsMax: 0, waterPitcherTopMax: 0, callPreference: 'single-call progressive first' },
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(output, null, 2));

  const md = [];
  md.push('# Live Compare latency bench — full vs two-pass vs one-call progressive');
  md.push('');
  md.push(`- Generated: ${output.generatedAt}`);
  md.push(`- Gemini model config: \`${MODEL}\` (vision REST; zero barcode/OFF/catalog calls); recorded row models: ${[...new Set(rows.map((r) => r.model).filter(Boolean))].map((m) => `\`${m}\``).join(', ') || '—'}`);
  if (rows.some((r) => r.model && r.model !== MODEL)) {
    md.push(`- Note: configured \`${MODEL}\` free-tier RPD was exhausted; rows were measured with the substitute above (identical prompts/schemas). Prod defaults unchanged.`);
  }
  md.push(`- Images: keyframes ${KEYFRAMES.join(', ')} + golden menus ${MENU_IMAGES.map((m) => path.basename(m.file)).join(', ')}`);
  md.push(`- Long edges: ${RESOLUTIONS.join(', ')}px; modes: ${MODES.join(', ')} (full = legacy single-pass, progressive = 2-call, single = 1-call ordered stream); recorded cells: ${rows.length} Gemini + ${openkodoRows.length} OpenKodo + ${thinkingProbe.length} thinking probes`);
  if (geminiAborted) md.push(`- Gemini matrix aborted early on quota exhaustion: ${geminiAborted}`);
  md.push('');
  md.push('| Long edge | Mode | Samples | Err | TTFI avg | TTFI p95 | Pass1 avg | Pass2 avg | Total avg | Recall | Empty ghosts | Water #1 | Box valid | Box tight |');
  md.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of summary) {
    md.push(`| ${s.resolution} | ${s.mode} | ${s.samples} | ${s.errors} | ${s.ttfiAvgMs ?? '—'}ms | ${s.ttfiP95Ms ?? '—'}ms | ${s.pass1AvgMs ?? '—'}ms | ${s.pass2AvgMs ?? '—'}ms | ${s.totalAvgMs ?? '—'}ms | ${s.recall != null ? `${(s.recall * 100).toFixed(0)}% (${s.recallFound}/${s.recallTotal})` : '—'} | ${s.emptyGhosts} | ${s.waterPitcherTop} | ${s.boxValidRate != null ? `${(s.boxValidRate * 100).toFixed(0)}%` : '—'} | ${s.boxTightRate != null ? `${(s.boxTightRate * 100).toFixed(0)}%` : '—'} |`);
  }
  md.push('');
  if (openkodoMeta.enabled) {
    md.push('## OpenKodo OpenAI-compatible vision probes (head-to-head)');
    md.push('');
    md.push(`- Base: ${openkodoMeta.base}; key loaded: ${openkodoMeta.keyLoaded ? 'yes (runtime, never logged)' : 'no'}; recorded calls: ${openkodoRows.length}; modes: ${openkodoMeta.modes.join(', ')}; resolutions: ${openkodoMeta.resolutions.join(', ')}`);
    if (openkodoMeta.error) md.push(`- Error: ${openkodoMeta.error}`);
    if (openkodoMeta.aborted) md.push(`- Aborted early: ${openkodoMeta.aborted}`);
    md.push('');
    const openkodoMetaList = Array.isArray(openkodoMeta.models) && openkodoMeta.models.length
      ? openkodoMeta.models
      : [{ model: openkodoMeta.model, apiModel: openkodoMeta.apiModel, calls: 0, thinkingMode: null, thinkingRejections: [], error: openkodoMeta.error, aborted: openkodoMeta.aborted }];
    for (const meta of openkodoMetaList) {
      const rowsForModel = openkodoSummary.filter((s) => !meta.model || s.model === meta.model);
      md.push(`### \`${meta.model}\` (API model \`${meta.apiModel}\`)`);
      md.push('');
      md.push(`- Calls: ${meta.calls ?? rowsForModel.reduce((a, s) => a + s.samples, 0)}; thinking mode: \`${meta.thinkingMode || '—'}\`${meta.thinkingRejections?.length ? `; disabled rejected -> fallback: ${meta.thinkingRejections.map((r) => `${r.from ?? '?'}→${r.to ?? '?'} (HTTP ${r.status ?? '?'})`).join(', ')}` : '; thinking disabled accepted first try'}`);
      if (meta.error) md.push(`- Error: ${meta.error}`);
      if (meta.aborted) md.push(`- Aborted early: ${meta.aborted}`);
      md.push('');
      if (rowsForModel.length) {
        md.push('| Long edge | Mode | Samples | Err | TTFT avg | TTFI avg | TTFI p95 | Eff tok/s | Full completion | Recall | Empty ghosts | Water #1 | Box valid | Box tight |');
        md.push('|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
        for (const s of rowsForModel) {
          md.push(`| ${s.resolution} | ${s.mode} | ${s.samples} | ${s.errors} | ${s.ttftAvgMs ?? '—'}ms | ${s.ttfiAvgMs ?? '—'}ms | ${s.ttfiP95Ms ?? '—'}ms | ${s.effectiveTokPerSecAvg ?? '—'} | ${s.totalAvgMs ?? '—'}ms | ${s.recall != null ? `${(s.recall * 100).toFixed(0)}% (${s.recallFound}/${s.recallTotal})` : '—'} | ${s.emptyGhosts} | ${s.waterPitcherTop} | ${s.boxValidRate != null ? `${(s.boxValidRate * 100).toFixed(0)}%` : '—'} | ${s.boxTightRate != null ? `${(s.boxTightRate * 100).toFixed(0)}%` : '—'} |`);
        }
      } else {
        md.push('_No OpenKodo rows completed._');
      }
      md.push('');
    }
  }
  if (liveProbe) {
    md.push('## Sparse-frame gemini-3.8-live zero-RPD WebSocket probe');
    md.push('');
    md.push(`- Model: \`${liveProbe.model}\`; image: ${liveProbe.imageId || '—'}; transport: ${liveProbe.transport || 'gemini-live websocket'}`);
    md.push('');
    md.push('| Connected | Connect ms | Tool-call ms | Items | Recall | Box valid | Box tight | Audio bytes | Error |');
    md.push('|---|---:|---:|---:|---:|---:|---:|---:|---|');
    md.push(`| ${liveProbe.connected} | ${liveProbe.connectMs ?? '—'} | ${liveProbe.toolCallMs ?? '—'} | ${Array.isArray(liveProbe.items) ? liveProbe.items.length : 0} | ${liveProbe.recallFound ?? 0}/${liveProbe.recallTotal ?? 0} | ${liveProbe.boxStats?.boxValidRate != null ? `${(liveProbe.boxStats.boxValidRate * 100).toFixed(0)}%` : '—'} | ${liveProbe.boxStats?.boxCount ? `${Math.round((liveProbe.boxStats.boxTightCount / liveProbe.boxStats.boxCount) * 100)}%` : '—'} | ${liveProbe.audioChars ?? 0} | ${liveProbe.error || '—'} |`);
    if (liveProbe.labels?.length) md.push(`- Labels: ${liveProbe.labels.join('; ')}`);
    if (liveProbe.textOut) md.push(`- Model reply: \`${String(liveProbe.textOut).replace(/\s+/g, ' ').slice(0, 220)}\``);
    md.push('');
  }
  for (const vp of (Array.isArray(liveVoiceProbes) ? liveVoiceProbes : [])) {
    md.push(`## Live voice drop-in probe: \`${vp.model}\` (BidiGenerateContent / /api/gemini/live-ws)`);
    md.push('');
    md.push(`- Transport: ${vp.transport || '/api/gemini/live-ws BidiGenerateContent'}; thinking_level: ${vp.thinkingLevel || 'omitted'}; question: \`${String(vp.question || '').replace(/\s+/g, ' ').slice(0, 180)}\``);
    md.push('');
    md.push('| Ready | Connect ms | Setup complete ms | Manifest inject ok (role=user, turnComplete=false) | Highlight fired | Highlight ids | Highlight ms after question | Highlight ms total | First audio ms | Turn complete | Pass | Error |');
    md.push('|---|---:|---:|---|---|---|---:|---:|---:|---|---|---|');
    md.push(`| ${vp.ready} | ${vp.connectMs ?? '—'} | ${vp.setupCompleteMs ?? '—'} | ${vp.manifestInjectionOk}${vp.manifestChars ? ` (${vp.manifestChars} chars)` : ''} | ${vp.highlightFired} | ${JSON.stringify(vp.highlightIds || [])} | ${vp.highlightMsAfterQuestion ?? '—'} | ${vp.highlightMsTotal ?? '—'} | ${vp.firstAudioMs ?? '—'} | ${vp.turnComplete} | ${vp.pass} | ${vp.error || '—'} |`);
    if (vp.textOut) md.push(`- Reply text: \`${String(vp.textOut).replace(/\s+/g, ' ').slice(0, 220)}\``);
    md.push('');
  }
  if (thinkingProbe.length) {
    md.push('## server.ts skipThinking before/after');
    md.push('');
    md.push('| Variant | Image | Long edge | Latency | Error |');
    md.push('|---|---|---:|---:|---|');
    for (const p of thinkingProbe) md.push(`| ${p.variant} | ${p.imageId} | ${p.resolution} | ${p.ms}ms | ${p.error || '—'} |`);
    md.push('');
  }
  md.push('## Picked config');
  md.push('');
  md.push(picked
    ? `**${picked.resolution}px long edge + ${picked.callMode === 'single' ? 'one-call progressive (1 streamed call: items[] then ranked[])' : 'two-pass progressive (2 calls)'}** — fastest TTFI among configs with recall >= 70%, 0 empty ghosts, no water-pitcher #1: TTFI avg ${picked.ttfiAvgMs}ms (p95 ${picked.ttfiP95Ms}ms), Pass 1 avg ${picked.pass1AvgMs}ms, Pass 2 avg ${picked.pass2AvgMs}ms, total avg ${picked.totalAvgMs}ms, recall ${(picked.recall * 100).toFixed(0)}% (${picked.recallFound}/${picked.recallTotal}). ${picked.ttfiAvgMs < 2500 ? 'Meets' : 'Misses'} the <2500ms TTFI target.`
    : 'No progressive config met all constraints (recall >= 70%, 0 empty ghosts, no water-pitcher #1) — see table above.');
  const otherProgressive = progressiveCandidates.filter((s) => picked && s.resolution !== picked.resolution);
  if (picked && otherProgressive.length) md.push(`Other qualifying progressive configs: ${otherProgressive.map((s) => `${s.resolution}px TTFI avg ${s.ttfiAvgMs}ms, recall ${(s.recall * 100).toFixed(0)}%, total avg ${s.totalAvgMs}ms`).join('; ')} (kept at 1024px app default for existing tests/back-compat).`);
  md.push('');
  const qualifiedOpenKodo = openkodoSummary
    .filter((s) => s.mode === 'single' && !s.errors && s.ttfiAvgMs != null
      && s.boxValidRate === 1 && (s.boxTightRate ?? 0) >= 0.9)
    .sort((a, b) => a.resolution - b.resolution);
  if (qualifiedOpenKodo.length) {
    for (const model of [...new Set(qualifiedOpenKodo.map((s) => s.model))]) {
      const list = qualifiedOpenKodo.filter((s) => s.model === model);
      md.push(`OpenKodo \`${model}\` single-call qualified configs (0 errors, 100% box validity): ${list.map((s) => `${s.resolution}px TTFI avg ${s.ttfiAvgMs}ms, TTFT avg ${s.ttftAvgMs ?? '—'}ms, eff ${s.effectiveTokPerSecAvg ?? '—'} tok/s, recall ${s.recall != null ? `${(s.recall * 100).toFixed(0)}%` : '—'}, full completion avg ${s.totalAvgMs}ms`).join('; ')}.`);
    }
    md.push('');
    md.push('OpenKodo models stay opt-in wiring only: compare per-model rows above for resolution box collapse, full-mode JSON failures and completion latency. The selected opt-in config remains 512px single-call unless the report recommendation says otherwise.');
    md.push('');
  }
  fs.mkdirSync(path.dirname(MD_OUT), { recursive: true });
  fs.writeFileSync(MD_OUT, md.join('\n'));
  console.log(`\nWrote ${path.relative(ROOT, OUT)} and ${path.relative(ROOT, MD_OUT)} (${calls} API calls this process)`);
  if (picked) console.log(`PICKED: ${picked.resolution}px ${picked.callMode === 'single' ? 'one-call progressive' : 'two-pass progressive'} — TTFI ${picked.ttfiAvgMs}ms pass1 ${picked.pass1AvgMs}ms pass2 ${picked.pass2AvgMs}ms recall ${picked.recall}`);
  const totalAttempts = rows.filter((r) => !r.dry).length + openkodoRows.length + thinkingProbe.length;
  console.log(`Total recorded API attempts: ${totalAttempts} (Gemini ${rows.length}, OpenKodo ${openkodoRows.length}, thinking ${thinkingProbe.length})`);
}

run().catch((e) => { console.error(e); process.exit(1); });
