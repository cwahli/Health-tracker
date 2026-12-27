/**
 * Contract #934 / M2 #938 — multi-keyframe shelf relock manager, off-screen
 * geometry and flaky-network retry policy for Live Spatial Compare.
 *
 * Pure TypeScript (no DOM): wraps the M0b whole-scene tracker with strict
 * confidence gating so repeated packaging never snaps to the wrong item,
 * prompts a new scan for never-scanned areas, and decides how scan requests
 * survive offline / throttled mobile networks without wiping the canvas.
 */
import {
  MultiKeyframeSceneTracker,
  type KeyframeGyroAim,
  type KeyframeInput,
  type ProcessFrameResult,
  type ProjectedBox,
  type TrackerOptions,
} from './trackerWorker.js';

// ── Strict multi-keyframe relock manager ────────────────────────────────────

export interface RelockManagerOptions {
  trackerOptions?: TrackerOptions;
  /** Strict relock confidence floor (M0b measured floor is 0.45). */
  strictMinConfidence?: number;
  /** Minimum whole-scene inliers accepted for a relock. */
  strictMinInliers?: number;
  /** Consecutive unmatched high-texture frames before prompting a new scan. */
  promptNewScanFrames?: number;
  /** Elapsed ms in an unmatched high-texture area before prompting a scan. */
  promptNewScanMs?: number;
  /** Stricter ambiguity margin between different scanned sections. */
  ambiguityMargin?: number;
  /** Maximum scanned keyframes kept as candidates. */
  maxKeyframes?: number;
}

export interface ShelfKeyframeMeta {
  id: string;
  section: string;
  label?: string;
  itemIds: string[];
  boxCount: number;
  createdAtMs: number;
}

export interface RelockManagerStats {
  frames: number;
  trackedFrames: number;
  acceptedRelocks: number;
  rejectedLowConfidence: number;
  rejectedAmbiguous: number;
  emptyFrames: number;
  untrackedFrames: number;
  scanPrompts: number;
  keyframeSwitches: number;
  lastKeyframeId: string | null;
}

export type RelockStatus =
  | 'tracked'
  | 'relocked'
  | 'lost'
  | 'empty_frame'
  | 'ambiguous_rejected'
  | 'low_confidence_rejected';

export interface RelockFrameResult {
  status: RelockStatus;
  tracked: boolean;
  visible: boolean;
  relocked: boolean;
  acceptedRelock: boolean;
  keyframeId: string | null;
  section: string | null;
  confidence: number;
  inliers: number;
  matches: number;
  /** Keyframe -> current frame homography (processing pixels), when tracked. */
  homography: number[] | null;
  boxes: ProjectedBox[];
  reason: string;
  /** Latched true when the current high-texture area has never been scanned. */
  needsNewScan: boolean;
  /** True only on the frame where the new-scan prompt first latches. */
  promptNewScan: boolean;
  keyframeMeta: ShelfKeyframeMeta | null;
  /** Snapshot of manager counters (relocks accepted / rejected, prompts). */
  stats: RelockManagerStats;
  /** Monotonic keyframe epoch at the time this frame was processed. */
  keyframeEpoch: number;
}

const DEFAULT_STRICT = {
  strictMinConfidence: 0.55,
  strictMinInliers: 18,
  promptNewScanFrames: 4,
  // Let the camera settle on the new shelf for ~2s before prompting a scan.
  // Prompting during a fast transition captures a transient keyframe reference
  // that a later revisit cannot relock; a short settle captures the shelf
  // itself while staying well inside the moving-video scan cooldown.
  promptNewScanMs: 2000,
  ambiguityMargin: 1.35,
  // Keep enough scanned sections that long moving-video tours can still
  // relock an early target after visiting many fridge/freezer aisles.
  maxKeyframes: 48,
};

export class MultiKeyframeRelockManager {
  private tracker: MultiKeyframeSceneTracker;
  private opts: typeof DEFAULT_STRICT;
  private metas = new Map<string, ShelfKeyframeMeta>();
  private lostSinceMs: number | null = null;
  private lostFrames = 0;
  private promptLatched = false;
  private keyframeEpochCount = 0;
  private statsState: RelockManagerStats = createEmptyStats();

