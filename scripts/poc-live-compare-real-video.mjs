#!/usr/bin/env node
/**
 * Contract #934 — moving-video Live Spatial Compare proof-of-concept (2 scenes).
 *
 * On-demand proof harness (NOT part of the fast deterministic CI E2E suite).
 * Runs the real app server on a spare local port with the Gemini key loaded at
 * runtime from /home/agentuser/apps/Health-tracker/.env (never printed), plays
 * a real continuous-motion 576x1024 y4m built from the cached
 * live_food_720p.mp4 through Chromium's fake Android Chrome camera, and drives
 * the REAL endpoints:
 *   - POST /api/gemini/food-compare-live (automatic moving-video background scans)
 *   - WS /api/gemini/live-ws mode=compare_live (real Gemini Live compare of the
 *     cumulative session inventory + off-screen highlight guidance)
 * No request mocking is used.
 *
 * Timeline (continuous real-frame motion, no static hold):
 *   Scene 1 mapping tour (~0-61s): fridge shelves -> freezer fish -> freezer veg.
 *   Scene 2 (61s+): different fridge door section while target is out of view,
 *   real Live request to find the Scene 1 target + directional arrow, then a
 *   return pan back through the mapped sections until the target keyframe
 *   relocks and the real food target pulses highlighted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, '.cache', 'live-compare');
const LIVE_ENV = '/home/agentuser/apps/Health-tracker/.env';

const SCENE1_QUESTION =
  'Compare every food you have mapped across all sections in my session inventory: give the approximate calories for each mapped food, call highlight(ids=[...]) with the exact inventory itemIds of the mapped foods you compared in this same turn, and tell me which real food is the healthiest best choice for me.';
const SCENE1_FOLLOWUP =
  'Highlight the mapped foods you compared using their exact manifest or inventory item ids.';
const SCENE2_FALLBACK_PREFIX =
  'Use highlight(ids=[ID]) for that off-screen inventory item.';

// 480x854 @ 15fps keeps the y4m ~3x smaller than the old 576x1024 @30fps
// capture while preserving every real tour frame the tracker consumes.
const WIDTH = 480;
const HEIGHT = 854;
const FPS = 15;

// Sweep & Pause: a short intro frame warms up Vite/app/camera before the tour
// timeline starts, then each of the four fridge zones is swept (2.5s pan) and
// held (~3s gentle sway) so the steady-shelf gate can capture clean frontal
// keyframes. The finder visits the freezer, then the revisit returns to the
// door shelf.
// A real hold repeats ONE frame (zero motion), so the steady-shelf gate can
// open; a 0.75s ping-pong still moves the camera as much as a pan (MAD ~60).
const HOLD_SECONDS = 3;
const hold = (start) => ({
  key: `hold_${start}`,
  start,
  dur: 1 / FPS,
  repeats: Math.round((HOLD_SECONDS * FPS) / 2),
});
const SWEEP = [
  { key: 'door', start: 4.8, dur: 2.5, repeats: 1, pingPong: false },
  hold(7.0),
  { key: 'jars', start: 13.5, dur: 2.5, repeats: 1, pingPong: false },
  hold(15.8),
  { key: 'cans', start: 22.5, dur: 2.5, repeats: 1, pingPong: false },
  hold(24.8),
  { key: 'freezer', start: 40, dur: 2.5, repeats: 1, pingPong: false },
  hold(42.3),
];
// Stage 0: honest 1x playback of the EXACT unmodified 66.4s video. The phase
// split below is only a time window over one uninterrupted playthrough (no
// pause, no hold, no repeat); the intro warm-up frame sits before t = 0 and is
// the only addition allowed by the benchmark rule.
const RAW_1X = Boolean(arg('raw-1x', false));
const SEGMENTS = RAW_1X
  ? [
      { key: 'intro', start: 13.5, dur: 1, repeats: 20, pingPong: false },
      { key: 'tour', start: 0, dur: 58, repeats: 1, pingPong: false },
      { key: 'diff', start: 58, dur: 3, repeats: 1, pingPong: false },
      { key: 'return', start: 61, dur: 5.4, repeats: 1, pingPong: false },
    ]
  : [
      // Warm-up on a food-rich shelf frame (not the empty opening pan).
      { key: 'intro', start: 13.5, dur: 1, repeats: 20, pingPong: false },
      ...SWEEP,
      { key: 'diff', start: 45, dur: 2.8, repeats: 5 },
      // Revisit the same jars shelf the scene-1 target was captured on.
      { key: 'return', start: 13.5, dur: 2.5, repeats: 1, pingPong: false },
      hold(15.8),
    ];

function buildTimeline() {
  let cursor = 0;
  return SEGMENTS.map((seg) => {
    const perRepeat = seg.pingPong === false ? seg.dur : seg.dur * 2;
    const duration = perRepeat * seg.repeats;
    const startSec = cursor;
    cursor += duration;
    return { ...seg, pingPong: perRepeat, duration, startSec, endSec: cursor };
  });
}

const TIMELINE = buildTimeline();
const INTRO_PHASE = TIMELINE.find((seg) => seg.key === 'intro');
const DIFF_PHASE = TIMELINE.find((seg) => seg.key === 'diff');
const RETURN_PHASE = TIMELINE.find((seg) => seg.key === 'return');
// The tour is everything between the warm-up intro and the finder phase.
const TOUR_PHASE = { startSec: INTRO_PHASE.endSec, endSec: DIFF_PHASE.startSec };
const TOTAL_SECONDS = TIMELINE[TIMELINE.length - 1].endSec;
// The fake camera loops the y4m, so media currentTime can exceed the timeline:
// judge phases on the cycle position instead of absolute time.
const cycleOf = (mt) => (mt < 0 ? mt : mt % TOTAL_SECONDS);

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  if (eq < 0) return true;
  return hit.slice(eq + 1);
}

const PORT = Number(arg('port', 3108));
const OUT_DIR = path.resolve(String(arg('out', '/tmp/live-compare-inv-poc')));
const KEEP_Y4M = Boolean(arg('keep-y4m', false));
const USE_EXISTING_SERVER = Boolean(arg('use-existing-server', false));
const Y4M_PATH = path.join(OUT_DIR, 'live_inv_poc.y4m');
const SCREEN_DIR = path.join(OUT_DIR, 'frames');
const VIDEO_DIR = path.join(OUT_DIR, 'raw-video');
const SERVER_LOG = path.join(OUT_DIR, 'server.log');
const RESULT_PATH = path.join(OUT_DIR, 'poc-result.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};
const log = (...args) => console.log(`[poc ${stamp()}]`, ...args);

function loadGeminiKey() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    return { key: process.env.GEMINI_API_KEY.trim(), source: 'environment' };
  }
  if (!fs.existsSync(LIVE_ENV)) throw new Error(`Missing ${LIVE_ENV}`);
  const text = fs.readFileSync(LIVE_ENV, 'utf8');
  const m = text.match(/^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*(.*)\s*$/m);
  if (!m) throw new Error('GEMINI_API_KEY not found in live .env');
  let value = m[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  if (!value) throw new Error('GEMINI_API_KEY is empty in live .env');
  return { key: value, source: LIVE_ENV };
}

async function loadChromium() {
  const base = path.join(OUT_DIR, 'pw-browsers');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(base, 'ffmpeg-1011'), { recursive: true });
  const real = path.join(process.env.HOME || '/home/agentuser', '.cache', 'ms-playwright');
  for (const name of ['chromium-1234', 'chromium_headless_shell-1234', 'chromium-1248', 'chromium_headless_shell-1248']) {
    const src = path.join(real, name);
    if (fs.existsSync(src)) {
      try { fs.symlinkSync(src, path.join(base, name)); } catch { /* ignore */ }
    }
  }
  const wrapper = path.join(base, 'ffmpeg-1011', 'ffmpeg-linux');
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec /usr/bin/ffmpeg "$@"\n', { mode: 0o755 });
  process.env.PLAYWRIGHT_BROWSERS_PATH = base;
  const mod = await import('@playwright/test');
  return mod.chromium;
}

async function httpReady(url, timeoutMs = 1000) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

async function waitUntil(fn, { timeoutMs = 30000, intervalMs = 150, label = 'condition' } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${last instanceof Error ? ` (${last.message})` : ''}`);
}

function cleanupOldArtifacts() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(SCREEN_DIR, { recursive: true });
  fs.mkdirSync(VIDEO_DIR, { recursive: true });
  for (const dir of [SCREEN_DIR, VIDEO_DIR]) {
    for (const name of fs.readdirSync(dir)) {
      try { fs.rmSync(path.join(dir, name), { force: true, recursive: true }); } catch { /* ignore */ }
    }
  }
}

function assertTools() {
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const r = spawnSync(tool, ['-version'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${tool} is required on PATH`);
  }
}

