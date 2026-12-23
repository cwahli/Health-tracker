/**
 * Contract #934 — per-scan request/stream watchdog.
 *
 * Wraps a Live Compare scan fetch + NDJSON reader.read() loop in a single
 * AbortController with two guards:
 *   - idle: no first chunk/item within `idleTimeoutMs` (default 15 s),
 *   - total: the whole scan exceeds `totalTimeoutMs` (default 25 s).
 *
 * The timer also races reader.read() so a stalled stream that never settles
 * (or a mocked reader ignoring AbortSignal) cannot wedge the overlay's
 * in-flight scan slot. Timeout reasons are explicitly tagged so the overlay
 * can release state once and record a `scan:timeout` debug event.
 */

export const LIVE_COMPARE_SCAN_IDLE_TIMEOUT_MS = 15_000;
export const LIVE_COMPARE_SCAN_TOTAL_TIMEOUT_MS = 25_000;

export type ScanTimeoutReason = 'idle_timeout' | 'total_timeout';

export class ScanTimeoutError extends Error {
  readonly code = 'SCAN_TIMEOUT';
  readonly timeoutReason: ScanTimeoutReason;
  readonly timeoutMs: number;

  constructor(reason: ScanTimeoutReason, timeoutMs: number) {
    super(reason === 'idle_timeout' ? `scan_idle_timeout_${timeoutMs}ms` : `scan_total_timeout_${timeoutMs}ms`);
    this.name = 'ScanTimeoutError';
    this.timeoutReason = reason;
    this.timeoutMs = timeoutMs;
  }
}

export function isScanTimeoutError(err: unknown): boolean {
  return err instanceof ScanTimeoutError
    || (!!err && typeof err === 'object' && (err as any).code === 'SCAN_TIMEOUT');
}

export interface ScanWatchdogOptions {
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  controller?: AbortController;
  onTimeout?: (reason: ScanTimeoutReason, timeoutMs: number) => void;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

export class ScanWatchdog {
  readonly controller: AbortController;
  readonly idleTimeoutMs: number;
  readonly totalTimeoutMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private totalTimer: ReturnType<typeof setTimeout> | null = null;
  private reason: ScanTimeoutReason | null = null;
  private disposed = false;
  private readonly onTimeout?: (reason: ScanTimeoutReason, timeoutMs: number) => void;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  constructor(options: ScanWatchdogOptions = {}) {
    const idle = Number(options.idleTimeoutMs);
    const total = Number(options.totalTimeoutMs);
    this.idleTimeoutMs = Number.isFinite(idle) && idle > 0 ? idle : LIVE_COMPARE_SCAN_IDLE_TIMEOUT_MS;
    this.totalTimeoutMs = Number.isFinite(total) && total > 0 ? total : LIVE_COMPARE_SCAN_TOTAL_TIMEOUT_MS;
    this.controller = options.controller || new AbortController();
    this.onTimeout = options.onTimeout;
    // Never invoke host timers as methods of this instance: browsers throw
    // "Illegal invocation" when window.setTimeout is called with the wrong
    // `this`, which would turn every scan into a failed frame fetch.
    this.setTimeoutFn = options.setTimeoutFn
      ? ((fn, ms) => options.setTimeoutFn!(fn, ms)) as typeof setTimeout
      : ((fn, ms) => setTimeout(fn, ms)) as typeof setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn
      ? ((id) => options.clearTimeoutFn!(id)) as typeof clearTimeout
      : ((id) => clearTimeout(id)) as typeof clearTimeout;
    this.armIdle();
    this.totalTimer = this.setTimeoutFn(() => {
      this.trigger('total_timeout', this.totalTimeoutMs);
    }, this.totalTimeoutMs);
  }

  get timeoutReason(): ScanTimeoutReason | null {
    return this.reason;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Reset the idle watchdog after first chunk/progress was observed. */
  touch(): void {
    if (this.disposed || this.reason) return;
    this.armIdle();
  }

  /** Alias used by stream code on every received chunk/item. */
  progress(): void {
    this.touch();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer !== null) {
      this.clearTimeoutFn(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.totalTimer !== null) {
      this.clearTimeoutFn(this.totalTimer);
      this.totalTimer = null;
    }
  }

  private armIdle(): void {
    if (this.idleTimer !== null) this.clearTimeoutFn(this.idleTimer);
    this.idleTimer = this.setTimeoutFn(() => {
      this.trigger('idle_timeout', this.idleTimeoutMs);
    }, this.idleTimeoutMs);
  }

  private trigger(reason: ScanTimeoutReason, timeoutMs: number): void {
    if (this.disposed || this.reason) return;
    this.reason = reason;
    this.dispose();
    const error = new ScanTimeoutError(reason, timeoutMs);
    try {
      this.onTimeout?.(reason, timeoutMs);
    } catch {
      /* tracing must never block abort */
    }
    try {
      this.controller.abort(error);
    } catch {
      /* ignore environments without AbortController.abort(reason) */
    }
  }
}

export function createScanWatchdog(options: ScanWatchdogOptions = {}): ScanWatchdog {
  return new ScanWatchdog(options);
}

/** Reject as soon as `signal` aborts, even if the wrapped promise ignores it. */
export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReasonOf(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortReasonOf(signal));
    };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

function abortReasonOf(signal: AbortSignal): unknown {
  const reason = (signal as any).reason;
  return reason instanceof Error ? reason : new Error(String(reason || 'scan_aborted'));
}

/**
 * Release one in-flight scan slot without ever going negative. Used by the
 * overlay's stream early-release path and `finally` block so a timeout or
 * aborted fetch leaves the Scan slot free for the next Rescan.
 */
export function releaseInFlightScanSlot(ref: { current: number }): number {
  const next = Math.max(0, (Number(ref.current) || 0) - 1);
  ref.current = next;
  return next;
}
