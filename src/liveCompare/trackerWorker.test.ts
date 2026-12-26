import { describe, it, expect } from 'vitest';
import {
  MultiKeyframeSceneTracker,
  buildKeyframeReference,
  computeSceneHomographyRelock,
  createTrackerWorkerHandler,
  extractOrbFeatures,
  projectCorners,
  validateHomography,
} from './trackerWorker.js';
import {
  computeLaplacianVariance,
  evaluateSharpFrame,
  selectSharpestFrame,
  type GrayFrame,
} from './sharpFrameGate.js';

// ── Deterministic synthetic scenes ──────────────────────────────────────────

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

/** High-contrast unique scene with many corners (simulates a cluttered fridge shelf). */
function makeScene(w = 270, h = 480, seed = 7): GrayFrame {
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

/** Simulate camera motion: p_cur = scale * R(rot) * (p_ref - center) + center + (tx, ty). */
function warpScene(src: GrayFrame, tx: number, ty: number, scale = 1, rot = 0): GrayFrame {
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

function expectedCorners(w: number, h: number, tx: number, ty: number, scale: number, rot: number): number[] {
  const cx = w / 2;
  const cy = h / 2;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return [[0, 0], [w, 0], [w, h], [0, h]].flatMap(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    return [cx + scale * (c * dx - s * dy) + tx, cy + scale * (s * dx + c * dy) + ty];
  });
}

function addGaussianNoise(frame: GrayFrame, amp: number, seed = 1): GrayFrame {
  const rnd = mulberry32(seed);
  const out = new Uint8Array(frame.data.length);
  for (let i = 0; i < out.length; i++) {
    out[i] = Math.max(0, Math.min(255, Math.round(frame.data[i] + (rnd() * 2 - 1) * amp)));
  }
  return { data: out, width: frame.width, height: frame.height };
}

const FAST_ORB = { maxLongEdge: 480, maxKeypoints: 300 };

// ── Homography relock core ──────────────────────────────────────────────────

describe('computeSceneHomographyRelock', () => {
  it('recovers a camera pan/scale/rotation homography with sub-pixel corners', () => {
    const scene = makeScene(270, 480, 7);
    const ref = extractOrbFeatures(scene.data, scene.width, scene.height, FAST_ORB);
    expect(ref.keypoints.length).toBeGreaterThan(80);
    const cur = warpScene(scene, 18, -12, 1.04, 0.025);
    const curF = extractOrbFeatures(cur.data, cur.width, cur.height, FAST_ORB);
    const res = computeSceneHomographyRelock(ref, curF);
    expect(res.ok).toBe(true);
    expect(res.homography).not.toBeNull();
    expect(res.confidence).toBeGreaterThan(0.6);
    expect(res.inliers).toBeGreaterThanOrEqual(20);
    const corners = projectCorners(res.homography!, ref.width, ref.height);
    const gt = expectedCorners(ref.width, ref.height, 18, -12, 1.04, 0.025);
    const maxErr = Math.max(...corners.map((v, i) => Math.abs(v - gt[i])));
    expect(maxErr).toBeLessThan(2.5);
  });

  it('rejects empty, flat and low-texture frames', () => {
    const scene = makeScene(270, 480, 13);
    const ref = extractOrbFeatures(scene.data, scene.width, scene.height, FAST_ORB);
    const flat = new Uint8Array(270 * 480).fill(128);
    const flatF = extractOrbFeatures(flat, 270, 480, FAST_ORB);
    expect(flatF.keypoints.length).toBeLessThan(10);
    const res = computeSceneHomographyRelock(ref, flatF);
    expect(res.ok).toBe(false);
    expect(res.homography).toBeNull();
  });

  it('rejects an unrelated scene and repeated-packaging lookalikes (no local snap)', () => {
    const a = makeScene(270, 480, 21);
    const b = makeScene(270, 480, 99);
    const refA = extractOrbFeatures(a.data, a.width, a.height, FAST_ORB);
    const featB = extractOrbFeatures(b.data, b.width, b.height, FAST_ORB);
    const cross = computeSceneHomographyRelock(refA, featB);
    expect(cross.ok).toBe(false);

    // Scene built from a grid of identical, repeated "packaging" labels: a
    // local patch matches anywhere, so only whole-scene spread + consensus may pass.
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
    // A "frame" with just one cropped repeated label (local patch, narrow spread).
    const patch = new Uint8Array(w * h).fill(235);
    for (let y = 0; y < 54; y++) {
      for (let x = 0; x < 64; x++) {
        const dark = ((x - 32) ** 2) / 900 + ((y - 27) ** 2) / 500 < 1 || (x + y) % 17 < 3;
        patch[(180 + y) * w + 90 + x] = dark ? 25 : 235;
      }
    }
    const refRep = extractOrbFeatures(repeated, w, h, FAST_ORB);
    const patchF = extractOrbFeatures(patch, w, h, FAST_ORB);
    const bad = computeSceneHomographyRelock(refRep, patchF);
    expect(bad.ok).toBe(false);
  });
});

// ── Multi-keyframe tracker ──────────────────────────────────────────────────

describe('MultiKeyframeSceneTracker', () => {
  it('locks the right keyframe, projects boxes onto the moving item, and aligns corners', () => {
    const sceneA = makeScene(270, 480, 3);
    const sceneB = makeScene(270, 480, 44);
    const tracker = new MultiKeyframeSceneTracker({ orb: FAST_ORB });
    tracker.addKeyframe({
      id: 'shelf_A',
      section: 'shelf_A',
      gray: sceneA.data,
      width: sceneA.width,
      height: sceneA.height,
      boxes: [{ id: 'item_1', label: 'olives', x: 0.25, y: 0.3, w: 0.3, h: 0.25 }],
    });
    tracker.addKeyframe({
      id: 'shelf_B',
      section: 'shelf_B',
      gray: sceneB.data,
      width: sceneB.width,
      height: sceneB.height,
      boxes: [{ id: 'item_2', label: 'peas', x: 0.2, y: 0.2, w: 0.3, h: 0.3 }],
    });

    const frame1 = warpScene(sceneA, 10, -6, 1.0, 0);
    const r1 = tracker.processFrame(frame1.data, frame1.width, frame1.height, 0);
    expect(r1.tracked).toBe(true);
    expect(r1.keyframeId).toBe('shelf_A');
    expect(r1.relocked).toBe(true);
    expect(r1.boxes).toHaveLength(1);
    expect(r1.boxes[0].visible).toBe(true);
    // Box center moved 10px right, 6px up vs reference center (0.4*270, 0.425*480).
    expect(r1.boxes[0].center.x).toBeCloseTo(0.4 * 270 + 10, 0);
    expect(r1.boxes[0].center.y).toBeCloseTo(0.425 * 480 - 6, 0);

    // Steady tracking on the next view: no relock, corners track the pan.
    const frame2 = warpScene(sceneA, 16, -10, 1.0, 0);
    const r2 = tracker.processFrame(frame2.data, frame2.width, frame2.height, 33);
    expect(r2.tracked).toBe(true);
    expect(r2.keyframeId).toBe('shelf_A');
    expect(r2.relocked).toBe(false);
    expect(r2.boxes[0].center.x).toBeGreaterThan(r1.boxes[0].center.x);
  });

  it('rejects empty frames with no ghost overlays and recovers by relocking on return', () => {
    const scene = makeScene(270, 480, 5);
    const tracker = new MultiKeyframeSceneTracker({ orb: FAST_ORB });
    tracker.addKeyframe({
      id: 'fridge_A', section: 'fridge_A', gray: scene.data, width: scene.width, height: scene.height,
      boxes: [{ id: 'item_1', x: 0.3, y: 0.3, w: 0.25, h: 0.25 }],
    });
    const first = tracker.processFrame(warpScene(scene, 0, 0).data, 270, 480, 0);
    expect(first.tracked).toBe(true);

    const blank = new Uint8Array(270 * 480).fill(150);
    const emptyRes = tracker.processFrame(blank, 270, 480, 33);
    expect(emptyRes.tracked).toBe(false);
    expect(emptyRes.visible).toBe(false);
    expect(emptyRes.boxes).toHaveLength(0);
    expect(emptyRes.keyframeId).toBeNull();

    // Low-texture dark panel (not just flat gray): still no ghost overlays.
    const darkPanel = new Uint8Array(270 * 480);
    for (let i = 0; i < darkPanel.length; i++) darkPanel[i] = 40 + (i % 7);
    const panelRes = tracker.processFrame(darkPanel, 270, 480, 66);
    expect(panelRes.tracked).toBe(false);
    expect(panelRes.boxes).toHaveLength(0);

    // Return to the same scene → relock within <= 2 processed frames.
    const back = warpScene(scene, 12, 8, 1.0, 0.01);
    const relock = tracker.processFrame(back.data, back.width, back.height, 99);
    expect(relock.tracked).toBe(true);
    expect(relock.keyframeId).toBe('fridge_A');
    expect(relock.relocked).toBe(true);
    expect(relock.boxes[0].visible).toBe(true);
  });

  it('never relocks to a wrong item across a repeated-packaging revisit (0 wrong relocks)', () => {
    const sceneA = makeScene(270, 480, 3);
    const sceneB = makeScene(270, 480, 44);
    // sceneB shares a repeated packaging texture band with A, but different layout.
    for (let y = 0; y < 50; y++) {
      for (let x = 0; x < 270; x++) {
        const stripe = (x % 18 < 9 ? 230 : 20) ^ ((y % 9 < 4) ? 0 : 60);
        sceneB.data[y * 270 + x] = stripe;
      }
    }
    const tracker = new MultiKeyframeSceneTracker({ orb: FAST_ORB });
    tracker.addKeyframe({
      id: 'kf_A', section: 'A', gray: sceneA.data, width: 270, height: 480,
      boxes: [{ id: 'a1', x: 0.2, y: 0.2, w: 0.3, h: 0.2 }],
    });
    tracker.addKeyframe({
      id: 'kf_B', section: 'B', gray: sceneB.data, width: 270, height: 480,
      boxes: [{ id: 'b1', x: 0.4, y: 0.4, w: 0.3, h: 0.2 }],
    });

    const order = [sceneA, sceneA, sceneB, sceneB, sceneA, sceneB, sceneA];
    let wrongRelocks = 0;
    order.forEach((scene, i) => {
      const f = warpScene(scene, (i % 3) * 4 - 4, (i % 2) * 3, 1.0, 0);
      const r = tracker.processFrame(f.data, f.width, f.height, i * 33);
      const expected = scene === sceneA ? 'A' : 'B';
      if (r.relocked && r.tracked && r.section !== expected) wrongRelocks++;
      // Any visible overlay must belong to the scene actually on screen.
      if (r.boxes.some((b) => b.visible) && r.section !== expected) wrongRelocks++;
    });
    expect(wrongRelocks).toBe(0);
  });

  it('rejects ambiguous relock between two identical-looking scenes with different items', () => {
    const scene = makeScene(270, 480, 9);
    const tracker = new MultiKeyframeSceneTracker({ orb: FAST_ORB });
    tracker.addKeyframe({
      id: 'brand_x', section: 'brand_x', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'x', x: 0.2, y: 0.2, w: 0.2, h: 0.2 }],
    });
    tracker.addKeyframe({
      id: 'brand_y', section: 'brand_y', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'y', x: 0.5, y: 0.5, w: 0.2, h: 0.2 }],
    });
    const f = warpScene(scene, 4, -3);
    const r = tracker.processFrame(f.data, f.width, f.height, 0);
    expect(r.tracked).toBe(false);
    expect(r.reason).toBe('ambiguous_scene_relock_rejected');
    expect(r.boxes).toHaveLength(0);
  });

  it('damps estimate jitter with One-Euro smoothing while following a real pan', () => {
    const scene = makeScene(270, 480, 17);
    const tracker = new MultiKeyframeSceneTracker({ orb: FAST_ORB, smooth: true });
    tracker.addKeyframe({
      id: 'shelf', section: 'shelf', gray: scene.data, width: 270, height: 480,
      boxes: [{ id: 'b', x: 0.25, y: 0.25, w: 0.3, h: 0.3 }],
    });
    const rawXs: number[] = [];
    const smoothXs: number[] = [];
    for (let i = 0; i < 36; i++) {
      // stationary camera + alternating +-3px jitter at 30 fps
      const jitter = i % 2 === 0 ? 3 : -3;
      const f = warpScene(scene, jitter, 0, 1.0, 0);
      const r = tracker.processFrame(f.data, f.width, f.height, i * (1000 / 30));
      expect(r.tracked).toBe(true);
      rawXs.push(r.rawCorners![0]);
      smoothXs.push(r.smoothedCorners![0]);
    }
    const energy = (xs: number[]) => xs.slice(6).reduce((sum, v, i, arr) => (i ? sum + (v - arr[i - 1]) ** 2 : 0), 0);
    expect(energy(smoothXs)).toBeLessThan(energy(rawXs) * 0.5);

    // Fast pan: smoothed corner should still follow the trend.
    const start = tracker.processFrame(warpScene(scene, 0, 0).data, 270, 480, 1500);
    const end = tracker.processFrame(warpScene(scene, 45, 0).data, 270, 480, 4000);
    expect(end.tracked).toBe(true);
    const lag = 45 - (end.smoothedCorners![0] - start.smoothedCorners![0]);
    expect(lag).toBeLessThan(22);
  });
});