  constructor(options: RelockManagerOptions = {}) {
    const relock = options.trackerOptions?.relock || {};
    this.opts = {
      strictMinConfidence: options.strictMinConfidence ?? DEFAULT_STRICT.strictMinConfidence,
      strictMinInliers: options.strictMinInliers ?? DEFAULT_STRICT.strictMinInliers,
      promptNewScanFrames: options.promptNewScanFrames ?? DEFAULT_STRICT.promptNewScanFrames,
      promptNewScanMs: options.promptNewScanMs ?? DEFAULT_STRICT.promptNewScanMs,
      ambiguityMargin: options.ambiguityMargin ?? Math.max(relock.ambiguityMargin ?? 0, DEFAULT_STRICT.ambiguityMargin),
      maxKeyframes: options.maxKeyframes ?? DEFAULT_STRICT.maxKeyframes,
    };
    this.tracker = new MultiKeyframeSceneTracker({
      ...(options.trackerOptions || {}),
      relock: {
        ...relock,
        // Never let the wrapper loosen the M0b floor; the manager enforces an
        // even stricter acceptance check after the tracker finds a candidate.
        minConfidence: Math.max(relock.minConfidence ?? 0, 0.45),
        ambiguityMargin: Math.max(relock.ambiguityMargin ?? 0, this.opts.ambiguityMargin),
      },
    });
  }

  get keyframes(): ShelfKeyframeMeta[] {
    return [...this.metas.values()];
  }

  get keyframeCount(): number {
    return this.metas.size;
  }

  get stats(): RelockManagerStats {
    return { ...this.statsState };
  }

  get activeKeyframeId(): string | null {
    return this.tracker.activeKeyframeId;
  }

  get keyframeEpoch(): number {
    return this.keyframeEpochCount;
  }

  registerKeyframe(input: KeyframeInput): ShelfKeyframeMeta {
    if (!input.id) throw new Error('keyframe id required');
    const section = input.section || input.id;
    if (input.replaceSameId) {
      this.metas.delete(input.id);
    } else if (input.replaceSameSection) {
      for (const [existingId, existingMeta] of [...this.metas.entries()]) {
        if (existingId === input.id || existingMeta.section === section) {
          this.metas.delete(existingId);
        }
      }
    } else if (this.metas.has(input.id)) {
      throw new Error(`duplicate keyframe id: ${input.id}`);
    }
    if (this.metas.size >= this.opts.maxKeyframes) {
      // Evict the oldest scanned section; refs are kept in insertion order.
      const oldest = this.metas.keys().next().value as string | undefined;
      if (oldest) {
        this.metas.delete(oldest);
        this.tracker.setKeyframes(this.tracker.keyframes.filter((ref) => ref.id !== oldest));
      }
    }
    const meta: ShelfKeyframeMeta = {
      id: input.id,
      section,
      label: input.label,
      itemIds: (input.boxes || []).map((b) => b.id),
      boxCount: (input.boxes || []).length,
      createdAtMs: Number.isFinite((input as any).createdAtMs) ? Number((input as any).createdAtMs) : Date.now(),
    };
    this.tracker.addKeyframe({
      ...input,
      section: meta.section,
      replaceSameId: !!input.replaceSameId,
      replaceSameSection: !!input.replaceSameSection && !input.replaceSameId,
    });
    this.metas.set(meta.id, meta);
    this.keyframeEpochCount += 1;
    // A new scan resolves the "never scanned" prompt.
    this.promptLatched = false;
    this.lostFrames = 0;
    this.lostSinceMs = null;
    return meta;
  }

  reset(): void {
    this.tracker.reset();
    this.keyframeEpochCount += 1;
    this.lostSinceMs = null;
    this.lostFrames = 0;
    this.promptLatched = false;
    this.statsState = createEmptyStats();
  }

  clearKeyframes(): void {
    this.metas.clear();
    this.tracker.setKeyframes([]);
    this.keyframeEpochCount += 1;
    this.lostSinceMs = null;
    this.lostFrames = 0;
    this.promptLatched = false;
  }

  private noteUnmatched(timestampMs: number): boolean {
    if (this.lostSinceMs === null) this.lostSinceMs = timestampMs;
    this.lostFrames++;
    if (
      !this.promptLatched &&
      this.lostFrames >= this.opts.promptNewScanFrames &&
      timestampMs - this.lostSinceMs >= this.opts.promptNewScanMs
    ) {
      this.promptLatched = true;
      this.statsState.scanPrompts++;
      return true;
    }
    return false;
  }

