/**
 * Contract #934 — moving-video background scan policy helpers.
 *
 * Pure TS: rolling recent-frame window for sharpest-frame selection (Laplacian
 * sharpness + exposure only, no stillness veto) and the cooldown/concurrency
 * policy that triggers automatic background scans while the camera keeps
 * moving across shelves.
 */
import {
  evaluateSharpFrame,
  selectSharpestFrame,
  type SharpCandidate,
  type SharpFrameOptions,
} from './sharpFrameGate.js';

export interface RollingFrameEntry extends SharpCandidate {
  timestampMs: number;
}

/**
 * Bounded rolling buffer of recent grayscale frames (~300-400ms at ~10fps).
 * `selectSharpest` calls `selectSharpestFrame` WITHOUT a stillness gate so
 * moving-video frames are accepted on sharpness + exposure alone.
 */
export class RollingSharpFrameBuffer<T extends RollingFrameEntry = RollingFrameEntry> {
  private frames: T[] = [];
  readonly maxFrames: number;
  readonly windowMs: number;

  constructor(maxFrames = 4, windowMs = 400) {
    this.maxFrames = Math.max(1, Math.min(5, Math.round(maxFrames)));
    this.windowMs = Math.max(180, Math.min(400, Math.round(windowMs)));
  }

  push(frame: T): void {
    this.frames.push(frame);
    while (this.frames.length > this.maxFrames) this.frames.shift();
    const cutoff = (Number(frame.timestampMs) || 0) - this.windowMs;
    while (this.frames.length > 1 && (Number(this.frames[0].timestampMs) || 0) < cutoff) {
      this.frames.shift();
    }
  }

  get length(): number {
    return this.frames.length;
  }

  recent(nowMs?: number): T[] {
    if (nowMs === undefined || this.frames.length === 0) return [...this.frames];
    const cutoff = nowMs - this.windowMs;
    return this.frames.filter((f) => (Number(f.timestampMs) || 0) >= cutoff);
  }

  selectSharpest(opts: SharpFrameOptions = {}, nowMs?: number): T | null {
    const pool = this.recent(nowMs);
    if (pool.length === 0) return null;
    // Explicitly drop any stillness veto: moving-video capture accepts the
    // sharpest frame on Laplacian variance + luma exposure only.
    const movingOpts: SharpFrameOptions = { ...opts };
    delete (movingOpts as any).maxMeanAbsDiff;
    return selectSharpestFrame(pool, movingOpts);
  }

  /**
   * Newest sharp frame in the recent window. Scan keyframes are pose-anchored
   * to the CURRENT frame at trigger time, so preferring the freshest usable
   * frame keeps the reference aligned with that pose (the sharpest frame could
   * be several 100ms older during a pan, landing in a transient transition that
   * a revisit never reproduces).
   */
  selectMostRecentSharp(opts: SharpFrameOptions = {}, nowMs?: number): T | null {
    const pool = this.recent(nowMs);
    for (let i = pool.length - 1; i >= 0; i--) {
      const q = evaluateSharpFrame(pool[i], opts);
      if (q.sharp) return pool[i];
    }
    return null;
  }

  clear(): void {
    this.frames = [];
  }
}

/**
 * "Sweep & Pause" steady-shelf gate: a new shelf is scanned only after a
 * brief low-motion window on a sharp frame, never mid-pan across a blurry
 * transition (the source of whole-drawer hallucinations).
 */
export interface SteadyShelfSample {
  atMs: number;
  /** Mean abs luma difference vs the previous processing frame. */
  motion: number;
}

export interface SteadyShelfDecision {
  steady: boolean;
  steadyForMs: number;
  reason: 'steady' | 'moving' | 'blurred' | 'not_new_shelf';
}

export function evaluateSteadyShelfWindow(input: {
  nowMs: number;
  motionSamples: SteadyShelfSample[];
  sharp: boolean;
  needsNewScan?: boolean;
  displaced?: boolean;
  maxMotion?: number;
  steadyWindowMs?: number;
}): SteadyShelfDecision {
  if (!input.needsNewScan && !input.displaced) {
    return { steady: false, steadyForMs: 0, reason: 'not_new_shelf' };
  }
  if (!input.sharp) return { steady: false, steadyForMs: 0, reason: 'blurred' };
  const maxMotion = Number.isFinite(Number(input.maxMotion)) ? Number(input.maxMotion) : 3;
  const windowMs = Math.max(200, Number(input.steadyWindowMs) || 400);
  const samples = (input.motionSamples || [])
    .filter((s) => s && Number.isFinite(s.atMs) && input.nowMs - s.atMs <= windowMs)
    .sort((a, b) => a.atMs - b.atMs);
  if (samples.length < 2) return { steady: false, steadyForMs: 0, reason: 'moving' };
  if (samples.some((s) => Number(s.motion) > maxMotion)) {
    return { steady: false, steadyForMs: 0, reason: 'moving' };
  }
  const steadyForMs = input.nowMs - samples[0].atMs;
  return steadyForMs >= windowMs * 0.8
    ? { steady: true, steadyForMs, reason: 'steady' }
    : { steady: false, steadyForMs, reason: 'moving' };
}

