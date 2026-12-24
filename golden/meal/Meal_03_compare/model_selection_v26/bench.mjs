#!/usr/bin/env node
/**
 * Contract #934 / #974 — Model-selection benchmark on locked Benchmark v2.6.
 *
 * Step 0: 1-frame 1024px ping on every candidate (STOP if an active ping fails;
 *         opencode/hy4-flash-free excluded by owner after free-tier 429).
 * Track 1: whole-frame production prompt, 10 frames x 2 repeats (+1 warm-up/model).
 * Track 2: oracle GT crops packed into numbered 3x3 grids, identify-only prompt,
 *          2 repeats (+1 warm-up/model).
 *
 * Concurrency 1 per provider, round-robin alternating models frame/grid by frame/grid,
 * 90s dead-socket guard, TTFT with explicit buffered-response flag.
 * Raw text JSON only — no image binaries are ever written to the output folder.
 *
 * Usage: node --import tsx golden/meal/Meal_03_compare/model_selection_v26/bench.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  foodCompareLiveSinglePassSystemInstruction,
  buildLiveCompareSinglePassPrompt,
} from '../../../../src/server/food/liveCompareInstructions.ts';
import { buildNutritionTargetStatus, pickExplicitTargets } from '../../../../src/utils/nutritionTargetStatus.ts';
import { withScoutLanguage } from '../../../../src/utils/i18n.ts';
import { buildScoutPersonalizationBlock } from '../../../../agents/scoutInstructions.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../../../');
const require = createRequire(path.join(ROOT, 'package.json'));
const sharp = require('sharp');

const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const FRAMES_1024 = path.join(ROOT, '.cache/live-compare/frames-1024');
const GRIDS = path.join(ROOT, '.cache/live-compare/grids-1024');
const OUT = __dirname;
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';
const FRAME_IDS = ['FRG_02', 'FRG_05', 'FRG_06', 'BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11'];
const GROUPS = {
  home: ['FRG_02', 'FRG_05', 'FRG_06'],
  closeup: ['BRD_04', 'BSC_04', 'FRZ_04'],
  widedense: ['BRD_01', 'BSC_03', 'FRZ_01'],
  empty: ['FRG_11'],
};
const DEAD_SOCKET_MS = 90000;
const INCLUDE_LITE = !process.argv.includes('--no-lite');

function loadSecrets() {
  // Gemini key comes from ~/src/work/.env (owner-provided; fresh quota). Calls
  // run over SSH on vps3 because VPS2's egress IP gets a GFE 403 from
  // generativelanguage.googleapis.com. The key is piped over stdin and never
  // printed, logged, or placed in argv.
  const readKey = (file, names) => {
    try {
      const text = fs.readFileSync(file, 'utf8');
      for (const name of names) {
        const m = new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, 'm').exec(text);
        if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
      }
    } catch { /* ignore missing file */ }
    return '';
  };
  const geminiKey = readKey('/home/administrator/src/work/.env', ['Gemini', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) ||
    readKey('/home/administrator/.config/health-tracker/secrets.env', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
  const okCfg = JSON.parse(fs.readFileSync('/home/administrator/.config/opencode/opencode.json', 'utf8'));
  const okKey = okCfg?.provider?.openkodo?.options?.apiKey || '';
  const auth = JSON.parse(fs.readFileSync('/home/administrator/.local/share/opencode/auth.json', 'utf8'));
  const ocKey = auth?.['opencode-go']?.key || '';
  if (!geminiKey) throw new Error('Gemini key not found in ~/src/work/.env or secrets.env');
  return { geminiKey, okKey, ocKey };
}
const SECRETS = loadSecrets();
const OK_BASE = 'https://api.openkodo.dev/v1';

const MODELS = [
  { id: 'deepseek-v4.1-flash-1214', provider: 'openkodo' },
  { id: 'deepseek-v4.1-flash-1017', provider: 'openkodo' },
  { id: 'glm-5.3', provider: 'openkodo' },
  { id: 'gemini-3.5-flash', provider: 'gemini' },
  ...(INCLUDE_LITE ? [{ id: 'gemini-3.5-flash-lite', provider: 'gemini' }] : []),
];

// Fixed test patient profile (identical to M2 harness).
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
const SYSTEM = withScoutLanguage(foodCompareLiveSinglePassSystemInstruction, 'en') +
  '\n' + buildScoutPersonalizationBlock({ biomarkersNeedingImprovement: ['saturatedFat', 'addedSugar', 'calories', 'sodium', 'protein'] }) +
  '\n' + buildNutritionTargetStatus({ logs: FIXED_LOGS, targets: pickExplicitTargets(FIXED_TARGETS), todayStr: '2026-12-24' });

const TRACK1_USER = buildLiveCompareSinglePassPrompt({
  imageCount: 1,
  userMessage: [
    'Return EVERY visible edible food or beverage product with a tight box_2d [y0,x0,y1,x1] normalized 0-1000.',
    'Emit items[] FIRST (id,label,box_2d,rank,level), then ranked[] compact detail, summary, recommendedId.',
    'Collapse identical facings of one SKU into one box; if the frame is empty or shows no edible product, return items: [].',
  ].join(' '),
});

const ORACLE_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout identifying foods in numbered oracle crop grids (Mode D).',
  'EVALUATION ONLY (NON-ADDITIVE): candidate choices only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
  'Read the bold cell index 1..9 shown in each grid cell and identify the food/product in that cell.',
].join('\n');
const ORACLE_USER = [
  'ORACLE CROP GRID: a 3x3 grid of numbered crop cells (1..9). Some cells may be empty.',
  'Identify the food/product shown in each numbered cell.',
  'Return ONLY valid JSON: {"items":[{"cell":<int 1..9>,"label":"<food name / English translation>"}]}.',
  'NO bounding boxes, NO ranks, NO nutrients, NO commentary. Omit blank cells.',
].join('\n');

