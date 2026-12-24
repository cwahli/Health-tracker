#!/usr/bin/env node
/**
 * Step 2 — Track-2 "Path to >=90%" ablation (no 3x3 grid):
 *   2 images per call: (1) full frame downscaled 384px long edge q75 scene context,
 *   (2) native crop with 15% bbox padding each side clamped to frame, capped 512px
 *   long edge preserving aspect, no badge. Identify ONLY the product in Image 2.
 * Models: 1214 (OpenKodo concurrency 4) and gemini-3.5-flash-lite (concurrency 1).
 * Usage: node --import tsx step2_padded_ablation.mjs --model=1214|lite
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
const require = createRequire(path.join(WT, 'package.json'));
const sharp = require('sharp');
const MANIFEST = '/var/tmp/benchmark-v26/benchmark_manifest.json';
const IMAGES = '/var/tmp/benchmark-v26/images';

const arg = (name, def) => { const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`)); return hit ? (hit.includes('=') ? hit.split('=').slice(1).join('=') : true) : def; };
const MODEL_KEY = String(arg('model', '1214'));

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const flags = JSON.parse(fs.readFileSync(path.join(MS, 'audit_v26_ceiling/unidentifiable_gt.json'), 'utf8'));
const flaggedSet = new Set(flags.flagged.map((f) => `${f.image_id}|${f.item_no}`));
const okKey = JSON.parse(fs.readFileSync('/home/administrator/.config/opencode/opencode.json', 'utf8'))?.provider?.openkodo?.options?.apiKey;

function geminiKey() {
  const text = fs.readFileSync('/home/administrator/src/work/.env', 'utf8');
  const m = /^\s*Gemini\s*=\s*(.+?)\s*$/m.exec(text);
  return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : '';
}
const GEMINI_KEY = MODEL_KEY === 'lite' ? geminiKey() : '';

const SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout identifying one food product in a supermarket/fridge scene (Mode D).',
  'EVALUATION ONLY (NON-ADDITIVE): candidate identity only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
  'You receive TWO images: Image 1 = full-frame scene context (French/European fridge or supermarket aisle) for scale/category only; Image 2 = a padded native crop of the TARGET product.',
  'Identify ONLY the product shown in Image 2. Use Image 1 only to understand scale/category/context; never describe other products from Image 1.',
].join('\n');
const USER = [
  'Identify ONLY the product shown in Image 2 (the padded native crop). Use Image 1 only for scale/category context.',
  'Return ONLY valid JSON: {"label":"<specific product name>"}. No bounding boxes, no rank, no nutrients, no commentary.',
].join('\n');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function callOpenKodo(frameB64, cropB64) {
  const started = Date.now();
  const body = {
    model: 'deepseek-v4.1-flash-1214',
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: [
        { type: 'text', text: 'Image 1 (scene context):' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${frameB64}` } },
        { type: 'text', text: 'Image 2 (target product crop):' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${cropB64}` } },
        { type: 'text', text: USER },
      ] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 1024,
    temperature: 0.1,
    thinking: { type: 'disabled' },
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    const res = await fetch('https://api.openkodo.dev/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${okKey}` },
      body: JSON.stringify(body), signal: ctrl.signal,
    });
    if (!res.ok) { const t = await res.text().catch(() => ''); const e = new Error(`HTTP ${res.status}: ${t.slice(0, 300)}`); e.status = res.status; throw e; }
    const reader = res.body.getReader(); const dec = new TextDecoder();
    let buf = '', content = '', usage = null, ttftMs = null;
    const handle = (line) => {
      const s = line.trim(); if (!s.startsWith('data:')) return;
      const p = s.slice(5).trim(); if (!p || p === '[DONE]') return;
      let ev; try { ev = JSON.parse(p); } catch { return; }
      if (ev.usage) usage = ev.usage;
      const d = ev.choices?.[0]?.delta?.content;
      if (typeof d === 'string' && d) { content += d; if (ttftMs === null) ttftMs = Date.now() - started; }
    };
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
    }
    if (buf.trim()) handle(buf);
    return { raw: content, usage, ttftMs, totalMs: Date.now() - started, httpStatus: res.status };
  } finally { clearTimeout(timer); }
}

async function callGemini(frameB64, cropB64) {
  const started = Date.now();
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse';
  const remote = `IFS= read -r KEY; curl -sS -N --max-time 90 -H "Content-Type: application/json" -H "x-goog-api-key: $KEY" -d @- '${url}'`;
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM }] },
    contents: [{ role: 'user', parts: [
      { text: 'Image 1 (scene context):' },
      { inlineData: { mimeType: 'image/jpeg', data: frameB64 } },
      { text: 'Image 2 (target product crop):' },
      { inlineData: { mimeType: 'image/jpeg', data: cropB64 } },
      { text: USER },
    ] }],
    generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 1024, temperature: 0.1 },
  };
  const p = spawn('ssh', ['-o', 'BatchMode=yes', 'vps3', remote], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '', content = '', ttftMs = null, chunks = 0, meta = null, nonSse = '', stderr = '';
  p.stdout.on('data', (d) => {
    buf += d.toString(); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const s = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!s.startsWith('data:')) { if (s) nonSse += s.slice(0, 300); continue; }
      let ev; try { ev = JSON.parse(s.slice(5)); } catch { continue; }
      if (ev.error) { nonSse += JSON.stringify(ev.error).slice(0, 300); continue; }
      const text = (ev.candidates?.[0]?.content?.parts || []).map((x) => x.text || '').join('');
      if (text) { content += text; chunks += 1; if (ttftMs === null) ttftMs = Date.now() - started; }
      if (ev.usageMetadata) meta = ev.usageMetadata;
    }
  });
  p.stderr.on('data', (d) => { stderr += d.toString(); });
  const done = new Promise((res) => p.on('close', res));
  p.stdin.write(`${GEMINI_KEY}\n${JSON.stringify(body)}`); p.stdin.end();
  const code = await done;
  return {
    raw: content, totalMs: Date.now() - started, ttftMs, httpStatus: code === 0 ? 200 : 0,
    usage: meta ? { completion_tokens: meta.candidatesTokenCount, prompt_tokens: meta.promptTokenCount, thoughts_tokens: meta.thoughtsTokenCount || 0 } : null,
    error: nonSse || (code !== 0 ? stderr.slice(0, 300) : null),
  };
}

function parseLabel(raw) {
  let s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no JSON object');
  const obj = JSON.parse(s.slice(a, b + 1));
  const label = obj && typeof obj.label === 'string' ? obj.label.trim() : '';
  if (!label) throw new Error('missing label');
  return { obj, label };
}

async function buildPayloads(rows) {
  const frameCache = new Map();
  const out = [];
  for (const r of rows) {
    const im = manifest.images.find((x) => x.image_id === r.image_id);
    const framePath = path.join(IMAGES, im.image_filename);
    if (!frameCache.has(r.image_id)) {
      const meta = await sharp(framePath).metadata();
      const frameBuf = await sharp(framePath).resize({ width: 384, height: 384, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer();
      frameCache.set(r.image_id, { b64: frameBuf.toString('base64'), meta, buffer: frameBuf });
    }
    const { meta, b64: frameB64 } = frameCache.get(r.image_id);
    const W = meta.width, H = meta.height;
    const [y0, x0, y1, x1] = r.box_2d.map(Number);
    let left = x0 / 1000 * W, top = y0 / 1000 * H;
    let right = x1 / 1000 * W, bottom = y1 / 1000 * H;
    const bw = right - left, bh = bottom - top;
    left = Math.max(0, Math.floor(left - 0.15 * bw));
    top = Math.max(0, Math.floor(top - 0.15 * bh));
    right = Math.min(W, Math.ceil(right + 0.15 * bw));
    bottom = Math.min(H, Math.ceil(bottom + 0.15 * bh));
    const width = Math.max(2, right - left), height = Math.max(2, bottom - top);
    const cropBuf = await sharp(framePath).extract({ left, top, width, height })
      .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 }).toBuffer();
    const cropMeta = await sharp(cropBuf).metadata();
    out.push({
      image_id: r.image_id, item_no: r.item_no, food_name: r.food_name, group: r.group,
      box_2d: r.box_2d, padded_box_px: [left, top, width, height],
      frame_384: { width: (await sharp(frameCache.get(r.image_id).buffer).metadata()).width, height: (await sharp(frameCache.get(r.image_id).buffer).metadata()).height },
      crop_512: { width: cropMeta.width, height: cropMeta.height },
      frameB64, cropB64: cropBuf.toString('base64'),
    });
  }
  return out;
}

async function main() {
  if (!['1214', 'lite'].includes(MODEL_KEY)) throw new Error('--model must be 1214 or lite');
  const rows = [];
  for (const im of manifest.images) for (const it of im.items) {
    const key = `${im.image_id}|${it.item_no}`;
    if (flaggedSet.has(key)) continue; // cleaned identifiable subset only (N_clean=116)
    rows.push({ key, image_id: im.image_id, item_no: it.item_no, food_name: it.food_name, box_2d: it.box_2d, group: (/^FRG_/.test(im.image_id) ? 'Home' : (['BRD_04', 'BSC_04', 'FRZ_04'].includes(im.image_id) ? 'Close-up' : 'Wide-dense')) });
  }
  console.log('cleaned rows', rows.length);
  const payloads = await buildPayloads(rows);
  const outFile = path.join(__dirname, `step2_raw_${MODEL_KEY}.json`);
  const out = {
    benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
    model: MODEL_KEY === '1214' ? 'deepseek-v4.1-flash-1214' : 'gemini-3.5-flash-lite',
    input_spec: 'Image1 full frame 384px long edge q75; Image2 native crop +15% padding each side clamped, capped 512px long edge preserving aspect, no badge; 1 repeat; N_clean=116',
    prompt: { system: SYSTEM, user: USER },
    calls: [],
  };
  let stoppedReason = null;
  if (MODEL_KEY === '1214') {
    // Concurrency 4 with retry on 429 concurrency_limit.
    let idx = 0;
    const concurrency = 4;
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        if (stoppedReason) return;
        const my = idx++; if (my >= payloads.length) return;
        const p = payloads[my];
        let rec = null;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          try {
            const r = await callOpenKodo(p.frameB64, p.cropB64);
            let label = '', valid = false, err = null;
            try { const parsed = parseLabel(r.raw); label = parsed.label; valid = true; } catch (e) { err = String(e.message); }
            rec = {
              image_id: p.image_id, item_no: p.item_no, gt_name: p.food_name, group: p.group,
              box_2d: p.box_2d, padded_box_px: p.padded_box_px, crop_512: p.crop_512, frame_384: p.frame_384,
              label, raw: String(r.raw || '').slice(0, 4000), valid_json: valid, parse_error: err,
              latency_ms: r.totalMs, ttft_ms: r.ttftMs, usage: r.usage, http_status: r.httpStatus, error: null,
            };
            if (valid) break;
          } catch (e) {
            const retryable = !e.status || e.status === 429 || e.status >= 500;
            if (!retryable || attempt === 3) {
              rec = { image_id: p.image_id, item_no: p.item_no, gt_name: p.food_name, group: p.group, box_2d: p.box_2d, padded_box_px: p.padded_box_px, crop_512: p.crop_512, frame_384: p.frame_384, label: '', raw: '', valid_json: false, parse_error: null, latency_ms: 0, ttft_ms: null, usage: null, http_status: e.status || 0, error: String(e.message || e).slice(0, 300) };
              break;
            }
            await sleep(800 * (attempt + 1));
          }
        }
        out.calls.push(rec);
        console.log(`1214 ${out.calls.length}/${payloads.length} ${p.image_id}#${p.item_no} -> "${rec.label}" ${rec.latency_ms}ms${rec.error ? ' ERR' : ''}`);
        if (out.calls.length % 10 === 0) fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
      }
    });
    await Promise.all(workers);
  } else {
    // Gemini concurrency 1; stop cleanly if quota/503 rate-limited.
    let consecutiveFails = 0, first20 = 0, first20Fail = 0;
    for (const p of payloads) {
      if (stoppedReason) break;
      let rec = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const r = await callGemini(p.frameB64, p.cropB64);
          let label = '', valid = false, err = null;
          try { const parsed = parseLabel(r.raw); label = parsed.label; valid = true; } catch (e) { err = String(e.message); }
          rec = { image_id: p.image_id, item_no: p.item_no, gt_name: p.food_name, group: p.group, box_2d: p.box_2d, padded_box_px: p.padded_box_px, crop_512: p.crop_512, frame_384: p.frame_384, label, raw: String(r.raw || '').slice(0, 4000), valid_json: valid, parse_error: err, latency_ms: r.totalMs, ttft_ms: r.ttftMs, usage: r.usage, http_status: r.httpStatus, error: r.error || null };
          if (valid) break;
          if (r.error && /429|quota|503|high demand/i.test(r.error)) { rec.error = r.error; }
        } catch (e) { rec = { image_id: p.image_id, item_no: p.item_no, gt_name: p.food_name, group: p.group, box_2d: p.box_2d, padded_box_px: p.padded_box_px, crop_512: p.crop_512, frame_384: p.frame_384, label: '', raw: '', valid_json: false, parse_error: null, latency_ms: 0, ttft_ms: null, usage: null, http_status: 0, error: String(e.message || e).slice(0, 300) }; }
        if (rec.error && /429|quota.*exceed|RESOURCE_EXHAUSTED/i.test(rec.error)) { stoppedReason = `Gemini quota/rate limit: ${rec.error.slice(0, 180)}`; break; }
        if (attempt === 0) await sleep(1200);
      }
      out.calls.push(rec);
      if (rec.valid_json) consecutiveFails = 0; else consecutiveFails += 1;
      if (out.calls.length <= 20) { first20 += 1; if (!rec.valid_json) first20Fail += 1; }
      console.log(`lite ${out.calls.length}/${payloads.length} ${p.image_id}#${p.item_no} -> "${rec.label}" ${rec.latency_ms}ms${rec.error ? ' ERR' : ''}`);
      if (out.calls.length % 10 === 0) fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
      if (consecutiveFails >= 8) { stoppedReason = `8 consecutive Gemini failures (503/rate-limit): ${String(rec.error || '').slice(0, 160)}`; break; }
      if (first20 === 20 && first20Fail / 20 > 0.5) { stoppedReason = `>50% failures in first 20 Gemini calls`; break; }
    }
  }
  out.stopped_reason = stoppedReason;
  out.completed_calls = out.calls.length;
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
  console.log('DONE', MODEL_KEY, 'calls', out.calls.length, stoppedReason || '');
}
main().catch((e) => { console.error(e); process.exit(1); });
