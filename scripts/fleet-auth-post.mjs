#!/usr/bin/env node
/**
 * fleet-auth-post.mjs — queue a Fleet Mac action through the real Telegram door.
 *
 * This file lives on the gateway host. The bot token never leaves this host:
 * it is read from tui-gateway.env, used to sign a short-lived Telegram
 * initData, exchanged for a session token, and discarded with the process.
 * Neither the bot token nor the session token is ever printed.
 *
 * This is the health-tracker `docs/agents/bot_work.md` "token at the door"
 * contract: the Mini App's HMAC initData is validated server-side against
 * TUI_BOT_TOKEN_<ID>, and the browser only ever sees a session token.
 *
 * stdin:  { "botId": "vm", "tool": "opencode", "sessionId": "ses_...",
 *           "rowId": "watch:opencode:ses_...", "message": "...",
 *           "userId": 6218257274 }
 * stdout: one JSON object. Exit 0 only when the action is queued.
 *
 * Run it over SSH from the dispatcher:
 *   ssh vps3 node /home/ubuntu/bot-host/scripts/fleet-auth-post.mjs < action.json
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

const ENV_PATH = process.env.FLEET_GATEWAY_ENV || '/home/ubuntu/.config/bot-host/tui-gateway.env';
const BASE = (process.env.FLEET_GATEWAY_LOCAL || 'http://127.0.0.1:8897').replace(/\/+$/, '');

function readEnvFile(filePath) {
  const out = {};
  let text = '';
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { error: `cannot read gateway env: ${err.code || err.message}` };
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.trimStart().startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

/** Telegram WebApp initData: HMAC-SHA256("WebAppData", bot_token) over sorted fields. */
function mintInitData(botToken, userId, now = Date.now()) {
  const params = new URLSearchParams();
  params.set('auth_date', String(Math.floor(now / 1000)));
  params.set(
    'user',
    JSON.stringify({ id: userId, first_name: 'Fleet', username: 'fleet_dispatch' }),
  );
  const pairs = Array.from(params.entries()).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  // initData itself is a URL query string; the server URLSearchParams-decodes it.
  const encoded = pairs
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return `${encoded}&hash=${hash}`;
}