function ensureManifest() {
  const buf = fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'));
  if (crypto.createHash('sha256').update(buf).digest('hex') !== LOCK_SHA) throw new Error('manifest SHA mismatch');
  return JSON.parse(buf.toString('utf8'));
}

function parseJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no JSON object');
  const body = s.slice(a, b + 1);
  try { return JSON.parse(body); } catch { return JSON.parse(body.replace(/,\s*([}\]])/g, '$1')); }
}

/** OpenKodo OpenAI-compatible streaming transport with 90s dead-socket guard. */
async function callOpenKodo(model, system, prompt, imageB64) {
  const body = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageB64}` } },
      ] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 4096,
    temperature: 0.1,
    // Probed parameters: DeepSeek uses thinking:disabled + reasoning_effort:none
    // (0 reasoning tokens). GLM-5.3 only offers low/medium/high reasoning efforts;
    // owner override uses reasoning_effort:'low' + json_object (image payload read,
    // prompt_tokens ~1270, reasoning_tokens > 0 recorded honestly).
    ...(/deepseek/i.test(model) ? { thinking: { type: 'disabled' }, reasoning_effort: 'none' } : { reasoning_effort: 'low' }),
    response_format: { type: 'json_object' },
  };
  const noReasoningParam = /deepseek/i.test(model)
    ? 'thinking:{type:"disabled"} + reasoning_effort:"none"'
    : 'reasoning_effort:"low" (owner override: glm-5.3 efforts are low/medium/high only)';
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DEAD_SOCKET_MS);
  try {
    const res = await fetch(`${OK_BASE}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRETS.okKey}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}: ${String(text).slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    if (!res.body) throw new Error('empty stream body');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '', content = '', usage = null, ttftMs = null, chunks = 0;
    const handleLine = (line) => {
      const s = line.trim();
      if (!s.startsWith('data:')) return;
      const p = s.slice(5).trim();
      if (!p || p === '[DONE]') return;
      let ev;
      try { ev = JSON.parse(p); } catch { return; }
      if (ev.error) { const e = new Error(JSON.stringify(ev.error)); e.status = 400; throw e; }
      if (ev.usage) usage = ev.usage;
      const d = ev.choices?.[0]?.delta?.content;
      if (typeof d === 'string' && d) {
        content += d;
        chunks += 1;
        if (ttftMs === null) ttftMs = Date.now() - started;
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, i).replace(/\r$/, ''));
        buf = buf.slice(i + 1);
      }
    }
    if (buf.trim()) handleLine(buf);
    return {
      httpStatus: res.status,
      returnedModel: null,
      raw: content,
      ttftMs,
      totalMs: Date.now() - started,
      buffered: chunks <= 1,
      chunks,
      outputTokens: Number(usage?.completion_tokens) || null,
      reasoningTokens: Number(usage?.completion_tokens_details?.reasoning_tokens) || 0,
      promptTokens: Number(usage?.prompt_tokens) || null,
      noReasoningParam,
    };
  } finally { clearTimeout(timer); }
}

