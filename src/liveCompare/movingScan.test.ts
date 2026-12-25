import { describe, it, expect } from 'vitest';
import {
  RollingSharpFrameBuffer,
  evaluateBackgroundScanPolicy,
  shouldActivateScanResult,
  type RollingFrameEntry,
} from './movingScan.js';

function frame(value: number, timestampMs: number, contrast = 60): RollingFrameEntry {
  const width = 32;
  const height = 32;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (contrast <= 0) {
        data[y * width + x] = value;
      } else {
        // High-contrast checker edges => high Laplacian variance.
        data[y * width + x] = (x + y) % 2 === 0
          ? Math.max(0, value - contrast)
          : Math.min(255, value + contrast);
      }
    }
  }
  return { width, height, data, timestampMs };
}

describe('RollingSharpFrameBuffer — moving-video sharp framing', () => {
  it('keeps a 3-5 frame recent window and selects sharpest on sharpness+exposure only (no stillness veto)', () => {
    const buf = new RollingSharpFrameBuffer(5, 400);
    for (let i = 0; i < 5; i++) buf.push(frame(120, i * 100, 10));
    expect(buf.length).toBe(5);
    buf.push(frame(120, 500, 10));
    // 400ms window at t=500 keeps frames >= 100ms (5 max frames).
    expect(buf.recent(500).map((f) => f.timestampMs)).toEqual([100, 200, 300, 400, 500]);

    const blurred = frame(128, 600, 0);
    const sharpMid = frame(128, 700, 30);
    const sharpEnd = frame(128, 800, 60);
    buf.push(blurred);
    buf.push(sharpMid);
    buf.push(sharpEnd);
    // Even with an explicit stillness gate of 0 (which would reject every
    // moving-video frame), selection ignores stillness and picks the sharpest.
    const best = buf.selectSharpest({ minLaplacianVar: 20, minMeanLuma: 10, maxMeanLuma: 245, maxMeanAbsDiff: 0 }, 800);
    expect(best).not.toBeNull();
    expect(best!.timestampMs).toBe(800);
    expect(best!.width).toBe(32);
  });

  it('selectMostRecentSharp prefers the newest sharp frame for pose-anchored scans', () => {
    const buf = new RollingSharpFrameBuffer(4, 400);
    // Older frame is sharper (higher contrast) but stale; newest is still
    // sharp enough and must win so the reference matches the current pose.
    buf.push(frame(128, 300, 60));
    buf.push(frame(128, 400, 30));
    const picked = buf.selectMostRecentSharp({ minLaplacianVar: 20, minMeanLuma: 10, maxMeanLuma: 245 }, 400);
    expect(picked?.timestampMs).toBe(400);
    // If the newest frame is blurred, fall back to the previous sharp one.
    buf.push(frame(128, 500, 0));
    const fallback = buf.selectMostRecentSharp({ minLaplacianVar: 20, minMeanLuma: 10, maxMeanLuma: 245 }, 500);
    expect(fallback?.timestampMs).toBe(400);
  });

  it('rejects underexposed/blurred frames and returns null when none qualify', () => {
    const buf = new RollingSharpFrameBuffer(4, 400);
    buf.push(frame(20, 100, 4)); // too dark (mean ~20 borderline below 25)
    buf.push(frame(128, 200, 0)); // flat/blurred
    expect(buf.selectSharpest({ minLaplacianVar: 30, minMeanLuma: 25, maxMeanLuma: 245 }, 200)).toBeNull();
  });
});

