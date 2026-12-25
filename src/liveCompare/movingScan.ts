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
}

export interface BackgroundScanPolicyDecision {
  shouldScan: boolean;
  reason: 'cooldown' | 'max_in_flight' | 'frozen' | 'offline' | 'disabled' | 'no_sharp_frame' | 'needs_new_scan' | 'displaced' | 'idle';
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
  incomingItemCount?: number;
  activeItemCount?: number;
}): boolean {
  if (!args.hasActiveManifest) return true;
  if (args.activeKeyframeId === args.scanKeyframeId) return true;
  const hasMoreItems =
    typeof args.incomingItemCount === 'number'
    && typeof args.activeItemCount === 'number'
    && args.incomingItemCount > args.activeItemCount;
  // Only paint a brand-new section's manifest over the live view when the
  // camera is still near the snapshotted capture pose (or was untracked),
  // OR when a newer same-view scan discovered more items than the locked frame.
  if (args.activeKeyframeId != null && !hasMoreItems) return false;
  const maxDist = Number(args.activationDistance) || 0.35;
  return Math.hypot(args.scanPose.camX - args.currentPose.camX, args.scanPose.camY - args.currentPose.camY) <= maxDist;
}

export interface Reg6ScanSchedulerInput {
  enabled: boolean;
  frozen: boolean;
  online: boolean;
  inFlight: number;
  rankingPending: boolean;
  hasSharpFrame: boolean;
  sharpness?: number;
  minSharpness?: number;
  trackerLost: boolean;
  displacementFromKeyframe: number;
  minDisplacement?: number;
  gyroShiftDetected: boolean;
}

export interface Reg6ScanSchedulerDecision {
  shouldScan: boolean;
  reason: 'disabled' | 'frozen' | 'offline' | 'in_flight' | 'no_sharp_frame' | 'scene_change' | 'idle';
}

/**
 * #998 PR 6 — Event-driven reg_6 scan scheduler (replaces ad-hoc timing constants):
 * - Hard invariant: strictly 1 scan in flight (including pending clinical ranking).
 * - Next scan fires ONLY on a real scene change (tracker lost lock, displacement >= 0.25,
 *   or gyro shift) with a sharp frame. Never re-scans an unchanged locked frame automatically
 *   (which would waste API calls and promote single-frame hallucinations into confirmed).
 */
export function evaluateReg6ScanScheduler(input: Reg6ScanSchedulerInput): Reg6ScanSchedulerDecision {
  if (!input.enabled) return { shouldScan: false, reason: 'disabled' };
  if (input.frozen) return { shouldScan: false, reason: 'frozen' };
  if (!input.online) return { shouldScan: false, reason: 'offline' };
  if (input.inFlight > 0 || input.rankingPending) {
    return { shouldScan: false, reason: 'in_flight' };
  }
  const minSharp = input.minSharpness ?? 0.55;
  const sharpOk = input.hasSharpFrame && (input.sharpness === undefined || input.sharpness >= minSharp);
  if (!sharpOk) return { shouldScan: false, reason: 'no_sharp_frame' };

  const minDisp = input.minDisplacement ?? 0.25;
  const sceneChanged =
    input.trackerLost
    || input.gyroShiftDetected
    || (Number.isFinite(input.displacementFromKeyframe) && input.displacementFromKeyframe >= minDisp);
  if (sceneChanged) {
    return { shouldScan: true, reason: 'scene_change' };
  }
  return { shouldScan: false, reason: 'idle' };
}
