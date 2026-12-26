#!/usr/bin/env node
/**
 * #998 PR 1 — Multi-Scene Pan Replay Gate (Scene A -> B -> A -> B -> A).
 *
 * Drives the REAL production modules on Chiwah's real 24s handheld pan video
 * (PXL_20261226_004111473_19MB.mp4, 48 frames @ 2 fps, 1280px max edge), using
 * the real evaluateBackgroundScanPolicy + GyroCaptureArbiter + resolveShelfSectionKey
 * + MultiKeyframeRelockManager + SpatialPoseTracker + SessionInventory loop.
 *
 * Zero binary assets committed. Streams API keys from env only (never logs them).
 *
 * Hard assertions (exits non-zero on any failure):
 *   1. no_keyframe_evicted: 0 keyframes evicted; Scene A & B both stay registered
 *   2. relock_on_return_without_rescan: relocks on return windows <= 1000ms with 0 extra rescans
 *   3. zero_duplicates_true_count: 0 semantic duplicates among nearby confirmed items, realistic unique count
 *   4. placeholders_not_counted: scanning placeholders & unconfirmed coarse rows excluded from "N found"
 *   5. boxes_on_right_object: Scene A initial & return anchor boxes land on the right food objects (0 distractor hits)
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';

import { runLiveCompareReg6Scan } from '../src/server/food/liveCompareReg6.ts';
import { MultiKeyframeRelockManager } from '../src/liveCompare/relockManager.ts';
import { SpatialPoseTracker } from '../src/liveCompare/spatialNav.ts';
import { GyroCaptureArbiter } from '../src/liveCompare/gyroCapture.ts';
import { SessionInventory } from '../src/liveCompare/sessionInventory.ts';
import { evaluateBackgroundScanPolicy } from '../src/liveCompare/movingScan.ts';
import { evaluateSharpFrame } from '../src/liveCompare/sharpFrameGate.ts';
import {
  buildReg6KeyframeReplaceOptions,
  filterV10OverlayRows,
  resolveShelfSectionKey,
  selectV10CountedItems,
} from '../src/liveCompare/reg6RuntimeHelpers.ts';
import {
  dedupeVisibleVsOutOfViewItems,
  normalizeLiveCompareManifest,
  resolveV10TrackedViewBoxes,
} from '../src/components/LiveCompare/liveCompareCanvas.ts';
import {
  SCENE_A_ANCHORS,
  SCENE_A_DISTRACTORS,
  countInventoryDuplicates,
  evaluateSceneAnchorBoxes,
  medianNumber,
  panVideoYawForFrame,
} from '../src/liveCompare/panReplayGate.ts';

function argVal(name, fallback) {
  const pref = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : fallback;
}

const FRAMES_DIR = argVal('frames-dir', '/var/tmp/replay-998-pan/frames');
const VIDEO_PATH = argVal('video', '');
const OUT_PATH = argVal('out', '/var/tmp/replay-998-pan/pan-replay-report.json');
const CACHE_PATH = argVal('cache-scans', '');
const SAVE_CACHE_PATH = argVal('save-cache', '');
const FORCE_LIVE = process.argv.includes('--live');
const FRAME_STEP_MS = 500;
const RETURN_RELOCK_LIMIT_MS = 1000;
// 19 verified distinct pantry jars/tubs across the full 140 deg pan (Scene A: 5, mid/B-right: 8, far-left B: 6).
const MAX_UNIQUE_CONFIRMED = 20;
// Simulate ~2.0s real network round-trip latency (4 frames @ 2fps) between
// capture time and response arrival so response-time vs capture-time bugs surface!
const RESPONSE_DELAY_FRAMES = 4;

// Verified timeline of PXL_20261226_004111473_19MB.mp4 (48 frames @ 2fps):
const RETURN_WINDOWS = [
  { id: 'return_A1', scene: 'A', startIdx: 17, endIdx: 21, checkIdx: 19 }, // t=8.5..10.5s
  { id: 'return_B1', scene: 'B', startIdx: 29, endIdx: 36, checkIdx: 32 }, // t=14.5..18.0s
  { id: 'return_A2', scene: 'A', startIdx: 40, endIdx: 46, checkIdx: 43 }, // t=20.0..23.0s
];
const SCENE_A_CHECK_FRAMES = [
  { id: 'init_A', idx: 1 },
  { id: 'return_A1', idx: 19 },
  { id: 'return_A2', idx: 43 },
];

// Production runtime flag checks (derived from actual exported source behavior).
const SUPPORTS_CAPTURE_SNAPSHOT_PROJ =
  fs.readFileSync(new URL('../src/components/LiveCompare/LiveCompareOverlay.tsx', import.meta.url), 'utf8')
    .includes('captureProjectedBoxes');

function buildManifest(items) {
  return normalizeLiveCompareManifest({
    items: (items || []).map((it, idx) => ({
      id: `i${idx + 1}`,
      label: String(it.name || '').trim(),
      box_2d: Array.isArray(it.box_2d) && it.box_2d.length === 4 ? it.box_2d : [0, 0, 1000, 1000],
      sourceImageIndex: 0,
    })),
    ranked: [],
    summary: '',
    recommendedId: 'i1',
  });
}

function projectedBoxesFromResult(trackRes, pw, ph, rows) {
  if (!trackRes?.tracked || !trackRes?.keyframeId || !Array.isArray(trackRes.boxes) || trackRes.boxes.length === 0) {
    return {};
  }
  const projected = trackRes.boxes.map((b) => ({
    id: b.id,
    x: b.bbox.x / pw,
    y: b.bbox.y / ph,
    w: b.bbox.w / pw,
    h: b.bbox.h / ph,
    visible: b.visible !== false,
  }));
  const trackedMap = resolveV10TrackedViewBoxes({
    rows,
    overlayBlurred: false,
    trackedKeyframeId: trackRes.keyframeId,
    projectedKeyframeId: trackRes.keyframeId,
    projected,
    manifestItems: [],
  });
  const out = {};
  for (const [id, tr] of trackedMap.entries()) {
    if (tr.inView && tr.videoBox) {
      const vb = tr.videoBox;
      out[id] = [
        Math.max(0, Math.min(1000, Math.round(vb.y * 1000))),
        Math.max(0, Math.min(1000, Math.round(vb.x * 1000))),
        Math.max(0, Math.min(1000, Math.round((vb.y + vb.h) * 1000))),
        Math.max(0, Math.min(1000, Math.round((vb.x + vb.w) * 1000))),
      ];
    }
  }
  return out;
}

function visibleBoxesForFrame(trackRes, pw, ph, inv, manifest) {
  const rows = filterV10OverlayRows(inv.list());
  const projected = trackRes?.tracked && Array.isArray(trackRes.boxes)
    ? trackRes.boxes.map((b) => ({
        id: b.id,
        x: b.bbox.x / pw,
        y: b.bbox.y / ph,
        w: b.bbox.w / pw,
        h: b.bbox.h / ph,
        visible: b.visible !== false,
      }))
    : null;
  const trackedMap = resolveV10TrackedViewBoxes({
    rows,
    overlayBlurred: false,
    trackedKeyframeId: trackRes?.tracked ? trackRes.keyframeId : null,
    projectedKeyframeId: trackRes?.tracked ? trackRes.keyframeId : null,
    projected,
    manifestItems: manifest?.items || [],
  });
  return dedupeVisibleVsOutOfViewItems(
    rows.map((r) => {
      const tr = trackedMap.get(r.itemId);
      return {
        itemId: r.itemId,
        label: r.label,
        inView: Boolean(tr?.inView && tr.videoBox),
        videoBox: tr?.videoBox || null,
        box_2d: r.box_2d,
        keyframeId: r.keyframeId,
        pose: r.pose,
      };
    }),
  );
}

function v10FoundCount(inv, extraRows = []) {
  const overlayRows = filterV10OverlayRows([...inv.list(), ...extraRows]).map((r) => ({
    itemId: r.itemId,
    label: r.label,
    unclear: r.nutrition?.status === 'unclear',
    confirmed: r.temporalStatus === 'confirmed' || r.confidence === 'confirmed',
    confidence: r.confidence,
  }));
  return selectV10CountedItems(overlayRows).length;
}

function resolveFrames() {
  if (VIDEO_PATH) {
    fs.mkdirSync(FRAMES_DIR, { recursive: true });
    const existing = fs.readdirSync(FRAMES_DIR).filter((f) => f.endsWith('.jpg'));
    if (existing.length === 0) {
      execFileSync('ffmpeg', [
        '-y', '-v', 'error', '-i', VIDEO_PATH,
        '-vf', "fps=2,scale='min(1280,iw)':-2", '-q:v', '3',
        path.join(FRAMES_DIR, 'frame_%02d.jpg'),
      ]);
    }
  }
  const all = fs.readdirSync(FRAMES_DIR).filter((f) => f.endsWith('.jpg')).sort();
  if (all.length < 44) {
    throw new Error(`Expected >= 44 pan replay frames in ${FRAMES_DIR}, found ${all.length}`);
  }
  return all.slice(0, 48).map((f) => path.join(FRAMES_DIR, f));
}

async function loadGray(filePath) {
  const { data, info } = await sharp(filePath)
    .resize({ width: 480, height: 480, fit: 'inside' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    gray: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    width: info.width,
    height: info.height,
  };
}

function inReturnWindow(frameIdx) {
  return RETURN_WINDOWS.find((w) => frameIdx >= w.startIdx && frameIdx <= w.endIdx) || null;
}

async function main() {
  const useCache = Boolean(CACHE_PATH && !FORCE_LIVE && fs.existsSync(CACHE_PATH));
  const scanCache = useCache ? JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) : {};
  const recordedScans = {};

  if (!useCache && !process.env.VERCEL_AI_GATEWAY_API_KEY && !process.env.OPENKODO_API_KEY) {
    console.error('Missing VERCEL_AI_GATEWAY_API_KEY / OPENKODO_API_KEY (or pass --cache-scans=...)');
    process.exit(1);
  }

  const framePaths = resolveFrames();
  const grays = await Promise.all(framePaths.map((fp) => loadGray(fp)));
  const relock = new MultiKeyframeRelockManager();
  const poseTracker = new SpatialPoseTracker();
  const gyroArbiter = new GyroCaptureArbiter();
  const inv = new SessionInventory();

  let scanSeq = 0;
  let lastScanAtMs = null;
  let maxKeyframesSeen = 0;
  let evictedKeyframes = 0;
  let rescansOnReturn = 0;
  let totalScans = 0;
  const firstBoxTimesMs = [];
  const completeTimesMs = [];
  const scanLogs = [];
  let activeManifest = null;
  let lastTrackRes = null;
  let pendingScan = null; // In-flight simulated background scan finishing at arriveIdx.
  let hasInitialScan = false;
  let prevGray = null;

  const placeholderCheck = {
    baselineConfirmed: 0,
    withScanningPlaceholder: 0,
    withCoarseUnconfirmed: 0,
    countedScanningPlaceholder: false,
    countedCoarseRow: false,
  };

  async function runOrLoadScan(frameIdx, label) {
    const filePath = framePaths[frameIdx];
    const baseName = path.basename(filePath);
    if (useCache && scanCache[baseName]) {
      const cached = scanCache[baseName];
      return {
        ...cached,
        cached: true,
        firstBoxMs: cached.firstBoxMs ?? cached.latencyMs ?? 0,
      };
    }
    const dataUrl = `data:image/jpeg;base64,${fs.readFileSync(filePath).toString('base64')}`;
    const t0 = Date.now();
    let firstBoxMs = null;
    const scan = await runLiveCompareReg6Scan({
      imagePayload: dataUrl,
      frameId: label,
      onProgress: (ev) => {
        if (ev.stage === 'whole' && Array.isArray(ev.items) && ev.items.length > 0 && firstBoxMs === null) {
          firstBoxMs = Date.now() - t0;
        }
      },
    });
    const latencyMs = Date.now() - t0;
    const rec = {
      frame: baseName,
      items: scan.items,
      unreadable: scan.unreadable,
      firstBoxMs: firstBoxMs ?? latencyMs,
      latencyMs,
      model: scan.meta?.model || 'deepseek-v4.1-flash-1214',
    };
    recordedScans[baseName] = rec;
    return { ...rec, cached: false };
  }

  async function startScan(frameIdx, reason, immediate = false) {
    totalScans += 1;
    scanSeq += 1;
    const kfId = `kf_${scanSeq}`;
    const tMs = frameIdx * FRAME_STEP_MS;
    lastScanAtMs = tMs;
    const g = grays[frameIdx];
    const aim = panVideoYawForFrame(frameIdx);
    gyroArbiter.noteCapture(tMs);
    const capturePose = poseTracker.getPose();
    const captureProjected = projectedBoxesFromResult(lastTrackRes, g.width, g.height, inv.list());

    inv.addScanningPlaceholder({
      keyframeId: kfId,
      section: '',
      pose: capturePose,
      createdAtMs: tMs,
      label: 'Scanning…',
    });
    if (totalScans === 2) {
      placeholderCheck.withScanningPlaceholder = v10FoundCount(inv);
      placeholderCheck.countedScanningPlaceholder = placeholderCheck.withScanningPlaceholder > placeholderCheck.baselineConfirmed;
    }

    poseTracker.anchorKeyframe(kfId, capturePose);
    const scan = await runOrLoadScan(frameIdx, kfId);
    const req = {
      kfId,
      reason,
      frameIdx,
      aim,
      capturePose,
      captureProjected,
      gray: g.gray.slice(),
      width: g.width,
      height: g.height,
      scan,
      arriveIdx: immediate ? frameIdx : Math.min(framePaths.length - 1, frameIdx + RESPONSE_DELAY_FRAMES),
    };
    if (immediate) {
      commitScan(req, frameIdx);
    } else {
      pendingScan = req;
    }
  }

  function commitScan(req, curIdx) {
    const tMs = curIdx * FRAME_STEP_MS;
    const { kfId, reason, frameIdx, aim, capturePose, captureProjected, scan } = req;
    firstBoxTimesMs.push(scan.firstBoxMs);
    completeTimesMs.push(scan.latencyMs);

    // Production behavior check: PR 1/2 reads projected boxes at response time;
    // PR 3+ snapshots projected boxes at capture time (captureProjectedBoxes).
    const responseProjected = projectedBoxesFromResult(
      lastTrackRes,
      grays[curIdx].width,
      grays[curIdx].height,
      inv.list(),
    );
    const projForIngest = SUPPORTS_CAPTURE_SNAPSHOT_PROJ ? captureProjected : responseProjected;

    inv.removeScanningPlaceholder(kfId);
    const itemsNorm = (scan.items || []).map((it) => ({ ...it, frame_id: kfId }));
    inv.addReg6Frame({
      frameId: kfId,
      items: itemsNorm,
      unreadable: scan.unreadable || [],
      pose: capturePose,
      createdAtMs: tMs,
      projectedBoxesByItemId: projForIngest,
      captureAim: aim,
      captureFov: { hDeg: 52, vDeg: 68 },
    });

    if (totalScans === 1) {
      placeholderCheck.baselineConfirmed = v10FoundCount(inv);
      const coarseProbe = {
        itemId: 'probe_coarse',
        label: 'probe coarse item',
        confidence: 'coarse',
        temporalStatus: 'tentative',
        nutrition: { status: 'identified' },
      };
      placeholderCheck.withCoarseUnconfirmed = v10FoundCount(inv, [coarseProbe]);
      placeholderCheck.countedCoarseRow = placeholderCheck.withCoarseUnconfirmed > placeholderCheck.baselineConfirmed;
    }

    const nextManifest = buildManifest(scan.items);
    const existingRecords = inv.getKeyframeIds()
      .filter((id) => id !== kfId)
      .map((id) => inv.getRecord(id))
      .filter(Boolean);
    const section = resolveShelfSectionKey({
      manifest: nextManifest,
      capturePose,
      existingRecords,
    });
    inv.setKeyframeManifest(kfId, nextManifest, capturePose, section, tMs);
    activeManifest = nextManifest;

    const invRowsForKf = inv.list().filter((r) =>
      (r.keyframeId === kfId || r.lastFrameId === kfId)
      && r.confidence !== 'scanning'
      && !(r.box_2d[0] === 0 && r.box_2d[1] === 0 && r.box_2d[2] === 1000 && r.box_2d[3] === 1000),
    );
    const boxes = invRowsForKf.map((r) => ({
      id: r.itemId,
      label: r.label,
      x: r.box_2d[1] / 1000,
      y: r.box_2d[0] / 1000,
      w: Math.max(0, r.box_2d[3] - r.box_2d[1]) / 1000,
      h: Math.max(0, r.box_2d[2] - r.box_2d[0]) / 1000,
    }));

    const replaceOpts = buildReg6KeyframeReplaceOptions(true);
    const beforeCount = relock.keyframeCount;
    const beforeIds = new Set(relock.keyframes.map((k) => k.id));
    relock.registerKeyframe({
      id: kfId,
      section,
      gray: req.gray,
      width: req.width,
      height: req.height,
      boxes,
      gyroAim: aim,
      ...replaceOpts,
    });
    const afterIds = new Set(relock.keyframes.map((k) => k.id));
    for (const oldId of beforeIds) {
      if (oldId !== kfId && !afterIds.has(oldId)) evictedKeyframes += 1;
    }
    maxKeyframesSeen = Math.max(maxKeyframesSeen, relock.keyframeCount);

    // Re-evaluate tracking on the current frame.
    const cg = grays[curIdx];
    const curAim = panVideoYawForFrame(curIdx);
    lastTrackRes = relock.processFrame(cg.gray, cg.width, cg.height, tMs, curAim);
    poseTracker.update({
      keyframeId: lastTrackRes.tracked ? lastTrackRes.keyframeId : null,
      tracked: lastTrackRes.tracked,
      relocked: lastTrackRes.relocked,
      homography: lastTrackRes.homography,
      refWidth: cg.width,
      refHeight: cg.height,
      gyroAim: curAim,
    });

    scanLogs.push({
      kfId,
      reason,
      frame: path.basename(framePaths[frameIdx]),
      arrivedFrame: path.basename(framePaths[curIdx]),
      yaw: aim.yaw,
      pose: { x: Math.round(capturePose.camX * 100) / 100, y: Math.round(capturePose.camY * 100) / 100 },
      section: section.slice(0, 44),
      replaceOpts,
      itemCount: scan.items.length,
      firstBoxMs: scan.firstBoxMs,
      latencyMs: scan.latencyMs,
      relockBefore: beforeCount,
      relockAfter: relock.keyframeCount,
      evictedSoFar: evictedKeyframes,
      invTotal: inv.list().length,
      cached: scan.cached,
    });
    console.log(
      `  [SCAN] ${kfId} (${reason}) ${path.basename(framePaths[frameIdx])}->${path.basename(framePaths[curIdx])} yaw=${aim.yaw} pose=(${capturePose.camX.toFixed(2)},${capturePose.camY.toFixed(2)}) kfs=${beforeCount}->${relock.keyframeCount} evict=${evictedKeyframes} items=${scan.items.length} inv=${inv.list().length} firstBox=${scan.firstBoxMs}ms`,
    );
  }

  const returnResults = [];
  const anchorChecks = [];
  const activeReturnStates = new Map();

  for (let i = 0; i < framePaths.length; i += 1) {
    const tMs = i * FRAME_STEP_MS;
    const g = grays[i];
    const aim = panVideoYawForFrame(i);
    gyroArbiter.noteOrientation({ alpha: aim.yaw, beta: 90 + aim.pitch, gamma: 0 }, tMs);

    const quality = evaluateSharpFrame(
      { width: g.width, height: g.height, data: g.gray, timestampMs: tMs },
      { minLaplacianVar: 24, minMeanLuma: 12, maxMeanLuma: 246 },
      prevGray,
    );
    prevGray = { width: g.width, height: g.height, data: g.gray };
    if (relock.keyframeCount > 0) {
      lastTrackRes = relock.processFrame(g.gray, g.width, g.height, tMs, aim);
      poseTracker.update({
        keyframeId: lastTrackRes.tracked ? lastTrackRes.keyframeId : null,
        tracked: lastTrackRes.tracked,
        relocked: lastTrackRes.relocked,
        homography: lastTrackRes.homography,
        refWidth: g.width,
        refHeight: g.height,
        gyroAim: aim,
      });
    } else if (typeof poseTracker.updateFromGyro === 'function') {
      poseTracker.updateFromGyro(aim);
    }

    if (pendingScan && i >= pendingScan.arriveIdx) {
      const finished = pendingScan;
      pendingScan = null;
      commitScan(finished, i);
    }

    // Track return windows: must relock without extra rescans!
    for (const w of RETURN_WINDOWS) {
      if (i === w.startIdx) {
        activeReturnStates.set(w.id, {
          window: w,
          relockedAtMs: null,
          matchedKfId: null,
          rescans: 0,
        });
      }
      const st = activeReturnStates.get(w.id);
      if (st && i >= w.startIdx && i <= w.endIdx) {
        if (st.relockedAtMs === null && lastTrackRes?.tracked && lastTrackRes.keyframeId) {
          st.relockedAtMs = (i - w.startIdx) * FRAME_STEP_MS;
          st.matchedKfId = lastTrackRes.keyframeId;
        }
      }
      if (st && i === w.endIdx) {
        if (st.relockedAtMs === null) {
          st.rescans += 1;
          rescansOnReturn += 1;
        }
        returnResults.push({
          id: w.id,
          scene: w.scene,
          relockTimeMs: st.relockedAtMs,
          matchedKfId: st.matchedKfId,
          rescans: st.rescans,
          ok: st.relockedAtMs !== null && st.relockedAtMs <= RETURN_RELOCK_LIMIT_MS && st.rescans === 0,
        });
      }
    }

    // Cold initial scan on Scene A (frame_02, t=0.5s).
    if (!hasInitialScan && i === 1) {
      hasInitialScan = true;
      await startScan(i, 'initial', true);
    } else if (!pendingScan && hasInitialScan) {
      // Drive real production scheduler across the pan (gyro-shift / needs-new-scan / displaced).
      const trackedKf = lastTrackRes?.tracked ? lastTrackRes.keyframeId : null;
      const retWin = inReturnWindow(i);
      const gyroHint = gyroArbiter.cadenceHint({ nowMs: tMs, nearUnconfirmed: false });
      const disp = poseTracker.distanceFromKeyframes();
      const decision = evaluateBackgroundScanPolicy({
        nowMs: tMs,
        lastScanAtMs,
        inFlight: pendingScan ? 1 : 0,
        maxInFlight: 1,
        minSpacingMs: trackedKf ? 3500 : Math.min(gyroHint.suggestedSpacingMs, 1200),
        enabled: true,
        needsNewScan: Boolean(lastTrackRes?.needsNewScan) || gyroHint.triggerScan,
        displacementFromKeyframe: Number.isFinite(disp) ? disp : 0,
        minDisplacement: trackedKf ? 0.28 : 0.20,
        hasSharpFrame: quality.sharp,
        hasManifest: Boolean(activeManifest),
      });
      if (decision.shouldScan) {
        const reason = gyroHint.triggerScan ? 'gyro-shift' : decision.reason;
        // Count scans triggered while inside a return window if tracker was untracked!
        if (retWin && !trackedKf) {
          const st = activeReturnStates.get(retWin.id);
          if (st) st.rescans += 1;
          rescansOnReturn += 1;
        }
        // Only trigger automatically when untracked OR genuinely on a new view (never spam same locked view in replay).
        if (!trackedKf || gyroHint.triggerScan) {
          await startScan(i, reason, false);
        }
      }
    }

    // Check Scene A physical anchor boxes (initial + both returns).
    const aCheck = SCENE_A_CHECK_FRAMES.find((c) => c.idx === i);
    if (aCheck) {
      const vis = visibleBoxesForFrame(lastTrackRes, g.width, g.height, inv, activeManifest);
      const evalRes = evaluateSceneAnchorBoxes(vis, SCENE_A_ANCHORS, SCENE_A_DISTRACTORS);
      anchorChecks.push({
        id: aCheck.id,
        frame: path.basename(framePaths[i]),
        tracked: Boolean(lastTrackRes?.tracked),
        keyframeId: lastTrackRes?.keyframeId || null,
        visibleCount: vis.filter((v) => v.inView).length,
        ...evalRes,
      });
    }
  }

  if (pendingScan) {
    commitScan(pendingScan, framePaths.length - 1);
    pendingScan = null;
  }

  if (SAVE_CACHE_PATH && !useCache) {
    fs.mkdirSync(path.dirname(SAVE_CACHE_PATH), { recursive: true });
    const prev = fs.existsSync(SAVE_CACHE_PATH) ? JSON.parse(fs.readFileSync(SAVE_CACHE_PATH, 'utf8')) : {};
    fs.writeFileSync(SAVE_CACHE_PATH, JSON.stringify({ ...prev, ...recordedScans }, null, 2));
  }

  const finalRows = inv.list();
  const confirmedRows = finalRows.filter((r) =>
    r.confidence !== 'scanning'
    && (r.temporalStatus === 'confirmed' || r.confidence === 'confirmed')
    && r.nutrition?.status !== 'unclear',
  );
  const dupReport = countInventoryDuplicates(finalRows);
  const relockTimes = returnResults.map((r) => r.relockTimeMs).filter((x) => typeof x === 'number');
  const medianRelockMs = medianNumber(relockTimes);
  const maxRelockMs = relockTimes.length ? Math.max(...relockTimes) : null;
  const medianFirstBoxMs = medianNumber(firstBoxTimesMs);
  const medianCompleteMs = medianNumber(completeTimesMs);

  const assertions = {
    no_keyframe_evicted: {
      passed: evictedKeyframes === 0 && relock.keyframeCount >= 2,
      evictedKeyframes,
      finalKeyframes: relock.keyframeCount,
      maxKeyframesSeen,
    },
    relock_on_return_without_rescan: {
      passed: returnResults.length === RETURN_WINDOWS.length && returnResults.every((r) => r.ok),
      medianRelockMs,
      maxRelockMs,
      rescansOnReturn,
      limitMs: RETURN_RELOCK_LIMIT_MS,
      windows: returnResults,
    },
    zero_duplicates_true_count: {
      passed: dupReport.duplicateCount === 0 && confirmedRows.length > 0 && confirmedRows.length <= MAX_UNIQUE_CONFIRMED,
      duplicates: dupReport.duplicateCount,
      finalConfirmedCount: confirmedRows.length,
      maxUniqueBound: MAX_UNIQUE_CONFIRMED,
      pairs: dupReport.pairs,
    },
    placeholders_not_counted: {
      passed: !placeholderCheck.countedScanningPlaceholder && !placeholderCheck.countedCoarseRow,
      ...placeholderCheck,
    },
    boxes_on_right_object: {
      passed: anchorChecks.length === SCENE_A_CHECK_FRAMES.length && anchorChecks.every((c) => c.tracked && c.ok),
      checks: anchorChecks,
    },
  };

  const allPassed = Object.values(assertions).every((a) => a.passed);
  const report = {
    generatedAt: new Date().toISOString(),
    framesDir: FRAMES_DIR,
    cachedScans: useCache,
    captureSnapshotProj: SUPPORTS_CAPTURE_SNAPSHOT_PROJ,
    allPassed,
    summary: {
      duplicates: dupReport.duplicateCount,
      finalConfirmedCount: confirmedRows.length,
      evictedKeyframes,
      finalKeyframes: relock.keyframeCount,
      rescansOnReturn,
      relockTimeMs: medianRelockMs,
      maxRelockTimeMs: maxRelockMs,
      timeToFirstBoxMs: medianFirstBoxMs,
      timeToCompleteMs: medianCompleteMs,
      placeholdersCounted: placeholderCheck.countedScanningPlaceholder || placeholderCheck.countedCoarseRow,
      boxesOnRightObject: assertions.boxes_on_right_object.passed,
    },
    assertions,
    scanLogs,
    finalLabels: confirmedRows.map((r) => ({ itemId: r.itemId, label: r.label, kf: r.keyframeId, box: r.box_2d, worldDir: r.worldDir || null })),
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));

  console.log('\n=== PAN REPLAY SUMMARY ===');
  console.log(JSON.stringify(report.summary, null, 2));
  console.log('\n=== PAN REPLAY ASSERTIONS ===');
  for (const [k, v] of Object.entries(assertions)) {
    console.log(`  [${v.passed ? 'PASS' : 'FAIL'}] ${k}: ${JSON.stringify(v)}`);
  }
  console.log(`Report: ${OUT_PATH}`);
  if (!allPassed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