// ── Sharp frame gate ────────────────────────────────────────────────────────

describe('sharpFrameGate', () => {
  function blurred(src: GrayFrame, radius = 4): GrayFrame {
    const { width: w, height: h } = src;
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0;
        let n = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          const yy = Math.max(0, Math.min(h - 1, y + dy));
          for (let dx = -radius; dx <= radius; dx++) {
            const xx = Math.max(0, Math.min(w - 1, x + dx));
            sum += src.data[yy * w + xx];
            n++;
          }
        }
        out[y * w + x] = Math.round(sum / n);
      }
    }
    return { data: out, width: w, height: h };
  }

  it('scores a sharp scene above a blurred one and rejects blur/flat/dark frames', () => {
    const sharp = makeScene(160, 160, 31);
    const soft = blurred(sharp, 8);
    const flat = { data: new Uint8Array(160 * 160).fill(120), width: 160, height: 160 };
    const dark = { data: new Uint8Array(160 * 160).fill(4), width: 160, height: 160 };
    const sharpVar = computeLaplacianVariance(sharp);
    const softVar = computeLaplacianVariance(soft);
    expect(sharpVar).toBeGreaterThan(softVar * 4);
    expect(evaluateSharpFrame(sharp).accepted).toBe(true);
    expect(evaluateSharpFrame(soft).accepted).toBe(false);
    expect(evaluateSharpFrame(flat).accepted).toBe(false);
    expect(evaluateSharpFrame(dark).accepted).toBe(false);
  });

  it('selects the sharpest still candidate and honours stillness gating', () => {
    const sharp = makeScene(160, 160, 31);
    const soft = blurred(sharp, 8);
    // A moving frame differs strongly from the previous one.
    const moved = makeScene(160, 160, 77);
    const frames = [
      { ...soft, id: 'soft' },
      { ...sharp, id: 'sharp' },
      { ...moved, id: 'moved' },
    ];
    const picked = selectSharpestFrame(frames, { maxMeanAbsDiff: 12 });
    expect(picked?.id).not.toBe('soft');
    // Without a stillness gate the sharpest frame wins.
    const pickedNoStill = selectSharpestFrame([frames[0], frames[1]]);
    expect(pickedNoStill?.id).toBe('sharp');
    // Blur-only input returns null so the caller can request another frame.
    expect(selectSharpestFrame([frames[0]])).toBeNull();
  });
});

