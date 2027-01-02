#!/usr/bin/env node
/**
 * fleet-snapshot-push.mjs — Publish the local fleet dashboard + Mac telemetry to the gateway.
 *
 * The dashboard that owns the authoritative fleet rows (`fleet-status.py
 * --serve`, default http://127.0.0.1:8765/status.json) runs on a machine the
 * deployed gateway cannot dial back. This reporter reads that status.json,
 * attaches Mac switch & resource telemetry (`mac`), and POSTs it to the
 * gateway's `/fleet/api/snapshot` door, while also executing any queued Mac
 * switch, process, and guarded agent-message actions returned by the gateway.
 *
 * Usage:
 *   node scripts/fleet-snapshot-push.mjs --once
 *   node scripts/fleet-snapshot-push.mjs --interval 5000
 *
 * Env / flags:
 *   FLEET_STATUS_URL   --source     default http://127.0.0.1:8765/status.json
 *   FLEET_GATEWAY_URL  --gateway    default https://app.health-tracker.co.uk
 *   FLEET_TELEMETRY_SECRET / TUI_GATEWAY_SECRET   --secret
 */
import process from 'node:process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns';
import { execFileSync, spawn } from 'node:child_process';

// Cloudflare dual-stack: ensure IPv4 is preferred over broken IPv6 routes on macOS
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

const PROTECTED_PROCESSES = new Set([
  'kernel_task',
  'launchd',
  'WindowServer',
  'loginwindow',
  'SystemUIServer',
  'Finder',
  'Dock',
  'Terminal',
  'iTerm2',
  'sshd',
]);

const SEND_TOOLS = new Set(['opencode', 'commandcode']);
const VSCODE_SEND_HELPER = path.join(os.homedir(), '.config', 'health-tracker', 'fleet-vscode-screen-send.mjs');
const SEND_LOG = path.join(os.homedir(), 'Library', 'Logs', 'fleet-send.log');
const WATCH_STATE = path.join(os.homedir(), '.local', 'state', 'agent-watch', 'state.json');
const ACTION_RECEIPTS = path.join(os.homedir(), '.local', 'state', 'health-tracker', 'fleet-action-receipts.json');
const SEND_STATE_MAX_AGE_MS = 5 * 60 * 1000;
const sendRunning = new Map();

export function getArg(name, fallback = '') {
  const argv = process.argv;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      // `--source URL` (space form) as well as bare boolean flags.
      return next && !next.startsWith('--') ? next : '1';
    }
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
  }
  return fallback;
}

export function readSecretFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const out = {};
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 1) continue;
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    }
    return out;
  } catch {
    return {};
  }
}

function cleanSendMessage(raw) {
  return String(raw || '').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim();
}

function findCommandCodeFile(sessionId, home) {
  const root = path.join(home, '.commandcode', 'projects');
  const hits = [];
  try {
    for (const dir of fs.readdirSync(root)) {
      let files = [];
      try {
        files = fs.readdirSync(path.join(root, dir));
      } catch {
        continue;
      }
      for (const file of files) {
        if (file.endsWith('.jsonl') && !file.endsWith('.checkpoints.jsonl') && file.startsWith(sessionId)) {
          hits.push(path.join(root, dir, file));
        }
      }
    }
  } catch {
    return null;
  }
  return hits.length === 1 ? hits[0] : null;
}

function sendSessionError(tool, sessionId, watchStatePath, now = Date.now()) {
  let state;
  let stat;
  try {
    stat = fs.statSync(watchStatePath);
    state = JSON.parse(fs.readFileSync(watchStatePath, 'utf8'));
  } catch {
    return 'Watcher state unavailable';
  }
  const heartbeat = Number(state.heartbeat) || 60;
  const lastRun = Number(state.last_run);
  const maxAgeMs = Math.max(180, 3 * heartbeat) * 1000;
  if (!Number.isFinite(lastRun) || now - lastRun * 1000 > maxAgeMs || now - stat.mtimeMs > SEND_STATE_MAX_AGE_MS) {
    return 'Watcher state is stale; refusing to send';
  }
  const sessions = state.sessions && typeof state.sessions === 'object' && Array.isArray(state.sessions[tool])
    ? state.sessions[tool]
    : [];
  const matches = sessions.filter((session) => session && String(session.id) === sessionId &&
    (!session.tool || String(session.tool) === tool));
  if (matches.length !== 1) return 'Session not found or ambiguous in watcher state';
  if (matches[0].busy !== false) return 'Refused: session is busy or its state is unknown';
  return null;
}

function appendSendLog(sendLogPath, line) {
  try {
    fs.mkdirSync(path.dirname(sendLogPath), { recursive: true });
    fs.appendFileSync(sendLogPath, `${new Date().toISOString()} ${line}\n`);
  } catch (err) {
    console.error(`[fleet-send] unable to write send log: ${err.message}`);
  }
}

function startVscodeSend({ id, at, sessionId, message, key, home, spawnImpl, sendLogPath, helperPath }) {
  const refuse = (text) => ({ id, ok: false, message: text, at });
  if (!fs.existsSync(helperPath)) return refuse('VS Code sender helper is missing');

  fs.mkdirSync(path.dirname(sendLogPath), { recursive: true });
  const logFd = fs.openSync(sendLogPath, 'a');
  let child;
  try {
    child = spawnImpl(process.execPath, [helperPath], {
      detached: true,
      stdio: ['pipe', 'pipe', logFd],
      cwd: home,
    });
  } finally {
    fs.closeSync(logFd);
  }
  sendRunning.set(key, child);
  child.unref();
  child.on('error', (err) => {
    if (sendRunning.get(key) === child) sendRunning.delete(key);
    appendSendLog(sendLogPath, `vscode ${sessionId.slice(0, 8)} spawn error: ${err.message}`);
  });
  child.on('exit', (code) => {
    if (sendRunning.get(key) === child) sendRunning.delete(key);
    appendSendLog(sendLogPath, `vscode ${sessionId.slice(0, 8)} chars=${message.length} exit=${code}`);
  });

  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      finish(refuse('VS Code sender did not acknowledge within 60 seconds; status is uncertain and further sends are blocked until it exits'));
    }, 60_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      child.stdout.destroy();
      try {
        const ack = JSON.parse(buffer.slice(0, newline));
        if (ack.ok !== true) {
          finish(refuse(`VS Code send failed: ${String(ack.error || 'sender rejected the message').slice(0, 180)}`));
          return;
        }
        const warning = ack.warning ? `; watcher tracking warning: ${String(ack.warning).slice(0, 160)}` : '';
        finish({
          id,
          ok: true,
          message: `${String(ack.message || `Submitted to VS Code session ${sessionId.slice(0, 8)}`)}${warning}. The Brief updates within about a minute`,
          at,
        });
      } catch {
        finish(refuse('VS Code sender returned an invalid acknowledgement'));
      }
    });
    child.on('error', (err) => finish(refuse(`VS Code sender failed to start: ${err.message}`)));
    child.stdin.on('error', (err) => finish(refuse(`VS Code sender input failed: ${err.message}`)));
    child.on('exit', (code) => {
      if (!settled) finish(refuse(`VS Code sender exited before acknowledging (code ${code})`));
    });
    child.stdin.end(JSON.stringify({ sessionId, message }));
  });
}

async function startSendMessage(action, id, at, { home, watchStatePath, sendLogPath, helperPath, spawnImpl }) {
  const tool = String(action.tool || '');
  const rowId = String(action.rowId || '');
  const sessionId = String(action.sessionId || '');
  const message = cleanSendMessage(action.message);
  const refuse = (text) => ({ id, ok: false, message: text, at });

  if (!SEND_TOOLS.has(tool) && tool !== 'vscode') {
    return refuse(`Refused: send is not supported for ${tool || 'this tool'}`);
  }
  const match = rowId.match(/^watch:(vscode|commandcode|opencode):([A-Za-z0-9_-]{4,80})$/);
  if (!match || match[1] !== tool || match[2] !== sessionId) {
    return refuse('Refused: target does not match the watcher row');
  }
  if (!message || message.length > 2000) return refuse('Refused: message must be 1-2000 characters');

  const key = `${tool}:${sessionId}`;
  if (sendRunning.has(key)) return refuse('A message is already running in this session');
  const stateError = sendSessionError(tool, sessionId, watchStatePath);
  if (stateError) return { ...refuse(stateError), deferred: true };

  if (tool === 'vscode') {
    return startVscodeSend({ id, at, sessionId, message, key, home, spawnImpl, sendLogPath, helperPath });
  }

  let args;
  if (tool === 'opencode') {
    args = ['run', '--session', sessionId, '--auto', '--', message];
  } else {
    const sessionFile = findCommandCodeFile(sessionId, home);
    if (!sessionFile) return refuse('Refused: session file not found or ambiguous');
    args = ['--session', sessionFile, '-p', '--yolo', '--', message];
  }

  const binary = tool === 'opencode'
    ? path.join(home, '.opencode', 'bin', 'opencode')
    : path.join(home, '.local', 'bin', 'cmd');
  if (!fs.existsSync(binary)) return refuse(`${tool} CLI is missing`);
  fs.mkdirSync(path.dirname(sendLogPath), { recursive: true });
  const child = spawnImpl(binary, args, {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
    cwd: home,
  });
  sendRunning.set(key, child);
  child.on('error', (err) => {
    if (sendRunning.get(key) === child) sendRunning.delete(key);
    appendSendLog(sendLogPath, `${tool} ${sessionId.slice(0, 8)} spawn error: ${err.message}`);
  });
  child.on('exit', (code) => {
    if (sendRunning.get(key) === child) sendRunning.delete(key);
    appendSendLog(sendLogPath, `${tool} ${sessionId.slice(0, 8)} chars=${message.length} exit=${code}`);
  });
  child.unref();
  return { id, ok: true, message: `Started send to ${tool} session ${sessionId.slice(0, 8)}; the Brief updates within about a minute`, at };
}