  private markMatched(): void {
    this.lostSinceMs = null;
    this.lostFrames = 0;
    this.promptLatched = false;
  }

  processFrame(
    gray: Uint8Array,
    width: number,
    height: number,
    timestampMs: number,
    gyroAim?: KeyframeGyroAim,
  ): RelockFrameResult {
    this.statsState.frames++;
    const res: ProcessFrameResult = this.tracker.processFrame(gray, width, height, timestampMs, gyroAim);

    if (res.tracked && res.keyframeId) {
      const meta = this.metas.get(res.keyframeId) || null;
      const acceptedRelock = !!res.relocked;
      if (acceptedRelock) {
        const strictOk =
          res.confidence >= this.opts.strictMinConfidence &&
          res.inliers >= this.opts.strictMinInliers;
        if (!strictOk) {
          // Reject the snap, drop the internal lock (refs stay registered) and
          // hide overlays — a weak match on repeated packaging is not an item.
          this.tracker.reset();
          this.statsState.rejectedLowConfidence++;
          const prompt = this.noteUnmatched(timestampMs);
          return {
            status: 'low_confidence_rejected',
            tracked: false,
            visible: false,
            relocked: false,
            acceptedRelock: false,
            keyframeId: null,
            section: null,
            confidence: res.confidence,
            inliers: res.inliers,
            matches: res.matches,
            homography: res.homography,
            boxes: [],
            reason: `strict_relock_rejected:${res.reason}`,
            needsNewScan: this.promptLatched,
            promptNewScan: prompt,
            keyframeMeta: null,
            stats: this.stats,
      keyframeEpoch: this.keyframeEpochCount,
          };
        }
        this.statsState.acceptedRelocks++;
        if (this.statsState.lastKeyframeId && this.statsState.lastKeyframeId !== res.keyframeId) {
          this.statsState.keyframeSwitches++;
        }
      }
      this.statsState.lastKeyframeId = res.keyframeId;
      this.statsState.trackedFrames++;
      this.markMatched();
      return {
        status: acceptedRelock ? 'relocked' : 'tracked',
        tracked: true,
        visible: res.visible,
        relocked: !!res.relocked,
        acceptedRelock,
        keyframeId: res.keyframeId,
        section: res.section || meta?.section || null,
        confidence: res.confidence,
        inliers: res.inliers,
        matches: res.matches,
        homography: res.homography,
        boxes: res.boxes,
        reason: res.reason,
        needsNewScan: false,
        promptNewScan: false,
        keyframeMeta: meta,
        stats: this.stats,
      keyframeEpoch: this.keyframeEpochCount,
      };
    }

    if (res.reason === 'ambiguous_scene_relock_rejected') {
      this.statsState.rejectedAmbiguous++;
      // Ambiguity is not a never-scanned area; don't prompt a new scan for it.
      this.lostSinceMs = null;
      this.lostFrames = 0;
      return {
        status: 'ambiguous_rejected',
        tracked: false,
        visible: false,
        relocked: false,
        acceptedRelock: false,
        keyframeId: null,
        section: null,
        confidence: res.confidence,
        inliers: res.inliers,
        matches: res.matches,
        homography: res.homography,
        boxes: [],
        reason: res.reason,
        needsNewScan: this.promptLatched,
        promptNewScan: false,
        keyframeMeta: null,
        stats: this.stats,
      keyframeEpoch: this.keyframeEpochCount,
      };
    }

    const isEmpty = res.reason === 'low_texture_empty' || res.reason === 'flat_frame_empty';
    if (isEmpty) {
      this.statsState.emptyFrames++;
      return {
        status: 'empty_frame',
        tracked: false,
        visible: false,
        relocked: false,
        acceptedRelock: false,
        keyframeId: null,
        section: null,
        confidence: 0,
        inliers: 0,
        matches: 0,
        homography: null,
        boxes: [],
        reason: res.reason,
        needsNewScan: this.promptLatched,
        promptNewScan: false,
        keyframeMeta: null,
        stats: this.stats,
      keyframeEpoch: this.keyframeEpochCount,
      };
    }

    this.statsState.untrackedFrames++;
    const prompt = this.noteUnmatched(timestampMs);
    return {
      status: 'lost',
      tracked: false,
      visible: false,
      relocked: false,
      acceptedRelock: false,
      keyframeId: null,
      section: null,
      confidence: res.confidence,
      inliers: res.inliers,
      matches: res.matches,
      homography: res.homography,
      boxes: [],
      reason: res.reason,
      needsNewScan: this.promptLatched,
      promptNewScan: prompt,
      keyframeMeta: null,
      stats: this.stats,
      keyframeEpoch: this.keyframeEpochCount,
    };
  }
}