// ── Worker protocol ─────────────────────────────────────────────────────────

describe('tracker worker protocol', () => {
  it('handles init, addKeyframe, frame and reset messages', () => {
    const scene = makeScene(270, 480, 11);
    const handle = createTrackerWorkerHandler({ orb: FAST_ORB });
    const ready = handle({
      type: 'init',
      refs: [{ id: 'k1', section: 's1', gray: scene.data, width: 270, height: 480 }],
    });
    expect(ready).toEqual({ type: 'ready', keyframes: 1 });
    const frame = warpScene(scene, 6, -4);
    const res = handle({ type: 'frame', gray: frame.data, width: 270, height: 480, timestampMs: 0 });
    expect(res.type).toBe('result');
    if (res.type === 'result') {
      expect(res.result.tracked).toBe(true);
      expect(res.result.keyframeId).toBe('k1');
    }
    const added = handle({
      type: 'addKeyframe',
      keyframe: { id: 'k2', section: 's2', gray: makeScene(270, 480, 22).data, width: 270, height: 480 },
    });
    expect(added).toEqual({ type: 'keyframeAdded', id: 'k2' });
    const reset = handle({ type: 'reset' });
    expect(reset).toEqual({ type: 'ready', keyframes: 2 });
  });

  it('refuses invalid homographies', () => {
    expect(validateHomography([1, 0, 0, 0, 1, 0, 0, 0, 1], 100, 100).ok).toBe(true);
    expect(validateHomography([0, 0, 0, 0, 0, 0, 0, 0, 1], 100, 100).ok).toBe(false);
    expect(validateHomography([10, 0, 0, 0, 10, 0, 0, 0, 1], 100, 100).ok).toBe(false);
  });

  it('builds keyframe references from raw gray frames', () => {
    const scene = makeScene(200, 200, 4);
    const ref = buildKeyframeReference({ id: 'ref', gray: scene.data, width: 200, height: 200 }, FAST_ORB);
    expect(ref.id).toBe('ref');
    expect(ref.features.keypoints.length).toBeGreaterThan(20);
    expect(ref.features.descriptors.length).toBe(ref.features.keypoints.length * 8);
  });
});