function runCmd(cmd, args = [], timeout = 2500) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }) || '';
  } catch {
    return '';
  }
}

export function collectMacSystemStatus({ lastActionResult = null, reporterStopPending = false } = {}) {
  const home = os.homedir();
  const totalMemBytes = os.totalmem();
  const totalGb = Number((totalMemBytes / (1024 ** 3)).toFixed(1));

  // 1. Automation switches
  const fleetdOut = runCmd('/usr/bin/pgrep', ['-fl', 'tooling/fleetd.py']).trim();
  const fleetdPids = fleetdOut
    .split('\n')
    .map((l) => l.trim().split(/\s+/)[0])
    .filter((p) => /^\d+$/.test(p));

  const statusSrvOut = runCmd('/usr/bin/pgrep', ['-fl', 'fleet-status.py.*--serve']).trim();
  const statusSrvPids = statusSrvOut
    .split('\n')
    .map((l) => l.trim().split(/\s+/)[0])
    .filter((p) => /^\d+$/.test(p));

  const launchctlOut = runCmd('/bin/launchctl', ['list']);
  const snapshotLoaded = !reporterStopPending && /co\.health-tracker\.fleet-snapshot/.test(launchctlOut);
  const sageSyncLoaded = /sage-sync/i.test(launchctlOut);

  const httpOut = runCmd('/usr/bin/pgrep', ['-fl', 'http\\.server']).trim();
  const httpPorts = [];
  const httpPids = [];
  if (httpOut) {
    for (const line of httpOut.split('\n')) {
      const pid = line.trim().split(/\s+/)[0];
      if (/^\d+$/.test(pid)) httpPids.push(pid);
      const m = line.match(/http\.server\s+(\d+)/);
      if (m) httpPorts.push(m[1]);
    }
  }

  const switches = [
    {
      id: 'fleetd',
      label: 'Fleetd (Sage PM daemon)',
      on: fleetdPids.length > 0,
      detail: fleetdPids.length > 0 ? `Running (PID ${fleetdPids.join(', ')})` : 'Off (paused)',
      toggleable: true,
    },
    {
      id: 'fleet_snapshot',
      label: 'Fleet Snapshot Reporter (launchd)',
      on: snapshotLoaded || !reporterStopPending,
      detail: reporterStopPending
        ? 'Stopping launchd agent…'
        : snapshotLoaded
          ? `Loaded (PID ${process.pid}, pushing every 5s)`
          : `Running once (PID ${process.pid})`,
      toggleable: true,
    },
    {
      id: 'fleet_status_srv',
      label: 'Local Fleet Status Server (:8765)',
      on: statusSrvPids.length > 0,
      detail: statusSrvPids.length > 0 ? `Serving 127.0.0.1:8765 (PID ${statusSrvPids.join(', ')})` : 'Off',
      toggleable: true,
    },
    {
      id: 'sage_sync',
      label: 'Figma Sage Sync (launchd)',
      on: sageSyncLoaded,
      detail: sageSyncLoaded ? 'Loaded in launchd' : 'Off (unloaded)',
      toggleable: fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'com.sage.figma-sync.plist')) ||
        fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'co.sage.sync.plist')),
    },
    {
      id: 'http_servers',
      label: 'Stale Python http.server listeners',
      on: httpPids.length > 0,
      detail: httpPids.length > 0
        ? `${httpPids.length} running (ports: ${httpPorts.slice(0, 8).join(', ') || 'various'})`
        : '0 running (clean)',
      toggleable: httpPids.length > 0,
    },
  ];

  // 2. Memory via vm_stat + sysctl vm.swapusage
  const vmStat = runCmd('/usr/bin/vm_stat');
  const pageSizeMatch = vmStat.match(/page size of (\d+) bytes/i);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;
  const parsePages = (label) => {
    const m = vmStat.match(new RegExp(`${label}:\\s+(\\d+)`, 'i'));
    return m ? Number(m[1]) : 0;
  };
  const freePages = parsePages('Pages free') + parsePages('Pages speculative');
  const activePages = parsePages('Pages active');
  const wiredPages = parsePages('Pages wired down');
  const compressedPages = parsePages('Pages occupied by compressor');
  const toGb = (pages) => Number(((pages * pageSize) / (1024 ** 3)).toFixed(1));
  const wiredGb = toGb(wiredPages);
  const compressedGb = toGb(compressedPages);
  const activeGb = toGb(activePages);
  const freeGb = Math.max(0, Number((totalGb - (wiredGb + compressedGb + activeGb)).toFixed(1)) || toGb(freePages));
  const usedGb = Number(Math.min(totalGb, Math.max(0, totalGb - freeGb)).toFixed(1));
  const usedPct = totalGb > 0 ? Math.round((usedGb / totalGb) * 100) : 0;

  const swapOut = runCmd('/usr/sbin/sysctl', ['-n', 'vm.swapusage']);
  const swapUsedMatch = swapOut.match(/used\s*=\s*([\d.]+)M/i);
  const swapUsedMb = swapUsedMatch ? Math.round(Number(swapUsedMatch[1])) : 0;

  // 3. Disk via df -Pk /
  const dfOut = runCmd('/bin/df', ['-Pk', '/']);
  let totalGib = 0;
  let usedGib = 0;
  let availGib = 0;
  let diskUsedPct = 0;
  const dfLines = dfOut.trim().split('\n');
  if (dfLines.length >= 2) {
    const cols = dfLines[dfLines.length - 1].trim().split(/\s+/);
    if (cols.length >= 5) {
      totalGib = Number((Number(cols[1]) / (1024 * 1024)).toFixed(0)) || 0;
      usedGib = Number((Number(cols[2]) / (1024 * 1024)).toFixed(0)) || 0;
      availGib = Number((Number(cols[3]) / (1024 * 1024)).toFixed(0)) || 0;
      diskUsedPct = parseInt(cols[4], 10) || (totalGib > 0 ? Math.round((usedGib / totalGib) * 100) : 0);
    }
  }

  // 4. Top processes by CPU & Memory
  const psCpu = runCmd('/bin/ps', ['-Ao', 'pid=,user=,pcpu=,pmem=,rss=,comm=,args=', '-r']);
  const psMem = runCmd('/bin/ps', ['-Ao', 'pid=,user=,pcpu=,pmem=,rss=,comm=,args=', '-m']);
  const seenPids = new Set();
  const processes = [];
  const currentUser = os.userInfo().username;

  for (const block of [psCpu, psMem]) {
    for (const rawLine of block.split('\n').slice(0, 18)) {
      const m = rawLine.trim().match(/^(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!pid || seenPids.has(pid) || pid === process.pid) continue;
      const user = m[2];
      const cpuPct = Number(Number(m[3]).toFixed(1));
      const memPct = Number(Number(m[4]).toFixed(1));
      const rssMb = Math.round(Number(m[5]) / 1024);
      if (cpuPct < 0.5 && rssMb < 60 && processes.length >= 10) continue;
      seenPids.add(pid);
      const commBase = path.basename(m[6]);
      const fullArgs = m[7].trim();
      const killable = user === currentUser && pid > 100 && !PROTECTED_PROCESSES.has(commBase);
      processes.push({
        pid,
        name: commBase,
        command: fullArgs.slice(0, 200),
        cpuPct,
        memPct,
        rssMb,
        killable,
      });
    }
  }
  processes.sort((a, b) => (b.cpuPct * 3 + b.rssMb / 100) - (a.cpuPct * 3 + a.rssMb / 100));

  return {
    hostname: os.hostname(),
    collectedAt: new Date().toISOString(),
    reporterOnline: !reporterStopPending,
    switches,
    resources: {
      cpuCount: os.cpus().length,
      loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
      memory: {
        totalGb,
        usedGb,
        wiredGb,
        compressedGb,
        freeGb,
        usedPct,
        swapUsedMb,
      },
      disk: {
        totalGib,
        usedGib,
        availGib,
        usedPct: diskUsedPct,
      },
    },
    processes: processes.slice(0, 18),
    lastActionResult,
  };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** Last `maxLines` lines of a log file (bounded tail read, control-stripped). */
export function tailLogLines(filePath, maxLines = 25, maxChars = 220) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return [];
    const readBytes = Math.min(stat.size, 262144);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);
      return buf.toString('utf8')
        .split(/\r?\n/)
        .map((l) => l.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').slice(0, maxChars))
        .filter(Boolean)
        .slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/**
 * Agent-watch section for the Fleet page's Watch tab. fleet-status.py only
 * publishes a thin `watcher` block; the rich state (machines, sessions,
 * remote sessions, blocked queue, reaper) lives in the watcher's own state
 * files on this Mac. Allowlisted picks only — the gateway re-caps every
 * field at its border. Never throws: a missing file is an empty section,
 * and the snapshot push must not die for a tab.
 */
export function collectAgentWatch({ home = os.homedir(), now = Date.now() } = {}) {
  const watchDir = path.join(home, '.local', 'state', 'agent-watch');
  const state = readJsonSafe(path.join(watchDir, 'state.json')) || {};
  const blockedRaw = readJsonSafe(path.join(watchDir, 'blocked.json')) || {};
  const reaperRaw = readJsonSafe(path.join(watchDir, 'reaper.json')) || {};
  const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj?.[k] ?? null]));
  const MACHINE_KEYS = [
    'name', 'ok', 'cores', 'physical_cores', 'cpu_model', 'cpu_sample_sec',
    'load1', 'load5', 'load15', 'cpu_breakdown', 'cpu_topology', 'top_processes',
    'pressure', 'psi', 'psi_io', 'psi_summary', 'swap', 'si_mb_per_sec', 'so_mb_per_sec', 'swapout_mb',
    'mem_total_mb', 'mem_available_mb', 'mem_used_mb', 'mem_used_pct',
    'swap_total_mb', 'swap_used_mb',
    'disk_total_mb', 'disk_used_mb', 'disk_available_mb', 'disk_reserved_mb',
    'disk_free_gb', 'disk_pct', 'disk', 'uptime_sec', 'cpu_package_power_w', 'power',
    'igpu', 'battery', 'smart', 'thermals', 'screen', 'gpu', 'warnings',
    'collected_at', 'collectedAt', 'poll_interval_sec', 'stale_after_sec',
  ];
  const machines = (Array.isArray(state.machines) ? state.machines : []).slice(0, 6).map((m) => ({
    ...pick(m, MACHINE_KEYS),
    cpuPct: m?.cpu_pct ?? m?.cpuPct ?? null,
    load1: m?.load1 ?? null,
    load5: m?.load5 ?? null,
    load15: m?.load15 ?? null,
    memTotalMb: m?.mem_total_mb ?? m?.memTotalMb ?? null,
    memUsedMb: m?.mem_used_mb ?? m?.memUsedMb ?? null,
    memAvailableMb: m?.mem_available_mb ?? m?.memAvailableMb ?? null,
    swapUsedMb: m?.swap_used_mb ?? m?.swapUsedMb ?? null,
    swapTotalMb: m?.swap_total_mb ?? m?.swapTotalMb ?? null,
    diskPct: m?.disk_pct ?? m?.diskPct ?? null,
    diskTotalMb: m?.disk_total_mb ?? null,
    diskUsedMb: m?.disk_used_mb ?? null,
    diskAvailableMb: m?.disk_available_mb ?? null,
    diskReservedMb: m?.disk_reserved_mb ?? null,
    diskFreeGb: m?.disk_free_gb ?? null,
    stallMem: m?.stall_mem ?? m?.stallMem ?? m?.psi ?? m?.mem_stall ?? null,
    stallIo: m?.stall_io ?? m?.stallIo ?? m?.psi_io ?? m?.io_stall ?? null,
    checkedAt: m?.checked_at ?? m?.checkedAt ?? null,
  }));
  const sessions = [];
  if (state.sessions && typeof state.sessions === 'object') {
    for (const [tool, list] of Object.entries(state.sessions)) {
      if (!Array.isArray(list)) continue;
      for (const s of list) {
        if (!s || typeof s !== 'object') continue;
        sessions.push({
          tool: String(s.tool || tool),
          id: s.id ?? null,
          title: s.title ?? null,
          model: s.model ?? null,
          busy: Boolean(s.busy),
          lastActivity: s.last_activity ?? null,
          branch: s.branch ?? null,
          project: s.project ?? null,
          why: s.why ?? null,
          ticket: s.ticket ?? null,
        });
      }
    }
  }
  const remoteSessions = (Array.isArray(state.remote_sessions) ? state.remote_sessions : []).slice(0, 30).map((s) => ({
    tool: s?.tool ?? null,
    id: s?.id ?? null,
    title: s?.title ?? null,
    model: s?.model ?? null,
    busy: Boolean(s?.busy),
    host: s?.host ?? null,
    where: s?.where ?? null,
    project: s?.project ?? null,
    branch: s?.branch ?? null,
    lastActivity: s?.last ?? null,
    why: s?.why ?? null,
    ticket: s?.ticket ?? null,
  }));
  const watches = (Array.isArray(state.watches) ? state.watches : []).slice(0, 40).map((w) => ({
    id: w?.id ?? null,
    target: w?.target && typeof w.target === 'object' ? w.target : {},
    state: w?.state ?? null,
    remindersUsed: w?.remindersUsed ?? w?.reminders_used ?? null,
    reminderLimit: w?.reminderLimit ?? w?.reminder_limit ?? null,
    ticket: w?.ticket ?? w?.target?.ticket ?? null,
  }));
  const refreshRaw = state.refreshIntervalSec ?? state.refresh_interval_s ?? null;
  const refreshIntervalSec = Number.isInteger(Number(refreshRaw))
    ? Math.max(15, Math.min(300, Number(refreshRaw)))
    : null;
  const machineAlerts = {};
  if (state.machine_alerts && typeof state.machine_alerts === 'object') {
    for (const [name, alerts] of Object.entries(state.machine_alerts)) {
      const details = alerts && typeof alerts === 'object'
        ? Object.values(alerts).map((a) => a?.detail || a?.active).filter(Boolean).slice(0, 3)
        : [];
      if (details.length) machineAlerts[name] = details;
    }
  }
  const dash = state.dashboard && typeof state.dashboard === 'object' ? state.dashboard : {};
  const dashboard = {
    paused: Boolean(dash.paused),
    capacityOk: Boolean(dash.capacity_ok),
    backlogCounts: dash.backlog && typeof dash.backlog === 'object' ? dash.backlog.counts || {} : {},
    projectCounts: dash.project && typeof dash.project === 'object' ? dash.project.counts || {} : {},
    freeModels: (Array.isArray(dash.free?.models) ? dash.free.models : []).slice(0, 8).map((m) => ({
      tool: m?.tool ?? null,
      model: m?.model ?? null,
      where: m?.where ?? null,
      sessions: m?.sessions ?? null,
      busy: m?.busy ?? null,
      stateStatus: m?.state_status ?? null,
    })),
  };
  const lastRunSec = Number(state.last_run) || 0;
  return {
    collectedAt: new Date(now).toISOString(),
    lastRun: lastRunSec ? new Date(lastRunSec * 1000).toISOString() : null,
    heartbeat: Number(state.heartbeat) || 0,
    machines,
    projects: (Array.isArray(state.projects) ? state.projects : []).slice(0, 12).map((p) => ({
      name: p?.name ?? p?.project ?? null,
      status: p?.status ?? null,
      paused: Boolean(p?.paused),
      counts: p?.counts && typeof p.counts === 'object' ? p.counts : {},
      updatedAt: p?.updated_at ?? p?.updatedAt ?? null,
    })),
    alerts: (Array.isArray(state.alerts) ? state.alerts : []).slice(0, 20).map((al) => (
      typeof al === 'string'
        ? { title: al }
        : { severity: al?.severity ?? null, source: al?.source ?? null, title: al?.title ?? al?.detail ?? null, detail: al?.detail ?? null, at: al?.at ?? null }
    )),
    sessions: sessions.slice(0, 40),
    remoteSessions,
    watches,
    refreshIntervalSec,
    machineAlerts,
    dashboard,
    blocked: {
      at: Number(blockedRaw.at) ? new Date(Number(blockedRaw.at) * 1000).toISOString() : null,
      items: (Array.isArray(blockedRaw.blocked) ? blockedRaw.blocked : []).slice(0, 15).map((b) => pick(b, ['number', 'title', 'project', 'reason', 'kind', 'since', 'next', 'url'])),
    },
    reaper: {
      headlessNow: reaperRaw.headless_now ?? null,
      lastFreedMb: reaperRaw.last_freed_mb ?? null,
      lastKilled: reaperRaw.last_killed ?? null,
      lastRun: reaperRaw.last_run ?? null,
      lastKilledAt: reaperRaw.last_kill_at ?? null,
      history: (Array.isArray(reaperRaw.history) ? reaperRaw.history : []).slice(-5).map((h) => ({
        at: h?.at ?? null,
        freedMb: h?.freed_mb ?? null,
        killed: h?.killed ?? null,
        reasons: Array.isArray(h?.reasons) ? h.reasons.slice(0, 3) : [],
      })),
    },
    logs: {
      send: tailLogLines(path.join(home, 'Library', 'Logs', 'fleet-send.log')),
      slots: tailLogLines(path.join(home, '.fleet', 'slots', 'history.log')),
      history: tailLogLines(path.join(watchDir, 'history.jsonl')),
    },
  };
}

