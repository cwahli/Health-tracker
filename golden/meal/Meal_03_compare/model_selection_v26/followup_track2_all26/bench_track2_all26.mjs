#!/usr/bin/env node
/**
 * Follow-up to #974 — Track 2 oracle-crop identification benchmark on ALL GT
 * items across all 26 locked Benchmark v2.6 frames.
 *
 * - max_tokens 8192 (raised from 4096 to avoid truncation)
 * - identify-only prompt (NO bounding boxes), json_object
 * - 2 repeats per grid per model, 1 warm-up per model discarded
 * - concurrency 1 per provider, alternating models grid by grid, 90s guard
 * - models: gemini-3.5-flash-lite, deepseek-v4.1-flash-1214,
 *   deepseek-v4.1-flash-1017 (baseline), gemini-3.5-flash, hy4-flash-free ping
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../../../../');
const require = createRequire(path.join(ROOT, 'package.json'));
const sharp = require('sharp');

const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const GRIDS = path.join(ROOT, '.cache/live-compare/grids-all26');
const OUT = __dirname;
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';
const MAX_TOKENS = 8192;
const DEAD_SOCKET_MS = 90000;
const OK_BASE = 'https://api.openkodo.dev/v1';

function loadSecrets() {
  const readKey = (file, names) => {
    try {
      const text = fs.readFileSync(file, 'utf8');
      for (const name of names) {
        const m = new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, 'm').exec(text);
        if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
      }
    } catch { /* ignore */ }
    return '';
  };
  const geminiKey = readKey('/home/administrator/src/work/.env', ['Gemini', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) ||
    readKey('/home/administrator/.config/health-tracker/secrets.env', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
  const okKey = JSON.parse(fs.readFileSync('/home/administrator/.config/opencode/opencode.json', 'utf8'))?.provider?.openkodo?.options?.apiKey || '';
  const ocKey = JSON.parse(fs.readFileSync('/home/administrator/.local/share/opencode/auth.json', 'utf8'))?.['opencode-go']?.key || '';
  return { geminiKey, okKey, ocKey };
}
const SECRETS = loadSecrets();

const ORACLE_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout identifying foods in numbered oracle crop grids (Mode D).',
  'EVALUATION ONLY (NON-ADDITIVE): candidate choices only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
  'Read the bold cell index 1..9 shown in each grid cell and identify the food/product in that cell.',
].join('\n');
const ORACLE_USER = [
  'ORACLE CROP GRID: a 3x3 grid of numbered crop cells (1..9). Some cells may be empty.',
  'Identify the food/product shown in each numbered cell by reading the packaging or product appearance.',
  'Return ONLY valid JSON: {"items":[{"cell":<int 1..9>,"label":"<specific food product name>"}]}.',
  'NO bounding boxes, NO ranks, NO nutrients, NO commentary. Omit blank cells.',
].join('\n');

const MODELS = [
  { id: 'gemini-3.5-flash-lite', provider: 'gemini' },
  { id: 'deepseek-v4.1-flash-1214', provider: 'openkodo' },
  { id: 'deepseek-v4.1-flash-1017', provider: 'openkodo' },
  { id: 'gemini-3.5-flash', provider: 'gemini' },
];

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