describe('#998 PR 2 trackerWorker gyroAim disambiguation & replaceSameId', () => {
  it('keeps sibling keyframes sharing the same section when replaceSameId is set', () => {
    const tracker = new MultiKeyframeSceneTracker();
    const g = new Uint8Array(64 * 64);
    for (let i = 0; i < g.length; i += 1) g[i] = (i * 53) & 255;
    tracker.addKeyframe({ id: 'kf_1', section: 'shared', gray: g, width: 64, height: 64, replaceSameId: true, gyroAim: { yaw: 0, pitch: 0 } });
    tracker.addKeyframe({ id: 'kf_2', section: 'shared', gray: g, width: 64, height: 64, replaceSameId: true, gyroAim: { yaw: -60, pitch: 0 } });
    expect(tracker.keyframes.map((k) => k.id)).toEqual(['kf_1', 'kf_2']);
    tracker.addKeyframe({ id: 'kf_1', section: 'shared', gray: g, width: 64, height: 64, replaceSameId: true, gyroAim: { yaw: 2, pitch: 0 } });
    expect(tracker.keyframes.map((k) => k.id).sort()).toEqual(['kf_1', 'kf_2']);
    expect(tracker.keyframes.find((k) => k.id === 'kf_1')?.gyroAim?.yaw).toBe(2);
  });
  it('#998 PR 7: replaceSameId updates boxes in-place while preserving active lock & homography', () => {
    const tracker = new MultiKeyframeSceneTracker();
    const scene = makeScene(240, 240, 17);
    tracker.addKeyframe({
      id: 'kf_1',
      section: 's1',
      gray: scene.data,
      width: 240,
      height: 240,
      boxes: [{ id: 'it_1', x: 0.1, y: 0.1, w: 0.2, h: 0.2 }],
      replaceSameId: true,
      activate: true,
    });
    const r1 = tracker.processFrame(scene.data, 240, 240, 100);
    expect(r1.tracked).toBe(true);
    expect(r1.keyframeId).toBe('kf_1');
    expect(r1.boxes).toHaveLength(1);

    tracker.addKeyframe({
      id: 'kf_1',
      section: 's1',
      gray: scene.data,
      width: 240,
      height: 240,
      boxes: [
        { id: 'it_1', x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
        { id: 'it_2', x: 0.5, y: 0.3, w: 0.2, h: 0.3 },
      ],
      replaceSameId: true,
      activate: true,
    });
    expect(tracker.activeKeyframeId).toBe('kf_1');
    const r2 = tracker.processFrame(scene.data, 240, 240, 150);
    expect(r2.tracked).toBe(true);
    expect(r2.keyframeId).toBe('kf_1');
    expect(r2.boxes.map((b) => b.id)).toEqual(['it_1', 'it_2']);
  });

});
