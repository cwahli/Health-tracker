#!/usr/bin/env node
/**
 * Contract #934 Part A - thinking-level & model efficiency matrix.
 *
 * Builds two numbered 1024px cropped-montage grids from the unmodified
 * live_food_720p.mp4 (real foods + real non-food distractors), then runs every
 * (model, thinking level) cell serially and records status, latency, tokens,
 * food/not_food accuracy, naming quality and kcal.
 *
 * Usage:
 *   OPENKODO_API_KEY=... node scripts/bench-thinking-levels.mjs --build-grids
 *   OPENKODO_API_KEY=... node scripts/bench-thinking-levels.mjs --matrix
 * Secrets are read from the environment and never printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLIP = path.join(ROOT, '.cache', 'live-compare', 'live_food_720p.mp4');
const OUT = path.resolve(String(arg('out', '/tmp/opencode/thinking-matrix')));
const BASE = (process.env.OPENKODO_BASE_URL || 'https://api.openkodo.dev/v1').replace(/\/+$/, '');
const KEY = String(process.env.OPENKODO_API_KEY || '').trim();

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq < 0 ? true : hit.slice(eq + 1);
}
const MODE = arg('build-grids', false) ? 'build' : arg('matrix', false) ? 'matrix' : 'all';

const MODELS = ['deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214', 'glm-5.3-flash'];
const LEVELS = ['disabled', 'low', 'medium', 'high'];

// Two representative frames: door packs / jars shelf and the freezer.
const GRID_FRAMES = [
  { name: 'grid1_door_jars', sec: 10 },
  { name: 'grid2_freezer', sec: 45 },
];

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: opts.maxBuffer || 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} failed: ${String(r.stderr || r.stdout).slice(0, 300)}`);
  return r.stdout;
}

function extractFrame(file, sec, longEdge) {
  sh('ffmpeg', ['-y', '-v', 'error', '-ss', String(sec), '-i', CLIP, '-frames:v', '1',
    '-vf', `scale=${longEdge}:-2`, file]);
}

async function callModel({ model, level, imageFile, prompt }) {
  const dataUrl = `data:image/jpeg;base64,${fs.readFileSync(imageFile).toString('base64')}`;
  const body = {
    model,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    }],
    response_format: { type: 'json_object' },
    // Thinking levels spend tokens on reasoning before the answer; a 900 cap
    // truncated every level to an empty JSON. 2500 is the fair comparison cap.
    max_tokens: 2500,
    temperature: 0.1,
  };
  if (level === 'disabled') {
    if (/glm/i.test(model)) body.reasoning_effort = 'none';
    else body.thinking = { type: 'disabled' };
  } else {
    body.reasoning_effort = level;
  }
  const started = Date.now();
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  const ms = Date.now() - started;
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  const content = json?.choices?.[0]?.message?.content || '';
  let cells = null;
  try {
    const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const parsed = JSON.parse(fenced ? fenced[1] : content);
    cells = Array.isArray(parsed?.cells) ? parsed.cells : Array.isArray(parsed?.objects) ? parsed.objects : (Array.isArray(parsed) ? parsed : null);
  } catch { /* unparsable */ }
  const usage = json?.usage || null;
  return {
    model,
    level,
    status: res.status,
    ok: res.ok,
    latencyMs: ms,
    error: res.ok ? null : text.slice(0, 180),
    promptTokens: usage?.prompt_tokens ?? null,
    completionTokens: usage?.completion_tokens ?? null,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? null,
    totalTokens: usage?.total_tokens ?? null,
    cells,
    raw: content.slice(0, 400),
  };
}

const CLASSIFY_PROMPT = `This is a numbered montage of object crops labeled [1]..[N] in reading order.
For EACH cell decide if it shows an edible food or drink (not a water pitcher, fridge drawer, shelf panel, hand or empty container).
Return ONLY JSON: {"cells":[{"cell":1,"is_food":true|false,"name":"specific food name (empty if not food)","kcal":number|null,"confidence":0-1}]}`;

