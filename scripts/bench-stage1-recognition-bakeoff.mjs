#!/usr/bin/env node
/**
 * Contract #934 Stage 1 - 3-way recognition bake-off on the UNMODIFIED 1x
 * 66.4s `live_food_720p.mp4` (no holds, no repeats, no pausing).
 *
 * Pipelines (all sequential: max 1 OpenKodo call in flight, zero Gemini RPD):
 *   A - full-frame scan at 640px over novel-shelf snapshots, drained from a
 *       local 6-slot buffer with knownLabels reuse + bilingual dedupe.
 *   B - two-stage visibility: full-frame detection, then a 640px montage of
 *       the detected object crops classified cell-by-cell (food/not_food);
 *       only confirmed food cells mint an inventory row.
 *   C - A plus an idle-only 1280px `mode:'refine'` second look per shelf.
 *
 * Usage (the caller starts the app server; the key is never printed):
 *   OPENKODO_API_KEY=... node scripts/bench-live-compare-stage1-bakeoff.mjs \
 *     --base-url=http://127.0.0.1:3108 --out=/tmp/opencode/stage1
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLIP = path.join(ROOT, '.cache', 'live-compare', 'live_food_720p.mp4');

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq < 0 ? true : hit.slice(eq + 1);
}
const BASE_URL = String(arg('base-url', 'http://127.0.0.1:3108')).replace(/\/+$/, '');
const OUT_DIR = path.resolve(String(arg('out', '/tmp/opencode/stage1-bakeoff')));
const MODEL = String(arg('model', 'openkodo/glm-5.3-flash'));
const FRAME_STEP_SEC = Number(arg('frame-step', 2));
const MAX_SNAPSHOTS = Number(arg('max-snapshots', 10));
const LONG_EDGE = Math.max(320, Number(arg('long-edge', 640)) || 640);
const SERVER_LOG = arg('server-log', null) ? path.resolve(String(arg('server-log'))) : null;
const PIPELINES = String(arg('pipelines', 'a,b,c')).split(',').map((s) => s.trim().toLowerCase());
const OPENKODO_BASE = (process.env.OPENKODO_BASE_URL || 'https://api.openkodo.dev/v1').replace(/\/+$/, '');
const API_KEY = String(process.env.OPENKODO_API_KEY || '').trim();

if (!API_KEY) {
  console.error('OPENKODO_API_KEY is required in the environment (never printed).');
  process.exit(2);
}
if (!fs.existsSync(CLIP)) {
  console.error(`missing clip: ${CLIP}`);
  process.exit(2);
}

const FRAMES_640 = path.join(OUT_DIR, `frames${LONG_EDGE}`);
const FRAMES_1280 = path.join(OUT_DIR, 'frames1280');
const CROPS = path.join(OUT_DIR, 'crops');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (arr) => {
  const a = arr.filter((v) => Number.isFinite(Number(v))).map(Number).sort((x, y) => x - y);
  return a.length ? a[Math.floor((a.length - 1) / 2)] : null;
};
const tokenize = (label) => String(label || '')
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);

// Hand-checked groups across all fridge + freezer zones of live_food_720p.mp4.
const GROUND_TRUTH = [
  ['Mustard jar', ['mustard', 'moutarde']],
  ['Chili sauce jar', ['chili', 'chilli', 'harissa', 'piment']],
  ['Jam jar', ['jam', 'confiture']],
  ['Honey jar', ['honey', 'miel']],
  ['Mayonnaise jar', ['mayonnaise', 'mayo', 'aioli', 'aïoli']],
  ['Cured sausage', ['sausage', 'saucisson', 'salami', 'chorizo']],
  ['Cheese pack', ['cheddar', 'cheese', 'fromage']],
  ['Blue cheese', ['blue cheese', 'roquefort', 'bleu']],
  ['Cheesecake', ['cheesecake', 'gateau', 'gâteau']],
  ['Yogurt / cream tub', ['yogurt', 'yaourt', 'tofu', 'creme', 'crème', 'fromage blanc']],
  ['Frozen fish', ['fish', 'poisson']],
  ['Frozen meat', ['meat', 'viande', 'beef', 'bœuf', 'pork', 'porc']],
  ['Frozen peppers', ['pepper', 'poivron']],
  ['Frozen peas / green veg', ['peas', 'petits pois', 'épinard', 'spinach', 'green']],
  ['Dumplings / mochi', ['dumpling', 'mochi', 'gyoza', 'ravioli']],
  ['Shrimp', ['shrimp', 'crevette', 'prawn']],
  ['Mixed vegetables', ['vegetable', 'légume', 'legume', 'ragoût']],
  ['Cauliflower / rice mix', ['cauliflower', 'chou-fleur', 'rice', 'riz']],
  ['Butter', ['butter', 'beurre']],
  ['Sauce bottle', ['sauce', 'ketchup', 'soy']],
  ['Condiment jar', ['condiment', 'pickle', 'cornichon', 'olive']],
  ['Green salad bag', ['salad', 'salade', 'lettuce', 'laitue']],
].map(([name, tokens]) => ({ name, tokens }));
const WATER_RE = /carafe|pitcher|water|jug|tap\b|verre d['’]?eau|bouteille d['’]?eau/i;
const DRAWER_RE = /drawer|tiroir|crisper|bin\b/i;

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: opts.encoding || 'utf8', maxBuffer: opts.maxBuffer || 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} failed: ${String(r.stderr || r.stdout || '').slice(0, 300)}`);
  return r.stdout;
}

function extractFrames() {
  fs.mkdirSync(FRAMES_640, { recursive: true });
  fs.mkdirSync(FRAMES_1280, { recursive: true });
  fs.mkdirSync(CROPS, { recursive: true });
  const filter = (longEdge) => `fps=1/${FRAME_STEP_SEC},scale=${longEdge}:-2`;
  for (const [dir, edge] of [[FRAMES_640, LONG_EDGE], [FRAMES_1280, 1280]]) {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true });
    sh('ffmpeg', ['-y', '-v', 'error', '-i', CLIP, '-vf', filter(edge), path.join(dir, 'f_%03d.jpg')]);
  }
  // Per-frame mean-abs-diff at 64x64 gray (novelty signal for the buffer).
  const raw = spawnSync('ffmpeg', ['-v', 'error', '-i', CLIP, '-vf', `fps=1/${FRAME_STEP_SEC},scale=64:64,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 64 * 1024 * 1024 }).stdout;
  const size = 64 * 64;
  const n = Math.floor(raw.length / size);
  const mad = [0];
  for (let f = 1; f < n; f++) {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Math.abs(raw[f * size + i] - raw[(f - 1) * size + i]);
    mad.push(sum / size);
  }
  const files = fs.readdirSync(FRAMES_640).filter((f) => f.endsWith('.jpg')).sort();
  return files.map((file, i) => ({
    index: i,
    sec: Number((i * FRAME_STEP_SEC).toFixed(2)),
    file: path.join(FRAMES_640, file),
    file1280: path.join(FRAMES_1280, file),
    mad: Number((mad[i] ?? 0).toFixed(2)),
  }));
}

/** Local novel-shelf buffer: current shelf first, up to 6 pending glances. */
function selectSnapshots(frames) {
  const selected = [];
  let lastSec = -99;
  for (const frame of frames) {
    const novel = frame.mad >= 6;
    const gap = frame.sec - lastSec >= 6;
    if (!novel && !gap) continue;
    lastSec = frame.sec;
    selected.push(frame);
  }
  // Buffer semantics: keep the newest 6 plus the first anchor, process in order.
  const trimmed = selected.length > MAX_SNAPSHOTS ? selected.slice(selected.length - MAX_SNAPSHOTS) : selected;
  return trimmed;
}