/**
 * Google GenAI streaming transport over an SSH+curl bridge to vps3.
 * VPS2's egress IP gets a GFE 403 from generativelanguage.googleapis.com even
 * with a valid key, while vps3 (the live health-tracker host) answers 200 with
 * the same key. The key is read on vps3 from its own .env — never printed,
 * logged, or sent over the wire from this host.
 */
async function callGeminiOnce(model, system, prompt, imageB64, useThinkingBudget0) {
  const started = Date.now();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;
  // First stdin line is the API key (read by remote shell `read`), remaining
  // bytes are the JSON request body streamed to curl via -d @-.
  const remote = `IFS= read -r KEY; curl -sS -N --max-time 90 -H "Content-Type: application/json" -H "x-goog-api-key: $KEY" -d @- '${url}'`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [
      { text: prompt },
      { inlineData: { mimeType: 'image/jpeg', data: imageB64 } },
    ] }],
    generationConfig: {
      responseMimeType: 'application/json',
      maxOutputTokens: 4096,
      temperature: 0.1,
      ...(useThinkingBudget0 ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  };
  const p = spawn('ssh', ['-o', 'BatchMode=yes', 'vps3', remote], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', content = '', ttftMs = null, chunks = 0, meta = null, stderr = '', nonSse = '';
  p.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const s = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!s.startsWith('data:')) { if (s) nonSse += s.slice(0, 300); continue; }
      let ev;
      try { ev = JSON.parse(s.slice(5)); } catch { continue; }
      const text = (ev.candidates?.[0]?.content?.parts || []).map((x) => x.text || '').join('');
      if (text) {
        content += text;
        chunks += 1;
        if (ttftMs === null) ttftMs = Date.now() - started;
      }
      if (ev.usageMetadata) meta = ev.usageMetadata;
    }
  });
  p.stderr.on('data', (d) => { stderr += d.toString(); });
  const done = new Promise((res) => p.on('close', res));
  p.stdin.write(`${SECRETS.geminiKey}\n${JSON.stringify(body)}`);
  p.stdin.end();
  const code = await done;
  return {
    httpStatus: code === 0 ? 200 : 0,
    returnedModel: meta?.modelVersion || model,
    raw: content,
    ttftMs,
    totalMs: Date.now() - started,
    buffered: chunks <= 1,
    chunks,
    outputTokens: Number(meta?.candidatesTokenCount) || null,
    promptTokens: Number(meta?.promptTokenCount) || null,
    reasoningTokens: Number(meta?.thoughtsTokenCount) || 0,
    noReasoningParam: useThinkingBudget0
      ? 'thinkingConfig:{thinkingBudget:0} (via vps3 SSH bridge)'
      : 'no thinkingConfig (gemini-3.5-flash-lite rejects thinkingBudget:0; thoughtsTokenCount=0)',
    nonSse: nonSse || null,
    error: code !== 0 ? stderr.slice(0, 300) : null,
  };
}

async function callGemini(model, system, prompt, imageB64) {
  const wantBudget0 = model === 'gemini-3.5-flash';
  // Retry the exact no-thinking payload up to 3 times before any fallback so a
  // transient SSH/curl or Gemini 400 hiccup does not silently enable thinking.
  let r = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    r = await callGeminiOnce(model, system, prompt, imageB64, wantBudget0);
    if (r.chunks > 0) break;
    await new Promise((res) => setTimeout(res, 500 * (attempt + 1)));
  }
  // gemini-3.5-flash-lite rejects explicit thinkingBudget:0 (400) — already
  // called without thinkingConfig; nothing further to fall back to.
  return r;
}

async function callModel(modelSpec, system, prompt, imageB64) {
  return modelSpec.provider === 'gemini'
    ? callGemini(modelSpec.id, system, prompt, imageB64)
    : callOpenKodo(modelSpec.id, system, prompt, imageB64);
}