export async function executeMacAction(action, options = {}) {
  const at = new Date().toISOString();
  if (!action || typeof action !== 'object') {
    return { id: '', ok: false, message: 'Invalid action', at };
  }
  const id = String(action.id || '');
  const home = options.home || os.homedir();
  const watchStatePath = options.watchStatePath || WATCH_STATE;
  const sendLogPath = options.sendLogPath || SEND_LOG;
  const helperPath = options.helperPath || VSCODE_SEND_HELPER;
  const spawnImpl = options.spawnImpl || spawn;
  try {
    if (action.type === 'send_message') {
      return await startSendMessage(action, id, at, {
        home,
        watchStatePath,
        sendLogPath,
        helperPath,
        spawnImpl,
      });
    }

    if (action.type === 'toggle_switch') {
      const target = String(action.target || '');
      const turnOn = String(action.state || '') === 'on';

      if (target === 'fleetd') {
        if (turnOn) {
          spawn('/bin/sh', [
            '-c',
            'tmux has-session -t fleetd 2>/dev/null || tmux new-session -d -s fleetd "cd /Users/chiwah/src/work/sage-prototypes && /opt/homebrew/bin/python3 -u tooling/fleetd.py >> .work/fleetd.log 2>&1"',
          ], { detached: true, stdio: 'ignore' }).unref();
          return { id, ok: true, message: 'Started fleetd in tmux session "fleetd"', at };
        }
        runCmd('/usr/bin/pkill', ['-f', 'tooling/fleetd.py']);
        runCmd('/opt/homebrew/bin/tmux', ['kill-session', '-t', 'fleetd']);
        return { id, ok: true, message: 'Stopped fleetd daemon', at };
      }

      if (target === 'fleet_status_srv') {
        if (turnOn) {
          spawn('/bin/sh', [
            '-c',
            'nohup /opt/homebrew/bin/python3 /Users/chiwah/src/work/_process/bin/fleet-status.py --root /Users/chiwah/src/work/sage-prototypes --serve --port 8765 >/dev/null 2>&1 &',
          ], { detached: true, stdio: 'ignore' }).unref();
          return { id, ok: true, message: 'Started fleet-status.py on port 8765', at };
        }
        runCmd('/usr/bin/pkill', ['-f', 'fleet-status.py.*--serve']);
        return { id, ok: true, message: 'Stopped fleet-status.py (:8765)', at };
      }

      if (target === 'http_servers') {
        runCmd('/usr/bin/pkill', ['-f', 'http\\.server']);
        return { id, ok: true, message: 'Killed stale python http.server listeners', at };
      }

      if (target === 'sage_sync') {
        const plistCandidates = [
          path.join(home, 'Library', 'LaunchAgents', 'com.sage.figma-sync.plist'),
          path.join(home, 'Library', 'LaunchAgents', 'co.sage.sync.plist'),
        ].filter((p) => fs.existsSync(p));
        if (!plistCandidates.length) {
          return { id, ok: false, message: 'No sage-sync plist found in ~/Library/LaunchAgents', at };
        }
        for (const p of plistCandidates) {
          runCmd('/bin/launchctl', [turnOn ? 'load' : 'unload', p]);
        }
        return { id, ok: true, message: `${turnOn ? 'Loaded' : 'Unloaded'} sage-sync LaunchAgent`, at };
      }

      if (target === 'fleet_snapshot' && !turnOn) {
        const plist = path.join(home, 'Library', 'LaunchAgents', 'co.health-tracker.fleet-snapshot.plist');
        spawn('/bin/sh', ['-c', `sleep 1.5 && /bin/launchctl unload "${plist}"`], {
          detached: true,
          stdio: 'ignore',
        }).unref();
        return { id, ok: true, message: 'Unloading co.health-tracker.fleet-snapshot LaunchAgent', at, stoppingReporter: true };
      }

      return { id, ok: false, message: `Unsupported switch toggle: ${target}`, at };
    }

    // #2188: on-demand allowance check with a one-hour automatic cooldown.
    if (action.type === 'allowance_refresh') {
      const nowMs = typeof options.now === 'number' ? options.now
        : (options.now instanceof Date ? options.now.getTime() : Date.now());
      const allowancePath = options.allowancePath
        || process.env.FLEET_ALLOWANCE_PATH
        || path.join(home, '.fleet', 'allowance.json');
      const priorityPath = options.priorityPath
        || process.env.FLEET_AGENT_PRIORITY_PATH
        || path.join(home, '.fleet', 'agent-priority.json');
      const run = options.runCmd || runCmd;
      const force = action.force === true;
      const pool = typeof action.pool === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(action.pool)
        ? action.pool : '';
      const COOLDOWN_MS = 3600 * 1000;
      const current = readJsonSafe(allowancePath) || {};
      const lastStamp = String(current.last_allowance_check_at || current.lastAllowanceCheckAt || '');
      const lastMs = Date.parse(lastStamp);
      if (!force && Number.isFinite(lastMs) && lastMs + COOLDOWN_MS > nowMs) {
        const nextAutoCheckAt = new Date(lastMs + COOLDOWN_MS).toISOString();
        return {
          id, ok: true, skipped: 'cooldown', nextAutoCheckAt,
          message: `Allowance check paused until ${nextAutoCheckAt}`, at,
        };
      }
      const toolingCandidates = [
        options.toolingDir,
        process.env.FLEET_SAGE_TOOLING_ROOT,
        process.env.FLEET_ALLOWANCE_TOOLING_DIR,
        path.join(home, '.fleet', 'runtime', 'tooling', 'fleet'),
        path.join(home, 'sage-prototypes', 'tooling', 'fleet'),
        path.join(home, 'src', 'work', 'sage-prototypes', 'tooling', 'fleet'),
        path.join(home, 'src', 'sage-prototypes', 'tooling', 'fleet'),
      ].filter(Boolean);
      const toolingDir = toolingCandidates.find((dir) =>
        fs.existsSync(path.join(dir, 'fleet-model-doctor.py'))
        && fs.existsSync(path.join(dir, 'allowance-manager.py'))
        && fs.existsSync(path.join(dir, 'agent-prioritizer.py')));
      if (!toolingDir) {
        return { id, ok: false, message: 'Allowance tooling is not installed', at };
      }
      const python = process.env.PYTHON || 'python3';
      const doctor = path.join(toolingDir, 'fleet-model-doctor.py');
      const manager = path.join(toolingDir, 'allowance-manager.py');
      const sources = path.join(toolingDir, 'allowance-sources.py');
      const prioritizer = path.join(toolingDir, 'agent-prioritizer.py');
      const checkedAt = new Date(nowMs).toISOString();
      const failures = [];
      if (pool && fs.existsSync(sources)) {
        // Pool-scoped fast refresh: only the clicked pool's source, then
        // publish and push immediately.
        const srcRun = run(python, [sources, '--apply', '--only', pool, '--force'], 120000);
        if (srcRun && srcRun.code && srcRun.code !== 0) {
          failures.push(`${pool} source check failed: ${String(srcRun.stderr || srcRun.stdout || '').slice(0, 120)}`);
        }
      } else {
        run(python, [doctor, '--apply'].concat(force ? ['--force-sources'] : pool ? ['--only', pool] : []), 180000);
      }
      run(python, [manager, '--state', allowancePath, '--sniff-errors'], 180000);
      const latest = readJsonSafe(allowancePath) || {};
      latest.last_allowance_check_at = checkedAt;
      try {
        fs.mkdirSync(path.dirname(allowancePath), { recursive: true });
        const tmp = `${allowancePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(latest, null, 2) + '\n', { mode: 0o600 });
        fs.renameSync(tmp, allowancePath);
      } catch (err) {
        failures.push(`timestamp write failed: ${err.message}`);
      }
      run(python, [prioritizer, 'publish', '--allowance', allowancePath, '--out', priorityPath], 120000);
      const produceCandidates = [
        options.produceScript,
        process.env.FLEET_SNAPSHOT_PRODUCE_SCRIPT,
        path.join(home, 'bin', 'fleet-snapshot-produce.py'),
        path.join(toolingDir, 'fleet-snapshot-produce.py'),
      ].filter(Boolean);
      const produceScript = produceCandidates.find((candidate) => fs.existsSync(candidate));
      if (produceScript) run(python, [produceScript], 180000);
      const pushCandidates = [
        options.pushScript,
        process.env.FLEET_SNAPSHOT_PUSH_SCRIPT,
        path.join(home, '.config', 'health-tracker', 'fleet-snapshot-push.mjs'),
        path.join(home, 'Health-tracker', 'scripts', 'fleet-snapshot-push.mjs'),
        path.join(home, 'src', 'Health-tracker', 'scripts', 'fleet-snapshot-push.mjs'),
        path.join(home, 'src', 'work', 'Health-tracker', 'scripts', 'fleet-snapshot-push.mjs'),
      ].filter(Boolean);
      const pushScript = pushCandidates.find((candidate) => fs.existsSync(candidate));
      if (pushScript) run(process.execPath, [pushScript, '--once', '--no-actions'], 180000);
      if (failures.length) {
        return {
          id, ok: false, checkedAt,
          message: `Allowance check finished with errors: ${failures.join('; ')}`, at,
        };
      }
      return { id, ok: true, message: `Allowance checked at ${checkedAt}`, checkedAt, at };
    }

    // M7 (#1555): settings mutations. Each calls the CANONICAL writer — the
    // gh-mirror gateway on Dell (POST /refresh-policy, /project-policy on
    // 127.0.0.1:8794) or gh for an owner marker — never a second writer of
    // the same file.
    if (action.type === 'set_refresh') {
      const interval = Number(action.interval_s);
      if (!Number.isInteger(interval) || interval < 15 || interval > 300) {
        return { id, ok: false, message: `Refused invalid interval ${action.interval_s}`, at };
      }
      const mirrorPort = String(process.env.GH_MIRROR_PORT || '8794').replace(/[^0-9]/g, '') || '8794';
      const mirrorUrl = `http://127.0.0.1:${mirrorPort}/refresh-policy`;
      const bodyJson = JSON.stringify({ interval_s: interval, actor: 'fleet-v14-settings' });
      const onDell = os.hostname().toLowerCase().includes('dell');
      const out = onDell
        ? runCmd('curl', ['-s', '-X', 'POST', '-H', 'Content-Type: application/json',
          '--max-time', '8', '-d', bodyJson, mirrorUrl], 15000)
        : runCmd('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'vps',
          `curl -s -X POST -H 'Content-Type: application/json' --max-time 8 ` +
          `-d '${bodyJson}' ${mirrorUrl}`], 15000);
      let parsed = null;
      try { parsed = JSON.parse(out); } catch { /* not json */ }
      if (!parsed || parsed.ok !== true) {
        return { id, ok: false, message: `Refresh policy write failed: ${String(out || 'no response').slice(0, 160)}`, at };
      }
      return { id, ok: true, message: `Refresh interval set to ${interval}s`, at };
    }

    if (action.type === 'cron_set_agent') {
      const machine = String(action.machine || '').trim().toLowerCase();
      const job = String(action.job || '').trim();
      const scope = String(action.scope || 'user').trim().toLowerCase();
      const agent = typeof action.agent === 'string' ? action.agent.trim() : '';
      const actor = String(action.actor || 'fleet-v14').trim();
      if (!/^(vps2|vps4|vps3|mac)$/.test(machine)
          || !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/.test(job)
          || !/^(user|system)$/.test(scope)
          || !/^(opencode|pi|codebuddy|freebuff|hermes):[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,159}$/.test(agent)
          || agent.includes('..') || agent.startsWith('/')
          || !/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,79}$/.test(actor)) {
        return { id, ok: false, message: 'Refused invalid cron set-agent action', at };
      }
      if (machine === 'vps3') {
        return { id, ok: false, message: 'VPS3 scheduled jobs are inventory-only', at };
      }
      if (machine === 'mac') {
        const sageRoot = process.env.FLEET_SAGE_ROOT
          || path.join(home, 'src', 'work', 'sage-prototypes');
        const sageCandidates = [
          sageRoot,
          path.join(home, 'src', 'work', 'sage-prototypes'),
          path.dirname(path.dirname(import.meta.dirname || process.cwd())),
        ];
        const localScript = sageCandidates
          .map((root) => path.join(root, 'tooling', 'fleet', 'cron-control.py'))
          .find((candidate) => fs.existsSync(candidate))
          || path.join(sageRoot, 'tooling', 'fleet', 'cron-control.py');
        if (!fs.existsSync(localScript)) {
          return { id, ok: false, message: 'Mac cron-control.py is not installed', at };
        }
        const out = runCmd(process.env.PYTHON || 'python3',
          [localScript, '--action', 'set-agent', '--machine', 'mac',
            '--job', job, '--scope', scope, '--agent', agent, '--actor', actor],
          60000);
        let parsed = null;
        try { parsed = JSON.parse(out); } catch { /* text result */ }
        if (parsed && parsed.ok !== true) {
          return { id, ok: false, message: parsed.error || 'Mac cron set-agent refused', at };
        }
        if (!String(out).trim()) {
          return { id, ok: false, message: 'Mac cron set-agent returned no result', at };
        }
        return { id, ok: true, message: `Agent set to ${agent} on ${job}`, at };
      }
      const payload = JSON.stringify({ machine, job, scope, action: 'set-agent', agent, actor });
      const out = runCmd('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'vps2',
        `curl -s -X POST -H 'Content-Type: application/json' --max-time 30 ` +
        `-d '${payload}' http://127.0.0.1:8792/cron/action`], 40000);
      let parsed = null;
      try { parsed = JSON.parse(out); } catch { /* not json */ }
      if (!parsed || parsed.ok !== true) {
        return { id, ok: false, message: parsed?.error || `Cron set-agent failed: ${String(out || 'no response').slice(0, 160)}`, at };
      }
      return { id, ok: true, message: `Agent set to ${agent} on ${job}`, at };
    }

    if (action.type === 'cron_change' || action.type === 'cron_check'
        || action.type === 'cron_pause' || action.type === 'cron_delete' || action.type === 'cron_refresh') {
      const type = action.type;
      const machine = String(action.machine || '').trim().toLowerCase();
      const job = String(action.job || 'all').trim();
      const scope = String(action.scope || 'system').trim().toLowerCase();
      const actor = String(action.actor || 'fleet-v14').trim().slice(0, 80);
      const sageRoot = process.env.FLEET_SAGE_ROOT
        || path.join(home, 'src', 'work', 'sage-prototypes');
      const sageCandidates = [
        sageRoot,
        path.join(home, 'src', 'work', 'sage-prototypes'),
        path.dirname(path.dirname(import.meta.dirname || process.cwd())),
      ];
      const localScript = sageCandidates
        .map((root) => path.join(root, 'tooling', 'fleet', 'cron-control.py'))
        .find((candidate) => fs.existsSync(candidate))
        || path.join(sageRoot, 'tooling', 'fleet', 'cron-control.py');

      if (type === 'cron_refresh') {
        if (!machine) {
          let refreshed = 0;
          const failures = [];
          if (fs.existsSync(localScript)) {
            const macOut = runCmd(process.env.PYTHON || 'python3',
              [localScript, '--json', '--machine', 'mac'], 15000);
            try {
              const doc = JSON.parse(macOut);
              if (doc && doc.schema === 'fleet-cron/v1') {
                const cache = path.join(home, '.fleet', 'mac-cron.json');
                fs.mkdirSync(path.dirname(cache), { recursive: true });
                fs.writeFileSync(cache, JSON.stringify(doc, null, 2) + '\n');
                refreshed += 1;
              } else {
                failures.push('Mac cron inventory unreadable');
              }
            } catch { failures.push('Mac cron inventory refresh failed'); }
          } else {
            failures.push('Mac cron-control.py is not installed');
          }
          for (const host of ['vps2', 'vps4']) {
            const hostScript = host === 'vps2'
              ? '/home/administrator/sage-prototypes/tooling/fleet/cron-control.py'
              : '/home/agentuser/sage-prototypes/tooling/fleet/cron-control.py';
            const hostOut = runCmd('/usr/bin/ssh',
              ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host,
                'python3', hostScript, '--action', 'refresh', '--machine', host, '--actor', actor],
              20000);
            try {
              const payload = JSON.parse(hostOut);
              if (payload && (payload.ok === true || payload.schema === 'fleet-cron/v1')) {
                refreshed += 1;
              } else {
                failures.push(`${host} cron inventory refresh failed`);
              }
            } catch {
              failures.push(`${host} cron inventory refresh failed`);
            }
          }
          const vps3Out = runCmd('/usr/bin/ssh',
            ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'vps3',
              'python3', '-c',
              'import json,subprocess; print(json.dumps({\"timers\":subprocess.check_output([\"systemctl\",\"list-timers\",\"--all\",\"--no-pager\",\"--output=json\"],text=True),\"crontab\":subprocess.run([\"crontab\",\"-l\"],capture_output=True,text=True).stdout}))'],
            20000);
          let vps3Refreshed = false;
          try {
            const payload = JSON.parse(vps3Out);
            vps3Refreshed = typeof payload.timers === 'string';
          } catch { /* VPS3 refresh is reported only after a parseable read */ }
          if (!vps3Refreshed) {
            failures.push('VPS3 cron inventory refresh failed');
          } else {
            refreshed += 1;
          }
          if (failures.length) {
            return { id, ok: false, message: `Cron refresh partial failure: ${failures.join('; ')}`, at };
          }
          return { id, ok: true, message: `Cron refresh read across ${refreshed} locations`, at };
        }
      }

      if (machine === 'mac') {
        if (!fs.existsSync(localScript)) {
          return { id, ok: false, message: 'Mac cron-control.py is not installed', at };
        }
        const args = [localScript];
        if (type === 'cron_change') {
          const interval = Number(action.interval_s);
          if (!Number.isInteger(interval)) {
            return { id, ok: false, message: `Refused invalid cron interval ${action.interval_s}`, at };
          }
          args.push('--action', 'change', '--machine', 'mac', '--job', job,
            '--scope', scope === 'system' ? 'system' : 'user', '--interval-s', String(interval), '--actor', actor);
        } else if (type === 'cron_check') {
          args.push('--action', 'check-now', '--machine', 'mac', '--job', job,
            '--scope', scope === 'system' ? 'system' : 'user', '--actor', actor);
        } else if (type === 'cron_pause') {
          args.push('--action', action.paused !== false ? 'pause' : 'resume',
            '--machine', 'mac', '--job', job,
            '--scope', scope === 'system' ? 'system' : 'user', '--actor', actor);
        } else if (type === 'cron_delete') {
          args.push('--action', 'delete', '--machine', 'mac', '--job', job,
            '--scope', scope === 'system' ? 'system' : 'user', '--actor', actor);
        } else if (type === 'cron_refresh') {
          args.push('--json', '--machine', 'mac');
        }
        const out = runCmd(process.env.PYTHON || 'python3', args, 60000);
        let parsed = null;
        try { parsed = JSON.parse(out); } catch { /* text result */ }
        if (parsed && parsed.schema === 'fleet-cron/v1') {
          const cache = path.join(home, '.fleet', 'mac-cron.json');
          fs.mkdirSync(path.dirname(cache), { recursive: true });
          fs.writeFileSync(cache, JSON.stringify(parsed, null, 2) + '\n');
          return { id, ok: true, message: 'Mac cron state refreshed', at };
        }
        if (parsed && parsed.ok !== true) {
          return { id, ok: false, message: parsed.error || 'Mac cron action refused', at };
        }
        if (!String(out).trim()) {
          return { id, ok: false, message: 'Mac cron action returned no result', at };
        }
        return { id, ok: true, message: String(out).trim().slice(0, 200), at };
      }

      if (machine === 'vps2' || machine === 'vps4') {
        const hostScript = machine === 'vps2'
          ? '/home/administrator/sage-prototypes/tooling/fleet/cron-control.py'
          : '/home/agentuser/sage-prototypes/tooling/fleet/cron-control.py';
        const remoteArgs = [hostScript];
        if (type === 'cron_change') {
          const interval = Number(action.interval_s);
          if (!Number.isInteger(interval)) {
            return { id, ok: false, message: `Refused invalid cron interval ${action.interval_s}`, at };
          }
          remoteArgs.push('--action', 'change', '--machine', machine, '--job', job,
            '--scope', scope, '--interval-s', String(interval), '--actor', actor);
        } else if (type === 'cron_check') {
          remoteArgs.push('--action', 'check-now', '--machine', machine, '--job', job,
            '--scope', scope, '--actor', actor);
        } else if (type === 'cron_pause') {
          remoteArgs.push('--action', action.paused !== false ? 'pause' : 'resume',
            '--machine', machine, '--job', job, '--scope', scope, '--actor', actor);
        } else if (type === 'cron_delete') {
          remoteArgs.push('--action', 'delete',
            '--machine', machine, '--job', job, '--scope', scope, '--actor', actor);
        } else if (type === 'cron_refresh') {
          remoteArgs.push('--json', '--machine', machine);
        }
        const out = runCmd('/usr/bin/ssh',
          ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', machine,
            'python3', ...remoteArgs],
          60000);
        let parsed = null;
        try { parsed = JSON.parse(out); } catch { /* text */ }
        if (parsed && parsed.schema === 'fleet-cron/v1') {
          return { id, ok: true, message: `${machine} cron state refreshed`, at };
        }
        if (parsed && parsed.ok === false) {
          return { id, ok: false, message: parsed.error || `${machine} cron action refused`, at };
        }
        if (!String(out).trim()) {
          return { id, ok: false, message: `${machine} cron action returned no result`, at };
        }
        return { id, ok: true, message: String(out).trim().slice(0, 200), at };
      }

      if (machine === 'vps3') {
        if (type === 'cron_refresh') {
          const out = runCmd('/usr/bin/ssh',
            ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'vps3',
              'python3', '-c',
              'import json,subprocess; print(json.dumps({\"timers\":subprocess.check_output([\"systemctl\",\"list-timers\",\"--all\",\"--no-pager\",\"--output=json\"],text=True),\"crontab\":subprocess.run([\"crontab\",\"-l\"],capture_output=True,text=True).stdout}))'],
            20000);
          try {
            const payload = JSON.parse(out);
            if (typeof payload.timers !== 'string') throw new Error('missing timers');
            return { id, ok: true, message: 'VPS3 cron inventory refreshed', at };
          } catch {
            return { id, ok: false, message: 'VPS3 cron inventory refresh failed', at };
          }
        }
        return { id, ok: false, message: 'VPS3 scheduled jobs are inventory-only', at };
      }
    }

    if (action.type === 'set_project_policy') {
      const slug = String(action.slug || '').trim().toLowerCase();
      const tier = String(action.tier || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug) || !['urgent', 'priority', 'normal', 'paused', 'archived'].includes(tier)) {
        return { id, ok: false, message: `Refused invalid project policy ${slug}/${tier}`, at };
      }
      const mirrorPort = String(process.env.GH_MIRROR_PORT || '8794').replace(/[^0-9]/g, '') || '8794';
      const mirrorUrl = `http://127.0.0.1:${mirrorPort}/project-policy`;
      const payload = JSON.stringify({ slug, tier, actor: 'fleet-v14-settings' });
      const onDell = os.hostname().toLowerCase().includes('dell');
      const out = onDell
        ? runCmd('curl', ['-s', '-X', 'POST', '-H', 'Content-Type: application/json',
          '--max-time', '8', '-d', payload, mirrorUrl], 15000)
        : runCmd('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'vps',
          `curl -s -X POST -H 'Content-Type: application/json' --max-time 8 ` +
          `-d '${payload}' ${mirrorUrl}`], 15000);
      let parsed = null;
      try { parsed = JSON.parse(out); } catch { /* not json */ }
      if (!parsed || parsed.ok !== true) {
        return { id, ok: false, message: `Project policy write failed: ${String(out || 'no response').slice(0, 160)}`, at };
      }
      // Best-effort immediate snapshot rebuild on Dell so the next push reflects the new tier right away.
      try {
        const produce = path.join(home, 'bin', 'fleet-snapshot-produce.py');
        if (onDell && fs.existsSync(produce)) {
          runCmd(process.env.PYTHON || 'python3', [produce], 20000);
        }
      } catch { /* non-fatal; scheduled timer rebuilds shortly */ }
      return { id, ok: true, message: `Project ${slug} set to ${tier}`, at };
    }

    if (action.type === 'set_watch') {
      // "Watch" is the agent-watch launchd job (com.chiwah.agent-watch): the
      // collector that feeds the fleet page. Toggling it is a launchctl
      // load/unload of that job — never the #102 dispatch switch.
      const on = action.on === true;
      const plist = path.join(home, 'Library', 'LaunchAgents', 'com.chiwah.agent-watch.plist');
      if (!fs.existsSync(plist)) {
        return { id, ok: false, message: 'agent-watch LaunchAgent is not installed', at };
      }
      runCmd('/bin/launchctl', [on ? 'load' : 'unload', plist], 15000);
      const listed = runCmd('/bin/launchctl', ['list'], 10000);
      const running = String(listed).includes('com.chiwah.agent-watch');
      if (running !== on) {
        return { id, ok: false, message: `Watch did not ${on ? 'start' : 'stop'} (launchctl state unchanged)`, at };
      }
      return { id, ok: true, message: on ? 'Watching on (agent-watch loaded)' : 'Watching off (agent-watch unloaded)', at };
    }

    if (action.type === 'set_dispatch') {
      // The #102 kill switch is the `dispatch:paused` label on the Dispatch
      // status issue. gh is the canonical writer for a label.
      const paused = action.paused === true;
      const args = paused
        ? ['issue', 'edit', '102', '--repo', 'cwah123/sage-prototypes', '--add-label', 'dispatch:paused']
        : ['issue', 'edit', '102', '--repo', 'cwah123/sage-prototypes', '--remove-label', 'dispatch:paused'];
      const out = runCmd('gh', args, 20000);
      if (!out && paused) {
        // gh prints nothing on success for issue edit; verify the label.
      }
      const check = runCmd('gh', ['issue', 'view', '102', '--repo', 'cwah123/sage-prototypes',
        '--json', 'labels', '--jq', '[.labels[].name] | join(",")'], 15000);
      // Fail closed: an empty read means gh failed, NOT "label absent" — a
      // failed resume must never report success.
      if (!String(check).trim()) {
        return { id, ok: false, message: 'Dispatch switch could not be verified (gh returned nothing)', at };
      }
      const has = String(check).includes('dispatch:paused');
      if (has !== paused) {
        return { id, ok: false, message: `Dispatch switch did not change (labels: ${String(check).trim().slice(0, 120)})`, at };
      }
      return { id, ok: true, message: paused ? 'Dispatch paused on #102' : 'Dispatch resumed on #102', at };
    }

    if (action.type === 'owner_marker') {
      const num = Number(action.number);
      const marker = String(action.marker || '').trim().toUpperCase();
      if (!Number.isInteger(num) || num <= 0 || !/^[A-Z][A-Z0-9-]{2,40}$/.test(marker)) {
        return { id, ok: false, message: `Refused invalid owner marker ${marker} on #${num}`, at };
      }
      const out = runCmd('gh', ['issue', 'comment', String(num), '--repo', 'cwah123/sage-prototypes',
        '--body', `${marker} (posted from the fleet v14 settings drawer)`], 20000);
      if (!String(out).trim()) {
        return { id, ok: false, message: `Owner marker ${marker} on #${num} did not post`, at };
      }
      return { id, ok: true, message: `Posted ${marker} on #${num}`, at };
    }

    if (action.type === 'kill_pid') {
      const pid = Number(action.pid);
      if (!Number.isInteger(pid) || pid <= 100) {
        return { id, ok: false, message: `Refused invalid PID ${pid}`, at };
      }
      const info = runCmd('/bin/ps', ['-o', 'user=,comm=', '-p', String(pid)]).trim();
      if (!info) {
        return { id, ok: false, message: `PID ${pid} is no longer running`, at };
      }
      const parts = info.split(/\s+/);
      const user = parts[0];
      const commBase = path.basename(parts.slice(1).join(' '));
      if (user !== os.userInfo().username) {
        return { id, ok: false, message: `Refused: PID ${pid} belongs to ${user}`, at };
      }
      if (PROTECTED_PROCESSES.has(commBase)) {
        return { id, ok: false, message: `Refused: ${commBase} (${pid}) is a protected process`, at };
      }
      process.kill(pid, 'SIGTERM');
      return { id, ok: true, message: `Sent SIGTERM to ${commBase} (PID ${pid})`, at };
    }
  } catch (err) {
    return { id, ok: false, message: err.message || 'Action failed', at };
  }
  return { id, ok: false, message: 'Unknown action', at };
}

