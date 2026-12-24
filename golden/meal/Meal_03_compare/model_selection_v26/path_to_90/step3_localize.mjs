#!/usr/bin/env node
/**
 * Step 3.1 — Stage-1 box-only localization on the 10 Track-1 frames.
 * YOLOE/ultralytics is NOT installed locally -> 2x2 overlapping tiles
 * (15% overlap), deepseek-v4.1-flash-1214, max_tokens 2048, reasoning none,
 * NMS merge IoU>0.5, empty-frame check FRG_11.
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
const FRAMES = ['FRG_02', 'FRG_05', 'FRG_06', 'BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11'];
const okKey = JSON.parse(fs.readFileSync('/home/administrator/.config/opencode/opencode.json', 'utf8'))?.provider?.openkodo?.options?.apiKey;
const CONC = 4;

const SYS = [
  'You are a Clinical Dietitian & Vision Scout localizing packaged food/beverage items in a grocery/fridge image tile (Mode D).',
  'EVALUATION ONLY (NON-ADDITIVE): candidate boxes only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
  'Box every distinct packaged food/beverage SKU in THIS tile; skip shelves, fridge walls, appliances, empty/unlabelled containers and hands. Collapse identical facings of the same SKU into ONE box (frontmost facing) — one box per distinct product, not per facing. If the tile has no edible product, return {"items":[]}.',
].join('\n');
const USER = [
  'TILE: this image is one tile of a larger frame (tiles overlap adjacent tiles).',
  'Locate every distinct packaged food/beverage SKU in THIS tile with a tight box. Collapse identical facings of one SKU into ONE box; never output a box per identical facing.',
  'Return ONLY valid JSON: {"items":[{"label":"<short product name>","box_2d":[y0,x0,y1,x1]}]}.',
  'box_2d is normalized 0-1000 RELATIVE TO THIS TILE (y vertical, x horizontal). One box per distinct item; no duplicates; no commentary.',
].join('\n');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function parseItems(raw) {
  let s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no JSON object');
  const obj = JSON.parse(s.slice(a, b + 1));
  const items = Array.isArray(obj.items) ? obj.items : [];
  return items.map((it) => ({ label: String(it?.label || it?.name || '').trim(), box_2d: Array.isArray(it?.box_2d) ? it.box_2d.slice(0, 4).map(Number) : null })).filter((it) => it.box_2d && it.box_2d.length === 4 && it.box_2d.every((x) => Number.isFinite(x)));
}
async function callTile(b64) {
  const started = Date.now();
  const body = {
    model: 'deepseek-v4.1-flash-1214',
    messages: [
      { role: 'system', content: SYS },
      { role: 'user', content: [
        { type: 'text', text: USER },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
      ] },
    ],
    stream: true, stream_options: { include_usage: true }, max_tokens: 2048, temperature: 0.1,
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

function clampBox(b) {
  if (!b) return null;
  let [y0, x0, y1, x1] = b.map((v) => Math.max(0, Math.min(1000, Number(v))));
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  return [y0, x0, y1, x1];
}
function iou(a, b) {
  const y0 = Math.max(a[0], b[0]), x0 = Math.max(a[1], b[1]), y1 = Math.min(a[2], b[2]), x1 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
  const area = (z) => Math.max(0, z[2] - z[0]) * Math.max(0, z[3] - z[1]);
  const union = area(a) + area(b) - inter;
  return union > 0 ? inter / union : 0;
}

async function main() {
  const t0 = Date.now();
  const jobs = [];
  const frameInfo = {};
  for (const id of FRAMES) {
    const im = manifest.images.find((x) => x.image_id === id);
    const fp = `/var/tmp/benchmark-v26/images/${im.image_filename}`;
    const meta = await sharp(fp).metadata();
    const W = meta.width, H = meta.height;
    const tileW = Math.ceil(W / 1.85), tileH = Math.ceil(H / 1.85);
    const xs = [0, W - tileW], ys = [0, H - tileH];
    frameInfo[id] = { W, H, tileW, tileH, tiles: [] };
    let tileIdx = 0;
    for (const ty of ys) for (const tx of xs) {
      tileIdx += 1;
      const buf = await sharp(fp).extract({ left: tx, top: ty, width: tileW, height: tileH })
        .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
      const tm = await sharp(buf).metadata();
      const tileId = `${id}_t${tileIdx}`;
      frameInfo[id].tiles.push({ tileId, tx, ty, tileW, tileH, resizedW: tm.width, resizedH: tm.height });
      jobs.push({ frameId: id, tileId, tx, ty, tileW, tileH, b64: buf.toString('base64') });
    }
  }
  const results = new Array(jobs.length);
  let idx = 0;
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (true) {
      const my = idx++; if (my >= jobs.length) return;
      const job = jobs[my];
      let rec = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const r = await callTile(job.b64);
          let items = [], valid = false, err = null;
          try { items = parseItems(r.raw); valid = true; } catch (e) { err = String(e.message); }
          // Convert tile-normalized boxes to full-frame normalized 0-1000.
          const conv = items.map((it) => {
            const [ty0, tx0, ty1, tx1] = clampBox(it.box_2d);
            const fx0 = (job.tx + tx0 / 1000 * job.tileW) / frameInfo[job.frameId].W * 1000;
            const fx1 = (job.tx + tx1 / 1000 * job.tileW) / frameInfo[job.frameId].W * 1000;
            const fy0 = (job.ty + ty0 / 1000 * job.tileH) / frameInfo[job.frameId].H * 1000;
            const fy1 = (job.ty + ty1 / 1000 * job.tileH) / frameInfo[job.frameId].H * 1000;
            return { label: it.label, box_2d: clampBox([fy0, fx0, fy1, fx1]), tile_box_2d: clampBox(it.box_2d) };
          });
          rec = { frameId: job.frameId, tileId: job.tileId, tile: { tx: job.tx, ty: job.ty, w: job.tileW, h: job.tileH }, httpStatus: 200, valid_json: valid, parse_error: err, raw: String(r.raw || '').slice(0, 12000), items_tile: items, items_frame: conv, latency_ms: r.totalMs, ttft_ms: r.ttftMs, usage: r.usage, error: null };
          if (valid) break;
        } catch (e) {
          const retryable = !e.status || e.status === 429 || e.status >= 500;
          if (!retryable || attempt === 3) rec = { frameId: job.frameId, tileId: job.tileId, tile: { tx: job.tx, ty: job.ty, w: job.tileW, h: job.tileH }, httpStatus: e.status || 0, valid_json: false, parse_error: null, raw: '', items_tile: [], items_frame: [], latency_ms: 0, ttft_ms: null, usage: null, error: String(e.message || e).slice(0, 300) };
          else await sleep(700 * (attempt + 1));
        }
      }
      results[my] = rec;
      console.log(`tile ${results.filter(Boolean).length}/${jobs.length} ${job.tileId} boxes=${rec.items_frame.length} json=${rec.valid_json} ${rec.latency_ms}ms${rec.error ? ' ERR' : ''}`);
    }
  }));

  // NMS merge IoU > 0.5 per frame.
  const byFrame = {};
  for (const rec of results) {
    if (!rec) continue;
    if (!byFrame[rec.frameId]) byFrame[rec.frameId] = { tiles: [], raw_boxes: [] };
    byFrame[rec.frameId].tiles.push({ tileId: rec.tileId, tile: rec.tile, valid_json: rec.valid_json, items: rec.items_frame.length, latency_ms: rec.latency_ms, error: rec.error || null });
    for (const it of rec.items_frame) byFrame[rec.frameId].raw_boxes.push({ ...it, source_tile: rec.tileId });
  }
  const merged = {};
  for (const id of FRAMES) {
    const boxes = (byFrame[id]?.raw_boxes || []).map((b) => ({ ...b, label: b.label, box_2d: clampBox(b.box_2d) }));
    // sort by area descending so larger tile box is preferred, then NMS IoU>0.5
    boxes.sort((a, b) => ((b.box_2d[2] - b.box_2d[0]) * (b.box_2d[3] - b.box_2d[1])) - ((a.box_2d[2] - a.box_2d[0]) * (a.box_2d[3] - a.box_2d[1])));
    const kept = [];
    for (const b of boxes) {
      let dup = false;
      for (const k of kept) if (iou(b.box_2d, k.box_2d) > 0.5) { dup = true; k.merged_count = (k.merged_count || 1) + 1; break; }
      if (!dup) kept.push({ ...b, merged_count: 1 });
    }
    merged[id] = { W: frameInfo[id].W, H: frameInfo[id].H, tiles: frameInfo[id].tiles, raw_box_count: boxes.length, merged_boxes: kept.map((k, i) => ({ id: `d${i + 1}`, label: k.label, box_2d: k.box_2d, source_tile: k.source_tile, merged_count: k.merged_count })) };
  }
  const wallMs = Date.now() - t0;
  const out = {
    benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
    method: 'YOLOE/ultralytics not installed locally -> 2x2 overlapping tiles (15% overlap), deepseek-v4.1-flash-1214 box-only localization, max_tokens=2048, reasoning_effort=none, NMS IoU>0.5',
    frames: FRAMES,
    concurrency: CONC,
    wall_ms: wallMs,
    nms_iou_threshold: 0.5,
    localization_raw_count: results.length,
    frames_boxes: merged,
    raw: results,
  };
  fs.writeFileSync(path.join(__dirname, 'step3_localization_raw.json'), JSON.stringify(out, null, 2) + '\n');
  fs.writeFileSync(path.join(__dirname, 'step3_localization_boxes.json'), JSON.stringify({ benchmark_sha256: out.benchmark_sha256, method: out.method, wall_ms: wallMs, FRG_11_false_positives: merged.FRG_11.merged_boxes.length, frames: Object.fromEntries(FRAMES.map((id) => [id, { tiles: merged[id].tiles, raw_box_count: merged[id].raw_box_count, merged_box_count: merged[id].merged_boxes.length, merged_boxes: merged[id].merged_boxes }])) }, null, 2) + '\n');
  console.log('STAGE1 DONE wall', wallMs, 'ms; merged counts', Object.fromEntries(FRAMES.map((id) => [id, merged[id].merged_boxes.length])));
}
main().catch((e) => { console.error(e); process.exit(1); });
