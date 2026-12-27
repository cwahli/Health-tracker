import { describe, it, expect } from 'vitest';
import {
  MultiKeyframeRelockManager,
  handleFlakyNetworkScanRetry,
} from './relockManager.js';

// ── Deterministic synthetic scenes (same generators as trackerWorker.test) ───

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeScene(w = 270, h = 480, seed = 7): { data: Uint8Array; width: number; height: number } {
  const data = new Uint8Array(w * h);
  const rnd = mulberry32(seed);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = 90 + 35 * Math.sin(x * 0.06 + seed) * Math.sin(y * 0.04) + 50 * Math.sin((x + y) * 0.09);
      data[y * w + x] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  for (let k = 0; k < 260; k++) {
    const cx = Math.floor(rnd() * w);
    const cy = Math.floor(rnd() * h);
    const rw = 4 + Math.floor(rnd() * 30);
    const rh = 3 + Math.floor(rnd() * 22);
    const val = rnd() > 0.5 ? 245 : 15;
    for (let y = Math.max(0, cy - rh); y < Math.min(h, cy + rh); y++) {
      for (let x = Math.max(0, cx - rw); x < Math.min(w, cx + rw); x++) {
        data[y * w + x] = rnd() < 0.85 ? val : Math.floor(rnd() * 255);
      }
    }
  }
  return { data, width: w, height: h };
}

function warpScene(
  src: { data: Uint8Array; width: number; height: number },
  tx: number,
  ty: number,
  scale = 1,
  rot = 0,
): { data: Uint8Array; width: number; height: number } {
  const { width: w, height: h, data } = src;
  const out = new Uint8Array(w * h);
  const cx = w / 2;
  const cy = h / 2;
  const c = Math.cos(-rot);
  const s = Math.sin(-rot);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x - cx - tx) / scale;
      const dy = (y - cy - ty) / scale;
      const rx = c * dx - s * dy + cx;
      const ry = s * dx + c * dy + cy;
      const x0 = Math.floor(rx);
      const y0 = Math.floor(ry);
      if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) {
        out[y * w + x] = 128;
        continue;
      }
      const fx = rx - x0;
      const fy = ry - y0;
      const v =
        data[y0 * w + x0] * (1 - fx) * (1 - fy) +
        data[y0 * w + x0 + 1] * fx * (1 - fy) +
        data[(y0 + 1) * w + x0] * (1 - fx) * fy +
        data[(y0 + 1) * w + x0 + 1] * fx * fy;
      out[y * w + x] = Math.round(v);
    }
  }
  return { data: out, width: w, height: h };
}

const TRACKER_OPTS = { orb: { maxLongEdge: 480, maxKeypoints: 300 } };