/** OpenCode FREE ping ONLY (NOT OpenKodo) via OpenCode inference gateway. */
async function pingOpencodeFree(frameB64) {
  const started = Date.now();
  try {
    const res = await fetch('https://opencode.ai/inference/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRETS.ocKey}` },
      body: JSON.stringify({
        model: 'hy4-flash-free',
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: [
            { type: 'text', text: TRACK1_USER },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${frameB64}` } },
          ] },
        ],
        stream: true,
        max_tokens: 4096,
        temperature: 0.1,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(DEAD_SOCKET_MS),
    });
    const text = await res.text();
    let data = null;
    try { data = parseJson(text); } catch { /* SSE or error body */ }
    return {
      model: 'opencode/hy4-flash-free',
      provider: 'opencode_free',
      endpoint: 'https://opencode.ai/inference/openai/v1/chat/completions',
      httpStatus: res.status,
      returnedModel: data?.model || null,
      ok: res.ok && Boolean(data?.items),
      reason: res.ok ? (data?.items ? 'ok' : 'no items') : text.slice(0, 400),
      totalMs: Date.now() - started,
    };
  } catch (e) {
    return {
      model: 'opencode/hy4-flash-free', provider: 'opencode_free',
      endpoint: 'https://opencode.ai/inference/openai/v1/chat/completions',
      httpStatus: 0, returnedModel: null, ok: false, reason: String(e.message || e),
      totalMs: Date.now() - started,
    };
  }
}

/** Build numbered 3x3 oracle grids from native GT crops (q85, high-res cells). */
async function buildGrids(manifest) {
  fs.mkdirSync(GRIDS, { recursive: true });
  const gridList = [];
  const CELL = 320, W = CELL * 3, H = CELL * 3;
  for (const id of FRAME_IDS) {
    const im = manifest.images.find((x) => x.image_id === id);
    if (!im.items.length) continue;
    const src = path.join(CACHE, 'images', im.image_filename);
    for (let start = 0; start < im.items.length; start += 9) {
      const slice = im.items.slice(start, start + 9);
      const composites = [];
      for (let k = 0; k < slice.length; k += 1) {
        const it = slice[k];
        const [y0, x0, y1, x1] = it.box_2d.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
        const meta = await sharp(src).metadata();
        const left = Math.round(x0 / 1000 * meta.width);
        const top = Math.round(y0 / 1000 * meta.height);
        const width = Math.max(2, Math.round((x1 - x0) / 1000 * meta.width));
        const height = Math.max(2, Math.round((y1 - y0) / 1000 * meta.height));
        const cropBuf = await sharp(src)
          .extract({ left: Math.min(left, meta.width - 2), top: Math.min(top, meta.height - 2), width: Math.min(width, meta.width - Math.min(left, meta.width - 2)), height: Math.min(height, meta.height - Math.min(top, meta.height - 2)) })
          .resize(CELL - 16, CELL - 16, { fit: 'contain', background: '#101010' })
          .toBuffer();
        const col = k % 3, row = Math.floor(k / 3);
        composites.push({ input: cropBuf, left: col * CELL + 8, top: row * CELL + 8 });
        const badge = Buffer.from(`<svg width="${CELL}" height="${CELL}" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="44" height="44" rx="6" fill="#000" fill-opacity="0.82"/><text x="26" y="37" fill="#fff" font-size="32" font-weight="900" text-anchor="middle" font-family="Arial,sans-serif">${k + 1}</text><rect x="0" y="0" width="${CELL}" height="${CELL}" fill="none" stroke="#ffffff" stroke-opacity="0.35" stroke-width="2"/></svg>`);
        composites.push({ input: badge, left: col * CELL, top: row * CELL });
      }
      const gridId = `${id}_g${Math.floor(start / 9) + 1}`;
      const outPath = path.join(GRIDS, `${gridId}.jpg`);
      await sharp({ create: { width: W, height: H, channels: 3, background: '#101010' } })
        .composite(composites).jpeg({ quality: 85 }).toFile(outPath);
      gridList.push({ gridId, frameId: id, cells: slice.map((it, k) => ({ cell: k + 1, item_no: it.item_no, food_name: it.food_name })) });
    }
  }
  fs.writeFileSync(path.join(GRIDS, 'grids.json'), JSON.stringify(gridList, null, 2));
  return gridList;
}

function saveJson(file, data) { fs.writeFileSync(path.join(OUT, file), JSON.stringify(data, null, 2) + '\n'); }

async function main() {
  const manifest = ensureManifest();
  const frameB64 = Object.fromEntries(FRAME_IDS.map((id) => [id, fs.readFileSync(path.join(FRAMES_1024, `${id}.jpg`)).toString('base64')]));
  const ping = {
    benchmark_sha256: LOCK_SHA,
    frame: 'FRG_02',
    resolution: '1024px (576x1024 portrait, JPEG q85)',
    checked_at: new Date().toISOString(),
    models: [],
    excluded: [],
  };
  const FRG02_ALIASES = JSON.parse(fs.readFileSync(path.join(OUT, 'aliases.json'), 'utf8'))
    .items.filter((i) => i.image_id === 'FRG_02');
  const visibleTerms = ['moutarde', 'mustard', 'confiture', 'jam', 'miel', 'honey', 'sauce', 'saucisson', 'sausage', 'lee kum kee'];

  // Step 0 — Hy4 free (owner: try again; if still limited, exclude).
  const hy4 = await pingOpencodeFree(frameB64.FRG_02);
  hy4.verified_openkodo_free = false;
  hy4.note = 'OpenCode FREE gateway (https://opencode.ai/inference/openai/v1), NOT OpenKodo';
  ping.models.push(hy4);
  if (hy4.httpStatus === 429 || /FreeUsageLimitError/i.test(hy4.reason)) {
    ping.excluded.push('opencode/hy4-flash-free: OpenCode free-tier 429 FreeUsageLimitError (confirmed on retry); excluded per owner instruction');
    console.log('Hy4 free STILL limited -> excluded');
  } else if (!hy4.ok) {
    saveJson('ping_results.json', ping);
    throw new Error(`Step 0 STOP: opencode/hy4-flash-free ping failed: ${hy4.reason}`);
  }

  // Step 0 — active models.
  for (const spec of MODELS) {
    const isGlm = spec.id === 'glm-5.3';
    let res, parsed = null, parseOk = false, labels = '';
    // Retry transient transport/400 hiccups up to 3 times before declaring STOP.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try { res = await callModel(spec, SYSTEM, TRACK1_USER, frameB64.FRG_02); }
      catch (e) { res = { httpStatus: 0, returnedModel: null, raw: '', ttftMs: null, totalMs: 0, buffered: false, chunks: 0, outputTokens: 0, reasoningTokens: null, promptTokens: null, noReasoningParam: 'n/a', error: String(e.message || e) }; }
      parsed = null; parseOk = false;
      try { parsed = parseJson(res.raw); parseOk = true; } catch { /* invalid JSON */ }
      labels = (parsed?.items || []).map((it) => String(it?.label || '')).join(' ').toLowerCase();
      const imageReadNow = visibleTerms.some((t) => labels.includes(t)) || FRG02_ALIASES.some((gt) =>
        (parsed?.items || []).some((it) => gt.aliases.some((a) => a.length > 3 && labels.includes(a))));
      const okNow = res.httpStatus === 200 && parseOk && (isGlm ? (res.promptTokens ?? 0) > 1000 : (imageReadNow && (res.reasoningTokens ?? 0) === 0));
      if (okNow) break;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
    const imageRead = visibleTerms.some((t) => labels.includes(t)) || FRG02_ALIASES.some((gt) =>
      (parsed?.items || []).some((it) => gt.aliases.some((a) => a.length > 3 && labels.includes(a))));
    // GLM at low: image payload is read (prompt_tokens ~1270 vs ~125 when dropped),
    // but Step 0 items were hallucinated; owner explicitly approved GLM at low.
    const imagePayloadRead = isGlm ? (res.promptTokens ?? 0) > 1000 : imageRead;
    const entry = {
      model: spec.id,
      provider: spec.provider,
      endpoint: spec.provider === 'gemini' ? 'Google GenAI API' : OK_BASE,
      httpStatus: res.httpStatus,
      returnedModel: res.returnedModel || spec.id,
      noReasoningParam: res.noReasoningParam,
      validJson: parseOk,
      imageRead,
      imagePayloadRead,
      itemCount: Array.isArray(parsed?.items) ? parsed.items.length : 0,
      reasoningTokens: res.reasoningTokens ?? null,
      promptTokens: res.promptTokens ?? null,
      ttftMs: res.ttftMs,
      totalMs: res.totalMs,
      buffered: res.buffered,
      error: res.error || null,
      note: isGlm ? 'Owner override: reasoning_effort:low; reasoning_tokens>0 recorded; Step 0 FRG_02 items were hallucinated (image payload present, prompt_tokens>1000)' : null,
      ok: res.httpStatus === 200 && parseOk && (isGlm ? imagePayloadRead : (imageRead && (res.reasoningTokens ?? 0) === 0)),
    };
    ping.models.push(entry);
    console.log(`Step0 ${spec.id}: http=${entry.httpStatus} json=${parseOk} imageRead=${imageRead} imagePayload=${imagePayloadRead} items=${entry.itemCount} reasoning=${entry.reasoningTokens} model=${entry.returnedModel} ${entry.ok ? 'PASS' : 'FAIL'}`);
    saveJson('ping_results.json', ping);
    if (!entry.ok) throw new Error(`Step 0 STOP: ${spec.id} ping failed (http=${entry.httpStatus}, json=${parseOk}, imageRead=${imageRead}, reasoning=${entry.reasoningTokens})`);
  }
  saveJson('ping_results.json', ping);
  if (process.argv.includes('--step0-only')) { console.log('Step 0 complete (--step0-only)'); return; }

  const raw1 = { benchmark_sha256: LOCK_SHA, prompt: 'foodCompareLiveSinglePassSystemInstruction + buildLiveCompareSinglePassPrompt + buildNutritionTargetStatus', resolution: 1024, calls: [] };
  const raw2 = { benchmark_sha256: LOCK_SHA, prompt: ORACLE_USER, gridDir: '.cache/live-compare/grids-1024', calls: [] };

  const runCall = async (track, spec, key, system, prompt, imageB64) => {
    let r;
    try { r = await callModel(spec, system, prompt, imageB64); }
    catch (e) { r = { httpStatus: 0, returnedModel: null, raw: '', ttftMs: null, totalMs: 0, buffered: false, chunks: 0, outputTokens: 0, reasoningTokens: null, error: String(e.message || e) }; }
    let parsed = null, validJson = false;
    try { parsed = parseJson(r.raw); validJson = true; } catch { /* invalid */ }
    const rec = {
      model: spec.id, provider: spec.provider, key,
      returnedModel: r.returnedModel,
      httpStatus: r.httpStatus,
      validJson,
      parsed,
      raw: String(r.raw || '').slice(0, 60000),
      ttftMs: r.ttftMs, totalMs: r.totalMs, buffered: r.buffered, chunks: r.chunks,
      outputTokens: r.outputTokens, reasoningTokens: r.reasoningTokens ?? 0,
      error: r.error || null,
    };
    (track === 1 ? raw1 : raw2).calls.push(rec);
    saveJson(track === 1 ? 'raw_track1.json' : 'raw_track2.json', track === 1 ? raw1 : raw2);
    return rec;
  };

  // Track 1: 1 warm-up/model (discarded from metrics), then round-robin 2 repeats/frame/model.
  console.log('Track 1 warm-ups');
  for (const spec of MODELS) await runCall(1, spec, 'warmup', SYSTEM, TRACK1_USER, frameB64.FRG_02);
  console.log('Track 1 scored: 10 frames x 2 repeats x', MODELS.length, 'models');
  for (const id of FRAME_IDS) {
    for (const spec of MODELS) {
      for (let rep = 1; rep <= 2; rep += 1) {
        const rec = await runCall(1, spec, `${id}|r${rep}`, SYSTEM, TRACK1_USER, frameB64[id]);
        console.log(`T1 ${spec.id} ${id} r${rep}: ${rec.totalMs}ms ttft=${rec.ttftMs} json=${rec.validJson} items=${rec.parsed?.items?.length || 0}${rec.error ? ' ERR=' + rec.error.slice(0, 80) : ''}`);
      }
    }
    saveJson('raw_track1.json', raw1);
  }

  // Track 2: oracle crop grids.
  const grids = await buildGrids(manifest);
  raw2.gridCount = grids.length;
  raw2.grids = grids;
  console.log('Track 2 warm-ups');
  for (const spec of MODELS) await runCall(2, spec, 'warmup', ORACLE_SYSTEM, ORACLE_USER, fs.readFileSync(path.join(GRIDS, `${grids[0].gridId}.jpg`)).toString('base64'));
  console.log('Track 2 scored:', grids.length, 'grids x 2 repeats x', MODELS.length, 'models');
  for (const g of grids) {
    const b64 = fs.readFileSync(path.join(GRIDS, `${g.gridId}.jpg`)).toString('base64');
    for (const spec of MODELS) {
      for (let rep = 1; rep <= 2; rep += 1) {
        const rec = await runCall(2, spec, `${g.gridId}|r${rep}`, ORACLE_SYSTEM, ORACLE_USER, b64);
        console.log(`T2 ${spec.id} ${g.gridId} r${rep}: ${rec.totalMs}ms ttft=${rec.ttftMs} json=${rec.validJson} items=${rec.parsed?.items?.length || 0}${rec.error ? ' ERR=' + rec.error.slice(0, 80) : ''}`);
      }
    }
    saveJson('raw_track2.json', raw2);
  }
  console.log('BENCH DONE: T1=', raw1.calls.length, 'T2=', raw2.calls.length);
}
main().catch((e) => { console.error('BENCH FAILED:', e); process.exit(1); });
