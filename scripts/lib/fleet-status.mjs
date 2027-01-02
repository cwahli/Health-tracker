/**
 * fleet-status.mjs — State module for the dynamic /fleet Telegram Mini App.
 *
 * Responsibility:
 * 1. Read tab 'current' from PM spreadsheet via readTab (projects the eight headers by name).
 * 2. In-memory 15s cache shield against Google Sheets 300 req/min quota ceiling.
 *    A failed sheet read returns the previous snapshot and its age (or pm-fleet fallback).
 * 3. Never writes to Google Sheets (strictly read-only).
 * 4. Owns telemetry nodes (Mac, VM, Grok VM, Mobile, Collab) with 2m/10m TTL lease decay.
 * 5. Queries fleet bots from registry.json and leases.json for live working/idle states.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { workerStatus } from './worker-presence.mjs';
import { applyMasterDefaults } from './registry.mjs';
import { formatTokens } from './commands.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');

export const FLEET_CACHE_TTL_MS = 15000;
export const DEFAULT_LOCATIONS = ['Mac', 'VM', 'Grok VM', 'Mobile', 'Collab'];
export const FLEET_STALE_TTL_MS = 15 * 60 * 1000;
// A beat this old means its reporter is gone (process ended, machine offline):
// the pane returns to offline instead of showing stale forever.
export const FLEET_OFFLINE_TTL_MS = 60 * 60 * 1000;
// Freshness window for live VM opencode CLI sessions in the VM fallback.
export const VM_OPENCODE_WINDOW_MS = 15 * 60 * 1000;

let fleetTicketsCache = { cachedAt: 0, rows: [] };
const fleetNodeHeartbeats = new Map();

/**
 * The Drive FILE id inside a proof cell, or '' when there is none.
 *
 * A `drive.google.com/file/d/<id>/…` link is a screenshot, and the mini app
 * renders it as the picture. A `/folders/` link, a bare key, or prose is not
 * an image and stays text — the cell never guesses which one it is.
 */
export function driveFileIdFrom(value) {
  const s = String(value || '');
  if (!/drive\.google\.com/i.test(s)) return '';
  const m = s.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
  if (m) return m[1];
  // thumbnail links carry the id in a query param
  const q = s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  return q ? q[1] : '';
}

/** Directory where local beats are persisted. */
export function fleetBeatsDir() {
  const dir = path.join(os.homedir(), '.local', 'state', 'fleet-beats');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
  return dir;
}

/** Disk file backing one location's beat (same sanitization as the writer). */
export function beatFilePath(location) {
  return path.join(fleetBeatsDir(), `${String(location || '').toLowerCase().replace(/[^a-z0-9_-]/g, '_')}.json`);
}

let _DatabaseSync = null;
let _sqliteTried = false;
function sqliteDriver() {
  if (!_sqliteTried) {
    _sqliteTried = true;
    try {
      _DatabaseSync = createRequire(import.meta.url)('node:sqlite').DatabaseSync;
    } catch {}
  }
  return _DatabaseSync;
}

/**
 * One row per live opencode session on the VM host — never an aggregate:
 * the user asked for one agent per row, so each session carries its own
 * model, working marker and title. Model-less `opencode run` children
 * (triage/worker) show as `worker` rows when titled `sheet-todo …`,
 * so a spawned session is visible with its ticket key.
 * Each row may carry lastType/lastCompleted from its newest session_message:
 * a streaming assistant message (no completed stamp) means working.
 */
export function vmSessionRows(rows, { now = Date.now() } = {}) {
  return (Array.isArray(rows) ? rows : []).map((r) => {
    let modelId = '';
    try {
      const m = typeof r.model === 'string' ? JSON.parse(r.model) : (r.model || {});
      modelId = String(m.id || '').trim();
    } catch {
      modelId = String(r.model || '').trim();
    }
    // Headless `opencode run` workers (triage/worker children) never get a
    // model recorded on the session row, so the model gate below would hide
    // them forever. A titled sheet-todo child shows as a worker row with
    // the ticket key in the task; untitled model-less rows stay dropped.
    const dir = String(r.directory || '').trim();
    const title = String(r.title || '').trim();
    const isTodoChild = !modelId && title.toLowerCase().startsWith('sheet-todo ');
    if (!modelId && !isTodoChild) return null;
    const label = title && title.toLowerCase() !== 'none' ? title : (dir.split('/').pop() || dir);
    const streaming = String(r.lastType || '') === 'assistant' && (r.lastCompleted === null || r.lastCompleted === undefined);
    const working = streaming || String(r.lastType || '') === 'user';
    return {
      location: 'VM',
      agent: modelId ? `opencode/${modelId}` : 'worker',
      status: working ? 'working' : 'idle',
      lastPhase: working ? 'working' : 'idle',
      task: label,
      ticketKey: '',
      multiClaim: false,
      claimedTickets: [],
      updatedAt: r.lastSeenMs ? new Date(Number(r.lastSeenMs)).toISOString() : (r.timeUpdated ? new Date(Number(r.timeUpdated)).toISOString() : new Date(now).toISOString()),
    };
  }).filter(Boolean);
}

/**
 * Terminal-picker rows for live VM opencode CLI sessions: bare sessions with
 * no ttyd route (this box's own agent runs). The picker's ttyd rows are keyed
 * per bot, so these carry their own `opencode:<sessionId>` ids — one row per
 * session, never merged into the VM bot row. `url` is the public web UI root
 * the picker opens for the session (same gateway door, token appended by the
 * client); the row itself is what makes the session visible in one place with
 * the collab and VM-bot terminals.
 */
export function vmPickerEntries(rawRows, { now = Date.now(), webUrl = '' } = {}) {
  const out = [];
  for (const r of (Array.isArray(rawRows) ? rawRows : [])) {
    const mapped = vmSessionRows([r], { now })[0];
    if (!mapped) continue;
    const sid = String(r?.id || '').trim();
    if (!sid) continue;
    out.push({
      id: `opencode:${sid}`,
      kind: 'opencode',
      bot: 'vm',
      sessionId: sid,
      agent: mapped.agent,
      title: mapped.task,
      status: mapped.status,
      updatedAt: mapped.updatedAt,
      url: String(webUrl || ''),
    });
  }
  return out;
}

/** Read + map in one call for the terminal picker (best-effort, never throws). */
export function readVmPickerEntries({ home = os.homedir(), now = Date.now(), windowMs = VM_OPENCODE_WINDOW_MS, dbPath = null, webUrl = '' } = {}) {
  return vmPickerEntries(
    readVmOpencodeSessions({ home, now, windowMs, dbPath }),
    { now, webUrl },
  );
}

/**
 * Attach target for one bare VM session: the session id plus the workspace
 * directory the viewer terminal must start in. Only sessions the picker
 * itself would list (fresh, model-bearing) resolve — anything else is a 404
 * upstream, never a `null` the viewer would turn into a fresh session.
 * The directory stays server-side (target file + attach argv); picker rows
 * never carry it.
 */
export function findVmSessionTarget(rawRows, sessionId, { now = Date.now() } = {}) {
  const sid = String(sessionId || '').trim();
  if (!/^ses_[A-Za-z0-9]+$/.test(sid)) return null;
  const row = (Array.isArray(rawRows) ? rawRows : []).find((r) => String(r?.id || '') === sid);
  if (!row) return null;
  if (!vmSessionRows([row], { now })[0]) return null;
  const directory = String(row.directory || '').trim();
  if (!directory) return null;
  return { sessionId: sid, directory, title: String(row.title || '').trim() };
}

/** Recent unarchived opencode sessions from the local opencode.db (best-effort).
 * Freshness is the latest activity of either clock: the session row
 * (moves on step completion) or its message stream (moves while a turn is
 * still generating). A long streaming turn must not vanish mid-turn.
 *
 * WARNING — never call this on the gateway request path. The scan is
 * synchronous: on a busy box (430MB+ db, hot WAL, constant writers) the
 * correlated subqueries below stall the event loop for 20–120s+, wedging
 * EVERY route (fleet page, heartbeats, state) until they return, with retry
 * storms piling more scans behind them (2026-11-06 fleet outage). Request
 * paths must use getVmSessionRows / readVmSessionRowsFresh instead, which
 * run this same scan in a child process and serve a TTL cache. */
export function readVmOpencodeSessions({ home = os.homedir(), now = Date.now(), windowMs = VM_OPENCODE_WINDOW_MS, dbPath = null } = {}) {
  try {
    const DatabaseSync = sqliteDriver();
    if (!DatabaseSync) return [];
    const db = dbPath || path.join(home, '.local', 'share', 'opencode', 'opencode.db');
    if (!fs.existsSync(db)) return [];
    const conn = new DatabaseSync(db, { readOnly: true });
    try {
      // Sessions first (session_v2 is tiny), then ONE pass over
      // session_message with a window function. The previous shape — 3
      // correlated subqueries per session, i.e. 30 full scan+sorts — stalled
      // the loop for a minute+ on a busy box and wedged every gateway route
      // (2026-11-06 fleet outage). Same rows out, ~100x faster in.
      const sessions = conn.prepare(
        `select id, model, directory, title, time_updated as timeUpdated
         from session_v2 where time_archived is null order by time_updated desc limit 10`
      ).all();
      const byId = new Map();
      for (const s of sessions) {
        byId.set(String(s.id), {
          id: String(s.id),
          model: s.model ?? null,
          directory: s.directory ?? '',
          title: s.title ?? '',
          timeUpdated: Number(s.timeUpdated || 0),
          lastType: null,
          lastData: null,
          lastMsgMs: null,
        });
      }
      const ids = [...byId.keys()];
      if (ids.length) {
        const q = `select session_id as sid, type as lastType, data as lastData, mx as lastMsgMs from (
          select m.session_id, m.type, m.data, m.time_created,
            row_number() over (partition by m.session_id order by m.time_created desc) as rn,
            max(m.time_created) over (partition by m.session_id) as mx
          from session_message m where m.session_id in (${ids.map(() => '?').join(',')})
        ) where rn = 1`;
        for (const m of conn.prepare(q).all(...ids)) {
          const row = byId.get(String(m.sid));
          if (!row) continue;
          row.lastType = m.lastType ?? null;
          row.lastData = typeof m.lastData === 'string' ? m.lastData : null;
          row.lastMsgMs = m.lastMsgMs ?? null;
        }
      }
      const fresh = [];
      for (const r of byId.values()) {
        try {
          const d = typeof r.lastData === 'string' ? JSON.parse(r.lastData) : null;
          r.lastCompleted = d && d.time ? (d.time.completed ?? null) : null;
        } catch {
          r.lastCompleted = null;
        }
        const seen = Math.max(Number(r.timeUpdated || 0), Number(r.lastMsgMs || 0));
        if (now - seen > windowMs) continue;
        r.lastSeenMs = seen;
        fresh.push(r);
        if (fresh.length >= 5) break;
      }
      return fresh;
    } finally {
      try { conn.close(); } catch {}
    }
  } catch {
    return [];
  }
}

/**
 * Non-blocking VM session reads (2026-11-06 fleet outage fix).
 *
 * The scan above is synchronous and slow on a live box; running it in a
 * request handler wedges the whole gateway. This wrapper runs the identical
 * scan in a short-lived child process (the event loop stays free), caches
 * the rows with a TTL, and singleflights concurrent refreshes:
 * - getVmSessionRows(): sync, for hot paths (getFleetNodes). Returns the
 *   last good rows instantly (possibly empty on cold start) and triggers a
 *   background refresh when stale. Never waits, never blocks.
 * - readVmSessionRowsFresh(): async, for rare operator paths (terminal
 *   picker). Awaits one bounded refresh, then returns cache. The wait is
 *   off-loop (child), so other routes keep serving.
 * A failed/slow child never wipes good cache: stale rows stay until a
 * refresh succeeds, with a short cooldown between attempts.
 */
export const VM_SESSIONS_TTL_MS = 60_000;
export const VM_SESSIONS_TIMEOUT_MS = 10_000;
const VM_SESSIONS_COOLDOWN_MS = 15_000;
// One cache entry per database (prod uses the default home db; tests and the
// VM_OPENCODE_DB_PATH seam use others). Sharing rows across different dbs
// would leak one box's sessions into another's pane — and across tests.
const vmSessionsCaches = new Map();
function vmCacheFor(db, windowMs) {
  const key = `${String(db)}::${Number(windowMs) || 0}`;
  let entry = vmSessionsCaches.get(key);
  if (!entry) {
    entry = { at: 0, rows: [], inflight: null, coolUntil: 0 };
    vmSessionsCaches.set(key, entry);
  }
  return entry;
}

