/**
 * #998 PR 5 — Live agent activity session aggregator.
 *
 * Pure TypeScript (no DOM): subscribes to `liveDebugTrace` and tracks
 * `lastSeenSeq` so events are ingested once and session call rows + totals
 * persist even after `gyro/aim` rolls over the 100-event ring buffer.
 */
import type { LiveDebugEvent } from './liveDebugTrace.js';

export type AgentCallState =
  | 'running'
  | 'ok'
  | 'timeout'
  | 'aborted'
  | 'loop_guarded'
  | 'error';

export type AgentCostSource = 'gateway' | 'computed' | 'unknown';

export interface AgentCallUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
  costSource: AgentCostSource;
}

export interface AgentCallRow {
  callId: string;
  scanId?: string;
  role: string;
  region: string;
  triggerReason: string;
  provider: string;
  model: string;
  state: AgentCallState;
  startedAtMs: number;
  finishedAtMs: number | null;
  ttftMs: number | null;
  totalMs: number | null;
  usage: AgentCallUsage | null;
  error?: string;
}

export interface AgentTrackerSnapshot {
  tracked: boolean;
  keyframeId: string | null;
  keyframeCount: number;
  fps: number | null;
  acceptedRelocks: number;
  rejectedRelocks: number;
}

export interface AgentActivityTotals {
  callCount: number;
  activeCount: number;
  okCount: number;
  timeoutCount: number;
  errorCount: number;
  abortedCount: number;
  totalCallMs: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  hasGatewayCost: boolean;
  hasComputedCost: boolean;
}

export interface AgentActivitySnapshot {
  calls: AgentCallRow[];
  activeAgents: number;
  currentTask: string;
  activeElapsedMs: number;
  totals: AgentActivityTotals;
  tracker: AgentTrackerSnapshot;
}

export const SHOW_AGENT_ACTIVITY_STORAGE_KEY = 'lc_show_agent_activity';

