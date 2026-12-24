#!/usr/bin/env node
/**
 * Contract #934 / #974 M2 — Live-Video Capability Benchmark (Builder).
 *
 * Owner override (2026-12-24): benchmark what can actually drive live video,
 * not 30-196s/frame thinking configurations. Completes in <= 5 minutes.
 *
 * Builder ≠ Scorer: this script ONLY calls the real `food_compare_live` prompt /
 * schema / nutrition-target-status path via production-compatible OpenKodo
 * transport and writes raw outputs to gitignored
 * `.cache/live-compare/phase2_raw_results.json`.
 *
 * Production transport (mirrors server.ts):
 *   response_format: {type:'json_object'}, thinking:{type:'disabled'},
 *   reasoning_effort:'none', stream:true, max_tokens:4096, temperature:0.1.
 *
 * Lean items-first streaming: items[] emits first (TTFI ~1.5-2.5s), capped
 * ranked[] detail (top 3 + 2 worst) keeps output ~500-900 tokens.
 *
 * 3-frame fail-fast gate: BRD_01, FRG_01, FRZ_01 per candidate first;
 * median latency > 15000ms OR median TTFI > 8000ms => DISQUALIFIED_LIVE_LATENCY
 * and the config is NOT expanded to the remaining 23 frames.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  foodCompareLiveSinglePassSystemInstruction,
  buildLiveCompareSinglePassPrompt,
} from '../src/server/food/liveCompareInstructions.ts';
import { foodCompareLiveSinglePassResponseSchema } from '../src/server/food/liveCompareSchema.ts';
import { buildNutritionTargetStatus, pickExplicitTargets } from '../src/utils/nutritionTargetStatus.ts';
import { withScoutLanguage } from '../src/utils/i18n.ts';
import { buildScoutPersonalizationBlock } from '../agents/scoutInstructions.ts';
import { LiveCompareItemStreamParser } from '../src/liveCompare/progressiveStream.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const OUT = path.join(ROOT, '.cache/live-compare/phase2_raw_results.json');
const SLOW_BACKUP = path.join(ROOT, '.cache/live-compare/phase2_slow_probe_backup.json');
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';
const PATIENT_DATE = '2026-12-24';
const CONC = Math.max(1, Number(String(process.argv.find((a) => a.startsWith('--concurrency=')) || '').split('=')[1]) || 4);
const ATTEMPT_TIMEOUT_MS = 12000;
const GATE_FRAMES = ['BRD_01', 'FRG_01', 'FRZ_01'];
const LATENCY_GATE_MS = 15000;
const TTFI_GATE_MS = 8000;
const INCLUDE_GEMINI = process.argv.includes('--include-gemini');

// Fixed test patient profile (3-day excesses from #934 speed addendum).
const FIXED_TARGETS = {
  calories: 1800, saturatedFat: 20, sodium: 2300, protein: 120, carbohydrates: 200,
  totalFibre: 30, addedSugar: 30, potassium: 3500, solubleFibre: 7, transFat: 0,
};
const FIXED_LOGS = [0, 1, 2].map((d) => ({
  date: `2026-12-${22 + d}`,
  nutrients: {
    calories: 2502, saturatedFat: 27.6, sodium: 2990, protein: 99.6, carbohydrates: 264,
    totalFibre: 22.2, potassium: 2900, solubleFibre: 5.5, addedSugar: 45, transFat: 0.4,
  },
}));

function loadOpenKodoKey() {
  if (process.env.OPENKODO_API_KEY) return process.env.OPENKODO_API_KEY.trim();
  const p = path.join(process.env.HOME || '/home/administrator', '.config/opencode/opencode.json');
  const key = JSON.parse(fs.readFileSync(p, 'utf8'))?.provider?.openkodo?.options?.apiKey;
  if (!key) throw new Error('OPENKODO_API_KEY not configured');
  return key;
}
const OK_KEY = loadOpenKodoKey();
const OK_BASE = (process.env.OPENKODO_BASE_URL || 'https://api.openkodo.dev/v1').replace(/\/+$/, '');

/** Compact key-shape hint derived from the real `liveCompareSchema.ts` object. */
function compactSchemaHint(schema) {
  const shape = (node) => {
    if (node.type === 'ARRAY') return `[${shape(node.items)}]`;
    if (node.type === 'OBJECT') {
      return `{${Object.keys(node.properties || {}).join(',')}}`;
    }
    return node.type || 'string';
  };
  return `JSON keys: ${shape(schema)} (box_2d=[y0,x0,y1,x1] 0-1000; ranked only for capped ids).`;
}
const HINT = compactSchemaHint(foodCompareLiveSinglePassResponseSchema);

