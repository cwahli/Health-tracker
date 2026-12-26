import { describe, it, expect } from 'vitest';
import {
  SpatialPoseTracker,
  cameraDeltaFromHomography,
  computeTargetGuidance,
  directionFromPoseToTarget,
  formatDirectionLabel,
} from './spatialNav.js';

function translationH(tx: number, ty: number, sx = 1, sy = 1): number[] {
  return [sx, 0, tx, 0, sy, ty, 0, 0, 1];
}

describe('spatialNav — homography translation signs', () => {
  it('derives camera motion opposite to scene feature motion (viewpoint units)', () => {
    // Features move DOWN (+dy) => camera moved UP (camY negative).
    const down = cameraDeltaFromHomography(translationH(0, 40), 200, 200);
    expect(down.dx).toBeCloseTo(0, 6);
    expect(down.dy).toBeCloseTo(-0.2, 6);

    // Features move RIGHT (+dx) => camera moved LEFT (camX negative).
    const right = cameraDeltaFromHomography(translationH(50, 0), 200, 100);
    expect(right.dx).toBeCloseTo(-0.25, 6);
    expect(right.dy).toBeCloseTo(0, 6);

    // Features move LEFT => camera moved RIGHT.
    const left = cameraDeltaFromHomography(translationH(-50, 0), 200, 100);
    expect(left.dx).toBeCloseTo(0.25, 6);

    // Missing/invalid homography yields no motion.
    expect(cameraDeltaFromHomography(null, 200, 100)).toEqual({ dx: 0, dy: 0 });
    expect(cameraDeltaFromHomography([1, 0, 0, 0, 1, 0], 200, 100)).toEqual({ dx: 0, dy: 0 });
  });
});

describe('spatialNav — anchored pose tracking and relock drift reset', () => {
  it('anchors keyframes at capture pose and re-anchors on relock instead of accumulating drift', () => {
    const tracker = new SpatialPoseTracker();
    tracker.anchorKeyframe('kf_1', { camX: 0, camY: 0 });
    const p1 = tracker.update({
      keyframeId: 'kf_1',
      tracked: true,
      homography: translationH(0, 50), // scene down 0.25 => camera up
      refWidth: 200,
      refHeight: 200,
    });
    expect(p1.camX).toBeCloseTo(0, 6);
    expect(p1.camY).toBeCloseTo(-0.25, 6);

    // Drift during a long pan would normally accumulate; relock on kf_1
    // restarts from the anchor using the fresh homography translation.
    const relock = tracker.update({
      keyframeId: 'kf_1',
      tracked: true,
      relocked: true,
      homography: translationH(-30, 0), // scene left => camera right
      refWidth: 200,
      refHeight: 200,
    });
    expect(relock.camX).toBeCloseTo(0.15, 6);
    expect(relock.camY).toBeCloseTo(0, 6);
    expect(tracker.getRelockResets()).toBeGreaterThanOrEqual(1);

    // A different keyframe has its own capture anchor.
    tracker.anchorKeyframe('kf_2', { camX: 0.6, camY: -0.1 });
    const p2 = tracker.update({
      keyframeId: 'kf_2',
      tracked: true,
      relocked: true,
      homography: translationH(0, 40),
      refWidth: 200,
      refHeight: 200,
    });
    expect(p2.camX).toBeCloseTo(0.6, 6);
    expect(p2.camY).toBeCloseTo(-0.3, 6);
    expect(tracker.getActiveKeyframeId()).toBe('kf_2');

    // Untracked frame keeps the last confident pose.
    const lost = tracker.update({
      keyframeId: null,
      tracked: false,
      homography: null,
      refWidth: 200,
      refHeight: 200,
    });
    expect(lost).toEqual(p2);
    // p2 moved 0.2 viewport units away from its kf_2 capture anchor.
    expect(tracker.distanceFromKeyframes()).toBeCloseTo(0.2, 6);
    // A pose still at its keyframe anchor has zero displacement.
    expect(tracker.distanceFromKeyframes({ camX: 0.6, camY: -0.1 })).toBeCloseTo(0, 6);
  });
});

describe('spatialNav — directional guidance to target items', () => {
  it('computes readable directions from current pose to target world position', () => {
    const up = directionFromPoseToTarget({ camX: 0, camY: 0 }, { camX: 0.02, camY: -0.4 });
    expect(up.direction).toBe('up');
    expect(up.arrow).toBe('↑');
    expect(up.key).toBe('liveCompareMoveUp');

    const right = directionFromPoseToTarget({ camX: 0, camY: 0 }, { camX: 0.5, camY: 0.02 });
    expect(right.direction).toBe('right');
    expect(right.arrow).toBe('→');
    expect(right.key).toBe('liveCompareMoveRight');
  });

  it('shows guidance for out-of-keyframe or non-visible targets and hides it when locked on target', () => {
    const base = {
      currentPose: { camX: 0.2, camY: 0 },
      targetPose: { camX: 0.2, camY: 0.8 },
      targetKeyframeId: 'kf_1',
      targetLocalId: 'i2',
      targetRank: 1,
      targetLabel: 'Soto Ayam / Chicken Soup',
    };
    // Same keyframe but target not visible => arrow.
    const off = computeTargetGuidance({ ...base, activeKeyframeId: 'kf_1', targetVisible: false });
    expect(off?.direction).toBe('down');
    expect(off?.arrow).toBe('↓');
    expect(formatDirectionLabel(off!, { liveCompareMoveDown: 'Move down to find {target}' }))
      .toBe('↓ Move down to find #1 Soto Ayam / Chicken Soup');

    // Looking at a different section (kf_2) even with visible=true stale coords:
    // the target's keyframe is not active, so guidance still shows.
    const other = computeTargetGuidance({ ...base, activeKeyframeId: 'kf_2', targetVisible: true });
    expect(other).not.toBeNull();
    expect(other?.targetKeyframeId).toBe('kf_1');

    // Relocked back onto kf_1 with item visible: arrow disappears.
    const locked = computeTargetGuidance({ ...base, activeKeyframeId: 'kf_1', targetVisible: true });
    expect(locked).toBeNull();
  });
});

describe('#998 PR 2 spatialNav centre displacement & untracked gyro pose', () => {
  it('measures near-zero displacement for pure rotation around the image centre', () => {
    const w = 480;
    const h = 640;
    const cx = w / 2;
    const cy = h / 2;
    const theta = (20 * Math.PI) / 180;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    // Rotation around (cx, cy) moves (0,0) far away but leaves (cx,cy) fixed.
    const H = [
      c, -s, cx - c * cx + s * cy,
      s, c, cy - s * cx - c * cy,
      0, 0, 1,
    ];
    const delta = cameraDeltaFromHomography(H, w, h);
    expect(Math.abs(delta.dx)).toBeLessThan(1e-6);
    expect(Math.abs(delta.dy)).toBeLessThan(1e-6);
  });

  it('updates pose from gyroscope deltas while untracked', () => {
    const tracker = new SpatialPoseTracker();
    tracker.anchorKeyframe('kf_1', { camX: 0, camY: 0 });
    tracker.update({
      keyframeId: 'kf_1',
      tracked: true,
      homography: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      refWidth: 480,
      refHeight: 640,
      gyroAim: { yaw: 0, pitch: 0 },
    });
    const moved = tracker.update({
      keyframeId: null,
      tracked: false,
      homography: null,
      refWidth: 480,
      refHeight: 640,
      gyroAim: { yaw: -52, pitch: 0 },
    });
    expect(moved.camX).toBeCloseTo(-1, 2);
    expect(moved.camY).toBeCloseTo(0, 2);
  });
});
