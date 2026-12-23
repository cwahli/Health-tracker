/**
 * Contract #934 — server-side Live Compare debug trace store.
 *
 * The browser auto-syncs its bounded debug trace (scan lifecycle, voice,
 * relock statistics, errors) so a stalled/failed shelf scan can be diagnosed
 * from the server without the user copying JSON by hand.
 *
 * Safety rules:
 *   - accidental base64 / data:image blobs are stripped recursively,
 *   - the persisted JSON payload is capped at 150 KiB (oldest events dropped),
 *   - only the last 20 sessions are kept in memory and on disk
 *     (`/tmp/live-compare-debug-traces/` by default, env-overridable),
 *   - each accepted sync emits one compact `[LiveCompareDebug:sync] {...}` line.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

export const LIVE_COMPARE_DEBUG_MAX_SESSIONS = 20;
export const LIVE_COMPARE_DEBUG_MAX_PAYLOAD_BYTES = 150 * 1024;
export const LIVE_COMPARE_DEBUG_DEFAULT_DIR = '/tmp/live-compare-debug-traces';

export interface LiveCompareDebugCompactSummary {
  sessionId: string;
  scanCount: number;
  acceptedRelocks: number;
  rejectedRelocks: number;
  lastError: string | null;
  lastModel: string | null;
  lastTotalMs: number | null;
}

export interface LiveCompareDebugStoredTrace {
  version: 1;
  sessionId: string;
  receivedAt: string;
  receivedAtMs: number;
  userAgent: string;
  summary: LiveCompareDebugCompactSummary & Record<string, unknown>;
  events: Array<Record<string, unknown>>;
  eventCount: number;
  truncated: boolean;
  droppedEvents: number;
  bytes: number;
}

export interface LiveCompareDebugRecentEntry {
  sessionId: string;
  receivedAt: string;
  receivedAtMs: number;
  bytes: number;
  eventCount: number;
  summary: LiveCompareDebugCompactSummary;
}

const sessions = new Map<string, LiveCompareDebugStoredTrace>();
let lastSessionId: string | null = null;
let lastReceivedAtMs = 0;

function debugDir(): string {
  return process.env.LIVE_COMPARE_DEBUG_DIR || LIVE_COMPARE_DEBUG_DEFAULT_DIR;
}

function safeSessionId(raw: unknown): string {
  const cleaned = String(raw || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80);
  if (cleaned) return cleaned;
  const rand = Math.random().toString(36).slice(2, 10);
  return `sess_${Date.now()}_${rand}`;
}

function safeFileName(sessionId: string): string {
  return `${safeSessionId(sessionId)}.json`;
}

function toInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function toNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
}

function shortString(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s.slice(0, max) : null;
}

const DATA_URL_IMAGE_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*/gi;
const BASE64_CHARS_RE = /^[A-Za-z0-9+/=\r\n]{256,}$/;
const IMAGE_KEY_RE = /^(?:image|images|imagepayloads?|image_payloads?|dataurl|data_url|base64|jpeg|jpg|png|framedataurl|frame_data_url)$/i;

function looksLikeBase64Blob(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 256 || !BASE64_CHARS_RE.test(trimmed)) return false;
  // Require at least two character classes so a long plain-text label made of
  // repeated/plain letters is never mistaken for raw base64 image data.
  let classes = 0;
  if (/[a-z]/.test(trimmed)) classes += 1;
  if (/[A-Z]/.test(trimmed)) classes += 1;
  if (/[0-9]/.test(trimmed)) classes += 1;
  if (/[+/=]/.test(trimmed)) classes += 1;
  return classes >= 2;
}

function stripImageString(input: string): string {
  let out = input.replace(DATA_URL_IMAGE_RE, '[stripped-image]');
  if (looksLikeBase64Blob(out)) out = '[stripped-base64]';
  // Defensive cap for stray multi-megabyte strings.
  return out.length > 8000 ? `${out.slice(0, 8000)}…[truncated]` : out;
}