describe('MultiKeyframeRelockManager', () => {
  it('keeps multiple scanned shelf keyframes and relocks the matching section', () => {
    const sceneA = makeScene(270, 480, 3);
    const sceneB = makeScene(270, 480, 44);
    const manager = new MultiKeyframeRelockManager({ trackerOptions: TRACKER_OPTS });
    const metaA = manager.registerKeyframe({
      id: 'kf_A', section: 'shelf_A', label: 'grocery shelf A',
      gray: sceneA.data, width: sceneA.width, height: sceneA.height,
      boxes: [{ id: 'a1', label: 'oats', x: 0.2, y: 0.25, w: 0.3, h: 0.25 }],
    });
    manager.registerKeyframe({
      id: 'kf_B', section: 'shelf_B', label: 'grocery shelf B',
      gray: sceneB.data, width: sceneB.width, height: sceneB.height,
      boxes: [{ id: 'b1', label: 'milk', x: 0.4, y: 0.4, w: 0.25, h: 0.25 }],
    });
    expect(manager.keyframeCount).toBe(2);
    expect(metaA.itemIds).toEqual(['a1']);

    const frameA = warpScene(sceneA, 10, -6);
    const rA = manager.processFrame(frameA.data, frameA.width, frameA.height, 0);
    expect(rA.tracked).toBe(true);
    expect(rA.status).toBe('relocked');
    expect(rA.keyframeId).toBe('kf_A');
    expect(rA.section).toBe('shelf_A');
    expect(rA.boxes[0].id).toBe('a1');
    expect(rA.needsNewScan).toBe(false);

    const steady = warpScene(sceneA, 14, -8);
    const rSteady = manager.processFrame(steady.data, steady.width, steady.height, 33);
    expect(rSteady.tracked).toBe(true);
    expect(rSteady.relocked).toBe(false);

    const frameB = warpScene(sceneB, -4, 5);
    const rB = manager.processFrame(frameB.data, frameB.width, frameB.height, 66);
    expect(rB.tracked).toBe(true);
    expect(rB.keyframeId).toBe('kf_B');
    expect(rB.boxes[0].id).toBe('b1');

    const backA = warpScene(sceneA, 0, 0);
    const rBack = manager.processFrame(backA.data, backA.width, backA.height, 99);
    expect(rBack.tracked).toBe(true);
    expect(rBack.keyframeId).toBe('kf_A');
    expect(manager.stats.keyframeSwitches).toBeGreaterThanOrEqual(2);
  });

  it('rejects ambiguous repeated-packaging lookalikes with 0 wrong-item snaps', () => {
    const scene = makeScene(270, 480, 9);
    const manager = new MultiKeyframeRelockManager({ trackerOptions: TRACKER_OPTS });
    // Two different packaged products that look identical in the camera view.
    manager.registerKeyframe({
      id: 'brand_x', section: 'brand_x', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'x1', label: 'Brand X', x: 0.2, y: 0.2, w: 0.25, h: 0.25 }],
    });
    manager.registerKeyframe({
      id: 'brand_y', section: 'brand_y', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'y1', label: 'Brand Y', x: 0.5, y: 0.5, w: 0.25, h: 0.25 }],
    });
    const frame = warpScene(scene, 4, -3);
    const res = manager.processFrame(frame.data, frame.width, frame.height, 0);
    expect(res.tracked).toBe(false);
    expect(res.visible).toBe(false);
    expect(res.status).toBe('ambiguous_rejected');
    expect(res.boxes).toHaveLength(0);
    expect(manager.stats.rejectedAmbiguous).toBe(1);
    expect(manager.stats.acceptedRelocks).toBe(0);
    // Ground-truth wrong snaps: no boxes and no keyframe were accepted.
    const wrongSnaps = res.boxes.some((b) => b.visible) ? 1 : 0;
    expect(wrongSnaps).toBe(0);

    // A cropped local patch of repeated packaging is never a whole-scene lock.
    const w = 270;
    const h = 480;
    const repeated = new Uint8Array(w * h).fill(235);
    for (let gy = 0; gy < 6; gy++) {
      for (let gx = 0; gx < 3; gx++) {
        const ox = 20 + gx * 85;
        const oy = 20 + gy * 75;
        for (let y = 0; y < 54; y++) {
          for (let x = 0; x < 64; x++) {
            const dark = ((x - 32) ** 2) / 900 + ((y - 27) ** 2) / 500 < 1 || (x + y) % 17 < 3;
            repeated[(oy + y) * w + ox + x] = dark ? 25 : 235;
          }
        }
      }
    }
    const patch = new Uint8Array(w * h).fill(235);
    for (let y = 0; y < 54; y++) {
      for (let x = 0; x < 64; x++) {
        const dark = ((x - 32) ** 2) / 900 + ((y - 27) ** 2) / 500 < 1 || (x + y) % 17 < 3;
        patch[(180 + y) * w + 90 + x] = dark ? 25 : 235;
      }
    }
    const patchManager = new MultiKeyframeRelockManager({ trackerOptions: TRACKER_OPTS });
    patchManager.registerKeyframe({
      id: 'repeated_shelf', section: 'repeated', gray: repeated, width: w, height: h,
      boxes: [{ id: 'rep1', x: 0.1, y: 0.1, w: 0.3, h: 0.2 }],
    });
    const patchRes = patchManager.processFrame(patch, w, h, 0);
    expect(patchRes.tracked).toBe(false);
    expect(patchRes.boxes).toHaveLength(0);
  });

  it('loses cleanly with no ghost boxes and prompts a new scan in never-scanned areas', () => {
    const sceneA = makeScene(270, 480, 3);
    const sceneC = makeScene(270, 480, 77); // never scanned
    const manager = new MultiKeyframeRelockManager({
      trackerOptions: TRACKER_OPTS,
      promptNewScanFrames: 4,
      promptNewScanMs: 600,
    });
    manager.registerKeyframe({
      id: 'kf_A', section: 'shelf_A', gray: sceneA.data, width: 270, height: 480,
      boxes: [{ id: 'a1', x: 0.2, y: 0.2, w: 0.3, h: 0.2 }],
    });
    const locked = manager.processFrame(sceneA.data, 270, 480, 0);
    expect(locked.tracked).toBe(true);

    // Pan to a new, unscanned high-texture shelf.
    let promptedAt = -1;
    for (let i = 0; i < 8; i++) {
      const ts = 1000 + i * 100;
      const f = warpScene(sceneC, i * 2, 0);
      const res = manager.processFrame(f.data, f.width, f.height, ts);
      expect(res.tracked).toBe(false);
      expect(res.visible).toBe(false);
      expect(res.boxes).toHaveLength(0);
      expect(res.status).toBe('lost');
      expect(res.needsNewScan).toBe(i >= 6);
      if (res.promptNewScan) promptedAt = i;
    }
    expect(promptedAt).toBe(6);
    expect(manager.stats.scanPrompts).toBe(1);
    expect(manager.stats.untrackedFrames).toBe(8);

    // Registering the new scan clears the prompt and then tracks that shelf.
    manager.registerKeyframe({
      id: 'kf_C', section: 'shelf_C', gray: sceneC.data, width: 270, height: 480,
      boxes: [{ id: 'c1', x: 0.3, y: 0.3, w: 0.25, h: 0.2 }],
    });
    const scanned = manager.processFrame(sceneC.data, 270, 480, 2000);
    expect(scanned.tracked).toBe(true);
    expect(scanned.keyframeId).toBe('kf_C');
    expect(scanned.needsNewScan).toBe(false);

    // Blank walls / empty panels never prompt a new scan and never ghost.
    const blankManager = new MultiKeyframeRelockManager({ trackerOptions: TRACKER_OPTS });
    blankManager.registerKeyframe({
      id: 'kf_A', section: 'shelf_A', gray: sceneA.data, width: 270, height: 480,
      boxes: [{ id: 'a1', x: 0.2, y: 0.2, w: 0.3, h: 0.2 }],
    });
    const blank = new Uint8Array(270 * 480).fill(140);
    for (let i = 0; i < 8; i++) {
      const res = blankManager.processFrame(blank, 270, 480, i * 150);
      expect(res.tracked).toBe(false);
      expect(res.boxes).toHaveLength(0);
      expect(res.status).toBe('empty_frame');
      expect(res.needsNewScan).toBe(false);
    }
    expect(blankManager.stats.scanPrompts).toBe(0);
    expect(blankManager.stats.emptyFrames).toBe(8);
  });

  it('enforces the strict confidence floor on relock (low-confidence snaps are hidden)', () => {
    const scene = makeScene(270, 480, 21);
    const strict = new MultiKeyframeRelockManager({
      trackerOptions: TRACKER_OPTS,
      strictMinConfidence: 0.999,
    });
    strict.registerKeyframe({
      id: 'kf_A', section: 'shelf_A', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'a1', x: 0.2, y: 0.2, w: 0.3, h: 0.2 }],
    });
    const frame = warpScene(scene, 8, 4);
    const rejected = strict.processFrame(frame.data, frame.width, frame.height, 0);
    expect(rejected.tracked).toBe(false);
    expect(rejected.visible).toBe(false);
    expect(rejected.status).toBe('low_confidence_rejected');
    expect(rejected.boxes).toHaveLength(0);
    expect(strict.stats.rejectedLowConfidence).toBe(1);

    const normal = new MultiKeyframeRelockManager({ trackerOptions: TRACKER_OPTS });
    normal.registerKeyframe({
      id: 'kf_A', section: 'shelf_A', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'a1', x: 0.2, y: 0.2, w: 0.3, h: 0.2 }],
    });
    const accepted = normal.processFrame(frame.data, frame.width, frame.height, 0);
    expect(accepted.tracked).toBe(true);
    expect(accepted.status).toBe('relocked');
  });

  it('retains more than 16 scanned keyframes so an early section can relock after a long tour', () => {
    const scene = makeScene(270, 480, 11);
    const manager = new MultiKeyframeRelockManager({ trackerOptions: TRACKER_OPTS });
    for (let i = 1; i <= 20; i++) {
      manager.registerKeyframe({
        id: `kf_${i}`,
        section: `shelf_${i}`,
        gray: scene.data,
        width: scene.width,
        height: scene.height,
      });
    }
    expect(manager.keyframeCount).toBe(20);
    expect(manager.keyframes[0].id).toBe('kf_1');
  });

  it('rejects duplicate keyframe ids and resets cleanly', () => {
    const scene = makeScene(270, 480, 5);
    const manager = new MultiKeyframeRelockManager({ trackerOptions: TRACKER_OPTS });
    manager.registerKeyframe({ id: 'kf_1', gray: scene.data, width: 270, height: 480 });
    expect(() => manager.registerKeyframe({ id: 'kf_1', gray: scene.data, width: 270, height: 480 }))
      .toThrow(/duplicate keyframe id/);
    manager.processFrame(scene.data, 270, 480, 0);
    expect(manager.stats.frames).toBe(1);
    manager.reset();
    expect(manager.stats.frames).toBe(0);
    expect(manager.keyframes).toHaveLength(1);
  });
});

