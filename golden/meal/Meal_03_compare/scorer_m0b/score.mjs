#!/usr/bin/env node
/**
 * Independent scorer for Contract #934 / M0b #936.
 *
 * Does NOT reuse scripts/bench-live-compare-m0b.mjs or the builder's
 * runTrackerBench(): own decode loop, own metric definitions, own aggregation.
 * The only builder code executed is src/liveCompare/trackerWorker.ts itself
 * (the system under test), plus src/server/food/liveCompareScan.ts for scans.
 *
 * Ground truth: .cache/live-compare/manifest.json timeline, which I verified
 * independently against sampled clip frames (see verify-timeline.mjs and the
 * sheet_*.jpg contact sheets in this folder).
 *
 * Usage:
 *   node --import tsx score.mjs --tracker     # Part 1 re-measurement
 *   node --import tsx score.mjs --rescan=kf01,kf04,kf07,kf10 --res=1024
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, '../../../..');
const CACHE = path.join(ROOT, '.cache/live-compare');

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : true;
}

// ---------- helpers (own implementations) ----------
const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n);

function decodeGray(file, fps, w, h) {
  const res = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `fps=${fps},scale=${w}:${h}`, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 2 * 1024 ** 3 });
  if (res.status !== 0) throw new Error(`ffmpeg failed: ${String(res.stderr).slice(0, 300)}`);
  const size = w * h;
  return { buf: res.stdout, size, total: Math.floor(res.stdout.length / size) };
}

// ---------- Part 1: tracker ----------
async function trackerPass(manifest, clipKey, mod) {
  const sharp = (await import('sharp')).default;
  const meta = clipKey === 'shake' ? manifest.outputs.shake : manifest.outputs.working;
  const clipFile = path.join(ROOT, meta.file);
  const W = 270, H = 480, FPS = 30;

  const tracker = new mod.MultiKeyframeSceneTracker();
  for (const k of manifest.keyframes) {
    if (k.empty) continue;
    const { data, info } = await sharp(path.join(CACHE, k.file)).greyscale().raw().toBuffer({ resolveWithObject: true });
    const boxes = k.nearEmpty ? [] : [{ id: `${k.id}_items`, label: k.label, x: 0.22, y: 0.28, w: 0.56, h: 0.44 }];
    tracker.addKeyframe({ id: k.id, section: k.section, label: k.label, gray: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height, boxes });
  }

  const { buf, size, total } = decodeGray(clipFile, FPS, W, H);
  const timeline = manifest.timeline;
  const spanAt = (t) => timeline.find((s) => t >= s.start && t < s.end) || null;
  const allowedOf = (s) => (Array.isArray(s.allowed) ? s.allowed : s.keyframe ? [s.keyframe] : []);

  const m = {
    clip: clipKey, frames: total,
    tracked: 0, scanned: 0, scannedTracked: 0, scannedCorrect: 0, scannedOverlay: 0,
    empty: 0, emptyTracked: 0, emptyGhost: 0,
    wrongVisible: 0, wrongRelock: 0,
    sumMs: 0, ms: [],
    relockEvents: 0, relockWrong: 0,
    revisit: [], revisitSeen: new Set(),
    jitterRaw: 0, jitterSmooth: 0, jitterPairs: 0,
    prev: null,
    overlayDurations: [], curOverlay: null,
  };

  for (let f = 0; f < total; f++) {
    const t = f / FPS;
    const gray = new Uint8Array(buf.buffer, buf.byteOffset + f * size, size);
    const t0 = process.hrtime.bigint();
    const r = tracker.processFrame(gray, W, H, Math.round((f * 1000) / FPS));
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    m.sumMs += ms; m.ms.push(ms);

    const span = spanAt(t);
    const visible = r.boxes.some((b) => b.visible);
    if (r.tracked) m.tracked++;
    if (r.relocked) {
      m.relockEvents++;
      if (span && span.empty) m.relockWrong++;
    }
    if (span && span.empty) {
      m.empty++;
      if (r.tracked) m.emptyTracked++;
      if (r.tracked && visible && r.boxes.length) m.emptyGhost++;
    } else if (span) {
      m.scanned++;
      const allowed = allowedOf(span);
      const correct = Boolean(r.tracked && r.keyframeId && allowed.includes(r.keyframeId));
      if (r.tracked) m.scannedTracked++;
      if (correct) m.scannedCorrect++;
      if (correct && visible) {
        m.scannedOverlay++;
        if (!m.curOverlay) m.curOverlay = { start: t, section: span.section };
      } else if (m.curOverlay) {
        m.overlayDurations.push({ section: m.curOverlay.section, durSec: round(t - m.curOverlay.start, 2) });
        m.curOverlay = null;
      }
      if (r.tracked && r.keyframeId && !allowed.includes(r.keyframeId) && visible) m.wrongVisible++;
      if (r.relocked && r.tracked && r.keyframeId && !allowed.includes(r.keyframeId)) m.wrongRelock++;
      if (span.revisit && correct && !m.revisitSeen.has(span.start)) {
        m.revisitSeen.add(span.start);
        m.revisit.push({ section: span.section, spanStart: span.start, keyframeId: r.keyframeId, latencySec: round(Math.max(0, t - span.start), 2) });
      }
    } else if (m.curOverlay) {
      m.overlayDurations.push({ section: m.curOverlay.section, durSec: round(t - m.curOverlay.start, 2) });
      m.curOverlay = null;
    }

    if (r.tracked && r.rawCorners && r.smoothedCorners) {
      if (m.prev && m.prev.keyframeId === r.keyframeId && !r.relocked) {
        const dr = (r.rawCorners[0] - m.prev.raw[0]) ** 2 + (r.rawCorners[1] - m.prev.raw[1]) ** 2;
        const ds = (r.smoothedCorners[0] - m.prev.smooth[0]) ** 2 + (r.smoothedCorners[1] - m.prev.smooth[1]) ** 2;
        m.jitterRaw += dr; m.jitterSmooth += ds; m.jitterPairs++;
      }
      m.prev = { keyframeId: r.keyframeId, raw: r.rawCorners, smooth: r.smoothedCorners };
    } else m.prev = null;
  }

  const sorted = [...m.ms].sort((a, b) => a - b);
  const pct = (a, b) => (b ? round((100 * a) / b, 1) : null);
  return {
    clip: m.clip, frames: m.frames,
    procFps: round((1000 * m.frames) / m.sumMs, 1),
    avgMs: round(m.sumMs / m.frames, 2),
    p95Ms: round(sorted[Math.floor(sorted.length * 0.95)], 2),
    trackedPct: pct(m.tracked, m.frames),
    scannedFrames: m.scanned,
    scannedTrackedPct: pct(m.scannedTracked, m.scanned),
    scannedCorrectPct: pct(m.scannedCorrect, m.scanned),
    overlayAttachPct: pct(m.scannedOverlay, m.scanned),
    emptyFrames: m.empty, emptyTracked: m.emptyTracked, emptyGhost: m.emptyGhost,
    wrongVisible: m.wrongVisible, wrongRelock: m.wrongRelock,
    relockEvents: m.relockEvents,
    revisit: m.revisit,
    jitterReductionPct: m.jitterRaw ? round((1 - m.jitterSmooth / m.jitterRaw) * 100, 1) : null,
    jitterPairs: m.jitterPairs,
    overlayRuns: m.overlayDurations.length,
    medianOverlayRunSec: m.overlayDurations.length ? round([...m.overlayDurations].sort((a, b) => a.durSec - b.durSec)[Math.floor(m.overlayDurations.length / 2)].durSec, 2) : null,
  };
}

async function crossScene(mod, manifest) {
  const sharp = (await import('sharp')).default;
  const feats = new Map();
  for (const k of manifest.keyframes) {
    if (k.empty) continue;
    const { data, info } = await sharp(path.join(CACHE, k.file)).greyscale().raw().toBuffer({ resolveWithObject: true });
    feats.set(k.id, mod.extractOrbFeatures(new Uint8Array(data.buffer, data.byteOffset, data.length), info.width, info.height));
  }
  const ids = [...feats.keys()];
  let pairs = 0, falseMatches = 0; const allowed = new Set(['kf02:kf12', 'kf12:kf02']);
  const events = [];
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    pairs++;
    const r = mod.computeSceneHomographyRelock(feats.get(ids[i]), feats.get(ids[j]));
    if (r.ok && !allowed.has(`${ids[i]}:${ids[j]}`)) { falseMatches++; events.push(`${ids[i]}:${ids[j]}`); }
  }
  return { pairs, falseMatches, events, allowedPairOk: (() => { const r = mod.computeSceneHomographyRelock(feats.get('kf02'), feats.get('kf12')); return Boolean(r.ok); })() };
}

// ---------- Part 2: targeted re-scan ----------
async function rescan(keyframes, resolutions) {
  const sharp = (await import('sharp')).default;
  const { GoogleGenAI } = await import('@google/genai');
  const { runLiveCompareScan } = await import(path.join(ROOT, 'src/server/food/liveCompareScan.ts'));
  const envPath = '/home/agentuser/apps/Health-tracker/.env';
  let key = process.env.GEMINI_API_KEY;
  if (!key && fs.existsSync(envPath)) {
    const m = fs.readFileSync(envPath, 'utf8').match(/^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*(.*)\s*$/m);
    if (m) key = m[1].trim().replace(/^['"]|['"]$/g, '');
  }
  if (!key) throw new Error('GEMINI_API_KEY unavailable');
  const ai = new GoogleGenAI({ apiKey: key });

  const profile = {
    name: 'Clinical Benchmark Patient', age: 38, gender: 'male', weight: 78, height: 175, language: 'en',
    dailyNutrientTargets: { calories: 1800, saturatedFat: 20, sodium: 2300, protein: 120, carbohydrates: 200, totalFibre: 30, addedSugar: 30, potassium: 3500, solubleFibre: 7, transFat: 0 },
    topNutrientsToMonitor: ['saturatedFat', 'addedSugar', 'calories', 'sodium', 'protein'],
    threeDayExcesses: { saturatedFat: 38, addedSugar: 50, calories: 39, sodium: 30, protein: -17, totalFibre: -26, carbohydrates: 32 },
  };
  const kfManifest = JSON.parse(fs.readFileSync(path.join(CACHE, 'keyframes/manifest.json'), 'utf8'));

  const out = [];
  for (const id of keyframes) {
    const k = kfManifest.keyframes.find((x) => x.id === id);
    if (!k) continue;
    for (const res of resolutions) {
      const file = path.join(CACHE, k.file);
      const buf = fs.readFileSync(file);
      const meta = await sharp(buf).metadata();
      const long = Math.max(meta.width, meta.height);
      const scale = res / long;
      const jpeg = scale < 1 ? await sharp(buf).resize({ width: Math.round(meta.width * scale), withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer() : buf;
      const payload = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
      const t0 = Date.now();
      const scanOut = await runLiveCompareScan({
        imagePayloads: [payload], userProfile: profile, dailyNutrientTargets: profile.dailyNutrientTargets,
        topN: 5, worstCallouts: 2, engine: 'gemini-3.5-flash-lite',
        callUnifiedLLM: async (args) => {
          const parts = (args.imagePayloads || []).map((p) => ({ inlineData: { mimeType: 'image/jpeg', data: String(p).replace(/^data:[^;]+;base64,/, '') } }));
          parts.push({ text: args.promptText });
          let lastErr;
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              const r = await ai.models.generateContent({
                model: args.modelId || 'gemini-3.5-flash-lite',
                contents: [{ role: 'user', parts }],
                config: { systemInstruction: args.systemInstruction, responseMimeType: args.responseMimeType, responseSchema: args.responseSchema, temperature: args.temperature, maxOutputTokens: args.maxOutputTokens },
              });
              return r.text;
            } catch (e) {
              lastErr = e;
              const msg = String(e?.message || e);
              if (!/503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|quota/i.test(msg) || attempt === 3) throw e;
              await new Promise((r) => setTimeout(r, 8000 * (attempt + 1)));
            }
          }
          throw lastErr;
        },
      });
      const wallMs = Date.now() - t0;
      out.push({
        keyframeId: id, resolution: res, wallMs, itemCount: scanOut.items.length,
        items: scanOut.items.map((i) => ({ label: i.label, box_2d: i.box_2d })),
        rankedTop: scanOut.ranked.slice(0, 3).map((r) => ({ rank: r.rank, level: r.level })),
      });
      console.log(`[rescan] ${id}@${res}: ${wallMs}ms items=${scanOut.items.length} :: ${scanOut.items.map((i) => i.label).join(' | ')}`);
    }
  }
  return out;
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(CACHE, 'manifest.json'), 'utf8'));

  if (arg('tracker', false)) {
    const mod = await import(path.join(ROOT, 'src/liveCompare/trackerWorker.ts'));
    const clips = [];
    for (const clip of ['compressed', 'shake']) {
      console.log(`[tracker] independent pass: ${clip}`);
      clips.push(await trackerPass(manifest, clip, mod));
    }
    const cross = await crossScene(mod, manifest);
    const result = { generatedAt: new Date().toISOString(), independent: true, clips, crossScene: cross };
    fs.writeFileSync(path.join(HERE, 'tracker-verify.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  }

  const rescanArg = arg('rescan', null);
  if (rescanArg) {
    const res = String(arg('res', '1024')).split(',').map(Number);
    const out = await rescan(String(rescanArg).split(',').map((s) => s.trim()), res);
    fs.writeFileSync(path.join(HERE, 'rescan-verify.json'), JSON.stringify({ generatedAt: new Date().toISOString(), out }, null, 2));
    console.log('wrote rescan-verify.json');
  }
}

main().catch((e) => { console.error(e?.stack || e); process.exit(1); });
