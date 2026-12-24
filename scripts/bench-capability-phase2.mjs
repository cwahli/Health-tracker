#!/usr/bin/env node
/**
 * Contract #934 M2 — Phase 2 capability benchmark harness.
 * Fetches locked Benchmark v2.6 into gitignored .cache/live-compare/benchmark-v26,
 * evaluates the food_compare_live prompt/schema path via OpenKodo models, and
 * saves raw outputs for the independent scorer.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  foodCompareLiveSystemInstruction,
  buildLiveComparePrompt,
  foodCompareLivePass1SystemInstruction,
  foodCompareLivePass2SystemInstruction,
  buildLiveComparePass1Prompt,
  buildLiveComparePass2Prompt,
} from '../src/server/food/liveCompareInstructions.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';
const OUT_DIR = path.join(ROOT, 'golden/meal/Meal_03_compare/capability_benchmark_phase2');
const OUT = path.join(OUT_DIR, 'raw_results.json');

function arg(name, d) {
  const h = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!h) return d;
  const i = h.indexOf('=');
  return i >= 0 ? h.slice(i + 1) : true;
}
const CONC = Number(arg('concurrency', 4));
const FORCE = Boolean(arg('force', false));

function loadKey() {
  if (process.env.OPENKODO_API_KEY) return process.env.OPENKODO_API_KEY.trim();
  const p = path.join(process.env.HOME || '/home/administrator', '.config/opencode/opencode.json');
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  const k = j?.provider?.openkodo?.options?.apiKey;
  if (!k) throw new Error('OPENKODO_API_KEY not configured');
  return k;
}
const KEY = loadKey();
const BASE = process.env.OPENKODO_BASE_URL || 'https://api.openkodo.dev/v1';

function ensureBenchmark() {
  if (!fs.existsSync(path.join(CACHE, 'benchmark_manifest.json'))) {
    fs.mkdirSync(CACHE, { recursive: true });
    execFileSync('rclone', ['copy', 'gdrive:Share/Live food camera/benchmark', CACHE, '-P'], { stdio: 'inherit' });
  }
  const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'))).digest('hex');
  if (sha !== LOCK_SHA) throw new Error(`benchmark manifest SHA mismatch: ${sha} !== ${LOCK_SHA}`);
  return JSON.parse(fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'), 'utf8'));
}

async function resizeImage(file, longEdge) {
  const buf = fs.readFileSync(file);
  const meta = await sharp(buf).metadata();
  const max = Math.max(meta.width || 1, meta.height || 1);
  const out = max > longEdge
    ? await sharp(buf).resize({ width: longEdge, height: longEdge, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()
    : buf;
  return out.toString('base64');
}

const SCHEMA_HINT = 'Return ONLY valid JSON (no markdown). Schema: {"summary":string,"recommendedId":string,"items":[{"id":string,"label":string,"box_2d":[int,int,int,int],"sourceImageIndex":int}],"ranked":[{"id":string,"rank":int,"level":"good|neutral|warning|alert","approxNutrients":{"calories":number,"saturatedFat":number,"sodium":number,"protein":number,"carbohydrates":number,"totalFibre":number,"potassium":number,"solubleFibre":number,"addedSugar":number,"transFat":number},"short_reason":string}]}. For evaluation, estimate approxNutrients.calories as kcal_per_100g, saturatedFat as sat_fat_per_100g g, and sodium as salt_per_100g g.';

async function callModel(model, thinking, messages) {
  const started = Date.now();
  const body = { model, stream: false, max_tokens: 1800, temperature: 0.1, messages };
  body.thinking = thinking === 'low' ? { type: 'low' } : { type: 'disabled' };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    try {
      const res = await fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        err.status = res.status;
        throw err;
      }
      const j = await res.json();
      const content = j.choices?.[0]?.message?.content || '';
      return { raw: content, latency_ms: Date.now() - started, usage: j.usage || null };
    } catch (e) {
      clearTimeout(timer);
      const retryable = !e.status || e.status === 429 || e.status >= 500 || /timeout|abort/i.test(e.message);
      if (!retryable || attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
  throw new Error('unreachable');
}

function parseJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('no JSON object');
  return JSON.parse(s.slice(start, end + 1));
}

function makeMessages(system, user, imageB64) {
  return [
    { role: 'system', content: system },
    { role: 'user', content: [{ type: 'text', text: user }, ...(imageB64 ? [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageB64}` } }] : [])] },
  ];
}

async function runOne(job) {
  const { imageId, imageFile, config } = job;
  const imageB64 = await resizeImage(imageFile, config.resolution);
  if (config.pass === 'single') {
    const user = buildLiveComparePrompt({ imageCount: 1, topN: 5, worstCallouts: 2, userMessage: 'Benchmark frame. Return every visible packaged food item with tight box_2d; approximate per-100g nutrition as noted in schema.' }) + '\n' + SCHEMA_HINT;
    const r = await callModel(config.model, config.thinking, makeMessages(foodCompareLiveSystemInstruction, user, imageB64));
    let parsed = null; let parseError = null;
    try { parsed = parseJson(r.raw); } catch (e) { parseError = String(e.message); }
    return { imageId, config: config.id, model: config.model, thinking: config.thinking, resolution: config.resolution, pass: 'single', latency_ms: r.latency_ms, ttfi_ms: r.latency_ms, usage: r.usage, raw: r.raw, parsed, parseError };
  }
  const p1user = buildLiveComparePass1Prompt({ imageCount: 1, userMessage: 'Benchmark frame.' }) + '\nReturn ONLY JSON {"items":[{"id":string,"label":string,"box_2d":[int,int,int,int],"rank":int,"level":"good|neutral|warning|alert","sourceImageIndex":0}]}.';
  const r1 = await callModel(config.model, config.thinking, makeMessages(foodCompareLivePass1SystemInstruction, p1user, imageB64));
  let p1 = null;
  try { p1 = parseJson(r1.raw); } catch { /* reported below */ }
  const items = Array.isArray(p1?.items) ? p1.items.map((x) => ({ id: x.id, label: x.label })) : [];
  const p2user = buildLiveComparePass2Prompt({ items }) + '\n' + SCHEMA_HINT;
  const r2 = await callModel(config.model, config.thinking, makeMessages(foodCompareLivePass2SystemInstruction, p2user, null));
  let parsed = null; let parseError = null;
  try { parsed = parseJson(r2.raw); } catch (e) { parseError = String(e.message); }
  if (parsed && Array.isArray(p1?.items)) parsed.items = p1.items;
  return { imageId, config: config.id, model: config.model, thinking: config.thinking, resolution: config.resolution, pass: 'two-pass', latency_ms: r1.latency_ms + r2.latency_ms, ttfi_ms: r1.latency_ms, usage: { pass1: r1.usage, pass2: r2.usage }, raw: r2.raw, rawPass1: r1.raw, parsed, parseError };
}

