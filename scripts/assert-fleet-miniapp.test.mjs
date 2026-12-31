/**
 * assert-fleet-miniapp.test.mjs — Sensor test for fleet mini-app and telemetry gateway.
 *
 * Covers:
 * - TTL decay (working -> idle -> offline)
 * - Bot registry loading with live status
 * - 8 human headers from current tab by name, keeping Pending/In progress unchanged
 * - Zero Google Sheets writes on read path
 * - Gateway authentication: admits valid initData, refuses bad HMAC / tampered signatures
 * - Gateway endpoints: /fleet, /fleet/app, /fleet/api/state, /fleet/api/heartbeat,
 *   /fleet/api/snapshot
 * - Live fleet rows: location / tool / model / status / task / allowance
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    try {
      // ESM ignores NODE_PATH; createRequire respects it (e.g. sage node_modules).
      return createRequire(import.meta.url)('playwright');
    } catch {
      return null;
    }
  }
}

import {
  createGateway,
  recordFleetHeartbeat,
  getFleetNodes,
  getFleetBots,
  getFleetTickets,
  resetFleetStateForTest,
  issueToken,
  COOKIE_NAME,
  FLEET_SW_JS,
} from './tui-gateway.mjs';

import {
  recordFleetHeartbeat as recordStatusBeat,
  getFleetNodes as getStatusNodes,
  getVmSessionRows as getStatusVmRows,
  readVmSessionRowsFresh as readStatusVmRowsFresh,
  refreshVmSessionRows as refreshStatusVmRows,
  getFleetTickets as getStatusTickets,
  getFleetBots as getStatusBots,
  driveFileIdFrom,
  ticketFromRow,
  normalizeFleetSnapshot,
  normalizeAgentPriority,
  AGENT_PRIORITY_SECTIONS,
  recordFleetSnapshot,
  recordFleetUnified,
  getFleetSnapshot,
  normalizeMacTelemetry,
  createMacActionQueue,
  queueMacAction,
  getDispatchableMacActions,
  acknowledgeMacAction,
  getPendingMacActions,
} from './lib/fleet-status.mjs';
import {
  pushSnapshot,
  collectMacSystemStatus,
  collectAgentWatch,
  executeMacAction,
  createActionReceiptStore,
} from './fleet-snapshot-push.mjs';

function makeInitData(botToken, { user = { id: 123456, first_name: 'Test' }, authDate = Math.floor(Date.now() / 1000) } = {}) {
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const params = new URLSearchParams({
    auth_date: String(authDate),
    user: JSON.stringify(user),
  });
  params.sort();
  const dataCheckString = Array.from(params.entries()).map(([k, v]) => `${k}=${v}`).join('\n');
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('recordFleetHeartbeat and getFleetNodes freshness windows: 5m stays working, 20m becomes stale', () => {
  resetFleetStateForTest();
  const t0 = 10000000;

  // 1. Initial heartbeat from Mac (working)
  const res1 = recordFleetHeartbeat({
    location: 'Mac',
    agent: 'Gemini 3.8 Flash (High)',
    phase: 'working',
    task: 'Planning fleet-miniapp',
    ticketKey: 'card:19',
  }, { now: t0 });
  assert.equal(res1.ok, true);

  // At t0: Mac should be working
  let nodes = getFleetNodes({ now: t0 });
  const mac0 = nodes.find((n) => n.location === 'Mac');
  assert.ok(mac0);
  assert.equal(mac0.status, 'working');
  assert.equal(mac0.agent, 'Gemini 3.8 Flash (High)');
  assert.equal(mac0.task, 'Planning fleet-miniapp');
  assert.equal(mac0.ticketKey, 'card:19');

  // 2. At t0 + 1 minute: still working
  nodes = getFleetNodes({ now: t0 + 60 * 1000 });
  const mac1 = nodes.find((n) => n.location === 'Mac');
  assert.equal(mac1.status, 'working');

  // 3. At t0 + 5 minutes (no 2m decay to idle): still working!
  nodes = getFleetNodes({ now: t0 + 5 * 60 * 1000 });
  const mac2 = nodes.find((n) => n.location === 'Mac');
  assert.equal(mac2.status, 'working');

  // 4. At t0 + 20 minutes (> 15 min TTL): becomes stale with old phase visible
  nodes = getFleetNodes({ now: t0 + 20 * 60 * 1000 });
  const mac3 = nodes.find((n) => n.location === 'Mac');
  assert.equal(mac3.status, 'stale');
  assert.equal(mac3.lastPhase, 'working');
  assert.ok(mac3.task.includes('Planning fleet-miniapp') || mac3.task.includes('working'));

  // 5. Default locations always present
  const defaultLocations = ['Mac', 'VM', 'Grok VM', 'Mobile', 'Collab'];
  for (const def of defaultLocations) {
    assert.ok(nodes.some((n) => n.location === def), `default location ${def} must be present`);
  }
});

test('getFleetBots returns registry bots with status and model', async () => {
  const bots = await getFleetBots();
  assert.ok(Array.isArray(bots));
  assert.ok(bots.length >= 20, `expected at least 20 bots in registry, got ${bots.length}`);
  const vmBot = bots.find((b) => b.id === 'vm');
  assert.ok(vmBot);
  assert.equal(vmBot.enabled, true);
  assert.ok(vmBot.model);
  assert.ok(vmBot.status === 'idle' || vmBot.status === 'working', `vm bot status ${vmBot.status}`);
});

test('getFleetTickets provides the declared 8 fields and keeps Pending unchanged', async () => {
  const tickets = await getFleetTickets();
  assert.ok(Array.isArray(tickets));
  assert.ok(tickets.length > 0, 'tickets must not be empty');

  for (const t of tickets.slice(0, 10)) {
    assert.ok(t.id !== undefined, 'ticket id');
    assert.ok(t.originalRequest !== undefined, 'originalRequest');
    assert.ok(t.workDoneSoFar !== undefined, 'workDoneSoFar');
    assert.ok(t.whatsLeftToDo !== undefined, 'whatsLeftToDo');
    assert.ok(t.owner !== undefined, 'owner');
    assert.ok(t.status !== undefined, 'status');
    assert.ok(t.completionProof !== undefined, 'completionProof');
    assert.ok(t.completionGate !== undefined, 'completionGate');
    assert.ok(t.lastActivity !== undefined, 'lastActivity');

    // Values like Pending, Assigned, In progress, Done must be preserved
    assert.ok(typeof t.status === 'string' && t.status.length > 0);
  }
});

test('fleet-status module parity and zero mutating sheet writes', async () => {
  // getFleetTickets is strictly read-only and never invokes appendRows, createSheet, or batchUpdate
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(HERE, 'lib', 'fleet-status.mjs'), 'utf8');
  assert.equal(/appendRows\s*\(/.test(src), false, 'must not call appendRows');
  assert.equal(/createSheet\s*\(/.test(src), false, 'must not call createSheet');
  assert.equal(/batchUpdate/i.test(src), false, 'must not call batchUpdate');

  const tickets = await getStatusTickets();
  assert.ok(Array.isArray(tickets));
});

test('gateway /fleet auth door admits valid initData and refuses bad HMAC', async () => {
  const botToken = '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ';
  const secret = 'gateway-test-secret-12345';
  const env = {
    TUI_GATEWAY_SECRET: secret,
    TUI_BOT_TOKEN_VM: botToken,
  };

  const handle = createGateway({ env });
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Valid initData admits with 302 to /fleet/app
    const validInitData = makeInitData(botToken);
    const validRes = await fetch(`${base}/fleet?bot=vm&initData=${encodeURIComponent(validInitData)}`, { redirect: 'manual' });
    assert.equal(validRes.status, 302);
    const loc = validRes.headers.get('location') || '';
    assert.ok(loc.startsWith('/fleet/app?token='));

    // 2. Tampered hash is refused with 401
    const badInitData = validInitData.replace(/hash=[a-f0-9]{10}/, 'hash=deadbeef00');
    const badRes = await fetch(`${base}/fleet?bot=vm&initData=${encodeURIComponent(badInitData)}`, { redirect: 'manual' });
    assert.equal(badRes.status, 401);

    // 3. Foreign bot token is refused with 401
    const foreignInitData = makeInitData('999999999:ForeignBotToken');
    const foreignRes = await fetch(`${base}/fleet?bot=vm&initData=${encodeURIComponent(foreignInitData)}`, { redirect: 'manual' });
    assert.equal(foreignRes.status, 401);
  } finally {
    server.close();
  }
});

test('gateway /fleet routes: landing, auth, app, state, and heartbeat', async () => {
  resetFleetStateForTest();
  const botToken = '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ';
  const secret = 'gateway-test-secret-12345';
  const env = {
    TUI_GATEWAY_SECRET: secret,
    TUI_BOT_TOKEN_VM: botToken,
    FLEET_TEST_AUTH: '1',
  };

  const handle = createGateway({ env });
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. GET /fleet without auth or initData returns BOOTSTRAP_FLEET HTML
    const landingRes = await fetch(`${base}/fleet`, { redirect: 'manual' });
    assert.equal(landingRes.status, 200);
    const landingText = await landingRes.text();
    assert.ok(landingText.includes('opening fleet dashboard'));

    // 2. GET /fleet with valid initData admits and redirects to /fleet/app
    const validInitData = makeInitData(botToken);
    const authRes = await fetch(`${base}/fleet?bot=vm&initData=${encodeURIComponent(validInitData)}`, { redirect: 'manual' });
    assert.equal(authRes.status, 302);
    const location = authRes.headers.get('location') || '';
    assert.ok(location.startsWith('/fleet/app?token='));
    const setCookie = authRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes(COOKIE_NAME));

    // 3. GET /fleet/app serves v14 (sole dashboard); /fleet/legacy is deprecated (410 Gone).
    const appRes = await fetch(`${base}/fleet/app`);
    assert.equal(appRes.status, 200);
    const appHtml = await appRes.text();
    assert.ok(appHtml.includes('id="heroCard"'));
    assert.ok(appHtml.includes('id="dr"'));
    assert.equal(appHtml.includes('id="table-fleet"'), false);

    const legacyRes = await fetch(`${base}/fleet/legacy`);
    assert.equal(legacyRes.status, 410);
    const legacyBody = await legacyRes.json();
    assert.equal(legacyBody.error, 'legacy_dashboard_deprecated');
    assert.equal(legacyBody.replacement, '/fleet/app');

    // 4. POST /fleet/api/heartbeat records heartbeat
    const beatRes = await fetch(`${base}/fleet/api/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        location: 'Mac',
        agent: 'Gemini 3.8 Flash (High)',
        phase: 'working',
        task: 'Running sensor checks',
        ticketKey: 'card:20',
      }),
    });
    assert.equal(beatRes.status, 200);
    const beatData = await beatRes.json();
    assert.equal(beatData.ok, true);

    // 5. GET /fleet/api/state returns composite payload
    const stateRes = await fetch(`${base}/fleet/api/state`);
    assert.equal(stateRes.status, 200);
    const stateData = await stateRes.json();
    assert.equal(stateData.ok, true);
    assert.ok(Array.isArray(stateData.tickets));
    assert.ok(Array.isArray(stateData.terminals));
    assert.ok(Array.isArray(stateData.bots));
    const macTerminal = stateData.terminals.find((t) => t.location === 'Mac');
    assert.ok(macTerminal);
    assert.equal(macTerminal.agent, 'Gemini 3.8 Flash (High)');
    assert.equal(macTerminal.task, 'Running sensor checks');
    assert.equal(macTerminal.status, 'working');
  } finally {
    server.close();
  }
});

const SNAPSHOT_FIXTURE = {
  project: 'sage-prototypes',
  updated: '2026-10-22 23:40:00 BST',
  channels: [
    {
      name: 'Mac (local)',
      host: 'this Mac',
      resources: [
        {
          id: '366cf834-aa39-443f-bb49-e5d9aeeaaf41',
          name: 'Freebuff DeepSeek',
          tool: 'freebuff',
          model: 'm-ddc687c50f',
          model_name: 'Nemotron 3.5 Lightning',
          weight: '?',
          state: 'DEPLETED',
          resets_at: '2026-10-22T23:00:07+00:00',
          detail: 'Nemotron 3.5 Lightning · weight ? · DEPLETED: remaining_h 0 h · thread Building Sage Canadian Tax Product UI · last turn completed',
        },
        {
          id: 'mac-open',
          name: 'Mac OpenCode / Cline',
          tool: 'opencode/cline',
          model: 'local',
          model_name: 'Local OpenCode/Cline',
          state: 'WORKING',
          detail: '1 process(es) · Cline hub daemon',
        },
      ],
    },
    {
      name: 'Indonesia VPS',
      resources: [
        {
          id: 'vps-open',
          name: 'Indonesia VPS OpenCode',
          tool: 'opencode',
          model: 'deepseek-v4.1-flash-free',
          model_name: 'DeepSeek V4.1 Flash Free',
          state: 'AVAILABLE',
          detail: '0 proc(s) · DONE product-ui-isolation',
        },
      ],
    },
  ],
  agents: [
    { agent: 'Freebuff 366cf834', tool: 'freebuff', model: 'm-ddc687c50f', state: 'idle', now: 'pm-wait.py: event waiter' },
    { agent: 'Mac OpenCode / Cline', tool: 'opencode/cline', now: 'Build the live fleet table' },
  ],
  lanes: { mac_opencode: { active_task: 'Build the live fleet table', last_log_tail: 'DONE caret-r3-vl [exit]' } },
  quota: { remaining_h: 0, resets_at: '2026-10-22T23:00:07+00:00', resets_in: '0h 20m', stale: false },
};

function sendSnapshot(state = 'AVAILABLE', rows = []) {
  const row = {
    id: 'watch:vscode:deadbeef',
    tool: 'vscode',
    model: 'claude-haiku',
    model_name: 'Claude Haiku 5.5',
    state,
    source: 'agent-watch',
    brief: 'Fleet route verification',
    working_on: 'Waiting for an instruction',
    last_activity: Math.floor(Date.now() / 1000),
    history: [{ at: new Date().toISOString(), tool: 'vscode', id: 'deadbeef', brief: 'Earlier request', working_on: 'Earlier reply', model: 'claude-haiku' }],
  };
  return {
    project: 'Health-tracker',
    updated: new Date().toISOString(),
    channels: [{ name: 'Mac (local)', resources: [row, ...rows] }],
    mac: { reporterOnline: true },
  };
}

test('normalizeFleetSnapshot gives one row per resource with task and allowance', () => {
  const t0 = 10000000;
  const snap = normalizeFleetSnapshot(SNAPSHOT_FIXTURE, { now: t0 });
  assert.ok(snap);
  assert.equal(snap.rows.length, 3);
  assert.equal(snap.channels.length, 2);

  const freebuff = snap.rows[0];
  assert.equal(freebuff.location, 'Mac (local)');
  assert.equal(freebuff.tool, 'freebuff');
  assert.equal(freebuff.model, 'Nemotron 3.5 Lightning');
  assert.equal(freebuff.status, 'depleted');
  // A thread title beats the `pm-wait.py` process sentence.
  assert.equal(freebuff.task, 'Building Sage Canadian Tax Product UI');
  assert.ok(freebuff.allowance.text.includes('h left'));
  assert.equal(freebuff.allowance.renewAt, '2026-10-22T23:00:07+00:00');

  const mac = snap.rows[1];
  assert.equal(mac.status, 'working');
  assert.equal(mac.task, 'Build the live fleet table');

  const vps = snap.rows[2];
  assert.equal(vps.location, 'Indonesia VPS');
  assert.equal(vps.status, 'available');
  assert.equal(vps.allowance.text, '—');
});

test('Fleet snapshot preserves watcher text, history, activity and unknown state', () => {
  const t0 = Date.now();
  const payload = sendSnapshot('UNKNOWN');
  const rawHistoryAt = payload.channels[0].resources[0].history[0].at;
  const snap = normalizeFleetSnapshot(payload, { now: t0 });
  const row = snap.rows[0];
  assert.equal(row.status, 'unknown');
  assert.equal(row.brief, 'Fleet route verification');
  assert.equal(row.working_on, 'Waiting for an instruction');
  assert.equal(row.lastActivity > 0, true);
  assert.equal(row.history.length, 1);
  assert.equal(row.history[0].brief, 'Earlier request');
  assert.equal(row.history[0].at, new Date(rawHistoryAt).toISOString());
});

test('Fleet snapshot marks stale or offline watcher status unknown and retains last-known history', () => {
  resetFleetStateForTest();
  const now = Date.now();
  const saved = recordFleetSnapshot(sendSnapshot('WORKING'), { now });
  assert.equal(saved.snapshot.rows[0].status, 'working');

  const reporterOffline = getFleetSnapshot({ now: now + 25_000 });
  assert.equal(reporterOffline.mac.reporterOnline, false);
  assert.equal(reporterOffline.rows[0].status, 'unknown');
  assert.equal(reporterOffline.rows[0].brief, 'Fleet route verification');
  assert.equal(reporterOffline.rows[0].history.length, 1);

  const stale = getFleetSnapshot({ now: now + 91_000 });
  assert.equal(stale.stale, true);
  assert.equal(stale.rows[0].status, 'unknown');
});

test('Fleet history normalizes Unix timestamps and falls back to the latest brief and answer', () => {
  const timestampSeconds = Math.floor(Date.parse('2026-11-02T15:00:00.000Z') / 1000);
  const payload = sendSnapshot('AVAILABLE');
  const row = payload.channels[0].resources[0];
  row.history = [{ at: timestampSeconds, brief: 'User prompt', working_on: 'Agent answer' }];
  const normalized = normalizeFleetSnapshot(payload);
  assert.equal(normalized.rows[0].history[0].at, new Date(timestampSeconds * 1000).toISOString());

  row.history = Array.from({ length: 12 }, (_, index) => ({
    at: timestampSeconds + index,
    brief: `User prompt ${index + 1}`,
    working_on: `Agent answer ${index + 1}`,
  }));
  assert.equal(normalizeFleetSnapshot(payload).rows[0].history.length, 12);

  row.history = [];
  const fallback = normalizeFleetSnapshot(payload);
  assert.equal(fallback.rows[0].history.length, 1);
  assert.equal(fallback.rows[0].history[0].brief, row.brief);
  assert.equal(fallback.rows[0].history[0].working_on, row.working_on);
  assert.equal(fallback.rows[0].history[0].at, new Date(row.last_activity * 1000).toISOString());
});

test('Fleet page queues busy-session messages and renders timestamped user/agent history', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'src/miniapp/fleet.html'), 'utf8');
  assert.match(html, /status !== 'available' && status !== 'working'/);
  assert.match(html, /Queued until this session reports AVAILABLE/);
  assert.match(html, /History \(' \+ history\.length \+ '\)/);
  assert.match(html, /<b>User:<\/b>/);
  assert.match(html, /<b>Agent:<\/b>/);
  assert.match(html, /date\.toLocaleString\(\)/);
  assert.match(html, /mac_actions_acknowledged/);
});

test('send_message stays queued until AVAILABLE and reporter acknowledgement', () => {
  resetFleetStateForTest();
  const now = Date.now();
  const rowId = 'watch:vscode:deadbeef';
  const action = { type: 'send_message', tool: 'vscode', rowId, message: '  hello\nthere\u0001  ' };

  recordFleetSnapshot(sendSnapshot('WORKING'), { now });
  const queued = queueMacAction(action, { now: now + 5000 });
  assert.equal(queued.ok, true);
  assert.equal(queued.action.sessionId, 'deadbeef');
  assert.equal(queued.action.message, 'hello\nthere');
  assert.equal(queued.action.status, 'queued');
  assert.equal(queueMacAction(action, { now: now + 5000 }).error, 'a message is already queued for this session');
  assert.deepEqual(getDispatchableMacActions({ now: now + 6000 }), []);
  assert.equal(getPendingMacActions().length, 1);
  assert.deepEqual(getDispatchableMacActions({ now: now + 25_000 }), []);
  assert.equal(getPendingMacActions().length, 1);
  recordFleetSnapshot(sendSnapshot('AVAILABLE'), { now: now + 30_000 });
  const ready = getDispatchableMacActions({ now: now + 30_000 });
  assert.equal(ready.length, 1);
  assert.equal(ready[0].message, 'hello\nthere');
  assert.equal(ready[0].status, 'in_flight');
  assert.equal(getPendingMacActions().length, 1);
  recordFleetSnapshot(sendSnapshot('WORKING'), { now: now + 31_000 });
  const retry = getDispatchableMacActions({ now: now + 31_000 });
  assert.equal(retry.length, 1, 'in-flight actions retry even if the session becomes busy');
  assert.equal(retry[0].id, ready[0].id);
  assert.equal(acknowledgeMacAction(ready[0].id)?.id, ready[0].id);
  assert.equal(getPendingMacActions().length, 0);

  resetFleetStateForTest();
  recordFleetSnapshot(sendSnapshot('UNKNOWN'), { now });
  assert.match(queueMacAction(action, { now: now + 1000 }).error, /status is unknown/);

  resetFleetStateForTest();
  recordFleetSnapshot(sendSnapshot('WORKING'), { now });
  assert.equal(queueMacAction(action, { now: now + 1000 }).ok, true);

  resetFleetStateForTest();
  recordFleetSnapshot(sendSnapshot('AVAILABLE'), { now });
  assert.equal(queueMacAction(action, { now: now + 91_000 }).error, 'fleet snapshot is stale');

  resetFleetStateForTest();
  recordFleetSnapshot(sendSnapshot('AVAILABLE', [{
    id: rowId,
    tool: 'vscode',
    state: 'AVAILABLE',
    source: 'agent-watch',
  }]), { now });
  assert.equal(queueMacAction(action, { now: now + 1000 }).error, 'watcher row is missing or ambiguous');
  assert.equal(queueMacAction({ ...action, tool: 'freebuff', rowId: 'watch:freebuff:deadbeef' }, { now }).error, 'invalid watcher row id');
});

test('persistent Mac action queues recover across gateway restarts and reject write failures', () => {
  resetFleetStateForTest();
  const now = Date.now();
  const rowId = 'watch:vscode:deadbeef';
  recordFleetSnapshot(sendSnapshot('WORKING'), { now });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-action-queue-'));
  const filePath = path.join(dir, 'actions.json');
  try {
    const first = createMacActionQueue({ filePath });
    const queued = queueMacAction(
      { type: 'send_message', tool: 'vscode', rowId, message: 'Keep this queued' },
      { now, queue: first },
    );
    assert.equal(queued.ok, true);

    const restarted = createMacActionQueue({ filePath });
    assert.equal(getPendingMacActions({ queue: restarted })[0].message, 'Keep this queued');
    recordFleetSnapshot(sendSnapshot('AVAILABLE'), { now: now + 1000 });
    const [dispatched] = getDispatchableMacActions({ now: now + 1000, queue: restarted });
    assert.equal(dispatched.status, 'in_flight');

    const afterRestart = createMacActionQueue({ filePath });
    assert.equal(getDispatchableMacActions({ now: now + 2000, queue: afterRestart })[0].id, dispatched.id);
    assert.equal(acknowledgeMacAction(dispatched.id, { queue: afterRestart }).id, dispatched.id);
    assert.deepEqual(getPendingMacActions({ queue: createMacActionQueue({ filePath }) }), []);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const blocker = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-action-blocker-'));
  const broken = createMacActionQueue({ filePath: path.join(blocker, 'actions.json') });
  fs.rmSync(blocker, { recursive: true, force: true });
  fs.writeFileSync(blocker, 'not a directory');
  try {
    assert.throws(
      () => queueMacAction({ type: 'toggle_switch', target: 'fleetd', state: 'off' }, { queue: broken }),
      /EEXIST|ENOTDIR/,
    );
    assert.deepEqual(getPendingMacActions({ queue: broken }), []);
  } finally {
    fs.rmSync(blocker, { force: true });
  }
});

test('recordFleetSnapshot ages and clears with the fleet cache', () => {
  resetFleetStateForTest();
  const t0 = 10000000;
  const saved = recordFleetSnapshot(SNAPSHOT_FIXTURE, { now: t0 });
  assert.equal(saved.ok, true);
  assert.equal(saved.snapshot.stale, false);

  const fresh = getFleetSnapshot({ now: t0 + 5000 });
  assert.equal(fresh.rows.length, 3);
  assert.equal(fresh.ageSec, 5);
  assert.equal(fresh.stale, false);

  const stale = getFleetSnapshot({ now: t0 + 120000 });
  assert.equal(stale.stale, true);

  resetFleetStateForTest();
  assert.equal(getFleetSnapshot(), null);
});

test('gateway /fleet/api/snapshot stores rows and state serves them', async () => {
  resetFleetStateForTest();
  const secret = 'gateway-snapshot-secret-321';
  const handle = createGateway({ env: { FLEET_TELEMETRY_SECRET: secret, TUI_GATEWAY_SECRET: secret } });
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const noSecret = await fetch(`${base}/fleet/api/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: SNAPSHOT_FIXTURE }),
    });
    assert.equal(noSecret.status, 401);

    const pushed = await fetch(`${base}/fleet/api/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fleet-telemetry-secret': secret },
      body: JSON.stringify({ source: 'fleet-status.py', status: SNAPSHOT_FIXTURE }),
    });
    assert.equal(pushed.status, 200);
    const pushedData = await pushed.json();
    assert.equal(pushedData.ok, true);
    assert.equal(pushedData.rows, 3);

    // The state route serialises this same accessor; asserting the accessor
    // keeps this sensor off the Google Sheets path the ticket read owns.
    const stored = getFleetSnapshot();
    assert.ok(stored);
    assert.equal(stored.rows.length, 3);
    assert.equal(stored.rows[0].location, 'Mac (local)');
    assert.equal(stored.rows[0].task, 'Building Sage Canadian Tax Product UI');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('gateway /fleet/api/state serialises the recorded fleet snapshot', async () => {
  resetFleetStateForTest();
  recordFleetSnapshot(SNAPSHOT_FIXTURE, { now: Date.now() });

  // Keep this sensor off the Google Sheets path: the ticket read is a
  // best-effort network call, and a throwing fetch makes it fall through to
  // the local projection instead of hanging on a live request.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network disabled in sensor'); };

  const handle = createGateway({ env: { FLEET_TEST_AUTH: '1', FLEET_TELEMETRY_SECRET: 'state-secret' } });
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const res = await realFetch(`http://127.0.0.1:${server.address().port}/fleet/api/state`);
    // Drain the body before asserting so a failure never leaves a socket open.
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.fleet.rows.length, 3);
    assert.equal(data.fleet.rows[0].task, 'Building Sage Canadian Tax Product UI');
    assert.ok(Array.isArray(data.tickets));
    assert.ok(Array.isArray(data.terminals));
  } finally {
    globalThis.fetch = realFetch;
    server.closeAllConnections?.();
    server.close();
  }
});

test('pushSnapshot posts the local status.json to the gateway snapshot door', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (calls.length === 1) {
      return { ok: true, status: 200, json: async () => SNAPSHOT_FIXTURE };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ok: true,
        rows: 3,
        receivedAt: '2026-10-22T23:40:00.000Z',
        stale: false,
        pendingActions: [{ id: 'act-pending' }],
        pendingActionIds: ['act-pending'],
      }),
    };
  };
  const res = await pushSnapshot({ fetchImpl, secret: 's3cret', gatewayUrl: 'https://example.test' });
  assert.equal(res.ok, true);
  assert.equal(res.rows, 3);
  assert.deepEqual(res.pendingActions, [{ id: 'act-pending' }]);
  assert.deepEqual(res.pendingActionIds, ['act-pending']);
  assert.ok(calls[1].url.endsWith('/fleet/api/snapshot'));
  assert.equal(calls[1].opts.headers['x-fleet-telemetry-secret'], 's3cret');
  const body = JSON.parse(calls[1].opts.body);
  assert.equal(body.status.project, 'sage-prototypes');
});

test('pushSnapshot attaches the collected agentwatch section to the gateway payload', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (calls.length === 1) {
      return { ok: true, status: 200, json: async () => SNAPSHOT_FIXTURE };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, rows: 3, receivedAt: '2026-10-22T23:40:00.000Z', stale: false, pendingActions: [], pendingActionIds: [] }),
    };
  };
  const agentwatch = { sessions: [{ id: 's1', tool: 'opencode' }], logs: { send: ['one line'] } };
  const res = await pushSnapshot({ fetchImpl, secret: 's3cret', gatewayUrl: 'https://example.test', agentwatch });
  assert.equal(res.ok, true);
  const body = JSON.parse(calls[1].opts.body);
  assert.deepEqual(body.agentwatch, agentwatch);
});

test('pushSnapshot forwards unified.agent_priority intact (never strips it)', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (calls.length === 1) throw new Error('local status endpoint offline');
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ok: true,
        rows: null,
        receivedAt: '2026-12-30T12:00:00.000Z',
        stale: false,
        pendingActions: [],
        pendingActionIds: [],
      }),
    };
  };
  const agentPriority = {
    schema: 'agent-priority/v1',
    generated_at: 1767096000,
    generated_at_iso: '2026-12-30T12:00:00Z',
    recommended_next: {
      review: {
        tool: 'opencode', model: 'openkodo/deepseek-v4.1-flash-1214', variant: 'high',
        host: 'dell-worker', seat: 'opencode:t3', pool_id: 'openkodo', tier: 'subscription',
        badge: 'est. $0.008 quota value', freshness: 'available',
        observed_at: '2026-12-30T11:56:00Z', observed_age_s: 240,
      },
    },
    groups: {
      free_pool: [{ tool: 'pi', model: 'pi/deepseek-v4.1-flash', badge: 'free pool', freshness: 'CAP_GAP' }],
      paid_subscriptions: [],
      payg: [],
      human_only_unclassified_blocked: [],
    },
    pools: { openkodo: { tier: 'subscription', status: 'available', pressure: 1.3144 } },
  };
  const unified = {
    schema: 'fleet-snapshot/v1',
    machines: [{ host: 'dell-worker' }],
    pipeline: {},
    agent_priority: agentPriority,
  };
  const res = await pushSnapshot({
    fetchImpl,
    fallbackOnSourceError: true,
    fleetSnapshot: unified,
    gatewayUrl: 'https://example.test',
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.endsWith('/fleet/api/snapshot'));
  const body = JSON.parse(calls[1].opts.body);
  assert.deepEqual(body.unified.agent_priority, agentPriority, 'agent_priority arrives intact');
});

test('gateway /fleet/api/state prefers unified.agent_priority, then local ~/.fleet/agent-priority.json fallback', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-agent-priority-local-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const localDoc = {
    schema: 'agent-priority/v1',
    generated_at_iso: '2026-12-30T11:00:00Z',
    recommended_next: {
      simple: {
        tool: 'pi', model: 'pi/local-fallback', variant: 'default', host: 'dell-worker',
        seat: 'pi:t3', pool_id: 'free-pi', tier: 'free', badge: 'free pool · local',
        freshness: 'CAP_GAP', observed_at: '2026-12-30T10:58:00Z', observed_age_s: 120,
      },
    },
    groups: {
      free_pool: [{ tool: 'pi', model: 'pi/local-fallback', badge: 'free pool · local', freshness: 'CAP_GAP' }],
      paid_subscriptions: [],
      payg: [],
      human_only_unclassified_blocked: [],
    },
    pools: {},
  };
  const unifiedDoc = {
    schema: 'agent-priority/v1',
    generated_at_iso: '2026-12-30T12:00:00Z',
    recommended_next: {
      review: {
        tool: 'opencode', model: 'openkodo/unified-model', variant: 'high', host: 'dell-worker',
        seat: 'opencode:t3', pool_id: 'openkodo', tier: 'subscription', badge: 'est. $0.008 quota value',
        freshness: 'available', observed_at: '2026-12-30T11:58:00Z', observed_age_s: 60,
      },
    },
    groups: {
      free_pool: [],
      paid_subscriptions: [{ tool: 'opencode', model: 'openkodo/unified-model', badge: 'est. $0.008 quota value', freshness: 'available' }],
      payg: [],
      human_only_unclassified_blocked: [],
    },
    pools: {},
  };
  fs.mkdirSync(path.join(tmp, '.fleet'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.fleet', 'agent-priority.json'), JSON.stringify(localDoc));

  resetFleetStateForTest();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('network disabled in sensor'); };
  const handle = createGateway({
    env: {
      FLEET_TEST_AUTH: '1',
      FLEET_TELEMETRY_SECRET: 'state-secret',
      HOME: tmp,
      FLEET_AGENT_PRIORITY_PATH: '',
    },
  });
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const localRes = await realFetch(`${base}/fleet/api/state`);
    const localData = await localRes.json();
    assert.equal(localData.agentPriority.schema, 'agent-priority/v1');
    assert.equal(localData.agentPriority.recommendedNext[0].model, 'pi/local-fallback');

    recordFleetUnified({
      schema: 'fleet-snapshot/v1',
      pipeline: {},
      agent_priority: unifiedDoc,
    });
    const unifiedRes = await realFetch(`${base}/fleet/api/state`);
    const unifiedData = await unifiedRes.json();
    assert.equal(unifiedData.agentPriority.recommendedNext[0].model, 'openkodo/unified-model');
    assert.equal(unifiedData.agentPriority.counts.paid_subscriptions, 1);
  } finally {
    globalThis.fetch = realFetch;
    server.closeAllConnections?.();
    server.close();
  }
});

test('normalizeFleetSnapshot carries dispatcher and agentwatch sections, capped and allowlisted', () => {
  const t0 = Date.parse('2026-12-18T00:00:00.000Z');
  const payload = {
    project: 'sage-prototypes',
    updated: '2026-12-18T00:00:00.000Z',
    channels: [{ name: 'Mac (local)', resources: [] }],
    agents: [{
      group: 'build', agent: 'A1', thread: 'thread one', tool: 'opencode', model_name: 'm-one',
      state: 'WORKING', age: '2m', now: 'x'.repeat(400), round: '3', next: 'review', next_round: '4',
      queued: 2, last: 'finished step', evil: 'drop-me',
    }],
    lanes: [{ id: 'l1', name: 'Lane1', tool: 'opencode', role: 'worker', enabled: true, state: 'AVAILABLE', channel: 'Mac', detail: 'standing by', source: 'probe', age: '1m', host: 'Mac', secret: 'drop-me' }],
    finished: ['shipped thing'],
    fleetd_alerts: ['fleetd is grumpy'],
    watcher: { pid: '42', alive: true, expect: ['agent-watch'], alerts: ['watcher alert'] },
    agentwatch: {
      collectedAt: '2026-12-18T00:00:00.000Z',
      lastRun: '2026-12-17T23:58:00.000Z',
      heartbeat: 30,
      evilTop: 'drop-me',
      machines: [{ name: 'This Mac', ok: true, cpuPct: 12.5, load15: 2.5, memTotalMb: 8192, memUsedMb: 4096, diskPct: 90, checkedAt: t0 / 1000, token: 'drop-me' }],
      sessions: [{ tool: 'opencode', id: 'ses_1', title: 'Ticket work', model: 'm', busy: true, lastActivity: (t0 / 1000) - 60, branch: 'agent/x', project: 'p', why: 'mid-turn', ticket: '12', output: 'SHOULD-DROP' }],
      remoteSessions: [{ tool: 'opencode', id: 'ses_2', title: 'Remote work', model: 'm', busy: false, host: 'VPS2', where: 'VPS2', lastActivity: (t0 / 1000) - 120, why: 'idle', ticket: '34' }],
      machineAlerts: { 'This Mac': ['disk 97% used'] },
      dashboard: { paused: false, capacityOk: true, backlogCounts: { TODO: 3 }, projectCounts: {}, freeModels: [{ tool: 'opencode', model: 'fm', where: 'VPS2', sessions: 1, busy: 0, stateStatus: 'ok' }] },
      blocked: { at: t0 / 1000, items: [{ number: 7, title: 'Blocked thing', project: 'fleet', reason: 'conflict', kind: 'blocked', since: 0, next: 'rebase', url: 'https://example.test/7' }] },
      reaper: { headlessNow: 1, lastFreedMb: 42, lastKilled: 2, lastRun: t0 / 1000, history: [{ at: t0 / 1000, freedMb: 42, killed: 2, reasons: ['excess (>2)'] }] },
      logs: { send: Array.from({ length: 30 }, (_, i) => 'send line ' + i), slots: [], history: ['h1'] },
    },
  };
  const snap = normalizeFleetSnapshot(payload, { now: t0 });
  assert.ok(snap);
  // Dispatcher: picked, capped, unknown fields dropped.
  assert.equal(snap.dispatcher.agents.length, 1);
  assert.equal(snap.dispatcher.agents[0].agent, 'A1');
  assert.equal(snap.dispatcher.agents[0].now.length, 300);
  assert.ok(snap.dispatcher.agents[0].now.endsWith('…'));
  assert.equal(snap.dispatcher.agents[0].evil, undefined);
  assert.equal(snap.dispatcher.lanes[0].name, 'Lane1');
  assert.equal(snap.dispatcher.lanes[0].secret, undefined);
  assert.deepEqual(snap.dispatcher.finished, ['shipped thing']);
  assert.deepEqual(snap.dispatcher.alerts, ['fleetd is grumpy']);
  // AgentWatch: picked, capped, bounded logs, no passthrough of extras.
  assert.equal(snap.agentwatch.evilTop, undefined);
  assert.equal(snap.agentwatch.watcher.alive, true);
  assert.equal(snap.agentwatch.watcher.pid, '42');
  assert.equal(snap.agentwatch.stateAgeSec, 120);
  assert.equal(snap.agentwatch.machines[0].token, undefined);
  assert.equal(snap.agentwatch.machines[0].memUsedMb, 4096);
  assert.equal(snap.agentwatch.sessions[0].output, undefined);
  assert.equal(snap.agentwatch.sessions[0].busy, true);
  assert.ok(snap.agentwatch.sessions[0].lastActivity.startsWith('2026-12-17T23:59'));
  assert.equal(snap.agentwatch.remoteSessions[0].host, 'VPS2');
  assert.deepEqual(snap.agentwatch.machineAlerts['This Mac'], ['disk 97% used']);
  assert.equal(snap.agentwatch.dashboard.backlogCounts.TODO, 3);
  assert.equal(snap.agentwatch.blocked.items[0].number, 7);
  assert.equal(snap.agentwatch.reaper.headlessNow, 1);
  assert.equal(snap.agentwatch.logs.send.length, 25);
  assert.equal(snap.agentwatch.logs.send[24], 'send line 29');
});

test('collectAgentWatch reads Mac watcher state tolerantly', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-agentwatch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const nowSec = Math.floor(Date.now() / 1000);
  const watchDir = path.join(tmp, '.local', 'state', 'agent-watch');
  fs.mkdirSync(watchDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, '.fleet', 'slots'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'Library', 'Logs'), { recursive: true });
  fs.writeFileSync(path.join(watchDir, 'state.json'), JSON.stringify({
    last_run: nowSec - 30,
    heartbeat: 30,
    machines: [{ name: 'This Mac', ok: true, cpu_pct: 5, load15: 1.5, cores: 8, mem_total_mb: 8192, mem_used_mb: 1024, checked_at: nowSec }],
    sessions: { opencode: [{ id: 's1', title: 'T', model: 'm', busy: true, last_activity: nowSec - 10, branch: 'agent/b', project: 'p', why: 'mid-turn', ticket: '9', output: 'not collected' }], vscode: [] },
    remote_sessions: [{ id: 'r1', tool: 'opencode', title: 'RT', model: 'm', busy: false, host: 'VPS2', where: 'VPS2', last: nowSec - 20, why: 'idle', ticket: '3' }],
    machine_alerts: { 'This Mac': { disk: { detail: 'disk 97% used' } } },
    dashboard: { paused: false, capacity_ok: true, backlog: { counts: { TODO: 2 } }, project: { counts: { DONE: 5 } }, free: { models: [{ tool: 'opencode', model: 'fm', where: 'VPS2', sessions: 1, busy: 0, state_status: 'ok' }] } },
  }));
  fs.writeFileSync(path.join(watchDir, 'blocked.json'), JSON.stringify({ at: nowSec, blocked: [{ number: 7, title: 'B', project: 'fleet', reason: 'conflict', kind: 'blocked', since: 0, next: 'rebase', url: 'https://example.test/7' }] }));
  fs.writeFileSync(path.join(watchDir, 'reaper.json'), JSON.stringify({ headless_now: 1, last_freed_mb: 10, last_killed: 2, last_run: nowSec - 60, last_kill_at: nowSec - 90, history: [{ at: nowSec - 120, freed_mb: 10, killed: 2, reasons: ['excess (>2)'] }] }));
  fs.writeFileSync(path.join(watchDir, 'history.jsonl'), '{"at":1}\n{"at":2}\n');
  fs.writeFileSync(path.join(tmp, '.fleet', 'slots', 'history.log'), 'ACQUIRE slot=1\nRELEASE slot=1\n');
  fs.writeFileSync(path.join(tmp, 'Library', 'Logs', 'fleet-send.log'), 'opencode ses_1 chars=10 exit=0\n');

  const w = collectAgentWatch({ home: tmp, now: nowSec * 1000 });
  assert.equal(w.sessions.length, 1);
  assert.equal(w.sessions[0].id, 's1');
  assert.equal(w.sessions[0].busy, true);
  assert.equal(w.sessions[0].output, undefined);
  assert.equal(w.machines[0].memUsedMb, 1024);
  assert.equal(w.remoteSessions[0].host, 'VPS2');
  assert.deepEqual(w.machineAlerts['This Mac'], ['disk 97% used']);
  assert.equal(w.dashboard.backlogCounts.TODO, 2);
  assert.equal(w.dashboard.freeModels[0].model, 'fm');
  assert.equal(w.blocked.items[0].number, 7);
  assert.equal(w.reaper.headlessNow, 1);
  assert.equal(w.logs.send.length, 1);
  assert.equal(w.logs.slots.length, 2);
  assert.equal(w.logs.history.length, 2);
  assert.ok(w.lastRun.startsWith('20'));

  const empty = collectAgentWatch({ home: path.join(tmp, 'missing'), now: nowSec * 1000 });
  assert.deepEqual(empty.sessions, []);
  assert.deepEqual(empty.logs.send, []);
});

test('action receipt store deduplicates completed actions, retries deferred actions, and restricts file permissions', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-action-receipts-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const directory = path.join(tmp, 'state');
  const filePath = path.join(directory, 'receipts.json');
  const action = { id: 'act-receipt-test' };
  const store = createActionReceiptStore({ filePath });
  let executions = 0;

  const deferred = await store.execute(action, async () => {
    executions += 1;
    return { id: action.id, ok: false, message: 'Session is busy', deferred: true };
  });
  assert.equal(deferred.deferred, true);

  const completed = await createActionReceiptStore({ filePath }).execute(action, async () => {
    executions += 1;
    return { id: action.id, ok: true, message: 'Visible submission confirmed' };
  });
  const duplicate = await createActionReceiptStore({ filePath }).execute(action, async () => {
    executions += 1;
    throw new Error('Completed action must not be executed again');
  });
  assert.equal(executions, 2);
  assert.equal(completed.ok, true);
  assert.deepEqual(duplicate, completed);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
});

test('#2188 executeMacAction allowance_refresh enforces 1h cooldown and force bypasses', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-allowance-refresh-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = tmp;
  const toolingDir = path.join(home, '.fleet', 'runtime', 'tooling', 'fleet');
  fs.mkdirSync(toolingDir, { recursive: true });
  for (const name of ['fleet-model-doctor.py', 'allowance-manager.py', 'agent-prioritizer.py', 'fleet-snapshot-produce.py']) {
    fs.writeFileSync(path.join(toolingDir, name), '');
  }
  const configDir = path.join(home, '.config', 'health-tracker');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'fleet-snapshot-push.mjs'), '');
  const allowancePath = path.join(home, '.fleet', 'allowance.json');
  const priorityPath = path.join(home, '.fleet', 'agent-priority.json');
  fs.writeFileSync(allowancePath, JSON.stringify({
    last_allowance_check_at: '2026-12-31T12:00:00Z', pools: {}, models: {},
  }));
  const calls = [];
  const fakeRun = (cmd, args = []) => {
    calls.push([cmd, ...args]);
    return '';
  };
  const base = { home, allowancePath, priorityPath, toolingDir, runCmd: fakeRun };
  const at1230 = Date.parse('2026-12-31T12:30:00Z');
  const cooling = await executeMacAction({ id: 'act-allowance-cool', type: 'allowance_refresh', force: false, actor: 'fleet-v14' },
    { ...base, now: at1230 });
  assert.equal(cooling.ok, true);
  assert.equal(cooling.skipped, 'cooldown');
  assert.equal(cooling.nextAutoCheckAt, '2026-12-31T13:00:00.000Z');
  assert.equal(calls.length, 0, 'cooldown does not run doctor or scraping');

  const receiptPath = path.join(home, 'receipts.json');
  const receiptStore = createActionReceiptStore({ filePath: receiptPath });
  const receiptOutcome = await receiptStore.execute({ id: 'act-allowance-receipt' }, async () => cooling);
  assert.equal(receiptOutcome.skipped, 'cooldown');
  assert.equal(receiptOutcome.nextAutoCheckAt, '2026-12-31T13:00:00.000Z');

  const forced = await executeMacAction({ id: 'act-allowance-force', type: 'allowance_refresh', force: true, actor: 'fleet-v14' },
    { ...base, now: at1230 });
  assert.equal(forced.ok, true);
  assert.equal(forced.skipped, undefined);
  assert.equal(forced.checkedAt, '2026-12-31T12:30:00.000Z');
  const joined = calls.map((c) => c.join(' '));
  assert.ok(joined.some((s) => s.includes('fleet-model-doctor.py') && s.includes('--apply')));
  assert.ok(joined.some((s) => s.includes('allowance-manager.py') && s.includes('--sniff-errors')));
  assert.ok(joined.some((s) => s.includes('agent-prioritizer.py') && s.includes('publish')));
  assert.ok(joined.some((s) => s.includes('fleet-snapshot-produce.py')));
  assert.ok(joined.some((s) => s.includes('fleet-snapshot-push.mjs') && s.includes('--once') && s.includes('--no-actions')));
  const updated = JSON.parse(fs.readFileSync(allowancePath, 'utf8'));
  assert.equal(updated.last_allowance_check_at, '2026-12-31T12:30:00.000Z');

  calls.length = 0;
  const autoLater = await executeMacAction({ id: 'act-allowance-later', type: 'allowance_refresh', force: false },
    { ...base, now: Date.parse('2026-12-31T13:31:00Z') });
  assert.equal(autoLater.ok, true);
  assert.equal(autoLater.skipped, undefined);
  assert.equal(autoLater.checkedAt, '2026-12-31T13:31:00.000Z');
  assert.ok(calls.length > 0, 'expired cooldown runs the check chain');
});

test('action receipt store converts interrupted delivery to an explicit no-retry result', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-action-interrupted-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filePath = path.join(tmp, 'receipts.json');
  const action = { id: 'act-interrupted-test' };
  fs.writeFileSync(filePath, JSON.stringify({
    version: 1,
    receipts: [{ id: action.id, state: 'started', startedAt: new Date().toISOString() }],
  }));
  let executions = 0;

  const interrupted = await createActionReceiptStore({ filePath }).execute(action, async () => {
    executions += 1;
    return { id: action.id, ok: true, message: 'Must not be resent' };
  });
  const replay = await createActionReceiptStore({ filePath }).execute(action, async () => {
    executions += 1;
    throw new Error('Interrupted action must not be executed again');
  });
  assert.equal(executions, 0);
  assert.equal(interrupted.ok, false);
  assert.match(interrupted.message, /not retried automatically/);
  assert.deepEqual(replay, interrupted);
});

test('getFleetNodes separates PM ticket claim from worker liveness badge', () => {
  resetFleetStateForTest();
  const t0 = 10000000;

  // 1. Idle beat from Mac + 'In progress' ticket on PM sheet:
  // Stale ticket does NOT paint an idle beat green! Badge must stay 'idle'.
  recordFleetHeartbeat({
    location: 'Mac',
    agent: 'Antigravity (Gemini 3.8 Flash High)',
    phase: 'idle',
    task: 'Waiting for instructions',
  }, { now: t0 });

  const mockTickets = [
    {
      id: 'spec:fleet-refine',
      originalRequest: 'Refine fleet telemetry with PM sync and refresh button',
      owner: 'Antigravity (Gemini 3.8 Flash High) @ mac',
      status: 'In progress',
    },
  ];

  let nodes = getFleetNodes({ now: t0, tickets: mockTickets });
  let mac = nodes.find((n) => n.location === 'Mac');
  assert.ok(mac);
  // Badge comes from worker: idle!
  assert.equal(mac.status, 'idle');
  // Ticket claim is projected in ticketKey
  assert.equal(mac.ticketKey, 'spec:fleet-refine');
  assert.equal(mac.task, 'Waiting for instructions');

  // 2. Working pane with no reported sentence displays 'Sentence missing'
  recordFleetHeartbeat({
    location: 'Mac',
    agent: 'Antigravity (Gemini 3.8 Flash High)',
    phase: 'working',
    task: '', // empty sentence
  }, { now: t0 });

  nodes = getFleetNodes({ now: t0, tickets: mockTickets });
  mac = nodes.find((n) => n.location === 'Mac');
  assert.equal(mac.status, 'working');
  assert.equal(mac.task, 'Sentence missing');
});

test('location mapping prevents grok-vps from lighting VM and flags multi-claims', () => {
  resetFleetStateForTest();
  const t0 = 10000000;

  const mockTickets = [
    {
      id: 'spec:grok-task',
      originalRequest: 'Grok background synthesis',
      owner: 'Grok @ grok-vps',
      status: 'In progress',
    },
    {
      id: 'spec:mac-1',
      originalRequest: 'First Mac task',
      owner: 'Gemini @ mac',
      status: 'In progress',
    },
    {
      id: 'spec:mac-2',
      originalRequest: 'Second Mac task',
      owner: 'Gemini @ mac',
      status: 'In progress',
    },
  ];

  const nodes = getFleetNodes({ now: t0, tickets: mockTickets });

  // 1. grok-vps matches Grok VM, NEVER VM
  const vm = nodes.find((n) => n.location === 'VM');
  assert.ok(vm);
  assert.notEqual(vm.ticketKey, 'spec:grok-task');

  const grokVm = nodes.find((n) => n.location === 'Grok VM');
  assert.ok(grokVm);
  assert.equal(grokVm.ticketKey, 'spec:grok-task');

  // 2. Multi-claim on Mac: two 'In progress' tickets flags multiClaim: true
  const mac = nodes.find((n) => n.location === 'Mac');
  assert.ok(mac);
  assert.equal(mac.multiClaim, true);
  assert.ok(mac.ticketKey.includes('spec:mac-1'));
  assert.ok(mac.ticketKey.includes('spec:mac-2'));
});

test('mock stand-ins are reported offline', () => {
  resetFleetStateForTest();
  const t0 = 10000000;

  recordFleetHeartbeat({
    location: 'Collab',
    agent: 'Collab Worker',
    phase: 'working',
    standin: true,
  }, { now: t0 });

  recordFleetHeartbeat({
    location: 'Grok VM',
    agent: 'Grok Worker',
    phase: 'working',
    standin: true,
  }, { now: t0 });

  const nodes = getFleetNodes({ now: t0 });
  const collab = nodes.find((n) => n.location === 'Collab');
  assert.ok(collab);
  assert.equal(collab.status, 'offline');
  assert.equal(collab.task, 'Offline (mock standin)');

  const grokVm = nodes.find((n) => n.location === 'Grok VM');
  assert.ok(grokVm);
  assert.equal(grokVm.status, 'offline');
  assert.equal(grokVm.task, 'Offline (mock standin)');
});

test('on-demand refresh bypasses 15-second in-memory cache', async () => {
  resetFleetStateForTest();
  const res1 = await getFleetTickets();
  assert.ok(Array.isArray(res1));

  // Call with refresh: true to bypass cache
  const res2 = await getFleetTickets({ refresh: true });
  assert.ok(Array.isArray(res2));
});

test('heartbeat endpoint enforces authentication and rejects spoofed locations', async () => {
  resetFleetStateForTest();
  const secret = 'gateway-secret-telemetry-999';
  const env = {
    FLEET_TELEMETRY_SECRET: secret,
    FLEET_SECRET_MAC: 'mac-scoped-secret-777',
  };

  const handle = createGateway({ env });
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated beat is rejected with 401
    const unauthRes = await fetch(`${base}/fleet/api/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ location: 'Mac', phase: 'working', task: 'Unauth attempt' }),
    });
    assert.equal(unauthRes.status, 401);

    // 2. Bad secret is rejected with 401
    const badSecretRes = await fetch(`${base}/fleet/api/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fleet-telemetry-secret': 'wrong-secret',
      },
      body: JSON.stringify({ location: 'Mac', phase: 'working', task: 'Bad secret attempt' }),
    });
    assert.equal(badSecretRes.status, 401);

    // 3. Valid global secret admits (agent identifies the model — required)
    const validRes = await fetch(`${base}/fleet/api/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fleet-telemetry-secret': secret,
      },
      body: JSON.stringify({ location: 'Mac', agent: 'Probe Agent', phase: 'working', task: 'Valid global secret' }),
    });
    assert.equal(validRes.status, 200);

    // 4. Mismatched location with host-scoped secret is rejected with 403
    const spoofRes = await fetch(`${base}/fleet/api/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-fleet-telemetry-secret': 'mac-scoped-secret-777',
      },
      body: JSON.stringify({ location: 'VM', phase: 'working', task: 'Spoofed VM from Mac key' }),
    });
    assert.equal(spoofRes.status, 403);
  } finally {
    server.close();
  }
});


test('heartbeat without agent is refused and never stored', async () => {
  resetFleetStateForTest();
  const t0 = 10000000;

  // Unit level: no agent and no model → refused
  const noAgent = recordFleetHeartbeat({ location: 'Mac', phase: 'working', task: 'Agent-less probe' }, { now: t0 });
  assert.equal(noAgent.ok, false);
  assert.equal(noAgent.error, 'missing agent');

  // Explicit "Unknown" is not an identity either
  const unknown = recordFleetHeartbeat({ location: 'Mac', agent: 'Unknown', phase: 'working' }, { now: t0 });
  assert.equal(unknown.ok, false);

  // Nothing stored: Mac pane stays off the reporter path
  const nodes = getFleetNodes({ now: t0 });
  const mac = nodes.find((n) => n.location === 'Mac');
  assert.notEqual(mac.agent, 'Unknown');

  // HTTP level: authenticated but agent-less → 400, not 200
  const secret = 'gateway-secret-telemetry-444';
  const handle = createGateway({ env: { FLEET_TELEMETRY_SECRET: secret } });
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/fleet/api/heartbeat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fleet-telemetry-secret': secret },
      body: JSON.stringify({ location: 'Mac', phase: 'working', task: 'Agent-less probe' }),
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
  }
});

test('beats older than 60m read offline instead of stale forever', () => {
  resetFleetStateForTest();
  const t0 = 10000000;

  recordFleetHeartbeat({
    location: 'Mac',
    agent: 'Antigravity (Gemini 3.8 Flash High)',
    phase: 'working',
    task: 'Session ended without disconnect',
  }, { now: t0 });

  // 20m: stale, last phase kept
  let nodes = getFleetNodes({ now: t0 + 20 * 60 * 1000 });
  assert.equal(nodes.find((n) => n.location === 'Mac').status, 'stale');

  // 61m: reporter gone → offline, no badge, no sentence
  nodes = getFleetNodes({ now: t0 + 61 * 60 * 1000 });
  const mac = nodes.find((n) => n.location === 'Mac');
  assert.equal(mac.status, 'offline');
  assert.equal(mac.lastPhase, 'offline');
  assert.equal(mac.agent, '—');
  assert.equal(mac.task, 'No reporter (last beat expired)');
});

test('VM pane shows one row per live opencode session with model and working marker', async () => {
  resetFleetStateForTest();
  const t0 = 10000000;
  const { DatabaseSync } = await import('node:sqlite');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-vm-'));
  const dbPath = path.join(tmpHome, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`create table session_v2 (id text, model text, directory text, title text, time_updated integer, time_archived integer)`);
  db.exec(`create table session_message (session_id text, type text, time_created integer, data text)`);
  const ins = db.prepare(`insert into session_v2 (id, model, directory, title, time_updated, time_archived) values (?, ?, ?, ?, ?, ?)`);
  const msg = db.prepare(`insert into session_message (session_id, type, time_created, data) values (?, ?, ?, ?)`);
  ins.run('ses_working', JSON.stringify({ id: 'space-bunny-free', providerID: 'opencode' }), '/home/ubuntu', 'Meal QA audit', t0 - 2 * 60 * 1000, null);
  msg.run('ses_working', 'assistant', t0 - 60 * 1000, JSON.stringify({ time: { created: 1, streamed: 2 } }));
  ins.run('ses_idle', JSON.stringify({ id: 'muse-spark', providerID: 'opencode-go' }), '/home/ubuntu/src/Health-tracker', 'None', t0 - 5 * 60 * 1000, null);
  msg.run('ses_idle', 'idle', t0 - 4 * 60 * 1000, JSON.stringify({ time: { created: 1 }, outcome: 'succeeded' }));
  ins.run('ses_old', JSON.stringify({ id: 'old-model', providerID: 'opencode' }), '/home/ubuntu', 'Cold session', t0 - 30 * 60 * 1000, null);
  ins.run('ses_arch', JSON.stringify({ id: 'archived-model', providerID: 'opencode' }), '/home/ubuntu', 'Archived', t0 - 1 * 60 * 1000, t0);
  // Row clock stale but the message stream is fresh: a turn still generating.
  ins.run('ses_stream', JSON.stringify({ id: 'stream-model', providerID: 'opencode' }), '/home/ubuntu', 'Slow stream', t0 - 40 * 60 * 1000, null);
  msg.run('ses_stream', 'assistant', t0 - 2 * 60 * 1000, JSON.stringify({ time: { created: 1, streamed: 2 } }));
  // Headless worker child: no model recorded, but a sheet-todo title names
  // the ticket — visible as a worker row. Untitled model-less rows stay out.
  ins.run('ses_worker', null, '/home/ubuntu', 'sheet-todo worker card:tag_x', t0 - 3 * 60 * 1000, null);
  msg.run('ses_worker', 'assistant', t0 - 60 * 1000, JSON.stringify({ time: { created: 1, streamed: 2 } }));
  ins.run('ses_junk', null, '/home/ubuntu', '', t0 - 3 * 60 * 1000, null);
  db.close();

  // One row per session: no aggregate sentence, each row carries its own model.
  // Cold cache first: the hot path never scans synchronously (2026-11-06
  // outage), so it renders the idle VM row and warms the cache off-loop.
  const tickets = [{ id: 'spec:vm-claim', owner: 'Some Agent @ vps-id', status: 'In progress' }];
  const cold = getFleetNodes({ now: t0, home: tmpHome, vmOpencodeDb: dbPath, tickets });
  assert.ok(cold.some((n) => n.location === 'VM'), 'VM pane still rendered on cold cache');
  // A bounded off-loop refresh populates the session rows; afterwards the
  // hot path serves them synchronously.
  const fresh = await readStatusVmRowsFresh({ home: tmpHome, dbPath, now: t0, timeoutMs: 15000 });
  // Raw rows include the untitled model-less junk row; the pane mapping
  // (vmSessionRows) drops it, so the dashboard still shows exactly 4.
  assert.equal(fresh.length, 5);
  assert.ok(fresh.some((r) => r.id === 'ses_junk'));
  const nodes = getFleetNodes({ now: t0, home: tmpHome, vmOpencodeDb: dbPath, tickets });
  const vmRows = nodes.filter((n) => n.location === 'VM');
  assert.equal(vmRows.length, 4);
  const byAgent = (a) => vmRows.find((r) => r.agent === a);
  assert.equal(byAgent('opencode/space-bunny-free').status, 'working');
  assert.equal(byAgent('opencode/space-bunny-free').task, 'Meal QA audit');
  assert.equal(byAgent('opencode/muse-spark').status, 'idle');
  assert.equal(byAgent('opencode/muse-spark').task, 'Health-tracker');
  assert.equal(byAgent('opencode/stream-model').status, 'working');
  const worker = byAgent('worker');
  assert.ok(worker, 'titled model-less worker child shows');
  assert.equal(worker.status, 'working');
  assert.equal(worker.task, 'sheet-todo worker card:tag_x');
  assert.ok(!vmRows.some((r) => String(r.task || '') === ''), 'untitled model-less rows stay out');
  assert.ok(!vmRows.some((r) => r.task.includes('working:')));
  assert.ok(!vmRows.some((r) => r.task.includes('old-model') || r.task.includes('archived-model')));

  // The sheet claim attaches once, to the first row.
  assert.equal(vmRows[0].ticketKey, 'spec:vm-claim');
  assert.equal(vmRows[1].ticketKey, '');

  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('ticket projection follows the live sheet headers (key, LAST ACTIVITY)', async () => {
  resetFleetStateForTest();
  const { getFleetTickets: liveTickets } = await import('./lib/fleet-status.mjs');
  const tickets = await liveTickets({ refresh: true });
  assert.ok(tickets.length > 0, 'live sheet must project rows');
  for (const t of tickets) {
    // 'key' holds the ticket identity. The live human board names keys with
    // several project prefixes (spec:/req:/card:/task:/proj:/sync:/lane:/auto:,
    // bug-/fleet-/meal-/sheet-, ANALYST-/B2B-/DOCTOR-/HEALTH-GROUP-/F-13, …);
    // `ticketFromRow` falls back to a bare row index (`1`, `2`, …) only when
    // the id lookup misses. The invariant is a real key, never that fallback.
    assert.ok(String(t.id || '').trim().length > 0, `ticket id keeps sheet key, got ${t.id}`);
    assert.doesNotMatch(String(t.id), /^\d+$/, `ticket id keeps sheet key, got bare row index ${t.id}`);
    // 'LAST ACTIVITY' header carries the timestamp; a dash means the lookup missed.
    assert.notEqual(t.lastActivity, '—', `lastActivity projected for ${t.id}`);
  }
});

test('only a Drive FILE link becomes a screenshot; a folder, key, or prose stays text', () => {
  // A file link is a screenshot: the cell renders the picture, not the URL.
  assert.equal(
    driveFileIdFrom('https://drive.google.com/file/d/162xmQqnKFMd8z9G9BTZmadAeQBPsiEjM/view'),
    '162xmQqnKFMd8z9G9BTZmadAeQBPsiEjM',
  );
  assert.equal(
    driveFileIdFrom('https://drive.google.com/file/d/1yEcrqTRVFf358Bty6F0xnl29frgcbgDt/view?usp=sharing'),
    '1yEcrqTRVFf358Bty6F0xnl29frgcbgDt',
  );
  assert.equal(
    driveFileIdFrom('https://drive.google.com/thumbnail?id=162xmQqnKFMd8z9G9BTZmadAeQBPsiEjM&sz=w400'),
    '162xmQqnKFMd8z9G9BTZmadAeQBPsiEjM',
  );
  // A FOLDER is not one image — it must never be guessed into a screenshot.
  assert.equal(driveFileIdFrom('https://drive.google.com/drive/folders/1kY6Z2TDoNM5s0vuRiv_rXE_k145cDMnj'), '');
  // Prose and bare keys are not links at all.
  assert.equal(driveFileIdFrom('TRANSCRIPT+payload-render, real-surface render still owed'), '');
  assert.equal(driveFileIdFrom('spec:fleet-beat-fixes'), '');
  assert.equal(driveFileIdFrom('sync-2026-10-02b-checkouts'), '');
  assert.equal(driveFileIdFrom(''), '');
  assert.equal(driveFileIdFrom('—'), '');
  assert.equal(driveFileIdFrom('see https://example.com/a/b/c for detail'), '');
});

test('a row projects from either current-tab layout, not just the curated one', () => {
  // The curated layout: what the operator hand-writes.
  const curated = {
    'Original request': 'Do the thing',
    'Work done so far': 'Half of it',
    "What's left to do": 'The other half',
    'Owner': 'Space Bunny Free (high) VM',
    'Status': 'In progress',
    'Completion proof': 'https://drive.google.com/file/d/162xmQqnKFMd8z9G9BTZmadAeQBPsiEjM/view',
    'Completion gate': 'tsc 0',
    'last_activity': '2026-10-04T01:00:00Z',
  };
  // The projected layout: what pm-current used to write into `current` before
  // the 2026-10-04 split (it now owns its own `fleet` tab). The fallback stays
  // — a stale `current` once reverted to these headers and blanked five columns.
  const projected = {
    key: 'spec:x', goal: 'Do the thing', agent_note: 'Half of it',
    todo: 'The other half', owner: '', author: 'Space Bunny Free (high) VM',
    state: 'locked', stall_reason: '', last_activity: '2026-10-04T01:00:00Z',
  };
  const reader = (row) => (n) => String(row[n] ?? '').trim();

  const a = ticketFromRow(reader(curated), 0);
  assert.equal(a.originalRequest, 'Do the thing');
  assert.equal(a.owner, 'Space Bunny Free (high) VM');
  assert.equal(a.status, 'In progress');
  assert.equal(a.proofFileId, '162xmQqnKFMd8z9G9BTZmadAeQBPsiEjM');

  const b = ticketFromRow(reader(projected), 0);
  assert.equal(b.id, 'spec:x');
  assert.equal(b.originalRequest, 'Do the thing', 'goal stands in for the request');
  assert.equal(b.workDoneSoFar, 'Half of it', 'agent_note stands in for work done');
  assert.equal(b.whatsLeftToDo, 'The other half', 'todo stands in for what is left');
  assert.equal(b.owner, 'Space Bunny Free (high) VM', 'author stands in for owner');
  assert.equal(b.status, 'locked', 'state stands in for status — never the Pending placeholder');
  assert.equal(b.lastActivity, '2026-10-04T01:00:00Z');
  // No proof column in the projected layout, so the cell stays text, not a guess.
  assert.equal(b.proofFileId, '');
  assert.equal(b.completionProof, '—');
});

test('normalizeMacTelemetry normalises switches, system resources and top processes', () => {
  const rawMac = {
    hostname: 'test-mac',
    switches: [
      { id: 'fleetd', label: 'Fleet Daemon', on: true, detail: 'PID 1234' },
      { id: 'sage_sync', label: 'Sage Sync', on: false },
    ],
    resources: {
      cpuCount: 8,
      loadAvg: [1.5, 2.0, 2.5],
      memory: { totalGb: 16, usedGb: 10, wiredGb: 4, compressedGb: 2, freeGb: 6, usedPct: 62 },
      disk: { totalGib: 500, usedGib: 300, availGib: 200, usedPct: 60 },
    },
    processes: [
      { pid: 1001, name: 'node', command: 'node server.js', cpuPct: 15.2, rssMb: 250, killable: true },
      { pid: 99, name: 'kernel_task', cpuPct: 5.0, killable: false },
    ],
  };

  const norm = normalizeMacTelemetry(rawMac);
  assert.ok(norm);
  assert.equal(norm.hostname, 'test-mac');
  assert.equal(norm.switches.length, 2);
  assert.equal(norm.switches[0].id, 'fleetd');
  assert.equal(norm.switches[0].on, true);
  assert.equal(norm.resources.cpuCount, 8);
  assert.equal(norm.resources.memory.usedPct, 62);
  assert.equal(norm.processes.length, 2);
  assert.equal(norm.processes[0].pid, 1001);
  assert.equal(norm.processes[0].killable, true);
});

test('queueMacAction validates switch toggles and pids and keeps actions until acknowledged', () => {
  resetFleetStateForTest();
  const q1 = queueMacAction({ type: 'toggle_switch', target: 'fleetd', state: 'off' });
  assert.equal(q1.ok, true);
  assert.equal(q1.action.target, 'fleetd');
  assert.equal(q1.action.state, 'off');

  const qBad = queueMacAction({ type: 'toggle_switch', target: 'unknown_service', state: 'on' });
  assert.equal(qBad.ok, false);

  const qKill = queueMacAction({ type: 'kill_pid', pid: 4321 });
  assert.equal(qKill.ok, true);

  const actions = getDispatchableMacActions();
  assert.equal(actions.length, 2);
  assert.equal(actions[0].target, 'fleetd');
  assert.equal(actions[1].pid, 4321);
  assert.equal(getPendingMacActions().length, 2);

  assert.equal(getDispatchableMacActions().length, 2, 'unacknowledged actions are returned again');
  for (const action of actions) acknowledgeMacAction(action.id);
  assert.equal(getDispatchableMacActions().length, 0);
});

test('Mac action queue refuses overflow without evicting earlier actions', () => {
  resetFleetStateForTest();
  const firstAt = Date.now();
  const accepted = [];
  for (let i = 0; i < 20; i += 1) {
    const result = queueMacAction(
      { type: 'toggle_switch', target: 'fleetd', state: 'off' },
      { now: firstAt + i },
    );
    assert.equal(result.ok, true);
    accepted.push(result.action.id);
  }
  assert.equal(
    queueMacAction({ type: 'kill_pid', pid: 4321 }, { now: firstAt + 21 }).error,
    'Mac action queue is full',
  );
  assert.deepEqual(getPendingMacActions().map((action) => action.id), accepted);
});

test('executeMacAction starts OpenCode only for the exact fresh idle watcher session', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-send-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const statePath = path.join(home, '.local', 'state', 'agent-watch', 'state.json');
  const binary = path.join(home, '.opencode', 'bin', 'opencode');
  const sendLogPath = path.join(home, 'Library', 'Logs', 'fleet-send.log');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(binary, '');
  const sessionId = 'ses_abcd1234';
  const writeState = (sessions) => fs.writeFileSync(statePath, JSON.stringify({
    heartbeat: 60,
    last_run: Date.now() / 1000,
    sessions: { opencode: sessions },
  }));
  writeState([{ id: sessionId, busy: false }]);
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    setImmediate(() => child.emit('exit', 0));
    return child;
  };
  const action = {
    id: 'act-test',
    type: 'send_message',
    tool: 'opencode',
    rowId: `watch:opencode:${sessionId}`,
    sessionId,
    message: 'Return FLEET-ACK',
  };
  const result = await executeMacAction(action, { home, watchStatePath: statePath, sendLogPath, spawnImpl });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, binary);
  assert.ok(calls[0].args.includes(sessionId));
  assert.ok(calls[0].args.includes(action.message));
  await new Promise((resolve) => setImmediate(resolve));
  assert.doesNotMatch(fs.readFileSync(sendLogPath, 'utf8'), /Return FLEET-ACK/);

  writeState([{ id: sessionId, busy: true }]);
  const refused = await executeMacAction(action, { home, watchStatePath: statePath, sendLogPath, spawnImpl });
  assert.equal(refused.ok, false);
  assert.equal(refused.deferred, true);
  assert.match(refused.message, /busy or its state is unknown/);
  assert.equal(calls.length, 1);
});

test('executeMacAction waits for the VS Code sender acknowledgement', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-vscode-send-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const statePath = path.join(home, '.local', 'state', 'agent-watch', 'state.json');
  const helperPath = path.join(home, '.config', 'health-tracker', 'fleet-vscode-screen-send.mjs');
  const sendLogPath = path.join(home, 'Library', 'Logs', 'fleet-send.log');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.mkdirSync(path.dirname(helperPath), { recursive: true });
  fs.writeFileSync(helperPath, '');
  fs.writeFileSync(statePath, JSON.stringify({
    heartbeat: 60,
    last_run: Date.now() / 1000,
    sessions: { vscode: [{ id: 'cafe1234', busy: false }] },
  }));
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.unref = () => {};
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ ok: true, message: 'Visible submission confirmed' })}\n`);
      child.emit('exit', 0);
    });
    return child;
  };
  const result = await executeMacAction({
    id: 'act-vscode-test',
    type: 'send_message',
    tool: 'vscode',
    rowId: 'watch:vscode:cafe1234',
    sessionId: 'cafe1234',
    message: 'Return VSCODE-ACK',
  }, { home, watchStatePath: statePath, helperPath, sendLogPath, spawnImpl });
  assert.equal(result.ok, true);
  assert.match(result.message, /Visible submission confirmed/);
});

test('gateway serves /fleet/sw.js and queues Mac actions until the reporter acknowledges them', async () => {
  resetFleetStateForTest();
  const secret = 'gw-test-sec-999';
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-actions-'));
  const queuePath = path.join(queueDir, 'actions.json');
  const env = {
    FLEET_TEST_AUTH: '1',
    FLEET_TELEMETRY_SECRET: secret,
    TUI_GATEWAY_SECRET: secret,
    FLEET_MAC_ACTION_QUEUE_PATH: queuePath,
  };
  const handle = createGateway({ env });
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let eventReader;
  let restartedServer;

  try {
    recordFleetSnapshot(sendSnapshot('AVAILABLE'), { now: Date.now() });
    // 1. GET /fleet/sw.js returns Service Worker
    const swRes = await fetch(`${base}/fleet/sw.js`);
    assert.equal(swRes.status, 200);
    assert.equal(swRes.headers.get('service-worker-allowed'), '/');
    const swBody = await swRes.text();
    assert.ok(swBody.includes('ht-fleet-offline-v1'));

    // 2. POST /fleet/api/mac-action queues action
    const actRes = await fetch(`${base}/fleet/api/mac-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'toggle_switch', target: 'fleetd', state: 'off' }),
    });
    assert.equal(actRes.status, 200);
    const actData = await actRes.json();
    assert.equal(actData.ok, true);
    assert.equal(actData.action.target, 'fleetd');

    const oversized = await fetch(`${base}/fleet/api/mac-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(16 * 1024 + 1),
    });
    assert.equal(oversized.status, 413);

    // 3. A message action is queued without echoing its contents to Fleet clients.
    const sendRes = await fetch(`${base}/fleet/api/mac-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'send_message',
        tool: 'vscode',
        rowId: 'watch:vscode:deadbeef',
        message: 'Reply exactly SEND-ACK',
      }),
    });
    assert.equal(sendRes.status, 200);
    const sendData = await sendRes.json();
    assert.equal(sendData.ok, true);
    assert.equal(sendData.action.messageLength, 'Reply exactly SEND-ACK'.length);
    assert.equal(Object.hasOwn(sendData.action, 'message'), false);

    const eventRes = await fetch(`${base}/fleet/api/events`);
    assert.equal(eventRes.status, 200);
    eventReader = eventRes.body.getReader();
    const decoder = new TextDecoder();
    let eventBuffer = '';
    const waitForAcknowledgement = (async () => {
      while (true) {
        const { value, done } = await eventReader.read();
        if (done) throw new Error('Fleet SSE closed before action acknowledgement');
        eventBuffer += decoder.decode(value);
        const start = eventBuffer.indexOf('event: mac_actions_acknowledged\n');
        if (start >= 0) {
          const end = eventBuffer.indexOf('\n\n', start);
          if (end >= 0) return eventBuffer.slice(start, end);
        }
      }
    })();

    // 4. POST /fleet/api/snapshot returns pending actions to reporter
    const snapRes = await fetch(`${base}/fleet/api/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fleet-telemetry-secret': secret },
      body: JSON.stringify({
        status: {
          ...sendSnapshot('AVAILABLE'),
          mac: { hostname: 'my-mac', reporterOnline: true, switches: [{ id: 'fleetd', on: true }] },
        },
      }),
    });
    assert.equal(snapRes.status, 200);
    const snapData = await snapRes.json();
    assert.equal(snapData.ok, true);
    assert.equal(snapData.pendingActions.length, 2);
    assert.equal(snapData.pendingActions[0].target, 'fleetd');
    assert.equal(snapData.pendingActions[1].messageLength, 'Reply exactly SEND-ACK'.length);
    assert.equal(Object.hasOwn(snapData.pendingActions[1], 'message'), false);
    assert.deepEqual(snapData.pendingActionIds, snapData.pendingActions.map((action) => action.id));

    const restartedServerHandle = http.createServer(createGateway({ env }));
    restartedServer = restartedServerHandle;
    await new Promise((resolve) => restartedServerHandle.listen(0, '127.0.0.1', resolve));
    const restartedBase = `http://127.0.0.1:${restartedServerHandle.address().port}`;
    const recoveredRes = await fetch(`${restartedBase}/fleet/api/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fleet-telemetry-secret': secret },
      body: JSON.stringify({ status: { ...sendSnapshot('AVAILABLE'), mac: { hostname: 'my-mac', reporterOnline: true } } }),
    });
    assert.equal(recoveredRes.status, 200);
    const recoveredData = await recoveredRes.json();
    assert.deepEqual(recoveredData.pendingActionIds, snapData.pendingActionIds);

    const ackRes = await fetch(`${base}/fleet/api/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fleet-telemetry-secret': secret },
      body: JSON.stringify({
        status: {
          ...sendSnapshot('AVAILABLE'),
          mac: {
            hostname: 'my-mac',
            reporterOnline: true,
            lastActionResult: {
              id: snapData.pendingActions[0].id,
              ok: true,
              message: 'Action completed',
              at: new Date().toISOString(),
            },
          },
        },
      }),
    });
    assert.equal(ackRes.status, 200);
    const ackData = await ackRes.json();
    assert.equal(ackData.pendingActions.length, 1);
    assert.equal(ackData.pendingActions[0].id, snapData.pendingActions[1].id);
    assert.deepEqual(ackData.pendingActionIds, [snapData.pendingActions[1].id]);

    let dispatchTimeout;
    const dispatchFrame = await Promise.race([
      waitForAcknowledgement,
      new Promise((_, reject) => {
        dispatchTimeout = setTimeout(() => reject(new Error('Fleet SSE did not report action acknowledgement')), 3000);
      }),
    ]).finally(() => clearTimeout(dispatchTimeout));
    const eventData = dispatchFrame.split('\n').find((line) => line.startsWith('data: '));
    const dispatched = JSON.parse(eventData.slice(6));
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].id, snapData.pendingActions[0].id);
    assert.equal(Object.hasOwn(dispatched[0], 'message'), false);
    assert.equal(dispatchFrame.includes('SEND-ACK'), false);

    const finalAck = await fetch(`${base}/fleet/api/snapshot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fleet-telemetry-secret': secret },
      body: JSON.stringify({
        status: {
          ...sendSnapshot('AVAILABLE'),
          mac: {
            hostname: 'my-mac',
            reporterOnline: true,
            lastActionResult: {
              id: snapData.pendingActions[1].id,
              ok: true,
              message: 'Message submitted',
              at: new Date().toISOString(),
            },
          },
        },
      }),
    });
    assert.equal(finalAck.status, 200);
    const finalData = await finalAck.json();
    assert.deepEqual(finalData.pendingActionIds, []);
    await eventReader.cancel();
  } finally {
    if (eventReader) await eventReader.cancel().catch(() => {});
    if (restartedServer) {
      restartedServer.closeAllConnections?.();
      restartedServer.close();
    }
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(queueDir, { recursive: true, force: true });
  }
});

// 2026-11-06 fleet outage: a synchronous SQLite scan of the live opencode.db
// (readVmOpencodeSessions on the gateway event loop) wedged every route for
// 20-120s+ per /fleet/api/state call whenever no VM beat was present.
// The hot path must serve from an off-loop TTL cache instead.
//
// This is the load-bearing sensor: the FIFO below exists, so existsSync
// passes, but opening it blocks forever — exactly what the live 430MB db
// does under writer churn. The OLD code called the sync reader here and
// wedged the loop indefinitely (this test hangs on it); the fixed path
// must answer instantly with the event loop still ticking.
test('outage 2026-11-06: getFleetNodes never blocks the loop on a wedged VM db', async (t) => {
  resetFleetStateForTest();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-home-'));
  const fifo = path.join(home, 'hung.db');
  try {
    execFileSync('mkfifo', [fifo]);
  } catch {
    t.skip('mkfifo unavailable on this platform');
    fs.rmSync(home, { recursive: true, force: true });
    return;
  }
  let ticks = 0;
  const iv = setInterval(() => { ticks++; }, 25);
  try {    // No VM beat anywhere (fresh HOME leases, no VM beat file): the request
    // path must still answer instantly instead of scanning the wedged db.
    const t0 = Date.now();
    const nodes = getStatusNodes({ home, vmOpencodeDb: fifo, now: Date.now(), timeoutMs: 1200 });
    const elapsed = Date.now() - t0;
    // Let the loop prove itself alive while the background refresh is still
    // blocked on the FIFO open in its child.
    await new Promise((r) => setTimeout(r, 300));
    const vm = nodes.filter((n) => n.location === 'VM');
    assert.ok(vm.length >= 1, 'VM pane still rendered');
    assert.equal(vm[0].status, 'idle');
    assert.ok(elapsed < 2000, `getFleetNodes blocked ${elapsed}ms on a wedged db`);
    assert.ok(ticks >= 4, `event loop stalled during getFleetNodes (ticks=${ticks})`);
    // The bounded background refresh fails closed (child killed on timeout)
    // without throwing and without wiping anything.
    const rows = await readStatusVmRowsFresh({ home, dbPath: fifo, timeoutMs: 1200 });
    assert.deepEqual(rows, []);
  } finally {
    clearInterval(iv);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('outage 2026-11-06: getFleetNodes fails closed fast on a missing VM db', () => {
  resetFleetStateForTest();
  // A db path that can never resolve: the request path must still answer
  // instantly with the standard idle row instead of scanning.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-home-'));
  try {
    const t0 = Date.now();
    const nodes = getStatusNodes({
      home,
      vmOpencodeDb: path.join(home, 'no-such-dir', 'opencode.db'),
      now: Date.now(),
    });
    const elapsed = Date.now() - t0;
    const vm = nodes.filter((n) => n.location === 'VM');
    assert.ok(vm.length >= 1, 'VM pane still rendered');
    assert.equal(vm[0].status, 'idle');
    assert.ok(elapsed < 2000, `getFleetNodes blocked ${elapsed}ms on the db path`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('outage 2026-11-06: session refresh runs off-loop and tolerates a missing db', async () => {
  resetFleetStateForTest();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-home-'));
  try {
    const missing = path.join(home, 'no-such-dir', 'opencode.db');
    const rows = await readStatusVmRowsFresh({ home, dbPath: missing, timeoutMs: 8000 });
    assert.deepEqual(rows, []);
    // Singleflight: concurrent refreshes against a real (if unreadable) file
    // share one child instead of spawning per caller.
    const dud = path.join(home, 'dud.db');
    fs.writeFileSync(dud, 'not a database', 'utf8');
    const a = refreshStatusVmRows({ home, dbPath: dud });
    const b = refreshStatusVmRows({ home, dbPath: dud });
    assert.equal(a, b);
    await a;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('outage 2026-11-06: child reader maps a real sqlite db end to end', async () => {
  resetFleetStateForTest();
  const { DatabaseSync } = await import('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-db-'));
  try {
    const dbPath = path.join(dir, 'opencode.db');
    const db = new DatabaseSync(dbPath);
    const now = Date.now();
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, model TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER)');
    db.exec('CREATE TABLE session_message (session_id TEXT, type TEXT, data TEXT, time_created INTEGER)');
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)').run(
      'ses_test123', JSON.stringify({ id: 'test-model' }), '/tmp/work', 'test task', now, null,
    );
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run(
      'ses_test123', 'assistant', JSON.stringify({ time: {} }), now,
    );
    db.close();
    const rows = await readStatusVmRowsFresh({ dbPath, timeoutMs: 15000 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'ses_test123');
    // The cached rows flow into the VM pane on the hot path (sync, fast).
    const t0 = Date.now();
    const nodes = getStatusNodes({ vmOpencodeDb: dbPath, now: Date.now() });
    assert.ok(Date.now() - t0 < 2000, 'getFleetNodes blocked on cached rows');
    const vmRows = nodes.filter((n) => n.location === 'VM' && n.agent === 'opencode/test-model');
    assert.equal(vmRows.length, 1);
    assert.equal(vmRows[0].status, 'working');
    assert.equal(vmRows[0].task, 'test task');
    // Sync accessor serves the same cache without spawning.
    assert.deepEqual(getStatusVmRows({ dbPath }), rows);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Fleet UI M22 (issue #924): project grouping, Machines, Alerts, pipeline ----

const NOW_924 = Date.parse('2026-12-20T00:05:00.000Z');
const epoch924 = (minsAgo) => Math.floor((NOW_924 - minsAgo * 60_000) / 1000);

const FLEET_UI_FIXTURE = {
  project: 'Health-tracker',
  updated: '2026-12-20T00:04:00.000Z',
  warnings: ['quota read is 12m old'],
  channels: [{
    name: 'Mac (local)',
    resources: [{
      id: 'watch:opencode:ses_a1',
      tool: 'opencode',
      model: 'subq-savant',
      model_name: 'SubQ Savant',
      state: 'WORKING',
      source: 'agent-watch',
      brief: 'Fleet UI reorganisation',
      working_on: 'Editing fleet.html',
      lastActivity: epoch924(1),
      history: [{ at: epoch924(20), tool: 'opencode', brief: 'Start the reorg', working_on: 'Reading the issue', model: 'subq-savant' }],
    }],
  }],
  dispatch: {
    updated: '2026-12-20T00:04:30.000Z',
    counts: {
      in_progress: 2, ready_to_dispatch: 1, awaiting: 3, needs_frontier_review: 1,
      landing: 0, qa: 1, blocked: 1, done_24h: 4, not_work: 0, exceptions: 1,
    },
    items: {
      ready_to_dispatch: [{ id: '#924', title: 'Dispatch fleet UI reorg', host: 'VPS2', age: '3m', state: 'ready', detail: 'slot free on VPS2', next: 'claim', evil: 'drop-me' }],
      blocked: [{ id: '#910', title: 'Blocked on review', host: 'VPS4', detail: 'needs a human ruling' }],
      exceptions: [{ id: '#900', title: 'Dispatch crashed', detail: 'exit 1 from lane start' }],
    },
    builder_slots: {
      hosts: {
        VPS2: { busy: 2, total: 3, holders: [{ session: 'ses_2', seat: 'builder-vps2', model: 'subq-savant', issue: '#924' }] },
        VPS4: { busy: 0, total: 2 },
      },
    },
    free_agents: [
      { tool: 'opencode', loc: 'VPS2', model: 'subq-savant', status: 'available', sessions: 1, next_ping: '2026-12-20T01:05:00.000Z', exhausted: false },
      { tool: 'freebuff', loc: 'VPS4', model: 'nemotron', status: 'depleted', sessions: 0, exhausted: true, secret: 'drop-me' },
    ],
  },
  watcher: { pid: '42', alive: true, expect: ['agent-watch'], alerts: ['watcher missed a beat'] },
  fleetd_alerts: ['fleetd lane down'],
  mac: {
    hostname: 'this-mac', reporterOnline: true,
    switches: [], resources: {}, processes: [],
  },
  agentwatch: {
    collectedAt: '2026-12-20T00:04:00.000Z',
    lastRun: '2026-12-20T00:04:30.000Z',
    heartbeat: 30,
    machines: [
      { name: 'This Mac', ok: true, cores: 12, cpuPct: 21, load15: 3.2, memTotalMb: 16384, memUsedMb: 9000, swapUsedMb: 512, swapTotalMb: 2048, diskPct: 71, stallMem: 1, stallIo: 0, checkedAt: epoch924(1) },
      { name: 'VPS2', ok: false, cores: 8, cpuPct: 88, load15: 7.1, memTotalMb: 8192, memUsedMb: 7000, swapUsedMb: 900, swapTotalMb: 1024, diskPct: 93, checkedAt: epoch924(2) },
    ],
    sessions: [
      { tool: 'opencode', id: 'ses_a1', title: 'Fleet UI reorg', model: 'subq-savant', busy: true, lastActivity: epoch924(1), branch: 'task/924-direct-lane', project: 'Health-tracker', why: 'editing fleet.html', ticket: '#924' },
      { tool: 'opencode', id: 'ses_a2', title: 'Waiting on review', model: 'subq-savant', busy: false, lastActivity: epoch924(2), project: 'Health-tracker', why: 'idle', ticket: '' },
      { tool: 'opencode', id: 'ses_a3', title: 'Parked work', model: 'hy3', busy: false, lastActivity: epoch924(600), project: 'Parked-project', why: 'paused by owner', ticket: '' },
    ],
    remoteSessions: [{ tool: 'opencode', id: 'ses_r1', title: 'Remote lane', model: 'subq-savant', busy: true, host: 'VPS4', where: 'VPS4', lastActivity: epoch924(4), project: 'Health-tracker', why: 'building', ticket: '#924' }],
    projects: [
      { name: 'Health-tracker', status: 'working', counts: { reviewing: 2, rework: 1 } },
      { name: 'Parked-project', status: 'paused', paused: true },
    ],
    machineAlerts: { 'VPS2': ['disk 97% used', 'load 7.1'] },
    blocked: { at: epoch924(10), items: [{ number: 910, title: 'Blocked on review', project: 'Health-tracker', reason: 'needs a human ruling', kind: 'blocked', since: epoch924(15), next: 'rebase', url: 'https://example.test/910' }] },
    dashboard: { paused: false, capacityOk: true, backlogCounts: { TODO: 3 }, projectCounts: { 'Health-tracker': 2 }, freeModels: [] },
    reaper: { headlessNow: 1, lastFreedMb: 42, lastKilled: 2, lastRun: epoch924(30), lastKilledAt: epoch924(25), history: [] },
    logs: {
      send: ['2026-12-20T00:01:00Z opencode ses_a1 chars=10 exit=0'],
      slots: ['ACQUIRE slot=1', 'RELEASE slot=1'],
      history: ['{"at":1}', '{"at":2}'],
    },
  },
};

test('Fleet UI M22: projects, alerts, heartbeat, logs, pipeline and free agents survive normalization', () => {
  const snap = normalizeFleetSnapshot(FLEET_UI_FIXTURE, { now: NOW_924 });
  assert.ok(snap);

  // Projects: grouped, counted, paused project kept and sorted last.
  const projects = snap.agentwatch.projects;
  assert.equal(projects[0].name, 'Health-tracker');
  assert.equal(projects[0].counts.working, 1);
  assert.equal(projects[0].counts.pending, 1);
  assert.equal(projects[0].counts.claimed, 1);
  assert.equal(projects[0].counts.blocked, 1);
  assert.equal(projects[0].counts.reviewing, 2);
  assert.equal(projects.at(-1).name, 'Parked-project');
  assert.equal(projects.at(-1).paused, true);

  // Heartbeat and logs stay on the agent-watch section.
  assert.equal(snap.agentwatch.heartbeat, 30);
  assert.equal(snap.agentwatch.logs.send.length, 1);
  assert.equal(snap.agentwatch.logs.slots.length, 2);
  assert.equal(snap.agentwatch.logs.history.length, 2);
  assert.equal(snap.agentwatch.machines[1].swapTotalMb, 1024);
  assert.equal(snap.agentwatch.machines[0].stallMem, 1);

  // Full pipeline: ten stages, counts, rollover items and builder slots.
  const pipeline = snap.dispatcher.pipeline;
  assert.equal(pipeline.summary.length, 10);
  assert.deepEqual(pipeline.summary.map((row) => row.key), [
    'in_progress', 'ready_to_dispatch', 'awaiting', 'needs_frontier_review',
    'landing', 'qa', 'blocked', 'done_24h', 'not_work', 'exceptions',
  ]);
  const ready = pipeline.summary.find((row) => row.key === 'ready_to_dispatch');
  assert.equal(ready.count, 1);
  assert.equal(ready.label, 'Ready to dispatch');
  assert.equal(ready.items[0].title, 'Dispatch fleet UI reorg');
  assert.equal(ready.items[0].evil, undefined, 'unknown item fields are dropped');
  assert.equal(pipeline.summary.find((row) => row.key === 'exceptions').items[0].detail, 'exit 1 from lane start');
  assert.equal(pipeline.builderSlots.hosts.length, 2);
  assert.equal(pipeline.builderSlots.hosts[0].host, 'VPS2');
  assert.equal(pipeline.builderSlots.hosts[0].holders[0].seat, 'builder-vps2');
  assert.equal(pipeline.builderSlots.hosts[0].holders[0].issue, '#924');

  // Free agents: allowance rows, allowlisted.
  assert.equal(snap.dispatcher.freeAgents.length, 2);
  assert.equal(snap.dispatcher.freeAgents[0].tool, 'opencode');
  assert.equal(snap.dispatcher.freeAgents[0].nextPing, '2026-12-20T01:05:00.000Z');
  assert.equal(snap.dispatcher.freeAgents[1].exhausted, true);
  assert.equal(snap.dispatcher.freeAgents[1].secret, undefined);

  // Alerts & Errors: one flat list from machine, watcher, dispatcher, pipeline and gateway.
  const alerts = snap.alertsErrors;
  assert.ok(alerts.some((a) => a.source === 'machine' && a.detail.includes('disk 97%')));
  assert.ok(alerts.some((a) => a.source === 'watcher' && a.title.includes('missed a beat')));
  assert.ok(alerts.some((a) => a.source === 'dispatcher' && a.title.includes('fleetd lane down')));
  assert.ok(alerts.some((a) => a.source === 'pipeline' && a.severity === 'warn'));
  assert.ok(alerts.some((a) => a.source === 'pipeline' && a.severity === 'error'));
  assert.ok(alerts.some((a) => a.source === 'gateway' && a.title.includes('quota')));
});

test('Fleet UI v2: agent-priority/v1 five sections, badges, freshness and graceful fallback', () => {
  const nowIso = '2026-12-30T12:00:00Z';
  const doc = {
    schema: 'agent-priority/v1',
    generated_at: 1767096000,
    generated_at_iso: nowIso,
    recommended_next: {
      review: {
        tool: 'opencode', model: 'openkodo/deepseek-v4.1-flash-1214', variant: 'high', host: 'dell-worker',
        seat: 'opencode:t3', pool_id: 'openkodo', tier: 'subscription', group: 'paid_subscriptions',
        badge: 'est. $0.008 quota value · 0.24% 5h cap · off-peak', freshness: 'available',
        observed_at: '2026-12-30T11:56:00Z', observed_age_s: 240, secret: 'must-not-leak',
        work_tier: 'normal', supports: ['simple', 'normal', 'review', 'deep_debug'],
        tags: ['simple', 'no-vision', 'review', 'deep_debug'], default_thinking: 'high', priority: 1,
        launch_spec: { model: 'openkodo/deepseek-v4.1-flash-1214#high', variant: 'high', host: 'dell-worker', seat: 'opencode:t3' },
      },
    },
    groups: {
      free_pool: [
        { tool: 'pi', model: 'pi/deepseek-v4.1-flash', variant: 'default', host: 'dell-worker', seat: 'pi:t3', pool_id: 'free-pi', group: 'free_pool', badge: 'free pool · CAP_GAP', freshness: 'CAP_GAP', observed_at: '2026-12-30T11:00:00Z', observed_age_s: 3600 },
      ],
      paid_subscriptions: [
        { tool: 'opencode', model: 'openkodo/deepseek-v4.1-flash-1214', variant: 'default', host: 'dell-worker', seat: 'opencode:t3', pool_id: 'openkodo', group: 'paid_subscriptions', badge: 'est. $0.010 quota value · 0.24% 5h cap', freshness: 'available', observed_at: '2026-12-30T11:58:00Z', observed_age_s: 120 },
      ],
      payg: [
        { tool: 'opencode', model: 'vercel/deepseek/deepseek-v4.1-flash-1214', variant: 'default', host: 'dell-worker', seat: 'opencode:t3', pool_id: 'vercel', group: 'payg', badge: 'est. $0.010 quota value', freshness: 'available', observed_at: '2026-12-30T11:59:00Z', observed_age_s: 60 },
      ],
      human_only_unclassified_blocked: [
        { tool: 'opencode', model: 'openkodo/deepseek-v4-pro-0813', reason: 'blocked' },
        { tool: 'agy', model: 'gemini-4-neon', reason: 'human_only' },
      ],
    },
    pools: {
      openkodo: { tier: 'subscription', status: 'available', subscription_status: 'active', freshness: 'available', pressure: 1.3144, tightest_window: '7d', observed_at: '2026-12-30T11:56:00Z' },
      opendesign: { tier: 'subscription', status: 'subscription_inactive', subscription_status: 'unrenewed', freshness: 'subscription_inactive', pressure: 0, tightest_window: null },
    },
    model_discovery: {
      generated_at: nowIso,
      next_check_at: '2027-01-01T12:00:00Z',
      new_models: [{ tool: 'freebuff', pool_id: 'freebuff', model: 'freebuff/new-model', model_short: 'new-model', source: 't3_freebuff_models' }],
    },
  };
  const n = normalizeAgentPriority(doc);
  assert.ok(n, 'agent-priority/v1 normalises');
  assert.equal(n.available, true);
  assert.equal(n.schema, 'agent-priority/v1');
  assert.equal(n.generatedAtIso, nowIso);
  assert.deepEqual(AGENT_PRIORITY_SECTIONS.map((s) => s.label), [
    'Recommended Next', 'Free Pool', 'Paid Subscriptions', 'PAYG', 'Empty / Stopped', 'Human-Only / Unclassified / Blocked',
  ]);
  assert.equal(n.recommendedNext.length, 1);
  assert.equal(n.recommendedNext[0].tag, 'review');
  assert.equal(n.recommendedNext[0].model, 'openkodo/deepseek-v4.1-flash-1214#high', 'launch_spec model (with variant)');
  assert.equal(n.recommendedNext[0].variant, 'high');
  assert.match(n.recommendedNext[0].badge, /est\. \$0\.008 quota value/);
  assert.equal(n.recommendedNext[0].observedAt, '2026-12-30T11:56:00Z');
  assert.equal(n.recommendedNext[0].observedAgeS, 240);
  assert.equal(n.recommendedNext[0].secret, undefined, 'unknown fields are not passed through');
  assert.deepEqual(n.recommendedNext[0].supports, ['simple', 'normal', 'review', 'deep_debug']);
  assert.equal(n.recommendedNext[0].workTier, 'normal');
  assert.equal(n.recommendedNext[0].defaultThinking, 'high');
  assert.equal(n.recommendedNext[0].priority, 1);
  assert.equal(n.modelDiscovery.nextCheckAt, '2027-01-01T12:00:00Z');
  assert.equal(n.modelDiscovery.newModels[0].modelShort, 'new-model');
  assert.equal(n.sections.free_pool[0].freshness, 'CAP_GAP');
  assert.match(n.sections.paid_subscriptions[0].badge, /0\.24% 5h cap/);
  assert.equal(n.sections.payg[0].poolId, 'vercel');
  assert.deepEqual(n.sections.human_only_unclassified_blocked.map((r) => r.reason), ['blocked', 'human_only']);
  assert.equal(n.counts.human_only_unclassified_blocked, 2);
  assert.equal(n.pools.find((p) => p.poolId === 'opendesign').subscriptionStatus, 'unrenewed');
  assert.equal(n.pools.find((p) => p.poolId === 'openkodo').tightestWindow, '7d');
  assert.equal(JSON.stringify(n).includes('must-not-leak'), false);

  // Graceful fallback when absent or malformed.
  assert.equal(normalizeAgentPriority(null), null);
  assert.equal(normalizeAgentPriority({ schema: 'other/v1' }), null);
  const empty = normalizeAgentPriority({ schema: 'agent-priority/v1' });
  assert.ok(empty && empty.recommendedNext.length === 0 && empty.counts.free_pool === 0);

  // Snapshot carries it when present, null when absent.
  const plain = normalizeFleetSnapshot(FLEET_UI_FIXTURE, { now: NOW_924 });
  assert.equal(plain.agentPriority, null);
  const withDoc = normalizeFleetSnapshot({ ...FLEET_UI_FIXTURE, unified: { agent_priority: doc } }, { now: NOW_924 });
  assert.equal(withDoc.agentPriority.counts.paid_subscriptions, 1);
  assert.equal(withDoc.agentPriority.sections.payg.length, 1);

  // Miniapp markup: the 5 fixed sections and the renderer exist.
  const html = fs.readFileSync(path.join(process.cwd(), 'src/miniapp/fleet-v14.html'), 'utf8');
  for (const label of ['Recommended Next', 'Free Pool', 'Paid Subscriptions', 'PAYG', 'Empty / Stopped', 'Human-Only / Unclassified / Blocked']) {
    assert.ok(AGENT_PRIORITY_SECTIONS.some((s) => s.label === label), `AGENT_PRIORITY_SECTIONS has ${label}`);
  }
  assert.ok(html.includes('id="agentsCard"'));
  assert.ok(html.includes('id="agentsBody"'));
  assert.ok(html.includes('Agent Availability List'));
  assert.ok(!html.includes('Grouped Priority List'));
  assert.ok(html.includes('Allowance Tracker'));
  assert.ok(html.includes('id="allowance-refresh"'));
  assert.ok(html.includes('id="allowance-check-status"'));
  assert.ok(html.includes("kind: 'allowance_refresh'"));
  assert.ok(html.includes('function maybeAutoAllowanceRefresh'));
  assert.ok(html.includes('auto-check paused 1h'));
  assert.ok(html.includes('ap-filters'));
  const filterBlock = (html.match(/var AP_FILTERS = \[([\s\S]*?)\];/) || [])[1] || '';
  assert.ok(!filterBlock.includes('deep_debug'), 'filter pills do not offer deep_debug');
  assert.ok(!html.includes('ap-next'));
  assert.ok(html.includes('function apGroupDispatchable'));
  assert.ok(html.includes('No available groups'));
  assert.ok(html.includes('function canonicalMachines'));
  assert.ok(html.includes('class="mval"'));
  assert.ok(html.includes('kasmvnc.service'));
  assert.ok(html.includes('_canonicalService'));
  assert.ok(html.includes('data-allowance-pool'));
  assert.ok(html.includes('data-machine-index'));
  assert.ok(html.includes('defaultThinking'));
  assert.ok(html.includes('ap-pool-dot'));
  assert.ok(!html.includes('ap-pool-row-open'));
  assert.ok(html.includes('Types: '));
  assert.ok(html.includes('Thinking: '));
  assert.ok(html.includes('modelDiscovery'));
  assert.ok(!html.includes('Empty / Exhausted / Stopped Models'));
  assert.ok(html.includes('EMPTY · Out of quota'));
  assert.ok(html.includes('EMPTY · Unrenewed'));
  assert.ok(html.includes('stale reset '));
  assert.ok(html.includes('human-only'));
  assert.ok(html.includes('No available groups for this task type.'));
  assert.ok(html.includes('function apCountLabel'));
  assert.ok(html.includes('next capability probe'));
  assert.ok(html.includes('resolvePriorityDoc'));
  assert.ok(html.includes('data.agentPriority'));
});

test('Fleet UI M22: final tab order, Watch tab and Pending dispatch removed', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'src/miniapp/fleet.html'), 'utf8');
  const labels = [...html.matchAll(/<label for="btabs-vw-\d+" id="tab-label-([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(labels, ['fleet', 'tickets', 'bots', 'machines', 'mac', 'dispatch', 'alerts']);
  assert.ok(html.includes('Alerts &amp; Errors ('));
  assert.equal(html.includes('>Watch ('), false, 'Watch tab label is gone');
  assert.equal(html.includes('id="tab-label-watch"'), false);
  assert.equal(html.includes('id="table-watch-'), false, 'Watch sections are gone');
  assert.equal(/Pending dispatch/i.test(html), false);
  assert.equal(/Blocked queue/i.test(html), false);
  // The tab bar scrolls; the page itself is clipped.
  assert.match(html, /\.tabbar \.tabs \{[^}]*overflow-x: auto/);
  assert.match(html, /\.tabbar \.tabs \{[^}]*flex-wrap: nowrap/);
  assert.match(html, /\.tabbar \.tabs \{[^}]*max-width: 100%/);
  assert.match(html, /html, body \{ overflow-x: clip; max-width: 100vw; \}/);
  assert.match(html, /\.tabbar \.masthead \{[^}]*position: sticky/);
});

test('Fleet UI M22: every tab renders at 390/768/1024/1440 with no page pan or console errors', async (t) => {
  const playwright = await loadPlaywright();
  if (!playwright || !playwright.chromium) {
    t.skip('playwright is not installed');
    return;
  }
  const { chromium } = playwright;
  let browser;
  try {
    browser = await chromium.launch();
  } catch {
    t.skip('chromium is not installed');
    return;
  }

  const snapshot = normalizeFleetSnapshot(FLEET_UI_FIXTURE, { now: NOW_924 });
  snapshot.ageSec = 5;
  snapshot.stale = false;
  const html = fs.readFileSync(path.join(process.cwd(), 'src/miniapp/fleet.html'), 'utf8');
  const state = { ok: true, fleet: snapshot, tickets: [], terminals: [], bots: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/fleet/app' || url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname === '/fleet/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }
    if (url.pathname === '/fleet/api/events') {
      // 204 tells EventSource to stop, so it never logs a connection error.
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === '/fleet/sw.js') {
      res.writeHead(200, { 'content-type': 'application/javascript', 'service-worker-allowed': '/' });
      res.end("self.addEventListener('install', () => self.skipWaiting());");
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const shotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-ui-m22-924', 'evidence');
  fs.mkdirSync(shotDir, { recursive: true });

  try {
    for (const width of [390, 768, 1024, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
      page.on('pageerror', (err) => errors.push(String(err)));
      await page.route('https://telegram.org/**', (route) => route.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/app`);
      await page.waitForSelector('.project-group');

      // Fleet: latest active working project on top, paused project collapsed at the bottom.
      const groups = await page.$$eval('.project-group', (els) => els.map((el) => ({
        name: el.getAttribute('data-project'),
        collapsed: el.classList.contains('collapsed'),
      })));
      assert.equal(groups[0].name, 'Health-tracker', `first project at ${width}px`);
      assert.equal(groups[0].collapsed, false);
      assert.equal(groups.at(-1).name, 'Parked-project');
      assert.equal(groups.at(-1).collapsed, true, 'paused project is collapsed');

      if (width === 390) {
        const layout = await page.evaluate(() => ({
          pageWidth: document.documentElement.scrollWidth,
          viewport: window.innerWidth,
          tabScroll: document.querySelector('.tabbar .tabs').scrollWidth,
          tabClient: document.querySelector('.tabbar .tabs').clientWidth,
          sticky: getComputedStyle(document.querySelector('.masthead')).position,
        }));
        assert.ok(layout.pageWidth <= layout.viewport, `page pans at 390: ${layout.pageWidth} > ${layout.viewport}`);
        assert.ok(layout.tabScroll > layout.tabClient, `tab bar does not scroll at 390: ${layout.tabScroll} <= ${layout.tabClient}`);
        assert.equal(layout.sticky, 'sticky');
      }
      await page.screenshot({ path: path.join(shotDir, `fleet-${width}.png`), fullPage: true });

      // Machines: one row per monitored host with metrics and alerts.
      await page.evaluate(() => { document.getElementById('btabs-vw-3').checked = true; });
      assert.equal(await page.$$eval('#body-machines tr', (rows) => rows.length), 2);
      assert.ok((await page.textContent('#body-machines')).includes('VPS2'));

      // Dispatcher: ten pipeline stages, expandable rollover, slots and free agents.
      await page.evaluate(() => { document.getElementById('btabs-vw-5').checked = true; });
      assert.equal(await page.$$eval('#body-pipeline .pipeline-row', (rows) => rows.length), 10);
      await page.click('#body-pipeline .pipeline-row[data-stage="ready_to_dispatch"] button.btn-act');
      assert.equal(await page.$eval('#body-pipeline .pipeline-row[data-stage="ready_to_dispatch"]', (el) => el.classList.contains('expanded')), true);
      assert.ok((await page.textContent('#body-pipeline .pipeline-row[data-stage="ready_to_dispatch"]')).includes('VPS2'));
      assert.ok((await page.textContent('#body-free-agents')).includes('subq-savant'));
      if (width === 390) await page.screenshot({ path: path.join(shotDir, 'dispatcher-390.png'), fullPage: true });

      // Alerts & Errors: active alerts, heartbeat telemetry and log tails.
      await page.evaluate(() => { document.getElementById('btabs-vw-6').checked = true; });
      assert.ok((await page.textContent('#body-alerts-errors')).includes('disk 97%'));
      assert.ok((await page.textContent('#body-heartbeat')).includes('Interval'));
      assert.ok((await page.textContent('#body-alerts-logs')).includes('Fleet send log'));
      if (width === 390) await page.screenshot({ path: path.join(shotDir, 'alerts-390.png'), fullPage: true });

      assert.deepEqual(errors, [], `console errors at ${width}px`);
      await page.close();
    }
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
});

test('Fleet UI v2: agent-priority five sections render at 1440x900, 1024x768, 768x1024, 390x844, and update/clear on state + SSE', async (t) => {
  const playwright = await loadPlaywright();
  if (!playwright || !playwright.chromium) {
    t.skip('playwright is not installed');
    return;
  }
  const { chromium } = playwright;
  let browser;
  try {
    browser = await chromium.launch(
      fs.existsSync('/usr/bin/google-chrome')
        ? { executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] }
        : {},
    );
  } catch {
    t.skip('chromium/google-chrome is not installed');
    return;
  }

  const priorityDoc = {
    schema: 'agent-priority/v1',
    generated_at: 1767096000,
    generated_at_iso: '2026-12-30T12:00:00Z',
    recommended_next: {
      review: {
        tool: 'opencode', model: 'openkodo/deepseek-v4.1-flash-1214', variant: 'high', host: 'dell-worker',
        seat: 'opencode:t3', pool_id: 'openkodo', tier: 'subscription', group: 'paid_subscriptions',
        badge: 'est. $0.008 quota value · 0.24% 5h cap · off-peak', freshness: 'available',
        observed_at: '2026-12-30T11:56:00Z', observed_age_s: 240,
        launch_spec: { model: 'openkodo/deepseek-v4.1-flash-1214#high', variant: 'high', host: 'dell-worker', seat: 'opencode:t3' },
      },
    },
    groups: {
      free_pool: [
        { tool: 'pi', model: 'pi/deepseek-v4.1-flash', variant: 'default', host: 'dell-worker', seat: 'pi:t3', pool_id: 'free-pi', group: 'free_pool', badge: 'free pool · CAP_GAP', freshness: 'CAP_GAP', observed_at: '2026-12-30T11:00:00Z', observed_age_s: 3600 },
      ],
      paid_subscriptions: [
        { tool: 'opencode', model: 'openkodo/deepseek-v4.1-flash-1214', variant: 'default', host: 'dell-worker', seat: 'opencode:t3', pool_id: 'openkodo', group: 'paid_subscriptions', badge: 'est. $0.010 quota value · 0.24% 5h cap', freshness: 'available', observed_at: '2026-12-30T11:58:00Z', observed_age_s: 120 },
      ],
      payg: [
        { tool: 'opencode', model: 'vercel/deepseek/deepseek-v4.1-flash-1214', variant: 'default', host: 'dell-worker', seat: 'opencode:t3', pool_id: 'vercel', group: 'payg', badge: 'est. $0.010 quota value', freshness: 'available', observed_at: '2026-12-30T11:59:00Z', observed_age_s: 60 },
      ],
      human_only_unclassified_blocked: [
        { tool: 'opencode', model: 'openkodo/deepseek-v4-pro-0813', reason: 'blocked' },
        { tool: 'agy', model: 'gemini-4-neon', reason: 'human_only' },
      ],
    },
    pools: {
      openkodo: { tier: 'subscription', status: 'available', subscription_status: 'active', freshness: 'available', pressure: 1.3144, tightest_window: '7d', observed_at: '2026-12-30T11:56:00Z' },
    },
  };
  const priority = normalizeAgentPriority(priorityDoc);
  const snapshot = normalizeFleetSnapshot(FLEET_UI_FIXTURE, { now: NOW_924 });
  snapshot.ageSec = 5;
  snapshot.stale = false;
  const html = fs.readFileSync(path.join(process.cwd(), 'src/miniapp/fleet.html'), 'utf8');
  const state = { ok: true, fleet: snapshot, agentPriority: priority, tickets: [], terminals: [], bots: [] };
  const sseClients = new Set();
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...sseClients]) {
      try { client.write(payload); } catch { sseClients.delete(client); }
    }
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/fleet/app' || url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname === '/fleet/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }
    if (url.pathname === '/fleet/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.flushHeaders?.();
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    if (url.pathname === '/fleet/sw.js') {
      res.writeHead(200, { 'content-type': 'application/javascript', 'service-worker-allowed': '/' });
      res.end("self.addEventListener('install', () => self.skipWaiting());");
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const shotDir = process.env.FLEET_AP_SHOT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ap-shots-'));
  fs.mkdirSync(shotDir, { recursive: true });
  const labels = ['Recommended Next', 'Free Pool', 'Paid Subscriptions', 'PAYG', 'Human-Only / Unclassified / Blocked'];
  const wait = async (fn, timeout = 5000) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await fn()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  };
  try {
    for (const [width, height] of [[1440, 900], [1024, 768], [768, 1024], [390, 844]]) {
      const page = await browser.newPage({ viewport: { width, height } });
      const errors = [];
      page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
      page.on('pageerror', (err) => errors.push(String(err)));
      await page.route('https://telegram.org/**', (route) => route.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/app`);
      await page.waitForSelector('.project-group');
      await page.evaluate(() => { document.getElementById('btabs-vw-5').checked = true; });
      await page.waitForFunction(() => {
        const el = document.getElementById('agent-priority-free_pool');
        return el && el.textContent.includes('pi/deepseek-v4.1-flash');
      });
      const dom = await page.evaluate(() => {
        const root = document.getElementById('agent-priority-sections');
        const visible = (el) => Boolean(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
        const headings = [...root.querySelectorAll('.ap-card h3')].map((el) => ({
          text: el.textContent.trim(), visible: visible(el),
        }));
        const sections = ['recommended', 'free_pool', 'paid_subscriptions', 'payg', 'human_only_unclassified_blocked']
          .map((key) => {
            const el = document.getElementById('agent-priority-' + key);
            return { key, visible: visible(el), text: el ? el.textContent : '' };
          });
        return {
          pageWidth: document.documentElement.scrollWidth,
          bodyWidth: document.body.scrollWidth,
          viewport: window.innerWidth,
          summary: document.getElementById('agent-priority-summary').textContent,
          headings,
          sections,
          badges: root.querySelectorAll('.ap-badge').length,
          fresh: [...root.querySelectorAll('.ap-fresh')].map((el) => el.textContent),
        };
      });
      assert.deepEqual(dom.headings.map((h) => h.text), labels, `${width}px five headings`);
      assert.ok(dom.headings.every((h) => h.visible), `${width}px headings visible`);
      assert.ok(dom.sections.every((s) => s.visible), `${width}px sections visible`);
      assert.ok(dom.sections.find((s) => s.key === 'recommended').text.includes('est. $0.008 quota value'));
      assert.ok(dom.sections.find((s) => s.key === 'free_pool').text.includes('free pool · CAP_GAP'));
      assert.ok(dom.sections.find((s) => s.key === 'paid_subscriptions').text.includes('0.24% 5h cap'));
      assert.ok(dom.sections.find((s) => s.key === 'payg').text.includes('vercel/deepseek/deepseek-v4.1-flash-1214'));
      assert.ok(dom.sections.find((s) => s.key === 'human_only_unclassified_blocked').text.includes('gemini-4-neon'));
      assert.ok(dom.badges >= 3, `${width}px cost badges rendered`);
      assert.ok(dom.fresh.length >= 3, `${width}px freshness timestamps rendered`);
      assert.ok(dom.fresh.some((f) => f.includes('observed 2026-12-30') && f.includes('UTC')), `${width}px observed timestamp`);
      assert.ok(dom.summary.includes('Agent priority') && dom.summary.includes('generated 2026-12-30 12:00:00 UTC'));
      assert.ok(dom.pageWidth <= dom.viewport && dom.bodyWidth <= dom.viewport, `${width}px horizontal overflow ${dom.pageWidth}/${dom.bodyWidth} > ${dom.viewport}`);
      await page.screenshot({ path: path.join(shotDir, `agent-priority-${width}x${height}.png`), fullPage: true });

      // /fleet/api/state clear + repopulate.
      state.agentPriority = null;
      await page.click('#btn-refresh');
      assert.ok(await wait(() => page.evaluate(() => {
        const sum = document.getElementById('agent-priority-summary').textContent;
        return sum.includes('No agent-priority snapshot yet')
          && document.getElementById('agent-priority-free_pool').textContent === 'Not reported'
          && document.getElementById('agent-priority-recommended').textContent === 'Not reported';
      })), `${width}px /fleet/api/state clears agentPriority`);
      state.agentPriority = priority;
      await page.click('#btn-refresh');
      assert.ok(await wait(() => page.evaluate(() => {
        const el = document.getElementById('agent-priority-free_pool');
        return el && el.textContent.includes('pi/deepseek-v4.1-flash');
      })), `${width}px /fleet/api/state repopulates agentPriority`);

      // SSE state clear + repopulate (same applyState path as the live gateway).
      assert.ok(await wait(() => sseClients.size > 0), `${width}px SSE connected`);
      broadcast('state', { ...state, agentPriority: null });
      assert.ok(await wait(() => page.evaluate(() => {
        const sum = document.getElementById('agent-priority-summary').textContent;
        return sum.includes('No agent-priority snapshot yet')
          && document.getElementById('agent-priority-payg').textContent === 'Not reported';
      })), `${width}px SSE state clears agentPriority`);
      broadcast('state', { ...state, agentPriority: priority });
      assert.ok(await wait(() => page.evaluate(() => {
        const el = document.getElementById('agent-priority-payg');
        return el && el.textContent.includes('vercel/deepseek/deepseek-v4.1-flash-1214');
      })), `${width}px SSE state repopulates agentPriority`);

      assert.deepEqual(errors, [], `console errors at ${width}x${height}`);
      await page.close();
    }
  } finally {
    await browser.close();
    for (const client of sseClients) { try { client.end(); } catch {} }
    server.closeAllConnections?.();
    server.close();
  }
});
