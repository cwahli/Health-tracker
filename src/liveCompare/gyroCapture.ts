/**
 * Contract #934 Option #2 — gyroscope-driven capture cadence.
 *
 * The moving-video scanner used to capture on a blind fixed cadence, which
 * spends two of every nine seconds on the same shelf and then misses the
 * shelf the user actually turned to. Device orientation answers the question
 * the camera image cannot: *how far has the user turned?* A yaw/pitch shift of
 * ~22 degrees is a new angle worth scanning; holding still for ~400 ms next to
 * an item that is still only `coarse` is a request for a closer look.
 *
 * Everything here is pure and DOM-free so it can be unit tested on desktop and
 * so an absent sensor degrades to exactly the old behaviour: the caller keeps
 * its base spacing and no new scan is invented. Desktop Chrome and Playwright
 * have no `DeviceOrientationEvent` — that is the normal case, not an error.
 */

export interface OrientationSample {
  /** Compass heading in degrees, 0-360, or null when the sensor omits it. */
  alpha: number | null;
  /** Front-back tilt in degrees, -180..180. */
  beta: number | null;
  /** Left-right tilt in degrees, -90..90. */
  gamma: number | null;
  /** Screen orientation angle (0/90/180/270) if the caller knows it. */
  screenAngle?: number | null;
}

export interface YawPitch {
  /** Horizontal aim in degrees (unwrapped, may exceed 360). */
  yaw: number;
  /** Vertical aim in degrees, -90..90. */
  pitch: number;
}

export type GyroDirection = 'left' | 'right' | 'up' | 'down';

/** Defaults: one capture per 22 degrees of turn, or one per 400 ms pause. */
export const GYRO_MIN_SHIFT_DEG = 22;
export const GYRO_PAUSE_MS = 400;
/** Spacing allowed while the user is actively turning (ms). */
export const GYRO_FAST_SPACING_MS = 2500;
/** Spacing used when there is no sensor or no new angle (the old cadence). */
export const GYRO_BASE_SPACING_MS = 9000;
/** Below this movement a frame counts as "held still". */
export const GYRO_STEADY_EPSILON_DEG = 2.5;

/** Wrap any angle into (-180, 180]. */
export function wrapDeg(deg: number): number {
  const value = Number(deg);
  if (!Number.isFinite(value)) return 0;
  const wrapped = ((value + 180) % 360 + 360) % 360 - 180;
  // A half turn is the same aim in both directions; keep it positive-looking.
  return wrapped === -180 ? 180 : wrapped;
}

/** Shortest signed angular distance from `from` to `to`, in degrees. */
export function angleDeltaDeg(from: number, to: number): number {
  return wrapDeg(Number(to) - Number(from));
}

/**
 * True when the environment can report orientation at all. A browser without
 * `DeviceOrientationEvent` (desktop, Playwright, Firefox with sensors off) is
 * the expected case, so callers must treat false as "keep the old cadence".
 */
export function supportsDeviceOrientation(scope?: any): boolean {
  const win = scope || (typeof window !== 'undefined' ? window : undefined);
  if (!win) return false;
  return typeof win.DeviceOrientationEvent !== 'undefined'
    || typeof win.ondeviceorientation !== 'undefined';
}

/**
 * Map one orientation reading to a camera aim. Alpha is the compass heading,
 * so a phone panning left-to-right sweeps alpha; beta carries the vertical
 * aim once the device is hand-held upright (beta ~90 means level).
 *
 * In landscape (screenAngle 90/270) the two axes swap roles, because the
 * phone body turned, not the user's wrist.
 */
function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function yawPitchFromOrientation(sample: OrientationSample | null | undefined): YawPitch | null {
  if (!sample) return null;
  const alpha = finiteOrNull(sample.alpha);
  const beta = finiteOrNull(sample.beta);
  const gamma = finiteOrNull(sample.gamma);
  if (alpha === null && beta === null && gamma === null) return null;
  const landscape = Math.abs(Number(sample.screenAngle) || 0) % 180 === 90;
  // Compass heading is the yaw on every orientation; without alpha fall back
  // to gamma (device rolled) so a sensor that only reports tilt still yields a
  // usable horizontal signal.
  const yaw = alpha !== null ? alpha : (gamma !== null ? gamma * 2 : 0);
  // Upright portrait: beta 90 is level, so pitch is beta - 90. Landscape: gamma
  // becomes the front-back axis.
  const pitchRaw = landscape && gamma !== null ? gamma : (beta !== null ? beta - 90 : 0);
  return { yaw, pitch: Math.max(-90, Math.min(90, pitchRaw)) };
}

/** Largest yaw or pitch movement between two aims, in degrees. */
export function shiftDegrees(from: YawPitch, to: YawPitch): number {
  const dy = Math.abs(angleDeltaDeg(from.yaw, to.yaw));
  const dp = Math.abs(Number(to.pitch) - Number(from.pitch));
  return Math.max(dy, dp);
}

/**
 * Which way the user must turn to face `target` from `current`. Used for the
 * off-screen arrows when visual tracking is blind (a blank wall): the image
 * cannot say which way the shelf went, but the gyroscope can.
 */