describe('evaluateBackgroundScanPolicy — moving-video background scanning', () => {
  const base = {
    nowMs: 10000,
    lastScanAtMs: 6000,
    inFlight: 0,
    maxInFlight: 2,
    minSpacingMs: 3500,
    frozen: false,
    online: true,
    needsNewScan: false,
    displacementFromKeyframe: 0,
    minDisplacement: 0.22,
    hasSharpFrame: true,
    enabled: true,
    hasManifest: true,
  };

  it('triggers on needsNewScan or significant cumulative displacement with cooldown and concurrency limits', () => {
    expect(evaluateBackgroundScanPolicy({ ...base, needsNewScan: true }))
      .toEqual({ shouldScan: true, reason: 'needs_new_scan' });
    expect(evaluateBackgroundScanPolicy({ ...base, displacementFromKeyframe: 0.3 }))
      .toEqual({ shouldScan: true, reason: 'displaced' });
    expect(evaluateBackgroundScanPolicy({ ...base, displacementFromKeyframe: 0.1 }))
      .toEqual({ shouldScan: false, reason: 'idle' });
    // Cooldown (<3.5s since last scan).
    expect(evaluateBackgroundScanPolicy({ ...base, lastScanAtMs: 7500, displacementFromKeyframe: 0.4 }))
      .toEqual({ shouldScan: false, reason: 'cooldown' });
    // Max 1-2 in-flight.
    expect(evaluateBackgroundScanPolicy({ ...base, inFlight: 2, needsNewScan: true }))
      .toEqual({ shouldScan: false, reason: 'max_in_flight' });
    expect(evaluateBackgroundScanPolicy({ ...base, inFlight: 1, maxInFlight: 1, needsNewScan: true }))
      .toEqual({ shouldScan: false, reason: 'max_in_flight' });
    expect(evaluateBackgroundScanPolicy({ ...base, inFlight: 1, maxInFlight: 2, needsNewScan: true }).shouldScan).toBe(true);
    // Paused while frozen / offline / no sharp frame.
    expect(evaluateBackgroundScanPolicy({ ...base, frozen: true, needsNewScan: true }).shouldScan).toBe(false);
    expect(evaluateBackgroundScanPolicy({ ...base, online: false, needsNewScan: true })).toEqual({ shouldScan: false, reason: 'offline' });
    expect(evaluateBackgroundScanPolicy({ ...base, hasSharpFrame: false, needsNewScan: true })).toEqual({ shouldScan: false, reason: 'no_sharp_frame' });
  });
});

describe('shouldActivateScanResult — late scans never paint cross-section labels', () => {
  it('keeps late scan results in inventory when the user panned to another keyframe', () => {
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_2',
      activeKeyframeId: 'kf_1',
      scanPose: { camX: 0, camY: 0 },
      currentPose: { camX: 0, camY: 0 },
      hasActiveManifest: true,
    })).toBe(false);
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_2',
      activeKeyframeId: 'kf_2',
      scanPose: { camX: 0, camY: 0 },
      currentPose: { camX: 1, camY: 0 },
      hasActiveManifest: true,
    })).toBe(true);
    // Untracked new section: activate only when camera is still near capture pose.
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_2',
      activeKeyframeId: null,
      scanPose: { camX: 0.2, camY: 0 },
      currentPose: { camX: 0.3, camY: 0 },
      hasActiveManifest: true,
    })).toBe(true);
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_2',
      activeKeyframeId: null,
      scanPose: { camX: 0.2, camY: 0 },
      currentPose: { camX: 1.2, camY: 0 },
      hasActiveManifest: true,
    })).toBe(false);
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_1',
      activeKeyframeId: null,
      scanPose: { camX: 2, camY: 0 },
      currentPose: { camX: 0, camY: 0 },
      hasActiveManifest: false,
    })).toBe(true);
  });

  it('activates kf_2 when the tracker is untracked (trackedKeyframeId = null) despite a stale active keyframe', () => {
    // Overlay call sites now pass trackedKeyframeId directly instead of
    // `trackedKeyframeId || activeKeyframeId`: after lost tracking, the new
    // shelf kf_2 must activate and render its own bounding boxes.
    const trackedKeyframeId: string | null = null;
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_2',
      activeKeyframeId: trackedKeyframeId,
      scanPose: { camX: 0.1, camY: 0 },
      currentPose: { camX: 0.15, camY: 0 },
      hasActiveManifest: true,
    })).toBe(true);
    // The stale rendered keyframe id would have blocked activation.
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_2',
      activeKeyframeId: 'kf_1',
      scanPose: { camX: 0.1, camY: 0 },
      currentPose: { camX: 0.15, camY: 0 },
      hasActiveManifest: true,
    })).toBe(false);
  });

  it('upgrades a locked active keyframe when a same-view scan finds more items (#974)', () => {
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_3',
      activeKeyframeId: 'kf_2',
      scanPose: { camX: 0.1, camY: 0 },
      currentPose: { camX: 0.18, camY: 0.05 },
      hasActiveManifest: true,
      incomingItemCount: 2,
      activeItemCount: 1,
    })).toBe(true);
    // Same or fewer items stays locked
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_4',
      activeKeyframeId: 'kf_2',
      scanPose: { camX: 0.1, camY: 0 },
      currentPose: { camX: 0.18, camY: 0.05 },
      hasActiveManifest: true,
      incomingItemCount: 1,
      activeItemCount: 1,
    })).toBe(false);
    // More items far away from current pose stays locked
    expect(shouldActivateScanResult({
      scanKeyframeId: 'kf_5',
      activeKeyframeId: 'kf_2',
      scanPose: { camX: 0.1, camY: 0 },
      currentPose: { camX: 1.5, camY: 0 },
      hasActiveManifest: true,
      incomingItemCount: 3,
      activeItemCount: 1,
    })).toBe(false);
  });
});
