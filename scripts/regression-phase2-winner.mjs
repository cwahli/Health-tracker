#!/usr/bin/env node
/**
 * Contract #974 M3 — M2 live-video winner regression subset against the
 * *updated* `runLiveCompareScanStream` application path.
 *
 * Exercises the real app orchestrator (foodCompareLiveSinglePassSystemInstruction,
 * foodCompareLiveSinglePassResponseSchema, buildNutritionTargetStatus,
 * sanitizeLiveCompareManifest / duplicate-facing + generic-container guards)
 * with production OpenKodo transport on 6 representative Benchmark v2.6 frames.
 *
 * Usage: node --import tsx scripts/regression-phase2-winner.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runLiveCompareScanStream } from '../src/server/food/liveCompareScan.ts';
import { OPENKODO_LIVE_COMPARE_PRIMARY } from '../src/server/food/liveCompareScan.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const sharp = require('sharp');
const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const SCORES = path.join(ROOT, 'golden/meal/Meal_03_compare/capability_benchmark_phase2/scores.json');
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';
const FRAMES = ['BRD_01', 'FRG_01', 'FRG_05', 'FRG_11', 'FRZ_02', 'FRG_12'];

function loadKey() {
  if (process.env.OPENKODO_API_KEY) return process.env.OPENKODO_API_KEY.trim();
  const p = path.join(process.env.HOME || '/home/administrator', '.config/opencode/opencode.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'))?.provider?.openkodo?.options?.apiKey;
}
// Contract #974: 0 Gemini RPD — failover stays on the OpenKodo buckets.
process.env.LIVE_COMPARE_DISABLE_GEMINI_BUCKETS = '1';
const KEY = loadKey();
const BASE = (process.env.OPENKODO_BASE_URL || 'https://api.openkodo.dev/v1').replace(/\/+$/, '');

async function callUnifiedLLM(args) {
  const model = String(args.modelId || '').replace(/^openkodo\//, '');
  const body = {
    model,
    messages: [
      { role: 'system', content: String(args.systemInstruction || '') },
      { role: 'user', content: [
        { type: 'text', text: String(args.promptText || '') },
        ...(args.imagePayloads || []).map((img) => ({
          type: 'image_url',
          image_url: { url: `data:${img.mimeType || 'image/jpeg'};base64,${img.data}` },
        })),
      ] },
    ],
    stream: false,
    temperature: Number.isFinite(Number(args.temperature)) ? Number(args.temperature) : 0.1,
    max_tokens: 4096,
    ...(/deepseek/i.test(model) ? { thinking: { type: 'disabled' } } : {}),
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
  };
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(14000),
  });
  if (!res.ok) throw new Error(`OpenKodo HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  return json.choices?.[0]?.message?.content || '';
}

async function main() {
  const manifestBuf = fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'));
  if (crypto.createHash('sha256').update(manifestBuf).digest('hex') !== LOCK_SHA) {
    throw new Error('benchmark manifest SHA mismatch');
  }
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const scores = JSON.parse(fs.readFileSync(SCORES, 'utf8'));
  const winner = scores.shelfConfigs.find((c) => c.configId === scores.winner);
  if (!winner) throw new Error('M2 winner not found in scores.json');
  if (OPENKODO_LIVE_COMPARE_PRIMARY !== `openkodo/${winner.model}`) {
    throw new Error(`M3 primary ${OPENKODO_LIVE_COMPARE_PRIMARY} does not match M2 winner ${winner.model}`);
  }
  console.log(`regression subset vs M2 live-video winner ${winner.configId} (${winner.model} @ ${winner.resolution}px)`);
  const out = [];
  for (const id of FRAMES) {
    const im = manifest.images.find((x) => x.image_id === id);
    if (!im) throw new Error(`missing frame ${id}`);
    const buf = await sharp(path.join(CACHE, 'images', im.image_filename))
      .resize({ width: winner.resolution, height: winner.resolution, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 }).toBuffer();
    const events = [];
    const { pass2 } = await runLiveCompareScanStream({
      imagePayloads: [{ mimeType: 'image/jpeg', data: buf.toString('base64') }],
      userProfile: { language: 'en' },
      scene: 'shelf',
      singleCall: true,
      topN: 3,
      worstCallouts: 2,
      userMessage: 'GROCERY SHELF / FRIDGE / FREEZER live-pan frame. Collapse identical facings of the same SKU into ONE box; skip shelf rails, empty containers, appliances and hands. approxNutrients.calories = kcal_per_100g, saturatedFat = g sat fat per 100g, sodium = g SALT per 100g.',
      engine: OPENKODO_LIVE_COMPARE_PRIMARY,
      maxOutputTokens: 4096,
      // M2 live-video SLA budget: first item <=15s, full scan <=18s.
      singleCallFirstItemTimeoutMs: 15000,
      singleCallTimeoutMs: 18000,
      onEvent: (e) => events.push(e),
      callUnifiedLLM,
    });
    const result = pass2 || events.find((e) => e.type === 'pass1_complete')?.manifest;
    const rec = {
      imageId: id,
      gtCount: im.items.length,
      items: result?.items?.length || 0,
      ranked: result?.ranked?.length || 0,
      recommendedId: result?.recommendedId || '',
      model: result?.meta?.model || OPENKODO_LIVE_COMPARE_PRIMARY,
      latencyMs: result?.meta?.totalMs || 0,
    };
    out.push(rec);
    console.log(`${id}: gt=${rec.gtCount} items=${rec.items} ranked=${rec.ranked} latency=${rec.latencyMs}ms`);
    if (id === 'FRG_11' && rec.items !== 0) throw new Error(`empty-frame regression: FRG_11 emitted ${rec.items} items`);
    if (gtHasFood(im) && rec.items === 0) throw new Error(`recall regression: ${id} emitted 0 items`);
    const genericLeaks = (result?.items || []).filter((i) => /^(ramekin|bowl|plate|bottle|jar|bouteille)\b/i.test(i.label.trim()));
    if (genericLeaks.length) throw new Error(`generic leak regression on ${id}: ${genericLeaks.map((x) => x.label)}`);
  }
  const report = { winner: winner.configId, resolution: winner.resolution, frames: out, passed: true };
  fs.writeFileSync(path.join(ROOT, '.cache/live-compare/phase2_m3_regression.json'), JSON.stringify(report, null, 2));
  console.log('M2 live-video winner regression subset: PASS');
}
function gtHasFood(im) { return (im.items || []).length > 0; }
main().catch((e) => { console.error(e); process.exit(1); });