export function gyroDirection(
  current: YawPitch | null,
  target: YawPitch | null,
  minDeg: number = 6,
): GyroDirection | null {
  if (!current || !target) return null;
  const dy = angleDeltaDeg(current.yaw, target.yaw);
  const dp = Number(target.pitch) - Number(current.pitch);
  const horizontal = Math.abs(dy) >= minDeg;
  const vertical = Math.abs(dp) >= minDeg;
  if (horizontal && (!vertical || Math.abs(dy) >= Math.abs(dp))) {
    return dy > 0 ? 'right' : 'left';
  }
  if (vertical) return dp > 0 ? 'up' : 'down';
  return null;
}

export interface GyroCadenceHint {
  /** A new angle (or a deliberate pause) justifies a scan now. */
  triggerScan: boolean;
  /** Spacing the caller should enforce for the next scan. */
  suggestedSpacingMs: number;
  reason: 'gyro_shift' | 'pause' | 'cadence';
}

export interface GyroArbiterOptions {
  minShiftDeg?: number;
  pauseMs?: number;
  fastSpacingMs?: number;
  baseSpacingMs?: number;
  steadyEpsilonDeg?: number;
}

/**
 * Decides *when* a capture is worth taking. It does not enforce the safety
 * gates (in-flight, frozen, offline, sharp frame) — those stay in
 * `evaluateBackgroundScanPolicy`, which is already tested; this only replaces
 * the blind cadence with a sensor-driven hint.
 */
export class GyroCaptureArbiter {
  private readonly minShiftDeg: number;
  private readonly pauseMs: number;
  private readonly fastSpacingMs: number;
  private readonly baseSpacingMs: number;
  private readonly steadyEpsilonDeg: number;
  private current: YawPitch | null = null;
  private anchor: YawPitch | null = null;
  private steadySinceMs: number | null = null;
  private sawSensor = false;

  constructor(options: GyroArbiterOptions = {}) {
    this.minShiftDeg = positiveOr(options.minShiftDeg, GYRO_MIN_SHIFT_DEG);
    this.pauseMs = positiveOr(options.pauseMs, GYRO_PAUSE_MS);
    this.fastSpacingMs = positiveOr(options.fastSpacingMs, GYRO_FAST_SPACING_MS);
    this.baseSpacingMs = positiveOr(options.baseSpacingMs, GYRO_BASE_SPACING_MS);
    this.steadyEpsilonDeg = positiveOr(options.steadyEpsilonDeg, GYRO_STEADY_EPSILON_DEG);
  }

  /** True once at least one usable sample arrived. */
  hasSensor(): boolean {
    return this.sawSensor;
  }

  /** Latest aim, for arrow hints on a blank wall. */
  position(): YawPitch | null {
    return this.current;
  }

  /** Aim recorded when the last capture was taken. */
  anchorPosition(): YawPitch | null {
    return this.anchor;
  }

  /**
   * Feed one orientation reading. Returns false when the sample carries no
   * usable angle, so a device that fires `null` events (permissions denied)
   * never fakes a sensor.
   */
  noteOrientation(sample: OrientationSample | null | undefined, nowMs: number = Date.now()): boolean {
    const aim = yawPitchFromOrientation(sample);
    if (!aim) return false;
    this.sawSensor = true;
    const previous = this.current;
    this.current = aim;
    if (!this.anchor) this.anchor = aim;
    const moved = previous ? shiftDegrees(previous, aim) : 0;
    if (moved > this.steadyEpsilonDeg) {
      this.steadySinceMs = null;
    } else if (this.steadySinceMs === null) {
      this.steadySinceMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    }
    return true;
  }

  /** Record that a capture started: the current angle becomes the anchor. */
  noteCapture(nowMs: number = Date.now()): void {
    this.anchor = this.current;
    this.steadySinceMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  }

  /** Degrees turned since the last capture (0 when there is no sensor). */
  shiftSinceCapture(): number {
    if (!this.anchor || !this.current) return 0;
    return shiftDegrees(this.anchor, this.current);
  }

  /** How long the device has been held still, in ms (0 while moving). */
  steadyMs(nowMs: number = Date.now()): number {
    if (this.steadySinceMs === null) return 0;
    return Math.max(0, (Number.isFinite(nowMs) ? nowMs : Date.now()) - this.steadySinceMs);
  }

  /**
   * The capture hint for this frame. `nearUnconfirmed` should be true when an
   * item on screen is still `coarse` (or present but unnamed), which is what
   * makes a deliberate pause worth a second look.
   */
  cadenceHint(args: { nowMs: number; nearUnconfirmed?: boolean } = { nowMs: Date.now() }): GyroCadenceHint {
    if (!this.sawSensor) {
      // No sensor: exactly the old blind cadence, no invented scans.
      return { triggerScan: false, suggestedSpacingMs: this.baseSpacingMs, reason: 'cadence' };
    }
    if (this.shiftSinceCapture() >= this.minShiftDeg) {
      return { triggerScan: true, suggestedSpacingMs: this.fastSpacingMs, reason: 'gyro_shift' };
    }
    if (args.nearUnconfirmed && this.steadyMs(args.nowMs) >= this.pauseMs) {
      return { triggerScan: true, suggestedSpacingMs: this.fastSpacingMs, reason: 'pause' };
    }
    return { triggerScan: false, suggestedSpacingMs: this.baseSpacingMs, reason: 'cadence' };
  }

  reset(): void {
    this.current = null;
    this.anchor = null;
    this.steadySinceMs = null;
    this.sawSensor = false;
  }
}

function positiveOr(value: unknown, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}