async function callOpenKodo(model, prompt, imageB64) {
  const body = {
    model,
    messages: [
      { role: 'system', content: ORACLE_SYSTEM },
      { role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageB64}` } },
      ] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: MAX_TOKENS,
    temperature: 0.1,
    thinking: { type: 'disabled' },
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
  };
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
      const err = new Error(`HTTP ${res.status}: ${String(text).slice(0, 240)}`);
      err.status = res.status; throw err;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '', content = '', usage = null, ttftMs = null, chunks = 0;
    const handle = (line) => {
      const s = line.trim();
      if (!s.startsWith('data:')) return;
      const p = s.slice(5).trim();
      if (!p || p === '[DONE]') return;
      let ev; try { ev = JSON.parse(p); } catch { return; }
      if (ev.error) { const e = new Error(JSON.stringify(ev.error)); e.status = 400; throw e; }
      if (ev.usage) usage = ev.usage;
      const d = ev.choices?.[0]?.delta?.content;
      if (typeof d === 'string' && d) {
        content += d; chunks += 1;
        if (ttftMs === null) ttftMs = Date.now() - started;
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
    }
    if (buf.trim()) handle(buf);
    return {
      httpStatus: res.status, returnedModel: null, raw: content, ttftMs,
      totalMs: Date.now() - started, buffered: chunks <= 1, chunks,
      outputTokens: Number(usage?.completion_tokens) || null,
      reasoningTokens: Number(usage?.completion_tokens_details?.reasoning_tokens) || 0,
      error: null, nonSse: null,
    };
  } finally { clearTimeout(timer); }
}

async function callGeminiOnce(model, prompt, imageB64, useThinkingBudget0) {
  const started = Date.now();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;
  const remote = `IFS= read -r KEY; curl -sS -N --max-time 90 -H "Content-Type: application/json" -H "x-goog-api-key: $KEY" -d @- '${url}'`;
  const body = {
    systemInstruction: { parts: [{ text: ORACLE_SYSTEM }] },
    contents: [{ role: 'user', parts: [
      { text: prompt },
      { inlineData: { mimeType: 'image/jpeg', data: imageB64 } },
    ] }],
    generationConfig: {
      responseMimeType: 'application/json',
      maxOutputTokens: MAX_TOKENS,
      temperature: 0.1,
      ...(useThinkingBudget0 ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  };
  const p = spawn('ssh', ['-o', 'BatchMode=yes', 'vps3', remote], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', content = '', ttftMs = null, chunks = 0, meta = null, modelVersion = null, stderr = '', nonSse = '';
  p.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const s = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!s.startsWith('data:')) { if (s) nonSse += s.slice(0, 400); continue; }
      let ev; try { ev = JSON.parse(s.slice(5)); } catch { continue; }
      if (ev.modelVersion) modelVersion = ev.modelVersion;
      if (ev.error) { nonSse += JSON.stringify(ev.error).slice(0, 400); continue; }
      const text = (ev.candidates?.[0]?.content?.parts || []).map((x) => x.text || '').join('');
      if (text) { content += text; chunks += 1; if (ttftMs === null) ttftMs = Date.now() - started; }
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
    returnedModel: modelVersion || meta?.modelVersion || null,
    raw: content, ttftMs, totalMs: Date.now() - started, buffered: chunks <= 1, chunks,
    outputTokens: Number(meta?.candidatesTokenCount) || null,
    reasoningTokens: Number(meta?.thoughtsTokenCount) || 0,
    error: nonSse || (code !== 0 ? stderr.slice(0, 300) : null),
    nonSse: nonSse || null,
  };
}

async function callGemini(model, prompt, imageB64) {
  const wantBudget0 = model === 'gemini-3.5-flash';
  let r = await callGeminiOnce(model, prompt, imageB64, wantBudget0);
  if (r.chunks === 0 && wantBudget0) r = await callGeminiOnce(model, prompt, imageB64, true);
  return r;
}

async function callModel(spec, prompt, imageB64) {
  return spec.provider === 'gemini' ? callGemini(spec.id, prompt, imageB64) : callOpenKodo(spec.id, prompt, imageB64);
}

async function pingOpencodeFree() {
  const started = Date.now();
  try {
    const res = await fetch('https://opencode.ai/inference/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRETS.ocKey}` },
      body: JSON.stringify({ model: 'hy4-flash-free', messages: [{ role: 'user', content: 'Return JSON {"ok":true}' }], max_tokens: 32 }),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    return { model: 'opencode/hy4-flash-free', provider: 'opencode_free', httpStatus: res.status, ok: res.ok, reason: text.slice(0, 320), totalMs: Date.now() - started };
  } catch (e) {
    return { model: 'opencode/hy4-flash-free', provider: 'opencode_free', httpStatus: 0, ok: false, reason: String(e.message || e), totalMs: Date.now() - started };
  }
}

