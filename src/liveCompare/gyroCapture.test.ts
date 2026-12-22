import { describe, it, expect } from 'vitest';
import {
  GYRO_BASE_SPACING_MS,
  GYRO_FAST_SPACING_MS,
  GYRO_MIN_SHIFT_DEG,
  GYRO_PAUSE_MS,
  GyroCaptureArbiter,
  angleDeltaDeg,
  gyroDirection,
  shiftDegrees,
  supportsDeviceOrientation,
  wrapDeg,
  yawPitchFromOrientation,
} from './gyroCapture.js';

describe('gyroCapture (Contract #934 option 2)', () => {
  it('wraps angles and computes the shortest signed delta across 0/360', () => {
    expect(wrapDeg(0)).toBe(0);
    expect(wrapDeg(180)).toBe(180);
    expect(wrapDeg(-180)).toBe(180);
    expect(wrapDeg(270)).toBe(-90);
    expect(wrapDeg(359)).toBe(-1);
    expect(wrapDeg(NaN)).toBe(0);
    expect(angleDeltaDeg(350, 10)).toBe(20);
    expect(angleDeltaDeg(10, 350)).toBe(-20);
    expect(angleDeltaDeg(0, 90)).toBe(90);
  });

  it('detects DeviceOrientation support and degrades gracefully without a sensor', () => {
    expect(supportsDeviceOrientation({} as any)).toBe(false);
    expect(supportsDeviceOrientation({ DeviceOrientationEvent: function () {} } as any)).toBe(true);
    expect(supportsDeviceOrientation({ ondeviceorientation: null } as any)).toBe(true);
    expect(supportsDeviceOrientation(null as any)).toBe(false);
  });

  it('maps portrait/landscape orientation samples to yaw and pitch', () => {
    expect(yawPitchFromOrientation(null)).toBeNull();
    expect(yawPitchFromOrientation({ alpha: null, beta: null, gamma: null })).toBeNull();
    // Upright portrait: beta 90 is level, alpha is the compass yaw.
    expect(yawPitchFromOrientation({ alpha: 42, beta: 90, gamma: 0 })).toEqual({ yaw: 42, pitch: 0 });
    expect(yawPitchFromOrientation({ alpha: 10, beta: 115, gamma: 0 })).toEqual({ yaw: 10, pitch: 25 });
    // Landscape swaps the tilt axis to gamma.
    expect(yawPitchFromOrientation({ alpha: 100, beta: 30, gamma: -12, screenAngle: 90 }))
      .toEqual({ yaw: 100, pitch: -12 });
    // Alpha-only sensor still yields usable yaw.
    expect(yawPitchFromOrientation({ alpha: 120, beta: null, gamma: 0 })).toEqual({ yaw: 120, pitch: 0 });
    // Pitch is clamped to [-90, 90].
    expect(yawPitchFromOrientation({ alpha: 0, beta: 320, gamma: 0 })?.pitch).toBe(90);
  });

  it('measures the largest yaw/pitch shift between two aims', () => {
    expect(shiftDegrees({ yaw: 0, pitch: 0 }, { yaw: 10, pitch: 5 })).toBe(10);
    expect(shiftDegrees({ yaw: 350, pitch: 0 }, { yaw: 12, pitch: 0 })).toBe(22);
    expect(shiftDegrees({ yaw: 0, pitch: 0 }, { yaw: 3, pitch: 25 })).toBe(25);
  });

  it('derives left/right/up/down arrow hints from relative yaw/pitch deltas', () => {
    expect(gyroDirection(null, { yaw: 10, pitch: 0 })).toBeNull();
    expect(gyroDirection({ yaw: 0, pitch: 0 }, null)).toBeNull();
    expect(gyroDirection({ yaw: 0, pitch: 0 }, { yaw: 20, pitch: 0 })).toBe('right');
    expect(gyroDirection({ yaw: 0, pitch: 0 }, { yaw: -20, pitch: 0 })).toBe('left');
    // Crossing 0/360 still picks the shortest turn direction.
    expect(gyroDirection({ yaw: 355, pitch: 0 }, { yaw: 15, pitch: 0 })).toBe('right');
    expect(gyroDirection({ yaw: 5, pitch: 0 }, { yaw: 345, pitch: 0 })).toBe('left');
    expect(gyroDirection({ yaw: 0, pitch: 0 }, { yaw: 0, pitch: 18 })).toBe('up');
    expect(gyroDirection({ yaw: 0, pitch: 0 }, { yaw: 0, pitch: -18 })).toBe('down');
    // Dominant axis wins when both axes moved.
    expect(gyroDirection({ yaw: 0, pitch: 0 }, { yaw: 30, pitch: 8 })).toBe('right');
    expect(gyroDirection({ yaw: 0, pitch: 0 }, { yaw: 4, pitch: -25 })).toBe('down');
    // Below the minimum shift is not a direction yet.
    expect(gyroDirection({ yaw: 0, pitch: 0 }, { yaw: 2, pitch: 2 })).toBeNull();
  });

  it('keeps the old base cadence and invents no scan when no sensor is present', () => {
    const arbiter = new GyroCaptureArbiter();
    expect(arbiter.hasSensor()).toBe(false);
    expect(arbiter.noteOrientation({ alpha: null, beta: null, gamma: null }, 0)).toBe(false);
    expect(arbiter.hasSensor()).toBe(false);
    const hint = arbiter.cadenceHint({ nowMs: 10000, nearUnconfirmed: true });
    expect(hint).toEqual({
      triggerScan: false,
      suggestedSpacingMs: GYRO_BASE_SPACING_MS,
      reason: 'cadence',
    });
    expect(GYRO_BASE_SPACING_MS).toBe(9000);
  });

  it('requests a capture after a ~22 degree yaw or pitch shift', () => {
    let now = 0;
    const arbiter = new GyroCaptureArbiter();
    arbiter.noteOrientation({ alpha: 30, beta: 90, gamma: 0 }, now);
    expect(arbiter.hasSensor()).toBe(true);
    expect(arbiter.position()).toEqual({ yaw: 30, pitch: 0 });
    expect(arbiter.anchorPosition()).toEqual({ yaw: 30, pitch: 0 });
    expect(arbiter.shiftSinceCapture()).toBe(0);
    expect(arbiter.cadenceHint({ nowMs: now, nearUnconfirmed: false }).triggerScan).toBe(false);

    // 20 degrees is not enough yet.
    now += 200;
    arbiter.noteOrientation({ alpha: 50, beta: 90, gamma: 0 }, now);
    expect(arbiter.shiftSinceCapture()).toBe(20);
    expect(arbiter.cadenceHint({ nowMs: now, nearUnconfirmed: false }).triggerScan).toBe(false);

    // Passing the 22-degree yaw threshold triggers a fast-spaced scan.
    now += 200;
    arbiter.noteOrientation({ alpha: 52, beta: 90, gamma: 0 }, now);
    const hint = arbiter.cadenceHint({ nowMs: now, nearUnconfirmed: false });
    expect(hint).toEqual({
      triggerScan: true,
      suggestedSpacingMs: GYRO_FAST_SPACING_MS,
      reason: 'gyro_shift',
    });
    expect(Math.abs(arbiter.shiftSinceCapture() - GYRO_MIN_SHIFT_DEG)).toBeLessThan(0.01);

    // A pitch-only turn also counts.
    arbiter.noteCapture(now);
    expect(arbiter.shiftSinceCapture()).toBe(0);
    now += 300;
    arbiter.noteOrientation({ alpha: 52, beta: 114, gamma: 0 }, now);
    expect(arbiter.shiftSinceCapture()).toBe(24);
    expect(arbiter.cadenceHint({ nowMs: now, nearUnconfirmed: false }).reason).toBe('gyro_shift');
  });

  it('requests a closer look after a ~400 ms pause next to an unconfirmed item', () => {
    let now = 1000;
    const arbiter = new GyroCaptureArbiter();
    arbiter.noteOrientation({ alpha: 10, beta: 90, gamma: 0 }, now);
    expect(arbiter.cadenceHint({ nowMs: now, nearUnconfirmed: true }).triggerScan).toBe(false);

    // Still for 399 ms: not yet.
    expect(arbiter.steadyMs(now + GYRO_PAUSE_MS - 1)).toBe(GYRO_PAUSE_MS - 1);
    expect(arbiter.cadenceHint({ nowMs: now + GYRO_PAUSE_MS - 1, nearUnconfirmed: true }).triggerScan).toBe(false);
    // At 400 ms of stillness beside a coarse item: pause capture.
    const paused = arbiter.cadenceHint({ nowMs: now + GYRO_PAUSE_MS, nearUnconfirmed: true });
    expect(paused).toEqual({
      triggerScan: true,
      suggestedSpacingMs: GYRO_FAST_SPACING_MS,
      reason: 'pause',
    });
    // Without an unconfirmed item on screen, stillness alone does nothing.
    expect(arbiter.cadenceHint({ nowMs: now + GYRO_PAUSE_MS + 500, nearUnconfirmed: false }).triggerScan).toBe(false);

    // Movement resets the stillness timer.
    arbiter.noteOrientation({ alpha: 18, beta: 92, gamma: 0 }, now + 2000);
    expect(arbiter.steadyMs(now + 2100)).toBeLessThan(GYRO_PAUSE_MS);
    expect(arbiter.cadenceHint({ nowMs: now + 2100, nearUnconfirmed: true }).triggerScan).toBe(false);

    // noteCapture re-anchors and restarts the stillness timer.
    arbiter.noteCapture(now + 3000);
    expect(arbiter.shiftSinceCapture()).toBe(0);
    expect(arbiter.steadyMs(now + 3500)).toBe(500);
  });

  it('resets all sensor/aim state', () => {
    const arbiter = new GyroCaptureArbiter({ minShiftDeg: 15, pauseMs: 100, fastSpacingMs: 1200, baseSpacingMs: 5000 });
    arbiter.noteOrientation({ alpha: 10, beta: 90, gamma: 0 }, 0);
    arbiter.noteOrientation({ alpha: 30, beta: 90, gamma: 0 }, 50);
    expect(arbiter.cadenceHint({ nowMs: 50 }).suggestedSpacingMs).toBe(1200);
    arbiter.reset();
    expect(arbiter.hasSensor()).toBe(false);
    expect(arbiter.position()).toBeNull();
    expect(arbiter.anchorPosition()).toBeNull();
    expect(arbiter.shiftSinceCapture()).toBe(0);
    expect(arbiter.cadenceHint({ nowMs: 50 }).suggestedSpacingMs).toBe(5000);
  });
});