describe('handleFlakyNetworkScanRetry', () => {
  it('retries offline and throttled/5xx/network failures with exponential backoff while preserving the canvas', () => {
    const offline = handleFlakyNetworkScanRetry({ attempt: 1, online: false });
    expect(offline.retry).toBe(true);
    expect(offline.showReconnectingPill).toBe(true);
    expect(offline.classification).toBe('offline');
    expect(offline.preserveHighlights).toBe(true);
    expect(offline.preserveCanvas).toBe(true);
    expect(offline.clearManifest).toBe(false);

    const throttled1 = handleFlakyNetworkScanRetry({ attempt: 1, httpStatus: 429, baseDelayMs: 800 });
    const throttled2 = handleFlakyNetworkScanRetry({ attempt: 2, httpStatus: 429, baseDelayMs: 800 });
    const throttled3 = handleFlakyNetworkScanRetry({ attempt: 3, httpStatus: 429, baseDelayMs: 800 });
    expect(throttled1.classification).toBe('throttled');
    expect(throttled1.delayMs).toBe(800);
    expect(throttled2.delayMs).toBe(1600);
    expect(throttled3.delayMs).toBe(3200);
    expect(throttled1.retry && throttled1.showReconnectingPill).toBe(true);

    const server = handleFlakyNetworkScanRetry({ attempt: 1, error: new Error('HTTP 503') });
    expect(server.classification).toBe('server');
    expect(server.retry).toBe(true);

    const network = handleFlakyNetworkScanRetry({ attempt: 1, error: new TypeError('Failed to fetch') });
    expect(network.classification).toBe('network');
    expect(network.retry).toBe(true);
    expect(network.showReconnectingPill).toBe(true);

    const capped = handleFlakyNetworkScanRetry({ attempt: 4, httpStatus: 503, baseDelayMs: 800, maxDelayMs: 3000 });
    expect(capped.delayMs).toBe(3000);
  });

  it('does not retry client errors and stops after the retry budget', () => {
    const badRequest = handleFlakyNetworkScanRetry({ attempt: 1, httpStatus: 400 });
    expect(badRequest.retry).toBe(false);
    expect(badRequest.showReconnectingPill).toBe(false);
    expect(badRequest.preserveHighlights).toBe(true);
    expect(badRequest.classification).toBe('client');

    const auth = handleFlakyNetworkScanRetry({ attempt: 1, error: new Error('HTTP 403') });
    expect(auth.retry).toBe(false);

    const exhausted = handleFlakyNetworkScanRetry({ attempt: 5, httpStatus: 503, maxAttempts: 5 });
    expect(exhausted.retry).toBe(false);
    expect(exhausted.showReconnectingPill).toBe(false);
    expect(exhausted.classification).toBe('exhausted');
  });

  it('replaces same-section keyframes in place when replaceSameSection is true without ambiguity rejection', () => {
    const scene = makeScene(270, 480, 11);
    const manager = new MultiKeyframeRelockManager({ trackerOptions: TRACKER_OPTS });
    manager.registerKeyframe({
      id: 'kf_4', section: 'snacks', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'a1', label: 'Chips', x: 0.2, y: 0.2, w: 0.3, h: 0.3 }],
      replaceSameSection: true,
    });
    // Re-registering same section under a newer scan id replaces kf_4 cleanly.
    manager.registerKeyframe({
      id: 'kf_5', section: 'snacks', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'a1', label: 'Chips', x: 0.2, y: 0.2, w: 0.3, h: 0.3 }, { id: 'a2', label: 'Chickpeas', x: 0.3, y: 0.1, w: 0.2, h: 0.2 }],
      replaceSameSection: true,
    });
    // Re-registering the same id in place also succeeds without throwing.
    manager.registerKeyframe({
      id: 'kf_5', section: 'snacks', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'a1', label: 'Chips', x: 0.2, y: 0.2, w: 0.3, h: 0.3 }],
      replaceSameSection: true,
    });
    expect(manager.keyframeCount).toBe(1);
    const frame = warpScene(scene, 4, -3);
    const res = manager.processFrame(frame.data, frame.width, frame.height, 0);
    expect(res.tracked).toBe(true);
    expect(res.keyframeId).toBe('kf_5');
    expect(res.status).not.toBe('ambiguous_rejected');
    expect(manager.stats.rejectedAmbiguous).toBe(0);
  });
});