async function buildGrids(manifest) {
  fs.mkdirSync(GRIDS, { recursive: true });
  const list = [];
  const CELL = 320, W = CELL * 3, H = CELL * 3;
  for (const im of manifest.images) {
    if (!im.items.length) continue;
    const src = path.join(CACHE, 'images', im.image_filename);
    const meta = await sharp(src).metadata();
    for (let start = 0; start < im.items.length; start += 9) {
      const slice = im.items.slice(start, start + 9);
      const composites = [];
      for (let k = 0; k < slice.length; k += 1) {
        const it = slice[k];
        const [y0, x0, y1, x1] = it.box_2d.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
        const left = Math.min(Math.round(x0 / 1000 * meta.width), meta.width - 2);
        const top = Math.min(Math.round(y0 / 1000 * meta.height), meta.height - 2);
        const width = Math.max(2, Math.min(meta.width - left, Math.round((x1 - x0) / 1000 * meta.width)));
        const height = Math.max(2, Math.min(meta.height - top, Math.round((y1 - y0) / 1000 * meta.height)));
        const crop = await sharp(src).extract({ left, top, width, height })
          .resize(CELL - 16, CELL - 16, { fit: 'contain', background: '#101010' }).toBuffer();
        const col = k % 3, row = Math.floor(k / 3);
        composites.push({ input: crop, left: col * CELL + 8, top: row * CELL + 8 });
        const badge = Buffer.from(`<svg width="${CELL}" height="${CELL}" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="44" height="44" rx="6" fill="#000" fill-opacity="0.82"/><text x="26" y="37" fill="#fff" font-size="32" font-weight="900" text-anchor="middle" font-family="Arial,sans-serif">${k + 1}</text><rect x="0" y="0" width="${CELL}" height="${CELL}" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="2"/></svg>`);
        composites.push({ input: badge, left: col * CELL, top: row * CELL });
      }
      const gridId = `${im.image_id}_g${Math.floor(start / 9) + 1}`;
      await sharp({ create: { width: W, height: H, channels: 3, background: '#101010' } })
        .composite(composites).jpeg({ quality: 85 }).toFile(path.join(GRIDS, `${gridId}.jpg`));
      list.push({ gridId, frameId: im.image_id, cells: slice.map((it, k) => ({ cell: k + 1, item_no: it.item_no, food_name: it.food_name })) });
    }
  }
  return list;
}

function saveJson(file, data) { fs.writeFileSync(path.join(OUT, file), JSON.stringify(data, null, 2) + '\n'); }