export function readFleetSnapshotFile(filePath) {
  /**
   * Read a unified fleet-snapshot/v1 file written by
   * sage-prototypes `tooling/fleet/fleet-snapshot.py` (M1/#1654, M2/#1665).
   * Returns the parsed object when it is a fleet-snapshot/v1 document,
   * otherwise null (never throws: a missing or malformed file simply means
   * "no unified snapshot this tick").
   */
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object'
        && parsed.schema === 'fleet-snapshot/v1') {
      return parsed;
    }
  } catch {
    // Missing/unreadable/invalid: no unified snapshot.
  }
  return null;
}

export function readMacCronSnapshot() {
  const candidates = [
    process.env.FLEET_MAC_CRON_PATH,
    path.join(os.homedir(), '.fleet', 'mac-cron.json'),
  ].filter(Boolean);
  for (const filePath of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object'
          && parsed.schema === 'fleet-cron/v1'
          && Array.isArray(parsed.jobs)) {
        return parsed;
      }
    } catch {
      // Missing or malformed local cron state is honest no-telemetry.
    }
  }

  const sageRoot = process.env.FLEET_SAGE_ROOT
    || path.join(os.homedir(), 'src', 'work', 'sage-prototypes');
  const script = path.join(sageRoot, 'tooling', 'fleet', 'cron-control.py');
  if (!fs.existsSync(script)) return null;
  try {
    const out = execFileSync(process.env.PYTHON || 'python3',
      [script, '--json', '--machine', 'mac'], {
        cwd: sageRoot,
        encoding: 'utf8',
        timeout: 15000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const parsed = JSON.parse(out);
    if (parsed && parsed.schema === 'fleet-cron/v1') {
      const cache = path.join(os.homedir(), '.fleet', 'mac-cron.json');
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.writeFileSync(cache, JSON.stringify(parsed, null, 2) + '\n');
      return parsed;
    }
  } catch {
    // The snapshot remains truthful: discovery can fail without blocking Fleet.
  }
  return null;
}

// #1005: Mac's local fleet-snapshot.json is a partial (machines: [mac], no
// agent_pool/cron/watches). VPS2 is the authoritative 4-machine producer.
// When VPS2 has pushed recently, the Mac stands down from pushing `unified`
// and sends only its own host telemetry / action acks.
export const MAC_STANDDOWN_MS = 90 * 1000;
const MAC_PARTIAL_EMPTY_FIELDS = ['agent_pool', 'watches', 'needs_you', 'agents'];
let macStandDownUntil = 0;

function isNonEmptyDocField(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return value !== undefined && value !== null && value !== '';
}

export function isMacOnlyUnified(doc) {
  if (!doc || typeof doc !== 'object') return false;
  const machines = Array.isArray(doc.machines) ? doc.machines : [];
  if (machines.some((m) => String(m?.host || '').toLowerCase() !== 'mac')) return false;
  const source = String(doc.source_machine || '').trim().toLowerCase();
  if (source === 'mac') return true;
  const authority = Array.isArray(doc.authoritative_machines) ? doc.authoritative_machines : [];
  if (authority.length && authority.every((h) => String(h || '').trim().toLowerCase() === 'mac')) return true;
  const cron = doc.cron && typeof doc.cron === 'object' ? doc.cron : null;
  const cronAuthority = cron && Array.isArray(cron.authoritative_machines) ? cron.authoritative_machines : [];
  const cronMacOnly = cron && String(cron.source_machine || '').toLowerCase() === 'mac'
    && cronAuthority.length && cronAuthority.every((h) => String(h || '').trim().toLowerCase() === 'mac');
  if (cronMacOnly && !MAC_PARTIAL_EMPTY_FIELDS.some((key) => isNonEmptyDocField(doc[key]))) return true;
  return !MAC_PARTIAL_EMPTY_FIELDS.some((key) => isNonEmptyDocField(doc[key]))
    && !isNonEmptyDocField(cron);
}

export function setMacStandDownUntil(until) {
  macStandDownUntil = Number(until) || 0;
}

export async function pushSnapshot({
  sourceUrl = 'http://127.0.0.1:8765/status.json',
  gatewayUrl = 'https://app.health-tracker.co.uk',
  secret = '',
  fetchImpl = fetch,
  mac = undefined,
  agentwatch = undefined,
  fallbackOnSourceError = false,
  fleetSnapshotFile = '',
  fleetSnapshot = undefined,
} = {}) {
  let status = null;
  try {
    const src = await fetchImpl(sourceUrl, { headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!src.ok) {
      if (!fallbackOnSourceError) {
        return { ok: false, stage: 'source', status: src.status, error: `status.json returned ${src.status}` };
      }
    } else {
      status = await src.json();
    }
  } catch (err) {
    if (!fallbackOnSourceError) throw err;
  }

  // M3 (#1555): forward the full unified fleet-snapshot/v1 document
  // (statuses, history, heals, needs_you, scorecard, agents, machines) so
  // the gateway can serve it at /fleet/api/state and broadcast it over SSE.
  // Evidence-only: a missing or non-v1 file means no `unified` key at all —
  // never a fabricated snapshot.
  let unified = fleetSnapshot;
  if (!unified && fleetSnapshotFile) {
    unified = readFleetSnapshotFile(fleetSnapshotFile);
  }
  const macCron = readMacCronSnapshot();
  if (macCron && typeof macCron === 'object') {
    const base = unified && typeof unified === 'object' ? { ...unified } : {};
    const baseCron = base.cron && typeof base.cron === 'object' ? base.cron : {};
    const jobs = new Map();
    for (const job of Array.isArray(baseCron.jobs) ? baseCron.jobs : []) {
      if (!job || typeof job !== 'object') continue;
      const machine = String(job.machine || '').trim().toLowerCase();
      if (machine === 'mac') continue;
      const name = String(job.id || job.name || '').trim();
      const scope = String(job.scope || '').trim().toLowerCase();
      if (!machine || !name) continue;
      jobs.set([machine, scope, name].join('|'), job);
    }
    for (const job of Array.isArray(macCron.jobs) ? macCron.jobs : []) {
      if (!job || typeof job !== 'object') continue;
      const machine = String(job.machine || '').trim().toLowerCase();
      const name = String(job.id || job.name || '').trim();
      const scope = String(job.scope || '').trim().toLowerCase();
      if (!machine || !name) continue;
      jobs.set([machine, scope, name].join('|'), job);
    }
    const history = [];
    const seen = new Set();
    for (const doc of [macCron, baseCron]) {
      for (const row of Array.isArray(doc.history) ? doc.history : []) {
        if (!row || typeof row !== 'object') continue;
        const key = [row.at, row.machine, row.scope, row.job, row.action, row.result].join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        history.push(row);
      }
    }
    history.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    const outJobs = [...jobs.values()];
    outJobs.sort((a, b) => {
      const tone = (j) => j.stale || j.overdue || /failed|failure|error/i.test(String(j.last_result || '')) ? 0 : 1;
      return tone(a) - tone(b) || String(a.machine || '').localeCompare(String(b.machine || ''))
        || String(a.name || '').localeCompare(String(b.name || ''));
    });
    base.cron = {
      schema: 'fleet-cron/v1',
      generated_at: String(macCron.generated_at || baseCron.generated_at || ''),
      source_machine: 'mac',
      authoritative_machines: ['mac'],
      enabled_count: outJobs.filter((job) => job.enabled === true).length,
      jobs: outJobs,
      history: history.slice(0, 100),
    };
    unified = base;
  }

  // #1005: mark Mac-only partials explicitly and stand down while VPS2 is fresh.
  const macPartial = isMacOnlyUnified(unified);
  if (macPartial && unified && typeof unified === 'object') {
    unified = { ...unified, source_machine: 'mac', authoritative_machines: ['mac'] };
  }
  const standingDown = macPartial && Date.now() < macStandDownUntil;
  const unifiedToSend = standingDown ? null : unified;
  const noteStandDown = (data) => {
    if (data?.standDown === true || data?.vps2Fresh === true) {
      macStandDownUntil = Date.now() + MAC_STANDDOWN_MS;
    }
  };

  // #1555: a host with no legacy status.json (the VPS2 producer) sends the
  // unified document ONLY. It must not send an empty `channels: []`, which
  // would blank the rows cache the 7-tab view reads.
  const hasLegacy = status && Array.isArray(status.channels);
  if (!hasLegacy && standingDown) {
    return { ok: true, standDown: true, skipped: true, rows: null };
  }
  if (!hasLegacy && unifiedToSend && typeof unifiedToSend === 'object') {
    const unifiedStages = (unifiedToSend.pipeline && Array.isArray(unifiedToSend.pipeline.stages))
      ? unifiedToSend.pipeline.stages : [];
    const unifiedRows = unifiedStages.reduce(
      (n, st) => n + (st && Array.isArray(st.items) ? st.items.length : 0), 0);
    const payload = { source: 'fleet-snapshot.py', unified: unifiedToSend };
    const resU = await fetchImpl(`${String(gatewayUrl).replace(/\/+$/, '')}/fleet/api/snapshot`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(secret ? { 'x-fleet-telemetry-secret': secret } : {}),
      },
      body: JSON.stringify(payload),
    });
    const textU = await resU.text();
    let dataU = null;
    try { dataU = JSON.parse(textU); } catch { dataU = null; }
    noteStandDown(dataU);
    if (!resU.ok || !dataU?.ok) {
      return { ok: false, stage: 'gateway', status: resU.status, error: dataU?.error || textU.slice(0, 200) };
    }
    return {
      ok: true,
      rows: dataU.rows != null ? dataU.rows : unifiedRows,
      receivedAt: dataU.receivedAt,
      stale: dataU.stale,
      unifiedOnly: true,
      standDown: Boolean(dataU.standDown) || standingDown,
      pendingActions: Array.isArray(dataU.pendingActions) ? dataU.pendingActions : [],
      pendingActionIds: Array.isArray(dataU.pendingActionIds) ? dataU.pendingActionIds : null,
    };
  }

  if (!hasLegacy) {
    if (!fallbackOnSourceError) {
      return { ok: false, stage: 'source', error: 'status.json has no channels[]' };
    }
    status = {
      project: 'sage-prototypes (local server offline)',
      updated: new Date().toISOString(),
      channels: [],
    };
  }

  const payload = { source: 'fleet-status.py', status };
  if (mac) payload.mac = mac;
  if (agentwatch && typeof agentwatch === 'object') payload.agentwatch = agentwatch;
  if (unifiedToSend && typeof unifiedToSend === 'object') payload.unified = unifiedToSend;

  const res = await fetchImpl(`${String(gatewayUrl).replace(/\/+$/, '')}/fleet/api/snapshot`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret ? { 'x-fleet-telemetry-secret': secret } : {}),
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  noteStandDown(data);
  if (!res.ok || !data?.ok) {
    return { ok: false, stage: 'gateway', status: res.status, error: data?.error || text.slice(0, 200) };
  }
  return {
    ok: true,
    rows: data.rows,
    receivedAt: data.receivedAt,
    stale: data.stale,
    standDown: Boolean(data.standDown) || standingDown,
    pendingActions: Array.isArray(data.pendingActions) ? data.pendingActions : [],
    pendingActionIds: Array.isArray(data.pendingActionIds) ? data.pendingActionIds : null,
  };
}