async function pool(jobs, conc, run) {
  let i = 0;
  const results = [];
  async function worker() {
    while (i < jobs.length) {
      const idx = i++;
      try { results[idx] = await run(jobs[idx], idx); } catch (e) { results[idx] = { error: String(e.message), job: jobs[idx] }; }
    }
  }
  await Promise.all(Array.from({ length: conc }, () => worker()));
  return results;
}

async function main() {
  const manifest = ensureBenchmark();
  const shelfConfigs = [
    { id: 'shelf-deepseek-v4.1-flash-1214-disabled-single-640', model: 'deepseek-v4.1-flash-1214', thinking: 'disabled', resolution: 640, pass: 'single' },
    { id: 'shelf-deepseek-v4.1-flash-1214-low-two-pass-640', model: 'deepseek-v4.1-flash-1214', thinking: 'low', resolution: 640, pass: 'two-pass' },
    { id: 'shelf-deepseek-v4.1-flash-1017-disabled-single-640', model: 'deepseek-v4.1-flash-1017', thinking: 'disabled', resolution: 640, pass: 'single' },
  ];
  const menuConfigs = [
    { id: 'menu-1214-disabled-single-640', model: 'deepseek-v4.1-flash-1214', thinking: 'disabled', resolution: 640, pass: 'single' },
    { id: 'menu-1214-disabled-single-1024', model: 'deepseek-v4.1-flash-1214', thinking: 'disabled', resolution: 1024, pass: 'single' },
    { id: 'menu-1214-disabled-single-1280', model: 'deepseek-v4.1-flash-1214', thinking: 'disabled', resolution: 1280, pass: 'single' },
    { id: 'menu-1017-disabled-single-1024', model: 'deepseek-v4.1-flash-1017', thinking: 'disabled', resolution: 1024, pass: 'single' },
  ];
  const jobs = [];
  for (const im of manifest.images) {
    for (const cfg of shelfConfigs) jobs.push({ key: `${im.image_id}|${cfg.id}`, imageId: im.image_id, imageFile: path.join(CACHE, 'images', im.image_filename), config: cfg });
  }
  const menus = [
    ['menu_page1', 'set3_restaurant_menu_page1.jpg'],
    ['menu_page2', 'set3_restaurant_menu_page2.jpg'],
    ['menu_set4', 'set4_juice_and_beverage_list.jpg'],
    ['menu_set5', 'set5_restaurant_banner_menu.jpg'],
  ];
  for (const [id, fn] of menus) {
    for (const cfg of menuConfigs) jobs.push({ key: `${id}|${cfg.id}`, imageId: id, imageFile: path.join(ROOT, 'golden/meal/Meal_03_compare', fn), config: cfg });
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let base = { meta: { benchmark_sha256: LOCK_SHA, generated_at: new Date().toISOString(), shelf_configs: shelfConfigs, menu_configs: menuConfigs }, results: {} };
  if (fs.existsSync(OUT) && !FORCE) base = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  const todo = jobs.filter((j) => FORCE || !base.results[j.key]);
  console.log(`phase2 jobs: ${jobs.length}, todo: ${todo.length}, concurrency ${CONC}`);
  let done = 0;
  await pool(todo, CONC, async (job) => {
    const r = await runOne(job);
    base.results[job.key] = r;
    done += 1;
    if (done % 5 === 0 || done === todo.length) {
      fs.writeFileSync(OUT, JSON.stringify(base));
      console.log(`done ${done}/${todo.length}`);
    }
    return r;
  });
  fs.writeFileSync(OUT, JSON.stringify(base));
  console.log(`wrote ${OUT} (${Object.keys(base.results).length} results)`);
}
main().catch((e) => { console.error(e); process.exit(1); });
