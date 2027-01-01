// M3 (#1555): the unified fleet-snapshot/v1 transport.
// Push side: fleet-snapshot-push.mjs forwards the full unified document
// (statuses, history, heals, needs_you, scorecard, agents, machines) to
// /fleet/api/snapshot. Gateway side: tui-gateway.mjs records it beside the
// legacy rows, serves it at /fleet/api/state, and broadcasts `unified` over
// SSE. Evidence-only: a missing or non-v1 payload never becomes a snapshot.
//
// Run: node scripts/assert-fleet-unified.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  readFleetSnapshotFile, pushSnapshot,
} from './fleet-snapshot-push.mjs';
import {
  normalizeFleetUnified, recordFleetUnified, getFleetUnified, resetFleetState,
} from './lib/fleet-status.mjs';
import { createGateway, fleetSseClients } from './tui-gateway.mjs';

let passed = 0;
let failed = 0;
const check = (name, cond) => {
  if (cond) {
    console.log(`  PASS  ${name}`);
    passed++;
  } else {
    console.error(`  FAIL  ${name}`);
    failed++;
  }
};

const UNIFIED = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2026-12-21T14:00:00Z',
  pipeline: { stages: [] },
  needs_you: [{ group: 'decisions', number: 1594, marker: 'OWNER-DECIDED' }],
  blocked_causes: [],
  awaiting_unset: [],
  agents: [],
  machines: [],
  scorecard: { measured: false },
  heals: [],
  projects: [],
  allowance: null,
  capacity: null,
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-unified-'));
const pushFile = path.join(tmp, 'fleet-snapshot.json');
fs.writeFileSync(pushFile, JSON.stringify(UNIFIED), 'utf8');

// ---- push side: readFleetSnapshotFile ---------------------------------------
check('a fleet-snapshot/v1 file reads back as the document',
  readFleetSnapshotFile(pushFile)?.schema === 'fleet-snapshot/v1');
check('a missing file reads as null, never a throw',
  readFleetSnapshotFile(path.join(tmp, 'nope.json')) === null);
fs.writeFileSync(path.join(tmp, 'legacy.json'),
  JSON.stringify({ project: 'x', channels: [] }), 'utf8');
check('a legacy status.json is NOT a unified snapshot',
  readFleetSnapshotFile(path.join(tmp, 'legacy.json')) === null);
fs.writeFileSync(path.join(tmp, 'garbage.json'), '{not json', 'utf8');
check('a malformed file reads as null',
  readFleetSnapshotFile(path.join(tmp, 'garbage.json')) === null);

// ---- push side: pushSnapshot forwards `unified` -----------------------------
let lastBody = null;
const stubFetch = async (url, init = {}) => {
  if (String(url).includes('/fleet/api/snapshot')) {
    lastBody = JSON.parse(String(init.body || '{}'));
    return {
      ok: true,
      text: async () => JSON.stringify({ ok: true, rows: 1, receivedAt: 'now', stale: false }),
    };
  }
  // the legacy status.json source
  return {
    ok: true,
    json: async () => ({ project: 'x', channels: [{ name: 'Mac', resources: [] }] }),
  };
};
const pushed = await pushSnapshot({
  sourceUrl: 'http://127.0.0.1:1/status.json',
  gatewayUrl: 'http://gateway.test',
  fetchImpl: stubFetch,
  fleetSnapshotFile: pushFile,
});
check('push with a unified file succeeds', pushed.ok === true);
check('the POST body carries the full unified document',
  lastBody?.unified?.schema === 'fleet-snapshot/v1'
  && Array.isArray(lastBody.unified.needs_you));
check('legacy rows still ride alongside (no regression)',
  lastBody?.status?.channels?.length === 1);

lastBody = null;
const pushedNoFile = await pushSnapshot({
  sourceUrl: 'http://127.0.0.1:1/status.json',
  gatewayUrl: 'http://gateway.test',
  fetchImpl: stubFetch,
});
check('push WITHOUT a unified file sends no unified key (never fabricated)',
  pushedNoFile.ok === true && !('unified' in (lastBody || {})));

// ---- gateway lib: normalize/record/get --------------------------------------
check('normalize accepts the v1 document', normalizeFleetUnified(UNIFIED) !== null);
check('normalize rejects the legacy shape',
  normalizeFleetUnified({ project: 'x', channels: [] }) === null);
check('normalize rejects null', normalizeFleetUnified(null) === null);
check('record rejects a non-v1 payload',
  recordFleetUnified({ channels: [] }).ok === false);

resetFleetState();
const recPath = path.join(tmp, 'unified-cache.json');
const recorded = recordFleetUnified(UNIFIED, { persistPath: recPath });
check('record accepts and persists the v1 document',
  recorded.ok === true && fs.existsSync(recPath));