const dataUrl = (file) => `data:image/jpeg;base64,${fs.readFileSync(file).toString('base64')}`;
const canonicalKey = (label) => tokenize(label).sort().join(' ');

function makeInventory() {
  return {
    rows: new Map(),
    add(label, kcal) {
      const clean = String(label || '').replace(/\s+/g, ' ').trim();
      if (!clean) return false;
      const key = canonicalKey(clean) || clean.toLowerCase();
      if (this.rows.has(key)) {
        const row = this.rows.get(key);
        if (kcal != null && row.kcal == null) row.kcal = kcal;
        return false;
      }
      this.rows.set(key, { label: clean, kcal: kcal ?? null });
      return true;
    },
    labels() { return [...this.rows.values()].map((r) => r.label); },
    list() { return [...this.rows.values()]; },
  };
}

let inFlight = 0;
async function serial(task) {
  while (inFlight > 0) await sleep(50);
  inFlight += 1;
  try { return await task(); } finally { inFlight -= 1; }
}

async function postJson(url, body) {
  const started = Date.now();
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text, latencyMs: Date.now() - started };
}

async function scan(file, knownLabels) {
  return serial(async () => {
    const out = await postJson(`${BASE_URL}/api/gemini/food-compare-live`, {
      images: [dataUrl(file)],
      profile: { language: 'en' },
      stream: false,
      engine: MODEL,
      ...(knownLabels.length ? { knownLabels: knownLabels.slice(0, 25) } : {}),
    });
    const items = Array.isArray(out.json?.items) ? out.json.items : [];
    const ranked = Array.isArray(out.json?.ranked) ? out.json.ranked : [];
    const kcalById = new Map(ranked.map((r) => [r.id, r.approxNutrients?.calories ?? null]));
    return {
      status: out.status,
      latencyMs: out.latencyMs,
      ttfiMs: Number.isFinite(Number(out.json?.meta?.ttfiMs)) ? Number(out.json.meta.ttfiMs) : null,
      items: items.map((it) => ({ id: it.id, label: it.label, box_2d: it.box_2d, kcal: kcalById.get(it.id) ?? null })),
      error: out.json?.meta?.error || out.json?.error || (out.status !== 200 ? out.text.slice(0, 160) : null),
    };
  });
}

