/**
 * Contract #934 — Live Compare debug trace ring buffer.
 *
 * Pure TypeScript (no DOM): a bounded, timestamped event log (last 100
 * events) shared by the scan lifecycle, voice WebSocket client, tracker /
 * relock diagnostics, gyro diagnostics and session inventory. The Debug
 * drawer in LiveCompareOverlay subscribes to it for live summary metrics
 * and Copy JSON / Download JSON export.
 */

export type LiveDebugCategory =
  | 'scan'
  | 'voice'
  | 'tracker'
  | 'relock'
  | 'gyro'
  | 'inventory'
  | 'system';

export interface LiveDebugEvent {
  /** Monotonic sequence number within this trace instance. */
  seq: number;
  /** Epoch milliseconds when recorded. */
  t: number;
  /** ISO-8601 timestamp (derived from `t`). */
  iso: string;
  cat: LiveDebugCategory;
  ev: string;
  data?: Record<string, unknown>;
}

export interface LiveDebugExport {
  version: 1;
  capturedAt: string;
  maxEvents: number;
  count: number;
  counts: Record<LiveDebugCategory, number>;
  events: LiveDebugEvent[];
}

export const LIVE_DEBUG_MAX_EVENTS = 100;

function isoFromMs(ms: number): string {
  try {
    return new Date(ms).toISOString();
  } catch {
    return '';
  }
}

function emptyCounts(): Record<LiveDebugCategory, number> {
  return {
    scan: 0,
    voice: 0,
    tracker: 0,
    relock: 0,
    gyro: 0,
    inventory: 0,
    system: 0,
  };
}

function shrinkData(data: unknown): Record<string, unknown> | undefined {
  if (!data || typeof data !== 'object') return undefined;
  try {
    // Round-trip a shallow copy so callers cannot mutate stored events and
    // cycles/unsupported values never break the trace.
    const json = JSON.stringify(data);
    if (!json) return undefined;
    if (json.length > 4000) {
      return { truncated: true, preview: json.slice(0, 3900) };
    }
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { unserializable: true };
  }
}

export class LiveDebugTrace {
  private events: LiveDebugEvent[] = [];
  private nextSeq = 1;
  private listeners = new Set<() => void>();
  readonly maxEvents: number;

  constructor(maxEvents: number = LIVE_DEBUG_MAX_EVENTS) {
    this.maxEvents = Number.isFinite(maxEvents) && maxEvents > 0
      ? Math.max(1, Math.trunc(maxEvents))
      : LIVE_DEBUG_MAX_EVENTS;
  }

  /** Append one timestamped event, dropping the oldest past `maxEvents`. */
  record(
    cat: LiveDebugCategory,
    ev: string,
    data?: Record<string, unknown>,
    nowMs: number = Date.now(),
  ): LiveDebugEvent {
    const t = Number.isFinite(nowMs) ? nowMs : Date.now();
    const event: LiveDebugEvent = {
      seq: this.nextSeq++,
      t,
      iso: isoFromMs(t),
      cat,
      ev: String(ev || 'event'),
      ...(data !== undefined ? { data: shrinkData(data) } : {}),
    };
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    this.notify();
    return event;
  }

  /** Oldest-to-newest copy of up to `maxEvents` events. */
  list(): LiveDebugEvent[] {
    return this.events.slice();
  }

  /** Newest `limit` events, still oldest-to-newest for natural log order. */
  recent(limit: number = 20): LiveDebugEvent[] {
    const n = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : 20;
    return this.events.slice(-n);
  }

  clear(): void {
    if (this.events.length === 0) return;
    this.events = [];
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  counts(): Record<LiveDebugCategory, number> {
    const counts = emptyCounts();
    for (const event of this.events) {
      if (event.cat in counts) counts[event.cat] += 1;
    }
    return counts;
  }

  snapshot(): LiveDebugExport {
    return {
      version: 1,
      capturedAt: new Date().toISOString(),
      maxEvents: this.maxEvents,
      count: this.events.length,
      counts: this.counts(),
      events: this.list(),
    };
  }

  /** Pretty JSON suitable for clipboard / file download. */
  exportJson(): string {
    return JSON.stringify(this.snapshot(), null, 2);
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        /* a UI listener must never break tracing */
      }
    }
  }
}

/** Process-wide trace singleton used by the Live Compare overlay + voice client. */
export const liveDebugTrace = new LiveDebugTrace(LIVE_DEBUG_MAX_EVENTS);

/** Convenience writer bound to the process-wide trace. */
export function recordLiveDebug(
  cat: LiveDebugCategory,
  ev: string,
  data?: Record<string, unknown>,
): LiveDebugEvent {
  return liveDebugTrace.record(cat, ev, data);
}

export function clearLiveDebugTrace(): void {
  liveDebugTrace.clear();
}

export function exportLiveDebugJson(): string {
  return liveDebugTrace.exportJson();
}

export function subscribeLiveDebugTrace(listener: () => void): () => void {
  return liveDebugTrace.subscribe(listener);
}

/** Compact one-line rendering for the scrollable drawer log. */
export function formatLiveDebugEvent(event: LiveDebugEvent): string {
  let detail = '';
  if (event.data) {
    try {
      detail = JSON.stringify(event.data);
    } catch {
      detail = '';
    }
  }
  const body = detail.length > 220 ? `${detail.slice(0, 217)}…` : detail;
  return `${event.iso.slice(11, 23)} [${event.cat}] ${event.ev}${body ? ` ${body}` : ''}`;
}