resetFleetState();
const fetched = getFleetUnified({ persistPath: recPath });
check('get reads the persisted unified document after a reset',
  fetched?.schema === 'fleet-snapshot/v1');
check('the aged read carries ageSec and stale',
  typeof fetched?.ageSec === 'number' && fetched.stale === false);
resetFleetState();
check('get with nothing recorded is null', getFleetUnified() === null);

// ---- gateway end-to-end: POST /fleet/api/snapshot with unified --------------
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-unified-gw-'));
const cachePath = path.join(tmp2, 'gw-snapshot.json');
const unifiedPersist = path.join(tmp2, 'gw-unified.json');
const env = {
  FLEET_TEST_AUTH: '1',
  FLEET_SNAPSHOT_CACHE_PATH: cachePath,
  FLEET_UNIFIED_CACHE_PATH: unifiedPersist,
};
const handle = createGateway({ env, log: () => {} });

function fakeRes() {
  const res = {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    write(chunk) { res.body += String(chunk); },
    end(body) { if (body !== undefined) res.body += String(body); res.finished = true; },
  };
  return res;
}

// SSE listener first: the broadcast must reach it.
const sseRes = fakeRes();
fleetSseClients.add(sseRes);

const payload = {
  source: 'fleet-status.py',
  status: { project: 'x', channels: [{ name: 'Mac', resources: [] }] },
  unified: UNIFIED,
};
const postRes = fakeRes();
const req = {
  method: 'POST',
  url: '/fleet/api/snapshot',
  headers: { 'content-type': 'application/json' },
  on(event, cb) { if (event === 'data') cb(JSON.stringify(payload)); if (event === 'end') cb(); },
};
await new Promise((resolve) => {
  const origEnd = postRes.end;
  postRes.end = (body) => { origEnd.call(postRes, body); resolve(); };
  handle(req, postRes);
});
check('the gateway accepts the snapshot POST', postRes.statusCode === 200);
check('the persisted unified file holds the v1 document',
  fs.existsSync(unifiedPersist)
  && JSON.parse(fs.readFileSync(unifiedPersist, 'utf8')).data?.schema === 'fleet-snapshot/v1');
check('the SSE clients received the unified event',
  sseRes.body.includes('event: unified')
  && sseRes.body.includes('fleet-snapshot/v1'));
fleetSseClients.delete(sseRes);

// A push WITHOUT unified must not overwrite or fake the unified cache.
const postRes2 = fakeRes();
const req2 = {
  method: 'POST',
  url: '/fleet/api/snapshot',
  headers: { 'content-type': 'application/json' },
  on(event, cb) {
    if (event === 'data') cb(JSON.stringify({ source: 'fleet-status.py', status: payload.status }));
    if (event === 'end') cb();
  },
};
await new Promise((resolve) => {
  const origEnd = postRes2.end;
  postRes2.end = (body) => { origEnd.call(postRes2, body); resolve(); };
  handle(req2, postRes2);
});
check('a legacy-only push still succeeds (no regression)', postRes2.statusCode === 200);
check('a legacy-only push leaves the unified cache intact',
  JSON.parse(fs.readFileSync(unifiedPersist, 'utf8')).data?.schema === 'fleet-snapshot/v1');

// ---- #1555: a unified-only push (VPS2 producer) must not blank the rows ----
{
  const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-unified-only-'));
  const cachePath3 = path.join(tmp3, 'gw-snapshot.json');
  const unifiedPersist3 = path.join(tmp3, 'gw-unified.json');
  const env3 = {
    FLEET_TEST_AUTH: '1',
    FLEET_SNAPSHOT_CACHE_PATH: cachePath3,
    FLEET_UNIFIED_CACHE_PATH: unifiedPersist3,
  };
  const handle3 = createGateway({ env: env3, log: () => {} });
  // Seed the rows cache with a legacy push first.
  const seedRes = fakeRes();
  const seedReq = {
    method: 'POST', url: '/fleet/api/snapshot',
    headers: { 'content-type': 'application/json' },
    on(event, cb) {
      if (event === 'data') cb(JSON.stringify({
        source: 'fleet-status.py',
        status: { project: 'x', channels: [{ name: 'Mac', resources: [{ name: 'opencode', state: 'idle' }] }] },
      }));
      if (event === 'end') cb();
    },
  };
  await new Promise((resolve) => {
    const origEnd = seedRes.end;
    seedRes.end = (body) => { origEnd.call(seedRes, body); resolve(); };
    handle3(seedReq, seedRes);
  });
  const rowsBefore = JSON.parse(fs.readFileSync(cachePath3, 'utf8')).data.rows.length;
  check('seed: the rows cache holds the legacy rows', rowsBefore === 1, String(rowsBefore));

  // Now a unified-only push (no status.channels[]).
  const uRes = fakeRes();
  const uReq = {
    method: 'POST', url: '/fleet/api/snapshot',
    headers: { 'content-type': 'application/json' },
    on(event, cb) {
      if (event === 'data') cb(JSON.stringify({ source: 'fleet-snapshot.py', unified: UNIFIED }));
      if (event === 'end') cb();
    },
  };
  await new Promise((resolve) => {
    const origEnd = uRes.end;
    uRes.end = (body) => { origEnd.call(uRes, body); resolve(); };
    handle3(uReq, uRes);
  });
  check('a unified-only push answers 200', uRes.statusCode === 200, uRes.body.slice(0, 120));
  check('a unified-only push is flagged unifiedOnly',
    JSON.parse(uRes.body).unifiedOnly === true);
  check('a unified-only push does NOT blank the rows cache',
    JSON.parse(fs.readFileSync(cachePath3, 'utf8')).data.rows.length === rowsBefore,
    'rows were blanked');
  check('a unified-only push records the unified document',
    JSON.parse(fs.readFileSync(unifiedPersist3, 'utf8')).data?.schema === 'fleet-snapshot/v1');
  fs.rmSync(tmp3, { recursive: true, force: true });
}