function createEmptyStats(): RelockManagerStats {
  return {
    frames: 0,
    trackedFrames: 0,
    acceptedRelocks: 0,
    rejectedLowConfidence: 0,
    rejectedAmbiguous: 0,
    emptyFrames: 0,
    untrackedFrames: 0,
    scanPrompts: 0,
    keyframeSwitches: 0,
    lastKeyframeId: null,
  };
}

// ── Flaky mobile network scan retry policy ──────────────────────────────────

export type ScanRetryClassification =
  | 'offline'
  | 'throttled'
  | 'server'
  | 'network'
  | 'client'
  | 'exhausted';

export interface FlakyNetworkScanRetryInput {
  /** 1-based failure attempt count for the current scan. */
  attempt?: number;
  error?: unknown;
  /** Explicit HTTP status if the caller already parsed the response. */
  httpStatus?: number | null;
  /** navigator.onLine; false forces the offline policy. */
  online?: boolean;
  /** True when the failure was a scan idle/total timeout. */
  isTimeout?: boolean;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface FlakyNetworkScanRetryDecision {
  retry: boolean;
  delayMs: number;
  /** Non-blocking "Reconnecting..." pill is shown while retrying/offline. */
  showReconnectingPill: boolean;
  /** Existing highlights are never cleared on a failed/throttled scan. */
  preserveHighlights: true;
  /** The live canvas keeps its last boxes/tracked frame. */
  preserveCanvas: true;
  /** The manifest is never wiped on a failed scan. */
  clearManifest: false;
  /** True when the caller should retry once with a smaller image payload. */
  smallerRetry?: boolean;
  classification: ScanRetryClassification;
  reason: string;
}

function extractHttpStatus(error: unknown, explicit?: number | null): number | null {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit;
  const e = error as any;
  const direct = Number(e?.status ?? e?.statusCode);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const msg = typeof e?.message === 'string' ? e.message : String(e ?? '');
  const match = msg.match(/\b(?:HTTP|status)\s*\(?(\d{3})\)?/i);
  if (match) return Number(match[1]);
  return null;
}

/**
 * Decide how a failed scan request should behave offline / on a throttled
 * mobile network. Always preserves the existing manifest, highlights and
 * canvas; retries only for offline, 408/429/5xx and network-level failures.
 */
export function handleFlakyNetworkScanRetry(
  input: FlakyNetworkScanRetryInput = {},
): FlakyNetworkScanRetryDecision {
  const attempt = Math.max(1, Math.trunc(Number(input.attempt) || 1));
  const maxAttempts = Math.max(1, Math.trunc(Number(input.maxAttempts) || 5));
  const baseDelayMs = Math.max(50, Number(input.baseDelayMs) || 800);
  const maxDelayMs = Math.max(baseDelayMs, Number(input.maxDelayMs) || 8000);
  const status = extractHttpStatus(input.error, input.httpStatus);
  const msg = typeof (input.error as any)?.message === 'string'
    ? String((input.error as any).message)
    : String(input.error ?? '');

  let classification: ScanRetryClassification;
  let retryable: boolean;
  let reason: string;

  const isScanTimeout = input.isTimeout === true
    || (input.error && typeof input.error === 'object' && (input.error as any).code === 'SCAN_TIMEOUT')
    || /scan_idle_timeout|scan_total_timeout/i.test(msg);
  if (input.online !== false && isScanTimeout) {
    if (attempt <= 1) {
      return {
        retry: true,
        delayMs: 2500,
        smallerRetry: true,
        showReconnectingPill: true,
        preserveHighlights: true,
        preserveCanvas: true,
        clearManifest: false,
        classification: 'network',
        reason: 'scan timeout: wait 2.5s and send one smaller retry',
      };
    }
    return {
      retry: false,
      delayMs: 0,
      smallerRetry: false,
      showReconnectingPill: false,
      preserveHighlights: true,
      preserveCanvas: true,
      clearManifest: false,
      classification: 'exhausted',
      reason: 'scan timeout retry exhausted after 1 smaller retry',
    };
  }

  if (input.online === false) {
    classification = 'offline';
    retryable = true;
    reason = 'offline: keep highlights and retry when connection returns';
  } else if (status === 429) {
    classification = 'throttled';
    retryable = true;
    reason = 'HTTP 429 throttled: exponential backoff';
  } else if (status === 408 || (status !== null && status >= 500 && status <= 599)) {
    classification = status === 408 ? 'network' : 'server';
    retryable = true;
    reason = status === 408 ? 'HTTP 408 timeout' : `HTTP ${status} transient server error`;
  } else if (status !== null && status >= 400 && status < 500) {
    classification = 'client';
    retryable = false;
    reason = `HTTP ${status} client error (not retried)`;
  } else if (
    /failed to fetch|networkerror|network error|load failed|fetch failed|timeout|timed out|abort/i.test(msg) ||
    input.error instanceof TypeError
  ) {
    classification = 'network';
    retryable = true;
    reason = 'network error: keep highlights and retry';
  } else {
    classification = 'network';
    retryable = true;
    reason = 'unknown transient scan failure: retry with backoff';
  }

  const retry = retryable && attempt < maxAttempts;
  if (retryable && !retry) {
    classification = 'exhausted';
    reason = `retry budget exhausted after ${attempt} attempts`;
  }
  const delayMs = retry ? Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) : 0;