function buildLiveCompareContext() {
  const targetStatus = buildNutritionTargetStatus({
    logs: FIXED_LOGS,
    targets: pickExplicitTargets(FIXED_TARGETS),
    todayStr: PATIENT_DATE,
  });
  const personalization = buildScoutPersonalizationBlock({
    biomarkersNeedingImprovement: ['saturatedFat', 'addedSugar', 'calories', 'sodium', 'protein'],
  });
  return withScoutLanguage(foodCompareLiveSinglePassSystemInstruction, 'en') +
    (personalization ? `\n${personalization}` : '') +
    (targetStatus ? `\n${targetStatus}` : '');
}
const SYSTEM = buildLiveCompareContext();

const CALIBRATION = [
  'Keep output compact (<900 tokens): emit items[] FIRST with id,label,box_2d,rank,level,',
  'then ranked[] FULL detail ONLY for top 3 + 2 worst/avoid callouts, then summary and recommendedId.',
  'Collapse identical facings of one SKU into ONE box; never repeat a label on overlapping boxes.',
  'approxNutrients.calories = kcal_per_100g, saturatedFat = g sat fat per 100g, sodium = g SALT per 100g.',
].join(' ');

const SHELF_NOTE = [
  'GROCERY SHELF / FRIDGE / FREEZER live-pan frame.',
  'Return EVERY distinct visible packaged food/beverage SKU with a tight box_2d.',
  'Skip shelf rails, empty containers, appliances and hands.',
  CALIBRATION,
  HINT,
].join(' ');

const MENU_NOTE = [
  'PRINTED RESTAURANT MENU still (NOT a grocery shelf, NOT packaged supermarket products).',
  'Read every visible printed dish/beverage line as a separate item with a tight box_2d; include its printed price in the label when legible (e.g. "SATE USUS (RP. 5.000)").',
  CALIBRATION,
  HINT,
].join(' ');

function ensureBenchmark() {
  if (!fs.existsSync(path.join(CACHE, 'benchmark_manifest.json'))) {
    fs.mkdirSync(CACHE, { recursive: true });
    const local = '/var/tmp/benchmark-v26';
    if (fs.existsSync(path.join(local, 'benchmark_manifest.json'))) {
      execFileSync('cp', ['-a', `${local}/.`, CACHE], { stdio: 'inherit' });
    } else {
      execFileSync('rclone', ['copy', 'gdrive:Share/Live food camera/benchmark', CACHE, '-P'], { stdio: 'inherit' });
    }
  }
  const buf = fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'));
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== LOCK_SHA) throw new Error(`benchmark manifest SHA mismatch: ${sha}`);
  return JSON.parse(buf.toString('utf8'));
}

async function resizeBase64(file, longEdge) {
  const buf = fs.readFileSync(file);
  const meta = await sharp(buf).metadata();
  const max = Math.max(meta.width || 1, meta.height || 1);
  if (max <= longEdge) return buf.toString('base64');
  const out = await sharp(buf)
    .resize({ width: longEdge, height: longEdge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 }).toBuffer();
  return out.toString('base64');
}

let activeLimit = Math.min(CONC, 4);
let throttleUntil = 0;
let rateHits = 0;
let okHits = 0;
function note429() {
  rateHits += 1; okHits = 0;
  if (rateHits >= 2) {
    activeLimit = Math.max(2, activeLimit - 1);
    throttleUntil = Date.now() + 1200;
    rateHits = 0;
  }
}
function noteOk() {
  okHits += 1; rateHits = 0;
  if (okHits >= 15 && activeLimit < CONC) { activeLimit += 1; okHits = 0; }
}
async function acquireSlot() {
  for (;;) {
    if (inFlight < activeLimit && Date.now() >= throttleUntil) { inFlight += 1; return; }
    await new Promise((r) => setTimeout(r, 200));
  }
}
let inFlight = 0;

