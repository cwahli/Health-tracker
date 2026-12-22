#!/usr/bin/env node
/**
 * Contract #934 / M0b #936 — live compare clip tracker + keyframe scan benchmark.
 *
 * Run with the repo's TS loader:
 *
 *   node --import tsx scripts/bench-live-compare-m0b.mjs
 *   node --import tsx scripts/bench-live-compare-m0b.mjs --tracker-only
 *   node --import tsx scripts/bench-live-compare-m0b.mjs --scan-only --resolutions=1024,1280
 *   node --import tsx scripts/bench-live-compare-m0b.mjs --fps=30 --clips=compressed,shake
 *
 * Part 1 (tracker): replays `.cache/live-compare/live_food_720p.mp4` and its
 * synthetic shake variant through the pure-TS whole-scene tracker
 * (ORB/rBRIEF + RANSAC homography + One-Euro smoothing + multi-keyframe cache).
 * Measures processing FPS, jitter reduction, overlay attachment on scanned
 * sections, empty-frame ghost overlay rejection, revisit relock latency and
 * wrong-item relocks (must be 0).
 *
 * Part 2 (keyframe scan): runs M0a `food_compare_live` over the 12 extracted
 * keyframes at 1024px vs 1280px long edge. Measures latency, item counts,
 * label group recall, box_2d validity + cross-resolution IoU and empty-scene
 * rejection. Zero barcode / Open Food Facts / external catalog calls.
 *
 * GEMINI_API_KEY is read from the environment, or (when unset) loaded at
 * runtime from /home/agentuser/apps/Health-tracker/.env without printing it.
 * Outputs are gitignored cache assets except the compact JSON/MD reports passed
 * with --out / --mdOut.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, '.cache/live-compare');
const MANIFEST_PATH = path.join(CACHE_DIR, 'manifest.json');
const DEFAULT_OUT = path.join(ROOT, 'golden/meal/Meal_03_compare/m0b/bench_report.json');
const DEFAULT_MD = path.join(ROOT, 'golden/meal/Meal_03_compare/m0b/bench_report.md');

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : true;
}

const FPS = Number(arg('fps', 30));
const CLIPS = String(arg('clips', 'compressed,shake')).split(',').map((s) => s.trim()).filter(Boolean);
const RESOLUTIONS = String(arg('resolutions', '1024,1280')).split(',').map(Number).filter((n) => n > 0);
const TOP_N = Number(arg('topN', 5));
const WORST = Number(arg('worst', 2));
const MODEL = String(arg('model', 'gemini-3.5-flash-lite'));
const TRACKER_ONLY = Boolean(arg('tracker-only', false));
const SCAN_ONLY = Boolean(arg('scan-only', false));
const DRY_SCAN = Boolean(arg('dry-scan', false));
const OUT = path.resolve(ROOT, String(arg('out', path.relative(ROOT, DEFAULT_OUT))));
const MD_OUT = path.resolve(ROOT, String(arg('mdOut', path.relative(ROOT, DEFAULT_MD))));

// Same patient profile as scripts/bench-live-compare-m0a.mjs (M0a benchmark
// identity) so shelf/food comparisons are apples-to-apples.
const BENCH_PROFILE = {
  name: 'Clinical Benchmark Patient', age: 38, gender: 'male', weight: 78, height: 175, language: 'en',
  dailyNutrientTargets: {
    calories: 1800, saturatedFat: 20, sodium: 2300, protein: 120, carbohydrates: 200,
    totalFibre: 30, addedSugar: 30, potassium: 3500, solubleFibre: 7, transFat: 0,
  },
  topNutrientsToMonitor: ['saturatedFat', 'addedSugar', 'calories', 'sodium', 'protein'],
  threeDayExcesses: {
    saturatedFat: 38, addedSugar: 50, calories: 39, sodium: 30,
    protein: -17, totalFibre: -26, carbohydrates: 32,
  },
};

// Keyword groups for label-group recall (curated in scripts/bench-live-compare-m0b.mjs
// and independently reviewed by the M0b scorer). A group counts as found when any
// emitted item label contains at least one keyword token.
const KEYFRAME_EXPECTATIONS = {
  kf01: { groups: [['olive'], ['feta', 'cheese'], ['salami', 'chorizo', 'sausage', 'meat'], ['dip', 'hummus', 'pesto', 'tzatziki']], note: 'door packs: green/black olives, feta/cheese, cured meat, dip' },
  kf02: { groups: [['olive'], ['jam', 'honey', 'mustard', 'sauce', 'pesto', 'tahini', 'spread'], ['mayonnaise', 'mayo', 'dressing', 'sauce'], ['bottle', 'oil', 'vinegar', 'soy', 'juice']], note: 'top shelf jars, sauces & bottles' },
  kf03: { groups: [['bun', 'bread', 'cake', 'pastry'], ['container', 'tub', 'butter', 'margarine', 'spread'], ['bag', 'salad', 'vegetable', 'lettuce', 'greens']], note: 'black bun/cake, yellow container, green bag' },
  kf04: { groups: [['can', 'soda', 'cola', 'drink', 'energy']], note: 'red & blue cans on top shelf' },
  kf05: { groups: [['fish', 'salmon', 'fillet', 'chicken', 'meat'], ['pack', 'bag', 'wrap', 'dumpling', 'frozen', 'fillet']], note: 'freezer fish/chicken/white packs' },
  kf06: { groups: [['fries', 'potato', 'chips', 'frozen', 'vegetable', 'mix', 'bag']], note: 'red Full Open Box frozen bag' },
  kf07: { groups: [], nearEmpty: true, maxItems: 2, note: 'near-empty white drawer lid' },
  kf08: { groups: [['pea', 'bean', 'broccoli', 'cauliflower', 'vegetable', 'spinach', 'green', 'mixed']], note: 'green frozen vegetable packs' },
  kf09: { groups: [['shrimp', 'prawn', 'seafood'], ['meat', 'beef', 'pork', 'chicken', 'steak', 'ribs']], note: 'shrimp & meat packs' },
  kf10: { groups: [], empty: true, maxItems: 0, note: 'empty metal fridge panel' },
  kf11: { groups: [], empty: true, maxItems: 0, note: 'empty fridge door bin' },
  kf12: { groups: [['olive'], ['jam', 'honey', 'mustard', 'sauce', 'pesto', 'tahini', 'spread'], ['mayonnaise', 'mayo', 'dressing', 'sauce'], ['bottle', 'oil', 'vinegar', 'soy', 'juice']], note: 'top shelf revisit' },
};

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function round(n, d = 2) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return n;
  const p = 10 ** d;
  return Math.round(n * p) / p;
}
const pct = (a, b, d = 1) => (b ? round((100 * a) / b, d) : null);

// ── Part 1: tracker benchmark ────────────────────────────────────────────────

async function loadGray(file) {
  const { data, info } = await sharp(file).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

function decodeGrayFrames(file, fps, w, h) {
  const res = spawnSync('ffmpeg', [
    '-v', 'error', '-i', file, '-vf', `fps=${fps},scale=${w}:${h}`,
    '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
  ], { maxBuffer: 2 * 1024 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`ffmpeg decode failed for ${file}: ${String(res.stderr || '').slice(0, 300)}`);
  const frameSize = w * h;
  const total = Math.floor(res.stdout.length / frameSize);
  return { buf: res.stdout, frameSize, total, width: w, height: h, fps };
}

async function runTrackerBench(manifest, clipKey, trackerMod) {
  const clipMeta = clipKey === 'shake' ? manifest.outputs.shake : manifest.outputs.working;
  const clipFile = path.join(ROOT, clipMeta.file);
  if (!fs.existsSync(clipFile)) throw new Error(`missing working clip ${clipFile}; run scripts/fetch-live-compare-clip.mjs`);

  const { MultiKeyframeSceneTracker, extractOrbFeatures, computeSceneHomographyRelock } = trackerMod;
  const tracker = new MultiKeyframeSceneTracker();
  const registered = [];
  for (const k of manifest.keyframes) {
    if (k.empty) continue; // empty frames must not be reference-shelves for overlays
    const g = await loadGray(path.join(CACHE_DIR, k.file));
    // Near-empty keyframe kf07 would produce no item boxes in a real scan.
    const boxes = k.kind === 'near_empty' || k.nearEmpty ? [] : [{ id: `${k.id}_items`, label: k.label, x: 0.22, y: 0.28, w: 0.56, h: 0.44 }];
    tracker.addKeyframe({ id: k.id, section: k.section, label: k.label, gray: g.data, width: g.width, height: g.height, boxes });
    registered.push(k.id);
  }

  // Plane size for the tracker benchmark: 480px long edge (source is 720x1280).
  const DEC_W = 270;
  const DEC_H = 480;
  const decoded = decodeGrayFrames(clipFile, FPS, DEC_W, DEC_H);
  const timeline = manifest.timeline || [];

  const spanAt = (t) => timeline.find((s) => t >= s.start && t < s.end) || null;
  const allowedOf = (span) => (Array.isArray(span.allowed) ? span.allowed : span.keyframe ? [span.keyframe] : []);

  let trackedFrames = 0;
  let relockCount = 0;
  let scannedFrames = 0;
  let scannedTracked = 0;
  let scannedCorrect = 0;
  let scannedOverlay = 0;
  let emptyFrames = 0;
  let emptyTracked = 0;
  let emptyOverlay = 0;
  let wrongItemRelocks = 0;
  let wrongVisibleFrames = 0;
  let summedMs = 0;
  const frameMs = [];
  const relockEvents = [];
  const wrongEvents = [];
  const revisitLatency = [];
  const revisitFirstSeen = new Map();
  // Jitter energy over consecutive tracked frames of the same keyframe.
  let prev = null;
  let jitterRaw = 0;
  let jitterSmooth = 0;
  let jitterPairs = 0;

  for (let f = 0; f < decoded.total; f++) {
    const t = f / FPS;
    const gray = new Uint8Array(decoded.buf.buffer, decoded.buf.byteOffset + f * decoded.frameSize, decoded.frameSize);
    const t0 = process.hrtime.bigint();
    const res = tracker.processFrame(gray, DEC_W, DEC_H, Math.round(f * 1000 / FPS));
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    summedMs += ms;
    frameMs.push(ms);

    if (res.tracked) trackedFrames++;
    if (res.relocked) {
      relockCount++;
      relockEvents.push({
        t: round(t, 2), keyframeId: res.keyframeId, section: res.section, confidence: round(res.confidence, 2),
        inliers: res.inliers, matches: res.matches, reason: res.reason,
      });
    }

    const span = spanAt(t);
    const visible = res.boxes.some((b) => b.visible);
    if (span && span.empty) {
      emptyFrames++;
      if (res.tracked) emptyTracked++;
      if (res.tracked && (res.boxes.length > 0 && visible)) emptyOverlay++;
      if (res.relocked && res.tracked) wrongItemRelocks++;
    } else if (span) {
      scannedFrames++;
      const allowed = allowedOf(span);
      const correct = Boolean(res.tracked && res.keyframeId && allowed.includes(res.keyframeId));
      if (res.tracked) scannedTracked++;
      if (correct) scannedCorrect++;
      if (correct && visible) scannedOverlay++;
      if (res.tracked && res.keyframeId && !allowed.includes(res.keyframeId) && visible) {
        wrongVisibleFrames++;
        if (wrongEvents.length < 40) {
          wrongEvents.push({ t: round(t, 2), span: span.section, expected: allowed, got: res.keyframeId, relocked: res.relocked, reason: res.reason });
        }
      }
      if (res.relocked && res.tracked && res.keyframeId && !allowed.includes(res.keyframeId)) {
        wrongItemRelocks++;
        if (wrongEvents.length < 40) {
          wrongEvents.push({ t: round(t, 2), span: span.section, expected: allowed, got: res.keyframeId, relocked: true, reason: res.reason });
        }
      }
      if (span.revisit && correct && !revisitFirstSeen.has(span.start)) {
        revisitFirstSeen.set(span.start, true);
        revisitLatency.push({
          spanStart: span.start, section: span.section, keyframeId: res.keyframeId,
          latencySec: round(Math.max(0, t - span.start), 2),
        });
      }
    }

    if (res.tracked && res.rawCorners && res.smoothedCorners) {
      if (prev && prev.keyframeId === res.keyframeId && !res.relocked) {
        const rdx = res.rawCorners[0] - prev.rawCorners[0];
        const rdy = res.rawCorners[1] - prev.rawCorners[1];
        const sdx = res.smoothedCorners[0] - prev.smoothedCorners[0];
        const sdy = res.smoothedCorners[1] - prev.smoothedCorners[1];
        jitterRaw += rdx * rdx + rdy * rdy;
        jitterSmooth += sdx * sdx + sdy * sdy;
        jitterPairs++;
      }
      prev = { keyframeId: res.keyframeId, rawCorners: res.rawCorners, smoothedCorners: res.smoothedCorners };
    } else {
      prev = null;
    }
  }

  const sortedMs = [...frameMs].sort((a, b) => a - b);
  const p95 = sortedMs[Math.floor(sortedMs.length * 0.95)] ?? 0;
  const jitterReductionPct = jitterRaw > 0 ? round((1 - jitterSmooth / jitterRaw) * 100, 1) : null;

  // Direct keyframe↔keyframe cross-scene sanity (repeated packaging must not cross-match).
  const featCache = new Map();
  const nonEmpty = manifest.keyframes.filter((k) => !k.empty);
  for (const k of nonEmpty) {
    const g = await loadGray(path.join(CACHE_DIR, k.file));
    featCache.set(k.id, extractOrbFeatures(g.data, g.width, g.height));
  }
  let crossScenePairs = 0;
  let crossSceneFalseMatches = 0;
  const crossSceneAllowed = new Set(['kf02:kf12', 'kf12:kf02']);
  for (const a of nonEmpty) {
    for (const b of nonEmpty) {
      if (a.id >= b.id) continue;
      crossScenePairs++;
      const r = computeSceneHomographyRelock(featCache.get(a.id), featCache.get(b.id));
      if (r.ok && !crossSceneAllowed.has(`${a.id}:${b.id}`)) crossSceneFalseMatches++;
    }
  }

  return {
    clip: clipKey,
    file: clipMeta.file,
    processWidth: DEC_W,
    processHeight: DEC_H,
    fps: FPS,
    frames: decoded.total,
    registeredKeyframes: registered,
    processingFps: round(1000 * decoded.total / summedMs, 1),
    avgFrameMs: round(summedMs / Math.max(1, decoded.total), 2),
    p95FrameMs: round(p95, 2),
    trackedPct: pct(trackedFrames, decoded.total),
    relockCount,
    scannedSpanFrames: scannedFrames,
    scannedTrackedPct: pct(scannedTracked, scannedFrames),
    scannedCorrectPct: pct(scannedCorrect, scannedFrames),
    overlayAttachmentPct: pct(scannedOverlay, scannedFrames),
    overlayAttachmentCount: scannedOverlay,
    emptySpanFrames: emptyFrames,
    emptyTrackedFrames: emptyTracked,
    emptyGhostOverlayFrames: emptyOverlay,
    wrongItemRelocks,
    wrongVisibleFrames,
    revisitLatency,
    jitterReductionPct,
    jitterPairs,
    rawJitterEnergy: round(jitterRaw / Math.max(1, jitterPairs), 3),
    smoothedJitterEnergy: round(jitterSmooth / Math.max(1, jitterPairs), 3),
    crossScenePairs,
    crossSceneFalseMatches,
    relockEvents,
    wrongEvents,
  };
}

// ── Part 2: food_compare_live keyframe scan benchmark ───────────────────────

function loadGeminiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  if (process.env.GOOGLE_API_KEY) return process.env.GOOGLE_API_KEY;
  const envPath = '/home/agentuser/apps/Health-tracker/.env';
  if (fs.existsSync(envPath)) {
    const text = fs.readFileSync(envPath, 'utf8');
    const m = text.match(/^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*(.*)\s*$/m);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
  }
  throw new Error('GEMINI_API_KEY not set and not found in /home/agentuser/apps/Health-tracker/.env');
}

async function resizedPayload(fileAbs, longEdge) {
  const buf = fs.readFileSync(fileAbs);
  const meta = await sharp(buf).metadata();
  const long = Math.max(meta.width || 1, meta.height || 1);
  const scale = longEdge / long;
  const resized = scale < 1
    ? await sharp(buf).resize({ width: Math.round((meta.width || 1) * scale), withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()
    : buf;
  return `data:image/jpeg;base64,${resized.toString('base64')}`;
}

function tokens(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length > 1);
}
function groupFound(label, keywords) {
  const toks = tokens(label);
  return keywords.some((kw) => toks.some((tok) => tok === kw || tok.includes(kw) || kw.includes(tok)));
}
function boxArea(box) {
  if (!Array.isArray(box) || box.length !== 4) return 0;
  const [y0, x0, y1, x1] = box;
  return Math.max(0, (y1 - y0) / 1000) * Math.max(0, (x1 - x0) / 1000);
}
function validBox(box) {
  if (!Array.isArray(box) || box.length !== 4) return false;
  const [y0, x0, y1, x1] = box;
  if (![y0, x0, y1, x1].every((v) => Number.isFinite(v) && v >= 0 && v <= 1000)) return false;
  if (y1 <= y0 || x1 <= x0) return false;
  const area = boxArea(box);
  return area >= 0.004 && area <= 0.85;
}
function iou(a, b) {
  if (!validBox(a) || !validBox(b)) return 0;
  const [ay0, ax0, ay1, ax1] = a; const [by0, bx0, by1, bx1] = b;
  const y0 = Math.max(ay0, by0), x0 = Math.max(ax0, bx0);
  const y1 = Math.min(ay1, by1), x1 = Math.min(ax1, bx1);
  if (y1 <= y0 || x1 <= x0) return 0;
  const inter = ((y1 - y0) * (x1 - x0)) / 1e6;
  const areaA = ((ay1 - ay0) * (ax1 - ax0)) / 1e6;
  const areaB = ((by1 - by0) * (bx1 - bx0)) / 1e6;
  return inter / (areaA + areaB - inter || 1);
}

async function runScanBench(manifest) {
  const { runLiveCompareScan } = await import('../src/server/food/liveCompareScan.ts');
  let ai = null;
  let lastUsage = null;
  if (!DRY_SCAN) {
    const apiKey = loadGeminiKey();
    ai = new GoogleGenAI({ apiKey });
  }
  const callUnifiedLLM = async (args) => {
    const parts = (args.imagePayloads || []).map((p) => ({
      inlineData: { mimeType: 'image/jpeg', data: String(p).replace(/^data:[^;]+;base64,/, '') },
    }));
    parts.push({ text: args.promptText });
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await ai.models.generateContent({
          model: args.modelId || MODEL,
          contents: [{ role: 'user', parts }],
          config: {
            systemInstruction: args.systemInstruction,
            responseMimeType: args.responseMimeType,
            responseSchema: args.responseSchema,
            temperature: args.temperature,
            maxOutputTokens: args.maxOutputTokens,
          },
        });
        lastUsage = res.usageMetadata || null;
        return res.text;
      } catch (e) {
        lastErr = e;
        const msg = String(e?.message || e);
        if (!/503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|quota/i.test(msg) || attempt === 2) throw e;
        await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
      }
    }
    throw lastErr;
  };

  const rows = [];
  for (const k of manifest.keyframes) {
    const exp = KEYFRAME_EXPECTATIONS[k.id] || { groups: [] };
    for (const res of RESOLUTIONS) {
      const payload = await resizedPayload(path.join(CACHE_DIR, k.file), res);
      const bytes = Math.round((payload.length * 3) / 4);
      if (DRY_SCAN) {
        rows.push({ keyframeId: k.id, slug: k.slug, resolution: res, bytes, items: 0 });
        continue;
      }
      const t0 = Date.now();
      lastUsage = null;
      const out = await runLiveCompareScan({
        imagePayloads: [payload],
        userProfile: BENCH_PROFILE,
        dailyNutrientTargets: BENCH_PROFILE.dailyNutrientTargets,
        topN: TOP_N,
        worstCallouts: WORST,
        engine: MODEL,
        callUnifiedLLM,
      });
      const wallMs = Date.now() - t0;
      const labels = out.items.map((i) => i.label);
      const foundGroups = exp.groups.filter((g) => labels.some((l) => groupFound(l, g))).length;
      const groupRecall = exp.groups.length ? round(foundGroups / exp.groups.length, 2) : null;
      const boxesValid = out.items.filter((i) => validBox(i.box_2d)).length;
      const boxValidity = out.items.length ? round(boxesValid / out.items.length, 2) : 1;
      const boxAreas = out.items.map((i) => round(boxArea(i.box_2d), 3));
      const emptyPass = exp.empty ? out.items.length === 0 : null;
      const nearEmptyPass = exp.nearEmpty ? out.items.length <= (exp.maxItems ?? 2) : null;
      rows.push({
        keyframeId: k.id, slug: k.slug, resolution: res, bytes,
        latencyMs: wallMs, items: out.items.length, ranked: out.ranked.length,
        groupRecall, expectedGroups: exp.groups.length, foundGroups,
        boxValidity, boxAreas,
        emptyPass, nearEmptyPass, emptyError: Boolean(exp.empty) || Boolean(exp.nearEmpty),
        labels, rankedTop: out.ranked.slice(0, 3).map((r) => ({ rank: r.rank, level: r.level, id: r.id })),
        tokens: lastUsage?.totalTokenCount ?? null,
        itemsDetail: out.items.map((i) => ({ id: i.id, label: i.label, box_2d: i.box_2d })),
      });
      console.log(`[scan] ${k.id} @${res}px: ${wallMs}ms items=${out.items.length} groups=${foundGroups}/${exp.groups.length} boxValid=${boxValidity}${exp.empty ? ` emptyPass=${emptyPass}` : ''}`);
    }
  }

  // Cross-resolution box stability: match same label tokens between 1024 and 1280 runs.
  const crossRes = [];
  for (const k of manifest.keyframes) {
    const at1024 = rows.find((r) => r.keyframeId === k.id && r.resolution === RESOLUTIONS[0]);
    const at1280 = rows.find((r) => r.keyframeId === k.id && r.resolution === RESOLUTIONS[RESOLUTIONS.length - 1]);
    if (!at1024?.itemsDetail || !at1280?.itemsDetail) continue;
    const pairs = [];
    for (const a of at1024.itemsDetail) {
      const ta = new Set(tokens(a.label));
      let best = null; let bestScore = 0;
      for (const b of at1280.itemsDetail) {
        const tb = tokens(b.label);
        const overlap = tb.filter((t) => ta.has(t)).length;
        const score = overlap / Math.max(1, Math.min(ta.size, new Set(tb).size));
        if (score > bestScore) { bestScore = score; best = b; }
      }
      if (best && bestScore >= 0.5) pairs.push({ label: a.label, iou: round(iou(a.box_2d, best.box_2d), 2) });
    }
    crossRes.push({
      keyframeId: k.id, matchedPairs: pairs.length,
      meanIou: pairs.length ? round(pairs.reduce((s, p) => s + p.iou, 0) / pairs.length, 2) : null,
      pairs,
    });
  }

  const summaryByRes = {};
  for (const res of RESOLUTIONS) {
    const at = rows.filter((r) => r.resolution === res);
    const scanned = at.filter((r) => !r.emptyError);
    const empty = at.filter((r) => r.emptyPass !== null);
    const near = at.filter((r) => r.nearEmptyPass !== null);
    const groupRows = scanned.filter((r) => r.expectedGroups > 0);
    summaryByRes[res] = {
      calls: at.length,
      meanLatencyMs: at.length ? round(at.reduce((s, r) => s + (r.latencyMs || 0), 0) / at.length) : null,
      meanItemsPerKeyframe: scanned.length ? round(scanned.reduce((s, r) => s + r.items, 0) / scanned.length) : null,
      meanGroupRecall: groupRows.length ? round(groupRows.reduce((s, r) => s + r.groupRecall, 0) / groupRows.length, 2) : null,
      meanBoxValidity: scanned.length ? round(scanned.reduce((s, r) => s + r.boxValidity, 0) / scanned.length, 2) : null,
      emptySceneCalls: empty.length,
      emptySceneRejected: empty.filter((r) => r.emptyPass).length,
      emptySceneItemCounts: empty.map((r) => ({ keyframeId: r.keyframeId, items: r.items })),
      nearEmptyPass: near.length ? near.every((r) => r.nearEmptyPass) : null,
      nearEmptyItemCounts: near.map((r) => ({ keyframeId: r.keyframeId, items: r.items })),
      totalTokens: at.reduce((s, r) => s + (r.tokens || 0), 0),
    };
  }

  return { model: MODEL, topN: TOP_N, worstCallouts: WORST, resolutions: RESOLUTIONS, dry: DRY_SCAN, rows, crossRes, summaryByRes };
}

// ── Main ────────────────────────────────────────────────────────────────────

function markdownReport(report) {
  const lines = [];
  lines.push('# Live Compare M0b benchmark report');
  lines.push('');
  lines.push(`- Date: ${report.generatedAt}`);
  lines.push(`- Contract: #934 · M0b card: #936`);
  lines.push(`- Clip source: Google Drive \`${report.clipSource?.fileId || ''}\` (${report.clipSource?.name || 'live_food.mp4'}) — master never committed.`);
  lines.push('');

  if (report.tracker) {
    lines.push('## Part 1 — whole-scene tracker (pure-TS ORB/rBRIEF + RANSAC homography + One-Euro)');
    lines.push('');
    lines.push('| Clip | FPS | Frames | Proc FPS | Avg ms | P95 ms | Tracked % | Scanned tracked % | Scanned correct % | Overlay attach % | Empty frames | Empty ghost overlays | Wrong-item relocks | Wrong visible frames |');
    lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of report.tracker.clips) {
      lines.push(`| ${r.clip} | ${r.fps} | ${r.frames} | ${r.processingFps} | ${r.avgFrameMs} | ${r.p95FrameMs} | ${r.trackedPct} | ${r.scannedTrackedPct} | ${r.scannedCorrectPct} | ${r.overlayAttachmentPct} | ${r.emptySpanFrames} | ${r.emptyGhostOverlayFrames} | ${r.wrongItemRelocks} | ${r.wrongVisibleFrames} |`);
    }
    lines.push('');
    for (const r of report.tracker.clips) {
      lines.push(`### ${r.clip}`);
      lines.push('');
      lines.push(`- Registered keyframes: ${r.registeredKeyframes.join(', ')}`);
      lines.push(`- Jitter reduction (raw → One-Euro smoothed corner energy): ${r.jitterReductionPct}% (${r.rawJitterEnergy} → ${r.smoothedJitterEnergy}, ${r.jitterPairs} consecutive pairs)`);
      lines.push(`- Empty spans: ${r.emptySpanFrames} frames, tracked ${r.emptyTrackedFrames}, ghost overlays ${r.emptyGhostOverlayFrames}`);
      lines.push(`- Wrong-item relocks: ${r.wrongItemRelocks}; wrong visible frames: ${r.wrongVisibleFrames}`);
      lines.push(`- Cross-scene keyframe pairs: ${r.crossScenePairs}, false matches: ${r.crossSceneFalseMatches}`);
      lines.push(`- Revisit relock latency: ${r.revisitLatency.map((x) => `${x.section}@${x.spanStart}s → ${x.keyframeId} in ${x.latencySec}s`).join(' · ') || 'n/a'}`);
      if (r.wrongEvents?.length) {
        lines.push(`- Wrong/transition events (first ${Math.min(12, r.wrongEvents.length)}): ${r.wrongEvents.slice(0, 12).map((e) => `${e.t}s ${e.got} (expected ${e.expected.join('/')})`).join('; ')}`);
      }
      lines.push('');
    }
  }

  if (report.scan) {
    const s = report.scan;
    lines.push('## Part 2 — `food_compare_live` keyframe scan (1024px vs 1280px long edge)');
    lines.push('');
    lines.push(`- Model: \`${s.model}\` · topN=${s.topN} · worstCallouts=${s.worstCallouts}`);
    lines.push('');
    lines.push('| Keyframe | Res px | KB | Latency ms | Items | Group recall | Box validity | Empty pass | Labels |');
    lines.push('|---|---|---|---|---|---|---|---|---|');
    for (const r of s.rows) {
      if (s.dry) continue;
      lines.push(`| ${r.keyframeId} ${r.slug} | ${r.resolution} | ${round(r.bytes / 1024, 1)} | ${r.latencyMs} | ${r.items} | ${r.groupRecall === null ? '-' : r.groupRecall} (${r.foundGroups}/${r.expectedGroups}) | ${r.boxValidity} | ${r.emptyPass === null ? (r.nearEmptyPass === null ? '-' : `near:${r.nearEmptyPass}`) : r.emptyPass} | ${(r.labels || []).slice(0, 5).join('; ').slice(0, 180)} |`);
    }
    lines.push('');
    lines.push('### Summary by resolution');
    lines.push('');
    for (const res of s.resolutions) {
      const x = s.summaryByRes?.[res];
      if (!x) continue;
      lines.push(`- **${res}px**: calls ${x.calls} · mean latency ${x.meanLatencyMs ?? '-'} ms · mean items/keyframe ${x.meanItemsPerKeyframe ?? '-'} · mean group recall ${x.meanGroupRecall ?? '-'} · mean box validity ${x.meanBoxValidity ?? '-'} · empty-scene rejected ${x.emptySceneRejected}/${x.emptySceneCalls} (${x.emptySceneItemCounts.map((e) => `${e.keyframeId}:${e.items}`).join(', ')}) · near-empty pass ${x.nearEmptyPass}`);
    }
    const cross = s.crossRes || [];
    const withIou = cross.filter((c) => c.meanIou !== null);
    const meanIouAcross = withIou.length ? round(withIou.reduce((n, c) => n + c.meanIou, 0) / withIou.length, 2) : null;
    lines.push(`- **Cross-resolution box stability (same item 1024↔1280)**: mean IoU ${meanIouAcross ?? '-'} across ${withIou.reduce((n, c) => n + c.matchedPairs, 0)} matched items`);
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const report = {
    generatedAt: new Date().toISOString(),
    contract: '#934',
    card: '#936',
    clipSource: {
      driveFolderId: manifest.source.driveFolderId,
      fileId: manifest.source.fileId,
      name: manifest.source.name,
      sizeBytes: manifest.source.sizeBytes,
      sha256: manifest.source.sha256,
    },
    tracker: null,
    scan: null,
  };

  if (!SCAN_ONLY) {
    const trackerMod = await import('../src/liveCompare/trackerWorker.ts');
    const clips = [];
    for (const clipKey of CLIPS) {
      console.log(`[tracker] running ${clipKey} @ ${FPS}fps…`);
      const r = await runTrackerBench(manifest, clipKey, trackerMod);
      clips.push(r);
      console.log(`[tracker] ${clipKey}: procFps=${r.processingFps} tracked=${r.trackedPct}% overlay=${r.overlayAttachmentPct}% emptyGhost=${r.emptyGhostOverlayFrames} wrongRelocks=${r.wrongItemRelocks} jitterRed=${r.jitterReductionPct}%`);
    }
    report.tracker = { clips };
  }

  if (!TRACKER_ONLY) {
    console.log('[scan] running food_compare_live across keyframes…');
    report.scan = await runScanBench(manifest);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n');
  fs.mkdirSync(path.dirname(MD_OUT), { recursive: true });
  const md = markdownReport(report);
  fs.writeFileSync(MD_OUT, md);

  console.log('\n' + md);
  console.log(`Wrote ${path.relative(ROOT, OUT)} and ${path.relative(ROOT, MD_OUT)}`);

  // Hard safety gates for the tracker half (independent scorer proposes the
  // final Check 1–4 numeric targets for owner approval before M1).
  if (report.tracker) {
    for (const c of report.tracker.clips) {
      if (c.emptyGhostOverlayFrames !== 0) throw new Error(`${c.clip}: ghost overlay on empty span (${c.emptyGhostOverlayFrames})`);
      if (c.wrongItemRelocks !== 0) throw new Error(`${c.clip}: wrong-item relock detected (${c.wrongItemRelocks})`);
      if (c.crossSceneFalseMatches !== 0) throw new Error(`${c.clip}: cross-scene keyframe false matches (${c.crossSceneFalseMatches})`);
    }
  }
}

main().catch((e) => {
  console.error(e?.stack || e);
  process.exit(1);
});