export interface BackgroundScanPolicyInput {
  nowMs: number;
  lastScanAtMs: number | null | undefined;
  inFlight: number;
  maxInFlight?: number;
  minSpacingMs?: number;
  frozen?: boolean;
  online?: boolean;
  needsNewScan?: boolean;
  /** Distance from the nearest anchored keyframe pose (viewport units). */
  displacementFromKeyframe?: number;
  minDisplacement?: number;
  hasSharpFrame?: boolean;
  enabled?: boolean;
  hasManifest?: boolean;
  /** Sweep & Pause: require a steady low-motion window before scanning. */
  requireSteady?: boolean;
  steady?: boolean;
}

export interface BackgroundScanPolicyDecision {
  shouldScan: boolean;
  reason: 'cooldown' | 'max_in_flight' | 'frozen' | 'offline' | 'disabled' | 'no_sharp_frame' | 'unsteady' | 'needs_new_scan' | 'displaced' | 'idle';
}

/**
 * Auto-scan cooldown for the current view. A brand-new shelf (latched
 * `needsNewScan` or significant displacement from every keyframe) scans every
 * 2.5 s so it is mapped before the user walks away; a steady view keeps the
 * sensor-driven cadence (gyro turn/pause hint, else the 9 s free-tier fallback).
 */
export function resolveBackgroundScanSpacingMs(args: {
  gyroSpacingMs?: number | null;
  needsNewScan?: boolean;
  displaced?: boolean;
  newShelfSpacingMs?: number;
}): number {
  const sensorSpacing = Math.max(0, Number(args.gyroSpacingMs) || 9000);
  const newShelfSpacing = Math.max(0, Number(args.newShelfSpacingMs) || 2500);
  return args.needsNewScan || args.displaced ? newShelfSpacing : sensorSpacing;
}

/**
 * Decide whether to start a background moving-video scan. Requires >=3.5s
 * spacing, max 1-2 in-flight scans, camera live/online, and either a latched
 * `needsNewScan` or significant cumulative displacement from every keyframe.
 */
export function evaluateBackgroundScanPolicy(input: BackgroundScanPolicyInput): BackgroundScanPolicyDecision {
  const maxInFlight = Math.max(1, Math.min(2, Number(input.maxInFlight) || 2));
  const minSpacing = Math.max(0, Number(input.minSpacingMs) || 3500);
  const minDisplacement = Math.max(0.01, Number(input.minDisplacement) || 0.22);
  if (input.enabled === false) return { shouldScan: false, reason: 'disabled' };
  if (input.frozen) return { shouldScan: false, reason: 'frozen' };
  if (input.online === false) return { shouldScan: false, reason: 'offline' };
  if ((Number(input.inFlight) || 0) >= maxInFlight) return { shouldScan: false, reason: 'max_in_flight' };
  if (input.lastScanAtMs != null && Number.isFinite(input.lastScanAtMs) && input.nowMs - input.lastScanAtMs < minSpacing) {
    return { shouldScan: false, reason: 'cooldown' };
  }
  if (input.hasSharpFrame === false) return { shouldScan: false, reason: 'no_sharp_frame' };
  // Sweep & Pause: fire only after the camera settles on the new shelf.
  if (input.requireSteady && input.steady !== true) return { shouldScan: false, reason: 'unsteady' };
  const displaced = Number(input.displacementFromKeyframe) >= minDisplacement;
  if (input.needsNewScan) return { shouldScan: true, reason: 'needs_new_scan' };
  if (displaced) return { shouldScan: true, reason: 'displaced' };
  return { shouldScan: false, reason: 'idle' };
}

/**
 * True when a scan response may replace the currently displayed active
 * manifest. Scans finishing after the user panned away still enter the session
 * inventory but must never paint cross-section labels over the current view.
 */
export function shouldActivateScanResult(args: {
  scanKeyframeId: string;
  activeKeyframeId: string | null;
  scanPose: { camX: number; camY: number };
  currentPose: { camX: number; camY: number };
  hasActiveManifest?: boolean;
  activationDistance?: number;
}): boolean {
  if (!args.hasActiveManifest) return true;
  if (args.activeKeyframeId === args.scanKeyframeId) return true;
  // Only paint a brand-new section's manifest over the live view when the
  // camera is still near the snapshotted capture pose (or was untracked).
  if (args.activeKeyframeId != null) return false;
  const maxDist = Number(args.activationDistance) || 0.35;
  return Math.hypot(args.scanPose.camX - args.currentPose.camX, args.scanPose.camY - args.currentPose.camY) <= maxDist;
}