async function buildGrids() {
  fs.mkdirSync(path.join(OUT, 'grids'), { recursive: true });
  fs.mkdirSync(path.join(OUT, 'frames'), { recursive: true });
  const grids = [];
  for (const g of GRID_FRAMES) {
    const frame = path.join(OUT, 'frames', `${g.name}.jpg`);
    extractFrame(frame, g.sec, 1024);
    const det = await callModel({
      model: 'deepseek-v4.1-flash-1214',
      level: 'disabled',
      imageFile: frame,
      prompt: 'List every distinct visible object in this fridge/pantry image as JSON {"objects":[{"label":"...","box_2d":[ymin,xmin,ymax,xmax],"food":true|false}]} with normalized 0-1000 boxes. Max 12 objects.',
    });
    const objects = Array.isArray(det.cells) ? det.cells : [];
    const meta = await sharp(frame).metadata();
    const W = meta.width; const H = meta.height;
    const picked = objects.slice(0, 8);
    // Guarantee real non-food distractors: shelf edge (top strip) and
    // drawer/panel (bottom strip) context crops when detection is thin.
    const CONTEXT = [
      { label: 'context shelf edge', box_2d: [0, 0, 90, 1000], food: false, context: true },
      { label: 'context drawer panel', box_2d: [910, 0, 1000, 1000], food: false, context: true },
    ];
    for (const c of CONTEXT) {
      if (picked.length >= 8) break;
      picked.push(c);
    }
    const cellW = 512; const cellH = 384;
    const composites = [];
    for (let i = 0; i < picked.length; i++) {
      const [ymin, xmin, ymax, xmax] = (picked[i].box_2d || [0, 0, 1000, 1000]).map(Number);
      const left = Math.max(0, Math.round((xmin / 1000) * W));
      const top = Math.max(0, Math.round((ymin / 1000) * H));
      const width = Math.max(8, Math.min(W - left, Math.round(((xmax - xmin) / 1000) * W)));
      const height = Math.max(8, Math.min(H - top, Math.round(((ymax - ymin) / 1000) * H)));
      const buf = await sharp(frame).extract({ left, top, width, height })
        .resize(cellW, cellH, { fit: 'contain', background: '#111827' }).jpeg({ quality: 84 }).toBuffer();
      const col = i % 4; const row = Math.floor(i / 4);
      composites.push({ input: buf, left: col * cellW, top: row * cellH });
      const badge = Buffer.from(`<svg width="${cellW}" height="${cellH}"><rect x="6" y="6" width="40" height="30" rx="7" fill="#0f172a" opacity="0.88"/><text x="13" y="28" font-family="sans-serif" font-size="20" font-weight="bold" fill="#f8fafc">[${i + 1}]</text></svg>`);
      composites.push({ input: badge, left: col * cellW, top: row * cellH });
    }
    const rows = Math.ceil(picked.length / 4);
    const file = path.join(OUT, 'grids', `${g.name}.jpg`);
    await sharp({ create: { width: cellW * 4, height: cellH * Math.max(1, rows), channels: 3, background: '#0b1120' } })
      .composite(composites).jpeg({ quality: 88 }).toFile(file);
    grids.push({ ...g, file, cells: picked.length, detections: picked });
    fs.writeFileSync(path.join(OUT, 'grids', `${g.name}.json`), JSON.stringify({ detections: picked, detectionError: det.error }, null, 2));
  }
  fs.writeFileSync(path.join(OUT, 'grids.json'), JSON.stringify(grids, null, 2));
  return grids;
}

async function runMatrix(grids) {
  const results = [];
  for (const grid of grids) {
    for (const model of MODELS) {
      for (const level of LEVELS) {
        let r;
        try {
          r = await callModel({ model, level, imageFile: grid.file, prompt: CLASSIFY_PROMPT });
        } catch (err) {
          // 30s per-call cap: a timeout is a recorded cell result, not a crash.
          r = {
            model, level, status: null, ok: false, latencyMs: 30000,
            error: `timeout: ${String(err?.message || err).slice(0, 80)}`,
            promptTokens: null, completionTokens: null, reasoningTokens: null,
            totalTokens: null, cells: null, raw: '',
          };
        }
        results.push({ grid: path.basename(grid.file), ...r });
        console.log(`[${grid.name}] ${model} ${level}: status=${r.status} ${r.latencyMs}ms tok=${r.totalTokens} (p${r.promptTokens}/c${r.completionTokens}/r${r.reasoningTokens}) cells=${Array.isArray(r.cells) ? r.cells.length : 'null'} ${r.error ? `ERR ${r.error.slice(0, 60)}` : ''}`);
        // Serial 1-in-flight is enforced by awaiting here.
      }
    }
  }
  fs.writeFileSync(path.join(OUT, 'matrix-result.json'), JSON.stringify(results, null, 2));
  return results;
}

async function main() {
  if (!KEY) { console.error('OPENKODO_API_KEY is required in the environment (never printed).'); process.exit(2); }
  fs.mkdirSync(OUT, { recursive: true });
  let grids = null;
  if (MODE === 'build' || MODE === 'all') grids = await buildGrids();
  if (MODE === 'matrix' || MODE === 'all') {
    if (!grids) grids = JSON.parse(fs.readFileSync(path.join(OUT, 'grids.json'), 'utf8'));
    await runMatrix(grids);
  }
  console.log(`[thinking-matrix] done -> ${OUT}`);
}

main().catch((err) => { console.error(`[thinking-matrix] fatal: ${err?.stack || err}`); process.exit(1); });