// ---- #1555: pushSnapshot sends unified-only when there is no status.json ----
{
  let body = null;
  const stub = async (url, init = {}) => {
    if (String(url).includes('/fleet/api/snapshot')) {
      body = JSON.parse(String(init.body || '{}'));
      return { ok: true, text: async () => JSON.stringify({ ok: true, rows: null, unifiedOnly: true }) };
    }
    return { ok: false, status: 404 };  // no status.json on this host
  };
  const countFile = path.join(tmp, 'fleet-snapshot-count.json');
  fs.writeFileSync(countFile, JSON.stringify({
    ...UNIFIED,
    pipeline: { stages: [
      { id: 'ready', count: 2, items: [{ number: 1 }, { number: 2 }] },
      { id: 'done', count: 1, items: [{ number: 3 }] },
    ] },
  }), 'utf8');
  const out = await pushSnapshot({
    sourceUrl: 'http://127.0.0.1:1/status.json',
    gatewayUrl: 'http://gateway.test',
    fetchImpl: stub,
    fallbackOnSourceError: true,
    fleetSnapshotFile: countFile,
  });
  check('pushSnapshot with no status.json sends unified-only', out.ok === true && out.unifiedOnly === true);
  check('the unified-only push reports the real row count, never null', out.rows === 3, String(out.rows));
  check('the unified-only body carries no empty channels[]', body && !('status' in body),
    JSON.stringify(body).slice(0, 120));
  check('the unified-only body carries the unified document',
    body?.unified?.schema === 'fleet-snapshot/v1');
}

// ---- #1908 peer blockers: source replacement and honest refresh failures ----
{
  const source = fs.readFileSync(new URL('./fleet-snapshot-push.mjs', import.meta.url), 'utf8');
  check('Mac Cron merge replaces stale Mac jobs instead of unioning them',
    source.includes("if (machine === 'mac') continue;")
      && source.includes("for (const job of Array.isArray(macCron.jobs)")
      && source.includes("[machine, scope, name].join('|')"));
  check('global Cron refresh refuses to report success on an SSH failure',
    source.includes("failures.push(`${host} cron inventory refresh failed`)")
      && source.includes('if (failures.length)')
      && source.includes('Cron refresh partial failure'));
  const gateway = fs.readFileSync(new URL('./tui-gateway.mjs', import.meta.url), 'utf8');
  check('gateway Cron merge keys jobs by machine scope and name',
    gateway.includes("[machine, scope, name].join('|')")
      && gateway.includes('row.scope'));
  const status = fs.readFileSync(new URL('./lib/fleet-status.mjs', import.meta.url), 'utf8');
  check('Cron run-now dedupe includes scope',
    status.includes('&& pending.scope === scope'));
  check('Cron pause and refresh validate unsafe values',
    status.includes("typeof action.paused !== 'boolean'")
      && status.includes('cron refresh machine is invalid'));
  check('Mac Cron executor resolves an existing Sage checkout',
    source.includes('sageCandidates')
      && source.includes('tooling/fleet/cron-control.py'));
  check('gateway Cron pause preserves a boolean instead of coercing',
    gateway.includes('paused: parsed.paused'));
  check('gateway Cron merge honors authoritative source machines',
    gateway.includes('source_machine')
      && gateway.includes('authoritative_machines'));
  check('empty Mac Cron inventories carry Mac authority',
    source.includes("source_machine: 'mac'")
      && source.includes("authoritative_machines: ['mac']"));
  check('gateway merge preserves Cron authority metadata',
    gateway.includes('...(sourceMachine ? { source_machine: sourceMachine } : {})')
      && gateway.includes('authoritative_machines: [...authoritativeMachines].sort()'));
}

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(tmp2, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);