function tamper(hashHex) {
  const first = hashHex[0] === '0' ? '1' : '0';
  return `${first}${hashHex.slice(1)}`;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const fail = (error, extra = {}) => {
  emit({ ok: false, error, ...extra });
  process.exit(1);
};

let input;
try {
  input = JSON.parse((await readStdin()) || '{}');
} catch {
  fail('stdin is not valid JSON');
}
if (!input || typeof input !== 'object' || Array.isArray(input)) {
  fail('stdin must be a JSON object');
}

const botId = String(input.botId || 'vm').trim();
const tool = String(input.tool || 'opencode').trim();
const sessionId = String(input.sessionId || '').trim();
const message = String(input.message || '').trim();
const dispatchId = String(input.dispatchId || '').trim();
const userId = Number(input.userId || 6218257274);
const rowId = String(input.rowId || `watch:${tool}:${sessionId}`).trim();

if (!/^[a-z0-9_]{2,32}$/.test(botId)) fail('invalid bot id');
if (tool !== 'opencode') fail('this helper queues opencode actions only');
if (!/^[A-Za-z0-9_-]{4,40}$/.test(sessionId)) fail('invalid session id');
if (rowId !== `watch:${tool}:${sessionId}`) fail('row id does not match tool/session');
if (dispatchId && !/^[A-Za-z0-9_-]{6,80}$/.test(dispatchId)) fail('invalid dispatch id');
if (!message || message.length > 2000) fail('message must be 1-2000 characters');
if (!Number.isInteger(userId) || userId <= 0) fail('invalid user id');

const env = readEnvFile(ENV_PATH);
if (env.error) fail(env.error);
const botToken = String(env[`TUI_BOT_TOKEN_${botId.toUpperCase()}`] || '').trim();
if (!botToken) fail(`TUI_BOT_TOKEN_${botId.toUpperCase()} is missing on the gateway host`);

const initData = mintInitData(botToken, userId);
const hash = new URLSearchParams(initData).get('hash') || '';
const badInitData = initData.replace(/hash=[0-9a-f]+$/, `hash=${tamper(hash)}`);

// 1. The same door the Mini App uses: valid initData is admitted (302).
let landing;
try {
  landing = await fetch(
    `${BASE}/fleet?bot=${encodeURIComponent(botId)}&initData=${encodeURIComponent(initData)}`,
    { redirect: 'manual' },
  );
} catch (err) {
  fail(`gateway unreachable: ${err.message}`);
}
const location = landing.headers.get('location') || '';
let sessionToken = '';
try {
  sessionToken = new URL(location, BASE).searchParams.get('token') || '';
} catch {
  sessionToken = '';
}

// 2. A tampered signature must be refused (401). This proves the token is doing
//    the work, not a test bypass.
let tamperedStatus = 0;
try {
  const bad = await fetch(
    `${BASE}/fleet?bot=${encodeURIComponent(botId)}&initData=${encodeURIComponent(badInitData)}`,
    { redirect: 'manual' },
  );
  tamperedStatus = bad.status;
} catch (err) {
  fail(`gateway unreachable during tamper probe: ${err.message}`);
}

if (landing.status !== 302 || !sessionToken) {
  fail('the gateway refused the real Telegram initData', {
    auth: { landingStatus: landing.status, tokenMinted: false, tamperedStatus },
  });
}
if (tamperedStatus !== 401) {
  fail('the gateway did not refuse a tampered initData', {
    auth: { landingStatus: landing.status, tokenMinted: true, tamperedStatus },
  });
}

const auth = {
  botId,
  landingStatus: landing.status,
  tokenMinted: true,
  tamperedStatus,
};

// 3. Read the live state with the minted session token and require the exact
//    watcher row to be idle (AVAILABLE). The page must not queue a busy session.
let state;
let stateStatus = 0;
try {
  const res = await fetch(`${BASE}/fleet/api/state?token=${encodeURIComponent(sessionToken)}`, {
    headers: { accept: 'application/json' },
  });
  stateStatus = res.status;
  state = await res.json();
} catch (err) {
  fail(`state read failed: ${err.message}`, { auth });
}
const fleetState = state?.fleet && typeof state.fleet === 'object' ? state.fleet : {};
if (fleetState.stale === true) {
  fail('fleet snapshot is stale; refusing to queue', {
    auth: { ...auth, stateStatus, stateOk: state?.ok === true, stateAgeSec: fleetState.ageSec ?? null },
  });
}
if (fleetState.mac && fleetState.mac.reporterOnline === false) {
  fail('Mac reporter is offline; refusing to queue', {
    auth: { ...auth, stateStatus, stateOk: state?.ok === true, stateAgeSec: fleetState.ageSec ?? null },
  });
}
const rows = Array.isArray(fleetState.rows) ? fleetState.rows : [];
const row = rows.find((candidate) => candidate && candidate.id === rowId) || null;
if (!row) {
  fail('target row is not in the live fleet snapshot', {
    auth: { ...auth, stateStatus, stateOk: state?.ok === true },
    target: { rowId },
  });
}
const rowState = String(row.status || row.state || '').toLowerCase();
const pendingForSession = (Array.isArray(state.pendingMacActions) ? state.pendingMacActions : [])
  .filter((action) => action && action.tool === tool && action.sessionId === sessionId)
  .map((action) => action.id);

// 4. Probe mode proves the door and reports the live target without sending
//    anything. It is allowed while the session is busy; only a real queue is
//    refused below.
if (input.probe === true) {
  emit({
    ok: true,
    probe: true,
    auth: { ...auth, stateStatus, stateOk: state?.ok === true, stateAgeSec: fleetState.ageSec ?? null },
    target: {
      tool,
      sessionId,
      rowId,
      rowState,
      title: row.brief || row.task || '',
    },
    pendingActionIds: pendingForSession,
  });
  process.exit(0);
}

if (rowState !== 'available') {
  fail(`target session is ${rowState || 'unknown'}, not available`, {
    auth: { ...auth, stateStatus, stateOk: state?.ok === true },
    target: { rowId, rowState },
  });
}
if (pendingForSession.length > 0) {
  fail('a message is already pending for this session', {
    auth,
    target: { rowId },
    pendingActionIds: pendingForSession,
  });
}

// 5. Queue the action through the authenticated Mac-action door.
let queued;
let queueStatus = 0;
try {
  const res = await fetch(`${BASE}/fleet/api/mac-action?token=${encodeURIComponent(sessionToken)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'send_message', tool, sessionId, rowId, message, ...(dispatchId ? { dispatchId } : {}) }),
  });
  queueStatus = res.status;
  queued = await res.json();
} catch (err) {
  fail(`queue request failed: ${err.message}`, { auth });
}
if (queueStatus !== 200 || queued?.ok !== true || !queued?.action?.id) {
  fail(`gateway refused the action: ${queued?.error || `HTTP ${queueStatus}`}`, {
    auth,
    target: { rowId },
  });
}

emit({
  ok: true,
  auth: { ...auth, stateStatus, stateOk: state?.ok === true, stateAgeSec: fleetState.ageSec ?? null },
  target: {
    tool,
    sessionId,
    rowId,
    rowState,
    title: row.brief || row.task || '',
  },
  queued: {
    actionId: queued.action.id,
    status: queued.action.status || 'queued',
    queuedAt: queued.action.requestedAt || new Date().toISOString(),
    pending: queued.pending ?? null,
  },
});