describe('#998 PR 2 relockManager replaceSameId & keyframeEpoch', () => {
  it('replaces only the matching keyframeId without evicting other keyframes sharing the same section', () => {
    const mgr = new MultiKeyframeRelockManager();
    const grayA = new Uint8Array(64 * 64);
    const grayB = new Uint8Array(64 * 64);
    for (let i = 0; i < grayA.length; i += 1) {
      grayA[i] = (i * 37) & 255;
      grayB[i] = (i * 91 + 17) & 255;
    }
    const m1 = mgr.registerKeyframe({ id: 'kf_1', section: 'same', gray: grayA, width: 64, height: 64, boxes: [], replaceSameId: true });
    expect(m1.id).toBe('kf_1');
    expect(mgr.keyframeCount).toBe(1);
    expect(mgr.keyframeEpoch).toBe(1);

    mgr.registerKeyframe({ id: 'kf_2', section: 'same', gray: grayB, width: 64, height: 64, boxes: [], replaceSameId: true });
    expect(mgr.keyframeCount).toBe(2);
    expect(mgr.keyframeEpoch).toBe(2);

    mgr.registerKeyframe({ id: 'kf_1', section: 'same', gray: grayA, width: 64, height: 64, boxes: [{ id: 'x', x: 0.1, y: 0.1, w: 0.2, h: 0.2 }], replaceSameId: true });
    expect(mgr.keyframeCount).toBe(2);
    expect(mgr.keyframes.map((k) => k.id).sort()).toEqual(['kf_1', 'kf_2']);
    expect(mgr.keyframeEpoch).toBe(3);

    const res = mgr.processFrame(grayA, 64, 64, 100);
    expect(res.keyframeEpoch).toBe(3);
  });

  it('waits 2.5s and allows at most one smaller retry on scan timeout (#998 PR B)', () => {
    const first = handleFlakyNetworkScanRetry({
      attempt: 1,
      isTimeout: true,
      error: new Error('scan_idle_timeout_15000ms'),
    });
    expect(first.retry).toBe(true);
    expect(first.delayMs).toBe(2500);
    expect(first.smallerRetry).toBe(true);

    const second = handleFlakyNetworkScanRetry({
      attempt: 2,
      isTimeout: true,
      error: new Error('scan_idle_timeout_15000ms'),
    });
    expect(second.retry).toBe(false);
    expect(second.smallerRetry).toBe(false);
    expect(second.classification).toBe('exhausted');
  });
});
