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
  'Compare the foods mapped across my sections and tell me briefly which real food is the healthiest #1 choice for me. In this same turn call highlight(ids=[...]) with the exact inventory itemIds of the foods you compare (two or more foods from different keyframes).';
const SCENE1_FOLLOWUP =
  'You did not call the highlight tool. Call highlight(ids=[...]) now with the exact inventory itemIds of at least two foods from different keyframes that you compared, then confirm briefly. Do not reply without calling the tool.';
const SCENE2_FALLBACK_PREFIX =
  'Use highlight(ids=[ID]) for that off-screen inventory item.';

const WIDTH = 576;
const HEIGHT = 1024;
const FPS = 10;
const SCENE1_DURATION = 33.2;
const SCENE2_DURATION = 33.2;
const TOTAL_SECONDS = SCENE1_DURATION + SCENE2_DURATION;
// Chromium's fake camera starts consuming the y4m when the overlay opens the
// camera stream, and the initial Pass 1 + Pass 2 scan can take 30-50s on the
// free Gemini tier. A long static pre-roll from a sharp golden freezer-shelf
// frame (kf05) absorbs all harness startup + the initial scan: because
// background scans only fire on pose displacement, the static pre-roll triggers
// no extra scans (no quota burn), the camera is settled and the initial scan is
// complete before Scene 1 starts, and both 33.2s scenes then play continuously
// in real time. kf05 is not one of the Scene 2 return targets (kf01/kf02), so
// the pre-roll tracker keyframe cannot duplicate a relock target image. Scene
// time is always measured relative to the end of the pre-roll (`mediaTime()`
// and the fetch tee subtract PRE_ROLL_SEC).
//
// Capture runs at 10fps: the headless software renderer cannot keep up with a
// 30fps 576x1024 fake-camera stream while drawing the overlay, so Chrome
// backpressured the stream and the displayed frame lagged wallclock
// `video.currentTime` by ~15s over the pre-roll. At 10fps (the overlay's own
// tracking cadence) the fake camera keeps realtime and mediaTime()/seek windows
// line up with the displayed frames.
// The initial Pass 1 scan streams its items in ~10s; Pass 2 enrichment must
// not block the harness (see the 4s tee wait below). 60s absorbs startup +
// the initial scan + tracker lock + the real Check 4 on-screen highlight
// warm-up before Scene 1, while keeping the real gemini-3.8-live Scene 2 tool
// call inside its healthy window (~90s after WS open).
const PRE_ROLL_SEC = 90;
const SCENE1_CLIP = path.join(CACHE_DIR, 'scene1_full_inventory.mp4');
const SCENE2_CLIP = path.join(CACHE_DIR, 'scene2_offscreen_finder.mp4');

// Two-scene speed benchmark timeline (source cached video is split at 33.2s):
//   Scene 1 (0.0-33.2s): first half moving multi-section mapping
//     (fridge door/top shelf/buns/cans -> freezer fish/red bag).
//   Scene 2 (33.2-66.4s): second half pans across off-screen sections
//     (white lid/green/shrimp/empty panels) then returns to the mapped fridge
//     door/top shelf target; target highlight / arrow / relock measured here.
const DIFF_PHASE = { startSec: SCENE1_DURATION, endSec: SCENE1_DURATION + 27.6 };
const RETURN_PHASE = { startSec: SCENE1_DURATION + 27.0, endSec: TOTAL_SECONDS };
const REVISIT_WINDOWS = {
  kf01: { start: 60.2, end: 63.8 },
  kf02: { start: 64.1, end: 66.4 },
};
const EMPTY_WINDOWS = [
  { start: 52.3, end: 53.3, section: 'empty_panel' },
  { start: 57.05, end: 57.55, section: 'empty_door_bin' },
];

// Keyframe recall groups shared with scripts/bench-live-compare-m0b.mjs.
const KEYFRAME_EXPECTATIONS = {
  kf01: { groups: [['olive'], ['feta', 'cheese'], ['salami', 'chorizo', 'sausage', 'meat'], ['dip', 'hummus', 'pesto', 'tzatziki']] },
  kf02: { groups: [['olive'], ['jam', 'honey', 'mustard', 'sauce', 'pesto', 'tahini', 'spread'], ['mayonnaise', 'mayo', 'dressing', 'sauce'], ['bottle', 'oil', 'vinegar', 'soy', 'juice']] },
  kf03: { groups: [['bun', 'bread', 'cake', 'pastry'], ['container', 'tub', 'butter', 'margarine', 'spread'], ['bag', 'salad', 'vegetable', 'lettuce', 'greens']] },
  kf04: { groups: [['can', 'soda', 'cola', 'drink', 'energy']] },
  kf05: { groups: [['fish', 'salmon', 'fillet', 'chicken', 'meat'], ['pack', 'bag', 'wrap', 'dumpling', 'frozen', 'fillet']] },
  kf06: { groups: [['fries', 'potato', 'chips', 'frozen', 'vegetable', 'mix', 'bag']] },
  kf07: { groups: [], nearEmpty: true, maxItems: 2 },
  kf08: { groups: [['pea', 'bean', 'broccoli', 'cauliflower', 'vegetable', 'spinach', 'green', 'mixed']] },
  kf09: { groups: [['shrimp', 'prawn', 'seafood'], ['meat', 'beef', 'pork', 'chicken', 'steak', 'ribs']] },
  kf10: { groups: [], empty: true, maxItems: 0 },
  kf11: { groups: [], empty: true, maxItems: 0 },
  kf12: { groups: [['olive'], ['jam', 'honey', 'mustard', 'sauce', 'pesto', 'tahini', 'spread'], ['mayonnaise', 'mayo', 'dressing', 'sauce'], ['bottle', 'oil', 'vinegar', 'soy', 'juice']] },
};
const REVISIT_GROUPS = {
  kf01: KEYFRAME_EXPECTATIONS.kf01.groups,
  kf02: KEYFRAME_EXPECTATIONS.kf02.groups,
};
const NON_FOOD_RE = /(?:^|\b)(?:kettle|bouilloire|water pitcher|pitcher|carafe|jug|fridge|refrigerator|shelf|door|drawer|panel|appliance|bin|wall|\u00e9tag\u00e8re|porte)(?:\b|$)/i;

function loadCachedManifest() {
  try {
    return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'manifest.json'), 'utf8'));
  } catch {
    return { timeline: [], keyframes: [] };
  }
}
const CACHED_MANIFEST = loadCachedManifest();

function timelineSpanAt(mediaSec, opts = {}) {
  const t = Number(mediaSec);
  if (!Number.isFinite(t)) return null;
  const spans = CACHED_MANIFEST.timeline || [];
  const exact = spans.find((sp) => t >= sp.start && t < sp.end);
  if (exact) return exact;
  // Transition pans between mapped shelf spans: a scan requested just before
  // a shelf span starts (e.g. media 20.75s for freezer_fish 21.2-25.2s, whose
  // labels are already frozen fish) should attribute to the nearest span, not
  // the stale shelf five seconds earlier. Empty transition scans further than
  // 6s from any span stay 'unknown'.
  if (opts.preferPrevious && t > 0) {
    let best = null;
    let bestDist = Infinity;
    for (const sp of spans) {
      const dist = t < sp.start ? sp.start - t : t - sp.end;
      if (dist < bestDist) {
        bestDist = dist;
        best = sp;
      }
    }
    if (best && bestDist <= 6) return best;
  }
  return null;
}

function tokens(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length > 1);
}
function groupFoundInLabels(labels, keywords) {
  const toks = labels.flatMap((l) => tokens(l));
  // Reverse containment is only meaningful for real word stems: short tokens
  // like "in" must never match inside "tahini"/"dressing"/"vinegar".
  return keywords.some((kw) => toks.some((tok) => (
    tok === kw
    || (tok.length >= 4 && tok.includes(kw))
    || (kw.length >= 4 && tok.length >= 3 && kw.includes(tok))
  )));
}

// A media-time span can legitimately show two shelves (the manifest marks
// both in `allowed`): e.g. the 12.2-13s bail-back span covers the bun
// containers AND the cans the camera just left. Capture latency means a scan
// requested in that span may actually be of the neighbouring shelf, so pick
// the allowed keyframe whose expected groups best match the labels we got.
// Ties keep the span's primary keyframe.
function scanKeyframeForSpan(span, labels) {
  const base = span?.keyframe || 'unknown';
  const allowed = Array.isArray(span?.allowed) ? span.allowed.filter(Boolean) : [];
  if (allowed.length < 2 || !Array.isArray(labels) || labels.length === 0) return base;
  const score = (kf) => {
    const exp = KEYFRAME_EXPECTATIONS[kf];
    if (!exp || !Array.isArray(exp.groups) || exp.groups.length === 0) return 0;
    const found = exp.groups.filter((g) => groupFoundInLabels(labels, g)).length;
    return found / exp.groups.length;
  };
  let best = base;
  let bestScore = score(base);
  for (const kf of new Set([base, ...allowed])) {
    const s = score(kf);
    if (s > bestScore + 1e-9) { bestScore = s; best = kf; }
  }
  return best;
}

function median(values) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : Math.round(((xs[mid - 1] + xs[mid]) / 2) * 10) / 10;
}

function round1(v) {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
}