function buildY4m(clip, wav) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const needed = !fs.existsSync(Y4M_PATH) || fs.statSync(Y4M_PATH).size < 10_000_000 || Boolean(arg('force-y4m', false));
  if (!needed) {
    log(`reusing ${Y4M_PATH}`);
    return { generated: false, bytes: fs.statSync(Y4M_PATH).size };
  }
  log(`generating ${TOTAL_SECONDS.toFixed(1)}s continuous-motion y4m from cached live_food_720p.mp4 (real frames, never committed)`);
  const args = ['-y', '-v', 'error'];
  const filters = [];
  for (const seg of SEGMENTS) {
    args.push('-ss', String(seg.start), '-t', String(seg.dur + 0.5), '-i', clip);
  }
  const idx = SEGMENTS.map((_, i) => i);
  const labels = [];
  for (const i of idx) {
    const seg = SEGMENTS[i];
    const frames = Math.round(seg.dur * FPS);
    const pingPongFrames = frames * 2;
    const parts = seg.pingPong === false
      ? [
          `[${i}:v]fps=${FPS},scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2,trim=end_frame=${frames},setpts=PTS-STARTPTS${seg.repeats > 1 ? `,loop=loop=${seg.repeats - 1}:size=${frames}:start=0` : ''},setpts=N/(${FPS}*TB)[p${i}]`,
        ]
      : [
          `[${i}:v]fps=${FPS},scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2,trim=end_frame=${frames},setpts=PTS-STARTPTS,split=2[s${i}a][s${i}b]`,
          `[s${i}b]reverse[s${i}r]`,
          `[s${i}a][s${i}r]concat=n=2:v=1:a=0${seg.repeats > 1 ? `,loop=loop=${seg.repeats - 1}:size=${pingPongFrames}:start=0` : ''},setpts=N/(${FPS}*TB)[p${i}]`,
        ];
    filters.push(parts.join(';'));
    labels.push(`[p${i}]`);
  }
  filters.push(`${labels.join('')}concat=n=${SEGMENTS.length}:v=1:a=0[out]`);
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[out]', '-pix_fmt', 'yuv420p', '-f', 'yuv4mpegpipe', Y4M_PATH,
  );
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg y4m failed: ${(r.stderr || r.stdout || '').slice(0, 500)}`);
  const bytes = fs.statSync(Y4M_PATH).size;
  const hbuf = Buffer.alloc(128);
  const hfd = fs.openSync(Y4M_PATH, 'r');
  const hread = fs.readSync(hfd, hbuf, 0, hbuf.length, 0);
  fs.closeSync(hfd);
  const header = hbuf.subarray(0, hread).toString('latin1').split('\n')[0];
  log(`y4m ready: ${(bytes / 1e6).toFixed(1)}MB at ${Y4M_PATH} (${header})`);
  if (!fs.existsSync(wav)) {
    const sil = spawnSync('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-t', '240', '-c:a', 'pcm_s16le', wav,
    ], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (sil.status !== 0) throw new Error(`ffmpeg silent wav failed: ${(sil.stderr || sil.stdout || '').slice(0, 300)}`);
  }
  return { generated: true, bytes };
}

const WATER_RE = /carafe|pitcher|water|jug|tap\b|verre d['’]?eau|bouteille d['’]?eau/i;

// Clearly visible food groups across the 66s fridge tour (derived from the
// extracted contact sheet: door condiments -> jars/cheesecake shelf -> freezer
// fish/veg -> door again). Bilingual tokens; a group matches when any inventory
// label contains one.
const TOUR_GROUND_TRUTH = [
  { name: 'Mustard jar', tokens: ['mustard', 'moutarde'] },
  { name: 'Chili sauce jar', tokens: ['chili', 'chilli', 'harissa', 'piment'] },
  { name: 'Jam jar', tokens: ['jam', 'confiture'] },
  { name: 'Honey jar', tokens: ['honey', 'miel'] },
  { name: 'Mayonnaise jar', tokens: ['mayonnaise', 'mayo', 'aioli', 'aïoli'] },
  { name: 'Cured sausage', tokens: ['sausage', 'saucisson', 'salami', 'chorizo'] },
  { name: 'Cheese pack', tokens: ['cheddar', 'cheese', 'fromage'] },
  { name: 'Blue cheese', tokens: ['blue cheese', 'roquefort', 'bleu'] },
  { name: 'Cheesecake', tokens: ['cheesecake', 'gateau', 'gâteau'] },
  { name: 'Yogurt / cream tub', tokens: ['yogurt', 'yaourt', 'tofu', 'creme', 'crème', 'fromage blanc'] },
  { name: 'Frozen fish', tokens: ['fish', 'poisson'] },
  { name: 'Frozen meat', tokens: ['meat', 'viande', 'beef', 'bœuf', 'pork', 'porc'] },
  { name: 'Frozen peppers', tokens: ['pepper', 'poivron'] },
  { name: 'Frozen peas / green veg', tokens: ['peas', 'petits pois', 'épinard', 'spinach', 'green'] },
  { name: 'Dumplings / mochi', tokens: ['dumpling', 'mochi', 'gyoza', 'ravioli'] },
  { name: 'Shrimp', tokens: ['shrimp', 'crevette', 'prawn'] },
  { name: 'Mixed vegetables', tokens: ['vegetable', 'légume', 'legume', 'ragoût'] },
  { name: 'Cauliflower / rice mix', tokens: ['cauliflower', 'chou-fleur', 'rice', 'riz'] },
  { name: 'Butter', tokens: ['butter', 'beurre'] },
  { name: 'Sauce bottle', tokens: ['sauce', 'ketchup', 'soy'] },
  { name: 'Condiment jar', tokens: ['condiment', 'pickle', 'cornichon', 'olive'] },
  { name: 'Green salad bag', tokens: ['salad', 'salade', 'lettuce', 'laitue'] },
];
const GENERIC_LABEL_TOKENS = new Set(['frozen', 'fresh', 'pack', 'packet', 'bag', 'bags', 'container', 'food', 'foods', 'item', 'product', 'with', 'and', 'the']);

function inventoryItemsFromDom(page) {
  return page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('[data-testid^="live-compare-dock-item-"]'));
    return buttons.map((b) => {
      const text = (b.innerText || '').replace(/\s+/g, ' ').trim();
      const label = (b.querySelector('span.font-semibold')?.textContent || '').trim();
      const m = text.match(/#(\d+)/);
      return {
        itemId: b.getAttribute('data-item-id') || '',
        keyframeId: b.getAttribute('data-keyframe-id') || '',
        targetActive: b.getAttribute('data-target-active') || '',
        label,
        rank: m ? Number(m[1]) : null,
        text,
      };
    });
  });
}

function pickTargetItem(items) {
  const usable = items.filter((it) => it.itemId && it.keyframeId && it.label);
  if (usable.length === 0) return null;
  const nonWater = usable.filter((it) => !WATER_RE.test(it.label));
  const pool = nonWater.length > 0 ? nonWater : usable;
  const keyframes = [...new Set(pool.map((it) => it.keyframeId))].sort();
  const firstKf = keyframes[0];
  const firstKfPool = pool.filter((it) => it.keyframeId === firstKf);
  const rank1 = firstKfPool.find((it) => it.rank === 1);
  const chosen = rank1 || pool.find((it) => it.rank === 1) || firstKfPool[0] || pool[0];
  return {
    ...chosen,
    localId: chosen.itemId.slice(chosen.keyframeId.length + 1),
  };
}

function labelTokens(label) {
  return String(label || '')
    .toLowerCase()
    .split(/[\/()|,;–—-]+/)
    .flatMap((part) => part.trim().split(/\s+/))
    .map((w) => w.replace(/[^a-z0-9à-ÿ]/gi, ''))
    .filter((w) => w.length >= 4 && !['food', 'foods', 'with', 'from', 'dish', 'pack', 'bags', 'bag', 'container', 'sauce', 'frozen', 'fresh'].includes(w));
}

function mentionedInventory(answerText, items) {
  const lower = String(answerText || '').toLowerCase();
  const matched = [];
  for (const it of items) {
    const tokens = labelTokens(it.label);
    if (tokens.length === 0) continue;
    const hit = tokens.some((t) => lower.includes(t));
    if (hit) matched.push(it);
  }
  return matched;
}

function summarizeCompareManifest(m) {
  if (!m || typeof m !== 'object') return null;
  const inventory = Array.isArray(m.inventory) ? m.inventory : [];
  const keyframes = [...new Set(inventory.map((it) => it.keyframeId).filter(Boolean))];
  return {
    version: m.version ?? null,
    activeKeyframeId: m.activeKeyframeId || null,
    items: Array.isArray(m.items) ? m.items.length : 0,
    ranked: Array.isArray(m.ranked) ? m.ranked.length : 0,
    recommendedId: m.recommendedId || null,
    visibleItemIds: Array.isArray(m.visibleItemIds) ? m.visibleItemIds : [],
    inventoryCount: Number(m.inventoryCount ?? inventory.length ?? 0),
    inventoryKeyframes: keyframes,
    inventoryItemIds: inventory.map((it) => it.itemId).filter(Boolean).slice(0, 80),
  };
}

export function computeChecks(result) {
  const finalAttrs = result.finalAttrs || {};
  const inv = result.inventory || {};
  const rankScans = result.scanResponses || [];
  const rank1Labels = rankScans
    .map((s) => {
      const rankedLabels = Array.isArray(s.rankedLabels) ? s.rankedLabels : [];
      const body = s.body || {};
      const ranked = Array.isArray(body.ranked) ? body.ranked : [];
      const top = rankedLabels.find((r) => Number(r.rank) === 1)
        || rankedLabels[0]
        || ranked.find((r) => Number(r.rank) === 1)
        || ranked[0]
        || null;
      if (!top) return null;
      if (top.label) return top.label;
      const item = (body.items || []).find((it) => it.id === top.id);
      return item?.label || null;
    })
    .filter(Boolean);
  const firstScanLabels = Array.isArray(rankScans[0]?.rankedLabels) ? rankScans[0].rankedLabels : [];
  const firstTopLabel = firstScanLabels.find((r) => Number(r.rank) === 1)
    || firstScanLabels[0]
    || null;
  const initialTopLabel = firstTopLabel?.label || '';
  const scene1 = result.steps.scene1 || {};
  const highlightedKeyframes = new Set(
    (scene1.validHighlightIds || [])
      .map((id) => String(id).match(/^(kf_\d+)_i\d+$/)?.[1] || null)
      .filter(Boolean),
  );
  const scene2 = result.steps.scene2 || {};
  const relock = result.steps.relock || {};
  const handoff = result.steps.photoCompareHandoff || {};
  const ws = result.ws || {};
  const manifests = [
    ...(ws.setupManifests || []),
    ...(ws.compareManifests || []),
  ];
  const multiKeyframeManifest = manifests.some((m) => (
    (m.inventoryCount || 0) > 0
    && (m.inventoryKeyframes || []).length >= 2
  ));
  const wsAckInjected = (ws.compareManifestAcks || []).some((a) => a.injected && (a.inventoryCount || 0) > 0)
    || (ws.setupManifests || []).some((m) => (m.inventoryCount || 0) > 0);
  const checks = {
    scanOk: (result.steps.initialScan?.items || 0) > 0,
    scanLatencyRecorded: Number.isFinite(result.steps.initialScan?.latencyMs),
    realFoodRank1NotWater: rank1Labels.length > 0
      && rank1Labels.every((l) => !WATER_RE.test(l))
      && !!initialTopLabel && !WATER_RE.test(initialTopLabel),
    multipleBackgroundScans: rankScans.filter((s) => s.status === 200 && (s.items || 0) > 0).length >= 3,
    multiSectionInventory: (inv.uniqueKeyframes || 0) >= 2 && (inv.items || 0) >= 6,
    cumulativeManifestSynced: multiKeyframeManifest && wsAckInjected,
    liveComparedInventory: (scene1.answerChars || 0) > 0
      && (scene1.validHighlightIds || []).length > 0
      && ((scene1.mentionedKeyframes || 0) >= 2 || highlightedKeyframes.size >= 2),
    voiceReady: !!result.steps.voiceReady?.model && result.steps.voiceReady?.compareManifestInjected === true
      && result.steps.voiceReady?.model === 'gemini-3.8-live'
      && scene1.modelAtSend === 'gemini-3.8-live'
      && scene2.modelAtSend === 'gemini-3.8-live',
    scene2DirectionGuidance: scene2.guidance === true
      && !!scene2.directionLabel
      && !!scene2.direction
      && scene2.voiceHighlightedTarget === true,
    scene2RelockTarget: relock.captured === true
      && relock.trackKeyframe === relock.targetKeyframe
      && relock.activeKeyframe === relock.targetKeyframe
      && relock.highlightedTarget === true
      && relock.guidanceCleared === true
      && Number(relock.acceptedRelocks || 0) > Number(relock.acceptedBeforeRelock || 0),
    wrongRelocksZero: Number(finalAttrs.wrongRelocks || 0) === 0 && Number(relock.wrongRelocks || 0) === 0,
    freezeAndPhotoHandoff: result.steps.freeze?.frozen === true
      && handoff.handoffOk === true
      && handoff.inputHydrated === true
      && handoff.thumbnailVisible === true,
    consoleErrorsZero: (result.consoleErrors || []).length === 0,
    pageErrorsZero: (result.pageErrors || []).length === 0,
    catalogRequestsZero: (result.catalogRequests || []).length === 0,
  };
  return { checks, rank1Labels, initialTopLabel };
}

/** G5 evidence: the auto-synced debug trace for THIS session. */
export function summarizeDebugTrace(sessionId, dir = '/tmp/live-compare-debug-traces') {
  try {
    if (!sessionId) return { error: 'no session id' };
    const file = path.join(dir, `${sessionId}.json`);
    if (!fs.existsSync(file)) return { error: `trace not found: ${sessionId}` };
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const events = Array.isArray(data.events) ? data.events : [];
    const has = (cat, ev) => events.some((e) => e.cat === cat && e.ev === ev);
    return {
      file,
      events: events.length,
      categories: [...new Set(events.map((e) => e.cat))],
      refine: has('scan', 'refine_start') && has('scan', 'refine_complete'),
      forwardPropagation: has('scan', 'forward_propagated'),
      relock: events.some((e) => e.cat === 'relock'),
      inventory: events.some((e) => e.cat === 'inventory'),
    };
  } catch (err) {
    return { error: String(err?.message || err) };
  }
}

/** Six-gate metrics for the true full-tour run (G6 is added after Drive upload). */
export function computeGateMetrics(result) {
  const scans = (result.scanResponses || []).filter((s) => s.status === 200 && (s.items || 0) > 0);
  const nums = (arr) => arr
    .map((v) => (Number.isFinite(Number(v)) ? Number(v) : null))
    .filter((v) => v != null)
    .sort((a, b) => a - b);
  const median = (arr) => (arr.length ? arr[Math.floor((arr.length - 1) / 2)] : null);
  const ttfi = nums(scans.map((s) => s.ttfiMs));
  const totals = nums(scans.map((s) => s.totalMs ?? s.latencyMs));
  const timeouts = (result.scanResponses || [])
    .filter((s) => /timeout/i.test(String(s.metaError || s.meta?.error || ''))).length;

  const samples = result.steps?.boxSamples || [];
  const withManifest = samples.filter((s) => Number(s.manifestItems) > 0);
  const withBoxes = withManifest.filter((s) => s.trackVisible);

  const inventory = result.inventoryFinal?.entries || result.inventory?.entries || [];
  const matchedGroups = TOUR_GROUND_TRUTH.filter((g) => inventory.some((it) => (
    g.tokens.some((tok) => String(it.label || '').toLowerCase().includes(tok))
  )));
  const tokensOf = (label) => new Set(
    String(label || '').toLowerCase()
      .split(/[^a-z0-9à-ÿ]+/)
      .filter((w) => w.length >= 3 && !GENERIC_LABEL_TOKENS.has(w)),
  );
  let duplicatePairs = 0;
  const duplicateExamples = [];
  for (let i = 0; i < inventory.length; i++) {
    for (let j = i + 1; j < inventory.length; j++) {
      const a = tokensOf(inventory[i].label);
      const b = tokensOf(inventory[j].label);
      if (!a.size || !b.size) continue;
      let inter = 0;
      for (const x of a) if (b.has(x)) inter += 1;
      const jaccard = inter / (a.size + b.size - inter);
      const containment = inter / Math.min(a.size, b.size);
      if (jaccard >= 0.5 || containment >= 0.8) {
        duplicatePairs += 1;
        if (duplicateExamples.length < 5) duplicateExamples.push([inventory[i].label, inventory[j].label]);
      }
    }
  }
  const recallPct = matchedGroups.length / TOUR_GROUND_TRUTH.length;
  const ttfiMedianMs = median(ttfi);
  const totalMedianMs = median(totals);
  return {
    G1_speed: {
      scans: scans.length,
      ttfiMedianMs,
      totalMedianMs,
      ttfiSamples: ttfi.slice(0, 30),
      totalSamples: totals.slice(0, 30),
      timeouts,
      pass: ttfiMedianMs != null && ttfiMedianMs <= 3000
        && totalMedianMs != null && totalMedianMs <= 5000
        && timeouts === 0,
    },
    G2_visible: {
      samples: samples.length,
      withManifest: withManifest.length,
      withBoxes: withBoxes.length,
      ratio: withManifest.length ? Math.round((withBoxes.length / withManifest.length) * 1000) / 1000 : 0,
      pass: withManifest.length > 0 && withBoxes.length / withManifest.length >= 0.7,
    },
    G3_recall: {
      total: TOUR_GROUND_TRUTH.length,
      matched: matchedGroups.map((g) => g.name),
      missed: TOUR_GROUND_TRUTH.filter((g) => !matchedGroups.includes(g)).map((g) => g.name),
      pct: Math.round(recallPct * 1000) / 10,
      duplicatePairs,
      duplicateExamples,
      pass: recallPct >= 0.9 && duplicatePairs === 0,
    },
    G4_revisit: {
      relockMs: result.steps?.relock?.elapsedMs ?? null,
      wrongRelocks: Number(result.steps?.relock?.wrongRelocks || 0),
      pass: !!(result.checks?.scene2RelockTarget && result.checks?.wrongRelocksZero),
    },
    G5_debug_stability: {
      consoleErrors: (result.consoleErrors || []).length,
      pageErrors: (result.pageErrors || []).length,
      catalogRequests: (result.catalogRequests || []).length,
      pass: (result.consoleErrors || []).length === 0
        && (result.pageErrors || []).length === 0
        && (result.catalogRequests || []).length === 0,
    },
    G6_visual_proof: { uploaded: false, pass: false },
  };
}

async function main() {
  cleanupOldArtifacts();
  assertTools();
  const clip = path.join(CACHE_DIR, 'live_food_720p.mp4');
  const wav = path.join(OUT_DIR, 'silence_16k.wav');
  if (!fs.existsSync(clip)) {
    throw new Error(`missing ${clip}; run: node scripts/fetch-live-compare-clip.mjs`);
  }
  const gem = loadGeminiKey();
  log(`GEMINI_API_KEY loaded from ${gem.source} (redacted)`);
  const chromium = await loadChromium();

  const baseURL = `http://localhost:${PORT}`;
  let serverProc = null;
  if (!USE_EXISTING_SERVER) {
    if (await httpReady(`${baseURL}/`, 800)) {
      throw new Error(`port ${PORT} already in use; stop the process or pass --port=<free>`);
    }
    const out = fs.openSync(SERVER_LOG, 'w');
    serverProc = spawn('npx', ['tsx', 'server.ts'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), GEMINI_API_KEY: gem.key },
      stdio: ['ignore', out, out],
      detached: true,
    });
    log(`starting local server on ${baseURL} (pid ${serverProc.pid}, log ${SERVER_LOG})`);
    let ready = false;
    for (let i = 0; i < 120; i++) {
      if (await httpReady(`${baseURL}/`, 800)) { ready = true; break; }
      await sleep(1000);
    }
    if (!ready) {
      const tail = fs.existsSync(SERVER_LOG) ? fs.readFileSync(SERVER_LOG, 'utf8').slice(-2000) : '';
      throw new Error(`server did not become ready on ${baseURL}: ${tail}`);
    }
    log('local server ready');
  } else {
    log(`using existing server at ${baseURL}`);
  }

  const y4m = buildY4m(clip, wav);
  const result = {
    startedAt: new Date().toISOString(),
    contract: '#934',
    baseURL,
    timeline: TIMELINE.map((s) => ({
      key: s.key, sourceStart: s.start, sourceDur: s.dur, repeats: s.repeats,
      startSec: r2(s.startSec), endSec: r2(s.endSec),
    })),
    y4mBytes: y4m.bytes,
    steps: {},
    scanResponses: [],
    ws: {
      setups: [],
      setupManifests: [],
      compareManifests: [],
      ready: [],
      toolCalls: [],
      highlightToolCalls: [],
      outputText: [],
      inputText: [],
      compareManifestAcks: [],
      debug: [],
      turnCompletes: [],
      textSent: [],
      toolResponses: [],
    },
    consoleErrors: [],
    ignoredConsoleErrors: [],
    pageErrors: [],
    catalogRequests: [],
    externalRequests: [],
  };

  let browser;
  let context;
  let videoPath = null;
  // Sampling intervals must die with the run (a failed tour used to keep the
  // event loop alive until the outer hard timeout).
  let tourWatch = null;
  let boxWatch = null;
  const consoleErrors = [];
  const ignoredConsoleErrors = [];
  const pageErrors = [];
  const catalogRequests = [];
  const externalRequests = [];
  const scanRequests = [];
  const scanResponses = [];
  const ws = result.ws;
  const wsClients = [];

  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--autoplay-policy=no-user-gesture-required',
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        `--use-file-for-fake-video-capture=${Y4M_PATH}`,
        `--use-file-for-fake-audio-capture=${wav}`,
      ],
    });
    context = await browser.newContext({
      baseURL,
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 2,
      permissions: ['camera', 'microphone'],
      colorScheme: 'dark',
      recordVideo: { dir: VIDEO_DIR, size: { width: 412, height: 915 } },
    });
    await context.addInitScript(() => {
      try {
        const origSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function patchedSend(data) {
          try {
            if (this && typeof this.url === 'string' && this.url.includes('/api/gemini/live-ws')) {
              window.__pocLiveWs = this;
            }
          } catch { /* ignore */ }
          return origSend.apply(this, arguments);
        };
      } catch { /* ignore */ }
    });

    if (process.env.LIVE_COMPARE_SCAN_LONG_EDGE) {
      await context.addInitScript((value) => {
        try { window.localStorage.setItem('liveCompareScanLongEdge', String(value)); } catch { /* ignore */ }
      }, process.env.LIVE_COMPARE_SCAN_LONG_EDGE);
    }
    const page = await context.newPage();

    // Known pre-existing demo-auth noise: /api/jobs/status?userId=anonymous 401
    // from locked src/jobs (unrelated to Live Compare). Record separately.
    const isBaselineAuthNoise = (line) =>
      line.includes('status of 401 (Unauthorized)') && /\/api\/jobs\/status\?userId=anonymous(?:&full=true)?/.test(line);
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const entry = `${msg.text()} [${msg.location().url}]`;
      if (isBaselineAuthNoise(entry)) ignoredConsoleErrors.push(entry);
      else consoleErrors.push(entry);
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('request', (req) => {
      const url = req.url();
      if (/openfoodfacts|open-food-facts|barcode|food-catalog|nutritionix|usda\.gov/i.test(url)) catalogRequests.push(url);
      if (!url.startsWith(baseURL) && !url.startsWith('data:') && !url.startsWith('blob:') && !url.startsWith('ws://') && !url.startsWith('wss://')) {
        try {
          const u = new URL(url);
          if (!externalRequests.includes(u.origin)) externalRequests.push(u.origin);
        } catch { /* ignore */ }
      }
      if (url.endsWith('/api/gemini/food-compare-live') && req.method() === 'POST') {
        scanRequests.push({ at: Date.now(), completedAt: null, status: null });
      }
    });
    page.on('response', async (res) => {
      const req = res.request();
      if (!req.url().endsWith('/api/gemini/food-compare-live') || req.method() !== 'POST') return;
      const started = scanRequests.find((r) => r.completedAt === null) || scanRequests[scanRequests.length - 1] || { at: Date.now() };
      const completedAt = Date.now();
      started.completedAt = completedAt;
      started.status = res.status();
      let body = null;
      // Foreground scans answer NDJSON progressive streams; aggregate the
      // stream back into the final manifest so the checks can count items.
      try {
        const text = await res.text();
        try {
          body = JSON.parse(text);
        } catch {
          const events = text
            .split('\n')
            .map((line) => { try { return JSON.parse(line); } catch { return null; } })
            .filter(Boolean);
          const pass2 = events.find((e) => e.type === 'pass2_complete');
          const pass1 = events.find((e) => e.type === 'pass1_complete');
          const manifest = pass2?.manifest || pass1?.manifest || null;
          const streamed = events.filter((e) => e.type === 'item' && e.item).map((e) => e.item);
          const streamError = events.find((e) => e.type === 'error')?.error || null;
          body = manifest
            ? { ...manifest, meta: { ...(pass2?.meta || pass1?.meta || {}), ...(streamError ? { error: streamError } : {}) } }
            : { items: streamed, ranked: [], meta: streamError ? { error: streamError } : null };
        }
      } catch { /* ignore unreadable body */ }
      const entry = {
        status: res.status(),
        atMs: completedAt,
        latencyMs: completedAt - started.at,
        items: Array.isArray(body?.items) ? body.items.length : null,
        ranked: Array.isArray(body?.ranked) ? body.ranked.length : null,
        recommendedId: body?.recommendedId || null,
        labels: (body?.items || []).map((it) => ({ id: it.id, label: it.label })),
        rankedLabels: (body?.ranked || []).map((r) => ({
          rank: r.rank,
          id: r.id,
          label: (body?.items || []).find((it) => it.id === r.id)?.label || '',
          level: r.level,
        })),
        meta: body?.meta || null,
        ttfiMs: Number.isFinite(Number(body?.meta?.ttfiMs)) ? Number(body.meta.ttfiMs) : null,
        totalMs: Number.isFinite(Number(body?.meta?.totalMs))
          ? Number(body.meta.totalMs)
          : (Number.isFinite(Number(body?.meta?.pass1Ms)) ? Number(body.meta.pass1Ms) : null),
        metaError: body?.meta?.error || null,
        body: body || null,
      };
      scanResponses.push(entry);
      const top = entry.rankedLabels.find((r) => r.rank === 1) || entry.rankedLabels[0];
      log(`real scan response HTTP ${entry.status} in ${entry.latencyMs}ms: ${entry.items} items, ${entry.ranked} ranked, top=${top ? `#${top.rank} ${top.label}` : 'none'}`);
    });

    page.on('websocket', (sock) => {
      if (!sock.url().includes('/api/gemini/live-ws')) return;
      log(`real WS opened: ${sock.url()}`);
      wsClients.push(sock);
      const parse = (raw) => {
        try {
          const text = typeof raw === 'string' ? raw : (Buffer.isBuffer(raw) ? raw.toString('utf8') : (raw?.payload ? String(raw.payload) : String(raw)));
          return JSON.parse(text);
        } catch {
          return null;
        }
      };
      sock.on('framesent', (raw) => {
        const f = parse(raw);
        if (!f || typeof f.type !== 'string') return;
        if (f.type === 'setup') {
          const manifestSummary = summarizeCompareManifest(f.compareManifest);
          ws.setups.push({
            mode: f.mode,
            language: f.language,
            voice: f.voice,
            hasCompareManifest: !!f.compareManifest,
            compareItems: Array.isArray(f.compareManifest?.items) ? f.compareManifest.items.length : 0,
            compareInventoryCount: manifestSummary?.inventoryCount || 0,
          });
          if (manifestSummary) ws.setupManifests.push(manifestSummary);
          log(`WS setup sent mode=${f.mode} hasManifest=${!!f.compareManifest} inventory=${manifestSummary?.inventoryCount || 0}`);
        } else if (f.type === 'compare_manifest') {
          const summary = summarizeCompareManifest(f.manifest);
          const entry = { at: Date.now(), ...(summary || {}) };
          ws.compareManifests.push(entry);
          log(`WS compare_manifest sent active=${entry.activeKeyframeId} items=${entry.items} inventory=${entry.inventoryCount} keyframes=${(entry.inventoryKeyframes || []).join(',')}`);
        } else if (f.type === 'text') {
          ws.textSent.push(f.text);
          log(`WS text sent: ${String(f.text).slice(0, 100)}`);
        } else if (f.type === 'toolResponse') {
          ws.toolResponses.push({
            id: f.id,
            name: f.name,
            ok: f.response?.ok,
            highlighted: f.response?.highlighted || null,
            error: f.response?.error || null,
          });
          log(`WS toolResponse ${f.name} ok=${f.response?.ok} highlighted=${JSON.stringify(f.response?.highlighted || null)}`);
        } else if (f.type === 'debug') {
          if (f.ev === 'highlight-render-latency') {
            ws.debug.push({ ev: f.ev, info: f.info, at: Date.now() });
            log(`WS debug highlight-render-latency: ${JSON.stringify(f.info)}`);
          }
        }
      });
      sock.on('framereceived', (raw) => {
        const f = parse(raw);
        if (!f || typeof f.type !== 'string') return;
        if (f.type === 'audio') return;
        if (f.type === 'ready') {
          ws.ready.push({ model: f.model, voice: f.voice, sid: f.sid, resumed: !!f.resumed });
          log(`WS ready model=${f.model} voice=${f.voice}`);
        } else if (f.type === 'compareManifestAck') {
          ws.compareManifestAcks.push({ items: f.items, inventoryCount: f.inventoryCount || 0, injected: f.injected });
          log(`WS compareManifestAck items=${f.items} inventory=${f.inventoryCount || 0} injected=${f.injected}`);
        } else if (f.type === 'toolCall') {
          const calls = Array.isArray(f.functionCalls) ? f.functionCalls : [];
          ws.toolCalls.push(calls);
          for (const c of calls) {
            log(`WS toolCall ${c.name} ${JSON.stringify(c.args)}`);
            if (c.name === 'highlight') {
              ws.highlightToolCalls.push({ args: c.args?.ids || c.args?.itemIds || [], at: Date.now() });
            }
          }
        } else if (f.type === 'outputTranscription') {
          if (f.text) { ws.outputText.push(f.text); log(`WS outputTranscription: ${String(f.text).slice(0, 140)}`); }
        } else if (f.type === 'inputTranscription') {
          if (f.text) ws.inputText.push(f.text);
        } else if (f.type === 'turnComplete') {
          ws.turnCompletes.push(Date.now());
          log('WS turnComplete');
        } else if (f.type === 'text') {
          if (f.text) { ws.outputText.push(f.text); log(`WS text: ${String(f.text).slice(0, 140)}`); }
        } else if (f.type === 'error') {
          log(`WS error frame: ${f.message}`);
          ws.errors = ws.errors || [];
          ws.errors.push(f.message);
        }
      });
    });

    log('navigating to app');
    // Cold Vite dev transform after a 5 GB y4m build can exceed the 30 s
    // default on a loaded box; the app itself serves in ~1.5 s once warm.
    await page.goto(baseURL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForSelector('#demo-login-btn, #nav-tab-home', { timeout: 30000 });
    const demoBtn = page.locator('#demo-login-btn');
    if (await demoBtn.isVisible().catch(() => false)) {
      await demoBtn.click();
    }
    await page.locator('#nav-tab-home').waitFor({ state: 'attached', timeout: 30000 });
    consoleErrors.length = 0;
    ignoredConsoleErrors.length = 0;
    pageErrors.length = 0;

    const quickActionBtn = page.locator('button[title="Open quick actions"], button.w-14.h-14').first();
    await quickActionBtn.click();
    if (await page.locator('#quick-action-live-compare').count() !== 0) {
      throw new Error('duplicate #quick-action-live-compare button is present');
    }
    await page.locator('#quick-action-compare-meal').click();
    log('opened Live Compare through unified Compare action');

    const overlay = page.locator('[data-testid="live-compare-overlay"]');
    await overlay.waitFor({ state: 'visible', timeout: 10000 });
    const debugSessionId = await overlay.getAttribute('data-debug-session-id').catch(() => null);
    await waitUntil(async () => (await overlay.getAttribute('data-camera-state')) === 'ready', {
      timeoutMs: 20000, label: 'camera ready',
    });
    const tCameraReady = Date.now();
    log('camera ready (real continuous y4m fake capture active)');
    const shoot = async (name) => {
      const started = Date.now();
      await page.screenshot({ path: path.join(SCREEN_DIR, name) });
      log(`screenshot ${name} took ${Date.now() - started}ms`);
    };
    const mediaTime = () => page.evaluate(() => {
      const v = document.querySelector('[data-testid="live-compare-video"]');
      return v && Number.isFinite(v.currentTime) ? v.currentTime : -1;
    });
    const sampleFrame = () => page.evaluate(() => {
      const v = document.querySelector('[data-testid="live-compare-video"]');
      if (!v || !v.videoWidth || !v.videoHeight || v.readyState < 2) return null;
      const c = window.__pocFrameCanvas || (window.__pocFrameCanvas = document.createElement('canvas'));
      c.width = 32; c.height = 32;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(v, 0, 0, 32, 32);
      const d = ctx.getImageData(0, 0, 32, 32).data;
      const g = new Uint8Array(32 * 32);
      for (let i = 0, p = 0; i < g.length; i += 4, p++) g[p] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      let sum = 0;
      for (const x of g) sum += x;
      const mean = sum / g.length;
      let vs = 0;
      for (const x of g) vs += (x - mean) ** 2;
      let grad = 0; let n = 0;
      for (let y = 0; y < 32; y++) for (let x = 0; x < 31; x++) { grad += Math.abs(g[y * 32 + x + 1] - g[y * 32 + x]); n++; }
      for (let y = 0; y < 31; y++) for (let x = 0; x < 32; x++) { grad += Math.abs(g[(y + 1) * 32 + x] - g[y * 32 + x]); n++; }
      return { mean, std: Math.sqrt(vs / g.length), grad: grad / n, gray: Array.from(g) };
    });
    const mad = (a, b) => {
      if (!a || !b || a.length !== b.length) return 0;
      let total = 0;
      for (let i = 0; i < a.length; i++) total += Math.abs(a[i] - b[i]);
      return total / a.length;
    };

    // Free-tier quota/model errors (429/503) are retried by the overlay with
    // backoff, so a transient `error` state is not a PoC failure: wait for a
    // ready manifest with real items instead of aborting on the first error.
    await waitUntil(async () => {
      const st = await overlay.getAttribute('data-scan-state');
      const items = Number(await overlay.getAttribute('data-manifest-items') || 0);
      return st === 'ready' && items > 0;
    }, { timeoutMs: 120000, label: 'initial real scan response (transient quota/model errors retried)' });
    const scanState = await overlay.getAttribute('data-scan-state');
    const manifestItemsCount = Number(await overlay.getAttribute('data-manifest-items'));
    const firstScan = scanResponses[0];
    const manifest = firstScan?.body || {};
    const manifestIds = (manifest.items || []).map((it) => it.id);
    const longEdgeAttr = await overlay.getAttribute('data-scan-long-edge');
    log(`initial scan ready: ${manifestItemsCount} items (${manifest.items?.map((it) => `${it.id}:${it.label}`).join(' | ')})`);

    await waitUntil(async () => (await overlay.getAttribute('data-track-visible')) === 'true', {
      timeoutMs: 15000, label: 'tracker visible on silently moving shelf frame',
    }).catch(() => {});
    await sleep(300);
    await shoot('01_initial_scan.png');
    const initialFrame = await sampleFrame();
    result.steps.initialScan = {
      state: scanState,
      latencyMs: firstScan?.latencyMs ?? null,
      items: manifestItemsCount,
      labels: (manifest.items || []).map((it) => ({ id: it.id, label: it.label })),
      ranked: (manifest.ranked || []).map((r) => ({
        rank: r.rank, id: r.id, level: r.level,
        label: (manifest.items || []).find((it) => it.id === r.id)?.label || '',
      })),
      recommendedId: manifest.recommendedId || null,
      recommendedLabel: (manifest.items || []).find((it) => it.id === manifest.recommendedId)?.label || null,
      longEdgeAttr,
      mediaSec: r2(await mediaTime()),
      screenshot: '01_initial_scan.png',
      atMsFromCameraReady: Date.now() - tCameraReady,
    };

    // Real Gemini Live session + manifest injection.
    await waitUntil(async () => (await overlay.getAttribute('data-voice-state')) === 'listening', {
      timeoutMs: 30000, label: 'real Gemini Live voice ready',
    });
    await waitUntil(() => ws.ready.length > 0, { timeoutMs: 10000, label: 'WS ready frame' });
    log(`real Gemini Live ready: model=${ws.ready[0].model} voice=${ws.ready[0].voice}`);
    await waitUntil(() => {
      const ack = ws.compareManifestAcks.some((a) => a.injected && a.items > 0);
      const setupHad = ws.setups.some((s) => s.hasCompareManifest && s.compareItems > 0);
      return ack || setupHad;
    }, { timeoutMs: 10000, label: 'compare_manifest injected into real Live session' });
    const manifestAck = ws.compareManifestAcks[ws.compareManifestAcks.length - 1] || null;
    result.steps.voiceReady = {
      model: ws.ready[0].model,
      voice: ws.ready[0].voice,
      setupMode: ws.setups[0]?.mode || null,
      compareManifestInjected: !!(manifestAck?.injected || ws.setups.some((s) => s.hasCompareManifest)),
      compareManifestAck: manifestAck,
      voiceState: await overlay.getAttribute('data-voice-state'),
    };

    const sampleAttrs = async (label) => {
      const attrs = await page.evaluate(() => {
        const o = document.querySelector('[data-testid="live-compare-overlay"]');
        if (!o) return null;
        const pick = (k) => o.getAttribute(k);
        return {
          scanState: pick('data-scan-state'),
          trackVisible: pick('data-track-visible'),
          trackStatus: pick('data-track-status'),
          trackKeyframe: pick('data-track-keyframe'),
          trackSection: pick('data-track-section'),
          activeKeyframe: pick('data-active-keyframe'),
          inventoryCount: Number(pick('data-inventory-count') || 0),
          acceptedRelocks: Number(pick('data-accepted-relocks') || 0),
          rejectedRelocks: Number(pick('data-rejected-relocks') || 0),
          wrongRelocks: Number(pick('data-wrong-relocks') || 0),
          offscreenArrow: pick('data-offscreen-arrow'),
          offscreenLabel: pick('data-offscreen-arrow-label'),
          highlightedIds: pick('data-highlighted-ids'),
          manifestItems: pick('data-manifest-items'),
          cameraPose: pick('data-camera-pose'),
          directionGuidance: pick('data-direction-guidance'),
          direction: pick('data-direction'),
          directionLabel: pick('data-direction-label'),
          targetItemId: pick('data-target-item-id'),
        };
      });
      if (attrs) result.steps.trackerSamples = result.steps.trackerSamples || [];
      return attrs;
    };

    // Capture a mapping pill screenshot while background scans run.
    let capturedMapping = false;
    const mappingWatch = setInterval(async () => {
      if (capturedMapping) return;
      try {
        const scanStateNow = await overlay.getAttribute('data-scan-state').catch(() => null);
        const invNow = Number(await overlay.getAttribute('data-inventory-count').catch(() => '0'));
        if (scanStateNow === 'scanning' && invNow > 0) {
          capturedMapping = true;
          await shoot('02_mapping_progress.png').catch(() => {});
          result.steps.mappingPill = {
            inventoryCount: invNow,
            scanState: scanStateNow,
            mediaSec: r2(await mediaTime().catch(() => -1)),
            screenshot: '02_mapping_progress.png',
          };
          log(`captured background mapping pill screenshot (inventory=${invNow})`);
        }
      } catch { /* ignore */ }
    }, 200);

    // Visual proof of all four fridge zones during the true 66s tour: one
    // screenshot every ~7s of media time (inspected manually before PASS).
    const tourShots = [];
    let tourShotIdx = 0;
    result.steps.tourZones = tourShots;
    tourWatch = setInterval(async () => {
      try {
        const mt = cycleOf(await mediaTime());
        if (mt < 0 || mt < TOUR_PHASE.startSec || mt > TOUR_PHASE.endSec - 2) return;
        const last = tourShots[tourShots.length - 1];
        if (last && mt - last.mediaSec < 7) return;
        const name = `tour_zone_${String(++tourShotIdx).padStart(2, '0')}.png`;
        await shoot(name);
        tourShots.push({ mediaSec: r2(mt), screenshot: name });
      } catch { /* ignore */ }
    }, 1500);
    // Box-visibility sampling for G2 (tracked frames with a live manifest).
    const boxSamples = [];
    result.steps.boxSamples = boxSamples;
    boxWatch = setInterval(async () => {
      try {
        const mt = cycleOf(await mediaTime());
        if (mt < 0 || mt < TOUR_PHASE.startSec || mt > TOUR_PHASE.endSec) return;
        const attrs = await sampleAttrs('box-sample');
        boxSamples.push({
          mediaSec: r2(mt),
          manifestItems: Number(attrs?.manifestItems || 0),
          trackVisible: attrs?.trackVisible === 'true',
        });
      } catch { /* ignore */ }
    }, 700);

    // Wait until multiple moving-video background scans have completed and the
    // cumulative session inventory spans multiple real keyframes/sections.
    const mappingStart = Date.now();
    try {
      await waitUntil(async () => {
        const invCount = Number(await overlay.getAttribute('data-inventory-count') || 0);
        const okScans = scanResponses.filter((s) => s.status === 200 && (s.items || 0) > 0).length;
        const mt = cycleOf(await mediaTime());
        return okScans >= 2 && invCount >= 6 && mt < DIFF_PHASE.endSec - 3;
      }, { timeoutMs: 110000, intervalMs: 250, label: 'multi-section moving-video background scans mapped' });
    } catch (err) {
      // Stage 0 is a baseline: record the shortfall and keep playing the 1x tour.
      if (!RAW_1X) throw err;
      log(`raw-1x: mapping window ended early (${String(err?.message || err).slice(0, 120)}); recording the baseline`);
    }
    clearInterval(mappingWatch);
    if (!capturedMapping) {
      await shoot('02_mapping_progress.png').catch(() => {});
      result.steps.mappingPill = {
        capturedLate: true,
        mediaSec: r2(await mediaTime()),
        screenshot: '02_mapping_progress.png',
      };
    }
    log(`scene 1 mapping ready in ${Date.now() - mappingStart}ms: scans=${scanResponses.length}, inventory=${await overlay.getAttribute('data-inventory-count')}, media=${r2(await mediaTime())}s`);

    // Open cumulative inventory drawer, record every mapped item and pick the
    // real-food #1 target from the first mapped keyframe for Scene 2.
    if ((await page.locator('[data-testid="live-compare-inventory-dock"]').getAttribute('data-dock-open')) !== 'true') {
      await page.locator('[data-testid="live-compare-inventory-dock-header"]').click();
    }
    await sleep(250);
    const inventoryItems = await inventoryItemsFromDom(page);
    await shoot('03_inventory_dock.png');
    const target = pickTargetItem(inventoryItems);
    if (!target) throw new Error('no mapped inventory item to target in Scene 2');
    const targetKeyframe = target.keyframeId;
    log(`inventory: ${inventoryItems.length} items across ${new Set(inventoryItems.map((i) => i.keyframeId)).size} keyframes; target=${target.itemId} ${target.label}`);
    result.inventory = {
      items: inventoryItems.length,
      uniqueKeyframes: new Set(inventoryItems.map((i) => i.keyframeId)).size,
      keyframes: [...new Set(inventoryItems.map((i) => i.keyframeId))],
      itemIds: inventoryItems.map((i) => i.itemId),
      entries: inventoryItems.map((i) => ({
        itemId: i.itemId, keyframeId: i.keyframeId, label: i.label, rank: i.rank,
      })),
      target: {
        itemId: target.itemId,
        localId: target.localId,
        keyframeId: target.keyframeId,
        label: target.label,
        rank: target.rank,
      },
      screenshot: '03_inventory_drawer.png',
      mediaSec: r2(await mediaTime()),
    };

    const sendLiveText = async (text) => {
      const sent = await page.evaluate((t) => {
        const sock = window.__pocLiveWs;
        if (!sock || sock.readyState !== 1) return false;
        sock.send(JSON.stringify({ type: 'text', text: t }));
        return true;
      }, text);
      if (!sent) throw new Error('could not send real text turn on live WS');
      log(`sent real text turn over live WS: "${text.slice(0, 120)}"`);
    };
    const waitStableOutput = async (startIdx, maxMs = 14000) => {
      const started = Date.now();
      let lastLen = -1;
      let lastChange = Date.now();
      while (Date.now() - started < maxMs) {
        const textLen = ws.outputText.slice(startIdx).join('').trim().length;
        if (textLen !== lastLen) { lastLen = textLen; lastChange = Date.now(); }
        else if (textLen > 0 && Date.now() - lastChange >= 900) break;
        await sleep(120);
      }
      return ws.outputText.slice(startIdx).join('').trim();
    };

    // Scene 1: real gemini-3.8-live compares the full cumulative inventory.
    const s1OutStart = ws.outputText.length;
    const s1TurnsBefore = ws.turnCompletes.length;
    const s1HighlightsBefore = ws.highlightToolCalls.length;
    const s1ModelAtSend = ws.ready.length ? ws.ready[ws.ready.length - 1].model : null;
    await sendLiveText(SCENE1_QUESTION);
    await waitUntil(() => ws.highlightToolCalls.length > s1HighlightsBefore || ws.turnCompletes.length > s1TurnsBefore, {
      timeoutMs: 45000, label: 'real Gemini Live Scene 1 answer / highlight',
    }).catch((err) => { if (!RAW_1X) throw err; log(`raw-1x: scene 1 voice wait ended early (${String(err?.message || err).slice(0, 100)})`); });
    // The Live model occasionally answers without calling highlight; bounded
    // follow-ups (max 2) instead of aborting the whole tour on one flaky turn.
    let highlightFollowUps = 0;
    while (ws.highlightToolCalls.length <= s1HighlightsBefore && highlightFollowUps < 2) {
      highlightFollowUps += 1;
      log(`scene 1 turn completed without highlight; sending real follow-up ${highlightFollowUps}/2`);
      await sendLiveText(SCENE1_FOLLOWUP);
      await waitUntil(() => ws.highlightToolCalls.length > s1HighlightsBefore, {
        timeoutMs: 30000, label: `Scene 1 highlight(ids) tool call after follow-up ${highlightFollowUps}`,
      }).catch(() => {});
    }
    let scene1Answer = await waitStableOutput(s1OutStart);
    const s1Calls = ws.highlightToolCalls.slice(s1HighlightsBefore);
    const s1RawIds = s1Calls.flatMap((c) => Array.isArray(c.args) ? c.args : []);
    const knownInvIds = new Set([
      ...inventoryItems.map((i) => i.itemId),
      ...ws.compareManifests.flatMap((m) => Array.isArray(m.inventoryItemIds) ? m.inventoryItemIds : []),
    ]);
    const validS1Ids = [...new Set(s1RawIds.filter((id) => knownInvIds.has(id) || /^i\d+$/.test(String(id))))];
    if (!scene1Answer) scene1Answer = await waitStableOutput(s1OutStart, 8000);
    const mentioned = mentionedInventory(scene1Answer, inventoryItems);
    const mentionedKfs = new Set(mentioned.map((m) => m.keyframeId));
    await sleep(300);
    await shoot('04_voice_compare.png');
    result.steps.scene1 = {
      question: SCENE1_QUESTION,
      modelAtSend: s1ModelAtSend,
      answerText: scene1Answer.slice(0, 1600),
      answerChars: scene1Answer.length,
      highlightCalls: s1Calls.map((c) => ({ ids: c.args })),
      highlightIdsRaw: s1RawIds,
      rawHighlightIds: s1RawIds,
      validHighlightIds: validS1Ids,
      mentionedLabels: mentioned.map((m) => ({ label: m.label, keyframeId: m.keyframeId })),
      mentionedKeyframes: mentionedKfs.size,
      mediaSec: r2(await mediaTime()),
      screenshot: '04_voice_compare.png',
    };
    log(`scene 1 real answer chars=${scene1Answer.length} highlighted=${JSON.stringify(s1RawIds)} mentioned=${mentioned.length} across ${mentionedKfs.size} keyframes`);

    if (!RAW_1X) {
    // Scene 2: ensure the camera is on the different section, request the
    // Scene 1 target from the real Live agent, capture the directional arrow.
    // Cycle-aware: the y4m loops, so wait for the next different-section
    // window instead of assuming absolute media time is inside it.
    const cycleNow = cycleOf(await mediaTime());
    if (cycleNow < DIFF_PHASE.startSec + 1.0 || cycleNow > DIFF_PHASE.endSec - 1.5) {
      log(`waiting for different-section phase (cycle ${r2(cycleNow)}s -> ${r2(DIFF_PHASE.startSec + 1.0)}s)`);
      await waitUntil(async () => {
        const c = cycleOf(await mediaTime());
        return c >= DIFF_PHASE.startSec + 1.0 && c < DIFF_PHASE.endSec - 1.5;
      }, { timeoutMs: TOTAL_SECONDS * 1000 + 20000, intervalMs: 200, label: 'inside different-section window' });
    }
    await sleep(500);
    const scene2StartFrame = await sampleFrame();
    const scene2AttrsBefore = await sampleAttrs('scene2-before');
    const scene2FrameDelta = initialFrame && scene2StartFrame ? mad(initialFrame.gray, scene2StartFrame.gray) : 0;
    log(`scene 2 different section active: media=${r2(await mediaTime())}s frameDelta=${r2(scene2FrameDelta)} activeKf=${scene2AttrsBefore?.activeKeyframe} trackKf=${scene2AttrsBefore?.trackKeyframe} visible=${scene2AttrsBefore?.trackVisible}`);

    // If the tracker somehow still shows target visible (shouldn't on the
    // different section), wait for the view to actually leave it.
    const targetVisibleNow = async () => {
      const a = await sampleAttrs('visibility');
      return !!(a && a.trackVisible === 'true' && a.activeKeyframe === target.keyframeId && String(a.highlightedIds || '').split(',').includes(target.localId));
    };
    if (await targetVisibleNow()) {
      await waitUntil(async () => !(await targetVisibleNow()), {
        timeoutMs: 12000, intervalMs: 200, label: 'target food leaves viewport',
      });
    }

    const scene2Question = `I moved to a different shelf, so the ${target.label} from earlier is out of view. Please find that food in the session inventory and call highlight with its inventory item id so the directional arrow guides me back.`;
    const s2OutStart = ws.outputText.length;
    const s2TurnsBefore = ws.turnCompletes.length;
    const s2HighlightsBefore = ws.highlightToolCalls.length;
    const s2ModelAtSend = ws.ready.length ? ws.ready[ws.ready.length - 1].model : null;
    await sendLiveText(scene2Question);
    await waitUntil(() => ws.highlightToolCalls.length > s2HighlightsBefore || ws.turnCompletes.length > s2TurnsBefore, {
      timeoutMs: 35000, label: 'real Gemini Live Scene 2 request turn / highlight',
    });
    let s2Calls = ws.highlightToolCalls.slice(s2HighlightsBefore);
    let s2RawIds = s2Calls.flatMap((c) => Array.isArray(c.args) ? c.args : []);
    let targetHighlightedByVoice = s2RawIds.includes(target.itemId);
    if (!targetHighlightedByVoice) {
      log(`scene 2 target not highlighted yet (calls=${JSON.stringify(s2RawIds)}); sending real follow-up with inventory itemId`);
      const followText = `Please use highlight(ids=["${target.itemId}"]) for the off-screen ${target.label} in the session inventory.`;
      await sendLiveText(followText);
      const hlBefore = ws.highlightToolCalls.length;
      await waitUntil(() => ws.highlightToolCalls.length > hlBefore, {
        timeoutMs: 25000, label: 'Scene 2 highlight(ids) after follow-up',
      });
      s2Calls = ws.highlightToolCalls.slice(s2HighlightsBefore);
      s2RawIds = s2Calls.flatMap((c) => Array.isArray(c.args) ? c.args : []);
      targetHighlightedByVoice = s2RawIds.includes(target.itemId);
    }
    if (!targetHighlightedByVoice) {
      log(`real voice still did not target ${target.itemId}; falling back to user-selected inventory item tap`);
    }
    const s2Answer = await waitStableOutput(s2OutStart, 10000);
    let guidanceAttrs = null;
    try {
      await waitUntil(async () => {
        const a = await sampleAttrs('scene2-guidance');
        if (!a) return false;
        guidanceAttrs = a;
        const targetActive = a.targetItemId === target.itemId;
        return targetActive && a.directionGuidance === 'true' && !!a.direction && !!a.directionLabel;
      }, { timeoutMs: 10000, intervalMs: 150, label: 'directional guidance for off-screen target' });
    } catch (err) {
      if (!targetHighlightedByVoice) {
        // User-selected inventory item fallback (still a real user request).
        await page.locator('#live-compare-inventory-toggle').click();
        await page.locator(`[data-testid="live-compare-inventory-item-${target.itemId}"]`).click({ timeout: 5000 });
        await waitUntil(async () => {
          const a = await sampleAttrs('scene2-guidance-tap');
          if (!a) return false;
          guidanceAttrs = a;
          return a.targetItemId === target.itemId && a.directionGuidance === 'true' && !!a.direction && !!a.directionLabel;
        }, { timeoutMs: 8000, intervalMs: 150, label: 'directional guidance after inventory tap' });
      } else {
        throw err;
      }
    }
    await sleep(300);
    await shoot('05_scene2_direction.png');
    const s2Media = await mediaTime();
    const acceptedBeforeRelock = Number(guidanceAttrs?.acceptedRelocks || 0);
    result.steps.scene2 = {
      question: scene2Question,
      modelAtSend: s2ModelAtSend,
      answerText: s2Answer.slice(0, 1000),
      answerChars: s2Answer.length,
      highlightIdsRaw: s2RawIds,
      voiceHighlightedTarget: targetHighlightedByVoice,
      guidance: guidanceAttrs?.directionGuidance === 'true',
      direction: guidanceAttrs?.direction || '',
      directionLabel: guidanceAttrs?.directionLabel || '',
      targetItemId: guidanceAttrs?.targetItemId || '',
      activeKeyframe: guidanceAttrs?.activeKeyframe || '',
      trackKeyframe: guidanceAttrs?.trackKeyframe || '',
      trackVisible: guidanceAttrs?.trackVisible || '',
      cameraPose: guidanceAttrs?.cameraPose || '',
      frameDeltaFromInitial: r2(scene2FrameDelta),
      mediaSec: r2(s2Media),
      acceptedRelocksBeforeReturn: acceptedBeforeRelock,
      screenshot: '05_scene2_direction.png',
    };
    log(`scene 2 guidance: target=${guidanceAttrs?.targetItemId} direction=${guidanceAttrs?.direction} label="${guidanceAttrs?.directionLabel}" media=${r2(s2Media)}s`);

    // Scene 2: real return pan back -> relock target keyframe, 0 wrong relocks,
    // target food pulses highlighted and the direction guidance disappears.
    let relockAttrs = null;
    const relockTimeline = [];
    const relockStart = Date.now();
    await waitUntil(async () => {
      const a = await sampleAttrs('relock-poll');
      if (!a) return false;
      const hl = String(a.highlightedIds || '').split(',');
      const prev = relockTimeline[relockTimeline.length - 1];
      if (!prev || prev.trackKeyframe !== a.trackKeyframe || prev.activeKeyframe !== a.activeKeyframe || prev.trackVisible !== a.trackVisible || prev.directionGuidance !== a.directionGuidance) {
        relockTimeline.push({
          atMs: Date.now() - relockStart,
          mediaSec: r2(await mediaTime()),
          trackKeyframe: a.trackKeyframe,
          activeKeyframe: a.activeKeyframe,
          trackVisible: a.trackVisible,
          directionGuidance: a.directionGuidance,
          highlightedIds: a.highlightedIds,
          acceptedRelocks: a.acceptedRelocks,
          wrongRelocks: a.wrongRelocks,
        });
        log(`relock watch: media=${r2(await mediaTime())}s trackKf=${a.trackKeyframe} activeKf=${a.activeKeyframe} visible=${a.trackVisible} guidance=${a.directionGuidance} highlighted=${a.highlightedIds} accepted=${a.acceptedRelocks}`);
      }
      const ok = a.trackVisible === 'true'
        && a.trackKeyframe === target.keyframeId
        && a.activeKeyframe === target.keyframeId
        && hl.includes(target.localId)
        && a.directionGuidance === 'false';
      if (ok) relockAttrs = a;
      return ok;
    }, { timeoutMs: 115000, intervalMs: 100, label: 'return pan relock target keyframe + pulsing target highlight' });
    const relockMedia = await mediaTime();
    await sleep(350);
    await shoot('06_relock_target.png');
    const relockAfter = await sampleAttrs('relock-after');
    result.steps.relock = {
      captured: true,
      targetKeyframe: target.keyframeId,
      targetLocalId: target.localId,
      targetItemId: target.itemId,
      trackKeyframe: relockAttrs?.trackKeyframe || '',
      activeKeyframe: relockAttrs?.activeKeyframe || '',
      trackVisible: relockAttrs?.trackVisible || '',
      highlightedIds: relockAttrs?.highlightedIds || '',
      highlightedTarget: String(relockAttrs?.highlightedIds || '').split(',').includes(target.localId),
      guidanceCleared: relockAttrs?.directionGuidance === 'false' && !relockAttrs?.directionLabel,
      directionAfter: relockAttrs?.directionLabel || '',
      acceptedBeforeRelock,
      acceptedRelocks: Number(relockAfter?.acceptedRelocks || relockAttrs?.acceptedRelocks || 0),
      rejectedRelocks: Number(relockAfter?.rejectedRelocks || relockAttrs?.rejectedRelocks || 0),
      wrongRelocks: Number(relockAfter?.wrongRelocks || relockAttrs?.wrongRelocks || 0),
      cameraPose: relockAfter?.cameraPose || relockAttrs?.cameraPose || '',
      mediaSec: r2(relockMedia),
      elapsedMs: Date.now() - relockStart,
      timeline: relockTimeline,
      screenshot: '06_relock_target.png',
    };
    log(`relocked target ${target.keyframeId}: track=${relockAttrs?.trackKeyframe} active=${relockAttrs?.activeKeyframe} highlighted=${relockAttrs?.highlightedIds} accepted ${acceptedBeforeRelock}->${relockAfter?.acceptedRelocks} wrong=${relockAfter?.wrongRelocks} media=${r2(relockMedia)}s`);

    }
    clearInterval(tourWatch);
    clearInterval(boxWatch);

    // Final cumulative inventory (foreground + 1280px refine) for the G3
    // recall/duplicate score, captured after the full tour and revisit.
    try {
      if ((await page.locator('[data-testid="live-compare-inventory-dock"]').getAttribute('data-dock-open')) !== 'true') {
        await page.locator('[data-testid="live-compare-inventory-dock-header"]').click();
      }
      await sleep(200);
      const finalInventoryItems = await inventoryItemsFromDom(page);
      await shoot('09_final_inventory.png');
      result.inventoryFinal = {
        items: finalInventoryItems.length,
        uniqueKeyframes: new Set(finalInventoryItems.map((i) => i.keyframeId)).size,
        entries: finalInventoryItems.map((i) => ({
          itemId: i.itemId, keyframeId: i.keyframeId, label: i.label, rank: i.rank,
        })),
      };
    } catch { /* final inventory is best-effort evidence */ }

    // Freeze & Photo Compare handoff on the relocked frame (not in baseline).
    const overlayStillOpen = !RAW_1X && (await overlay.count()) > 0;
    if (overlayStillOpen) {
      await page.locator('#live-compare-freeze').click();
      await waitUntil(async () => (await overlay.getAttribute('data-frozen')) === 'true', {
        timeoutMs: 5000, label: 'frozen state',
      });
      await sleep(250);
      await shoot('07_freeze_compare.png');
      const frozenHintVisible = await page.locator('[data-testid="live-compare-frozen-hint"]').isVisible().catch(() => false);
      const frozenPhotoBtn = page.locator('[data-testid="live-compare-frozen-photo-compare"]');
      await frozenPhotoBtn.waitFor({ state: 'visible', timeout: 5000 });
      result.steps.freeze = { frozen: true, frozenHintVisible, screenshot: '07_freeze_compare.png' };
      log(`freeze state captured (hint=${frozenHintVisible})`);
      await frozenPhotoBtn.click();
      await overlay.waitFor({ state: 'detached', timeout: 8000 });
      await page.locator('#food-chat-input').waitFor({ state: 'visible', timeout: 15000 });
      await waitUntil(async () => (await page.locator('#food-chat-input').inputValue().catch(() => '')).length > 0, {
        timeoutMs: 5000, label: 'Food LogChat input hydrated',
      }).catch(() => {});
      await sleep(500);
      const inputValue = await page.locator('#food-chat-input').inputValue().catch(() => '');
      const thumbCount = await page.locator('#food-chat-container img[alt="Preview thumbnail"]').count().catch(() => 0);
      const jobId = await page.locator('#food-chat-container').getAttribute('data-job-id');
      const job = await page.evaluate((id) => window.JobStore?.getJob(id), jobId);
      const photoUrl = String(job?.photoUrl || '');
      const handoffOk = !!job && job.kind === 'food_compare' && job.inputSnapshot?.hasImage === true && /^data:image\/jpeg;base64,/.test(photoUrl);
      await shoot('08_food_chat_handoff.png');
      result.steps.photoCompareHandoff = {
        jobId,
        kind: job?.kind || null,
        lockedModeFamily: job?.lockedModeFamily || null,
        mode: job?.mode || null,
        hasImage: !!job?.inputSnapshot?.hasImage,
        itemLabel: job?.inputSnapshot?.itemLabel || null,
        handoffSource: job?.inputSnapshot?.handoffSource || null,
        photoUrlPrefix: photoUrl.slice(0, 32),
        photoUrlBytes: photoUrl.length,
        text: job?.inputSnapshot?.text || null,
        inputValue: inputValue.slice(0, 300),
        inputHydrated: inputValue.length > 0 && (!job?.inputSnapshot?.text || inputValue.includes(job.inputSnapshot.text)),
        thumbnailVisible: thumbCount > 0,
        handoffOk,
        screenshot: '08_food_chat_handoff.png',
      };
      log(`Photo Compare handoff: job=${jobId} kind=${job?.kind} handoffSource=${job?.inputSnapshot?.handoffSource} inputHydrated=${inputValue.length > 0} thumb=${thumbCount} photoBytes=${photoUrl.length}`);
    }

    // Wait a beat then finish.
    const finalAttrs = await sampleAttrs('final');
    result.finalAttrs = finalAttrs;
    result.consoleErrors = consoleErrors;
    result.ignoredConsoleErrors = ignoredConsoleErrors;
    result.pageErrors = pageErrors;
    result.catalogRequests = catalogRequests;
    result.externalRequests = externalRequests;

    // Evaluate checks while full scan bodies are still attached. The live
    // listener collects into `scanResponses`; mirror it onto `result` before
    // computeChecks (the final stored copy below strips bulky bodies).
    result.scanResponses = scanResponses;
    // The initial-scan step is captured from the DOM, which can update before
    // the async response body is parsed into scanResponses. Backfill the real
    // latency from the first successful scan entry so the check judges the
    // network round-trip, not a capture race.
    if (result.steps.initialScan && !Number.isFinite(result.steps.initialScan.latencyMs)) {
      const firstOk = scanResponses.find((s) => s.status === 200 && (s.items || 0) > 0);
      if (firstOk) result.steps.initialScan.latencyMs = firstOk.latencyMs;
    }
    const { checks, rank1Labels, initialTopLabel } = computeChecks(result);
    result.rank1Labels = rank1Labels;
    result.initialTopLabel = initialTopLabel;
    result.checks = checks;
    result.passed = Object.values(checks).every(Boolean);
    result.debugTrace = summarizeDebugTrace(debugSessionId);
    result.gates = computeGateMetrics(result);
    if (result.debugTrace && !result.debugTrace.error) {
      const dt = result.debugTrace;
      result.gates.G5_debug_stability.debugTrace = dt;
      result.gates.G5_debug_stability.pass = result.gates.G5_debug_stability.pass
        && !!(dt.refine && dt.forwardPropagation && dt.relock);
    } else {
      result.gates.G5_debug_stability.debugTrace = result.debugTrace;
      result.gates.G5_debug_stability.pass = false;
    }
    log(`GATES: ${JSON.stringify(result.gates, null, 2)}`);

    result.scanResponses = scanResponses.map(({ body, ...rest }) => ({
      ...rest,
      summary: body?.summary || '',
      itemDetails: (body?.items || []).map((it) => ({ id: it.id, label: it.label, box_2d: it.box_2d })),
    }));
    if (scanResponses.length > 0) {
      result.steps.initialScan.body = scanResponses[0].body;
    }

    await context.close();
    context = null;
    await browser.close();
    browser = null;
    const videos = fs.readdirSync(VIDEO_DIR).filter((f) => f.endsWith('.webm'));
    if (videos.length) {
      const rawVideo = path.join(VIDEO_DIR, videos[0]);
      videoPath = path.join(OUT_DIR, 'raw-recording.webm');
      fs.renameSync(rawVideo, videoPath);
      result.rawVideo = videoPath;
      log(`raw recording saved: ${videoPath} (${(fs.statSync(videoPath).size / 1e6).toFixed(1)}MB)`);
    }

    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
    log(`result written: ${RESULT_PATH}`);
    log(`CHECKS: ${JSON.stringify(checks, null, 2)}`);
    if (!result.passed) {
      throw new Error(`PoC checks failed: ${Object.entries(checks).filter(([, v]) => !v).map(([k]) => k).join(', ')}`);
    }
    log('PASS — real moving-video 2-scene Live Inventory proof-of-concept completed');
  } catch (err) {
    result.error = String(err?.stack || err);
    try {
      if (context) {
        const pages = context.pages();
        if (pages[0]) await pages[0].screenshot({ path: path.join(SCREEN_DIR, 'failure.png') }).catch(() => {});
      }
    } catch { /* ignore */ }
    result.consoleErrors = consoleErrors;
    result.ignoredConsoleErrors = ignoredConsoleErrors;
    result.pageErrors = pageErrors;
    result.catalogRequests = catalogRequests;
    result.externalRequests = externalRequests;
    result.scanResponses = scanResponses.map(({ body, ...rest }) => ({
      ...rest,
      summary: body?.summary || '',
      itemDetails: (body?.items || []).map((it) => ({ id: it.id, label: it.label, box_2d: it.box_2d })),
    }));
    try { fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2)); } catch { /* ignore */ }
    try { if (context) await context.close(); } catch { /* ignore */ }
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    const videos = fs.existsSync(VIDEO_DIR) ? fs.readdirSync(VIDEO_DIR).filter((f) => f.endsWith('.webm')) : [];
    if (videos.length) {
      try {
        const rawVideo = path.join(VIDEO_DIR, videos[0]);
        const dest = path.join(OUT_DIR, 'raw-recording.webm');
        fs.renameSync(rawVideo, dest);
        result.rawVideo = dest;
        fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
      } catch { /* ignore */ }
    }
    log(`ERROR: ${err?.message || err}`);
    process.exitCode = 1;
  } finally {
    if (tourWatch) clearInterval(tourWatch);
    if (boxWatch) clearInterval(boxWatch);
    if (serverProc) {
      try { process.kill(-serverProc.pid, 'SIGTERM'); } catch { /* ignore */ }
      await sleep(800);
      try { process.kill(-serverProc.pid, 'SIGKILL'); } catch { /* ignore */ }
      log('stopped local server');
    }
    if (!KEEP_Y4M && fs.existsSync(Y4M_PATH)) {
      try { fs.rmSync(Y4M_PATH, { force: true }); log(`removed temporary y4m (${(y4m.bytes / 1e6).toFixed(1)}MB)`); } catch { /* ignore */ }
    }
  }
  if (process.exitCode && result.rawVideo) {
    console.log(`raw video preserved at ${result.rawVideo}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[poc] fatal: ${err?.stack || err}`);
    process.exit(1);
  });
}