export function readShowAgentActivityPreference(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const raw = window.localStorage.getItem(SHOW_AGENT_ACTIVITY_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function writeShowAgentActivityPreference(enabled: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SHOW_AGENT_ACTIVITY_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

function finiteOrNull(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function nonNegInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function normalizeState(raw: unknown): AgentCallState {
  const s = String(raw || '').toLowerCase();
  if (
    s === 'running'
    || s === 'ok'
    || s === 'timeout'
    || s === 'aborted'
    || s === 'loop_guarded'
    || s === 'error'
  ) {
    return s;
  }
  return 'ok';
}

function normalizeUsage(raw: unknown): AgentCallUsage | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const inputTokens = nonNegInt(u.inputTokens);
  const cachedInputTokens = nonNegInt(u.cachedInputTokens);
  const outputTokens = nonNegInt(u.outputTokens);
  const reasoningTokens = nonNegInt(u.reasoningTokens);
  const totalTokens = nonNegInt(u.totalTokens) || (inputTokens + cachedInputTokens + outputTokens + reasoningTokens);
  const rawCost = u.costUsd !== null && u.costUsd !== undefined ? Number(u.costUsd) : NaN;
  const costUsd = Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
  const costSource: AgentCostSource =
    u.costSource === 'gateway' || u.costSource === 'computed'
      ? u.costSource
      : (costUsd !== null ? 'computed' : 'unknown');
  if (totalTokens === 0 && costUsd === null) return null;
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    costSource,
  };
}

function describeTask(call: AgentCallRow | undefined): string {
  if (!call) return 'idle';
  const role = call.role || 'scan';
  const region = call.region && call.region !== role ? `:${call.region}` : '';
  const trig = call.triggerReason && call.triggerReason !== 'unknown' ? ` (${call.triggerReason})` : '';
  return `${role}${region}${trig}`;
}

export class AgentActivityStore {
  private lastSeenSeq = 0;
  private calls = new Map<string, AgentCallRow>();
  private callOrder: string[] = [];
  private maxCalls: number;
  private tracker: AgentTrackerSnapshot = {
    tracked: false,
    keyframeId: null,
    keyframeCount: 0,
    fps: null,
    acceptedRelocks: 0,
    rejectedRelocks: 0,
  };
  private lastTriggerReason = 'initial';
  private listeners = new Set<() => void>();

  constructor(maxCalls = 200) {
    this.maxCalls = Math.max(20, Math.trunc(maxCalls));
  }

  reset(): void {
    this.calls.clear();
    this.callOrder = [];
    this.tracker = {
      tracked: false,
      keyframeId: null,
      keyframeCount: 0,
      fps: null,
      acceptedRelocks: 0,
      rejectedRelocks: 0,
    };
    this.lastTriggerReason = 'initial';
    this.notify();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const l of Array.from(this.listeners)) {
      try { l(); } catch { /* never break store */ }
    }
  }

  private upsertCall(row: AgentCallRow): void {
    if (!this.calls.has(row.callId)) {
      this.callOrder.push(row.callId);
      while (this.callOrder.length > this.maxCalls) {
        const dropId = this.callOrder.shift();
        if (dropId) this.calls.delete(dropId);
      }
    }
    this.calls.set(row.callId, row);
  }

  /** Ingest events from `liveDebugTrace.list()`, deduplicating by monotonic `seq`. */
  ingestEvents(events: LiveDebugEvent[]): boolean {
    let changed = false;
    for (const ev of events) {
      if (!ev || typeof ev.seq !== 'number' || ev.seq <= this.lastSeenSeq) continue;
      this.lastSeenSeq = ev.seq;
      if (this.applyOne(ev)) changed = true;
    }
    if (changed) this.notify();
    return changed;
  }

  private applyOne(ev: LiveDebugEvent): boolean {
    const d = (ev.data && typeof ev.data === 'object') ? ev.data : {};
    if (ev.cat === 'tracker' && ev.ev === 'fps') {
      this.tracker = {
        ...this.tracker,
        tracked: Boolean(d.tracked),
        keyframeId: typeof d.keyframeId === 'string' ? d.keyframeId : null,
        fps: finiteOrNull(d.fps),
        acceptedRelocks: nonNegInt(d.acceptedRelocks ?? this.tracker.acceptedRelocks),
        rejectedRelocks: nonNegInt(d.rejectedRelocks ?? this.tracker.rejectedRelocks),
      };
      return true;
    }
    if (ev.cat === 'inventory' && ev.ev === 'sync') {
      this.tracker = {
        ...this.tracker,
        keyframeCount: nonNegInt(d.keyframes ?? this.tracker.keyframeCount),
        keyframeId: typeof d.activeKeyframeId === 'string' ? d.activeKeyframeId : this.tracker.keyframeId,
      };
      return true;
    }
    if (ev.cat === 'relock') {
      if (ev.ev === 'accepted') {
        this.tracker = {
          ...this.tracker,
          tracked: true,
          keyframeId: typeof d.keyframeId === 'string' ? d.keyframeId : this.tracker.keyframeId,
          acceptedRelocks: nonNegInt(d.acceptedRelocks ?? (this.tracker.acceptedRelocks + 1)),
        };
        return true;
      }
      if (ev.ev.includes('rejected')) {
        this.tracker = {
          ...this.tracker,
          rejectedRelocks: nonNegInt(
            (d.rejectedLowConfidence !== undefined || d.rejectedAmbiguous !== undefined)
              ? nonNegInt(d.rejectedLowConfidence) + nonNegInt(d.rejectedAmbiguous)
              : (this.tracker.rejectedRelocks + 1),
          ),
        };
        return true;
      }
    }
    if (ev.cat === 'scan' && ev.ev === 'trigger') {
      if (typeof d.reason === 'string' && d.reason.trim()) {
        this.lastTriggerReason = d.reason.trim();
      }
      return true;
    }
    if (ev.cat === 'scan' && ev.ev === 'agent_call') {
      const callId = String(d.callId || `call_${ev.seq}`);
      const prev = this.calls.get(callId);
      const nextState = normalizeState(d.state);
      const startedAtMs = finiteOrNull(d.startedAtMs) ?? prev?.startedAtMs ?? ev.t;
      const totalMs = finiteOrNull(d.totalMs) ?? prev?.totalMs ?? (nextState !== 'running' ? Math.max(0, ev.t - startedAtMs) : null);
      const ttftMs = finiteOrNull(d.ttftMs) ?? prev?.ttftMs ?? null;
      const finishedAtMs = nextState === 'running' ? null : (finiteOrNull(d.finishedAtMs) ?? ev.t);
      const usage = normalizeUsage(d.usage) ?? prev?.usage ?? null;
      const next: AgentCallRow = {
        callId,
        scanId: typeof d.scanId === 'string' ? d.scanId : prev?.scanId,
        role: String(d.role || prev?.role || 'vision'),
        region: String(d.region || prev?.region || 'whole'),
        triggerReason: String(d.triggerReason || prev?.triggerReason || this.lastTriggerReason || 'unknown'),
        provider: String(d.provider || prev?.provider || '—'),
        model: String(d.model || prev?.model || ''),
        state: nextState,
        startedAtMs,
        finishedAtMs,
        ttftMs,
        totalMs,
        usage,
        ...(typeof d.error === 'string' && d.error ? { error: d.error } : (prev?.error ? { error: prev.error } : {})),
      };
      this.upsertCall(next);
      return true;
    }
    if (ev.cat === 'scan' && ev.ev === 'stale_pan_cancel') {
      const scanId = typeof d.scanId === 'string' ? d.scanId : '';
      let updated = false;
      for (const id of this.callOrder) {
        const c = this.calls.get(id);
        if (!c || c.state !== 'running') continue;
        if (scanId && c.scanId && c.scanId !== scanId) continue;
        this.calls.set(id, {
          ...c,
          state: 'aborted',
          finishedAtMs: ev.t,
          totalMs: c.totalMs ?? Math.max(0, ev.t - c.startedAtMs),
          error: 'stale_pan_cancel',
        });
        updated = true;
      }
      return updated;
    }
    if (ev.cat === 'scan' && ev.ev === 'timeout') {
      const callId = `timeout_${ev.seq}`;
      const elapsed = finiteOrNull(d.elapsedMs) ?? finiteOrNull(d.timeoutMs) ?? 0;
      this.upsertCall({
        callId,
        role: 'vision',
        region: String(d.reason || 'scan'),
        triggerReason: String(d.reason || this.lastTriggerReason || 'scan'),
        provider: String(d.provider || '—'),
        model: String(d.model || ''),
        state: 'timeout',
        startedAtMs: Math.max(0, ev.t - elapsed),
        finishedAtMs: ev.t,
        ttftMs: null,
        totalMs: elapsed,
        usage: null,
        error: String(d.error || 'timeout'),
      });
      return true;
    }
    return false;
  }

  snapshot(nowMs: number = Date.now()): AgentActivitySnapshot {
    const ordered: AgentCallRow[] = [];
    for (const id of this.callOrder) {
      const row = this.calls.get(id);
      if (row) ordered.push(row);
    }
    const callsDesc = ordered.slice().reverse();
    const active = ordered.filter((c) => c.state === 'running');
    const totals: AgentActivityTotals = {
      callCount: ordered.length,
      activeCount: active.length,
      okCount: 0,
      timeoutCount: 0,
      errorCount: 0,
      abortedCount: 0,
      totalCallMs: 0,
      totalInputTokens: 0,
      totalCachedTokens: 0,
      totalOutputTokens: 0,
      totalReasoningTokens: 0,
      totalTokens: 0,
      totalCostUsd: 0,
      hasGatewayCost: false,
      hasComputedCost: false,
    };
    for (const c of ordered) {
      if (c.state === 'ok' || c.state === 'loop_guarded') totals.okCount += 1;
      else if (c.state === 'timeout') totals.timeoutCount += 1;
      else if (c.state === 'aborted') totals.abortedCount += 1;
      else if (c.state === 'error') totals.errorCount += 1;

      if (c.totalMs !== null && Number.isFinite(c.totalMs)) totals.totalCallMs += c.totalMs;
      if (c.usage) {
        totals.totalInputTokens += c.usage.inputTokens;
        totals.totalCachedTokens += c.usage.cachedInputTokens;
        totals.totalOutputTokens += c.usage.outputTokens;
        totals.totalReasoningTokens += c.usage.reasoningTokens;
        totals.totalTokens += c.usage.totalTokens;
        if (c.usage.costUsd !== null) {
          totals.totalCostUsd += c.usage.costUsd;
          if (c.usage.costSource === 'gateway') totals.hasGatewayCost = true;
          else if (c.usage.costSource === 'computed') totals.hasComputedCost = true;
        }
      }
    }
    const oldestActive = active.length > 0
      ? active.reduce((acc, c) => (c.startedAtMs < acc.startedAtMs ? c : acc), active[0])
      : undefined;
    const latestCall = callsDesc[0];
    const activeElapsedMs = oldestActive ? Math.max(0, nowMs - oldestActive.startedAtMs) : 0;
    const currentTask = active.length > 0
      ? describeTask(active[active.length - 1])
      : (latestCall ? describeTask(latestCall) : 'idle');

    return {
      calls: callsDesc,
      activeAgents: active.length,
      currentTask,
      activeElapsedMs,
      totals,
      tracker: { ...this.tracker },
    };
  }
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(ms >= 10000 ? 1 : 2)}s`;
}

export function formatCostUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd < 0) return '—';
  if (usd === 0) return '$0.00';
  if (usd < 0.001) return `$${usd.toFixed(6)}`;
  if (usd < 0.1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

export function formatTokens(u: AgentCallUsage | null | undefined): string {
  if (!u) return '—';
  const uncached = Math.max(0, u.inputTokens);
  const cached = Math.max(0, u.cachedInputTokens);
  const out = Math.max(0, u.outputTokens);
  if (cached > 0) return `${uncached}+${cached}c/${out}`;
  return `${uncached}/${out}`;
}