function normalizeFoodLabel(label) {
  return String(label || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function isNonFoodLabel(label) {
  if (/food\s+(?:items?|products?)\s+in\s+drawer/i.test(String(label || ''))) return false;
  return NON_FOOD_RE.test(label);
}

function isInsideEmptyWindow(mediaSec) {
  const t = Number(mediaSec);
  if (!Number.isFinite(t)) return null;
  return EMPTY_WINDOWS.find((w) => t >= w.start && t <= w.end) || null;
}

function streamScanInfo(scan) {
  const events = Array.isArray(scan?.events) ? scan.events : [];
  const itemEvents = events.filter((e) => e && e.type === 'item' && e.item);
  const p1 = events.find((e) => e && e.type === 'pass1_complete');
  const p2 = events.find((e) => e && e.type === 'pass2_complete');
  const errorEv = events.find((e) => e && e.type === 'error');
  const p1ManifestItems = Array.isArray(p1?.manifest?.items) ? p1.manifest.items : [];
  const p2ManifestItems = Array.isArray(p2?.manifest?.items) ? p2.manifest.items : [];
  const pass1Items = p1ManifestItems.length ? p1ManifestItems : itemEvents.map((e) => e.item);
  const finalItems = p2ManifestItems.length ? p2ManifestItems : pass1Items;
  const itemLabelById = (items = finalItems) => {
    const out = {};
    for (const it of items) if (it && it.id) out[String(it.id)] = String(it.label || '');
    return out;
  };
  const ranked = Array.isArray(p2?.manifest?.ranked) && p2.manifest.ranked.length
    ? p2.manifest.ranked
    : (Array.isArray(p1?.manifest?.ranked) ? p1.manifest.ranked : []);
  const labelById = itemLabelById();
  const rank1 = ranked.find((r) => Number(r?.rank) === 1) || null;
  const ttfiCandidate = itemEvents.length ? Number(itemEvents[0].tMs) : (Number(p1?.meta?.ttfiMs) || null);
  const p1Candidate = p1 ? Number(p1.tMs) : (Number(p1?.meta?.pass1Ms) || null);
  const p2Candidate = p2 ? Number(p2.tMs) : (Number(p2?.meta?.pass2Ms) || null);
  return {
    startedAtEpoch: Number(scan?.startedAtEpoch) || null,
    mediaSecAtRequest: Number.isFinite(Number(scan?.mediaSecAtRequest)) ? Number(scan.mediaSecAtRequest) : -1,
    ndjson: Boolean(scan?.ndjson),
    done: Boolean(scan?.done),
    doneAtMs: round1(Number(scan?.doneAtMs)),
    eventTypes: events.map((e) => e?.type).filter(Boolean),
    itemEventCount: itemEvents.length,
    pass1EventPresent: Boolean(p1),
    pass2EventPresent: Boolean(p2),
    ttfiMs: Number.isFinite(ttfiCandidate) ? round1(ttfiCandidate) : null,
    pass1Ms: Number.isFinite(p1Candidate) ? round1(p1Candidate) : null,
    pass2Ms: Number.isFinite(p2Candidate) ? round1(p2Candidate) : null,
    pass1Labels: pass1Items.map((it) => String(it?.label || '')).filter(Boolean),
    labels: finalItems.map((it) => String(it?.label || '')).filter(Boolean),
    itemCount: finalItems.length,
    rank1Label: rank1 ? (labelById[String(rank1.id)] || '') : '',
    rank1Level: rank1?.level || null,
    error: errorEv?.error || null,
  };
}

function summarizeStreamScenes(streamScans, timeline) {
  const infos = (Array.isArray(streamScans) ? streamScans : [])
    .filter((s) => s && Array.isArray(s.events))
    .map(streamScanInfo)
    .sort((a, b) => (a.startedAtEpoch || 0) - (b.startedAtEpoch || 0));
  const scene1 = infos.filter((s) => s.mediaSecAtRequest >= 0 && s.mediaSecAtRequest < SCENE1_DURATION);
  const scene2 = infos.filter((s) => s.mediaSecAtRequest >= SCENE1_DURATION && s.mediaSecAtRequest <= TOTAL_SECONDS + 1);
  const ttfis = scene1.map((s) => s.ttfiMs).filter((v) => Number.isFinite(v));
  const p1s = scene1.map((s) => s.pass1Ms).filter((v) => Number.isFinite(v));
  const p2s = scene1.map((s) => s.pass2Ms).filter((v) => Number.isFinite(v));

  const perSectionScanCount = {};
  const perSectionPass1Count = {};
  const labelsByKeyframe = {};
  const scansByKeyframe = {};
  const rank1Labels = [];
  let nonFoodCount = 0;
  const nonFoodLabels = [];
  let waterPitcherRank1Count = 0;

  for (const scan of scene1) {
    const span = timelineSpanAt(scan.mediaSecAtRequest, { preferPrevious: scan.itemCount > 0 });
    const section = span?.section || 'unknown';
    const kf = scanKeyframeForSpan(span, scan.labels);
    perSectionScanCount[section] = (perSectionScanCount[section] || 0) + 1;
    if (scan.pass1EventPresent) perSectionPass1Count[section] = (perSectionPass1Count[section] || 0) + 1;
    scansByKeyframe[kf] = (scansByKeyframe[kf] || 0) + 1;
    labelsByKeyframe[kf] = labelsByKeyframe[kf] || [];
    for (const label of scan.labels) {
      if (!labelsByKeyframe[kf].includes(label)) labelsByKeyframe[kf].push(label);
      if (isNonFoodLabel(label)) {
        nonFoodCount += 1;
        if (!nonFoodLabels.includes(label)) nonFoodLabels.push(label);
      }
    }
    if (scan.rank1Label) {
      rank1Labels.push(scan.rank1Label);
      if (WATER_RE.test(scan.rank1Label) || /pitcher/i.test(scan.rank1Label)) waterPitcherRank1Count += 1;
    }
  }

  const recall = { expectedGroups: 0, foundGroups: 0, perKeyframe: {} };
  for (const [kf, rawLabels] of Object.entries(labelsByKeyframe)) {
    if (kf === 'unknown') continue;
    const exp = KEYFRAME_EXPECTATIONS[kf];
    if (!exp || !Array.isArray(exp.groups) || exp.groups.length === 0) continue;
    const groups = exp.groups;
    const foundGroups = groups.map((g) => groupFoundInLabels(rawLabels, g));
    const found = foundGroups.filter(Boolean).length;
    recall.expectedGroups += groups.length;
    recall.foundGroups += found;
    recall.perKeyframe[kf] = {
      found,
      expected: groups.length,
      recall: groups.length ? Math.round((found / groups.length) * 100) / 100 : null,
      labels: rawLabels,
      groupsFound: groups.map((g, i) => ({ keywords: g, found: foundGroups[i] })),
      scans: scansByKeyframe[kf] || 0,
    };
  }
  const allScene1TimelineKfs = [...new Set((timeline || [])
    .filter((sp) => sp.start < SCENE1_DURATION)
    .map((sp) => sp.keyframe))];
  const scanScene2ByEmpty = scene2.map((s) => ({
    ...s,
    emptyWindow: isInsideEmptyWindow(s.mediaSecAtRequest)?.section || null,
  }));
  const emptyWindowScanDetails = scanScene2ByEmpty.filter((s) => s.emptyWindow);
  const emptyScanGhosts = emptyWindowScanDetails.filter((s) => s.itemCount > 0 || s.labels.length > 0).length;

  return {
    allScans: infos,
    scene1: {
      streamScans: scene1.length,
      ndjsonScans: scene1.filter((s) => s.ndjson).length,
      pass1CompleteCount: scene1.filter((s) => s.pass1EventPresent).length,
      pass2CompleteCount: scene1.filter((s) => s.pass2EventPresent).length,
      ttfiMs: ttfis.length ? ttfis[0] : null,
      ttfiMedianMs: median(ttfis),
      pass1CompleteMs: p1s.length ? p1s[0] : null,
      pass1CompleteMedianMs: median(p1s),
      pass2CompleteMs: p2s.length ? p2s[0] : null,
      pass2CompleteMedianMs: median(p2s),
      perSectionScanCount,
      perSectionPass1Count,
      sectionsScanned: Object.keys(perSectionScanCount).filter((k) => k !== 'unknown'),
      scansByKeyframe,
      labelsByKeyframe,
      uniqueLabelsSeen: [...new Set(scene1.flatMap((s) => s.labels))].length,
      recall: recall.expectedGroups ? Math.round((recall.foundGroups / recall.expectedGroups) * 100) / 100 : null,
      recallFoundGroups: recall.foundGroups,
      recallExpectedGroups: recall.expectedGroups,
      recallPerKeyframe: recall.perKeyframe,
      scene1TimelineKeyframes: allScene1TimelineKfs,
      nonFoodCount,
      nonFoodLabels,
      rank1Labels,
      waterPitcherRank1Count,
      errors: scene1.map((s) => s.error).filter(Boolean),
      scanDetails: scene1,
    },
    scene2: {
      streamScans: scene2.length,
      ndjsonScans: scene2.filter((s) => s.ndjson).length,
      pass1CompleteCount: scene2.filter((s) => s.pass1EventPresent).length,
      pass2CompleteCount: scene2.filter((s) => s.pass2EventPresent).length,
      emptyWindowScans: emptyWindowScanDetails.length,
      emptyScanGhosts,
      emptyWindowScanDetails,
      scanDetails: scene2,
    },
  };
}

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
// Hard upper bounds so a stalled scan/browser/server can never hang the run.
const STEP_TIMEOUT_MS = Math.max(2000, Number(arg('stepTimeoutMs', 40000)) || 40000);
const GLOBAL_TIMEOUT_MS = Math.max(30000, Number(arg('timeoutMs', 420000)) || 420000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withDeadline = (promise, ms, label) => {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
};

// Active resources for emergency cleanup (signals + global watchdog).
const activeRun = {
  serverProc: null,
  serverOutFd: null,
  browser: null,
  context: null,
  timers: [],
  result: null,
};
let emergencyStarted = false;

function killServerGroup(signal = 'SIGTERM') {
  const proc = activeRun.serverProc;
  if (!proc) return;
  try { process.kill(-proc.pid, signal); } catch { /* ignore */ }
  try { proc.kill(signal); } catch { /* ignore */ }
}

async function emergencyShutdown(code, reason) {
  if (emergencyStarted) return;
  emergencyStarted = true;
  try { log(`ABORT (${code}): ${reason}`); } catch { /* ignore */ }
  for (const t of activeRun.timers) {
    try { clearInterval(t); } catch { /* ignore */ }
    try { clearTimeout(t); } catch { /* ignore */ }
  }
  activeRun.timers = [];
  killServerGroup('SIGKILL');
  const closers = [];
  if (activeRun.context) closers.push(Promise.resolve().then(() => activeRun.context.close()).catch(() => {}));
  if (activeRun.browser) closers.push(Promise.resolve().then(() => activeRun.browser.close()).catch(() => {}));
  if (closers.length) {
    await Promise.race([Promise.allSettled(closers), sleep(3000)]);
  }
  if (activeRun.serverOutFd !== null) {
    try { fs.closeSync(activeRun.serverOutFd); } catch { /* ignore */ }
    activeRun.serverOutFd = null;
  }
  try { activeRun.result && (activeRun.result.error = `ABORT (${code}): ${reason}`); } catch { /* ignore */ }
  if (activeRun.result) {
    try { fs.writeFileSync(RESULT_PATH, JSON.stringify(activeRun.result, null, 2)); } catch { /* ignore */ }
  }
  process.exit(code);
}

for (const [sig, num] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
  process.on(sig, () => { emergencyShutdown(128 + num, `received ${sig}`); });
}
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

function splitScenes(clip) {
  if (fs.existsSync(SCENE1_CLIP) && fs.existsSync(SCENE2_CLIP)) return;
  log('splitting cached live_food_720p.mp4 into scene1_full_inventory.mp4 + scene2_offscreen_finder.mp4');
  for (const [outFile, ss] of [[SCENE1_CLIP, 0], [SCENE2_CLIP, SCENE1_DURATION]]) {
    const r = spawnSync('ffmpeg', [
      '-y', '-v', 'error', '-ss', String(ss), '-t', String(SCENE1_DURATION), '-i', clip,
      '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', outFile,
    ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`ffmpeg scene split failed (${outFile}): ${(r.stderr || r.stdout || '').slice(0, 400)}`);
  }
}

function buildY4m(clip, wav) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const needed = !fs.existsSync(Y4M_PATH) || fs.statSync(Y4M_PATH).size < 10_000_000 || Boolean(arg('force-y4m', false));
  if (!needed) {
    log(`reusing ${Y4M_PATH}`);
    return { generated: false, bytes: fs.statSync(Y4M_PATH).size };
  }
  splitScenes(clip);
  const prerollStill = path.join(OUT_DIR, 'preroll_still.jpg');
  const goldenStill = path.join(CACHE_DIR, 'keyframes', 'kf05_freezer_fish_packs.jpg');
  let stillReady = false;
  if (fs.existsSync(goldenStill)) {
    fs.copyFileSync(goldenStill, prerollStill);
    stillReady = true;
  }
  if (!stillReady) {
    const stillRes = spawnSync('ffmpeg', [
      '-y', '-v', 'error', '-ss', '5', '-i', SCENE1_CLIP,
      '-frames:v', '1', '-q:v', '2', prerollStill,
    ], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (stillRes.status !== 0) throw new Error(`ffmpeg preroll still failed: ${(stillRes.stderr || stillRes.stdout || '').slice(0, 400)}`);
  }
  // Hold the final frame (Scene 2 return target) for 30s after the two scenes so
  // the relocked state, target highlight, screenshot 06 and freeze/Photo Compare
  // handoff are captured on the target frame before Chromium's fake camera ends.
  const END_HOLD_SEC = 30;
  log(`generating ${(PRE_ROLL_SEC + TOTAL_SECONDS + END_HOLD_SEC).toFixed(1)}s y4m (${PRE_ROLL_SEC}s pre-roll still ${path.basename(goldenStill)} + scene1_full_inventory.mp4 + scene2_offscreen_finder.mp4 + ${END_HOLD_SEC}s end hold; real frames, never committed)`);
  const filter = [
    `[0:v]fps=${FPS},scale=${WIDTH}:${HEIGHT}:flags=lanczos,setpts=PTS-STARTPTS[vp]`,
    `[1:v]fps=${FPS},scale=${WIDTH}:${HEIGHT}:flags=lanczos,setpts=PTS-STARTPTS[v0]`,
    `[2:v]fps=${FPS},scale=${WIDTH}:${HEIGHT}:flags=lanczos,setpts=PTS-STARTPTS[v1]`,
    `[vp][v0][v1]concat=n=3:v=1:a=0,tpad=stop_mode=clone:stop_duration=${END_HOLD_SEC}[out]`,
  ].join(';');
  const r = spawnSync('ffmpeg', [
    '-y', '-v', 'error',
    '-loop', '1', '-framerate', String(FPS), '-t', String(PRE_ROLL_SEC), '-i', prerollStill,
    '-i', SCENE1_CLIP, '-i', SCENE2_CLIP,
    '-filter_complex', filter, '-map', '[out]', '-pix_fmt', 'yuv420p', '-f', 'yuv4mpegpipe', Y4M_PATH,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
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

function inventoryItemsFromDom(page) {
  return page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('[data-testid="live-compare-inventory-drawer"] [data-testid^="live-compare-inventory-item-"]'));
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

function pickTargetItem(items, opts = {}) {
  const excluded = new Set((Array.isArray(opts.excludeItemIds) ? opts.excludeItemIds : []).map(String));
  const usable = items.filter((it) => it.itemId && it.keyframeId && it.label
    && !excluded.has(String(it.itemId))
    && !WATER_RE.test(it.label)
    && !/unidentified/i.test(it.label)
    && !/\b(?:drawer|panel|zone)\b/i.test(it.label)
    && !NON_FOOD_RE.test(it.label));
  if (usable.length === 0) return null;
  const keyframes = [...new Set(usable.map((it) => it.keyframeId))];
  // Prefer a mapped keyframe whose labels match a scene-2 revisit section
  // (fridge door packs kf01 / fridge top shelf kf02) so the return pan relocks
  // it. Among qualifying keyframes, prefer the EARLIEST revisit window so the
  // relock + screenshot land while the real return pan has live margin before
  // the clip ends (kf01 60.2-63.8 vs kf02 64.1-66.4).
  const candidates = [];
  for (const kf of keyframes) {
    const labels = usable.filter((it) => it.keyframeId === kf).map((it) => it.label);
    for (const [srcId, groups] of Object.entries(REVISIT_GROUPS)) {
      const matchedGroups = groups.filter((g) => groupFoundInLabels(labels, g)).length;
      if (matchedGroups === 0) continue;
      // Count DISTINCT matching keywords across groups: shared keywords like
      // "sauce" appear in both kf02 condiment groups and must not double-count
      // one label into a false second section hit.
      const hitKeywords = new Set();
      for (const g of groups) {
        for (const kw of g) {
          if (groupFoundInLabels(labels, [kw])) hitKeywords.add(kw);
        }
      }
      const keywordHits = hitKeywords.size;
      const windowStart = REVISIT_WINDOWS[srcId]?.start ?? Number.POSITIVE_INFINITY;
      candidates.push({ kf, srcId, matchedGroups, keywordHits, windowStart });
    }
  }
  candidates.sort((a, b) => a.windowStart - b.windowStart
    || b.keywordHits - a.keywordHits
    || b.matchedGroups - a.matchedGroups
    || a.kf.localeCompare(b.kf));
  const best = candidates[0] || null;
  const chosenKf = best ? best.kf : [...keyframes].sort()[0];
  const kfPool = usable.filter((it) => it.keyframeId === chosenKf);
  const rank1 = kfPool.find((it) => it.rank === 1);
  const chosen = rank1 || kfPool[0] || usable.find((it) => it.rank === 1) || usable[0];
  return {
    ...chosen,
    localId: chosen.itemId.slice(chosen.keyframeId.length + 1),
    targetSourceSection: best ? best.srcId : null,
    targetSourceKeyframe: best ? best.srcId : null,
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
  const firstRankedScan = rankScans.find((s) => Array.isArray(s.rankedLabels) && s.rankedLabels.length > 0) || null;
  const firstScanLabels = Array.isArray(firstRankedScan?.rankedLabels) ? firstRankedScan.rankedLabels : [];
  const firstTopLabel = firstScanLabels.find((r) => Number(r.rank) === 1)
    || firstScanLabels[0]
    || null;
  const initialTopLabel = firstTopLabel?.label || '';
  const scene1 = result.steps.scene1 || {};
  const s1Metrics = result.steps.scene1Metrics || {};
  const highlightedKeyframes = new Set(
    (scene1.validHighlightIds || [])
      .map((id) => String(id).match(/^(kf_\d+)_i\d+$/)?.[1] || null)
      .filter(Boolean),
  );
  const scene2 = result.steps.scene2 || {};
  const s2Metrics = result.steps.scene2Metrics || {};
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
  const LIVE_MODELS = new Set(['gemini-live-1', 'gemini-3.8-live']);
  const checks = {
    // Scene 1 progressive streaming + mapping
    progressiveStreaming: Number(s1Metrics.streamScans || 0) >= 1
      && Number(s1Metrics.pass1CompleteCount || 0) >= 1
      && Number(s1Metrics.pass2CompleteCount || 0) >= 1,
    scene1SectionScanCounts: Object.keys(s1Metrics.perSectionScanCount || {}).filter((k) => k !== 'unknown').length >= 2
      && Object.keys(s1Metrics.perSectionPass1Count || {}).filter((k) => k !== 'unknown').length >= 2,
    scene1UniqueFoods: (inv.uniqueFoods || inv.items || 0) >= 6,
    scene1Recall70: typeof s1Metrics.recall === 'number' ? s1Metrics.recall >= 0.70 : false,
    scene1NonFoodZero: Number(s1Metrics.nonFoodCount || 0) === 0,
    waterPitcherNot1: Number(s1Metrics.waterPitcherRank1Count || 0) === 0
      && (s1Metrics.rank1Labels || []).every((l) => !WATER_RE.test(l) && !/pitcher/i.test(l)),
    scanOk: (result.steps.initialScan?.items || 0) > 0,
    scanLatencyRecorded: Number.isFinite(result.steps.initialScan?.latencyMs),
    realFoodRank1NotWater: rank1Labels.length > 0
      && rank1Labels.every((l) => !WATER_RE.test(l) && !NON_FOOD_RE.test(l))
      && !!initialTopLabel && !WATER_RE.test(initialTopLabel) && !NON_FOOD_RE.test(initialTopLabel),
    live30RankingRealFood: LIVE_MODELS.has(scene1.modelAtSend)
      && (scene1.answerChars || 0) > 0
      && (scene1.mentionedLabels || []).length >= 1,
    multipleBackgroundScans: rankScans.filter((s) => s.status === 200 && (s.items || 0) > 0).length >= 3,
    multiSectionInventory: (inv.uniqueKeyframes || 0) >= 2 && (inv.items || 0) >= 6,
    cumulativeManifestSynced: multiKeyframeManifest && wsAckInjected,
    liveComparedInventory: (scene1.answerChars || 0) > 0
      && (scene1.validHighlightIds || []).length > 0
      && ((scene1.mentionedKeyframes || 0) >= 2 || highlightedKeyframes.size >= 2),
    voiceReady: !!result.steps.voiceReady?.model && result.steps.voiceReady?.compareManifestInjected === true
      && LIVE_MODELS.has(result.steps.voiceReady?.model)
      && LIVE_MODELS.has(scene1.modelAtSend)
      && LIVE_MODELS.has(scene2.modelAtSend),
    // Scene 2 finder metrics
    scene2DirectionGuidance: scene2.guidance === true
      && !!scene2.directionLabel
      && !!scene2.direction
      && /^[↑↓←→↖↗↙↘]\s+Move (?:up|down|left|right)(?:-(?:up|down|left|right))? to find .+/.test(scene2.directionLabel)
      && (scene2.directionLabel || '').toLowerCase().includes(String(scene2.targetLabel || s2Metrics.targetLabel || '').toLowerCase().slice(0, 12))
      && scene2.voiceHighlightedTarget === true,
    scene2ArrowAppearance: typeof s2Metrics.arrowAppearanceMs === 'number' && s2Metrics.arrowAppearanceMs >= 0,
    scene2HighlightRender: typeof s2Metrics.check4HighlightRenderMs === 'number' && s2Metrics.check4HighlightRenderMs >= 0,
    scene2RelockTarget: relock.captured === true
      && relock.trackKeyframe === relock.targetKeyframe
      && relock.activeKeyframe === relock.targetKeyframe
      && relock.highlightedTarget === true
      && relock.guidanceCleared === true
      && Number(relock.acceptedRelocks || 0) > Number(relock.acceptedBeforeRelock || 0),
    scene2RelockLatencyRecorded: typeof relock.relockMs === 'number' && relock.relockMs >= 0,
    wrongRelocksZero: Number(finalAttrs.wrongRelocks || 0) === 0 && Number(relock.wrongRelocks || 0) === 0,
    emptyFrameGhostsZero: Number.isFinite(Number(s2Metrics.emptyGhosts)) && Number(s2Metrics.emptyGhosts) === 0,
    catalogRequestsZero: (result.catalogRequests || []).length === 0,
    consoleErrorsZero: (result.consoleErrors || []).length === 0,
    pageErrorsZero: (result.pageErrors || []).length === 0,
    freezeAndPhotoHandoff: result.steps.freeze?.frozen === true
      && handoff.handoffOk === true
      && handoff.inputHydrated === true
      && handoff.thumbnailVisible === true,
  };
  return { checks, rank1Labels, initialTopLabel };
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
    serverProc.unref();
    activeRun.serverProc = serverProc;
    activeRun.serverOutFd = out;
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
    timeline: [
      { key: 'scene1_full_inventory', clip: SCENE1_CLIP, startSec: 0, endSec: SCENE1_DURATION },
      { key: 'scene2_offscreen_finder', clip: SCENE2_CLIP, startSec: SCENE1_DURATION, endSec: TOTAL_SECONDS },
    ],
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
  let emptyPollTimer = null;
  let arrowWatchTimer = null;
  let mappingWatch = null;
  const consoleErrors = [];
  const ignoredConsoleErrors = [];
  const pageErrors = [];
  const catalogRequests = [];
  const externalRequests = [];
  const scanRequests = [];
  const scanResponseMeta = new Map();
  const scanResponses = [];
  const ws = result.ws;
  const wsClients = [];
  activeRun.result = result;
  const watchdogTimer = setTimeout(() => {
    emergencyShutdown(124, `global watchdog ${GLOBAL_TIMEOUT_MS}ms exceeded`);
  }, GLOBAL_TIMEOUT_MS);
  activeRun.timers.push(watchdogTimer);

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
    activeRun.browser = browser;
    context = await browser.newContext({
      baseURL,
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 2,
      permissions: ['camera', 'microphone'],
      colorScheme: 'dark',
      recordVideo: { dir: VIDEO_DIR, size: { width: 412, height: 915 } },
    });
    await context.addInitScript((preRollSec) => {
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
      try {
        // Non-invasive fetch tee: records NDJSON stream event arrival times
        // (TTFI, pass1_complete, pass2_complete) without altering app bytes.
        window.__liveCompareStreamScans = [];
        const origFetch = window.fetch;
        window.fetch = async function patchedFetch(input, init) {
          const url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
          const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
          const isScan = url.includes('/api/gemini/food-compare-live') && method === 'POST';
          if (!isScan) return origFetch.apply(this, arguments);
          const startedAtEpoch = Date.now();
          const reqStart = performance.now();
          const videoEl = document.querySelector('[data-testid="live-compare-video"]');
          const mediaSecAtRequest = videoEl && Number.isFinite(videoEl.currentTime)
            ? Math.round((videoEl.currentTime - Number(preRollSec)) * 100) / 100
            : -1;
          // Record placeholder synchronously at request start: scan kf_1..kf_N
          // numbering increments at trigger time, so record order must match
          // request order even when two background scans overlap.
          const rec = {
            startedAtEpoch,
            mediaSecAtRequest,
            ndjson: false,
            done: false,
            events: [],
          };
          window.__liveCompareStreamScans.push(rec);
          let response;
          try {
            response = await origFetch.apply(this, arguments);
          } catch (err) {
            rec.done = true;
            rec.requestError = String(err && err.message ? err.message : err);
            throw err;
          }
          const ct = String(response.headers.get('content-type') || '').toLowerCase();
          rec.ndjson = ct.includes('ndjson');
          if (!ct.includes('ndjson') || !response.body) {
            try {
              response.clone().text().then((text) => {
                rec.done = true;
                rec.doneAtMs = performance.now() - reqStart;
                rec.jsonBody = text.slice(0, 20000);
              }).catch(() => {});
            } catch { /* ignore */ }
            return response;
          }
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          const handleLine = (line) => {
            const text = String(line || '').trim();
            if (!text) return;
            try {
              const ev = JSON.parse(text);
              if (!ev || typeof ev.type !== 'string') return;
              const m = ev.manifest;
              rec.events.push({
                type: ev.type,
                tMs: Math.round((performance.now() - reqStart) * 10) / 10,
                atEpoch: Date.now(),
                ...(ev.item ? { item: { id: ev.item.id, label: ev.item.label, rank: ev.item.rank, level: ev.item.level, box_2d: ev.item.box_2d } } : {}),
                ...(m ? {
                  manifest: {
                    items: (m.items || []).map((it) => ({ id: it.id, label: it.label })),
                    ranked: (m.ranked || []).map((rk) => ({ id: rk.id, rank: rk.rank, level: rk.level, approxNutrients: rk.approxNutrients })),
                    recommendedId: m.recommendedId || '',
                    summary: (m.summary || '').slice(0, 300),
                  },
                } : {}),
                ...(ev.meta ? { meta: ev.meta } : {}),
                ...(ev.error ? { error: ev.error } : {}),
              });
            } catch { /* ignore malformed line */ }
          };
          const stream = new ReadableStream({
            async pull(controller) {
              try {
                const { value, done } = await reader.read();
                if (done) {
                  buf += decoder.decode();
                  if (buf.trim()) handleLine(buf);
                  rec.done = true;
                  rec.doneAtMs = Math.round((performance.now() - reqStart) * 10) / 10;
                  controller.close();
                  return;
                }
                buf += decoder.decode(value, { stream: true });
                let nl = buf.indexOf('\n');
                while (nl >= 0) {
                  handleLine(buf.slice(0, nl));
                  buf = buf.slice(nl + 1);
                  nl = buf.indexOf('\n');
                }
                controller.enqueue(value);
              } catch (err) {
                try { controller.error(err); } catch { /* ignore */ }
              }
            },
            cancel(reason) { try { return reader.cancel(reason); } catch { /* ignore */ } },
          });
          return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
        };
      } catch { /* ignore */ }
    }, PRE_ROLL_SEC);

    activeRun.context = context;
    const page = await context.newPage();
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(STEP_TIMEOUT_MS);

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
        const meta = { req, at: Date.now(), order: scanRequests.length, completedAt: null, status: null };
        scanRequests.push(meta);
        scanResponseMeta.set(req, meta);
      }
    });
    page.on('response', async (res) => {
      const req = res.request();
      if (!req.url().endsWith('/api/gemini/food-compare-live') || req.method() !== 'POST') return;
      const started = scanResponseMeta.get(req)
        || scanRequests.find((r) => r.completedAt === null)
        || { at: Date.now(), order: scanRequests.length };
      started.status = res.status();
      let body = null;
      let streamEvents = null;
      let streamError = null;
      let ttfiMs = null;
      let pass1Ms = null;
      let pass2Ms = null;
      const respCt = String(res.headers()['content-type'] || '').toLowerCase();
      if (respCt.includes('ndjson')) {
        try {
          const text = await res.text();
          streamEvents = text.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
          const p2 = [...streamEvents].reverse().find((e) => e.type === 'pass2_complete');
          const p1 = [...streamEvents].reverse().find((e) => e.type === 'pass1_complete');
          const errEv = [...streamEvents].reverse().find((e) => e.type === 'error');
          const firstItem = streamEvents.find((e) => e.type === 'item');
          const finalEv = p2 || p1;
          if (finalEv?.manifest) {
            body = { ...finalEv.manifest, meta: finalEv.meta || null };
          }
          streamError = errEv?.error || null;
          ttfiMs = p1?.meta?.ttfiMs ?? firstItem?.elapsedMs ?? null;
          pass1Ms = p1?.meta?.pass1Ms ?? p1?.elapsedMs ?? null;
          pass2Ms = p2?.meta?.pass2Ms ?? p2?.elapsedMs ?? null;
        } catch { /* ignore */ }
      }
      if (!body) {
        try {
          const text = await res.text().catch(() => '');
          if (text) body = JSON.parse(text);
        } catch { /* ignore non-JSON */ }
      }
      const completedAt = Date.now();
      started.completedAt = completedAt;
      const entry = {
        status: res.status(),
        order: started.order,
        requestAtMs: started.at,
        atMs: completedAt,
        latencyMs: completedAt - started.at,
        ttfiMs,
        pass1Ms,
        pass2Ms,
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
        body: body || null,
        streamEventTypes: streamEvents ? streamEvents.map((e) => e.type) : undefined,
        error: streamError || null,
      };
      scanResponses.push(entry);
      scanResponses.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      const top = entry.rankedLabels.find((r) => r.rank === 1) || entry.rankedLabels[0];
      log(`real scan response HTTP ${entry.status} in ${entry.latencyMs}ms: ${entry.items} items, ${entry.ranked} ranked, top=${top ? `#${top.rank} ${top.label}` : 'none'}${entry.error ? ` err=${String(entry.error).slice(0, 80)}` : ''}`);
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
      sock.on('close', () => {
        const last = ws.ready.length ? ws.ready[ws.ready.length - 1] : null;
        log(`WS closed (last model=${last?.model || 'none'} readyCount=${ws.ready.length})`);
      });
      sock.on('framereceived', (raw) => {
        const f = parse(raw);
        if (!f || typeof f.type !== 'string') return;
        if (f.type === 'audio') return;
        if (f.type === 'ready') {
          ws.ready.push({ model: f.model, voice: f.voice, sid: f.sid, resumed: !!f.resumed, at: Date.now() });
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
    await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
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
    await waitUntil(async () => (await overlay.getAttribute('data-camera-state')) === 'ready', {
      timeoutMs: 20000, label: 'camera ready',
    });
    const tCameraReady = Date.now();
    log('camera ready (real continuous y4m fake capture active)');
    // Use CDP Page.captureScreenshot instead of Playwright's page.screenshot:
    // under shared-host CPU load page.screenshot can wait 12-25s on fonts/rAF
    // and push the Scene 1 voice turn past the Scene 2 different-section
    // window. CDP captures the current frame immediately; serialize calls so
    // the background mapping watcher and main flow never overlap.
    const cdp = await context.newCDPSession(page);
    let shootChain = Promise.resolve();
    const shoot = async (name) => {
      const started = Date.now();
      const run = async () => {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        fs.writeFileSync(path.join(SCREEN_DIR, name), Buffer.from(shot.data, 'base64'));
      };
      const next = shootChain.then(run, run);
      shootChain = next.catch(() => {});
      await next;
      log(`screenshot ${name} took ${Date.now() - started}ms`);
    };
    const mediaTime = () => page.evaluate((preRoll) => {
      const v = document.querySelector('[data-testid="live-compare-video"]');
      return v && Number.isFinite(v.currentTime) ? v.currentTime - preRoll : -1;
    }, PRE_ROLL_SEC);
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

    // A transient Gemini 503 can fail the first initial scan attempt; the
    // overlay schedules an automatic backoff retry (data-retry-active=true).
    // Keep waiting through an active retry and only fail on a terminal error.
    await waitUntil(async () => {
      const st = await overlay.getAttribute('data-scan-state');
      if (st === 'ready') return true;
      if (st === 'error' && (await overlay.getAttribute('data-retry-active')) !== 'true') return true;
      return false;
    }, { timeoutMs: 90000, label: 'initial real scan response' });
    const scanState = await overlay.getAttribute('data-scan-state');
    if (scanState !== 'ready') {
      const errText = await page.locator('body').innerText().catch(() => '');
      throw new Error(`initial real scan failed: state=${scanState} ${errText.slice(0, 300)}`);
    }
    // The initial scan runs on the harness pre-roll frame. If the model returns
    // no food there (e.g. transition frame) continue; the scene-1 mapping scans
    // below will populate the manifest/inventory as the continuous pan starts.
    await waitUntil(async () => Number(await overlay.getAttribute('data-manifest-items')) > 0, {
      timeoutMs: 15000, label: 'manifest with real items',
    }).catch((e) => log(`initial manifest empty after wait (${e.message}); continuing to scene mapping`));
    const manifestItemsCount = Number(await overlay.getAttribute('data-manifest-items'));
    // The browser UI marks the scan ready on pass1_complete; wait briefly (max
    // 4s) for the full Pass 2 response body so initialScan carries the
    // enriched manifest, then continue from the stream tee. A slow/hung Pass 2
    // must never eat the pre-roll the Check 4 warm-up needs.
    await waitUntil(() => scanResponses.some((r) => r.status === 200 && Array.isArray(r.body?.items) && r.body.items.length > 0), {
      timeoutMs: 4000, intervalMs: 200, label: 'initial scan full Pass 2 response',
    }).catch(() => {});
    let firstScan = scanResponses.find((r) => r.status === 200 && Array.isArray(r.body?.items) && r.body.items.length > 0)
      || scanResponses[scanResponses.length - 1]
      || null;
    let manifest = firstScan?.body || {};
    let initialLatencyMs = firstScan?.latencyMs ?? null;
    if (!manifest || !Array.isArray(manifest.items) || manifest.items.length === 0) {
      const teeRaw = await page.evaluate(() => window.__liveCompareStreamScans || []);
      const teeSummary = summarizeStreamScenes(teeRaw, CACHED_MANIFEST.timeline);
      const info = teeSummary.allScans[0];
      if (info) {
        const items = (info.labels || []).map((label, i) => ({ id: `i${i + 1}`, label }));
        const rank1Item = items.find((it) => it.label === info.rank1Label);
        const ranked = info.rank1Label
          ? [{ id: rank1Item?.id || 'i1', rank: 1, level: info.rank1Level || 'neutral', label: info.rank1Label }]
          : [];
        manifest = {
          items,
          ranked: ranked.map((r) => ({ rank: r.rank, id: r.id, level: r.level })),
          recommendedId: items[0]?.id || null,
        };
        if (initialLatencyMs == null) initialLatencyMs = info.pass2Ms ?? info.pass1Ms ?? null;
        firstScan = firstScan || { status: 200, latencyMs: initialLatencyMs, body: null };
        if (!ranked.length) manifest.ranked = [];
      }
    }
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
      latencyMs: initialLatencyMs,
      items: manifestItemsCount,
      labels: (manifest.items || []).map((it) => ({ id: it.id, label: it.label })),
      ranked: (manifest.ranked || []).map((r) => ({
        rank: r.rank, id: r.id, level: r.level,
        label: (manifest.items || []).find((it) => it.id === r.id)?.label || r.label || '',
      })),
      recommendedId: manifest.recommendedId || null,
      recommendedLabel: (manifest.items || []).find((it) => it.id === manifest.recommendedId)?.label || null,
      longEdgeAttr,
      failedAttempts: scanResponses.filter((r) => r !== firstScan && !(Array.isArray(r.body?.items) && r.body.items.length > 0)).length,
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
      const ack = ws.compareManifestAcks.some((a) => a.injected);
      const setupHad = ws.setups.some((s) => s.hasCompareManifest);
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
          lastHighlightLatencyMs: pick('data-last-highlight-latency-ms'),
          highlightLatencyP95Ms: pick('data-highlight-latency-p95-ms'),
          highlightLatencyCount: pick('data-highlight-latency-count'),
          scanPhase: pick('data-scan-phase'),
          refining: pick('data-refining'),
        };
      });
      if (attrs) result.steps.trackerSamples = result.steps.trackerSamples || [];
      return attrs;
    };

    // Capture a mapping pill screenshot while background scans run.
    let capturedMapping = false;
    mappingWatch = setInterval(async () => {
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
    activeRun.timers.push(mappingWatch);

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
    // Send a real text turn and wait for a highlight toolCall or turnComplete.
    // If the browser auto-reconnects to a fresh relay socket while we wait
    // (e.g. after a Google 1011/quota drop), the pending turn was sent on the
    // dead socket; resend it once the new socket is ready.
    const sendLiveTurnWithReconnect = async (text, {
      highlightSince, turnSince, timeoutMs = 35000, label = 'live turn',
    }) => {
      const info = { sentAt: Date.now(), resends: [] };
      await sendLiveText(text);
      let clientsAtSend = wsClients.length;
      let lastSendAt = info.sentAt;
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (ws.highlightToolCalls.length > highlightSince || ws.turnCompletes.length > turnSince) {
          return info;
        }
        const recentReady = ws.ready[ws.ready.length - 1];
        if (
          wsClients.length > clientsAtSend
          && Date.now() - lastSendAt >= 400
          && recentReady
          && recentReady.at > lastSendAt
        ) {
          log(`WS auto-reconnected during ${label} (new ready model=${recentReady.model || 'none'}); resending pending real turn`);
          await sleep(300);
          await sendLiveText(text);
          info.resends.push({ at: Date.now(), model: recentReady.model || null });
          lastSendAt = Date.now();
          clientsAtSend = wsClients.length;
          continue;
        }
        await sleep(100);
      }
      throw new Error(`timeout waiting for ${label}`);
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

    // Check 4 (real moving-video proof): while the camera still holds the
    // static pre-roll still, the tracker is locked to the initial keyframe and
    // its boxes are rendered. Ask the real Live agent to highlight the
    // on-screen top item and measure highlight(ids) receipt -> first rendered
    // highlighted frame (the overlay emits highlight-render-latency on the
    // first draw that paints the highlighted box). This is the <=250ms Check 4
    // metric on an actually visible/tracked item; the Scene 2 target is
    // deliberately off-screen (direction guidance) until relock.
    let check4LatencyMs = null;
    let check4Source = null;
    let highlightLatencyBaselineCount = 0;
    {
      // The pre-roll still is static; wait for the tracker/work loop to lock
      // the initial scanned keyframe on it before asking for the highlight.
      await waitUntil(async () => (await overlay.getAttribute('data-track-visible')) === 'true', {
        timeoutMs: 8000, intervalMs: 100, label: 'pre-roll tracker lock for Check 4',
      }).catch(() => {});
      const warmAttrs = await sampleAttrs('pre-warmup');
      const preWarmMedia = await mediaTime();
      highlightLatencyBaselineCount = Number(warmAttrs?.highlightLatencyCount || 0);
      const warmRank1 = (manifest.ranked || []).find((r) => r.rank === 1);
      const warmLocal = warmRank1?.id || manifest.items?.[0]?.id || null;
      const warmLabel = manifest.items?.find((it) => it.id === warmLocal)?.label || '';
      const warmActiveKf = warmAttrs?.activeKeyframe || '';
      const warmGlobalId = warmLocal && warmActiveKf ? `${warmActiveKf}_${warmLocal}` : '';
      const warmInfo = {
        attempted: false,
        itemId: warmGlobalId,
        label: warmLabel,
        activeKeyframe: warmActiveKf,
        trackVisible: warmAttrs?.trackVisible || '',
        mediaSecBefore: r2(preWarmMedia),
        modelAtSend: ws.ready.length ? ws.ready[ws.ready.length - 1].model : null,
      };
      if (preWarmMedia <= -5 && warmAttrs?.trackVisible === 'true' && warmGlobalId) {
        warmInfo.attempted = true;
        const dbgBefore = ws.debug.length;
        const outBefore = ws.outputText.length;
        let warmHlBefore = ws.highlightToolCalls.length;
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            const text = attempt === 0
              ? `Before I move the camera, call highlight(ids=["${warmGlobalId}"]) for the ${warmLabel} item that is currently on screen, then confirm briefly.`
              : `Call highlight(ids=["${warmGlobalId}"]) now for the on-screen item. Do not reply without calling the highlight tool.`;
            const turnInfo = await sendLiveTurnWithReconnect(text, {
              highlightSince: warmHlBefore,
              turnSince: ws.turnCompletes.length,
              timeoutMs: attempt === 0 ? 12000 : 8000,
              label: `Check 4 on-screen highlight warm-up ${attempt + 1}`,
            });
            if (turnInfo.resends.length) warmInfo.resends = [...(warmInfo.resends || []), ...turnInfo.resends];
            const call = ws.highlightToolCalls.slice(warmHlBefore)
              .find((c) => Array.isArray(c.args) && (c.args.includes(warmGlobalId) || c.args.includes(warmLocal)));
            if (call) {
              warmInfo.toolCallAt = call.at;
              warmInfo.toolCallIds = call.args;
              break;
            }
            warmHlBefore = ws.highlightToolCalls.length;
          }
          if (!warmInfo.toolCallAt) throw new Error('warm-up highlight tool call with the on-screen item did not arrive');
          await waitUntil(async () => {
            const dbg = ws.debug.slice(dbgBefore).find((d) => d.ev === 'highlight-render-latency');
            const a = await sampleAttrs('post-warmup-latency');
            const cnt = Number(a?.highlightLatencyCount || 0);
            const domRaw = a?.lastHighlightLatencyMs;
            const domMs = domRaw === '' || domRaw === null || domRaw === undefined ? NaN : Number(domRaw);
            const dbgMs = dbg?.info?.latencyMs;
            if (Number.isFinite(Number(dbgMs)) || (cnt > highlightLatencyBaselineCount && Number.isFinite(domMs))) {
              warmInfo.latencyMs = Number.isFinite(Number(dbgMs)) ? Number(dbgMs) : domMs;
              warmInfo.toolCallToDebugMs = dbg?.at && warmInfo.toolCallAt ? dbg.at - warmInfo.toolCallAt : null;
              warmInfo.countBefore = highlightLatencyBaselineCount;
              warmInfo.countAfter = cnt;
              warmInfo.p95Ms = a?.highlightLatencyP95Ms ?? null;
              warmInfo.debugInfo = dbg?.info || null;
              return true;
            }
            return false;
          }, { timeoutMs: 3000, intervalMs: 50, label: 'Check 4 warm-up highlight-render-latency' });
          warmInfo.ok = true;
          check4LatencyMs = warmInfo.latencyMs;
          check4Source = 'pre_roll_on_screen_highlight';
          highlightLatencyBaselineCount = Math.max(highlightLatencyBaselineCount, Number(warmInfo.countAfter || 0));
        } catch (err) {
          warmInfo.error = String(err?.message || err);
        }
        await sleep(500);
        await waitStableOutput(outBefore, 2500);
      } else {
        warmInfo.skippedReason = preWarmMedia > -5
          ? `only ${r2(-preWarmMedia)}s before Scene 1`
          : `trackVisible=${warmAttrs?.trackVisible || 'unknown'} activeKeyframe=${warmActiveKf || 'none'}`;
      }
      result.steps.check4Warmup = warmInfo;
      log(`check4 warm-up: attempted=${warmInfo.attempted} ok=${!!warmInfo.ok} item=${warmGlobalId || 'none'} latency=${warmInfo.latencyMs ?? 'n/a'}ms toolCallToDebug=${warmInfo.toolCallToDebugMs ?? 'n/a'}ms media=${warmInfo.mediaSecBefore}s${warmInfo.error ? ` error=${warmInfo.error}` : ''}${warmInfo.skippedReason ? ` skipped=${warmInfo.skippedReason}` : ''}`);
    }

    // Wait until at least two Scene-1-window background scans (requests started
    // at mediaSecAtRequest in [0, SCENE1_DURATION)) have reached Pass 1 in two
    // distinct mapped sections and the cumulative inventory has >= 6 foods.
    // Pre-roll scans (media < 0) must never satisfy this: the Scene 1 question
    // and metrics belong to the real Scene 1 moving-video window only.
    // Size the wait to cover the remaining pre-roll + the full Scene 1 window.
    const mappingStart = Date.now();
    const mappingStartMedia = await mediaTime();
    const mappingTimeoutMs = Math.max(30000, Math.ceil(((Math.max(0, -mappingStartMedia) + SCENE1_DURATION - 0.5 + 8) * 1000)));
    log(`waiting for Scene 1 multi-section mapping (media=${r2(mappingStartMedia)}s timeout=${mappingTimeoutMs}ms)`);
    let lastMappingLogAt = 0;
    await waitUntil(async () => {
      const mt = await mediaTime();
      if (mt < 0) return false;
      const invCount = Number(await overlay.getAttribute('data-inventory-count') || 0);
      const rawScans = await page.evaluate(() => window.__liveCompareStreamScans || []).catch(() => []);
      const summary = summarizeStreamScenes(rawScans, CACHED_MANIFEST.timeline);
      const s1 = summary.scene1;
      const s1Sections = Object.keys(s1.perSectionPass1Count || {}).filter((k) => k !== 'unknown');
      const s1Pass1Done = Number(s1.pass1CompleteCount || 0);
      if (Date.now() - lastMappingLogAt >= 2500) {
        lastMappingLogAt = Date.now();
        log(`mapping wait: media=${r2(mt)}s inv=${invCount} s1Scans=${s1.streamScans} s1Pass1=${s1Pass1Done} s1Sections=${JSON.stringify(s1.perSectionScanCount)}`);
      }
      return s1Pass1Done >= 2
        && s1Sections.length >= 2
        && invCount >= 6
        && mt < SCENE1_DURATION + 2.5;
    }, { timeoutMs: mappingTimeoutMs, intervalMs: 200, label: 'Scene 1 multi-section mapping before scene2' });
    if (mappingWatch) { clearInterval(mappingWatch); mappingWatch = null; }
    if (!capturedMapping) {
      await shoot('02_mapping_progress.png').catch(() => {});
      result.steps.mappingPill = {
        capturedLate: true,
        mediaSec: r2(await mediaTime()),
        screenshot: '02_mapping_progress.png',
      };
    }
    log(`scene 1 mapping ready in ${Date.now() - mappingStart}ms: scans=${scanResponses.length}, inventory=${await overlay.getAttribute('data-inventory-count')}, media=${r2(await mediaTime())}s`);
    // Ensure the real Gemini Live session received a manifest with mapped food
    // items before asking the Scene 1 comparison question.
    await waitUntil(() => {
      const ack = ws.compareManifestAcks.some((a) => a.injected && ((a.items || 0) > 0 || (a.inventoryCount || 0) > 0));
      const setupHad = ws.setups.some((s) => s.hasCompareManifest && ((s.compareItems || 0) > 0 || (s.compareInventoryCount || 0) > 0));
      return ack || setupHad;
    }, { timeoutMs: 12000, label: 'cumulative compare_manifest injected into real Live session' }).catch((e) => log(`warning: ${e.message}`));

    // Open cumulative inventory drawer, record every mapped item and pick the
    // real-food #1 target from the first mapped keyframe for Scene 2.
    await page.locator('#live-compare-inventory-toggle').click();
    await page.locator('[data-testid="live-compare-inventory-drawer"]').waitFor({ state: 'visible', timeout: 5000 });
    await sleep(250);
    const inventoryItems = await inventoryItemsFromDom(page);
    await shoot('03_inventory_drawer.png');
    let target = pickTargetItem(inventoryItems);
    if (!target) throw new Error('no mapped inventory item to target in Scene 2');
    const targetKeyframe = target.keyframeId;
    log(`inventory: ${inventoryItems.length} items across ${new Set(inventoryItems.map((i) => i.keyframeId)).size} keyframes; target=${target.itemId} ${target.label}`);
    await page.locator('[data-testid="live-compare-inventory-drawer"] button[aria-label]').first().click();
    await page.locator('[data-testid="live-compare-inventory-drawer"]').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    const inventoryUniqueFoods = new Set(
      inventoryItems.map((i) => normalizeFoodLabel(i.label)).filter(Boolean),
    ).size;
    result.inventory = {
      items: inventoryItems.length,
      uniqueFoods: inventoryUniqueFoods,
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
        sourceSection: target.targetSourceSection || null,
        sourceKeyframe: target.targetSourceKeyframe || null,
      },
      screenshot: '03_inventory_drawer.png',
      mediaSec: r2(await mediaTime()),
    };

    // Scene 1: real gemini-3.8-live compares the cumulative inventory.
    const s1OutStart = ws.outputText.length;
    const s1TurnsBefore = ws.turnCompletes.length;
    const s1HighlightsBefore = ws.highlightToolCalls.length;
    const s1ModelAtSend = ws.ready.length ? ws.ready[ws.ready.length - 1].model : null;
    const s1ExampleIds = [];
    const s1ExampleKfs = new Set();
    for (const it of inventoryItems) {
      if (!it.itemId || s1ExampleKfs.has(it.keyframeId)) continue;
      s1ExampleKfs.add(it.keyframeId);
      s1ExampleIds.push(it.itemId);
      if (s1ExampleIds.length >= 2) break;
    }
    let s1Attempts = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) log(`scene 1 highlight missing (attempt ${attempt}); sending real follow-up attempt ${attempt + 1}`);
      s1Attempts = attempt + 1;
      const prompt = attempt === 0
        ? SCENE1_QUESTION
        : (attempt === 3 && s1ExampleIds.length >= 2
          ? `${SCENE1_FOLLOWUP} Example valid ids from different keyframes: ${JSON.stringify(s1ExampleIds)}.`
          : SCENE1_FOLLOWUP);
      const turnsBeforeThis = ws.turnCompletes.length;
      await sendLiveTurnWithReconnect(prompt, {
        highlightSince: s1HighlightsBefore,
        turnSince: turnsBeforeThis,
        timeoutMs: attempt === 0 ? 45000 : 25000,
        label: `real Gemini Live Scene 1 turn ${attempt + 1}`,
      });
      if (ws.highlightToolCalls.length > s1HighlightsBefore) break;
      if (attempt === 3) throw new Error('Scene 1 highlight(ids) tool call never arrived after follow-ups');
    }
    let scene1Answer = await waitStableOutput(s1OutStart, 10000);
    const s1Calls = ws.highlightToolCalls.slice(s1HighlightsBefore);
    const s1RawIds = s1Calls.flatMap((c) => Array.isArray(c.args) ? c.args : []);
    const knownInvIds = new Set([
      ...inventoryItems.map((i) => i.itemId),
      ...ws.compareManifests.flatMap((m) => Array.isArray(m.inventoryItemIds) ? m.inventoryItemIds : []),
    ]);
    const validS1Ids = [...new Set(s1RawIds.filter((id) => knownInvIds.has(id) || /^i\d+$/.test(String(id))))];
    // Scene 2 must start from an item that was NOT highlighted in Scene 1, so
    // the directional arrow/highlight is genuinely triggered by the Scene 2
    // real Live request instead of surviving from the Scene 1 pulse.
    const s1HighlightedIds = [...new Set([...validS1Ids, ...ws.highlightToolCalls.slice(0, s1HighlightsBefore + s1Calls.length).flatMap((c) => Array.isArray(c.args) ? c.args : [])])];
    if (s1HighlightedIds.includes(target.itemId)) {
      const altTarget = pickTargetItem(inventoryItems, { excludeItemIds: s1HighlightedIds });
      if (altTarget) {
        target = altTarget;
        result.inventory.target = {
          itemId: target.itemId,
          localId: target.localId,
          keyframeId: target.keyframeId,
          label: target.label,
          rank: target.rank,
          sourceSection: target.targetSourceSection || null,
          sourceKeyframe: target.targetSourceKeyframe || null,
          repickedAfterScene1Highlights: s1HighlightedIds,
        };
        log(`re-picked Scene 2 target ${target.itemId} ${target.label} (source=${target.targetSourceSection || 'none'}) to avoid Scene 1 highlighted ids ${JSON.stringify(s1HighlightedIds)}`);
      }
    }
    if (!scene1Answer) scene1Answer = await waitStableOutput(s1OutStart, 8000);
    const mentioned = mentionedInventory(scene1Answer, inventoryItems);
    const mentionedKfs = new Set(mentioned.map((m) => m.keyframeId));
    await sleep(300);
    await shoot('04_voice_compare.png');
    let s1LiveHighlightRenderMs = null;
    let s1HighlightRenderMs = null;
    let s1HighlightLatencyCount = highlightLatencyBaselineCount;
    try {
      await waitUntil(async () => {
        const a = await sampleAttrs('scene1-highlight-latency');
        const raw = a?.lastHighlightLatencyMs;
        const v = raw === '' || raw === null || raw === undefined ? NaN : Number(raw);
        const cnt = Number(a?.highlightLatencyCount || 0);
        if (cnt > highlightLatencyBaselineCount && Number.isFinite(v)) {
          s1HighlightRenderMs = v;
          s1LiveHighlightRenderMs = v;
          s1HighlightLatencyCount = cnt;
          check4LatencyMs = v;
          check4Source = 'scene1_on_screen_highlight';
          return true;
        }
        s1HighlightLatencyCount = Math.max(s1HighlightLatencyCount, cnt);
        return false;
      }, { timeoutMs: 1200, intervalMs: 100, label: 'Scene 1 highlight render latency (Check 4)' });
    } catch { /* no new on-screen highlight tool call during Scene 1 */ }
    if (s1HighlightRenderMs == null && Number.isFinite(Number(result.steps.check4Warmup?.latencyMs))) {
      s1HighlightRenderMs = Number(result.steps.check4Warmup.latencyMs);
    }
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
      attempts: s1Attempts,
      mediaSec: r2(await mediaTime()),
      screenshot: '04_voice_compare.png',
    };
    log(`scene 1 real answer chars=${scene1Answer.length} highlighted=${JSON.stringify(s1RawIds)} mentioned=${mentioned.length} across ${mentionedKfs.size} keyframes`);

    // Wait briefly for asynchronous Pass 2 enrichment events to complete, then
    // snapshot all stream scan timings/events captured by the non-invasive fetch tee.
    await waitUntil(async () => {
      const sc = await page.evaluate(() => window.__liveCompareStreamScans || []);
      return sc.some((x) => (x.events || []).some((ev) => ev.type === 'pass2_complete'));
    }, { timeoutMs: 1500, intervalMs: 250, label: 'Scene 1 Pass 2 complete event' }).catch(() => {});
    const scene1StreamRaw = await page.evaluate(() => window.__liveCompareStreamScans || []);
    const scene1StreamSummary = summarizeStreamScenes(scene1StreamRaw, CACHED_MANIFEST.timeline);
    result.steps.scene1Metrics = {
      ...scene1StreamSummary.scene1,
      uniqueFoods: inventoryUniqueFoods,
      inventoryItems: inventoryItems.length,
      uniqueKeyframes: result.inventory.uniqueKeyframes,
      check4HighlightRenderMs: s1HighlightRenderMs,
      check4Source: s1LiveHighlightRenderMs != null ? 'scene1_on_screen_highlight' : check4Source,
      scene1LiveHighlightRenderMs: s1LiveHighlightRenderMs,
      warmupHighlightRenderMs: Number.isFinite(Number(result.steps.check4Warmup?.latencyMs)) ? Number(result.steps.check4Warmup.latencyMs) : null,
      highlightLatencyCount: s1HighlightLatencyCount,
    };
    log(`scene 1 metrics: streams=${result.steps.scene1Metrics.streamScans} ttfi=${result.steps.scene1Metrics.ttfiMs}ms p1=${result.steps.scene1Metrics.pass1CompleteMs}ms p2=${result.steps.scene1Metrics.pass2CompleteMs}ms recall=${result.steps.scene1Metrics.recall} (${result.steps.scene1Metrics.recallFoundGroups}/${result.steps.scene1Metrics.recallExpectedGroups}) sections=${JSON.stringify(result.steps.scene1Metrics.perSectionScanCount)} uniqueFoods=${inventoryUniqueFoods} nonFood=${result.steps.scene1Metrics.nonFoodCount} check4=${s1HighlightRenderMs}ms`);

    // Scene 2: ensure the camera is on the different section, request the
    // Scene 1 target from the real Live agent, capture the directional arrow.
    let mtNow = await mediaTime();
    if (mtNow < DIFF_PHASE.startSec + 1.0) {
      log(`waiting for different-section phase (media ${r2(mtNow)}s -> ${r2(DIFF_PHASE.startSec + 1.0)}s)`);
      await waitUntil(async () => (await mediaTime()) >= DIFF_PHASE.startSec + 1.0, {
        timeoutMs: Math.max(5000, (DIFF_PHASE.startSec + 1.0 - mtNow) * 1000 + 15000),
        intervalMs: 200, label: 'different-section video phase',
      });
    }
    await waitUntil(async () => {
      const mt = await mediaTime();
      return mt >= DIFF_PHASE.startSec + 1.0 && mt < DIFF_PHASE.endSec - 1.5;
    }, { timeoutMs: Math.max(5000, (DIFF_PHASE.endSec - (await mediaTime())) * 1000), intervalMs: 200, label: 'inside different-section window' });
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

    const targetRevisit = REVISIT_WINDOWS[target.targetSourceKeyframe || target.targetSourceSection]
      || REVISIT_WINDOWS.kf01;

    // Poll the empty-panel windows for ghost projections and record the camera
    // frame stats when those empty frames are actually visible.
    const emptyPoll = {
      polls: 0,
      emptyWindowPolls: 0,
      emptyProjectedGhosts: 0,
      emptyTrackVisiblePolls: 0,
      emptyManifestItemPolls: 0,
      emptyWindowsSeen: [],
      emptyWindowFrames: [],
    };
    let emptyPollBusy = false;
    emptyPollTimer = setInterval(async () => {
      if (emptyPollBusy) return;
      emptyPollBusy = true;
      try {
        const st = await page.evaluate(({ windows, preRoll }) => {
          const v = document.querySelector('[data-testid="live-compare-video"]');
          const mediaSec = v && Number.isFinite(v.currentTime) ? v.currentTime - preRoll : -1;
          const win = windows.find((w) => mediaSec >= w.start && mediaSec <= w.end) || null;
          if (!win) return { mediaSec, win: null };
          const o = document.querySelector('[data-testid="live-compare-overlay"]');
          return {
            mediaSec,
            win,
            trackVisible: o?.getAttribute('data-track-visible') === 'true',
            manifestItems: Number(o?.getAttribute('data-manifest-items') || 0),
            activeKeyframe: o?.getAttribute('data-active-keyframe') || '',
            trackKeyframe: o?.getAttribute('data-track-keyframe') || '',
            scanPhase: o?.getAttribute('data-scan-phase') || '',
            scanState: o?.getAttribute('data-scan-state') || '',
            highlightedIds: o?.getAttribute('data-highlighted-ids') || '',
          };
        }, { windows: EMPTY_WINDOWS, preRoll: PRE_ROLL_SEC }).catch(() => null);
        emptyPoll.polls++;
        if (!st || !st.win) return;
        emptyPoll.emptyWindowPolls++;
        const tag = st.win.section;
        if (!emptyPoll.emptyWindowsSeen.includes(tag)) {
          emptyPoll.emptyWindowsSeen.push(tag);
          const frame = await sampleFrame().catch(() => null);
          if (frame) {
            emptyPoll.emptyWindowFrames.push({
              section: tag,
              mediaSec: r2(st.mediaSec),
              grad: r2(frame.grad),
              std: r2(frame.std),
              mean: r2(frame.mean),
            });
          }
        }
        if (st.trackVisible) emptyPoll.emptyTrackVisiblePolls++;
        if (st.manifestItems > 0) emptyPoll.emptyManifestItemPolls++;
        if (st.trackVisible && st.manifestItems > 0) {
          emptyPoll.emptyProjectedGhosts++;
          if (emptyPoll.emptyProjectedGhosts <= 3) {
            log(`EMPTY-FRAME GHOST detected: section=${tag} media=${r2(st.mediaSec)}s track=${st.trackKeyframe} active=${st.activeKeyframe} items=${st.manifestItems}`);
          }
        }
      } catch { /* ignore */ } finally { emptyPollBusy = false; }
    }, 250);
    activeRun.timers.push(emptyPollTimer);

    let scene2QuestionSentAt = 0;
    let arrowFirstSeen = null;
    let offscreenArrowFirstSeen = null;
    let arrowWatchBusy = false;
    arrowWatchTimer = setInterval(async () => {
      if (arrowWatchBusy) return;
      arrowWatchBusy = true;
      try {
        const st = await page.evaluate((targetId) => {
          const o = document.querySelector('[data-testid="live-compare-overlay"]');
          if (!o) return null;
          return {
            at: Date.now(),
            guidance: o.getAttribute('data-direction-guidance') === 'true',
            direction: o.getAttribute('data-direction') || '',
            label: o.getAttribute('data-direction-label') || '',
            targetItemId: o.getAttribute('data-target-item-id') || '',
            offscreen: o.getAttribute('data-offscreen-arrow') === 'true',
            offscreenLabel: o.getAttribute('data-offscreen-arrow-label') || '',
            targetMatches: (o.getAttribute('data-target-item-id') || '') === targetId,
          };
        }, target.itemId).catch(() => null);
        if (!st) return;
        if (!arrowFirstSeen && st.guidance && (st.targetMatches || st.targetItemId === target.itemId) && st.label) {
          arrowFirstSeen = st;
          log(`direction arrow first seen ${st.at - scene2QuestionSentAt}ms after Scene 2 question (direction=${st.direction} label="${st.label}")`);
        }
        if (!offscreenArrowFirstSeen && st.offscreen && st.offscreenLabel) {
          offscreenArrowFirstSeen = st;
        }
        if (arrowFirstSeen && arrowWatchTimer) {
          clearInterval(arrowWatchTimer);
          arrowWatchTimer = null;
        }
      } catch { /* ignore */ } finally { arrowWatchBusy = false; }
    }, 60);
    activeRun.timers.push(arrowWatchTimer);

    const scene2Question = `I moved to a different shelf, so the ${target.label} from earlier is out of view. Please find that food in the session inventory and call highlight with its inventory item id so the directional arrow guides me back.`;
    const s2OutStart = ws.outputText.length;
    const s2TurnsBefore = ws.turnCompletes.length;
    const s2HighlightsBefore = ws.highlightToolCalls.length;
    let s2ModelAtSend = ws.ready.length ? ws.ready[ws.ready.length - 1].model : null;
    const s2ReconnectResends = [];
    scene2QuestionSentAt = Date.now();
    const s2TurnInfo = await sendLiveTurnWithReconnect(scene2Question, {
      highlightSince: s2HighlightsBefore,
      turnSince: s2TurnsBefore,
      timeoutMs: 35000,
      label: 'real Gemini Live Scene 2 request turn / highlight',
    });
    if (s2TurnInfo.resends.length) {
      s2ReconnectResends.push(...s2TurnInfo.resends);
      const lastModel = s2TurnInfo.resends[s2TurnInfo.resends.length - 1].model;
      if (lastModel) s2ModelAtSend = lastModel;
    }
    let s2Calls = ws.highlightToolCalls.slice(s2HighlightsBefore);
    let s2RawIds = s2Calls.flatMap((c) => Array.isArray(c.args) ? c.args : []);
    let targetHighlightedByVoice = s2RawIds.includes(target.itemId);
    let s2Attempts = 1;
    for (let attempt = 0; !targetHighlightedByVoice && attempt < 3; attempt++) {
      s2Attempts += 1;
      log(`scene 2 target not highlighted yet (calls=${JSON.stringify(s2RawIds)}); sending real follow-up attempt ${attempt + 1} with inventory itemId ${target.itemId}`);
      const followText = attempt === 0
        ? `Please use highlight(ids=["${target.itemId}"]) for the off-screen ${target.label} in the session inventory.`
        : `Call the highlight tool now: highlight(ids=["${target.itemId}"]). Do not reply without calling highlight.`;
      const hlBefore = ws.highlightToolCalls.length;
      const turnsBeforeFollow = ws.turnCompletes.length;
      const followInfo = await sendLiveTurnWithReconnect(followText, {
        highlightSince: hlBefore,
        turnSince: turnsBeforeFollow,
        timeoutMs: 15000,
        label: `Scene 2 highlight(ids) follow-up ${attempt + 1}`,
      });
      if (followInfo.resends.length) s2ReconnectResends.push(...followInfo.resends);
      s2Calls = ws.highlightToolCalls.slice(s2HighlightsBefore);
      s2RawIds = s2Calls.flatMap((c) => Array.isArray(c.args) ? c.args : []);
      targetHighlightedByVoice = s2RawIds.includes(target.itemId);
    }
    if (!targetHighlightedByVoice) {
      log(`real voice still did not target ${target.itemId}; falling back to user-selected inventory item tap`);
    }
    const s2Answer = await waitStableOutput(s2OutStart, 4000);
    let guidanceAttrs = null;
    let scene2TapAt = null;
    try {
      await waitUntil(async () => {
        const a = await sampleAttrs('scene2-guidance');
        if (!a) return false;
        guidanceAttrs = a;
        const targetActive = a.targetItemId === target.itemId;
        return targetActive && a.directionGuidance === 'true' && !!a.direction && !!a.directionLabel;
      }, { timeoutMs: 10000, intervalMs: 100, label: 'directional guidance for off-screen target' });
    } catch (err) {
      if (!targetHighlightedByVoice) {
        // User-selected inventory item fallback (still a real user request).
        await page.locator('#live-compare-inventory-toggle').click();
        scene2TapAt = Date.now();
        await page.locator(`[data-testid="live-compare-inventory-item-${target.itemId}"]`).click({ timeout: 5000 });
        await waitUntil(async () => {
          const a = await sampleAttrs('scene2-guidance-tap');
          if (!a) return false;
          guidanceAttrs = a;
          return a.targetItemId === target.itemId && a.directionGuidance === 'true' && !!a.direction && !!a.directionLabel;
        }, { timeoutMs: 8000, intervalMs: 100, label: 'directional guidance after inventory tap' });
      } else {
        throw err;
      }
    }
    await sleep(300);
    await shoot('05_scene2_direction.png');
    if (!arrowFirstSeen) await sleep(250);
    clearInterval(arrowWatchTimer);
    arrowWatchTimer = null;
    const s2Media = await mediaTime();
    const acceptedBeforeRelock = Number(guidanceAttrs?.acceptedRelocks || 0);
    const s2TargetCall = ws.highlightToolCalls
      .slice(s2HighlightsBefore)
      .find((c) => Array.isArray(c.args) && c.args.includes(target.itemId));
    const s2TriggerAt = s2TargetCall?.at || scene2TapAt || scene2QuestionSentAt;
    const arrowSeenAt = arrowFirstSeen?.at || null;
    const arrowAppearanceMs = arrowSeenAt ? Math.max(0, Math.round(arrowSeenAt - s2TriggerAt)) : null;
    const arrowAppearanceFromQuestionMs = arrowSeenAt ? Math.max(0, Math.round(arrowSeenAt - scene2QuestionSentAt)) : null;
    const offscreenArrowAppearanceMs = offscreenArrowFirstSeen
      ? Math.max(0, Math.round(offscreenArrowFirstSeen.at - s2TriggerAt))
      : null;
    const scene2AttrsLatest = await sampleAttrs('scene2-post-guidance');
    const scene2LatencyCount = Number(scene2AttrsLatest?.highlightLatencyCount || 0);
    const scene2HighlightLatencyMs = scene2LatencyCount > s1HighlightLatencyCount
      && Number.isFinite(Number(scene2AttrsLatest?.lastHighlightLatencyMs))
      ? Number(scene2AttrsLatest.lastHighlightLatencyMs)
      : null;
    if (scene2HighlightLatencyMs != null) {
      check4LatencyMs = scene2HighlightLatencyMs;
      check4Source = 'scene2_on_screen_highlight';
    }
    result.steps.scene2 = {
      question: scene2Question,
      modelAtSend: s2ModelAtSend,
      answerText: s2Answer.slice(0, 1000),
      answerChars: s2Answer.length,
      highlightIdsRaw: s2RawIds,
      voiceHighlightedTarget: targetHighlightedByVoice,
      targetLabel: target.label,
      guidance: guidanceAttrs?.directionGuidance === 'true',
      direction: guidanceAttrs?.direction || '',
      directionLabel: guidanceAttrs?.directionLabel || '',
      targetItemId: guidanceAttrs?.targetItemId || '',
      attempts: s2Attempts,
      questionResends: s2ReconnectResends.length,
      reconnectResends: s2ReconnectResends,
      activeKeyframe: guidanceAttrs?.activeKeyframe || '',
      trackKeyframe: guidanceAttrs?.trackKeyframe || '',
      trackVisible: guidanceAttrs?.trackVisible || '',
      cameraPose: guidanceAttrs?.cameraPose || '',
      frameDeltaFromInitial: r2(scene2FrameDelta),
      mediaSec: r2(s2Media),
      acceptedRelocksBeforeReturn: acceptedBeforeRelock,
      arrowAppearanceMs,
      arrowAppearanceFromQuestionMs,
      offscreenArrowAppearanceMs,
      arrowFirstSeen: arrowFirstSeen ? {
        atEpoch: arrowFirstSeen.at,
        direction: arrowFirstSeen.direction,
        label: arrowFirstSeen.label,
        targetItemId: arrowFirstSeen.targetItemId,
      } : null,
      offscreenArrowFirstSeen: offscreenArrowFirstSeen ? {
        atEpoch: offscreenArrowFirstSeen.at,
        label: offscreenArrowFirstSeen.offscreenLabel,
      } : null,
      highlightToolCallAt: s2TargetCall?.at || null,
      highlightTriggerAt: s2TriggerAt,
      questionSentAt: scene2QuestionSentAt,
      targetRevisitWindow: targetRevisit,
      scene2HighlightLatencyMs,
      screenshot: '05_scene2_direction.png',
    };
    log(`scene 2 guidance: target=${guidanceAttrs?.targetItemId} direction=${guidanceAttrs?.direction} label="${guidanceAttrs?.directionLabel}" media=${r2(s2Media)}s arrowAppearance=${arrowAppearanceMs}ms (fromQuestion=${arrowAppearanceFromQuestionMs}ms offscreen=${offscreenArrowAppearanceMs}ms)`);

    // Scene 2: real return pan back -> relock target keyframe, 0 wrong relocks,
    // target food pulses highlighted and the direction guidance disappears.
    let relockAttrs = null;
    const relockTimeline = [];
    const relockStart = Date.now();
    let revisitAnchorAt = null;
    let revisitAnchorMedia = null;
    let relockAt = null;
    let relockReachedMedia = null;
    const relockStartMedia = await mediaTime();
    // Stop at the end of the real scene timeline (never accept a looped replay
    // of the y4m after TOTAL_SECONDS).
    const relockTimeoutMs = Math.max(1500, Math.ceil((TOTAL_SECONDS - relockStartMedia) * 1000));
    await waitUntil(async () => {
      const a = await sampleAttrs('relock-poll');
      if (!a) return false;
      const mt = await mediaTime();
      const now = Date.now();
      if (!revisitAnchorAt && mt >= RETURN_PHASE.startSec) {
        revisitAnchorAt = now;
        revisitAnchorMedia = mt;
        log(`return pan entered revisit phase at media=${r2(mt)}s (preferred target window ${target.targetSourceKeyframe || target.targetSourceSection || 'unknown'})`);
      }
      const hl = String(a.highlightedIds || '').split(',');
      const prev = relockTimeline[relockTimeline.length - 1];
      const statusKey = `${a.trackStatus}|${a.rejectedRelocks}|${a.acceptedRelocks}`;
      if (!prev || prev.trackKeyframe !== a.trackKeyframe || prev.activeKeyframe !== a.activeKeyframe || prev.trackVisible !== a.trackVisible || prev.directionGuidance !== a.directionGuidance || prev.statusKey !== statusKey) {
        relockTimeline.push({
          atMs: now - relockStart,
          mediaSec: r2(mt),
          trackKeyframe: a.trackKeyframe,
          activeKeyframe: a.activeKeyframe,
          trackVisible: a.trackVisible,
          trackStatus: a.trackStatus,
          directionGuidance: a.directionGuidance,
          highlightedIds: a.highlightedIds,
          acceptedRelocks: a.acceptedRelocks,
          rejectedRelocks: a.rejectedRelocks,
          wrongRelocks: a.wrongRelocks,
          statusKey,
        });
        log(`relock watch: media=${r2(mt)}s trackKf=${a.trackKeyframe} activeKf=${a.activeKeyframe} visible=${a.trackVisible} status=${a.trackStatus} rej=${a.rejectedRelocks} guidance=${a.directionGuidance} highlighted=${a.highlightedIds} accepted=${a.acceptedRelocks}`);
      }
      const ok = a.trackVisible === 'true'
        && a.trackKeyframe === target.keyframeId
        && a.activeKeyframe === target.keyframeId
        && hl.includes(target.localId)
        && a.directionGuidance === 'false';
      if (ok) {
        relockAttrs = a;
        relockAt = now;
        relockReachedMedia = mt;
      }
      return ok;
    }, { timeoutMs: relockTimeoutMs, intervalMs: 100, label: 'return pan relock target keyframe + pulsing target highlight' });
    const relockMedia = await mediaTime();
    if (relockReachedMedia != null && relockReachedMedia > TOTAL_SECONDS + 0.5) {
      throw new Error(`target relock matched a looped replay after the scene timeline ended (media=${r2(relockReachedMedia)}s)`);
    }
    await sleep(350);
    await shoot('06_relock_target.png');
    clearInterval(emptyPollTimer);
    emptyPollTimer = null;
    const relockAfter = await sampleAttrs('relock-after');
    const relockFromRevisitWindowMs = revisitAnchorAt && relockAt
      ? Math.max(0, relockAt - revisitAnchorAt)
      : null;
    const relockElapsedMs = relockAt ? Math.max(0, relockAt - relockStart) : Date.now() - relockStart;
    const highlightRelockRenderMs = s2TargetCall?.at && relockAt ? Math.max(0, relockAt - s2TargetCall.at) : null;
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
      elapsedMs: relockElapsedMs,
      relockMs: relockFromRevisitWindowMs,
      relockFromRevisitWindowStartMs: relockFromRevisitWindowMs,
      relockElapsedFromReturnPhaseMs: relockElapsedMs,
      revisitWindow: targetRevisit,
      revisitAnchorMediaSec: round1(revisitAnchorMedia),
      relockMediaSec: round1(relockReachedMedia),
      highlightRelockRenderMs,
      timeline: relockTimeline,
      screenshot: '06_relock_target.png',
    };
    log(`relocked target ${target.keyframeId}: track=${relockAttrs?.trackKeyframe} active=${relockAttrs?.activeKeyframe} highlighted=${relockAttrs?.highlightedIds} accepted ${acceptedBeforeRelock}->${relockAfter?.acceptedRelocks} wrong=${relockAfter?.wrongRelocks} media=${r2(relockMedia)}s relockFromWindow=${relockFromRevisitWindowMs}ms`);

    // Capture final overlay attributes before freeze/handoff (overlay unmounts after handoff).
    const preFreezeAttrs = await sampleAttrs('pre-freeze');

    // Freeze & Photo Compare handoff on the relocked frame.
    const overlayStillOpen = (await overlay.count()) > 0;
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
    const finalAttrs = preFreezeAttrs || await sampleAttrs('final') || relockAfter;
    result.finalAttrs = finalAttrs;

    // Snapshot Scene 2 stream events and empty-frame ghost checks after relock.
    const finalStreamRaw = await page.evaluate(() => window.__liveCompareStreamScans || []).catch(() => []);
    const finalStreamSummary = summarizeStreamScenes(finalStreamRaw, CACHED_MANIFEST.timeline);
    // Refresh Scene 1 metrics once the tour is over so every request that
    // started inside [0, SCENE1_DURATION) has completed its Pass 1/Pass 2
    // events (the early post-voice snapshot may still have had an in-flight
    // last Scene 1 scan).
    result.steps.scene1Metrics = {
      ...finalStreamSummary.scene1,
      uniqueFoods: inventoryUniqueFoods,
      inventoryItems: inventoryItems.length,
      uniqueKeyframes: result.inventory.uniqueKeyframes,
      check4HighlightRenderMs: s1HighlightRenderMs,
      check4Source: s1LiveHighlightRenderMs != null ? 'scene1_on_screen_highlight' : check4Source,
      scene1LiveHighlightRenderMs: s1LiveHighlightRenderMs,
      warmupHighlightRenderMs: Number.isFinite(Number(result.steps.check4Warmup?.latencyMs)) ? Number(result.steps.check4Warmup.latencyMs) : null,
      highlightLatencyCount: s1HighlightLatencyCount,
    };
    log(`scene 1 final metrics: streams=${result.steps.scene1Metrics.streamScans} pass1=${result.steps.scene1Metrics.pass1CompleteCount} pass2=${result.steps.scene1Metrics.pass2CompleteCount} ttfi=${result.steps.scene1Metrics.ttfiMs}ms recall=${result.steps.scene1Metrics.recall} (${result.steps.scene1Metrics.recallFoundGroups}/${result.steps.scene1Metrics.recallExpectedGroups}) sections=${JSON.stringify(result.steps.scene1Metrics.perSectionScanCount)} errors=${JSON.stringify(result.steps.scene1Metrics.errors)}`);
    const check4RenderMs = check4LatencyMs != null && Number.isFinite(Number(check4LatencyMs))
      ? Number(check4LatencyMs)
      : s1HighlightRenderMs;
    result.steps.scene2Metrics = {
      ...finalStreamSummary.scene2,
      emptyProjectionGhosts: emptyPoll.emptyProjectedGhosts,
      emptyProjectedGhosts: emptyPoll.emptyProjectedGhosts,
      emptyGhosts: finalStreamSummary.scene2.emptyScanGhosts + emptyPoll.emptyProjectedGhosts,
      emptyPoll: {
        polls: emptyPoll.polls,
        emptyWindowPolls: emptyPoll.emptyWindowPolls,
        emptyTrackVisiblePolls: emptyPoll.emptyTrackVisiblePolls,
        emptyManifestItemPolls: emptyPoll.emptyManifestItemPolls,
        emptyWindowsSeen: emptyPoll.emptyWindowsSeen,
        emptyWindowFrames: emptyPoll.emptyWindowFrames,
      },
      arrowAppearanceMs: result.steps.scene2?.arrowAppearanceMs ?? null,
      arrowAppearanceFromQuestionMs: result.steps.scene2?.arrowAppearanceFromQuestionMs ?? null,
      offscreenArrowAppearanceMs: result.steps.scene2?.offscreenArrowAppearanceMs ?? null,
      check4HighlightRenderMs: Number.isFinite(check4RenderMs) ? check4RenderMs : null,
      check4HighlightSource: Number.isFinite(check4RenderMs) ? (check4Source || 'unknown') : null,
      check4Warmup: result.steps.check4Warmup || null,
      highlightRelockRenderMs: result.steps.relock?.highlightRelockRenderMs ?? null,
      relockMs: result.steps.relock?.relockMs ?? null,
      relockElapsedFromReturnPhaseMs: result.steps.relock?.relockElapsedFromReturnPhaseMs ?? null,
      wrongRelocks: Number(finalAttrs?.wrongRelocks || 0),
      direction: result.steps.scene2?.direction || '',
      directionLabel: result.steps.scene2?.directionLabel || '',
      targetLabel: target.label,
    };
    log(`scene 2 metrics: arrow=${result.steps.scene2Metrics.arrowAppearanceMs}ms relockMs=${result.steps.scene2Metrics.relockMs}ms check4=${result.steps.scene2Metrics.check4HighlightRenderMs}ms emptyGhosts=${result.steps.scene2Metrics.emptyGhosts} (scan=${finalStreamSummary.scene2.emptyScanGhosts} projected=${emptyPoll.emptyProjectedGhosts}) wrongRelocks=${result.steps.scene2Metrics.wrongRelocks} scans=${finalStreamSummary.scene2.streamScans}`);
    result.consoleErrors = consoleErrors;
    result.ignoredConsoleErrors = ignoredConsoleErrors;
    result.pageErrors = pageErrors;
    result.catalogRequests = catalogRequests;
    result.externalRequests = externalRequests;

    // Evaluate checks while full scan bodies are still attached. The live
    // listener collects into `scanResponses`; mirror it onto `result` before
    // computeChecks (the final stored copy below strips bulky bodies).
    result.scanResponses = scanResponses;
    const { checks, rank1Labels, initialTopLabel } = computeChecks(result);
    result.rank1Labels = rank1Labels;
    result.initialTopLabel = initialTopLabel;
    result.checks = checks;
    result.passed = Object.values(checks).every(Boolean);

    result.scanResponses = scanResponses.map(({ body, ...rest }) => ({
      ...rest,
      summary: body?.summary || '',
      itemDetails: (body?.items || []).map((it) => ({ id: it.id, label: it.label, box_2d: it.box_2d })),
    }));
    if (scanResponses.length > 0) {
      result.steps.initialScan.body = scanResponses[0].body;
    }

    await withDeadline(context.close(), 8000, 'context_close').catch(() => {});
    context = null;
    activeRun.context = null;
    await withDeadline(browser.close(), 10000, 'browser_close').catch(() => {});
    browser = null;
    activeRun.browser = null;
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
      log(`WARN — 2-scene benchmark checks not all green: ${Object.entries(checks).filter(([, v]) => !v).map(([k]) => k).join(', ')}`);
      process.exitCode = 2;
    } else {
      log('PASS — real moving-video 2-scene Live Compare speed benchmark completed');
    }
  } catch (err) {
    if (mappingWatch) { try { clearInterval(mappingWatch); } catch { /* ignore */ } mappingWatch = null; }
    if (emptyPollTimer) { try { clearInterval(emptyPollTimer); } catch { /* ignore */ } emptyPollTimer = null; }
    if (arrowWatchTimer) { try { clearInterval(arrowWatchTimer); } catch { /* ignore */ } arrowWatchTimer = null; }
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
    try { if (context) await withDeadline(context.close(), 8000, 'context_close_catch'); } catch { /* ignore */ }
    context = null;
    activeRun.context = null;
    try { if (browser) await withDeadline(browser.close(), 10000, 'browser_close_catch'); } catch { /* ignore */ }
    browser = null;
    activeRun.browser = null;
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
    if (mappingWatch) { try { clearInterval(mappingWatch); } catch { /* ignore */ } mappingWatch = null; }
    if (emptyPollTimer) { try { clearInterval(emptyPollTimer); } catch { /* ignore */ } emptyPollTimer = null; }
    if (arrowWatchTimer) { try { clearInterval(arrowWatchTimer); } catch { /* ignore */ } arrowWatchTimer = null; }
    try { clearTimeout(watchdogTimer); } catch { /* ignore */ }
    if (serverProc) {
      try { process.kill(-serverProc.pid, 'SIGTERM'); } catch { /* ignore */ }
      try { serverProc.kill('SIGTERM'); } catch { /* ignore */ }
      const exited = await Promise.race([
        new Promise((resolve) => serverProc.once('exit', () => resolve(true))),
        sleep(1200).then(() => false),
      ]);
      try { process.kill(-serverProc.pid, 'SIGKILL'); } catch { /* ignore */ }
      try { serverProc.kill('SIGKILL'); } catch { /* ignore */ }
      log(`stopped local server${exited ? '' : ' (forced SIGKILL)'}`);
      activeRun.serverProc = null;
    }
    if (activeRun.serverOutFd !== null) {
      try { fs.closeSync(activeRun.serverOutFd); } catch { /* ignore */ }
      activeRun.serverOutFd = null;
    }
    activeRun.timers = [];
    if (!KEEP_Y4M && fs.existsSync(Y4M_PATH)) {
      try { fs.rmSync(Y4M_PATH, { force: true }); log(`removed temporary y4m (${(y4m.bytes / 1e6).toFixed(1)}MB)`); } catch { /* ignore */ }
    }
  }
  if (process.exitCode && result.rawVideo) {
    console.log(`raw video preserved at ${result.rawVideo}`);
  }
  // Explicit exit: never let a lingering Playwright/socket/child handle hold
  // an already-finished (or failed) run open past its result write.
  const exitCode = Number(process.exitCode || 0);
  process.exit(exitCode);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[poc] fatal: ${err?.stack || err}`);
    emergencyShutdown(1, `fatal: ${err?.message || err}`);
  });
}
