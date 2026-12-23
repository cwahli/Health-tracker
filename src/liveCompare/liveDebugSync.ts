/**
 * Contract #934 — Live Compare debug trace auto-sync payload helpers.
 *
 * Pure TypeScript so the overlay, unit tests and SSR share one shape:
 *   { sessionId, userAgent, summary, events[] }
 * where `sessionId` is stable for a single Live Compare open (`lc_<ts>_<rand>`)
 * and event/summary data is sanitized before leaving the browser.
 */
import type { LiveDebugEvent } from './liveDebugTrace.js';

export const LIVE_COMPARE_DEBUG_SYNC_ENDPOINT = '/api/live-compare/debug-trace';
export const LIVE_COMPARE_DEBUG_SYNC_DEBOUNCE_MS = 4000;

export interface LiveCompareDebugSummary {
  sessionId: string;
  scanCount: number;
  acceptedRelocks: number;
  rejectedRelocks: number;
  lastError: string | null;
  lastModel: string | null;
  lastTotalMs: number | null;
  voiceState?: string | null;
  voiceError?: string | null;
  keyframeCount?: number;
  inventoryTotal?: number;
}

export interface LiveCompareDebugSyncPayload {
  sessionId: string;
  userAgent: string;
  summary: LiveCompareDebugSummary;
  events: LiveDebugEvent[];
}

export function createLiveCompareSessionId(nowMs: number = Date.now()): string {
  const rand = Math.random().toString(36).slice(2, 8) || '000000';
  return `lc_${Math.trunc(nowMs)}_${rand}`;
}

export function shortLiveCompareSessionId(sessionId: string | null | undefined): string {
  const raw = String(sessionId || '');
  if (!raw) return '—';
  return raw.length > 24 ? `${raw.slice(0, 24)}…` : raw;
}

/** Local wall-clock HH:MM:SS used by the drawer's "Synced HH:MM:SS" label. */
export function formatDebugSyncClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

const DATA_URL_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*/gi;
const BASE64_CHARS_RE = /^[A-Za-z0-9+/=\r\n]{256,}$/;

function looksLikeBase64Blob(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 256 || !BASE64_CHARS_RE.test(trimmed)) return false;
  let classes = 0;
  if (/[a-z]/.test(trimmed)) classes += 1;
  if (/[A-Z]/.test(trimmed)) classes += 1;
  if (/[0-9]/.test(trimmed)) classes += 1;
  if (/[+/=]/.test(trimmed)) classes += 1;
  return classes >= 2;
}

function cleanString(input: string): string {
  let out = input.replace(DATA_URL_IMAGE_RE, '[stripped-image]');
  if (looksLikeBase64Blob(out)) out = '[stripped-base64]';
  return out.length > 4000 ? `${out.slice(0, 4000)}…[truncated]` : out;
}

export function sanitizeDebugValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated-depth]';
  if (typeof value === 'string') return cleanString(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => sanitizeDebugValue(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = sanitizeDebugValue(child, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function buildLiveCompareDebugPayload(args: {
  sessionId: string;
  userAgent?: string;
  summary: Omit<LiveCompareDebugSummary, 'sessionId'> & { sessionId?: string };
  events: LiveDebugEvent[];
}): LiveCompareDebugSyncPayload {
  const sessionId = String(args.sessionId || '').slice(0, 80);
  const summaryIn = args.summary || ({} as any);
  const summary: LiveCompareDebugSummary = {
    sessionId,
    scanCount: Number.isFinite(Number(summaryIn.scanCount)) ? Math.max(0, Math.trunc(Number(summaryIn.scanCount))) : 0,
    acceptedRelocks: Number.isFinite(Number(summaryIn.acceptedRelocks)) ? Math.max(0, Math.trunc(Number(summaryIn.acceptedRelocks))) : 0,
    rejectedRelocks: Number.isFinite(Number(summaryIn.rejectedRelocks)) ? Math.max(0, Math.trunc(Number(summaryIn.rejectedRelocks))) : 0,
    lastError: summaryIn.lastError ? cleanString(String(summaryIn.lastError)).slice(0, 200) : null,
    lastModel: summaryIn.lastModel ? cleanString(String(summaryIn.lastModel)).slice(0, 120) : null,
    lastTotalMs: Number.isFinite(Number(summaryIn.lastTotalMs)) ? Math.max(0, Math.round(Number(summaryIn.lastTotalMs))) : null,
    voiceState: summaryIn.voiceState ? String(summaryIn.voiceState).slice(0, 40) : null,
    voiceError: summaryIn.voiceError ? cleanString(String(summaryIn.voiceError)).slice(0, 200) : null,
    keyframeCount: Number.isFinite(Number(summaryIn.keyframeCount)) ? Math.max(0, Math.trunc(Number(summaryIn.keyframeCount))) : 0,
    inventoryTotal: Number.isFinite(Number(summaryIn.inventoryTotal)) ? Math.max(0, Math.trunc(Number(summaryIn.inventoryTotal))) : 0,
  };
  const events = (Array.isArray(args.events) ? args.events : []).slice(-200).map((ev) => ({
    seq: Number.isFinite(Number(ev?.seq)) ? Math.trunc(Number(ev.seq)) : 0,
    t: Number.isFinite(Number(ev?.t)) ? Math.trunc(Number(ev.t)) : 0,
    iso: String(ev?.iso || ''),
    cat: String(ev?.cat || 'system'),
    ev: String(ev?.ev || 'event').slice(0, 80),
    ...(ev?.data !== undefined ? { data: sanitizeDebugValue(ev.data) as Record<string, unknown> } : {}),
  })) as LiveDebugEvent[];
  return {
    sessionId,
    userAgent: String(args.userAgent || '').slice(0, 300),
    summary,
    events,
  };
}