function loadActionReceipts(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return new Map();
    throw new Error(`Unable to load Fleet action receipts at ${filePath}: ${err.message}`, { cause: err });
  }
  if (parsed?.version !== 1 || !Array.isArray(parsed.receipts)) {
    throw new Error(`Fleet action receipts at ${filePath} have an unsupported or invalid format`);
  }
  const receipts = new Map();
  for (const receipt of parsed.receipts) {
    if (!receipt || typeof receipt.id !== 'string' || !receipt.id ||
        !['started', 'completed'].includes(receipt.state)) {
      throw new Error(`Fleet action receipts at ${filePath} contain an invalid entry`);
    }
    if (receipt.state === 'completed' &&
        (!receipt.outcome || typeof receipt.outcome !== 'object' || receipt.outcome.id !== receipt.id)) {
      throw new Error(`Fleet action receipt ${receipt.id} has an invalid outcome`);
    }
    receipts.set(receipt.id, receipt);
  }
  return receipts;
}

function writeActionReceipts(filePath, receipts) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const fd = fs.openSync(temporaryPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify({ version: 1, receipts: [...receipts.values()] })}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporaryPath, filePath);
}

export function createActionReceiptStore({ filePath = ACTION_RECEIPTS } = {}) {
  let receipts = filePath ? loadActionReceipts(filePath) : new Map();
  const save = (next) => {
    if (filePath) writeActionReceipts(filePath, next);
    receipts = next;
  };
  return Object.freeze({
    async execute(action, executor = executeMacAction) {
      const id = String(action?.id || '');
      if (!id) throw new Error('Fleet action receipt requires an action id');
      const previous = receipts.get(id);
      if (previous?.state === 'completed') return { ...previous.outcome };
      if (previous?.state === 'started') {
        const outcome = {
          id,
          ok: false,
          message: 'Delivery was interrupted; it was not retried automatically. Send again if needed.',
          at: new Date().toISOString(),
        };
        const next = new Map(receipts);
        next.set(id, { id, state: 'completed', outcome });
        save(next);
        return { ...outcome };
      }

      const started = new Map(receipts);
      started.set(id, { id, state: 'started', startedAt: new Date().toISOString() });
      save(started);
      const outcome = await executor(action);
      if (outcome?.deferred === true) {
        const waiting = new Map(receipts);
        waiting.delete(id);
        save(waiting);
        return outcome;
      }
      const completedOutcome = {
        id,
        type: String(action.type || ''),
        ok: Boolean(outcome?.ok),
        message: String(outcome?.message || 'Action completed without a result').slice(0, 220),
        at: String(outcome?.at || new Date().toISOString()),
        ...(outcome?.stoppingReporter ? { stoppingReporter: true } : {}),
        ...(outcome?.skipped ? { skipped: outcome.skipped } : {}),
        ...(outcome?.nextAutoCheckAt ? { nextAutoCheckAt: outcome.nextAutoCheckAt } : {}),
        ...(outcome?.checkedAt ? { checkedAt: outcome.checkedAt } : {}),
      };
      const completed = new Map(receipts);
      completed.set(id, { id, state: 'completed', outcome: completedOutcome });
      save(completed);
      return { ...completedOutcome };
    },
    prune(pendingActionIds) {
      const pending = new Set((Array.isArray(pendingActionIds) ? pendingActionIds : []).map(String));
      const next = new Map([...receipts].filter(([id]) => pending.has(id)));
      if (next.size !== receipts.size) save(next);
    },
  });
}