/** Recursively strip accidental image/base64 blobs while preserving event data. */
export function stripLiveCompareDebugImages(value: unknown, keyName = '', depth = 0): unknown {
  if (depth > 8) return '[truncated-depth]';
  if (typeof value === 'string') {
    if (IMAGE_KEY_RE.test(keyName) && value.length > 64) return '[stripped-image]';
    return stripImageString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((item) => stripLiveCompareDebugImages(item, keyName, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (IMAGE_KEY_RE.test(key) && typeof child === 'string' && child.length > 64) {
        out[key] = '[stripped-image]';
      } else {
        out[key] = stripLiveCompareDebugImages(child, key, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function compactSummaryOf(
  sessionId: string,
  summaryInput: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
): LiveCompareDebugCompactSummary {
  const scanEvents = events.filter((ev) => ev?.cat === 'scan');
  const relockEvents = events.filter((ev) => ev?.cat === 'relock');
  const triggerCount = scanEvents.filter((ev) => ev?.ev === 'trigger').length;
  const acceptedFromEvents = relockEvents.filter((ev) => ev?.ev === 'accepted').length;
  const rejectedFromEvents = relockEvents.filter((ev) => (
    ev?.ev === 'low_confidence_rejected' || ev?.ev === 'ambiguous_rejected' || ev?.ev === 'lost'
  )).length;
  const lastScan = [...scanEvents].reverse().find((ev) => (
    ev?.ev === 'pass1_complete' || ev?.ev === 'pass2_complete' || ev?.ev === 'json_complete' || ev?.ev === 'failed' || ev?.ev === 'timeout'
  ));
  const lastScanData = (lastScan?.data && typeof lastScan.data === 'object')
    ? (lastScan.data as Record<string, unknown>)
    : {};
  const lastErrorEvent = [...scanEvents].reverse().find((ev) => (
    ev?.ev === 'failed' || ev?.ev === 'timeout' || ev?.ev === 'stream_error' || ev?.ev === 'retry_scheduled'
  ));
  const lastErrorData = (lastErrorEvent?.data && typeof lastErrorEvent.data === 'object')
    ? (lastErrorEvent.data as Record<string, unknown>)
    : {};

  const summary = summaryInput && typeof summaryInput === 'object' ? summaryInput : {};

  return {
    sessionId,
    scanCount: toInt(summary.scanCount, triggerCount),
    acceptedRelocks: toInt(summary.acceptedRelocks, acceptedFromEvents),
    rejectedRelocks: toInt(summary.rejectedRelocks, rejectedFromEvents),
    lastError: shortString(
      summary.lastError ?? lastErrorData.error ?? lastErrorData.reason ?? null,
      200,
    ),
    lastModel: shortString(
      summary.lastModel ?? lastScanData.model ?? null,
      120,
    ),
    lastTotalMs: toNullableInt(summary.lastTotalMs ?? lastScanData.totalMs ?? null),
  };
}

function buildSummary(
  compact: LiveCompareDebugCompactSummary,
  summaryInput: Record<string, unknown>,
): LiveCompareDebugCompactSummary & Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (summaryInput && typeof summaryInput === 'object') {
    for (const [key, value] of Object.entries(summaryInput)) {
      if (key in compact) continue;
      if (typeof value === 'string') out[key] = value.slice(0, 400);
      else if (typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
      else if (value !== undefined) out[key] = stripLiveCompareDebugImages(value, key, 1);
    }
  }
  return { ...out, ...compact };
}

function byteLengthOf(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function fitPayloadToCap(record: LiveCompareDebugStoredTrace): LiveCompareDebugStoredTrace {
  // Leave a small cushion for the numeric `bytes` field updating itself.
  const limit = LIVE_COMPARE_DEBUG_MAX_PAYLOAD_BYTES - 32;
  let dropped = 0;
  while (record.events.length > 0 && byteLengthOf({ ...record, droppedEvents: dropped }) > limit) {
    record.events.shift();
    dropped += 1;
  }
  record.droppedEvents = dropped;
  record.truncated = dropped > 0;
  if (byteLengthOf({ ...record, droppedEvents: dropped }) > limit) {
    // Summary/UA alone cannot exceed 150 KB, but guard against hostile input.
    record.userAgent = record.userAgent.slice(0, 200);
    const summary = { ...record.summary } as Record<string, unknown>;
    for (const [key, value] of Object.entries(summary)) {
      if (key in {
        sessionId: 1, scanCount: 1, acceptedRelocks: 1, rejectedRelocks: 1,
        lastError: 1, lastModel: 1, lastTotalMs: 1,
      }) continue;
      if (typeof value === 'string') summary[key] = value.slice(0, 200);
      else delete summary[key];
    }
    record.summary = summary as LiveCompareDebugStoredTrace['summary'];
  }
  record.bytes = byteLengthOf({ ...record, bytes: 0 });
  // Final hard guarantee.
  while (record.events.length > 0 && byteLengthOf(record) > LIVE_COMPARE_DEBUG_MAX_PAYLOAD_BYTES) {
    record.events.shift();
    record.droppedEvents += 1;
    record.truncated = true;
    record.bytes = byteLengthOf({ ...record, bytes: 0 });
  }
  return record;
}

function pruneSessionMap(): void {
  while (sessions.size > LIVE_COMPARE_DEBUG_MAX_SESSIONS) {
    const oldest = sessions.keys().next().value as string | undefined;
    if (!oldest) break;
    sessions.delete(oldest);
  }
}

function pruneDiskFiles(): void {
  const dir = debugDir();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return;
  }
  const files = names.map((name) => {
    const full = path.join(dir, name);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
    return { full, mtimeMs };
  }).sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const file of files.slice(LIVE_COMPARE_DEBUG_MAX_SESSIONS)) {
    try { fs.unlinkSync(file.full); } catch { /* ignore */ }
  }
}

function persistSession(record: LiveCompareDebugStoredTrace): void {
  const dir = debugDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const full = path.join(dir, safeFileName(record.sessionId));
    fs.writeFileSync(full, JSON.stringify(record), { mode: 0o600 });
    pruneDiskFiles();
  } catch {
    /* disk persistence is best-effort; memory keeps the latest 20 sessions */
  }
}

/**
 * Accept, sanitize, cap and persist one client debug trace sync.
 * Emits `[LiveCompareDebug:sync] {...}` with the compact summary fields.
 */
export function acceptLiveCompareDebugTrace(input: unknown): LiveCompareDebugStoredTrace {
  const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const sessionId = safeSessionId(body.sessionId);
  // Monotonic receive time keeps ordering deterministic even for two syncs in
  // the same millisecond (latest / recent / disk prune).
  const nowMs = Math.max(Date.now(), lastReceivedAtMs + 1);
  lastReceivedAtMs = nowMs;
  const sanitized = stripLiveCompareDebugImages(body) as Record<string, unknown>;
  const rawEvents = Array.isArray(sanitized.events) ? sanitized.events : [];
  const events: Array<Record<string, unknown>> = rawEvents
    .filter((ev) => ev && typeof ev === 'object')
    .slice(0, 200)
    .map((ev) => stripLiveCompareDebugImages(ev) as Record<string, unknown>);
  const summaryInput = (sanitized.summary && typeof sanitized.summary === 'object')
    ? (sanitized.summary as Record<string, unknown>)
    : {};
  const compact = compactSummaryOf(sessionId, summaryInput, events);
  const record: LiveCompareDebugStoredTrace = {
    version: 1,
    sessionId,
    receivedAt: new Date(nowMs).toISOString(),
    receivedAtMs: nowMs,
    userAgent: String(sanitized.userAgent || '').slice(0, 400),
    summary: buildSummary(compact, summaryInput),
    events,
    eventCount: events.length,
    truncated: false,
    droppedEvents: 0,
    bytes: 0,
  };
  const fitted = fitPayloadToCap(record);

  // Refresh insertion order so the most recently synced session is newest.
  sessions.delete(sessionId);
  sessions.set(sessionId, fitted);
  lastSessionId = sessionId;
  pruneSessionMap();
  persistSession(fitted);

  const compactLine: LiveCompareDebugCompactSummary = {
    sessionId: fitted.summary.sessionId,
    scanCount: fitted.summary.scanCount,
    acceptedRelocks: fitted.summary.acceptedRelocks,
    rejectedRelocks: fitted.summary.rejectedRelocks,
    lastError: fitted.summary.lastError,
    lastModel: fitted.summary.lastModel,
    lastTotalMs: fitted.summary.lastTotalMs,
  };
  try {
    console.log(`[LiveCompareDebug:sync] ${JSON.stringify(compactLine)}`);
  } catch { /* logging must never fail a sync */ }
  return fitted;
}

function readStoredFile(fullPath: string): LiveCompareDebugStoredTrace | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.sessionId !== 'string') return null;
    return parsed as LiveCompareDebugStoredTrace;
  } catch {
    return null;
  }
}

function diskSessionsNewestFirst(): LiveCompareDebugStoredTrace[] {
  const dir = debugDir();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  return names.map((name) => {
    const full = path.join(dir, name);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
    return { full, mtimeMs };
  }).sort((a, b) => b.mtimeMs - a.mtimeMs)
    .map((file) => readStoredFile(file.full))
    .filter((record): record is LiveCompareDebugStoredTrace => !!record);
}

function recentEntry(record: LiveCompareDebugStoredTrace): LiveCompareDebugRecentEntry {
  return {
    sessionId: record.sessionId,
    receivedAt: record.receivedAt,
    receivedAtMs: record.receivedAtMs,
    bytes: record.bytes,
    eventCount: record.eventCount,
    summary: {
      sessionId: record.sessionId,
      scanCount: record.summary?.scanCount ?? 0,
      acceptedRelocks: record.summary?.acceptedRelocks ?? 0,
      rejectedRelocks: record.summary?.rejectedRelocks ?? 0,
      lastError: record.summary?.lastError ?? null,
      lastModel: record.summary?.lastModel ?? null,
      lastTotalMs: record.summary?.lastTotalMs ?? null,
    },
  };
}

/** Latest stored trace + recent index (newest first). Falls back to disk. */
export function getLatestLiveCompareDebugTrace(): {
  latest: LiveCompareDebugStoredTrace | null;
  recent: LiveCompareDebugRecentEntry[];
} {
  const memory = Array.from(sessions.values()).reverse();
  const disk = diskSessionsNewestFirst();
  const byId = new Map<string, LiveCompareDebugStoredTrace>();
  for (const record of [...memory, ...disk]) {
    if (!byId.has(record.sessionId)) byId.set(record.sessionId, record);
  }
  const ordered = Array.from(byId.values()).sort((a, b) => b.receivedAtMs - a.receivedAtMs);
  const latest = (lastSessionId && byId.get(lastSessionId))
    || ordered[0]
    || null;
  return {
    latest,
    recent: ordered.slice(0, LIVE_COMPARE_DEBUG_MAX_SESSIONS).map(recentEntry),
  };
}

/** One stored trace by sessionId, from memory or disk. */
export function getLiveCompareDebugTrace(sessionIdRaw: unknown): LiveCompareDebugStoredTrace | null {
  const sessionId = safeSessionId(sessionIdRaw);
  if (!sessionId) return null;
  const fromMemory = sessions.get(sessionId);
  if (fromMemory) return fromMemory;
  return readStoredFile(path.join(debugDir(), safeFileName(sessionId)));
}

/** Test-only reset for deterministic unit tests. */
export function resetLiveCompareDebugStoreForTests(): void {
  sessions.clear();
  lastSessionId = null;
  lastReceivedAtMs = 0;
}

/**
 * Same-origin / loopback / X-Bug-Api-Token guard matching `bugWriteGuard`.
 * Allows: (1) matching BUG_API_TOKEN, (2) same-origin browser (Origin/Referer
 * === Host), (3) loopback when no token is configured (dev/tests).
 */
export function liveCompareDebugGuard(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.BUG_API_TOKEN || '';
  const provided = String(req.headers['x-bug-api-token'] || '');
  if (expected && provided && provided === expected) return next();
  const origin = req.headers.origin || req.headers.referer;
  if (origin) {
    try {
      if (new URL(String(origin)).host === String(req.headers.host || '')) return next();
    } catch {
      /* fall through */
    }
  }
  if (!expected) {
    const ip = req.ip || (req.socket as any)?.remoteAddress || '';
    if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return next();
    return res.status(401).json({ error: 'unauthorized: BUG_API_TOKEN not configured' });
  }
  return res.status(401).json({ error: 'unauthorized: X-Bug-Api-Token required' });
}
