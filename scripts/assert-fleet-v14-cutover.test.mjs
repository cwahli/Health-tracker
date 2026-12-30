// #1555 M10 — the cutover assertions, moved out of the M8 suite.
//
// CUTOVER COMPLETE: /fleet/app is v14 (sole dashboard); /fleet/legacy is deprecated (410).
//
// Run: node scripts/assert-fleet-v14-cutover.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from './tui-gateway.mjs';

let passed = 0;
let failed = 0;
const check = (name, cond, detail) => {
  if (cond) {
    console.log(`  PASS  ${name}`);
    passed++;
  } else {
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-cutover-'));
const env = {
  FLEET_TEST_AUTH: '1',
  FLEET_SNAPSHOT_CACHE_PATH: path.join(tmp, 'snap.json'),
  FLEET_UNIFIED_CACHE_PATH: path.join(tmp, 'unified.json'),
  FLEET_MAC_ACTION_QUEUE_PATH: path.join(tmp, 'actions.json'),
};
const handle = createGateway({ env, log: () => {} });
function fakeRes() {
  const res = {
    statusCode: 0, headers: null, body: '',
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    write(chunk) { res.body += String(chunk); },
    end(body) { if (body !== undefined) res.body += String(body); res.finished = true; },
  };
  return res;
}
function get(pathname) {
  const res = fakeRes();
  handle({ method: 'GET', url: pathname, headers: {}, on() {} }, res);
  return res;
}
const legacy = get('/fleet/legacy');
check('/fleet/legacy is deprecated (410 Gone) pointing to /fleet/app',
  legacy.statusCode === 410 && legacy.body.includes('legacy_dashboard_deprecated') && legacy.body.includes('/fleet/app'));
const app = get('/fleet/app');
check('/fleet/app serves the v14 page after the cutover',
  app.statusCode === 200 && app.body.includes('id="heroCard"') && app.body.includes('id="dr"'));
check('/fleet/app no longer serves the old 7-tab view',
  !app.body.includes('id="table-fleet"') && !app.body.includes('tab-label-fleet'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