async function main() {
  const manifest = ensureManifest();
  const grids = await buildGrids(manifest);
  saveJson('grids.json', grids.map((g) => ({ gridId: g.gridId, frameId: g.frameId, cells: g.cells.length })));
  const firstGridB64 = fs.readFileSync(path.join(GRIDS, `${grids[0].gridId}.jpg`)).toString('base64');

  // Ping every candidate first; skip failed ones with exact reason.
  const ping = { checked_at: new Date().toISOString(), benchmark_sha256: LOCK_SHA, max_tokens: MAX_TOKENS, models: [], skipped: [] };
  const hy4 = await pingOpencodeFree();
  ping.models.push(hy4);
  if (!hy4.ok) ping.skipped.push({ model: 'opencode/hy4-flash-free', reason: `still 429/quota after reset wait: ${hy4.reason.slice(0, 160)}` });

  const active = [];
  for (const spec of MODELS) {
    let r, parsed = null, parseOk = false, attempts = 0;
    for (attempts = 1; attempts <= 2; attempts += 1) {
      try { r = await callModel(spec, ORACLE_USER, firstGridB64); } catch (e) {
        r = { httpStatus: 0, returnedModel: null, raw: '', error: String(e.message || e), reasoningTokens: null, outputTokens: 0, totalMs: 0 };
      }
      try { parsed = parseJson(r.raw); parseOk = true; } catch { parseOk = false; }
      if (r.httpStatus === 200 && parseOk) break;
      await new Promise((res) => setTimeout(res, 600));
    }
    const ok = r.httpStatus === 200 && parseOk && Array.isArray(parsed?.items);
    const entry = {
      model: spec.id, provider: spec.provider,
      httpStatus: r.httpStatus, returnedModel: r.returnedModel || null,
      validJson: parseOk, itemCount: parsed?.items?.length || 0,
      outputTokens: r.outputTokens ?? null, reasoningTokens: r.reasoningTokens ?? null,
      totalMs: r.totalMs ?? null,
      error: ok ? null : String(r.error || r.nonSse || (r.raw || '').slice(0, 200) || 'parse_fail'),
      ok,
    };
    ping.models.push(entry);
    if (ok) active.push(spec);
    else ping.skipped.push({ model: spec.id, reason: entry.error.slice(0, 220) });
    console.log(`PING ${spec.id}: ${ok ? 'PASS' : 'SKIP'} returned=${entry.returnedModel} http=${entry.httpStatus} json=${parseOk} tokens=${entry.outputTokens}`);
  }
  saveJson('ping_results.json', ping);
  if (!active.length) throw new Error('no active models after ping');

  const raw = {
    benchmark_sha256: LOCK_SHA, max_tokens: MAX_TOKENS, grid_dir: '.cache/live-compare/grids-all26',
    prompt: ORACLE_USER, grids, calls: [],
  };
  const runCall = async (spec, key, gridId) => {
    const b64 = fs.readFileSync(path.join(GRIDS, `${gridId}.jpg`)).toString('base64');
    let r;
    try { r = await callModel(spec, ORACLE_USER, b64); } catch (e) {
      r = { httpStatus: 0, returnedModel: null, raw: '', ttftMs: null, totalMs: 0, buffered: false, chunks: 0, outputTokens: 0, reasoningTokens: 0, error: String(e.message || e) };
    }
    let parsed = null, validJson = false, parseError = null;
    try { parsed = parseJson(r.raw); validJson = true; } catch (e) { parseError = String(e.message || e); }
    const rec = {
      model: spec.id, provider: spec.provider, key, gridId,
      returnedModel: r.returnedModel || null, httpStatus: r.httpStatus, validJson, parsed,
      parseError, raw: String(r.raw || '').slice(0, 120000),
      ttftMs: r.ttftMs, totalMs: r.totalMs, buffered: r.buffered, chunks: r.chunks,
      outputTokens: r.outputTokens, reasoningTokens: r.reasoningTokens ?? 0,
      error: r.error || null,
    };
    raw.calls.push(rec);
    saveJson('raw_track2_all26.json', raw);
    return rec;
  };

  console.log('Warm-ups for', active.map((m) => m.id).join(', '));
  for (const spec of active) await runCall(spec, 'warmup', grids[0].gridId);
  console.log('Scored:', grids.length, 'grids x 2 repeats x', active.length, 'models');
  for (const g of grids) {
    for (const spec of active) {
      for (let rep = 1; rep <= 2; rep += 1) {
        const rec = await runCall(spec, `${g.gridId}|r${rep}`, g.gridId);
        console.log(`T2 ${spec.id} ${g.gridId} r${rep}: ${rec.totalMs}ms ttft=${rec.ttftMs} json=${rec.validJson} items=${rec.parsed?.items?.length || 0} tok=${rec.outputTokens}${rec.error ? ' ERR=' + String(rec.error).slice(0, 80) : ''}`);
      }
    }
    saveJson('raw_track2_all26.json', raw);
  }
  console.log('DONE raw calls:', raw.calls.length, 'active models:', active.map((m) => m.id).join(','));
}
main().catch((e) => { console.error('BENCH FAILED:', e); process.exit(1); });