async function callOpenKodo({ model, prompt, imageB64 }) {
  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageB64}` } },
    ] },
  ];
  // Production server.ts payload — lean json_object, thinking disabled.
  // `thinking:{type:'disabled'}` is DeepSeek-specific: GLM-5.3-Flash rejects it
  // with a 200 SSE invalid_request, while reasoning_effort:'none' works for both.
  const body = {
    model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 4096,
    temperature: 0.1,
    ...(/deepseek/i.test(model) ? { thinking: { type: 'disabled' } } : {}),
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ATTEMPT_TIMEOUT_MS);
    try {
      const res = await fetch(`${OK_BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OK_KEY}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status}: ${String(text).slice(0, 200)}`);
        err.status = res.status;
        throw err;
      }
      if (!res.body) throw new Error('empty stream body');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let content = '';
      let usage = null;
      let ttfiMs = null;
      const parser = new LiveCompareItemStreamParser();
      const handleLine = (line) => {
        const s = line.trim();
        if (!s.startsWith('data:')) return;
        const p = s.slice(5).trim();
        if (!p || p === '[DONE]') return;
        let ev;
        try { ev = JSON.parse(p); } catch { return; }
        if (ev.error) { const e = new Error(JSON.stringify(ev.error)); e.status = 400; throw e; }
        if (ev.usage) usage = ev.usage;
        const delta = ev.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) {
          content += delta;
          if (ttfiMs === null && parser.push(delta).length > 0) ttfiMs = Date.now() - started;
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          handleLine(buf.slice(0, idx).replace(/\r$/, ''));
          buf = buf.slice(idx + 1);
        }
      }
      if (buf.trim()) handleLine(buf);
      noteOk();
      return { raw: content, usage, ttfiMs, latencyMs: Date.now() - started, retries: attempt };
    } catch (err) {
      lastErr = err;
      // Only retry 429/rate-limit; a >7s model stall is recorded honestly as
      // a live-latency failure instead of burning another 7s retry.
      const retryable = /concurrency_limit|429|terminated|fetch failed/i.test(String(err.message || ''));
      if (retryable) note429();
      if (!retryable || attempt === 1) throw err;
      await new Promise((r) => setTimeout(r, 800));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('unreachable');
}

function parseJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON object in response');
  const body = s.slice(start, end + 1);
  try { return JSON.parse(body); } catch { return JSON.parse(body.replace(/,\s*([}\]])/g, '$1')); }
}

async function callGemini({ model, prompt, imageB64 }) {
  const started = Date.now();
  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const res = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [
      { text: prompt },
      { inlineData: { mimeType: 'image/jpeg', data: imageB64 } },
    ] }],
    config: { systemInstruction: SYSTEM, responseMimeType: 'application/json', maxOutputTokens: 4096, temperature: 0.1 },
  });
  return { raw: String(res.text || ''), usage: null, ttfiMs: Date.now() - started, latencyMs: Date.now() - started };
}

async function runCell(job) {
  const prompt = buildLiveCompareSinglePassPrompt({
    imageCount: 1,
    userMessage: job.track === 'shelf' ? SHELF_NOTE : MENU_NOTE,
  });
  let r;
  try {
    r = job.config.provider === 'gemini'
      ? await callGemini({ model: job.config.model, prompt, imageB64: job.imageB64 })
      : await callOpenKodo({ model: job.config.model, prompt, imageB64: job.imageB64 });
  } catch (e) {
    return {
      key: job.key, track: job.track, imageId: job.imageId, configId: job.config.id,
      model: job.config.model, thinking: 'none', resolution: job.config.resolution,
      passMode: 'single', provider: job.config.provider || 'openkodo',
      latencyMs: Date.now() - job.started, ttfiMs: null, usage: null,
      parseOk: false, parseError: null, error: String(e.message || e).slice(0, 300),
      raw: '', parsed: null,
      promptSymbol: 'foodCompareLiveSinglePassSystemInstruction',
      schemaSymbol: 'foodCompareLiveSinglePassResponseSchema',
    };
  }
  let parsed = null; let parseError = null;
  try { parsed = parseJson(r.raw); } catch (e) { parseError = String(e.message); }
  return {
    key: job.key, track: job.track, imageId: job.imageId, configId: job.config.id,
    model: job.config.model, thinking: 'none', resolution: job.config.resolution,
    passMode: 'single', provider: job.config.provider || 'openkodo',
    latencyMs: r.latencyMs, ttfiMs: r.ttfiMs, usage: r.usage,
    parseOk: Boolean(parsed) && !parseError, parseError, error: null,
    raw: String(r.raw || '').slice(0, 40000), parsed,
    promptSymbol: 'foodCompareLiveSinglePassSystemInstruction',
    schemaSymbol: 'foodCompareLiveSinglePassResponseSchema',
  };
}

async function runBatch(jobs, state) {
  let i = 0;
  let done = 0;
  async function worker() {
    while (i < jobs.length) {
      await acquireSlot();
      if (i >= jobs.length) { inFlight = Math.max(0, inFlight - 1); break; }
      const job = jobs[i++];
      job.started = Date.now();
      let rec;
      try { rec = await runCell(job); } finally { inFlight = Math.max(0, inFlight - 1); }
      state.results[rec.key] = rec;
      done += 1;
      if (done % 10 === 0 || done === jobs.length) {
        fs.writeFileSync(OUT, JSON.stringify(state));
        console.log(`batch ${done}/${jobs.length} (${rec.configId} ${rec.imageId}: ${rec.latencyMs}ms ttfi=${rec.ttfiMs} ok=${rec.parseOk})`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, jobs.length) }, () => worker()));
  fs.writeFileSync(OUT, JSON.stringify(state));
}

const MENU_IMAGES = [
  ['menu_page1', 'set3_restaurant_menu_page1.jpg'],
  ['menu_page2', 'set3_restaurant_menu_page2.jpg'],
  ['menu_set4', 'set4_juice_and_beverage_list.jpg'],
  ['menu_set5', 'set5_restaurant_banner_menu.jpg'],
];

async function main() {
  const t0 = Date.now();
  const manifest = ensureBenchmark();
  const imageById = new Map(manifest.images.map((im) => [im.image_id, im]));
  const MODELS = ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1017', 'glm-5.3-flash'];
  const shelfConfigs = [];
  const menuConfigs = [];
  for (const model of MODELS) {
    const short = model.endsWith('1214') ? '1214' : model.endsWith('1017') ? '1017' : 'glm';
    for (const resolution of [512, 640]) {
      shelfConfigs.push({ id: `shelf-${short}-none-single-${resolution}`, model, thinking: 'none', resolution, passMode: 'single', provider: 'openkodo', track: 'shelf' });
    }
    menuConfigs.push({ id: `menu-${short}-none-single-1024`, model, thinking: 'none', resolution: 1024, passMode: 'single', provider: 'openkodo', track: 'menu' });
  }
  if (INCLUDE_GEMINI && process.env.GEMINI_API_KEY) {
    shelfConfigs.push({ id: 'shelf-g35-none-single-640', model: 'gemini-3.5-flash-lite', thinking: 'none', resolution: 640, passMode: 'single', provider: 'gemini', track: 'shelf' });
    menuConfigs.push({ id: 'menu-g35-none-single-1024', model: 'gemini-3.5-flash-lite', thinking: 'none', resolution: 1024, passMode: 'single', provider: 'gemini', track: 'menu' });
  }
  const state = {
    meta: {
      benchmark_sha256: LOCK_SHA,
      generated_at: new Date().toISOString(),
      shelf_configs: shelfConfigs,
      menu_configs: menuConfigs,
      transport: 'production server.ts: json_object + thinking:disabled + reasoning_effort:none + stream:true + max_tokens:4096',
      gate_frames: GATE_FRAMES,
      latency_gate_ms: LATENCY_GATE_MS,
      ttfi_gate_ms: TTFI_GATE_MS,
      patient_profile: { date: PATIENT_DATE, targets: FIXED_TARGETS, logs: FIXED_LOGS },
      include_gemini: INCLUDE_GEMINI,
      slow_probe_backup: '.cache/live-compare/phase2_slow_probe_backup.json',
    },
    results: {},
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });

  // Step 1: 3-frame fail-fast gate per shelf candidate.
  const gateJobs = [];
  for (const cfg of shelfConfigs) {
    for (const id of GATE_FRAMES) {
      const im = imageById.get(id);
      gateJobs.push({
        key: `shelf|${id}|${cfg.id}`, track: 'shelf', imageId: id, config: cfg,
        imageB64: await resizeBase64(path.join(CACHE, 'images', im.image_filename), cfg.resolution),
      });
    }
  }
  console.log(`3-frame fail-fast gate: ${gateJobs.length} cells @ concurrency=${CONC}`);
  await runBatch(gateJobs, state);

  const disqualified = new Set();
  for (const cfg of shelfConfigs) {
    const cells = GATE_FRAMES.map((id) => state.results[`shelf|${id}|${cfg.id}`]).filter(Boolean);
    const lats = cells.map((c) => c.latencyMs).sort((a, b) => a - b);
    const ttfis = cells.map((c) => c.ttfiMs).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    const medLat = lats.length ? lats[Math.floor(lats.length / 2)] : Infinity;
    const medTtfi = ttfis.length ? ttfis[Math.floor(ttfis.length / 2)] : Infinity;
    if (medLat > LATENCY_GATE_MS || medTtfi > TTFI_GATE_MS) {
      disqualified.add(cfg.id);
      console.log(`DISQUALIFIED_LIVE_LATENCY ${cfg.id}: median=${Math.round(medLat)}ms ttfi=${Math.round(medTtfi)}ms`);
    }
  }
  state.meta.disqualified_live_latency = [...disqualified];

  // Step 2: expand only surviving shelf configs to all 26 frames.
  const expandJobs = [];
  for (const cfg of shelfConfigs) {
    if (disqualified.has(cfg.id)) continue;
    for (const im of manifest.images) {
      if (GATE_FRAMES.includes(im.image_id)) continue;
      const key = `shelf|${im.image_id}|${cfg.id}`;
      if (state.results[key]) continue;
      expandJobs.push({
        key, track: 'shelf', imageId: im.image_id, config: cfg,
        imageB64: await resizeBase64(path.join(CACHE, 'images', im.image_filename), cfg.resolution),
      });
    }
  }
  console.log(`expanding surviving shelf configs: ${expandJobs.length} cells`);
  if (expandJobs.length) await runBatch(expandJobs, state);

  // Step 3: menu stills at 1024px for all three models.
  const menuJobs = [];
  for (const [id, fn] of MENU_IMAGES) {
    for (const cfg of menuConfigs) {
      menuJobs.push({
        key: `menu|${id}|${cfg.id}`, track: 'menu', imageId: id, config: cfg,
        imageB64: await resizeBase64(path.join(ROOT, 'golden/meal/Meal_03_compare', fn), cfg.resolution),
      });
    }
  }
  console.log(`menu stills 1024px: ${menuJobs.length} cells`);
  await runBatch(menuJobs, state);

  // Step 4: 640px and 1280px on the best menu model (by dish recall proxy = parse ok + items).
  const byMenuModel = new Map();
  for (const cfg of menuConfigs) {
    const cells = MENU_IMAGES.map(([id]) => state.results[`menu|${id}|${cfg.id}`]).filter(Boolean);
    const score = cells.filter((c) => c.parseOk).length * 1000 + cells.reduce((s, c) => s + (c.parsed?.items?.length || 0), 0);
    byMenuModel.set(cfg.id, score);
  }
  const bestMenuCfgId = [...byMenuModel.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const bestMenuCfg = menuConfigs.find((c) => c.id === bestMenuCfgId);
  if (bestMenuCfg) {
    state.meta.best_menu_model_1024 = bestMenuCfg.model;
    const bestShort = bestMenuCfgId.split('-')[1];
    const extraMenu = [];
    for (const resolution of [640, 1280]) {
      const cfg = { ...bestMenuCfg, id: `menu-${bestShort}-none-single-${resolution}`, resolution };
      state.meta.menu_configs.push(cfg);
      for (const [id, fn] of MENU_IMAGES) {
        extraMenu.push({
          key: `menu|${id}|${cfg.id}`, track: 'menu', imageId: id, config: cfg,
          imageB64: await resizeBase64(path.join(ROOT, 'golden/meal/Meal_03_compare', fn), resolution),
        });
      }
    }
    console.log(`extra menu resolutions on ${bestMenuCfg.model}: ${extraMenu.length} cells`);
    await runBatch(extraMenu, state);
  }

  state.meta.wall_clock_ms = Date.now() - t0;
  fs.writeFileSync(OUT, JSON.stringify(state));
  console.log(`DONE in ${(state.meta.wall_clock_ms / 1000).toFixed(1)}s — ${Object.keys(state.results).length} raw cells; disqualified=${[...disqualified].join(',') || 'none'}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