async function main() {
  const sourceUrl = getArg('source', process.env.FLEET_STATUS_URL || 'http://127.0.0.1:8765/status.json');
  const gatewayUrl = getArg('gateway', process.env.FLEET_GATEWAY_URL || 'https://app.health-tracker.co.uk');
  const secretFile = getArg('secret-file', '');
  const fileEnv = secretFile ? readSecretFile(secretFile) : {};
  const secret = getArg('secret', process.env.FLEET_SECRET_MAC || fileEnv.FLEET_SECRET_MAC || process.env.FLEET_TELEMETRY_SECRET || process.env.TUI_GATEWAY_SECRET || fileEnv.FLEET_TELEMETRY_SECRET || '');
  const interval = Math.max(1000, Number(getArg('interval', '5000')) || 5000);
  const once = process.argv.includes('--once');
  const noActions = process.argv.includes('--no-actions')
    || String(process.env.FLEET_SNAPSHOT_NO_ACTIONS || '') === '1';

  let lastState = '';
  let lastActionResult = null;
  let reporterStopPending = false;
  const receiptPath = getArg('action-receipts', process.env.FLEET_ACTION_RECEIPTS_PATH || ACTION_RECEIPTS);
  const actionReceipts = createActionReceiptStore({ filePath: receiptPath });
  // M3 (#1555): the unified fleet-snapshot/v1 file produced by
  // sage-prototypes tooling/fleet/fleet-snapshot.py. Forwarded verbatim when
  // present; absent file = no unified key, never a fabricated snapshot.
  const fleetSnapshotFile = getArg('fleet-snapshot-file',
    process.env.FLEET_SNAPSHOT_FILE || path.join(os.homedir(), '.fleet', 'fleet-snapshot.json'));

  const beat = async () => {
    try {
      const mac = collectMacSystemStatus({ lastActionResult, reporterStopPending });
      let agentwatch = null;
      try { agentwatch = collectAgentWatch(); } catch { agentwatch = null; }
      const res = await pushSnapshot({
        sourceUrl,
        gatewayUrl,
        secret,
        mac,
        agentwatch,
        fallbackOnSourceError: true,
        fleetSnapshotFile,
      });
      const key = res.ok ? `ok:${res.rows}` : `${res.stage}:${res.status || ''}:${res.error || ''}`;
      // One line per state change, not one per 5s push.
      if (key !== lastState) {
        lastState = key;
        if (res.ok) {
          console.log(`[fleet-snapshot] pushed ${res.rows} row(s) + Mac telemetry to ${gatewayUrl} at ${res.receivedAt || new Date().toISOString()}`);
        } else {
          console.warn(`[fleet-snapshot] ${res.stage} failed: ${res.error}`);
        }
      }
      if (res.ok && Array.isArray(res.pendingActionIds)) actionReceipts.prune(res.pendingActionIds);
      if (!noActions && res.ok && Array.isArray(res.pendingActions) && res.pendingActions.length > 0) {
        for (const act of res.pendingActions) {
          const outcome = await actionReceipts.execute(act);
          if (outcome.deferred === true) {
            console.log(`[fleet-snapshot] waiting for ${act.tool} session to become available`);
            continue;
          }
          lastActionResult = outcome;
          const target = act.type === 'send_message' ? `${act.tool} ${act.rowId}` : (act.target || act.pid);
          console.log(`[fleet-snapshot] executed action ${act.type} (${target}): ${outcome.message}`);
          if (outcome.stoppingReporter) reporterStopPending = true;
          const followMac = collectMacSystemStatus({ lastActionResult, reporterStopPending });
          const acknowledged = await pushSnapshot({
            sourceUrl,
            gatewayUrl,
            secret,
            mac: followMac,
            agentwatch,
            fallbackOnSourceError: true,
          });
          if (acknowledged.ok && Array.isArray(acknowledged.pendingActionIds)) {
            actionReceipts.prune(acknowledged.pendingActionIds);
          }
        }
      }
      return res;
    } catch (err) {
      const key = `error:${err.message}`;
      if (key !== lastState) {
        lastState = key;
        console.warn(`[fleet-snapshot] error: ${err.message}`);
      }
      return { ok: false, error: err.message };
    }
  };

  const first = await beat();
  if (once) return first;
  setInterval(beat, interval);
  await new Promise(() => {});
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`[fleet-snapshot] fatal: ${err.message}`);
    process.exit(1);
  });
}
