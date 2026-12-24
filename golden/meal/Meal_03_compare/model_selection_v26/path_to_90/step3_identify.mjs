#!/usr/bin/env node
/**
 * Step 3.2 — Pipe Stage-1 detected boxes into the Stage-2 padded-crop+context
 * identifier (deepseek-v4.1-flash-1214, parallel batch concurrency 4/adaptive).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const require = createRequire(path.join(WT, 'package.json'));
const sharp = require('sharp');
const manifest = JSON.parse(fs.readFileSync('/var/tmp/benchmark-v26/benchmark_manifest.json', 'utf8'));
const boxesDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'step3_localization_boxes.json'), 'utf8'));
const okKey = JSON.parse(fs.readFileSync('/home/administrator/.config/opencode/opencode.json', 'utf8'))?.provider?.openkodo?.options?.apiKey;
const FRAMES = ['FRG_02', 'FRG_05', 'FRG_06', 'BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11'];
const CONC = Number(process.argv.find((a) => a.startsWith('--concurrency='))?.split('=')[1] || 4);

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let activeLimit = CONC;
let throttleUntil = 0;
let inFlight = 0;
let rateHits = 0;
function noteRateLimit() { rateHits += 1; if (rateHits >= 3) { activeLimit = Math.max(3, activeLimit - 1); throttleUntil = Date.now() + 2000; rateHits = 0; console.log('throttle limit', activeLimit); } }
function noteOk() { rateHits = 0; }
async function acquire() { for (;;) { if (inFlight < activeLimit && Date.now() >= throttleUntil) { inFlight += 1; return; } await sleep(200); } }
function release() { inFlight = Math.max(0, inFlight - 1); }

function parseLabel(raw) {
  let s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no JSON object');
  const obj = JSON.parse(s.slice(a, b + 1));
  const label = obj && typeof obj.label === 'string' ? obj.label.trim() : '';
  if (!label) throw new Error('missing label');
  return label;
}

async function callIdentify(frameB64, cropB64) {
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
    stream: true, stream_options: { include_usage: true }, max_tokens: 1024, temperature: 0.1,
    thinking: { type: 'disabled' }, reasoning_effort: 'none', response_format: { type: 'json_object' },
  };
  const res = await fetch('https://api.openkodo.dev/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${okKey}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) { const t = await res.text().catch(() => ''); const e = new Error(`HTTP ${res.status}: ${t.slice(0, 250)}`); e.status = res.status; throw e; }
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
  for (;;) { const { done, value } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); } }
  if (buf.trim()) handle(buf);
  return { raw: content, totalMs: Date.now() - started, ttftMs, usage };
}

async function main() {
  const t0 = Date.now();
  const jobs = [];
  const frameCache = new Map();
  for (const id of FRAMES) {
    const im = manifest.images.find((x) => x.image_id === id);
    const fp = `/var/tmp/benchmark-v26/images/${im.image_filename}`;
    const meta = await sharp(fp).metadata();
    const W = meta.width, H = meta.height;
    if (!frameCache.has(id)) {
      const frameBuf = await sharp(fp).resize({ width: 384, height: 384, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 75 }).toBuffer();
      frameCache.set(id, { frameB64: frameBuf.toString('base64') });
    }
    const frameB64 = frameCache.get(id).frameB64;
    // Facing-collapse cap for bounded Stage-2 budget: keep top-8 largest boxes per source tile (by area); report full 411-box Stage-1 detection separately.
    const byTile = new Map();
    for (const b of boxesDoc.frames[id].merged_boxes) {
      const t = b.source_tile || 'tile';
      if (!byTile.has(t)) byTile.set(t, []);
      byTile.get(t).push(b);
    }
    const capped = [];
    for (const arr of byTile.values()) {
      arr.sort((a, b) => ((b.box_2d[2] - b.box_2d[0]) * (b.box_2d[3] - b.box_2d[1])) - ((a.box_2d[2] - a.box_2d[0]) * (a.box_2d[3] - a.box_2d[1])));
      capped.push(...arr.slice(0, 8));
    }
    for (const box of capped) {
      const [y0, x0, y1, x1] = box.box_2d.map(Number);
      let left = x0 / 1000 * W, top = y0 / 1000 * H, right = x1 / 1000 * W, bottom = y1 / 1000 * H;
      const bw = right - left, bh = bottom - top;
      left = Math.max(0, Math.floor(left - 0.15 * bw));
      top = Math.max(0, Math.floor(top - 0.15 * bh));
      right = Math.min(W, Math.ceil(right + 0.15 * bw));
      bottom = Math.min(H, Math.ceil(bottom + 0.15 * bh));
      const width = Math.max(2, right - left), height = Math.max(2, bottom - top);
      const cropBuf = await sharp(fp).extract({ left, top, width, height })
        .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 }).toBuffer();
      const cm = await sharp(cropBuf).metadata();
      jobs.push({ frame_id: id, box_id: box.id, localizer_label: box.label, box_2d: box.box_2d, padded_box_px: [left, top, width, height], crop_512: { width: cm.width, height: cm.height }, frameB64, cropB64: cropBuf.toString('base64') });
    }
  }
  const outFile = path.join(__dirname, 'step3_identify_raw.json');
  let resumed = [];
  if (fs.existsSync(outFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      resumed = Array.isArray(prev.calls) ? prev.calls : [];
    } catch { /* ignore partial */ }
  }
  const resumedByKey = new Map(resumed.filter((c) => c && c.valid_json).map((c) => [`${c.frame_id}|${c.box_id}`, c]));
  const pending = [];
  const outCalls = [];
  for (const job of jobs) {
    const hit = resumedByKey.get(`${job.frame_id}|${job.box_id}`);
    if (hit) outCalls.push(hit); else pending.push(job);
  }
  console.log('stage2 jobs', jobs.length, 'capped from', FRAMES.reduce((s, id) => s + boxesDoc.frames[id].merged_box_count, 0), 'resumed', outCalls.length, 'pending', pending.length, 'concurrency', CONC);
  const out = {
    benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
    model: 'deepseek-v4.1-flash-1214',
    prompt: { system: SYSTEM, user: USER },
    stage1_wall_ms: boxesDoc.wall_ms,
    concurrency: CONC,
    box_cap: 'top-8 largest merged boxes per source tile by area (facing collapse for bounded Stage-2); full 411 Stage-1 boxes reported separately for detection recall',
    stage1_full_merged_boxes: FRAMES.reduce((s, id) => s + boxesDoc.frames[id].merged_box_count, 0),
    stage2_jobs: jobs.length,
    calls: outCalls,
  };
  let idx = 0, done = 0;
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (true) {
      await acquire();
      if (idx >= pending.length) { release(); return; }
      const my = idx++;
      const job = pending[my];
      let rec = null;
      try {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          try {
            const r = await callIdentify(job.frameB64, job.cropB64);
            let label = '', valid = false, err = null;
            try { label = parseLabel(r.raw); valid = true; } catch (e) { err = String(e.message); }
            rec = { frame_id: job.frame_id, box_id: job.box_id, localizer_label: job.localizer_label, box_2d: job.box_2d, padded_box_px: job.padded_box_px, crop_512: job.crop_512, label, raw: String(r.raw || '').slice(0, 2000), valid_json: valid, parse_error: err, latency_ms: r.totalMs, ttft_ms: r.ttftMs, usage: r.usage, http_status: 200, error: null };
            noteOk();
            if (valid) break;
          } catch (e) {
            const msg = String(e.message || e);
            if (/concurrency_limit|429/i.test(msg)) noteRateLimit();
            const retry = /429|concurrency_limit|terminated|fetch failed|aborted/i.test(msg) || (e.status && e.status >= 500);
            if (!retry || attempt === 4) { rec = { frame_id: job.frame_id, box_id: job.box_id, localizer_label: job.localizer_label, box_2d: job.box_2d, padded_box_px: job.padded_box_px, crop_512: job.crop_512, label: '', raw: '', valid_json: false, parse_error: null, latency_ms: 0, ttft_ms: null, usage: null, http_status: e.status || 0, error: msg.slice(0, 300) }; break; }
            await sleep(600 * (attempt + 1));
          }
        }
      } finally { release(); }
      out.calls.push(rec);
      done += 1;
      if (done % 10 === 0) { fs.writeFileSync(outFile, JSON.stringify(out)); console.log(`identified ${done}/${pending.length} (+${outCalls.length} resumed)`); }
    }
  }));
  out.identify_wall_ms = Date.now() - t0;
  out.total_wall_ms = out.stage1_wall_ms + out.identify_wall_ms;
  out.completed_calls = out.calls.length;
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
  console.log('STAGE2 DONE', out.calls.length, 'calls in', out.identify_wall_ms, 'ms');
}
main().catch((e) => { console.error(e); process.exit(1); });