async function refine(file1280, alreadyFound, knownLabels) {
  return serial(async () => {
    const out = await postJson(`${BASE_URL}/api/gemini/food-compare-live`, {
      mode: 'refine',
      image: dataUrl(file1280),
      alreadyFoundOnShelf: alreadyFound,
      knownLabels: knownLabels.slice(0, 25),
      profile: { language: 'en' },
      stream: false,
      engine: MODEL,
      timeoutMs: 30000,
    });
    return {
      status: out.status,
      latencyMs: out.latencyMs,
      newItems: Array.isArray(out.json?.newItems) ? out.json.newItems : [],
      upgrades: Array.isArray(out.json?.upgrades) ? out.json.upgrades : [],
      unresolved: Array.isArray(out.json?.unresolvedIds) ? out.json.unresolvedIds : [],
      error: out.json?.error || (out.status !== 200 ? out.text.slice(0, 160) : null),
    };
  });
}

/** Direct OpenKodo vision call (Pipeline B montage classifier only). */
async function classifyMontage(montageFile, cellCount) {
  return serial(async () => {
    const prompt = `This is a montage of ${cellCount} object crops labeled [1]..[${cellCount}] in reading order. `
      + 'For EACH cell decide if it is edible food/drink (not a drawer, shelf, hand, container without food, or water pitcher). '
      + 'Return ONLY JSON: {"cells":[{"cell":1,"category":"food"|"not_food","name":"specific food name or empty","kcal":number|null}]}';
    const body = {
      model: MODEL.replace(/^openkodo\//, ''),
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: dataUrl(montageFile) } },
        ],
      }],
      response_format: { type: 'json_object' },
      max_tokens: 900,
      temperature: 0.1,
    };
    const started = Date.now();
    const res = await fetch(`${OPENKODO_BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    let cells = [];
    try {
      const content = json?.choices?.[0]?.message?.content || '';
      const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const parsed = JSON.parse(fenced ? fenced[1] : content);
      cells = Array.isArray(parsed?.cells) ? parsed.cells : [];
    } catch { /* unparsable */ }
    return {
      status: res.status,
      latencyMs: Date.now() - started,
      tokens: json?.usage?.total_tokens ?? null,
      cells,
      error: res.ok ? null : text.slice(0, 160),
    };
  });
}

/** Build a 2x4 montage of the detected boxes; returns {file, cells}. */
async function buildMontage(frameFile, boxes) {
  const image = sharp(frameFile);
  const meta = await image.metadata();
  const W = meta.width || 640;
  const H = meta.height || 854;
  const picked = boxes.slice(0, 8);
  if (!picked.length) return null;
  const cellW = 320;
  const cellH = 240;
  const composites = [];
  for (let i = 0; i < picked.length; i++) {
    const [ymin, xmin, ymax, xmax] = picked[i].box_2d || [0, 0, 1000, 1000];
    const left = Math.max(0, Math.round((xmin / 1000) * W));
    const top = Math.max(0, Math.round((ymin / 1000) * H));
    const width = Math.max(8, Math.min(W - left, Math.round(((xmax - xmin) / 1000) * W)));
    const height = Math.max(8, Math.min(H - top, Math.round(((ymax - ymin) / 1000) * H)));
    const buf = await sharp(frameFile).extract({ left, top, width, height })
      .resize(cellW, cellH, { fit: 'contain', background: '#111827' }).jpeg({ quality: 82 }).toBuffer();
    const col = i % 4;
    const row = Math.floor(i / 4);
    const number = Buffer.from(`<svg width="${cellW}" height="${cellH}"><rect x="4" y="4" width="34" height="26" rx="6" fill="#0f172a" opacity="0.85"/><text x="10" y="23" font-family="sans-serif" font-size="18" font-weight="bold" fill="#f8fafc">[${i + 1}]</text></svg>`);
    composites.push({ input: buf, left: col * cellW, top: row * cellH });
    composites.push({ input: number, left: col * cellW, top: row * cellH });
  }
  const rows = Math.ceil(picked.length / 4);
  const file = path.join(CROPS, `montage_${path.basename(frameFile, '.jpg')}.jpg`);
  await sharp({ create: { width: cellW * 4, height: cellH * rows, channels: 3, background: '#0b1120' } })
    .composite(composites)
    .jpeg({ quality: 86 })
    .toFile(file);
  return { file, cells: picked.length };
}

function scoreInventory(rows) {
  const lower = rows.map((r) => String(r.label || '').toLowerCase());
  const matched = GROUND_TRUTH.filter((g) => lower.some((l) => g.tokens.some((tok) => l.includes(tok))));
  const missed = GROUND_TRUTH.filter((g) => !matched.includes(g)).map((g) => g.name);
  const leaks = rows.filter((r) => DRAWER_RE.test(r.label) || WATER_RE.test(r.label)).map((r) => r.label);
  let duplicatePairs = 0;
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = new Set(tokenize(rows[i].label));
      const b = new Set(tokenize(rows[j].label));
      if (!a.size || !b.size) continue;
      let inter = 0;
      for (const x of a) if (b.has(x)) inter += 1;
      const jaccard = inter / (a.size + b.size - inter);
      const containment = inter / Math.min(a.size, b.size);
      if (jaccard >= 0.5 || containment >= 0.8) duplicatePairs += 1;
    }
  }
  return {
    rows: rows.length,
    recallPct: Math.round((matched.length / GROUND_TRUTH.length) * 1000) / 10,
    matched: matched.map((g) => g.name),
    missed,
    namingPrecisionPct: rows.length ? Math.round(((rows.length - leaks.length) / rows.length) * 1000) / 10 : null,
    leaks,
    duplicatePairs,
  };
}

function usageSinceLine(logFile, fromLine) {
  if (!logFile || !fs.existsSync(logFile)) return { prompt: 0, completion: 0, total: 0 };
  const lines = fs.readFileSync(logFile, 'utf8').split('\n').slice(fromLine);
  let prompt = 0;
  let completion = 0;
  for (const line of lines) {
    const m = line.match(/\[UnifiedLLM-Usage:[^\]]*\] prompt=(\d+) completion=(\d+)/);
    if (m) { prompt += Number(m[1]); completion += Number(m[2]); }
  }
  return { prompt, completion, total: prompt + completion };
}

async function runPipeline(name, snapshots) {
  const inv = makeInventory();
  const calls = [];
  const returnedBoxes = [];
  let tokens = 0;
  const logStart = SERVER_LOG && fs.existsSync(SERVER_LOG)
    ? fs.readFileSync(SERVER_LOG, 'utf8').split('\n').length
    : 0;
  if (name === 'a' || name === 'c') {
    const perShelf = [];
    for (const snap of snapshots) {
      const res = await scan(snap.file, inv.labels());
      calls.push({ kind: 'scan', status: res.status, latencyMs: res.latencyMs, ttfiMs: res.ttfiMs, error: res.error });
      for (const it of res.items) { inv.add(it.label, it.kcal); if (Array.isArray(it.box_2d)) returnedBoxes.push(it.box_2d); }
      perShelf.push({ snap, items: res.items });
    }
    if (name === 'c') {
      // Idle-only second look: after the sweep, one refine per shelf with items.
      for (const shelf of perShelf) {
        if (!shelf.items.length) continue;
        const already = shelf.items.slice(0, 30).map((it) => ({
          id: it.id, label: it.label, box_2d: it.box_2d,
        }));
        const res = await refine(shelf.snap.file1280, already, inv.labels());
        calls.push({ kind: 'refine', status: res.status, latencyMs: res.latencyMs, ttfiMs: null, error: res.error });
        for (const it of res.newItems) inv.add(it.label, it.calories ?? null);
        for (const up of res.upgrades) inv.add(up.label, null);
      }
    }
  } else if (name === 'b') {
    for (const snap of snapshots) {
      const det = await scan(snap.file, inv.labels());
      calls.push({ kind: 'detect', status: det.status, latencyMs: det.latencyMs, ttfiMs: det.ttfiMs, error: det.error });
      for (const it of det.items) if (Array.isArray(it.box_2d)) returnedBoxes.push(it.box_2d);
      if (!det.items.length) continue;
      const montage = await buildMontage(snap.file, det.items);
      if (!montage) continue;
      const cls = await classifyMontage(montage.file, montage.cells);
      calls.push({ kind: 'montage', status: cls.status, latencyMs: cls.latencyMs, ttfiMs: null, error: cls.error });
      if (cls.tokens) tokens += cls.tokens;
      for (const cell of cls.cells) {
        if (String(cell.category) !== 'food') continue;
        inv.add(cell.name, cell.kcal ?? null);
      }
    }
  }
  const latencies = calls.map((c) => c.latencyMs);
  const ttfis = calls.map((c) => c.ttfiMs);
  const validBoxes = returnedBoxes.filter((b) => Array.isArray(b) && b.length === 4
    && b.every((v) => Number.isFinite(Number(v)))
    && Number(b[2]) > Number(b[0]) && Number(b[3]) > Number(b[1])
    && Number(b[0]) >= 0 && Number(b[2]) <= 1000 && Number(b[1]) >= 0 && Number(b[3]) <= 1000);
  const serverUsage = usageSinceLine(SERVER_LOG, logStart);
  return {
    pipeline: name.toUpperCase(),
    ...scoreInventory(inv.list()),
    inventory: inv.list(),
    calls: calls.length,
    callErrors: calls.filter((c) => c.status !== 200 || c.error).length,
    ttfiMedianMs: median(ttfis),
    fullCallMedianMs: median(latencies),
    boxValidityPct: returnedBoxes.length
      ? Math.round((validBoxes.length / returnedBoxes.length) * 1000) / 10
      : null,
    boxes: returnedBoxes.length,
    serverTokens: serverUsage,
    directTokens: tokens,
    totalTokens: serverUsage.total + tokens,
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`[bakeoff] clip=${CLIP}`);
  const frames = extractFrames();
  const snapshots = selectSnapshots(frames);
  console.log(`[bakeoff] ${frames.length} frames, ${snapshots.length} novel snapshots at ${MODEL}`);
  const results = [];
  for (const name of PIPELINES) {
    if (!['a', 'b', 'c'].includes(name)) continue;
    console.log(`[bakeoff] running pipeline ${name.toUpperCase()}…`);
    results.push(await runPipeline(name, snapshots));
  }
  const report = {
    generatedAt: new Date().toISOString(),
    clip: CLIP,
    model: MODEL,
    frameStepSec: FRAME_STEP_SEC,
    snapshots: snapshots.map((s) => ({ sec: s.sec, mad: s.mad })),
    groundTruth: GROUND_TRUTH.map((g) => g.name),
    results,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'bakeoff-result.json'), JSON.stringify(report, null, 2));
  for (const r of results) {
    console.log(`[bakeoff] ${r.pipeline}: recall=${r.recallPct}% precision=${r.namingPrecisionPct}% dup=${r.duplicatePairs} rows=${r.rows} calls=${r.calls} ttfiMed=${r.ttfiMedianMs} fullMed=${r.fullCallMedianMs} boxValid=${r.boxValidityPct}% tokens=${r.totalTokens} errors=${r.callErrors}`);
  }
  console.log(`[bakeoff] result: ${path.join(OUT_DIR, 'bakeoff-result.json')}`);
}

main().catch((err) => {
  console.error(`[bakeoff] fatal: ${err?.stack || err}`);
  process.exit(1);
});