  return {
    retry,
    delayMs,
    showReconnectingPill: retry,
    preserveHighlights: true,
    preserveCanvas: true,
    clearManifest: false,
    classification,
    reason,
  };
}

// ── Worker protocol (main thread <-> relock manager Web Worker) ─────────────

export type RelockWorkerRequest =
  | { type: 'addKeyframe'; keyframe: KeyframeInput }
  | { type: 'frame'; gray: Uint8Array; width: number; height: number; timestampMs?: number; gyroAim?: KeyframeGyroAim }
  | { type: 'reset' };

export type RelockWorkerResponse =
  | { type: 'keyframeAdded'; id: string; keyframes: number; keyframeEpoch: number }
  | { type: 'result'; result: RelockFrameResult }
  | { type: 'reset'; frames: number }
  | { type: 'error'; message: string };

export function createRelockWorkerHandler(options: RelockManagerOptions = {}) {
  const manager = new MultiKeyframeRelockManager(options);
  return (msg: RelockWorkerRequest): RelockWorkerResponse => {
    try {
      switch (msg.type) {
        case 'addKeyframe': {
          const meta = manager.registerKeyframe(msg.keyframe);
          return { type: 'keyframeAdded', id: meta.id, keyframes: manager.keyframeCount, keyframeEpoch: manager.keyframeEpoch };
        }
        case 'frame': {
          const result = manager.processFrame(
            msg.gray,
            msg.width,
            msg.height,
            msg.timestampMs ?? 0,
            msg.gyroAim,
          );
          return { type: 'result', result };
        }
        case 'reset': {
          manager.reset();
          return { type: 'reset', frames: manager.stats.frames };
        }
        default:
          return { type: 'error', message: `unknown relock message: ${(msg as any)?.type}` };
      }
    } catch (err: any) {
      return { type: 'error', message: String(err?.message || err) };
    }
  };
}

// Auto-wire when loaded as a dedicated Web Worker in the browser. Importing
// trackerWorker also auto-wires its handler first; this module's handler is
// evaluated after and replaces it with the strict relock-manager protocol.
const relockWorkerGlobal = globalThis as any;
if (
  typeof relockWorkerGlobal?.postMessage === 'function' &&
  typeof relockWorkerGlobal?.window === 'undefined' &&
  typeof relockWorkerGlobal?.document === 'undefined'
) {
  const handler = createRelockWorkerHandler();
  relockWorkerGlobal.onmessage = (ev: MessageEvent) => {
    const res = handler(ev.data as RelockWorkerRequest);
    relockWorkerGlobal.postMessage(res);
  };
}