function resolveVmDbPath({ home, dbPath, vmOpencodeDb } = {}) {
  const p = dbPath || vmOpencodeDb || path.join(home || os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
  return String(p);
}

function readVmSessionsInChild({ db, windowMs, now, timeoutMs }) {
  return new Promise((resolve) => {
    const done = (ok, rows) => resolve({ ok, rows: Array.isArray(rows) ? rows : [] });
    try {
      const modUrl = pathToFileURLString();
      const src = 'const[,u,d,w,n]=process.argv;const m=await import(u);process.stdout.write(JSON.stringify(m.readVmOpencodeSessions({dbPath:d||null,windowMs:Number(w)||0,now:Number(n)||Date.now()})??[]))';
      execFile(
        process.execPath,
        ['--input-type=module', '-e', src, modUrl, String(db), String(windowMs), String(now)],
        { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout) => {
          if (err) return done(false, []);
          try {
            done(true, JSON.parse(String(stdout || '[]')));
          } catch {
            done(false, []);
          }
        },
      );
    } catch {
      done(false, []);
    }
  });
}

function pathToFileURLString() {
  return new URL(import.meta.url).href;
}

/** Refresh the VM session cache in a child process (singleflight, bounded). */
export function refreshVmSessionRows({ home, now, windowMs, dbPath, vmOpencodeDb, timeoutMs = VM_SESSIONS_TIMEOUT_MS } = {}) {
  const db = resolveVmDbPath({ home, dbPath, vmOpencodeDb });
  const wm = Number(windowMs) > 0 ? Number(windowMs) : VM_OPENCODE_WINDOW_MS;
  const cache = vmCacheFor(db, wm);
  if (cache.inflight) return cache.inflight;
  const t = typeof now === 'number' ? now : Date.now();
  if (t < cache.coolUntil) return Promise.resolve({ ok: false, rows: cache.rows });
  const to = Number(timeoutMs) > 0 ? Number(timeoutMs) : VM_SESSIONS_TIMEOUT_MS;
  if (!fs.existsSync(db)) {
    cache.at = Date.now();
    cache.rows = [];
    return Promise.resolve({ ok: true, rows: [] });
  }
  const p = readVmSessionsInChild({ db, windowMs: wm, now: t, timeoutMs: to }).then(({ ok, rows }) => {
    if (ok) {
      cache.at = Date.now();
      cache.rows = rows;
    } else {
      cache.coolUntil = Date.now() + VM_SESSIONS_COOLDOWN_MS;
    }
    if (cache.inflight === p) cache.inflight = null;
    return { ok, rows: cache.rows };
  });
  cache.inflight = p;
  return p;
}

/** Sync cache read for hot paths: instant rows, background refresh when stale. */
export function getVmSessionRows({ home, now, windowMs, dbPath, vmOpencodeDb, ttlMs = VM_SESSIONS_TTL_MS, timeoutMs } = {}) {
  const db = resolveVmDbPath({ home, dbPath, vmOpencodeDb });
  const wm = Number(windowMs) > 0 ? Number(windowMs) : VM_OPENCODE_WINDOW_MS;
  const cache = vmCacheFor(db, wm);
  const t = typeof now === 'number' ? now : Date.now();
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : VM_SESSIONS_TTL_MS;
  if (t - cache.at > ttl && t >= cache.coolUntil && !cache.inflight) {
    try {
      const r = refreshVmSessionRows({ home, now: t, windowMs: wm, dbPath, vmOpencodeDb, timeoutMs });
      // Never let a synchronous throw escape the hot path; the background
      // refresh still warms the cache for the next call.
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {}
  }
  return cache.rows;
}

/** Bounded fresh rows for rare operator paths (terminal picker/viewer). */
export async function readVmSessionRowsFresh({ home, now, windowMs, dbPath, vmOpencodeDb, timeoutMs } = {}) {
  const r = await refreshVmSessionRows({ home, now, windowMs, dbPath, vmOpencodeDb, timeoutMs });
  return r.rows;
}

/** Picker entries with a bounded off-loop refresh (never blocks the loop). */
export async function readVmPickerEntriesFresh({ home = os.homedir(), now = Date.now(), windowMs = VM_OPENCODE_WINDOW_MS, dbPath = null, webUrl = '', timeoutMs } = {}) {
  const rows = await readVmSessionRowsFresh({ home, now, windowMs, dbPath, timeoutMs });
  return vmPickerEntries(rows, { now, webUrl });
}

/** Record a distributed heartbeat from a machine/agent pane. */
export function recordFleetHeartbeat(data, { now = Date.now() } = {}) {
  if (!data || typeof data !== 'object') return { ok: false, error: 'invalid payload' };
  const location = String(data.location || 'Unknown').trim();
  // The pane renders agent verbatim, so an agent-less beat would paint
  // "Unknown" as if it were a model. Refuse it instead of storing it.
  const rawAgent = String(data.agent || data.model || '').trim();
  if (!rawAgent || rawAgent.toLowerCase() === 'unknown' || rawAgent === '—') {
    return { ok: false, error: 'missing agent' };
  }
  const agent = rawAgent;
  const phase = String(data.phase || data.status || 'working').trim();
  const task = String(data.task || data.sentence || '').slice(0, 240);
  const ticketKey = String(data.ticketKey || data.ticket || '').trim();
  const standin = Boolean(data.standin);
  const record = {
    location,
    agent,
    phase,
    task,
    ticketKey,
    standin,
    pid: data.pid || null,
    updatedAt: new Date(now).toISOString(),
    updatedAtMs: now,
  };
  fleetNodeHeartbeats.set(location, record);

  // Persist to local disk cache
  try {
    const filePath = beatFilePath(location);
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf8');
  } catch {}

  return { ok: true, node: record };
}

// ---- Live fleet snapshot ----------------------------------------------------
// The machine that runs the local fleet dashboard (`fleet-status.py --serve`)
// owns the authoritative location/tool/model/status/task/allowance rows. The
// deployed gateway cannot reach that loopback server, so the reporter pushes
// the dashboard's own status.json here and every Fleet client reads one shape.
export const FLEET_SNAPSHOT_STALE_MS = 90 * 1000;
export const MAC_REPORTER_OFFLINE_SEC = 20;

let fleetSnapshotCache = { at: 0, data: null };
// M3 (#1555): the unified fleet-snapshot/v1 document (sage-prototypes
// fleet-snapshot.py M1/M2). Kept beside the legacy rows cache, never inside
// it: the two shapes are different contracts and must not be conflated.
let fleetUnifiedCache = { at: 0, data: null };
const MAC_ACTION_QUEUE_LIMIT = 20;
// M7 (#1555): the owner markers the fleet actually reads (#1555 audit table).
// A marker outside this set is refused rather than posted as free text.
const OWNER_MARKERS = new Set([
  'OWNER-APPROVED', 'OWNER-DECIDED', 'RESTORE-OK', 'REVIEW-OK',
  'COPILOT-REVIEW', 'FRONTIER-REVIEW',
]);

function storedMacAction(action) {
  if (!action || typeof action !== 'object' || typeof action.id !== 'string' || !action.id) {
    throw new Error('Fleet action queue contains an invalid action');
  }
  if (!['queued', 'in_flight'].includes(action.status)) {
    throw new Error(`Fleet action ${action.id} has an invalid status`);
  }
  if (action.type === 'send_message') {
    if (typeof action.message !== 'string' || action.message.length < 1 || action.message.length > 2000) {
      throw new Error(`Fleet message action ${action.id} has invalid message text`);
    }
    return {
      id: action.id,
      type: action.type,
      tool: action.tool,
      rowId: action.rowId,
      sessionId: action.sessionId,
      message: action.message,
      status: action.status,
      requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'toggle_switch') {
    return {
      id: action.id,
      type: action.type,
      target: action.target,
      state: action.state,
      status: action.status,
      requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'kill_pid') {
    return {
      id: action.id,
      type: action.type,
      pid: action.pid,
      status: action.status,
      requestedAt: action.requestedAt,
    };
  }
  // M7 (#1555): settings mutations. Each is a small, validated record the
  // Mac drain executes against the canonical writer (never a second writer).
  if (action.type === 'set_refresh') {
    if (!Number.isInteger(action.interval_s) || action.interval_s < 15 || action.interval_s > 300) {
      throw new Error(`Fleet refresh action ${action.id} has an invalid interval`);
    }
    return {
      id: action.id,
      type: action.type,
      interval_s: action.interval_s,
      status: action.status,
      requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'set_project_policy') {
    if (typeof action.slug !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(action.slug)) {
      throw new Error(`Fleet project-policy action ${action.id} has an invalid slug`);
    }
    if (!['urgent', 'priority', 'normal', 'paused', 'archived'].includes(action.tier)) {
      throw new Error(`Fleet project-policy action ${action.id} has an invalid tier`);
    }
    return {
      id: action.id,
      type: action.type,
      slug: action.slug,
      tier: action.tier,
      status: action.status,
      requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'set_dispatch') {
    if (action.paused !== true && action.paused !== false) {
      throw new Error(`Fleet dispatch action ${action.id} has an invalid state`);
    }
    return {
      id: action.id,
      type: action.type,
      paused: action.paused,
      status: action.status,
      requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'set_watch') {
    if (action.on !== true && action.on !== false) {
      throw new Error(`Fleet watch action ${action.id} has an invalid state`);
    }
    return {
      id: action.id,
      type: action.type,
      on: action.on,
      status: action.status,
      requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'cron_change') {
    if (!/^(dell|vps4|vps3|mac)$/.test(String(action.machine || '').trim().toLowerCase()))
      throw new Error(`Fleet cron-change action ${action.id} has an invalid machine`);
    if (!String(action.job || '').trim())
      throw new Error(`Fleet cron-change action ${action.id} has an invalid job`);
    if (!Number.isInteger(action.interval_s) || action.interval_s < 15 || action.interval_s > 604800)
      throw new Error(`Fleet cron-change action ${action.id} has an invalid interval`);
    return {
      id: action.id, type: action.type, machine: action.machine,
      job: action.job, scope: action.scope || 'system',
      interval_s: action.interval_s, actor: action.actor,
      status: action.status, requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'cron_check') {
    if (!/^(dell|vps4|vps3|mac)$/.test(String(action.machine || '').trim().toLowerCase())
        || !String(action.job || '').trim())
      throw new Error(`Fleet cron-check action ${action.id} has an invalid target`);
    return {
      id: action.id, type: action.type, machine: action.machine,
      job: action.job, scope: action.scope || 'system', actor: action.actor,
      status: action.status, requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'cron_pause') {
    if (!/^(dell|vps4|vps3|mac)$/.test(String(action.machine || '').trim().toLowerCase())
        || !String(action.job || '').trim()
        || (action.paused !== true && action.paused !== false))
      throw new Error(`Fleet cron-pause action ${action.id} has an invalid target`);
    return {
      id: action.id, type: action.type, machine: action.machine,
      job: action.job, scope: action.scope || 'system',
      paused: action.paused, actor: action.actor,
      status: action.status, requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'cron_delete') {
    if (!/^(dell|vps4|vps3|mac)$/.test(String(action.machine || '').trim().toLowerCase())
        || !String(action.job || '').trim())
      throw new Error(`Fleet cron-delete action ${action.id} has an invalid target`);
    return {
      id: action.id, type: action.type, machine: action.machine,
      job: action.job, scope: action.scope || 'system', actor: action.actor,
      status: action.status, requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'cron_refresh') {
    return {
      id: action.id, type: action.type,
      machine: action.machine || null, actor: action.actor,
      status: action.status, requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'allowance_refresh') {
    const pool = typeof action.pool === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(action.pool)
      ? action.pool : '';
    return {
      id: action.id, type: action.type,
      force: action.force === true, actor: action.actor,
      ...(pool ? { pool } : {}),
      status: action.status, requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'cron_set_agent') {
    if (!/^(dell|vps4|vps3|mac)$/.test(String(action.machine || '').trim().toLowerCase())
        || !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(String(action.job || '').trim()))
      throw new Error(`Fleet cron-set-agent action ${action.id} has an invalid target`);
    if (typeof action.agent !== 'string'
        || !/^(opencode|pi|codebuddy|freebuff|hermes):[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,159}$/.test(action.agent)
        || action.agent.includes('..') || action.agent.startsWith('/'))
      throw new Error(`Fleet cron-set-agent action ${action.id} has an invalid agent`);
    return {
      id: action.id, type: action.type, machine: action.machine,
      job: action.job, scope: action.scope || 'user', agent: action.agent,
      actor: action.actor, status: action.status, requestedAt: action.requestedAt,
    };
  }
  if (action.type === 'owner_marker') {
    if (!Number.isInteger(action.number) || action.number <= 0) {
      throw new Error(`Fleet owner-marker action ${action.id} has an invalid number`);
    }
    if (typeof action.marker !== 'string' || !OWNER_MARKERS.has(action.marker)) {
      throw new Error(`Fleet owner-marker action ${action.id} has an invalid marker`);
    }
    return {
      id: action.id,
      type: action.type,
      number: action.number,
      marker: action.marker,
      status: action.status,
      requestedAt: action.requestedAt,
    };
  }
  throw new Error(`Fleet action ${action.id} has an unsupported type`);
}

function readMacActionQueue(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Fleet action queue is not valid JSON: ${err.message}`);
    }
    if (parsed?.version !== 1 || !Array.isArray(parsed.actions) || parsed.actions.length > MAC_ACTION_QUEUE_LIMIT) {
      throw new Error('Fleet action queue has an unsupported or invalid format');
    }
    return parsed.actions.map(storedMacAction);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`Unable to load Fleet action queue at ${filePath}: ${err.message}`, { cause: err });
  }
}

export function createMacActionQueue({ filePath = '' } = {}) {
  let actions = filePath ? readMacActionQueue(filePath) : [];
  const replace = (next) => {
    if (!Array.isArray(next) || next.length > MAC_ACTION_QUEUE_LIMIT) {
      throw new Error('Fleet action queue exceeds its limit');
    }
    const normalized = next.map(storedMacAction);
    if (filePath) {
      const directory = path.dirname(filePath);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporaryPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      const fd = fs.openSync(temporaryPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify({ version: 1, actions: normalized })}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporaryPath, filePath);
    }
    actions = normalized;
  };
  return Object.freeze({
    getPending: () => actions.map((action) => ({ ...action })),
    replace,
  });
}

const defaultMacActionQueue = createMacActionQueue();

export function normalizeMacTelemetry(mac) {
  if (!mac || typeof mac !== 'object') return null;
  const switches = Array.isArray(mac.switches)
    ? mac.switches
        .filter((s) => s && typeof s === 'object')
        .map((s) => ({
          id: snapshotText(s.id || '', 60),
          label: snapshotText(s.label || s.id || '', 120),
          on: Boolean(s.on),
          detail: snapshotText(s.detail || '', 200),
          toggleable: s.toggleable !== false,
        }))
    : [];
  const res = mac.resources && typeof mac.resources === 'object' ? mac.resources : {};
  const mem = res.memory && typeof res.memory === 'object' ? res.memory : {};
  const disk = res.disk && typeof res.disk === 'object' ? res.disk : {};
  const loadAvg = Array.isArray(res.loadAvg) ? res.loadAvg.slice(0, 3).map((n) => Number(n) || 0) : [];
  const processes = Array.isArray(mac.processes)
    ? mac.processes
        .filter((p) => p && typeof p === 'object' && Number.isInteger(Number(p.pid)))
        .slice(0, 25)
        .map((p) => ({
          pid: Number(p.pid),
          name: snapshotText(p.name || '', 80),
          command: snapshotText(p.command || p.name || '', 220),
          cpuPct: Number(p.cpuPct) || 0,
          memPct: Number(p.memPct) || 0,
          rssMb: Number(p.rssMb) || 0,
          killable: p.killable !== false,
        }))
    : [];

  return {
    hostname: snapshotText(mac.hostname || 'Mac', 80),
    collectedAt: snapshotText(mac.collectedAt || '', 60),
    reporterOnline: mac.reporterOnline !== false,
    switches,
    resources: {
      cpuCount: Number(res.cpuCount) || 0,
      loadAvg,
      memory: {
        totalGb: Number(mem.totalGb) || 0,
        usedGb: Number(mem.usedGb) || 0,
        wiredGb: Number(mem.wiredGb) || 0,
        compressedGb: Number(mem.compressedGb) || 0,
        freeGb: Number(mem.freeGb) || 0,
        usedPct: Number(mem.usedPct) || 0,
        swapUsedMb: Number(mem.swapUsedMb) || 0,
      },
      disk: {
        totalGib: Number(disk.totalGib) || 0,
        usedGib: Number(disk.usedGib) || 0,
        availGib: Number(disk.availGib) || 0,
        usedPct: Number(disk.usedPct) || 0,
      },
    },
    processes,
    lastActionResult: mac.lastActionResult && typeof mac.lastActionResult === 'object'
      ? {
          id: snapshotText(mac.lastActionResult.id || '', 60),
          ok: Boolean(mac.lastActionResult.ok),
          message: snapshotText(mac.lastActionResult.message || '', 220),
          at: snapshotText(mac.lastActionResult.at || '', 60),
        }
      : null,
  };
}

export function queueMacAction(action, { now = Date.now(), queue = defaultMacActionQueue } = {}) {
  if (!action || typeof action !== 'object') return { ok: false, error: 'invalid action' };
  const type = String(action.type || '').trim();
  const allowedTypes = new Set([
    'toggle_switch', 'kill_pid', 'send_message',
    // M7 (#1555) settings mutations
    'set_refresh', 'set_project_policy', 'set_dispatch', 'set_watch', 'owner_marker',
    // #1908 cron panel mutations
    'cron_change', 'cron_check', 'cron_pause', 'cron_delete', 'cron_refresh',
    // #1027 cron agent selection
    'cron_set_agent',
    // #2188 on-demand allowance refresh
    'allowance_refresh',
  ]);
  if (!allowedTypes.has(type)) {
    return { ok: false, error: 'unsupported action type' };
  }
  const pendingActions = queue.getPending();
  if (pendingActions.length >= MAC_ACTION_QUEUE_LIMIT) return { ok: false, error: 'Mac action queue is full' };
  if (type === 'send_message') {
    const rowId = String(action.rowId || '').trim();
    const match = rowId.match(/^watch:(vscode|commandcode|opencode):([A-Za-z0-9_-]{4,80})$/);
    if (!match) return { ok: false, error: 'invalid watcher row id' };
    const [, tool, sessionId] = match;
    if (action.tool !== tool) return { ok: false, error: 'tool does not match watcher row id' };
    if (typeof action.message !== 'string') return { ok: false, error: 'message must be text' };
    const message = action.message.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim();
    if (!message || message.length > 2000) return { ok: false, error: 'message must be 1-2000 characters' };

    const snapshot = getFleetSnapshot({ now });
    if (!snapshot) return { ok: false, error: 'fleet snapshot is unavailable' };
    if (snapshot.stale) return { ok: false, error: 'fleet snapshot is stale' };
    if (snapshot.mac?.reporterOnline !== true) return { ok: false, error: 'Mac reporter is offline' };
    const matches = snapshot.rows.filter((row) => row.id === rowId);
    if (matches.length !== 1) return { ok: false, error: 'watcher row is missing or ambiguous' };
    const row = matches[0];
    if (row.source !== 'agent-watch' || row.location !== 'Mac (local)' || row.tool !== tool) {
      return { ok: false, error: 'watcher row does not match a local Mac agent' };
    }
    if (row.status !== 'available' && row.status !== 'working') {
      return { ok: false, error: `refused: agent status is ${row.status}` };
    }
    if (pendingActions.some((pending) => pending.type === 'send_message' && pending.rowId === rowId)) {
      return { ok: false, error: 'a message is already queued for this session' };
    }
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      tool,
      rowId,
      sessionId,
      message,
      status: 'queued',
      requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'allowance_refresh') {
    if (action.force !== undefined && typeof action.force !== 'boolean') {
      return { ok: false, error: 'allowance force must be boolean' };
    }
    const force = action.force === true;
    const actor = String(action.actor || 'fleet-v14').trim().slice(0, 80);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,79}$/.test(actor)) {
      return { ok: false, error: 'allowance actor is invalid' };
    }
    const pool = typeof action.pool === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(action.pool)
      ? action.pool : '';
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      force,
      ...(pool ? { pool } : {}),
      actor,
      status: 'queued',
      requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'cron_set_agent') {
    const machine = String(action.machine || '').trim().toLowerCase();
    const job = String(action.job || '').trim();
    const scope = String(action.scope || 'user').trim().toLowerCase();
    const agent = typeof action.agent === 'string' ? action.agent.trim() : '';
    const actor = String(action.actor || 'fleet-v14').trim();
    if (!/^(dell|vps4|vps3|mac)$/.test(machine) || !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(job)) {
      return { ok: false, error: 'cron set-agent requires machine and job' };
    }
    if (!/^(user|system)$/.test(scope)) return { ok: false, error: 'cron scope must be user or system' };
    if (!/^(opencode|pi|codebuddy|freebuff|hermes):[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,159}$/.test(agent)
        || agent.includes('..') || agent.startsWith('/')) {
      return { ok: false, error: 'cron agent id is invalid' };
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,79}$/.test(actor)) {
      return { ok: false, error: 'cron actor is invalid' };
    }
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      machine,
      job,
      scope,
      agent,
      actor,
      status: 'queued',
      requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'cron_change' || type === 'cron_check'
      || type === 'cron_pause' || type === 'cron_delete' || type === 'cron_refresh') {
    const machine = String(action.machine || '').trim().toLowerCase();
    const job = String(action.job || '').trim();
    const scope = String(action.scope || 'system').trim().toLowerCase();
    const actor = String(action.actor || 'fleet-v14').trim().slice(0, 80);
    if (!/^(user|system)$/.test(scope)) return { ok: false, error: 'cron scope must be user or system' };
    if (type !== 'cron_refresh' && (!/^(dell|vps4|vps3|mac)$/.test(machine) || !job)) {
      return { ok: false, error: 'cron action requires machine and job' };
    }
    if (type === 'cron_refresh' && machine && !/^(dell|vps4|vps3|mac)$/.test(machine)) {
      return { ok: false, error: 'cron refresh machine is invalid' };
    }
    if (type === 'cron_delete' && scope !== 'user') {
      return { ok: false, error: 'only user cron jobs can be deleted' };
    }
    if (type === 'cron_change') {
      const interval = Number(action.interval_s);
      if (!Number.isInteger(interval) || interval < 15 || interval > 604800) {
        return { ok: false, error: 'cron interval_s is out of range' };
      }
    }
    if (type === 'cron_pause' && typeof action.paused !== 'boolean') {
      return { ok: false, error: 'cron pause value must be boolean' };
    }
    if (type === 'cron_check') {
      const duplicate = pendingActions.some((pending) =>
        pending.type === 'cron_check'
        && pending.machine === machine
        && pending.job === job
        && pending.scope === scope);
      if (duplicate) return { ok: false, error: 'this cron check is already queued' };
    }
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      machine: machine || null,
      job: type === 'cron_refresh' ? null : job,
      scope,
      actor,
      ...(type === 'cron_change' ? { interval_s: Number(action.interval_s) } : {}),
      ...(type === 'cron_pause' ? { paused: action.paused !== false } : {}),
      status: 'queued',
      requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'toggle_switch') {
    const target = String(action.target || '').trim();
    const allowed = new Set(['fleetd', 'fleet_snapshot', 'fleet_status_srv', 'sage_sync', 'http_servers']);
    if (!allowed.has(target)) return { ok: false, error: `unknown switch: ${target}` };
    const state = String(action.state || '').trim().toLowerCase();
    if (state !== 'on' && state !== 'off') return { ok: false, error: 'state must be on or off' };
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type,
      target,
      state,
      status: 'queued',
      requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'set_refresh') {
    const interval = Number(action.interval_s);
    if (!Number.isInteger(interval) || interval < 15 || interval > 300) {
      return { ok: false, error: 'interval_s must be an integer 15-300' };
    }
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type, interval_s: interval,
      status: 'queued', requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'set_project_policy') {
    const slug = String(action.slug || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug)) return { ok: false, error: 'invalid project slug' };
    const tier = String(action.tier || '').trim().toLowerCase();
    if (!['urgent', 'priority', 'normal', 'paused', 'archived'].includes(tier)) {
      return { ok: false, error: 'tier must be urgent, priority, normal, paused or archived' };
    }
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type, slug, tier,
      status: 'queued', requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'set_dispatch') {
    if (action.paused !== true && action.paused !== false) {
      return { ok: false, error: 'paused must be true or false' };
    }
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type, paused: action.paused,
      status: 'queued', requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'set_watch') {
    if (action.on !== true && action.on !== false) {
      return { ok: false, error: 'on must be true or false' };
    }
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type, on: action.on,
      status: 'queued', requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  if (type === 'owner_marker') {
    const num = Number(action.number);
    if (!Number.isInteger(num) || num <= 0) return { ok: false, error: 'number must be a positive integer' };
    const marker = String(action.marker || '').trim().toUpperCase();
    if (!OWNER_MARKERS.has(marker)) return { ok: false, error: 'unknown owner marker' };
    const item = {
      id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
      type, number: num, marker,
      status: 'queued', requestedAt: new Date(now).toISOString(),
    };
    queue.replace([...pendingActions, item]);
    return { ok: true, action: item, pending: pendingActions.length + 1 };
  }
  const pid = Number(action.pid);
  if (!Number.isInteger(pid) || pid <= 100) {
    return { ok: false, error: 'invalid pid' };
  }
  const item = {
    id: `act-${now}-${Math.random().toString(36).slice(2, 7)}`,
    type,
    pid,
    status: 'queued',
    requestedAt: new Date(now).toISOString(),
  };
  queue.replace([...pendingActions, item]);
  return { ok: true, action: item, pending: pendingActions.length + 1 };
}

export function getDispatchableMacActions({ now = Date.now(), queue = defaultMacActionQueue } = {}) {
  const snapshot = getFleetSnapshot({ now });
  const out = [];
  const next = [];
  let changed = false;
  for (const action of queue.getPending()) {
    if (action.status === 'in_flight') {
      out.push(action);
      next.push(action);
      continue;
    }
    if (action.type !== 'send_message') {
      const inFlight = { ...action, status: 'in_flight' };
      out.push(inFlight);
      next.push(inFlight);
      changed = true;
      continue;
    }
    const matches = snapshot?.rows.filter((row) => row.id === action.rowId) || [];
    const ready = snapshot && !snapshot.stale && snapshot.mac?.reporterOnline === true &&
      matches.length === 1 &&
      matches[0].source === 'agent-watch' &&
      matches[0].location === 'Mac (local)' &&
      matches[0].tool === action.tool &&
      matches[0].status === 'available';
    if (ready) {
      const inFlight = { ...action, status: 'in_flight' };
      out.push(inFlight);
      next.push(inFlight);
      changed = true;
    } else {
      next.push(action);
    }
  }
  if (changed) queue.replace(next);
  return out;
}

export function acknowledgeMacAction(id, { queue = defaultMacActionQueue } = {}) {
  const actionId = String(id || '');
  if (!actionId) return null;
  const pending = queue.getPending();
  const index = pending.findIndex((action) => action.id === actionId);
  if (index < 0) return null;
  const [acknowledged] = pending.splice(index, 1);
  queue.replace(pending);
  return acknowledged;
}

export function getPendingMacActions({ queue = defaultMacActionQueue } = {}) {
  return queue.getPending();
}

const SNAPSHOT_STATUS = new Map([
  ['working', 'working'],
  ['running', 'working'],
  ['busy', 'working'],
  ['available', 'available'],
  ['avail', 'available'],
  ['idle', 'available'],
  ['depleted', 'depleted'],
  ['down', 'down'],
  ['disconnected', 'down'],
  ['unreachable', 'down'],
  ['offline', 'down'],
  ['disabled', 'disabled'],
  ['unknown', 'unknown'],
  ['stale', 'stale'],
  ['error', 'error'],
  ['failed', 'error'],
]);

function snapshotText(value, max = 240) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function snapshotTimestamp(value) {
  if (value === null || value === undefined || value === '') return '';
  const numeric = Number(value);
  let timestamp = Number.NaN;
  if (Number.isFinite(numeric) && numeric >= 1_000_000_000) {
    timestamp = numeric >= 100_000_000_000 ? numeric : numeric * 1000;
  } else {
    timestamp = Date.parse(String(value));
  }
  return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString() : '';
}

export function snapshotStatus(raw) {
  return SNAPSHOT_STATUS.get(String(raw ?? '').trim().toLowerCase()) || 'idle';
}

/** The thread title a channel card embeds as `thread <title>` (not `thread state 3m`). */
export function snapshotThreadTitle(detail) {
  const m = String(detail || '').match(/\bthread (?!state\b)([^·]+)/i);
  return m ? snapshotText(m[1], 180) : '';
}

function snapshotAgentFor(row, agents) {
  const id = String(row?.id || '').toLowerCase();
  const short = id.slice(0, 8);
  const threadId = /^[0-9a-f]{8}-/.test(id);
  const tool = String(row?.tool || '').toLowerCase();
  const model = String(row?.model_name || row?.model || '').toLowerCase();
  return (Array.isArray(agents) ? agents : []).find((a) => {
    if (threadId && short && String(a?.agent || '').toLowerCase().includes(short)) return true;
    if (!tool || String(a?.tool || '').toLowerCase() !== tool) return false;
    if (model && String(a?.model_name || '').toLowerCase() === model) return true;
    return false;
  }) || null;
}

/**
 * The current task for one resource. Channel cards only carry prose, so this
 * reads the richer fields the same document already publishes: the thread
 * title in `detail`, the per-thread `agents[].now`, and the lane probes.
 * A blank task is honest; never a process command pretending to be work.
 */
export function snapshotTask(row, agents, lanes) {
  if (row?.task) return snapshotText(row.task, 180);
  const tool = String(row?.tool || '').toLowerCase();
  const title = snapshotThreadTitle(row?.detail);
  const agent = snapshotAgentFor(row, agents);
  const lane = (name) => (lanes && typeof lanes === 'object' ? lanes[name] || {} : {});

  if (tool === 'freebuff') {
    if (title) return title;
    const now = snapshotText(agent?.now, 180);
    if (now && now !== '-' && !/pm-wait\.py|not dispatched by tracker/i.test(now)) return now;
  }
  if (tool === 'cmd') {
    const m = String(agent?.last || '').match(/last assistant:\s*(.+)$/i);
    if (m) return snapshotText(m[1], 180);
  }
  if (tool === 'opencode/cline') {
    const moc = lane('mac_opencode');
    const active = snapshotText(moc.active_task || agent?.now, 180);
    // The Cline hub daemon is the process, not the task it is doing.
    if (active && /\.cline\b/i.test(active)) return 'Cline hub daemon';
    if (active && active !== '-') return active;
    const tail = snapshotText(moc.last_log_tail || agent?.last, 180);
    if (tail && tail !== '-' && !/\[exit\]/i.test(tail)) return tail;
  }
  if (tool === 'opencode') {
    const voc = lane('vps_opencode');
    if (voc.last_text) return snapshotText(voc.last_text, 180);
  }
  if (tool === 'colab' || tool === 'colab-gpu') {
    const now = snapshotText(agent?.now, 180);
    if (now && now !== '-') return now;
    const col = lane('colab');
    if (col.last_text) return snapshotText(col.last_text, 180);
  }
  if (tool === 'claude') {
    const last = snapshotText(agent?.last, 180);
    if (last && last !== '-') return last === 'app open' ? 'Outside reviewer (app open)' : last;
  }
  const now = snapshotText(agent?.now, 180);
  if (now && now !== '-') return now;
  if (title) return title;
  // Last resort: the card's first sentence is still the task it reports.
  return snapshotText(String(row?.detail || '').split(' · ')[0], 180);
}

/** Freebuff rows share the daily allowance: what is left and when it renews. */
export function snapshotAllowance(row, quota) {
  const tool = String(row?.tool || '').toLowerCase();
  if (tool !== 'freebuff') return { text: '—', renewAt: null, stale: false };
  const q = quota && typeof quota === 'object' ? quota : {};
  const weight = snapshotText(row?.weight || '', 12);
  const free = weight === '0×' || weight === '0x' || weight === '0';
  const remaining = q.remaining_h;
  const left = remaining === null || remaining === undefined
    ? 'unknown'
    : `${Number(remaining).toFixed(1).replace(/\.0$/, '')} h left`;
  return {
    text: free ? `${weight || '0×'} free` : `${weight ? `${weight} · ` : ''}${left}`,
    renewAt: q.resets_at || row?.resets_at || null,
    stale: Boolean(q.stale),
  };
}

/**
 * The M17/M17B Dispatch pipeline, in render order. Every row is one stage and
 * keeps its rollover items, so the Dispatcher tab can expand any stage instead
 * of dropping the reason a ticket sits there.
 */
export const PIPELINE_ROWS = [
  ['in_progress', 'In progress'],
  ['ready_to_dispatch', 'Ready to dispatch'],
  ['awaiting', 'Awaiting'],
  ['needs_frontier_review', 'Needs frontier review'],
  ['landing', 'Landing'],
  ['qa', 'QA / live'],
  ['blocked', 'Blocked'],
  ['done_24h', 'Done (24h)'],
  ['not_work', 'Not work'],
  ['exceptions', 'Exceptions'],
];

function pipelineItem(raw) {
  if (typeof raw === 'string') return { id: '', title: snapshotText(raw, 200), host: '', age: '', state: '', detail: '', next: '' };
  const it = raw && typeof raw === 'object' ? raw : {};
  return {
    id: snapshotText(it.id || it.key || it.issue || '', 80),
    title: snapshotText(it.title || it.summary || it.text || '', 200),
    host: snapshotText(it.host || it.machine || it.loc || '', 60),
    age: snapshotText(it.age || it.since || '', 40),
    state: snapshotText(it.state || it.status || '', 40),
    detail: snapshotText(it.detail || it.reason || it.why || '', 300),
    next: snapshotText(it.next || it.action || '', 200),
  };
}

function slotHolder(raw) {
  const h = raw && typeof raw === 'object' ? raw : {};
  return {
    session: snapshotText(h.session || h.sessionId || h.id || '', 120),
    seat: snapshotText(h.seat || h.agent || h.lane || '', 80),
    model: snapshotText(h.model || h.model_name || '', 120),
    issue: snapshotText(h.issue || h.ticket || h.card || '', 80),
    startedAt: snapshotTimestamp(h.startedAt || h.started_at || h.since),
  };
}

function builderSlotHost(raw, fallbackHost = '') {
  const h = raw && typeof raw === 'object' ? raw : {};
  const holders = (Array.isArray(h.holders) ? h.holders : (h.holder ? [h.holder] : []))
    .filter((x) => x && typeof x === 'object')
    .slice(0, 12)
    .map(slotHolder);
  return {
    host: snapshotText(h.host || h.name || fallbackHost, 40) || 'host',
    busy: Number(h.busy) || holders.length || 0,
    total: Number(h.total) || 0,
    holders,
  };
}

function normalizeBuilderSlots(raw) {
  if (!raw || typeof raw !== 'object') {
    const busy = typeof raw === 'string' ? Number(String(raw).split('/')[0]) || 0 : 0;
    const total = typeof raw === 'string' ? Number(String(raw).split('/')[1]) || 0 : 0;
    return { busy, total, hosts: [] };
  }
  const hostsRaw = Array.isArray(raw.hosts)
    ? raw.hosts
    : Object.entries(raw.hosts && typeof raw.hosts === 'object' ? raw.hosts : {}).map(([host, v]) => ({ host, ...(v && typeof v === 'object' ? v : {}) }));
  const hosts = hostsRaw.filter((h) => h && typeof h === 'object').slice(0, 8).map((h) => builderSlotHost(h));
  const busy = Number(raw.busy) || hosts.reduce((n, h) => n + h.busy, 0);
  const total = Number(raw.total) || hosts.reduce((n, h) => n + h.total, 0);
  return { busy, total, hosts };
}

/** Allowlisted M17/M17B pipeline: counts, rollover items and builder slots. */
export function normalizeDispatchPipeline(raw) {
  const d = raw && typeof raw === 'object' ? raw : null;
  if (!d) return null;
  const countsRaw = d.counts && typeof d.counts === 'object' ? d.counts : d;
  const itemsRaw = d.items && typeof d.items === 'object' ? d.items : {};
  const summary = PIPELINE_ROWS.map(([key, label]) => {
    const camel = key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    const listRaw = Array.isArray(itemsRaw[key]) ? itemsRaw[key] : (Array.isArray(itemsRaw[camel]) ? itemsRaw[camel] : []);
    const items = listRaw.slice(0, 30).map(pipelineItem).filter((it) => it.title || it.id);
    const rawCount = countsRaw[key] ?? countsRaw[camel];
    const count = Number(rawCount);
    return { key, label, count: Number.isFinite(count) ? count : items.length, items };
  });
  return {
    updated: snapshotText(d.updated || d.updatedAt || '', 80),
    busy: snapshotText(typeof d.busy === 'string' ? d.busy : '', 20),
    builderSlots: normalizeBuilderSlots(d.builder_slots ?? d.builderSlots ?? d.slots),
    summary,
  };
}

/** Free-agent allowance rows: tool, location, model, status, reset details. */
export function normalizeFreeAgents(raw) {
  return (Array.isArray(raw) ? raw : [])
    .filter((m) => m && typeof m === 'object')
    .slice(0, 20)
    .map((m) => ({
      tool: snapshotText(m.tool || '', 40),
      loc: snapshotText(m.loc || m.location || m.host || '', 80),
      model: snapshotText(m.model || m.model_name || '', 120),
      status: snapshotText(m.status || m.state || '', 40),
      sessions: Number(m.sessions) || 0,
      nextPing: snapshotTimestamp(m.next_ping ?? m.nextPing ?? m.resets_at),
      exhausted: Boolean(m.exhausted),
    }));
}

/**
 * Unified agent-priority/v1 document (sage-prototypes ~/.fleet/agent-priority.json)
 * carried inside the fleet-snapshot/v1 as `agent_priority`. Five fixed sections:
 * Recommended Next, Free Pool, Paid Subscriptions, PAYG and
 * Human-Only / Unclassified / Blocked. Allowlisted and capped here so a new
 * field on the producer never leaks through as a passthrough dump.
 */
export const AGENT_PRIORITY_SECTIONS = [
  { key: 'recommended_next', label: 'Recommended Next' },
  { key: 'free_pool', label: 'Free Pool' },
  { key: 'paid_subscriptions', label: 'Paid Subscriptions' },
  { key: 'payg', label: 'PAYG' },
  { key: 'empty_models', label: 'Empty / Stopped' },
  { key: 'human_only_unclassified_blocked', label: 'Human-Only / Unclassified / Blocked' },
];

export const AGENT_PRIORITY_TAGS = [
  { key: 'simple', label: 'Basic' },
  { key: 'no-vision', label: 'Normal' },
  { key: 'vision', label: 'Visual' },
  { key: 'review', label: 'Review' },
  { key: 'deep_debug', label: 'Deep Debug' },
];

function agentPrioritySchedule(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const interval = Number(s.interval_s ?? s.intervalS);
  const offsetRaw = s.offset_hours ?? s.offsetHours;
  const offset = offsetRaw == null || offsetRaw === '' ? NaN : Number(offsetRaw);
  const evidence = Array.isArray(s.evidence) ? s.evidence : [];
  return {
    kind: snapshotText(s.kind || 'unknown', 24),
    intervalS: Number.isFinite(interval) && interval > 0 ? interval : null,
    atUtc: snapshotText(s.at_utc || s.atUtc || '', 12),
    offsetHours: Number.isFinite(offset) ? offset : null,
    nextResetAt: snapshotText(s.next_reset_at || s.nextResetAt || '', 80),
    nextRefreshAt: snapshotText(s.next_refresh_at || s.nextRefreshAt || '', 80),
    confidence: snapshotText(s.confidence || 'none', 16),
    source: snapshotText(s.source || 'none', 60),
    evidence: evidence.slice(-20).map((row) => ({
      at: snapshotText(row?.at || '', 80),
      event: snapshotText(row?.event || '', 24),
      source: snapshotText(row?.source || '', 40),
      resetAt: snapshotText(row?.reset_at || '', 80),
      hint: snapshotText(row?.hint || '', 80),
    })),
  };
}

function agentPriorityRow(raw, extra = {}) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const spec = o.launch_spec && typeof o.launch_spec === 'object' ? o.launch_spec : {};
  const age = o.observed_age_s == null || o.observed_age_s === '' ? NaN : Number(o.observed_age_s);
  const score = o.score == null || o.score === '' ? NaN : Number(o.score);
  return {
    ...extra,
    tool: snapshotText(o.tool || '', 40),
    model: snapshotText(spec.model || o.model || '', 140),
    variant: snapshotText(o.variant || spec.variant || 'default', 40),
    family: snapshotText(o.family || '', 40),
    host: snapshotText(o.host || o.loc || '', 80),
    seat: snapshotText(o.seat || '', 80),
    poolId: snapshotText(o.pool_id || '', 60),
    tier: snapshotText(o.tier || '', 40),
    group: snapshotText(o.group || '', 60),
    score: Number.isFinite(score) ? score : null,
    badge: snapshotText(o.badge || '', 240),
    freshness: snapshotText(o.freshness || o.status || '', 40),
    capGap: Boolean(o.cap_gap),
    observedAt: snapshotText(o.observed_at || '', 80),
    observedAgeS: Number.isFinite(age) && age >= 0 ? age : null,
    reason: snapshotText(o.reason || '', 160),
    modelShort: snapshotText(o.model_short || o.modelShort || String(o.model || '').split('/').pop() || '', 140),
    workTier: snapshotText(o.work_tier || o.workTier || '', 40),
    supports: Array.isArray(o.supports) ? o.supports.slice(0, 8).map((x) => snapshotText(x, 24)) : [],
    tags: Array.isArray(o.tags) ? o.tags.slice(0, 8).map((x) => snapshotText(x, 24)) : [],
    defaultThinking: snapshotText(o.default_thinking || o.defaultThinking || 'default', 40),
    priority: o.priority == null || o.priority === '' || !Number.isFinite(Number(o.priority))
      ? null : Number(o.priority),
    vision: o.vision === true || o.vision === false ? o.vision : snapshotText(o.vision || 'unknown', 16),
    resetAt: snapshotText(o.reset_at || o.resetAt || '', 80),
    resetHint: snapshotText(o.reset_hint || o.resetHint || '', 80),
    remaining: Number.isFinite(Number(o.remaining)) ? Number(o.remaining) : null,
    remainingRaw: snapshotText(o.remaining_raw || o.remainingRaw || '', 80),
    remainingHours: Number.isFinite(Number(o.remaining_hours || o.remainingHours)) ? Number(o.remaining_hours || o.remainingHours) : null,
    statusReason: snapshotText(o.status_reason || o.statusReason || '', 400),
    lastError: snapshotText(o.last_error || o.lastError || '', 400),
    dispatchable: typeof o.dispatchable === 'boolean' ? o.dispatchable : undefined,
    nextCheckAt: snapshotText(o.next_check_at || o.nextCheckAt || '', 80),
    nextCheckReason: snapshotText(o.next_check_reason || o.nextCheckReason || '', 80),
    capabilityStatus: snapshotText(o.capability_status || o.capabilityStatus || '', 60),
    nextCapabilityProbeAt: snapshotText(o.next_capability_probe_at || o.nextCapabilityProbeAt || '', 80),
    flaggedAt: snapshotText(o.flagged_at || o.flaggedAt || '', 80),
    emptySinceAt: snapshotText(o.empty_since_at || o.emptySinceAt || o.flagged_at || '', 80),
    nextResetAt: snapshotText(o.next_reset_at || o.nextResetAt || '', 80),
    nextPingAt: snapshotText(o.next_ping_at || o.nextPingAt || '', 80),
    resetIntervalS: Number.isFinite(Number(o.reset_interval_s ?? o.resetIntervalS))
      && Number(o.reset_interval_s ?? o.resetIntervalS) > 0 ? Number(o.reset_interval_s ?? o.resetIntervalS) : null,
    schedule: agentPrioritySchedule(o.schedule),
    source: snapshotText(o.source || '', 40),
  };
}

function agentPriorityEmptyRow(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  return {
    tool: snapshotText(o.tool || '', 40),
    model: snapshotText(o.model || '', 140),
    host: snapshotText(o.host || o.loc || '', 80),
    poolId: snapshotText(o.pool_id || '', 60),
    status: snapshotText(o.status || o.reason || 'exhausted', 40),
    reason: snapshotText(o.reason || o.status || '', 120),
    resetAt: snapshotText(o.reset_at || '', 80),
    remainingRaw: snapshotText(o.remaining_raw || o.remainingRaw || '', 80),
    statusReason: snapshotText(o.status_reason || o.statusReason || '', 400),
    lastError: snapshotText(o.last_error || o.lastError || '', 400),
    observedAt: snapshotText(o.observed_at || '', 80),
    source: snapshotText(o.source || '', 30),
    nextCheckAt: snapshotText(o.next_check_at || o.nextCheckAt || '', 80),
    nextCheckReason: snapshotText(o.next_check_reason || o.nextCheckReason || '', 80),
    capabilityStatus: snapshotText(o.capability_status || o.capabilityStatus || '', 60),
    nextCapabilityProbeAt: snapshotText(o.next_capability_probe_at || o.nextCapabilityProbeAt || '', 80),
    flaggedAt: snapshotText(o.flagged_at || o.flaggedAt || '', 80),
    emptySinceAt: snapshotText(o.empty_since_at || o.emptySinceAt || o.flagged_at || '', 80),
    resetHint: snapshotText(o.reset_hint || o.resetHint || '', 80),
    nextResetAt: snapshotText(o.next_reset_at || o.nextResetAt || '', 80),
    nextPingAt: snapshotText(o.next_ping_at || o.nextPingAt || '', 80),
    schedule: agentPrioritySchedule(o.schedule),
  };
}

function agentPriorityGroupedRaw(raw) {
  const g = raw && typeof raw === 'object' ? raw : {};
  const poolId = snapshotText(g.pool_id || g.poolId || '', 60);
  const workTier = snapshotText(g.work_tier || g.workTier || '', 40);
  const rawModels = Array.isArray(g.models) ? g.models : [];
  const models = rawModels.slice(0, 80).map((r) => agentPriorityRow(r));
  const rawMembers = Array.isArray(g.member_models) ? g.member_models : (Array.isArray(g.memberModels) ? g.memberModels : []);
  const memberModels = rawMembers.slice(0, 40).map((r) => agentPriorityRow(r));
  const siblings = Array.isArray(g.siblings) ? g.siblings.slice(0, 40).map((x) => snapshotText(x, 140)) : [];
  const supports = Array.isArray(g.supports) ? g.supports.slice(0, 8).map((x) => snapshotText(x, 24)) : [];
  const groupKey = snapshotText(g.group_key || g.groupKey || (poolId && workTier ? `${poolId}:${workTier}` : ''), 100);
  const status = snapshotText(g.status || '', 40);
  const isEmpty = g.is_empty === true || g.isEmpty === true;
  const dispatchable = typeof g.dispatchable === 'boolean'
    ? g.dispatchable
    : (['available', 'fresh', 'ok'].includes(status.toLowerCase()) && !isEmpty);
  return {
    groupKey,
    poolId,
    workTier,
    tier: snapshotText(g.tier || '', 30),
    modelCount: Number.isFinite(Number(g.model_count ?? g.modelCount)) ? Number(g.model_count ?? g.modelCount) : rawModels.length,
    poolModelCount: Number.isFinite(Number(g.pool_model_count ?? g.poolModelCount)) ? Number(g.pool_model_count ?? g.poolModelCount) : models.length,
    supports,
    primaryModel: snapshotText(g.primary_model || g.primaryModel || '', 140),
    primaryModelShort: snapshotText(g.primary_model_short || g.primaryModelShort || '', 140),
    primaryTool: snapshotText(g.primary_tool || g.primaryTool || '', 40),
    primaryVariant: snapshotText(g.primary_variant || g.primaryVariant || 'default', 40),
    primaryHost: snapshotText(g.primary_host || g.primaryHost || '', 80),
    primarySeat: snapshotText(g.primary_seat || g.primarySeat || '', 80),
    siblings,
    memberModels,
    badge: snapshotText(g.badge || '', 240),
    costBadge: snapshotText(g.cost_badge || g.costBadge || g.badge || '', 240),
    status,
    freshness: snapshotText(g.freshness || '', 40),
    isEmpty,
    dispatchable,
    remaining: Number.isFinite(Number(g.remaining)) ? Number(g.remaining) : null,
    remainingRaw: snapshotText(g.remaining_raw || g.remainingRaw || '', 80),
    remainingHours: Number.isFinite(Number(g.remaining_hours || g.remainingHours)) ? Number(g.remaining_hours || g.remainingHours) : null,
    resetHint: snapshotText(g.reset_hint || g.resetHint || '', 80),
    statusReason: snapshotText(g.status_reason || g.statusReason || '', 400),
    lastError: snapshotText(g.last_error || g.lastError || '', 400),
    poolStatus: snapshotText(g.pool_status || g.poolStatus || '', 40),
    resetAt: snapshotText(g.reset_at || g.resetAt || '', 80),
    nextCheckAt: snapshotText(g.next_check_at || g.nextCheckAt || '', 80),
    nextCheckReason: snapshotText(g.next_check_reason || g.nextCheckReason || '', 80),
    capabilityStatus: snapshotText(g.capability_status || g.capabilityStatus || '', 60),
    nextCapabilityProbeAt: snapshotText(g.next_capability_probe_at || g.nextCapabilityProbeAt || '', 80),
    flaggedAt: snapshotText(g.flagged_at || g.flaggedAt || '', 80),
    emptySinceAt: snapshotText(g.empty_since_at || g.emptySinceAt || g.flagged_at || '', 80),
    nextResetAt: snapshotText(g.next_reset_at || g.nextResetAt || '', 80),
    nextPingAt: snapshotText(g.next_ping_at || g.nextPingAt || '', 80),
    resetIntervalS: Number.isFinite(Number(g.reset_interval_s ?? g.resetIntervalS))
      && Number(g.reset_interval_s ?? g.resetIntervalS) > 0 ? Number(g.reset_interval_s ?? g.resetIntervalS) : null,
    schedule: agentPrioritySchedule(g.schedule),
    quotaGroups: Array.isArray(g.quota_groups) ? g.quota_groups.slice(0, 8).map((q) => ({
      name: snapshotText(q?.name || '', 60),
      weeklyRemainingPct: Number.isFinite(Number(q?.weekly_remaining_pct)) ? Number(q.weekly_remaining_pct) : null,
      weeklyResetAt: snapshotText(q?.weekly_reset_at || '', 80),
      fiveHourRemainingPct: Number.isFinite(Number(q?.five_hour_remaining_pct)) ? Number(q.five_hour_remaining_pct) : null,
      fiveHourResetAt: snapshotText(q?.five_hour_reset_at || '', 80),
    })) : [],
    nextFallback: snapshotText(g.next_fallback || g.nextFallback || g.next_fallback_group || '', 100),
    models,
  };
}

/** Normalise `agent-priority/v1`; null when absent or not that schema. */
export function normalizeAgentPriority(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== 'agent-priority/v1') return null;
  const recRaw = raw.recommended_next && typeof raw.recommended_next === 'object' && !Array.isArray(raw.recommended_next)
    ? raw.recommended_next
    : {};
  const recommendedNext = Object.keys(recRaw).sort()
    .map((tag) => agentPriorityRow(recRaw[tag], { tag: snapshotText(tag, 40) }))
    .filter((r) => r.model || r.tool)
    .slice(0, 8);
  const byTagRaw = raw.by_tag && typeof raw.by_tag === 'object' && !Array.isArray(raw.by_tag) ? raw.by_tag : {};
  const byTag = {};
  for (const t of AGENT_PRIORITY_TAGS) {
    byTag[t.key] = (Array.isArray(byTagRaw[t.key]) ? byTagRaw[t.key] : [])
      .map((r) => agentPriorityRow(r))
      .filter((r) => r.model || r.tool)
      .slice(0, 10);
  }
  const groups = raw.groups && typeof raw.groups === 'object' ? raw.groups : {};
  const free = (Array.isArray(groups.free_pool) ? groups.free_pool : []).map((r) => agentPriorityRow(r)).filter((r) => r.model || r.tool);
  const paid = (Array.isArray(groups.paid_subscriptions) ? groups.paid_subscriptions : []).map((r) => agentPriorityRow(r)).filter((r) => r.model || r.tool);
  const payg = (Array.isArray(groups.payg) ? groups.payg : []).map((r) => agentPriorityRow(r)).filter((r) => r.model || r.tool);
  const refused = (Array.isArray(groups.human_only_unclassified_blocked) ? groups.human_only_unclassified_blocked
    : (Array.isArray(raw.refused) ? raw.refused : []))
    .map((r) => agentPriorityRow(r)).filter((r) => r.model || r.tool);
  const priorityList = (Array.isArray(raw.models) ? raw.models : [])
    .map((r) => agentPriorityRow(r))
    .filter((r) => r.model || r.tool)
    .slice(0, 30);
  const emptyRaw = Array.isArray(raw.empty_models)
    ? raw.empty_models
    : refused.filter((r) => /exhausted|stopped|unavailable|inactive|cap_exhausted|excluded_from_plan/i.test(r.reason));
  const emptyModels = emptyRaw
    .map((r) => agentPriorityEmptyRow(r))
    .filter((r) => r.model || r.tool)
    .slice(0, 40);
  const poolRows = raw.pools && typeof raw.pools === 'object' ? raw.pools : {};
  const pools = Object.keys(poolRows).sort().slice(0, 20).map((pid) => {
    const p = poolRows[pid] && typeof poolRows[pid] === 'object' ? poolRows[pid] : {};
    const press = Number(p.pressure);
    const wRaw = p.windows && typeof p.windows === 'object' ? p.windows : {};
    const windows = Object.keys(wRaw).sort().slice(0, 6).map((wn) => {
      const w = wRaw[wn] && typeof wRaw[wn] === 'object' ? wRaw[wn] : {};
      const used = Number(w.used_usd);
      const cap = w.cap_usd == null ? null : Number(w.cap_usd);
      const usedPctRaw = w.used_pct ?? w.usedPct;
      const usedPct = usedPctRaw == null ? NaN : Number(usedPctRaw);
      const remainingPctRaw = w.remaining_pct ?? w.remainingPct;
      const usedPtRaw = w.used_pt ?? w.usedPt;
      const capPtRaw = w.cap_pt ?? w.capPt;
      const usedPt = usedPtRaw == null || usedPtRaw === '' ? NaN : Number(usedPtRaw);
      const capPt = capPtRaw == null || capPtRaw === '' ? NaN : Number(capPtRaw);
      let remainingPct = remainingPctRaw == null || remainingPctRaw === '' ? null : Number(remainingPctRaw);
      if (!Number.isFinite(remainingPct)) {
        if (Number.isFinite(usedPct)) remainingPct = 100 - usedPct;
        else if (cap > 0 && Number.isFinite(used)) remainingPct = (1 - used / cap) * 100;
        else if (capPt > 0 && Number.isFinite(usedPt)) remainingPct = (1 - usedPt / capPt) * 100;
      }
      if (Number.isFinite(remainingPct)) remainingPct = Math.max(0, Math.min(100, Math.round(remainingPct)));
      return {
        name: snapshotText(wn, 20),
        usedUsd: Number.isFinite(used) ? used : 0,
        capUsd: cap !== null && Number.isFinite(cap) && cap > 0 ? cap : null,
        usedPct: Number.isFinite(usedPct) ? usedPct : null,
        remainingPct: Number.isFinite(remainingPct) ? remainingPct : null,
        usedPt: Number.isFinite(usedPt) ? usedPt : null,
        capPt: Number.isFinite(capPt) ? capPt : null,
        anchor: snapshotText(w.anchor || '', 24),
        source: snapshotText(w.source || '', 30),
        resetAt: snapshotText(w.reset_at || '', 80),
      };
    });
    return {
      poolId: snapshotText(pid, 40),
      tier: snapshotText(p.tier || '', 30),
      status: snapshotText(p.status || '', 40),
      subscriptionStatus: snapshotText(p.subscription_status || '', 40),
      freshness: snapshotText(p.freshness || '', 30),
      probeCapability: snapshotText(p.probe_capability || '', 30),
      capGap: Boolean(p.cap_gap),
      pressure: Number.isFinite(press) ? press : null,
      tightestWindow: snapshotText(p.tightest_window || '', 20),
      bindingWindow: snapshotText(p.binding_window || p.bindingWindow || '', 20),
      bindingResetAt: snapshotText(p.binding_reset_at || p.bindingResetAt || '', 80),
      remainingPct: (() => {
        const raw = p.remaining_pct ?? p.remainingPct;
        return raw == null || raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw);
      })(),
      concurrency: Number.isFinite(Number(p.concurrency)) ? Number(p.concurrency) : null,
      observedAt: snapshotText(p.observed_at || '', 80),
      resetAt: snapshotText(p.reset_at || '', 80),
      resetHint: snapshotText(p.reset_hint || '', 80),
      remaining: Number.isFinite(Number(p.remaining)) ? Number(p.remaining) : null,
      remainingRaw: snapshotText(p.remaining_raw || '', 80),
      remainingHours: Number.isFinite(Number(p.remaining_hours)) ? Number(p.remaining_hours) : null,
      statusReason: snapshotText(p.status_reason || '', 400),
      lastError: snapshotText(p.last_error || '', 400),
      dispatchable: typeof p.dispatchable === 'boolean' ? p.dispatchable : undefined,
      nextCheckAt: snapshotText(p.next_check_at || '', 80),
      nextCheckReason: snapshotText(p.next_check_reason || '', 80),
      capabilityStatus: snapshotText(p.capability_status || '', 60),
      nextCapabilityProbeAt: snapshotText(p.next_capability_probe_at || '', 80),
      flaggedAt: snapshotText(p.flagged_at || '', 80),
      emptySinceAt: snapshotText(p.empty_since_at || p.emptySinceAt || p.flagged_at || '', 80),
      nextResetAt: snapshotText(p.next_reset_at || p.nextResetAt || '', 80),
      nextPingAt: snapshotText(p.next_ping_at || p.nextPingAt || '', 80),
      resetIntervalS: Number.isFinite(Number(p.reset_interval_s ?? p.resetIntervalS))
        && Number(p.reset_interval_s ?? p.resetIntervalS) > 0 ? Number(p.reset_interval_s ?? p.resetIntervalS) : null,
      schedule: agentPrioritySchedule(p.schedule),
      lastUsedAt: snapshotText(p.last_used_at || '', 80),
      quotaGroups: Array.isArray(p.quota_groups) ? p.quota_groups.slice(0, 8).map((q) => ({
        name: snapshotText(q?.name || '', 60),
        weeklyRemainingPct: Number.isFinite(Number(q?.weekly_remaining_pct)) ? Number(q.weekly_remaining_pct) : null,
        weeklyResetAt: snapshotText(q?.weekly_reset_at || '', 80),
        fiveHourRemainingPct: Number.isFinite(Number(q?.five_hour_remaining_pct)) ? Number(q.five_hour_remaining_pct) : null,
        fiveHourResetAt: snapshotText(q?.five_hour_reset_at || '', 80),
      })) : [],
      hosts: p.hosts && typeof p.hosts === 'object' && !Array.isArray(p.hosts)
        ? Object.fromEntries(Object.keys(p.hosts).slice(0, 8).map((host) => {
            const hr = p.hosts[host] && typeof p.hosts[host] === 'object' ? p.hosts[host] : {};
            return [snapshotText(host, 40), {
              status: snapshotText(hr.status || 'unknown', 40),
              observedAt: snapshotText(hr.observed_at || hr.observedAt || '', 80),
              source: snapshotText(hr.source || '', 40),
            }];
          })) : {},
      windows,
    };
  });
  const groupedRaw = Array.isArray(raw.grouped_priority) ? raw.grouped_priority
    : (Array.isArray(raw.groupedPriority) ? raw.groupedPriority : []);
  const groupedPriority = groupedRaw.slice(0, 80)
    .map((g) => agentPriorityGroupedRaw(g))
    .filter((g) => g.groupKey || g.poolId);
  const generatedAt = Number(raw.generated_at);
  const generatedAtIso = snapshotText(
    raw.generated_at_iso || (Number.isFinite(generatedAt) ? new Date(generatedAt * 1000).toISOString() : ''),
    80,
  );
  const mdRaw = raw.model_discovery && typeof raw.model_discovery === 'object' ? raw.model_discovery : {};
  const modelDiscovery = {
    generatedAt: snapshotText(mdRaw.generated_at || '', 80),
    nextCheckAt: snapshotText(mdRaw.next_check_at || '', 80),
    newModels: Array.isArray(mdRaw.new_models) ? mdRaw.new_models.slice(0, 40).map((m) => ({
      tool: snapshotText(m?.tool || '', 40),
      poolId: snapshotText(m?.pool_id || '', 60),
      model: snapshotText(m?.model || '', 140),
      modelShort: snapshotText(m?.model_short || m?.modelShort || '', 140),
      source: snapshotText(m?.source || '', 40),
      firstSeen: snapshotText(m?.first_seen || m?.firstSeen || '', 80),
      lastSeen: snapshotText(m?.last_seen || m?.lastSeen || '', 80),
    })).filter((m) => m.model || m.modelShort) : [],
  };
  return {
    available: true,
    schema: 'agent-priority/v1',
    generatedAt: Number.isFinite(generatedAt) ? generatedAt : null,
    generatedAtIso,
    lastAllowanceCheckAt: snapshotText(raw.last_allowance_check_at || raw.lastAllowanceCheckAt || '', 80),
    recommendedNext,
    byTag,
    priorityList,
    groupedPriority,
    emptyModels,
    modelDiscovery,
    sections: {
      free_pool: free.slice(0, 25),
      paid_subscriptions: paid.slice(0, 25),
      payg: payg.slice(0, 25),
      empty_models: emptyModels,
      human_only_unclassified_blocked: refused.slice(0, 15),
    },
    counts: {
      recommended_next: recommendedNext.length,
      free_pool: free.length,
      paid_subscriptions: paid.length,
      payg: payg.length,
      empty_models: emptyModels.length,
      priority_list: priorityList.length,
      grouped_priority: groupedPriority.length,
      human_only_unclassified_blocked: refused.length,
    },
    pools,
  };
}

/**
 * Dispatcher section (`agents[]`/`lanes`/`finished`/`fleetd_alerts` in the
 * Mac dashboard status.json). The reporter already pushes the whole
 * status.json; the Fleet rows only consumed `agents`/`lanes` as lookup
 * tables for tasks, so the dispatcher threads themselves never reached the
 * page. Allowlisted + capped here: a new dashboard field shows up only
 * once it is picked below, never as a passthrough dump.
 */
export function normalizeDispatcher(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const agents = (Array.isArray(p.agents) ? p.agents : [])
    .filter((a) => a && typeof a === 'object')
    .slice(0, 25)
    .map((a) => ({
      group: snapshotText(a.group || '', 60),
      agent: snapshotText(a.agent || '', 120),
      thread: snapshotText(a.thread || '', 200),
      tool: snapshotText(a.tool || '', 60),
      model: snapshotText(a.model_name || a.model || '', 120),
      state: snapshotText(a.state || '', 40),
      age: snapshotText(a.age || '', 40),
      now: snapshotText(a.now || '', 300),
      round: snapshotText(a.round || '', 40),
      next: snapshotText(a.next || '', 60),
      nextRound: snapshotText(a.next_round || '', 40),
      queued: Number(a.queued) || 0,
      last: snapshotText(a.last || '', 300),
    }));
  // Live dashboards publish lanes as a list; older fixtures as a name→probe
  // map (active_task / last_log_tail). Both normalise to the same rows.
  const laneList = Array.isArray(p.lanes)
    ? p.lanes
    : Object.entries(p.lanes && typeof p.lanes === 'object' ? p.lanes : {})
      .map(([id, v]) => ({ id, ...(v && typeof v === 'object' ? v : {}) }));
  const lanes = laneList
    .filter((l) => l && typeof l === 'object')
    .slice(0, 10)
    .map((l) => ({
      id: snapshotText(l.id || l.name || '', 80),
      name: snapshotText(l.name || l.id || '', 120),
      tool: snapshotText(l.tool || '', 60),
      role: snapshotText(l.role || '', 40),
      enabled: l.enabled !== false,
      state: snapshotText(l.state || '', 40),
      channel: snapshotText(l.channel || '', 80),
      detail: snapshotText(l.detail || '', 300),
      source: snapshotText(l.source || '', 60),
      age: snapshotText(l.age || '', 40),
      host: snapshotText(l.host || '', 180),
      worktree: snapshotText(l.worktree || '', 180),
      note: snapshotText(l.note || '', 200),
      alertKey: snapshotText(l.alert_key || '', 80),
      activeTask: snapshotText(l.active_task || '', 300),
      logTail: snapshotText(l.last_log_tail || '', 300),
    }));
  const finished = (Array.isArray(p.finished) ? p.finished : [])
    .slice(0, 12)
    .map((f) => (typeof f === 'string'
      ? snapshotText(f, 240)
      : snapshotText(f?.title || f?.text || f?.agent || '', 240)))
    .filter(Boolean);
  const alerts = (Array.isArray(p.fleetd_alerts) ? p.fleetd_alerts : [])
    .slice(0, 12)
    .map((w) => snapshotText(typeof w === 'string' ? w : w?.detail || w?.text || '', 240))
    .filter(Boolean);
  const dispatchRaw = p.dispatch && typeof p.dispatch === 'object'
    ? p.dispatch
    : (p.pipeline && typeof p.pipeline === 'object' ? p.pipeline : null);
  return {
    updated: snapshotText(p.updated || '', 80),
    agents,
    lanes,
    finished,
    alerts,
    pipeline: normalizeDispatchPipeline(dispatchRaw),
    freeAgents: normalizeFreeAgents(dispatchRaw?.free_agents ?? dispatchRaw?.freeAgents ?? p.free_agents ?? p.freeAgents),
  };
}

function snapshotLogLines(lines) {
  return (Array.isArray(lines) ? lines : [])
    .slice(-25)
    .map((l) => String(l ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').slice(0, 220));
}

/**
 * Agent-watch section. The rich watcher state (`state.json` machines /
 * sessions / remote sessions / blocked / reaper) lives only on the Mac, so
 * the reporter collects an allowlisted subset each push and rides it here
 * as `payload.agentwatch`; `watcher` is the thin block fleet-status.py
 * already publishes. Everything is re-picked and capped at this border —
 * the reporter is a convenience, not a trust boundary.
 */
export function normalizeAgentWatch(raw, watcherRaw, { now = Date.now() } = {}) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const w = watcherRaw && typeof watcherRaw === 'object' ? watcherRaw : {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const optNum = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const optText = (v, max = 160) => (v === null || v === undefined ? '' : snapshotText(v, max));
  const psiLine = (d) => (d && typeof d === 'object' ? {
    avg10: optNum(d.avg10), avg60: optNum(d.avg60), avg300: optNum(d.avg300), total: optNum(d.total),
  } : null);
  const sanitizePressure = (p) => {
    if (!p || typeof p !== 'object') return null;
    const out = {};
    for (const key of ['cpu', 'memory', 'io']) {
      const row = p[key];
      if (row && typeof row === 'object') out[key] = { some: psiLine(row.some), full: psiLine(row.full) };
    }
    return Object.keys(out).length ? out : null;
  };
  const sanitizeSwap = (s) => (s && typeof s === 'object' ? {
    totalMb: optNum(s.totalMb ?? s.total_mb), usedMb: optNum(s.usedMb ?? s.used_mb),
    freeMb: optNum(s.freeMb ?? s.free_mb), usagePct: optNum(s.usagePct ?? s.usage_pct),
    pswpinTotal: optNum(s.pswpinTotal ?? s.pswpin_total), pswpoutTotal: optNum(s.pswpoutTotal ?? s.pswpout_total),
    siMbPerSec: optNum(s.siMbPerSec ?? s.si_mb_per_sec), soMbPerSec: optNum(s.soMbPerSec ?? s.so_mb_per_sec),
    sampleSec: optNum(s.sampleSec ?? s.sample_sec),
  } : null);
  const machines = (Array.isArray(a.machines) ? a.machines : [])
    .filter((m) => m && typeof m === 'object')
    .slice(0, 6)
    .map((m) => {
      const br = m.cpuBreakdown ?? m.cpu_breakdown;
      const topo = m.cpuTopology ?? m.cpu_topology;
      const th = m.thermals && typeof m.thermals === 'object' ? m.thermals : null;
      const pa = m.pressure ?? m.psiDetailed;
      const power = m.power && typeof m.power === 'object' ? m.power : null;
      const ig = m.igpu && typeof m.igpu === 'object' ? m.igpu : null;
      const sc = m.screen && typeof m.screen === 'object' ? m.screen : null;
      const gp = m.gpu && typeof m.gpu === 'object' ? m.gpu : null;
      return {
        name: snapshotText(m.name || '', 80),
        ok: Boolean(m.ok),
        cpuPct: num(m.cpuPct),
        load15: num(m.load15),
        load1: optNum(m.load1),
        load5: optNum(m.load5),
        cores: num(m.cores),
        logicalCores: optNum(m.logicalCores ?? m.logical_cores),
        physicalCores: optNum(m.physicalCores ?? m.physical_cores),
        cpuModel: optText(m.cpuModel ?? m.cpu_model, 100),
        cpuSampleSec: optNum(m.cpuSampleSec ?? m.cpu_sample_sec),
        cpuBreakdown: br && typeof br === 'object' ? {
          totalPct: optNum(br.totalPct), userPct: optNum(br.userPct), systemPct: optNum(br.systemPct),
          iowaitPct: optNum(br.iowaitPct), idlePct: optNum(br.idlePct), stealPct: optNum(br.stealPct),
          irqPct: optNum(br.irqPct), softirqPct: optNum(br.softirqPct),
          busyInclIowaitPct: optNum(br.busyInclIowaitPct),
          iowaitIncludedInTotal: br.iowaitIncludedInTotal === undefined ? null : Boolean(br.iowaitIncludedInTotal),
          sampleSec: optNum(br.sampleSec), convention: optText(br.convention, 180),
        } : null,
        cpuTopology: topo && typeof topo === 'object' ? {
          model: optText(topo.model, 100), logicalCores: optNum(topo.logicalCores), physicalCores: optNum(topo.physicalCores),
          hybrid: Boolean(topo.hybrid), pCores: optNum(topo.pCores), eCores: optNum(topo.eCores),
          baseMhz: optNum(topo.baseMhz), boostMhz: optNum(topo.boostMhz),
          cores: (Array.isArray(topo.cores) ? topo.cores : []).slice(0, 64).map((c) => ({
            coreIndex: optNum(c.coreIndex), coreId: optNum(c.coreId), type: optText(c.type, 12),
            cpus: (Array.isArray(c.cpus) ? c.cpus : []).slice(0, 16).map(Number).filter(Number.isFinite),
            pct: optNum(c.pct), avgPct: optNum(c.avgPct), currentMhz: optNum(c.currentMhz),
            maxMhz: optNum(c.maxMhz), baseMhz: optNum(c.baseMhz),
            cpuDetails: (Array.isArray(c.cpuDetails) ? c.cpuDetails : []).slice(0, 16).map((d) => ({
              cpu: optNum(d.cpu), pct: optNum(d.pct), currentMhz: optNum(d.currentMhz),
            })),
          })),
        } : null,
        topProcesses: (Array.isArray(m.topProcesses ?? m.top_processes) ? (m.topProcesses ?? m.top_processes) : [])
          .filter((p) => p && typeof p === 'object').slice(0, 10).map((p) => ({
            pid: optNum(p.pid), name: optText(p.name, 80), command: optText(p.command, 200),
            cpuPct: optNum(p.cpuPct ?? p.cpu_pct), boxPct: optNum(p.boxPct ?? p.box_pct),
            memPct: optNum(p.memPct ?? p.mem_pct), rssMb: optNum(p.rssMb ?? p.rss_mb),
            state: optText(p.state, 8), stateLabel: optText(p.stateLabel ?? p.state_label, 40),
          })),
        memTotalMb: num(m.memTotalMb),
        memUsedMb: num(m.memUsedMb),
        memAvailableMb: optNum(m.memAvailableMb ?? m.mem_available_mb),
        memUsedPct: optNum(m.memUsedPct ?? m.mem_used_pct),
        swapUsedMb: num(m.swapUsedMb),
        swapTotalMb: num(m.swapTotalMb),
        swap: sanitizeSwap(m.swap),
        siMbPerSec: optNum(m.siMbPerSec ?? m.si_mb_per_sec),
        soMbPerSec: optNum(m.soMbPerSec ?? m.so_mb_per_sec),
        pressure: sanitizePressure(pa),
        diskPct: num(m.diskPct),
        diskTotalMb: optNum(m.diskTotalMb ?? m.disk_total_mb),
        diskUsedMb: optNum(m.diskUsedMb ?? m.disk_used_mb),
        diskAvailableMb: optNum(m.diskAvailableMb ?? m.disk_available_mb),
        diskReservedMb: optNum(m.diskReservedMb ?? m.disk_reserved_mb),
        diskFreeGb: optNum(m.diskFreeGb ?? m.disk_free_gb),
        uptimeSec: optNum(m.uptimeSec ?? m.uptime_sec),
        cpuPackagePowerW: optNum(m.cpuPackagePowerW ?? m.cpu_package_power_w),
        power: power ? {
          cpuPackagePowerW: optNum(power.cpuPackagePowerW), available: Boolean(power.available),
          source: optText(power.source, 40), reason: optText(power.reason, 160),
        } : null,
        igpu: ig ? {
          present: Boolean(ig.present), driver: optText(ig.driver, 30), currentMhz: optNum(ig.currentMhz),
          activeMhz: optNum(ig.activeMhz), maxMhz: optNum(ig.maxMhz), minMhz: optNum(ig.minMhz),
          busyPct: optNum(ig.busyPct), rc6ResidencyMs: optNum(ig.rc6ResidencyMs),
          rc6Enabled: ig.rc6Enabled === undefined ? null : Boolean(ig.rc6Enabled),
          utilizationNote: optText(ig.utilizationNote, 160),
        } : null,
        stallMem: num(m.stallMem ?? m.stall_mem ?? m.mem_stall),
        stallIo: num(m.stallIo ?? m.stall_io ?? m.io_stall),
        psi: optNum(m.psi), psiIo: optNum(m.psi_io ?? m.psiIo),
        battery: m.battery && typeof m.battery === 'object' ? {
          capacity: m.battery.capacity != null ? num(m.battery.capacity) : null,
          capacityPct: optNum(m.battery.capacityPct ?? m.battery.capacity_pct),
          status: snapshotText(m.battery.status || '', 30),
          capPct: m.battery.capPct != null ? num(m.battery.capPct) : (m.battery.cap_pct != null ? num(m.battery.cap_pct) : null),
          chargeLimitPct: optNum(m.battery.chargeLimitPct ?? m.battery.charge_limit_pct ?? m.battery.capPct),
          healthPct: optNum(m.battery.healthPct ?? m.battery.health_pct),
          wearPct: m.battery.wearPct != null ? num(m.battery.wearPct) : (m.battery.wear_pct != null ? num(m.battery.wear_pct) : null),
          energyNowWh: optNum(m.battery.energyNowWh ?? m.battery.energy_now_wh),
          energyFullWh: optNum(m.battery.energyFullWh ?? m.battery.energy_full_wh),
          energyDesignWh: optNum(m.battery.energyDesignWh ?? m.battery.energy_design_wh),
          voltageV: optNum(m.battery.voltageV), currentA: optNum(m.battery.currentA),
          batteryPowerW: optNum(m.battery.batteryPowerW),
          tempC: m.battery.tempC != null ? num(m.battery.tempC) : (m.battery.temp_c != null ? num(m.battery.temp_c) : null),
          acOnline: m.battery.acOnline !== undefined ? Boolean(m.battery.acOnline) : (m.battery.ac_online !== undefined ? Boolean(m.battery.ac_online) : null),
        } : null,
        smart: m.smart && typeof m.smart === 'object' ? {
          percentageUsed: m.smart.percentageUsed != null ? num(m.smart.percentageUsed) : (m.smart.percentage_used != null ? num(m.smart.percentage_used) : null),
          mediaErrors: m.smart.mediaErrors != null ? num(m.smart.mediaErrors) : (m.smart.media_errors != null ? num(m.smart.media_errors) : null),
          criticalWarning: optNum(m.smart.criticalWarning ?? m.smart.critical_warning),
          tempC: m.smart.tempC != null ? num(m.smart.tempC) : (m.smart.temp_c != null ? num(m.smart.temp_c) : null),
          tempLabel: optText(m.smart.tempLabel, 24),
          powerOnHours: optNum(m.smart.powerOnHours ?? m.smart.power_on_hours),
        } : null,
        thermals: th ? {
          cpuTempC: th.cpuTempC != null ? num(th.cpuTempC) : (th.cpu_temp_c != null ? num(th.cpu_temp_c) : null),
          fanRpm: th.fanRpm != null ? num(th.fanRpm) : (th.fan_rpm != null ? num(th.fan_rpm) : null),
          fanStatus: optText(th.fanStatus, 24),
          nvmeTempC: optNum(th.nvmeTempC), nvmeCompositeTempC: optNum(th.nvmeCompositeTempC),
          nvmeSensorTempC: optNum(th.nvmeSensorTempC), nvmeSmartTempC: optNum(th.nvmeSmartTempC),
          tgpuC: optNum(th.tgpuC), tgpuSuspended: Boolean(th.tgpuSuspended),
          tcpuC: optNum(th.tcpuC), x86PkgTempC: optNum(th.x86PkgTempC),
          fans: (Array.isArray(th.fans) ? th.fans : []).slice(0, 16).map((f) => ({
            id: optText(f.id, 20), name: optText(f.name, 20), label: optText(f.label, 60),
            rpm: optNum(f.rpm), maxRpm: optNum(f.maxRpm), minRpm: optNum(f.minRpm),
            pct: optNum(f.pct), pwm: optNum(f.pwm), pwmPct: optNum(f.pwmPct),
            controlMode: optText(f.controlMode, 16), status: optText(f.status, 20),
            hwmon: optText(f.hwmon, 30),
          })),
          primaryTemps: (Array.isArray(th.primaryTemps) ? th.primaryTemps : []).slice(0, 24).map((z) => ({
            id: optText(z.id, 40), label: optText(z.label, 80), tempC: optNum(z.tempC),
            source: optText(z.source, 50), category: optText(z.category, 30),
          })),
          zoneDetails: (Array.isArray(th.zoneDetails) ? th.zoneDetails : []).slice(0, 32).map((z) => ({
            id: optText(z.id, 30), type: optText(z.type, 50), label: optText(z.label, 80),
            tempC: optNum(z.tempC), category: optText(z.category, 30),
            virtual: Boolean(z.virtual), display: Boolean(z.display), note: optText(z.note, 120),
          })),
          zones: th.zones && typeof th.zones === 'object'
            ? Object.fromEntries(Object.entries(th.zones).slice(0, 32).map(([k, v]) => [snapshotText(k, 60), optNum(v)])) : null,
          throttle: th.throttle && typeof th.throttle === 'object' ? (() => {
            const t = th.throttle;
            const deltas = t.deltas && typeof t.deltas === 'object' ? {} : null;
            if (deltas) for (const w of ['1m', '5m', '1h']) {
              const d = t.deltas[w];
              if (d && typeof d === 'object') deltas[w] = {
                covered: Boolean(d.covered),
                core_throttle_count: optNum(d.core_throttle_count), core_throttle_max_time_ms: optNum(d.core_throttle_max_time_ms),
                package_throttle_count: optNum(d.package_throttle_count), package_throttle_max_time_ms: optNum(d.package_throttle_max_time_ms),
              };
            }
            return {
              core_throttle_count: optNum(t.core_throttle_count), core_throttle_max_time_ms: optNum(t.core_throttle_max_time_ms),
              core_throttle_total_time_ms: optNum(t.core_throttle_total_time_ms),
              package_throttle_count: optNum(t.package_throttle_count), package_throttle_max_time_ms: optNum(t.package_throttle_max_time_ms),
              package_throttle_total_time_ms: optNum(t.package_throttle_total_time_ms),
              source: optText(t.source, 60), deltas,
            };
          })() : null,
        } : null,
        screen: sc ? {
          brightnessPct: optNum(sc.brightnessPct), blPower: optNum(sc.blPower), dpms: optText(sc.dpms, 20),
          powerState: optText(sc.powerState, 20), blPowerLabel: optText(sc.blPowerLabel, 40),
          backlightOn: sc.backlightOn === undefined ? null : Boolean(sc.backlightOn),
          connectorDpms: optText(sc.connectorDpms, 20), stateLabel: optText(sc.stateLabel, 120),
        } : null,
        gpu: gp ? {
          present: gp.present === undefined ? null : Boolean(gp.present),
          t600Driver: optText(gp.t600Driver, 40), t600PowerState: optText(gp.t600PowerState, 30),
          t600RuntimeStatus: optText(gp.t600RuntimeStatus, 30),
          t600Suspended: gp.t600Suspended === undefined ? null : Boolean(gp.t600Suspended),
          t600WakeDay: optText(gp.t600WakeDay, 20), t600WakesToday: optNum(gp.t600WakesToday),
        } : null,
        collectedAt: snapshotTimestamp(m.collectedAt || m.collected_at || m.checkedAt),
        pollIntervalSec: optNum(m.pollIntervalSec ?? m.poll_interval_sec),
        staleAfterSec: optNum(m.staleAfterSec ?? m.stale_after_sec),
        checkedAt: snapshotTimestamp(m.checkedAt),
      };
    });
  const services = (Array.isArray(a.services) ? a.services : [])
    .filter((sv) => sv && typeof sv === 'object')
    .slice(0, 60)
    .map((sv) => {
      const sid = snapshotText(sv.id || '', 80);
      const detail = snapshotText(sv.detail || '', 160);
      const label = snapshotText(sv.label || sv.id || '', 80);
      const legacyNovnc = /^novnc$/i.test(sid) || /novnc\.service/i.test(detail)
        || (/remote desktop/i.test(label) && /novnc/i.test(String(sid) + ' ' + detail));
      return {
        id: legacyNovnc ? 'kasmvnc' : sid,
        label: snapshotText(legacyNovnc ? (label || 'Remote Desktop') : label, 80),
        category: snapshotText(sv.category || 'other', 40),
        host: snapshotText(sv.host || '', 40),
        state: snapshotText(sv.state || 'unknown', 24),
        detail: legacyNovnc ? 'kasmvnc.service' : detail,
        url: snapshotText(sv.url || '', 200),
        checkedAt: snapshotTimestamp(sv.checkedAt || sv.checked_at),
      };
    });
  const sessions = (Array.isArray(a.sessions) ? a.sessions : [])
    .filter((s) => s && typeof s === 'object')
    .slice(0, 40)
    .map((s) => ({
      tool: snapshotText(s.tool || '', 40),
      id: snapshotText(s.id || '', 120),
      title: snapshotText(s.title || '', 200),
      model: snapshotText(s.model || '', 120),
      busy: Boolean(s.busy),
      lastActivity: snapshotTimestamp(s.lastActivity),
      branch: snapshotText(s.branch || '', 200),
      project: snapshotText(s.project || '', 120),
      why: snapshotText(s.why || '', 300),
      ticket: snapshotText(s.ticket || '', 60),
    }));
  const remoteSessions = (Array.isArray(a.remoteSessions) ? a.remoteSessions : [])
    .filter((s) => s && typeof s === 'object')
    .slice(0, 30)
    .map((s) => ({
      tool: snapshotText(s.tool || '', 40),
      id: snapshotText(s.id || '', 120),
      title: snapshotText(s.title || '', 200),
      model: snapshotText(s.model || '', 120),
      busy: Boolean(s.busy),
      host: snapshotText(s.host || '', 80),
      where: snapshotText(s.where || '', 80),
      lastActivity: snapshotTimestamp(s.lastActivity),
      branch: snapshotText(s.branch || '', 200),
      project: snapshotText(s.project || '', 120),
      why: snapshotText(s.why || '', 300),
      ticket: snapshotText(s.ticket || '', 60),
    }));
  const watches = (Array.isArray(a.watches) ? a.watches : [])
    .filter((w) => w && typeof w === 'object').slice(0, 40)
    .map((w) => {
      const target = w.target && typeof w.target === 'object' ? w.target : {};
      return {
        id: snapshotText(w.id || '', 120),
        target: {
          host: snapshotText(target.host || w.host || '', 40),
          tool: snapshotText(target.tool || w.tool || '', 40),
          sessionId: snapshotText(target.sessionId || w.sessionId || w.session || '', 120),
          lane: snapshotText(target.lane || w.lane || '', 120),
          ticket: snapshotText(target.ticket || w.ticket || w.number || '', 60),
        },
        state: snapshotText(w.state || 'watching', 40),
        remindersUsed: num(w.remindersUsed ?? w.reminders_used),
        reminderLimit: num(w.reminderLimit ?? w.reminder_limit),
      };
    });
  const refreshRaw = a.refreshIntervalSec ?? a.refresh_interval_s;
  const refreshNumber = Number(refreshRaw);
  const refreshIntervalSec = Number.isInteger(refreshNumber) && refreshNumber >= 15 && refreshNumber <= 300
    ? refreshNumber : null;
  const machineAlerts = {};
  if (a.machineAlerts && typeof a.machineAlerts === 'object') {
    for (const [name, details] of Object.entries(a.machineAlerts).slice(0, 8)) {
      const list = (Array.isArray(details) ? details : [])
        .map((d) => snapshotText(d, 200)).filter(Boolean).slice(0, 3);
      if (list.length) machineAlerts[snapshotText(name, 80)] = list;
    }
  }
  const dash = a.dashboard && typeof a.dashboard === 'object' ? a.dashboard : {};
  const counts = (v) => {
    const out = {};
    if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v).slice(0, 16)) out[snapshotText(k, 40)] = num(val);
    }
    return out;
  };
  const blockedRaw = a.blocked && typeof a.blocked === 'object' ? a.blocked : {};
  const reaperRaw = a.reaper && typeof a.reaper === 'object' ? a.reaper : {};
  const lastRunMs = snapshotTimestamp(a.lastRun) ? Date.parse(snapshotTimestamp(a.lastRun)) : 0;
  const logsRaw = a.logs && typeof a.logs === 'object' ? a.logs : {};
  const blockedItems = (Array.isArray(blockedRaw.items) ? blockedRaw.items : [])
    .filter((b) => b && typeof b === 'object').slice(0, 15)
    .map((b) => ({
      number: num(b.number),
      title: snapshotText(b.title || '', 240),
      project: snapshotText(b.project || '', 80),
      reason: snapshotText(b.reason || '', 300),
      kind: snapshotText(b.kind || '', 40),
      since: num(b.since),
      next: snapshotText(b.next || '', 200),
      url: snapshotText(b.url || '', 300),
    }));

  // Projects & Working Session: the Fleet tab groups sessions by project and
  // puts the latest active working session on top. Counts come from the
  // watcher when it publishes them, otherwise they are derived from what the
  // same payload already proves (busy session = working, ticket = claimed,
  // blocked item = blocked). Nothing is invented.
  const PROJECT_COUNT_KEYS = ['working', 'dod_completed', 'reviewing', 'rework', 'claimed', 'landing', 'pending', 'blocked'];
  const projectMap = new Map();
  const ensureProject = (name) => {
    const key = snapshotText(name || 'Unassigned', 120) || 'Unassigned';
    let group = projectMap.get(key);
    if (!group) {
      group = {
        name: key, status: 'idle', paused: false, archived: false,
        counts: Object.fromEntries(PROJECT_COUNT_KEYS.map((k) => [k, 0])),
        sessionCount: 0, lastActivityMs: 0, lastActivity: '',
      };
      projectMap.set(key, group);
    }
    return group;
  };
  for (const s of sessions) {
    const group = ensureProject(s.project || 'Unassigned');
    group.sessionCount += 1;
    if (s.busy) group.counts.working += 1;
    else group.counts.pending += 1;
    if (s.ticket) group.counts.claimed += 1;
    const at = s.lastActivity ? Date.parse(s.lastActivity) || 0 : 0;
    if (at > group.lastActivityMs) { group.lastActivityMs = at; group.lastActivity = s.lastActivity; }
  }
  for (const b of blockedItems) {
    const group = ensureProject(b.project || 'Unassigned');
    group.counts.blocked += 1;
    const at = Number(b.since) ? Number(b.since) * 1000 : 0;
    if (at > group.lastActivityMs) { group.lastActivityMs = at; group.lastActivity = new Date(at).toISOString(); }
  }
  for (const raw of (Array.isArray(a.projects) ? a.projects : [])) {
    if (!raw || typeof raw !== 'object') continue;
    const group = ensureProject(raw.name || raw.project || 'Unassigned');
    if (raw.status) group.status = snapshotText(raw.status, 40);
    if (raw.paused === true || String(raw.status || '').toLowerCase() === 'paused') group.paused = true;
    if (raw.archived === true || String(raw.status || '').toLowerCase() === 'archived') {
      group.archived = true;
      group.paused = false;
    }
    if (raw.counts && typeof raw.counts === 'object') {
      for (const key of PROJECT_COUNT_KEYS) {
        const value = Number(raw.counts[key] ?? raw.counts[key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())]);
        if (Number.isFinite(value)) group.counts[key] = value;
      }
    }
    const at = Date.parse(snapshotTimestamp(raw.updatedAt || raw.lastActivity) || '') || 0;
    if (at > group.lastActivityMs) { group.lastActivityMs = at; group.lastActivity = new Date(at).toISOString(); }
  }
  const projects = [...projectMap.values()]
    .sort((x, y) => ((x.archived ? 2 : (x.paused ? 1 : 0)) - (y.archived ? 2 : (y.paused ? 1 : 0)))
      || (y.lastActivityMs - x.lastActivityMs) || x.name.localeCompare(y.name))
    .map(({ lastActivityMs, ...group }) => ({
      ...group,
      status: group.status !== 'idle' ? group.status
        : (group.archived ? 'archived' : (group.paused ? 'paused' : (group.counts.working ? 'working' : 'idle'))),
      counts: { ...group.counts },
    }));

  const alerts = [];
  const pushAlert = (severity, source, title, detail, at) => {
    if (!title && !detail) return;
    alerts.push({
      severity: snapshotText(severity || 'alert', 20),
      source: snapshotText(source || 'watcher', 40),
      title: snapshotText(title || '', 200),
      detail: snapshotText(detail || '', 300),
      at: snapshotTimestamp(at),
    });
  };
  for (const raw of (Array.isArray(a.alerts) ? a.alerts : []).slice(0, 20)) {
    if (typeof raw === 'string') pushAlert('alert', 'watcher', raw, '', '');
    else if (raw && typeof raw === 'object') {
      pushAlert(raw.severity || raw.level, raw.source || 'watcher', raw.title || raw.detail, raw.detail || raw.text, raw.at);
    }
  }
  for (const [name, list] of Object.entries(machineAlerts)) {
    for (const detail of list) pushAlert('alert', 'machine', name, detail, '');
  }
  return {
    watcher: {
      pid: snapshotText(w.pid || '', 40),
      alive: Boolean(w.alive),
      expect: (Array.isArray(w.expect) ? w.expect : []).slice(0, 6).map((e) => snapshotText(e, 80)).filter(Boolean),
      alerts: (Array.isArray(w.alerts) ? w.alerts : []).slice(0, 12).map((e) => snapshotText(typeof e === 'string' ? e : e?.detail || '', 240)).filter(Boolean),
    },
    collectedAt: snapshotText(a.collectedAt || '', 60),
    lastRun: snapshotTimestamp(a.lastRun),
    stateAgeSec: lastRunMs ? Math.max(0, Math.round((now - lastRunMs) / 1000)) : null,
    heartbeat: num(a.heartbeat),
    machines,
    services,
    sessions,
    remoteSessions,
    watches,
    refreshIntervalSec,
    machineAlerts,
    dashboard: {
      paused: Boolean(dash.paused),
      capacityOk: Boolean(dash.capacityOk),
      backlogCounts: counts(dash.backlogCounts),
      projectCounts: counts(dash.projectCounts),
      freeModels: (Array.isArray(dash.freeModels) ? dash.freeModels : [])
        .filter((m) => m && typeof m === 'object').slice(0, 8)
        .map((m) => ({
          tool: snapshotText(m.tool || '', 40),
          model: snapshotText(m.model || '', 120),
          where: snapshotText(m.where || '', 80),
          sessions: num(m.sessions),
          busy: num(m.busy),
          stateStatus: snapshotText(m.stateStatus || '', 40),
        })),
    },
    blocked: {
      at: snapshotTimestamp(blockedRaw.at),
      items: blockedItems,
    },
    reaper: {
      headlessNow: num(reaperRaw.headlessNow),
      lastFreedMb: num(reaperRaw.lastFreedMb),
      lastKilled: num(reaperRaw.lastKilled),
      lastRun: snapshotTimestamp(reaperRaw.lastRun),
      lastKilledAt: snapshotTimestamp(reaperRaw.lastKilledAt),
      history: (Array.isArray(reaperRaw.history) ? reaperRaw.history : [])
        .filter((h) => h && typeof h === 'object').slice(-5)
        .map((h) => ({
          at: snapshotTimestamp(h.at),
          freedMb: num(h.freedMb),
          killed: num(h.killed),
          reasons: (Array.isArray(h.reasons) ? h.reasons : []).slice(0, 3).map((r) => snapshotText(r, 120)),
        })),
    },
    projects,
    alerts,
    logs: {
      send: snapshotLogLines(logsRaw.send),
      slots: snapshotLogLines(logsRaw.slots),
      history: snapshotLogLines(logsRaw.history),
    },
  };
}

function snapshotQuota(payload) {
  const q = payload?.quota && typeof payload.quota === 'object' ? payload.quota : {};
  return {
    remaining_h: q.remaining_h ?? null,
    as_of: q.as_of ?? null,
    resets_at: q.resets_at ?? null,
    resets_in: q.resets_in ?? null,
    stale: Boolean(q.stale),
  };
}

/**
 * One flat alert list for the Alerts & Errors tab: hub/watcher/machine alerts,
 * dispatcher alerts, pipeline alarms and the reporter's own warnings. Built
 * from already-normalised sections, so it can only repeat what they proved.
 */
export function buildAlertsErrors({ agentwatch, dispatcher, mac, warnings } = {}) {
  const out = [];
  const push = (severity, source, title, detail, at) => {
    if (!title && !detail) return;
    out.push({
      severity: String(severity || 'alert'),
      source: String(source || 'fleet'),
      title: String(title || ''),
      detail: String(detail || ''),
      at: String(at || ''),
    });
  };
  const aw = agentwatch && typeof agentwatch === 'object' ? agentwatch : {};
  const d = dispatcher && typeof dispatcher === 'object' ? dispatcher : {};
  for (const raw of (Array.isArray(aw.alerts) ? aw.alerts : [])) push(raw.severity, raw.source, raw.title, raw.detail, raw.at);
  for (const alert of (Array.isArray(aw.watcher?.alerts) ? aw.watcher.alerts : [])) push('alert', 'watcher', alert, '', '');
  for (const alert of (Array.isArray(d.alerts) ? d.alerts : [])) push('alert', 'dispatcher', alert, '', '');
  for (const row of (Array.isArray(d.pipeline?.summary) ? d.pipeline.summary : [])) {
    if (row.key !== 'blocked' && row.key !== 'exceptions') continue;
    for (const item of row.items) {
      push(row.key === 'exceptions' ? 'error' : 'warn', 'pipeline', `${row.label}: ${item.title || item.id}`, [item.detail, item.next].filter(Boolean).join(' · '), '');
    }
  }
  if (mac && mac.reporterOnline === false) push('warn', 'mac', 'Mac reporter offline', 'Machine telemetry and sends are paused until the reporter reconnects', '');
  for (const warning of (Array.isArray(warnings) ? warnings : [])) push('warn', 'gateway', warning, '', '');
  return out.slice(0, 40);
}

/**
 * Normalise one dashboard status.json into the flat rows the Fleet table
 * renders. Pure and tolerant: an unknown channel/status still becomes a row,
 * so one new tool on the Mac shows up without a deploy.
 */
export function normalizeFleetSnapshot(payload, { now = Date.now() } = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const channels = Array.isArray(payload.channels) ? payload.channels : null;
  if (!channels) return null;
  const agents = Array.isArray(payload.agents) ? payload.agents : [];
  const lanes = payload.lanes && typeof payload.lanes === 'object' ? payload.lanes : {};
  const quota = snapshotQuota(payload);
  const receivedAt = new Date(now).toISOString();
  const rows = [];
  const channelRows = [];

  for (const channel of channels) {
    if (!channel || typeof channel !== 'object') continue;
    const location = snapshotText(channel.name || channel.channel || 'Unknown', 80);
    const resources = Array.isArray(channel.resources) ? channel.resources : [];
    channelRows.push({
      name: location,
      host: snapshotText(channel.host || '', 180),
      counts: channel.counts && typeof channel.counts === 'object' ? { ...channel.counts } : {},
      resources: resources.length,
    });
    for (const row of resources) {
      if (!row || typeof row !== 'object') continue;
      const status = snapshotStatus(row.state);
      const tool = snapshotText(row.tool || '—', 40);
      const model = snapshotText(row.model_name || row.model || '—', 120);
      const source = snapshotText(row.source || '', 40);
      const brief = snapshotText(row.brief || snapshotTask(row, agents, lanes), 600);
      const workingOn = snapshotText(row.working_on || '', 800);
      const lastActivity = Number(row.last_activity) || 0;
      const history = Array.isArray(row.history)
        ? row.history.map((entry) => ({
            at: snapshotTimestamp(entry?.at),
            tool: snapshotText(entry?.tool || '', 40),
            id: snapshotText(entry?.id || '', 120),
            brief: snapshotText(entry?.brief || '', 400),
            working_on: snapshotText(entry?.working_on || '', 400),
            model: snapshotText(entry?.model || '', 120),
          })).filter((entry) => entry.brief || entry.working_on)
        : [];
      if (!history.length && source === 'agent-watch' && (brief || workingOn)) {
        history.push({
          at: snapshotTimestamp(lastActivity) || snapshotTimestamp(payload.updated) || receivedAt,
          tool,
          id: snapshotText(row.id || '', 120).split(':').pop() || '',
          brief,
          working_on: workingOn,
          model: snapshotText(row.model || '', 120),
        });
      }
      rows.push({
        id: snapshotText(row.id || '', 120),
        location,
        tool,
        model,
        modelId: snapshotText(row.model || '', 120),
        status,
        task: snapshotTask(row, agents, lanes),
        brief,
        working_on: workingOn,
        lastActivity,
        history,
        allowance: snapshotAllowance(row, quota),
        weight: snapshotText(row.weight || '', 12),
        role: snapshotText(row.role || 'worker', 20),
        enabled: row.enabled !== false,
        source: snapshotText(row.source || '', 40),
        age: snapshotText(row.age || '', 20),
        detail: snapshotText(row.detail || '', 440),
        updatedAt: receivedAt,
      });
    }
  }

  const warnings = (Array.isArray(payload.warnings_all) ? payload.warnings_all : (Array.isArray(payload.warnings) ? payload.warnings : []))
    .slice(0, 12)
    .map((w) => snapshotText(w, 240));
  const mac = normalizeMacTelemetry(payload.mac);
  const dispatcher = normalizeDispatcher(payload);
  const agentwatch = normalizeAgentWatch(payload.agentwatch, payload.watcher, { now });
  const agentPriority = normalizeAgentPriority(
    payload.agent_priority ?? payload.agentPriority ??
    (payload.unified && typeof payload.unified === 'object' ? payload.unified.agent_priority : undefined),
  );

  return {
    project: snapshotText(payload.project || '', 120),
    reportedAt: snapshotText(payload.updated || '', 80),
    receivedAt,
    channels: channelRows,
    rows,
    quota,
    allowance: payload.allowance && typeof payload.allowance === 'object'
      ? {
          remaining: payload.allowance.remaining ?? null,
          total: payload.allowance.total ?? null,
          burn: payload.allowance.burn ?? 0,
          projected: payload.allowance.projected ?? null,
          as_of: payload.allowance.as_of ?? null,
          stale: Boolean(payload.allowance.stale),
        }
      : null,
    warnings,
    mac,
    dispatcher,
    agentwatch,
    agentPriority,
    alertsErrors: buildAlertsErrors({ agentwatch, dispatcher, mac, warnings }),
  };
}

/** Store the newest pushed snapshot. Returns the normalised payload handed to clients. */
export function recordFleetSnapshot(payload, { now = Date.now(), persistPath = '' } = {}) {
  const data = normalizeFleetSnapshot(payload, { now });
  if (!data) return { ok: false, error: 'invalid snapshot: channels[] required' };
  fleetSnapshotCache = { at: now, data };
  if (persistPath) {
    try {
      fs.mkdirSync(path.dirname(persistPath), { recursive: true });
      fs.writeFileSync(persistPath, JSON.stringify(fleetSnapshotCache), 'utf8');
    } catch {
      // Best-effort offline cache on disk
    }
  }
  return { ok: true, snapshot: withSnapshotAge(data, now) };
}

function withSnapshotAge(data, now) {
  const ageMs = Math.max(0, now - fleetSnapshotCache.at);
  const ageSec = Math.round(ageMs / 1000);
  const stale = ageMs > FLEET_SNAPSHOT_STALE_MS;
  let mac = data.mac ? { ...data.mac } : null;
  if (mac) {
    const reporterOnline = ageSec <= MAC_REPORTER_OFFLINE_SEC && mac.reporterOnline !== false;
    mac.reporterOnline = reporterOnline;
    if (Array.isArray(mac.switches)) {
      mac.switches = mac.switches.map((sw) => {
        if (sw.id === 'fleet_snapshot' && !reporterOnline) {
          return {
            ...sw,
            on: false,
            detail: sw.on === false && sw.detail ? sw.detail : `Stopped / offline (last push ${ageSec}s ago)`,
          };
        }
        return sw;
      });
    }
  }
  const rows = data.rows.map((row) => {
    const watcherOffline = row.source === 'agent-watch' &&
      row.location === 'Mac (local)' &&
      (!mac || mac.reporterOnline !== true);
    if (!stale && !watcherOffline) return row;
    const reason = stale
      ? `status unknown: snapshot is stale (${ageSec}s old)`
      : `status unknown: Mac reporter is offline (${ageSec}s since last push)`;
    return {
      ...row,
      status: 'unknown',
      detail: snapshotText(row.detail ? `${row.detail} · ${reason}` : reason, 440),
    };
  });
  return {
    ...data,
    rows,
    mac,
    ageSec,
    stale,
  };
}

/** The newest pushed snapshot, aged at read time; null before the first push. */
export function getFleetSnapshot({ now = Date.now(), persistPath = '' } = {}) {
  if (!fleetSnapshotCache.data && persistPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(persistPath, 'utf8'));
      if (raw && typeof raw.at === 'number' && raw.data && Array.isArray(raw.data.rows)) {
        fleetSnapshotCache = { at: raw.at, data: raw.data };
      }
    } catch {
      // Ignore missing or unreadable disk cache
    }
  }
  if (!fleetSnapshotCache.data) return null;
  return withSnapshotAge(fleetSnapshotCache.data, now);
}

// ---- Unified fleet-snapshot/v1 (M3, #1555) ----------------------------------
// The full unified document produced by sage-prototypes
// tooling/fleet/fleet-snapshot.py (statuses, history, heals, needs_you,
// scorecard, agents, machines). Forwarded through the same
// /fleet/api/snapshot door as the legacy rows, served at /fleet/api/state
// and broadcast over SSE as its own event. Evidence-only: anything that is
// not a fleet-snapshot/v1 object is rejected, never normalised into one.

export function normalizeFleetUnified(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  if (snapshot.schema !== 'fleet-snapshot/v1') return null;
  // Shallow-validated: the producer's own validate() owns the full contract;
  // the gateway only refuses shapes that cannot be the v1 document.
  if (!Array.isArray(snapshot.pipeline) && typeof snapshot.pipeline !== 'object') return null;
  return snapshot;
}

export function recordFleetUnified(snapshot, { now = Date.now(), persistPath = '' } = {}) {
  const data = normalizeFleetUnified(snapshot);
  if (!data) return { ok: false, error: 'invalid unified snapshot: fleet-snapshot/v1 required' };
  fleetUnifiedCache = { at: now, data };
  if (persistPath) {
    try {
      fs.mkdirSync(path.dirname(persistPath), { recursive: true });
      fs.writeFileSync(persistPath, JSON.stringify({ at: now, data }), 'utf8');
    } catch {
      // Best-effort offline cache on disk
    }
  }
  return { ok: true, unified: { ...data, receivedAt: new Date(now).toISOString() } };
}

/** The newest unified fleet-snapshot/v1, aged at read time; null before the first push. */
export function getFleetUnified({ now = Date.now(), persistPath = '' } = {}) {
  if (!fleetUnifiedCache.data && persistPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(persistPath, 'utf8'));
      if (raw && typeof raw.at === 'number' && normalizeFleetUnified(raw.data)) {
        fleetUnifiedCache = { at: raw.at, data: raw.data };
      }
    } catch {
      // Ignore missing or unreadable disk cache
    }
  }
  if (!fleetUnifiedCache.data) return null;
  const ageSec = Math.max(0, Math.round((now - fleetUnifiedCache.at) / 1000));
  return { ...fleetUnifiedCache.data, ageSec, stale: ageSec * 1000 > FLEET_SNAPSHOT_STALE_MS };
}

/** Explicit mapping table: one pane per ticket, no loose substring overlap. */
export const LOCATION_OWNER_KEYS = {
  'mac': ['mac', 'darwin'],
  'vm': ['vm', 'vps', 'vps-id', 'vps-france'],
  'grok vm': ['grok', 'grok-vps'],
  'collab': ['collab', 'colab'],
  'mobile': ['mobile', 'termux', 'phone', 'android'],
};

/**
 * Match a ticket owner string to a fleet pane location.
 * Crucial: grok-vps must strictly match 'Grok VM' and NEVER match 'VM'.
 */
export function matchesLocation(locationName, ownerStr) {
  const loc = String(locationName || '').toLowerCase().trim();
  const owner = String(ownerStr || '').toLowerCase().trim();
  if (!owner) return false;
  const atParts = owner.split('@');
  const hostPart = (atParts.length > 1 ? atParts[1] : atParts[0]).trim();
  const tokens = hostPart.split(/[^a-z0-9_-]+/).filter(Boolean);

  if (loc === 'grok vm') {
    return tokens.includes('grok-vps') || tokens.includes('grok') || hostPart === 'grok-vps' || hostPart === 'grok';
  }
  if (loc === 'vm') {
    // Grok on grok-vps must NEVER match the VM pane!
    if (tokens.includes('grok-vps') || tokens.includes('grok') || hostPart.includes('grok')) {
      return false;
    }
    return tokens.includes('vm') || tokens.includes('vps') || tokens.includes('vps-id') || tokens.includes('vps-france') || hostPart === 'vm' || hostPart === 'vps' || hostPart === 'vps-id' || hostPart === 'vps-france';
  }
  if (loc === 'mac') {
    return tokens.includes('mac') || tokens.includes('darwin') || hostPart === 'mac';
  }
  if (loc === 'collab') {
    return tokens.includes('collab') || tokens.includes('colab') || hostPart === 'collab' || hostPart === 'colab';
  }
  if (loc === 'mobile') {
    return tokens.includes('mobile') || tokens.includes('termux') || tokens.includes('phone') || tokens.includes('android');
  }
  return false;
}

/**
 * Get terminal panes with separated liveness and sheet claim:
 * - Worker badge comes from reporter beat (working, idle) or presence fallback.
 * - Sheet row is a claim (ticketKey chip/link, multi-claim warning if > 1 claim).
 * - Freshness: retained phase under 15m; 'stale' after 15m quiet period.
 * - 'offline' reserved for explicit disconnect, standin: true, or no reporter.
 * - A working pane with no reported sentence displays 'Sentence missing'.
 */
export function getFleetNodes(opts = {}) {
  const now = typeof opts === 'number' ? opts : (opts?.now ?? Date.now());
  const result = [];
  const seenLocations = new Set();

  // Reload from disk cache if files are present
  try {
    const dir = fleetBeatsDir();
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir)) {
        if (file.endsWith('.json')) {
          try {
            const content = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
            if (content.location) {
              const existing = fleetNodeHeartbeats.get(content.location);
              if (!existing || (content.updatedAtMs || 0) >= (existing.updatedAtMs || 0)) {
                fleetNodeHeartbeats.set(content.location, content);
              }
            }
          } catch {}
        }
      }
    }
  } catch {}

  const allTickets = Array.isArray(opts?.tickets) ? opts.tickets : fleetTicketsCache.rows;
  const activeTickets = (allTickets || []).filter(
    (t) => String(t.status || '').trim().toLowerCase() === 'in progress'
  );

  function resolveNode(loc, beat) {
    // 1. Identify sheet claims for this pane
    const matchingTickets = activeTickets.filter((t) => matchesLocation(loc, t.owner));
    const isMultiClaim = matchingTickets.length > 1;
    const claimedTicketKeys = matchingTickets.map((t) => t.id);
    const sheetTicketKey = claimedTicketKeys.join(', ');

    // 2. Determine worker liveness (badge comes from worker, not sheet claim)
    let agent = '—';
    let status = 'offline';
    let lastPhase = 'offline';
    let task = '';
    let updatedAt = null;

    if (beat) {
      agent = beat.agent || '—';
      updatedAt = beat.updatedAt;
      const reportedPhase = String(beat.phase || 'working').toLowerCase();
      lastPhase = reportedPhase;

      if (beat.standin) {
        status = 'offline';
        task = 'Offline (mock standin)';
        agent = '—';
      } else if (reportedPhase === 'offline') {
        status = 'offline';
        task = beat.task || 'Offline (explicit disconnect)';
      } else {
        const ageMs = Math.max(0, now - (beat.updatedAtMs || 0));
        if (ageMs > FLEET_OFFLINE_TTL_MS) {
          // Reporter gone (process ended, machine offline): back to offline
          // instead of a stale badge forever. Drop the evidence both places.
          status = 'offline';
          lastPhase = 'offline';
          task = 'No reporter (last beat expired)';
          agent = '—';
          updatedAt = null;
          try { fleetNodeHeartbeats.delete(beat.location); } catch {}
          try { fs.unlinkSync(beatFilePath(beat.location)); } catch {}
        } else if (ageMs > FLEET_STALE_TTL_MS) {
          status = 'stale';
          task = beat.task ? beat.task : `Last: ${reportedPhase}`;
        } else {
          // Fresh (within 15m): keep the reported phase (no 2m/10m decay)
          status = reportedPhase === 'working' ? 'working' : reportedPhase;
          if (status === 'working') {
            task = (beat.task || '').trim() || 'Sentence missing';
          } else {
            task = (beat.task || '').trim() || 'Idle';
          }
        }
      }
    } else {
      // No beat received yet: check fallback presence
      if (loc === 'VM') {
        try {
          const home = opts.home || os.homedir();
          const botHostStateDir = path.join(home, '.local', 'state', 'bot-host');
          let isWorking = false;
          let activeDetail = '';
          let activeBot = 'VM Bot (@VM_19485_bot)';
          if (fs.existsSync(botHostStateDir)) {
            for (const botId of ['vm', 'vm2', 'vm3', 'vm4', 'vm5', 'vm6', 'android', 'opencode']) {
              const leaseFile = path.join(botHostStateDir, botId, 'leases.json');
              if (fs.existsSync(leaseFile)) {
                try {
                  const raw = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
                  const leases = Array.isArray(raw) ? raw : Object.values(raw || {});
                  if (leases.length > 0) {
                    isWorking = true;
                    activeDetail = `Turn in progress (${botId})`;
                    activeBot = `${botId} bot`;
                    break;
                  }
                } catch {}
              }
            }
          }
          agent = activeBot;
          status = isWorking ? 'working' : 'idle';
          lastPhase = status;
          task = isWorking ? activeDetail : 'Ready (polling Telegram)';
          updatedAt = new Date(now).toISOString();
        } catch {
          status = 'idle';
          lastPhase = 'idle';
          task = 'Ready (polling Telegram)';
          agent = 'VM Bot (@VM_19485_bot)';
          updatedAt = new Date(now).toISOString();
        }
      } else if (loc === 'Grok VM' || loc === 'Collab' || loc === 'Mobile') {
        try {
          const hostKey = loc === 'Grok VM' ? 'grok' : loc.toLowerCase();
          const ws = workerStatus(hostKey, { home: opts.home || os.homedir(), now });
          if (ws && ws.reachable) {
            if (ws.standin) {
              // Standin is a local mock process on VPS, not real connected hardware
              status = 'offline';
              lastPhase = 'offline';
              task = 'Offline (mock standin)';
              agent = '—';
              updatedAt = null;
            } else {
              agent = loc === 'Grok VM' ? 'Grok Worker' : `${loc} Worker`;
              status = 'idle';
              lastPhase = 'idle';
              task = 'Worker connected (waiting for prompt)';
              updatedAt = ws.lastSeen || new Date(now).toISOString();
            }
          } else {
            status = 'offline';
            lastPhase = 'offline';
            task = 'No reporter active';
            agent = '—';
            updatedAt = null;
          }
        } catch {
          status = 'offline';
          lastPhase = 'offline';
          task = 'No reporter active';
          agent = '—';
          updatedAt = null;
        }
      } else {
        status = 'offline';
        lastPhase = 'offline';
        task = 'No reporter active';
        agent = '—';
        updatedAt = null;
      }
    }

    // Determine ticketKey: sheet claim takes precedence for ticket display chip/link;
    // fallback to worker's reported ticketKey if sheet has no active claim.
    const finalTicketKey = sheetTicketKey || beat?.ticketKey || '';

    return {
      location: loc,
      agent,
      status,
      lastPhase,
      task,
      ticketKey: finalTicketKey,
      multiClaim: isMultiClaim,
      claimedTickets: claimedTicketKeys,
      updatedAt,
    };
  }

  // Iterate over known default locations
  for (const loc of DEFAULT_LOCATIONS) {
    seenLocations.add(loc);
    const beat = fleetNodeHeartbeats.get(loc);
    // VM is one pane but many agents: every live opencode session is its own
    // row (one agent per row), never an aggregate sentence. The sheet claim
    // attaches to the first row so the ticket chip still links the pane.
    // The session rows come from a TTL cache refreshed in a child process:
    // reading the live opencode.db synchronously here would stall the event
    // loop for a minute+ per /state call and wedge every route (2026-11-06).
    if (loc === 'VM' && !beat) {
      const sessionRows = vmSessionRows(
        getVmSessionRows({ home: opts.home || os.homedir(), now, dbPath: opts.vmOpencodeDb || null, timeoutMs: opts.timeoutMs }),
        { now }
      );
      if (sessionRows.length) {
        const matchingTickets = activeTickets.filter((t) => matchesLocation(loc, t.owner));
        const claimedKeys = matchingTickets.map((t) => t.id);
        result.push(...sessionRows.map((row, i) => ({
          ...row,
          ticketKey: i === 0 ? claimedKeys.join(', ') : '',
          multiClaim: i === 0 && claimedKeys.length > 1,
          claimedTickets: i === 0 ? claimedKeys : [],
        })));
        continue;
      }
    }
    result.push(resolveNode(loc, beat));
  }

  // Include any extra locations reported dynamically
  for (const [loc, beat] of fleetNodeHeartbeats.entries()) {
    if (seenLocations.has(loc)) continue;
    result.push(resolveNode(loc, beat));
  }

  return result;
}

/**
 * Read tickets from PM spreadsheet tab 'current' projecting the 8 human fields strictly by name.
 * Caches for 15s in memory. On failure, returns previous snapshot and age. Never writes to Google.
 */
/**
 * One sheet row → the ticket the mini app renders.
 *
 * Pure on purpose: `getByName` is injected, so both layouts the `current` tab
 * has used (curated `Owner/Status/Completion proof`, and projected
 * `owner/author/state/agent_note/stall_reason`) are testable without touching
 * Google. Each field lists every header that has ever carried it.
 */
export function ticketFromRow(getByName, idx = 0) {
  const idVal = getByName('key') || getByName('id') || getByName('#') || String(idx + 1);
  const proof = getByName('Completion proof') || getByName('proof') || '—';
  const proofShot = driveFileIdFrom(proof);
  return {
    id: idVal,
    originalRequest: getByName('Original request') || getByName('goal') || getByName('title') || '—',
    workDoneSoFar: getByName('Work done so far') || getByName('Work done') || getByName('note') || getByName('agent_note') || '—',
    whatsLeftToDo: getByName("What's left to do") || getByName('What is left to do') || getByName('todo') || '—',
    owner: getByName('Owner') || getByName('author') || '—',
    status: getByName('Status') || getByName('state') || 'Pending',
    // A Drive FILE link is a screenshot: the cell shows the picture, not the
    // URL. Anything else (a folder, a key, prose) stays text.
    completionProof: proofShot ? '' : proof,
    proofFileId: proofShot,
    completionProofText: proofShot ? proof : '',
    completionGate: getByName('Completion gate') || getByName('gate') || getByName('stall_reason') || '—',
    lastActivity: getByName('last_activity') || getByName('last activity') || getByName('Last activity') || getByName('built_at') || '—',
  };
}

export async function getFleetTickets({ env = process.env, root = REPO_ROOT, refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && fleetTicketsCache.cachedAt && now - fleetTicketsCache.cachedAt < FLEET_CACHE_TTL_MS && fleetTicketsCache.rows.length) {
    return fleetTicketsCache.rows;
  }

  // 1. Try reading Google Sheet 'current' tab
  try {
    const { loadHostEnv, identityFromEnv, accessToken, readTab } = await import('./google-store.mjs');
    const { pmSheetId } = await import('./pm-sheet.mjs');
    const { env: hostEnv } = loadHostEnv('vm', env, { apply: false });
    const mergedEnv = { ...env, ...hostEnv };
    const sheetId = pmSheetId(mergedEnv) || '10oPI9AsHaKpb9xRR8XcTm6JyH1gYyykUFBNqeqg2SM0';
    const id = identityFromEnv(mergedEnv);
    if (sheetId && id.ok) {
      const token = await accessToken(id);
      if (token.ok && token.token) {
        const tabRes = await readTab(sheetId, 'current', token.token, { range: 'current!A1:Z60' });
        if (tabRes.ok && Array.isArray(tabRes.json?.values) && tabRes.json.values.length > 1) {
          const rawRows = tabRes.json.values;
          // Find header row (must contain 'key' or 'Original request')
          const headerIdx = rawRows.slice(0, 5).findIndex((r) => Array.isArray(r) && r.some((c) => /original request|key/i.test(String(c || ''))));
          if (headerIdx >= 0) {
            const rawHeader = rawRows[headerIdx];
            const headers = rawHeader.map((h) => String(h || '').trim().toLowerCase());
            const col = (name) => headers.indexOf(name.toLowerCase());

            const mapped = rawRows.slice(headerIdx + 1).filter((r) => Array.isArray(r) && r.length > 0 && r.some(Boolean)).map((vals, idx) => {
              const getByName = (headerName) => {
                const c = col(headerName);
                return c >= 0 && vals[c] !== undefined ? String(vals[c]).trim() : '';
              };

              // The `current` tab has been laid out two ways (a curated one with
              // Owner/Status/Completion proof, a projected one with
              // owner/author/state/agent_note). Reading only the curated names
              // blanked five columns the instant the layout flipped, even when
              // the projected row carried the value. `ticketFromRow` names all
              // the headers that have ever held each field, so a layout change
              // costs one field instead of five.
              return ticketFromRow(getByName, idx);
            });

            fleetTicketsCache = { cachedAt: now, rows: mapped };
            return mapped;
          }
        }
      }
    }
  } catch (err) {
    // If we have a cached snapshot, return it on error
    if (fleetTicketsCache.rows.length > 0) {
      return fleetTicketsCache.rows;
    }
  }

  // If Google API failed but we have cached snapshot, return previous snapshot
  if (fleetTicketsCache.rows.length > 0) {
    return fleetTicketsCache.rows;
  }

  // 2. Ground-truth fallback from pm-fleet projection
  try {
    const { pmPaths, readFleetSources, projectFleet } = await import('./pm-fleet.mjs');
    const paths = pmPaths(env, { root });
    const raw = readFleetSources({ paths, env });
    const fleet = projectFleet({ specs: raw.specs, bugs: raw.bugs, lanes: raw.lanes, beats: raw.beats, now });
    const mapped = (fleet.items || []).slice(0, 40).map((it, idx) => ({
      id: String(it.id || idx + 1),
      originalRequest: String(it.title || it.id || '—'),
      workDoneSoFar: it.lastOutcome ? `last outcome: ${it.lastOutcome}` : '—',
      whatsLeftToDo: it.stallReason || (it.blocked ? 'blocked' : 'in progress'),
      owner: it.owner || it.branch || '—',
      status: String(it.state || 'Pending'),
      completionProof: '—',
      completionGate: it.stallReason || '—',
      lastActivity: String(it.lastActivityAt || ''),
    }));
    fleetTicketsCache = { cachedAt: now, rows: mapped };
    return mapped;
  } catch {
    return [];
  }
}

/**
 * Return all registered bots with live working/idle status from lease files.
 */
export async function getFleetBots({ root = REPO_ROOT, home = os.homedir() } = {}) {
  try {
    const regPath = path.join(root, 'bots', 'registry.json');
    if (!fs.existsSync(regPath)) return [];
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    const bots = Array.isArray(reg.bots) ? reg.bots : [];
    return bots.map((b) => {
      let isWorking = false;
      let activeDetail = '';
      try {
        const leaseFile = path.join(home, '.local', 'state', 'bot-host', b.id, 'leases.json');
        if (fs.existsSync(leaseFile)) {
          const raw = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
          const leases = Array.isArray(raw) ? raw : Object.values(raw || {});
          if (leases.length > 0) {
            isWorking = true;
            activeDetail = 'Turn in progress';
          }
        }
      } catch {}

      const enabled = Boolean(b.enabled);
      const status = isWorking ? 'working' : (enabled ? 'idle' : 'offline');
      const progress = isWorking
        ? (activeDetail || 'Working')
        : (b.notes || (enabled ? 'Ready' : 'Disabled'));

      return {
        id: b.id,
        name: b.name || b.id,
        runtime: b.runtime || 'bot-host',
        model: b.agent?.model || (b.extends ? 'inherited' : '—'),
        enabled,
        active: enabled,
        status,
        progress,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Runtimes that share the bot-host on-disk per-chat state layout
 * (`~/.local/state/bot-host/<id>/{prefs,sessions,totals,leases}.json`).
 * hermes/collab/provider-router keep their own state and are excluded.
 */
export const FLEET_CHAT_RUNTIMES = new Set(['bot-host', 'device']);

function readJsonObject(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function lookupByChat(obj, chatId) {
  const key = String(chatId ?? '');
  if (!key || !obj || typeof obj !== 'object') return undefined;
  if (Object.hasOwn(obj, key)) return obj[key];
  return undefined;
}

function splitScopedSession(raw) {
  const s = String(raw ?? '');
  if (!s) return { workspace: '', sessionId: null };
  const cut = s.indexOf('\u0000');
  if (cut === -1) return { workspace: '', sessionId: null };
  return { workspace: s.slice(0, cut), sessionId: s.slice(cut + 1) || null };
}

/**
 * One row per council agent for this chat, read from on-disk state.
 *
 * `seats` + `roleOf` select the agents in the room: the registry master
 * (coordinator) plus the bots holding a seat on this chat's council
 * (health seats for a health chat, tax seats for a tax chat). Without them
 * every chat-capable runtime is listed. Each bot is its own OS process, so
 * live memory (last-run usage, uptime, poll health) of *other* bots is not
 * visible here. Task state falls back to what the fleet dashboard uses: a
 * leases.json entry for this chat means working, otherwise idle. Only the
 * answering bot's own /status has the live-memory fields — this table says
 * which bot to ask for those.
 *
 * `workspace` scopes the session row the same way /status does (an exact
 * workspace match, or the row belongs to another project).
 */
/**
 * Group presence, learned from the group's own traffic.
 *
 * "Which agents are in THIS group" has no registry answer: seats join chats at
 * runtime and nothing on disk said so. What IS true is that a bot only receives
 * an update for a chat it belongs to, so every message in a group is proof of
 * presence for the bots that saw it. Recording that turns membership into a fact
 * instead of a guess, which is what lets a fleet-wide read work in any group —
 * including one created a minute ago — with no per-group config.
 *
 * Kept out of totals.json on purpose: presence churns on every message and must
 * not rewrite the usage ledger to record "I was here".
 */
const PRESENCE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PRESENCE_MIN_GAP_MS = 60 * 1000;

function presencePath(seatId, home) {
  return path.join(home, '.local', 'state', 'bot-host', seatId, 'presence.json');
}

/**
 * Record that this seat has seen this chat. Cheap: an entry written inside the
 * gap window writes nothing, so a busy group does not become a write per
 * message. Returns true when the file was written.
 */
export function noteChatPresence(seatId, chatId, { home = os.homedir(), now = Date.now() } = {}) {
  const key = String(chatId ?? '');
  if (!key || !seatId) return false;
  try {
    const file = presencePath(seatId, home);
    const prev = readJsonObject(file) || {};
    const at = Number(prev[key]) || 0;
    const age = now - at;
    if (at && age >= 0 && age < PRESENCE_MIN_GAP_MS) return false;
    const next = {};
    for (const [k, v] of Object.entries(prev)) {
      const t = Number(v) || 0;
      // Bounded, or this file grows with every group the fleet ever sat in.
      if (t && now - t >= 0 && now - t < PRESENCE_TTL_MS) next[k] = t;
    }
    next[key] = now;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(next)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * The agents present in one chat, in registry order.
 *
 * Presence first (they are in the room), then per-chat work records (they have
 * been in the room), then null for "nothing known here yet" — so a caller can
 * fall back to the full council instead of claiming the room is empty.
 */
export function chatRoster({ fleetBots, chatId, home = os.homedir(), now = Date.now() } = {}) {
  const key = String(chatId ?? '');
  if (!key) return null;
  const here = [];
  const worked = [];
  for (const b of fleetBots || []) {
    if (!b || b.enabled === false) continue;
    if (!FLEET_CHAT_RUNTIMES.has(b.runtime || 'bot-host')) continue;
    const at = Number((readJsonObject(presencePath(b.id, home)) || {})[key]) || 0;
    // age >= 0 matters: a file written by a host whose clock ran ahead reads as a
    // negative age, which is < TTL, so the seat would sit in the roster forever.
    const age = now - at;
    if (at && age >= 0 && age < PRESENCE_TTL_MS) { here.push(b.id); continue; }
    const dir = path.join(home, '.local', 'state', 'bot-host', b.id);
    const totals = readJsonObject(path.join(dir, 'totals.json'));
    if (Object.prototype.hasOwnProperty.call(totals || {}, key)) worked.push(b.id);
  }
  if (here.length) return here;
  if (worked.length) return worked;
  return null;
}

export function fleetChatStatus({ chatId, workspace = '', root = REPO_ROOT, home = os.homedir(), seats = null, roleOf = null, masterId = null, onlySeats = null } = {}) {
  const key = String(chatId ?? '');
  if (!key) return [];
  let bots = [];
  let master = null;
  try {
    const reg = readJsonObject(path.join(root, 'bots', 'registry.json'));
    if (!Array.isArray(reg.bots) || reg.bots.length === 0) return [];
    master = masterId || reg.master || null;
    bots = applyMasterDefaults({ master: reg.master, bots: reg.bots }).bots;
  } catch {
    return [];
  }
  const ws = String(workspace || '');
  // When the caller scoped this chat (see chatRoster), the room's own seats
  // win over the council: a group is not every seat that exists.
  const scopedIds = Array.isArray(onlySeats) && onlySeats.length ? new Set(onlySeats) : null;
  const inCouncil = (b) => {
    if (scopedIds) return scopedIds.has(b.id);
    if (!Array.isArray(seats) || typeof roleOf !== 'function') return true;
    if (master && b.id === master) return true;
    return seats.includes(roleOf(b));
  };
  return bots
    .filter((b) => FLEET_CHAT_RUNTIMES.has(b.runtime || 'bot-host') && inCouncil(b))
    .map((b) => {
      const dir = path.join(home, '.local', 'state', 'bot-host', b.id);
      const pref = lookupByChat(readJsonObject(path.join(dir, 'prefs.json')), key) || {};
      const sessionRow = lookupByChat(readJsonObject(path.join(dir, 'sessions.json')), key);
      const totalsRow = lookupByChat(readJsonObject(path.join(dir, 'totals.json')), key) || {};
      const leases = readJsonObject(path.join(dir, 'leases.json'));
      const leaseHit = Array.isArray(leases)
        ? leases.some((l) => String(l?.chatId ?? '') === key)
        : lookupByChat(leases, key) !== undefined;
      const scoped = splitScopedSession(sessionRow);
      const sessionId = scoped.sessionId && (!ws || scoped.workspace === ws) ? scoped.sessionId : null;
      const foreignSession = Boolean(scoped.sessionId && ws && scoped.workspace !== ws);
      const runs = Number(totalsRow.runs) || 0;
      const tokens = Number(totalsRow.tokens) || 0;
      const cost = Number(totalsRow.cost) || 0;
      const last = totalsRow.last && typeof totalsRow.last === 'object' ? totalsRow.last : null;
      // What this seat RAN on beats what it is CONFIGURED to run on. noteUsage
      // records the answering lane (seat-model's `answeredBy`), which differs
      // from the registry default the moment a lane fails over. Reading only
      // the config made the table claim a lane the answer did not come from —
      // the opposite of the point of the column.
      const usedModel = typeof last?.model === 'string' ? last.model.trim() : '';
      const lastTokens = Number(last?.tokens?.total ?? last?.tokens) || 0;
      const lastLimit = Number(last?.contextLimit) || 0;
      const enabled = b.enabled !== false;
      const seat = typeof roleOf === 'function' ? String(roleOf(b) || '') : '';
      return {
        id: b.id,
        name: b.name || b.id,
        enabled,
        role: master && b.id === master ? 'coordinator' : seat || null,
        model: usedModel || pref.model || b.agent?.model || null,
        agent: pref.agent || b.agent?.defaultAgent || null,
        sessionId,
        foreignSession,
        totals: runs > 0 || tokens > 0 || cost > 0 ? { runs, tokens, cost } : null,
        lastUsage: lastTokens > 0 ? { tokens: lastTokens, contextLimit: lastLimit } : null,
        task: !enabled ? 'off' : leaseHit ? 'working' : 'idle',
      };
    });
}

function padEnd(s, w) {
  const t = String(s ?? '');
  return t.length >= w ? t : t + ' '.repeat(w - t.length);
}

function trunc(s, w) {
  const t = String(s ?? '');
  return t.length > w ? `${t.slice(0, w - 1)}…` : t;
}

function sessionCell(r) {
  if (r.sessionId) return trunc(r.sessionId, 9);
  if (r.foreignSession) return 'other-proj';
  return '—';
}

/**
 * Session usage for the compaction question: last-run tokens against the
 * context window, e.g. `310k (30%)`. Falls back to cumulative chat totals
 * when no last-run snapshot was persisted yet.
 */
export function usageCell(r) {
  const t = Number(r.lastUsage?.tokens) || 0;
  const limit = Number(r.lastUsage?.contextLimit) || 0;
  if (t > 0 && limit > 0) {
    const pct = Math.round((t / limit) * 100);
    return `${formatTokens(t)} (${pct}%)`;
  }
  if (t > 0) return formatTokens(t);
  if (!r.totals) return '—';
  // Cumulative chat totals. A council answer is a stateless one-shot — the
  // lane reports no token events for it (verified against the live CLI: no
  // step_finish on a text turn) — so a seat that only ever answers here has
  // runs but zero measured tokens. Show the honest parts only, never `·0`.
  const parts = [`${r.totals.runs} run${r.totals.runs === 1 ? '' : 's'}`];
  if ((Number(r.totals.tokens) || 0) > 0) parts.push(formatTokens(r.totals.tokens));
  const spend = Number(r.totals.cost) || 0;
  if (spend > 0) parts.push(`$${spend.toFixed(spend < 0.01 ? 5 : 4)}`);
  return parts.join('·');
}

/**
 * Monospace fleet-wide table for /status_all. Telegram has no table
 * rendering, so the table ships in a code fence with padded columns.
 * When every live bot shares model+agent those move to one `all:` line and
 * the table stays narrow enough for a phone; otherwise each row carries its
 * own Model/Agent columns. Disabled bots are not table rows — they get one
 * `off:` line. The answering bot is named so a group chat knows who
 * rendered it. Full per-bot detail stays behind each bot's own /status.
 */
export function formatFleetStatusTable(rows, { chatId, via } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const live = list.filter((r) => r.enabled !== false);
  const off = list.filter((r) => r.enabled === false);
  const uniform =
    live.length > 0 && live.every((r) => r.model === live[0].model && r.agent === live[0].agent);
  const head = `Fleet status · chat ${String(chatId ?? '')} · ${list.length} agent${list.length === 1 ? '' : 's'}${via ? ` (via ${via})` : ''}`;
  const out = [head];
  const roleCell = (r) => trunc(r.role || '—', 14);
  if (uniform) {
    const free = live[0].model && /free/i.test(live[0].model) ? ' (free)' : '';
    out.push(`all: ${live[0].model || '—'}${free} · ${live[0].agent || '—'}`);
    const W = { bot: 8, role: 14, sess: 9, task: 7, runs: 14 };
    out.push('```');
    out.push(`${padEnd('Bot', W.bot)} ${padEnd('Role', W.role)} ${padEnd('Session', W.sess)} ${padEnd('Task', W.task)} ${padEnd('Usage', W.runs)}`.trimEnd());
    for (const r of live) {
      out.push(
        `${padEnd(trunc(r.id, W.bot), W.bot)} ${padEnd(roleCell(r), W.role)} ${padEnd(sessionCell(r), W.sess)} ${padEnd(r.task, W.task)} ${padEnd(trunc(usageCell(r), W.runs), W.runs)}`.trimEnd(),
      );
    }
    out.push('```');
  } else {
    // Wide enough for a full model id ("opencode/nemotron-3.5-lightning-free" is
    // 38). A truncated lane name defeats the column — it cannot tell you which
    // lane ran. Only reached when the seats disagree, so the narrow uniform
    // table above is unaffected.
    const W = { bot: 8, role: 13, model: 38, agent: 5, sess: 9, task: 7, runs: 10 };
    out.push('```');
    out.push(
      `${padEnd('Bot', W.bot)} ${padEnd('Role', W.role)} ${padEnd('Model', W.model)} ${padEnd('Ag', W.agent)} ${padEnd('Session', W.sess)} ${padEnd('Task', W.task)} ${padEnd('Usage', W.runs)}`.trimEnd(),
    );
    for (const r of live) {
      out.push(
        `${padEnd(trunc(r.id, W.bot), W.bot)} ${padEnd(roleCell(r), W.role)} ${padEnd(trunc(r.model || '—', W.model), W.model)} ${padEnd(trunc(r.agent || '—', W.agent), W.agent)} ${padEnd(sessionCell(r), W.sess)} ${padEnd(r.task, W.task)} ${padEnd(trunc(usageCell(r), W.runs), W.runs)}`.trimEnd(),
      );
    }
    out.push('```');
  }
  if (off.length) out.push(`off: ${off.map((r) => r.id).join(', ')}`);
  return out.join('\n');
}

/** Clear in-memory caches (for sensor testing). */
export function resetFleetState() {
  fleetTicketsCache = { cachedAt: 0, rows: [] };
  fleetNodeHeartbeats.clear();
  fleetSnapshotCache = { at: 0, data: null };
  fleetUnifiedCache = { at: 0, data: null };
  vmSessionsCaches.clear();
  defaultMacActionQueue.replace([]);
}
