// #1555 M7 — settings + authenticated mutations.
//
// Contract:
//   * POST /fleet/api/settings is AUTHENTICATED (same door as
//     /fleet/api/mac-action): an unauthenticated request is refused 401 —
//     never the unauthenticated /refresh-policy pattern (#1622).
//   * it queues one of four actions: set_refresh (15-300), set_project_policy
//     (slug + tier), set_dispatch (paused bool), owner_marker (issue + marker).
//   * an invalid payload is refused 400 and nothing is queued.
//   * the page's settings drawer opens from #btn-settings and posts the four
//     kinds; the owner marker asks for a confirm step first.
//
// Run: node scripts/assert-fleet-v14-settings.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from './tui-gateway.mjs';
import { queueMacAction, createMacActionQueue } from './lib/fleet-status.mjs';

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

const PAGE = path.join(process.cwd(), 'src', 'miniapp', 'fleet-v14.html');
const html = fs.readFileSync(PAGE, 'utf8');

// ---- static: the settings drawer exists --------------------------------
check('the page has a settings button and a settings view',
  html.includes('id="btn-settings"') && html.includes('function settingsView'));
check('the page posts to /fleet/api/settings',
  html.includes("'/fleet/api/settings'"));
check('the owner marker asks for a confirm step',
  html.includes("window.confirm('Post '"));
check('the refresh slider is bounded 15-300',
  html.includes('min="15" max="300"'));
check('the refresh control is named for Watched agents',
  html.includes('Watched agents refresh rate'));
check('Fleet state fetch uses no-store and credentials',
  html.includes("cache: 'no-store'") && html.includes("credentials: 'same-origin'"));
check('Fleet state fetch handles HTTP 401 explicitly',
  html.includes('res.status === 401') && html.includes('state.authExpired = true'));
check('Fleet header prioritizes auth expiry and offline states',
  html.includes('Session expired · tap to reload') && html.includes('Offline · retrying'));
check('Fleet auth renews through /web/token before TTL',
  html.includes("'/web/token'") && html.includes('600000') && html.includes('setTimeout(renewFleetAuth, 30000)'));
check('Fleet refresh reconnects on visibility and online',
  html.includes("document.addEventListener('visibilitychange'") && html.includes("window.addEventListener('online'")
    && html.includes('fetchState(true)') && html.includes('connectSse();'));

check('the Cron panel posts the existing settings action door',
  html.includes("kind: 'cron_change'") && html.includes("kind: 'cron_check'")
    && html.includes("kind: 'cron_pause'") && html.includes("kind: 'cron_refresh'"));
check('Cron actions carry the discovered systemd scope',
  html.includes('data-scope=')
    && html.includes("var scope = btn.getAttribute('data-scope') || 'system'")
    && fs.readFileSync(path.join(process.cwd(), 'scripts', 'tui-gateway.mjs'), 'utf8').includes("scope: parsed.scope"));
check('the Cron panel offers Delete for user jobs with a confirm step',
  html.includes("kind: 'cron_delete'") && html.includes('data-cron-delete=')
    && html.includes("window.confirm('Delete '")
    && html.includes("scope === 'user' ? '<button")
    && fs.readFileSync(path.join(process.cwd(), 'scripts', 'fleet-snapshot-push.mjs'), 'utf8').includes("'--action', 'delete'"));

// ---- queue validation ---------------------------------------------------
{
  const q = createMacActionQueue();
  const okRefresh = queueMacAction({ type: 'set_refresh', interval_s: 45 }, { queue: q });
  check('set_refresh accepts 45s', okRefresh.ok === true);
  const badRefresh = queueMacAction({ type: 'set_refresh', interval_s: 5 }, { queue: q });
  check('set_refresh refuses 5s (below 15)', badRefresh.ok === false);
  const badRefresh2 = queueMacAction({ type: 'set_refresh', interval_s: 301 }, { queue: q });
  check('set_refresh refuses 301s (above 300)', badRefresh2.ok === false);
  const okProj = queueMacAction({ type: 'set_project_policy', slug: 'fleet', tier: 'paused' }, { queue: q });
  check('set_project_policy accepts fleet/paused', okProj.ok === true);
  const badProj = queueMacAction({ type: 'set_project_policy', slug: 'fleet', tier: 'vibes' }, { queue: q });
  check('set_project_policy refuses an unknown tier', badProj.ok === false);
  const okDispatch = queueMacAction({ type: 'set_dispatch', paused: true }, { queue: q });
  check('set_dispatch accepts paused=true', okDispatch.ok === true);
  const badDispatch = queueMacAction({ type: 'set_dispatch', paused: 'yes' }, { queue: q });
  check('set_dispatch refuses a non-boolean', badDispatch.ok === false);
  const okWatch = queueMacAction({ type: 'set_watch', on: true }, { queue: q });
  check('set_watch accepts on=true', okWatch.ok === true);
  const badWatch = queueMacAction({ type: 'set_watch', on: 'yes' }, { queue: q });
  check('set_watch refuses a non-boolean', badWatch.ok === false);
  const okCronChange = queueMacAction({
    type: 'cron_change', machine: 'vps2', job: 'digest.timer',
    interval_s: 600, actor: 'test'
  }, { queue: q });
  check('cron_change accepts an allowlist-shaped action', okCronChange.ok === true);
  const badCronChange = queueMacAction({
    type: 'cron_change', machine: 'vps2', job: 'digest.timer',
    interval_s: 5, actor: 'test'
  }, { queue: q });
  check('cron_change refuses an interval below the panel floor', badCronChange.ok === false);
  const okCronCheck = queueMacAction({
    type: 'cron_check', machine: 'vps2', job: 'digest.timer', actor: 'test'
  }, { queue: q });
  check('cron_check accepts one run-now action', okCronCheck.ok === true);
  const duplicateCronCheck = queueMacAction({
    type: 'cron_check', machine: 'vps2', job: 'digest.timer', actor: 'test'
  }, { queue: q });
  check('cron_check deduplicates an already queued run-now', duplicateCronCheck.ok === false);
  const okCronDelete = queueMacAction({
    type: 'cron_delete', machine: 'vps4', job: 'orphan-old.timer', scope: 'user', actor: 'test'
  }, { queue: q });
  check('cron_delete accepts one user-scope timer', okCronDelete.ok === true);
  const badCronDelete = queueMacAction({
    type: 'cron_delete', machine: 'vps4', job: 'fstrim.timer', scope: 'system', actor: 'test'
  }, { queue: q });
  check('cron_delete refuses a system-scope job', badCronDelete.ok === false);
  const okMarker = queueMacAction({ type: 'owner_marker', number: 1555, marker: 'OWNER-APPROVED' }, { queue: q });
  check('owner_marker accepts OWNER-APPROVED on #1555', okMarker.ok === true);
  const badMarker = queueMacAction({ type: 'owner_marker', number: 1555, marker: 'lowercase' }, { queue: q });
  check('owner_marker refuses a lowercase marker', badMarker.ok === false);
}

// ---- the gateway route: authenticated, queues, validates -----------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-settings-'));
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
function post(payload, { auth = true } = {}) {
  return new Promise((resolve) => {
    const res = fakeRes();
    const req = {
      method: 'POST',
      url: '/fleet/api/settings',
      headers: { 'content-type': 'application/json' },
      on(event, cb) {
        if (event === 'data') cb(JSON.stringify(payload));
        if (event === 'end') cb();
      },
    };
    const origEnd = res.end;
    res.end = (body) => { origEnd.call(res, body); resolve(res); };
    if (!auth) {
      // Same gateway, but with test auth off: the route must refuse.
      const strict = createGateway({ env: { ...env, FLEET_TEST_AUTH: '' }, log: () => {} });
      strict(req, res);
      return;
    }
    handle(req, res);
  });
}

const unauth = await post({ kind: 'refresh', interval_s: 45 }, { auth: false });
check('an unauthenticated settings POST is refused 401', unauth.statusCode === 401, String(unauth.statusCode));

const refresh = await post({ kind: 'refresh', interval_s: 45 });
check('an authenticated refresh POST answers 200', refresh.statusCode === 200, refresh.body.slice(0, 120));
check('the refresh action is queued with interval_s 45',
  JSON.parse(refresh.body).action?.type === 'set_refresh'
  && JSON.parse(refresh.body).action?.interval_s === 45);

const cronChange = await post({
  kind: 'cron_change', machine: 'vps2', job: 'digest.timer',
  interval_s: 600, actor: 'test'
});
check('an authenticated cron_change POST queues the action',
  cronChange.statusCode === 200
    && JSON.parse(cronChange.body).action?.type === 'cron_change'
    && JSON.parse(cronChange.body).action?.interval_s === 600);
const cronCheck = await post({
  kind: 'cron_check', machine: 'vps2', job: 'digest.timer', actor: 'test'
});
check('an authenticated cron_check POST queues one run-now action',
  cronCheck.statusCode === 200
    && JSON.parse(cronCheck.body).action?.type === 'cron_check');
const cronDelete = await post({
  kind: 'cron_delete', machine: 'vps4', job: 'orphan-old.timer', scope: 'user', actor: 'test'
});
check('an authenticated cron_delete POST queues the delete action',
  cronDelete.statusCode === 200
    && JSON.parse(cronDelete.body).action?.type === 'cron_delete'
    && JSON.parse(cronDelete.body).action?.scope === 'user');
const badCronDeletePost = await post({
  kind: 'cron_delete', machine: 'vps4', job: 'fstrim.timer', scope: 'system', actor: 'test'
});
check('a system-scope cron_delete POST is refused 400', badCronDeletePost.statusCode === 400,
  String(badCronDeletePost.statusCode));

const bad = await post({ kind: 'refresh', interval_s: 5 });
check('an out-of-range refresh is refused 400 and not queued', bad.statusCode === 400, String(bad.statusCode));

const unknown = await post({ kind: 'nonsense' });
check('an unknown settings kind is refused 400', unknown.statusCode === 400);

const marker = await post({ kind: 'owner_marker', number: 1555, marker: 'OWNER-APPROVED' });
check('an owner_marker POST queues the marker action',
  marker.statusCode === 200 && JSON.parse(marker.body).action?.marker === 'OWNER-APPROVED');

const queueOnDisk = JSON.parse(fs.readFileSync(env.FLEET_MAC_ACTION_QUEUE_PATH, 'utf8'));
check('the queue on disk holds the queued actions (refresh + marker)',
  queueOnDisk.actions.some((a) => a.type === 'set_refresh')
  && queueOnDisk.actions.some((a) => a.type === 'owner_marker'));

// ---- the page: the settings drawer opens and posts ----------------------
let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.log('  SKIP  playwright is not installed (browser checks skipped)');
  chromium = null;
}

if (chromium) {
  let browser;
  try {
    browser = await chromium.launch();
  } catch {
    console.log('  SKIP  chromium is not installed (browser checks skipped)');
    browser = null;
  }
  if (browser) {
    const http = await import('node:http');
    const FIXTURE = {
      schema: 'fleet-snapshot/v1', generated_at: '2026-12-21T19:00:00Z', ageSec: 5, stale: false,
      refreshIntervalSec: 45,
      cron: {
        jobs: [
          { id: 'orphan-old.timer', name: 'orphan-old.timer', machine: 'vps4', scope: 'user',
            kind: 'systemd.timer', paused: true, enabled: false, changeable: false, description: 'one-off' },
          { id: 'fstrim.timer', name: 'fstrim.timer', machine: 'vps4', scope: 'system',
            kind: 'systemd.timer', paused: false, enabled: true, changeable: false, description: 'OS timer' },
        ],
        history: [],
      },
      watches: [
        { id: 'watch-453', target: { host: 'vps2', tool: 'opencode', sessionId: 'ses_a', ticket: '453' }, state: 'busy', remindersUsed: 1, reminderLimit: 3 }],
      pipeline: { stages: [], counts: {}, moves: { merged_today: 0, done_24h: 0 },
        excluded: { not_work: 0, types: [] }, ready_by_hold: {} },
      needs_you: [], blocked_causes: [], awaiting_unset: [], agents: [], machines: [],
      scorecard: { measured: false }, heals: [], error_log: [],
      projects: [{ slug: 'fleet', name: 'Fleet', paused: false, dod: null }],
      unlabelled: [], allowance: { models: {} }, capacity: null,
    };
    const posted = [];
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/fleet/v14' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/fleet/api/state') {
        if (u.searchParams.get('expired') === '1') {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'session expired' }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, unified: FIXTURE, generatedAt: '2026-12-21T19:00:00Z' }));
      }
      if (u.pathname === '/fleet/api/settings' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          posted.push(JSON.parse(body || '{}'));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, action: { id: 'act-1' } }));
        });
        return;
      }
      if (u.pathname === '/fleet/api/events') { res.writeHead(204); return res.end(); }
      res.writeHead(204);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const shotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-v14-m7', 'evidence');
    fs.mkdirSync(shotDir, { recursive: true });

    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '0');

      await page.click('#btn-settings');
      const opened = await page.evaluate(() => ({
        hidden: document.getElementById('dr').hidden,
        title: document.getElementById('dr-title').textContent,
        hasRefresh: !!document.querySelector('#dr-body #set-refresh'),
        hasDispatch: !!document.querySelector('#dr-body #set-dispatch-pause'),
        hasProject: !!document.querySelector('#dr-body [data-proj="fleet"]'),
        hasMarker: !!document.querySelector('#dr-body #set-marker-confirm'),
      }));
      check('the settings button opens the drawer titled Settings',
        opened.hidden === false && opened.title === 'Settings', JSON.stringify(opened));
      const markerOpts = await page.evaluate(() =>
        [...document.querySelectorAll('#dr-body #set-marker-kind option')].map((o) => o.value));
      check('the marker select offers all six allowlisted markers',
        markerOpts.length === 6 && markerOpts.includes('FRONTIER-REVIEW') && markerOpts.includes('REVIEW-OK'),
        JSON.stringify(markerOpts));
      check('the settings drawer has refresh, dispatch, project and marker controls',
        opened.hasRefresh && opened.hasDispatch && opened.hasProject && opened.hasMarker,
        JSON.stringify(opened));

      // refresh save posts kind=refresh
      await page.evaluate(() => { document.getElementById('set-refresh').value = '60'; });
      await page.click('#set-refresh-save');
      await page.waitForFunction(() => document.getElementById('set-refresh-msg')?.textContent.includes('queued'));
      check('saving the refresh posts kind=refresh with the interval',
        posted.some((p) => p.kind === 'refresh' && p.interval_s === 60), JSON.stringify(posted));

      // the Watch toggle posts kind=watch (never the #102 dispatch switch)
      await page.click('#set-watch-toggle');
      await page.waitForFunction(() => document.getElementById('set-watch-msg')?.textContent.includes('queued'));
      check('the Watch toggle posts kind=watch on=true (not dispatch)',
        posted.some((p) => p.kind === 'watch' && p.on === true)
        && !posted.some((p) => p.kind === 'dispatch' && p.paused === false),
        JSON.stringify(posted));

      // dispatch pause posts kind=dispatch paused=true
      await page.click('#set-dispatch-pause');
      await page.waitForFunction(() => document.getElementById('set-dispatch-msg')?.textContent.includes('queued'));
      check('pausing dispatch posts kind=dispatch paused=true',
        posted.some((p) => p.kind === 'dispatch' && p.paused === true), JSON.stringify(posted));

      // project pause posts kind=project_policy
      await page.click('#dr-body [data-proj="fleet"]');
      await page.waitForFunction(() => document.getElementById('set-proj-msg')?.textContent.includes('queued'));
      check('pausing a project posts kind=project_policy fleet->paused',
        posted.some((p) => p.kind === 'project_policy' && p.slug === 'fleet' && p.tier === 'paused'),
        JSON.stringify(posted));

      // owner marker: confirm step is required (dialog dismissed -> nothing posted)
      let before = posted.length;
      page.once('dialog', (d) => d.dismiss());
      await page.fill('#set-marker-num', '1555');
      await page.click('#set-marker-confirm');
      await page.waitForTimeout(200);
      check('dismissing the confirm step posts no owner marker', posted.length === before);

      page.once('dialog', (d) => d.accept());
      await page.click('#set-marker-confirm');
      await page.waitForFunction(() => document.getElementById('set-marker-msg')?.textContent.includes('queued'));
      check('accepting the confirm step posts kind=owner_marker OWNER-APPROVED #1555',
        posted.some((p) => p.kind === 'owner_marker' && p.number === 1555 && p.marker === 'OWNER-APPROVED'),
        JSON.stringify(posted));

      // Cron delete: user jobs only, with a confirm step.
      // #1005: orphan-old.timer is paused, so switch to the Paused filter pill.
      await page.keyboard.press('Escape');
      await page.click('[data-cron]');
      await page.click('#dr-body [data-cron-filter="paused"]');
      await page.waitForFunction(() => !!document.querySelector('#dr-body [data-cron-delete="orphan-old.timer"]'));
      const deleteBtns = await page.evaluate(() => ({
        user: document.querySelectorAll('#dr-body [data-cron-delete="orphan-old.timer"]').length,
        system: document.querySelectorAll('#dr-body [data-cron-delete="fstrim.timer"]').length,
      }));
      check('the Cron drawer shows Delete only for the user-scope timer',
        deleteBtns.user === 1 && deleteBtns.system === 0, JSON.stringify(deleteBtns));
      await page.evaluate(() => {
        const row = document.querySelector('#dr-body [data-cron-row="orphan-old.timer"]');
        if (row) row.open = true;
      });
      before = posted.length;
      page.once('dialog', (d) => d.dismiss());
      await page.click('#dr-body [data-cron-delete="orphan-old.timer"]');
      await page.waitForTimeout(200);
      check('dismissing the delete confirm posts nothing', posted.length === before);
      page.once('dialog', (d) => d.accept());
      await page.click('#dr-body [data-cron-delete="orphan-old.timer"]');
      await page.waitForFunction(() => document.getElementById('cron-refresh-msg')?.textContent.includes('Delete queued'));
      check('accepting the delete confirm posts kind=cron_delete for the user timer',
        posted.some((p) => p.kind === 'cron_delete' && p.machine === 'vps4'
          && p.job === 'orphan-old.timer' && p.scope === 'user'),
        JSON.stringify(posted));

      const expiredPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await expiredPage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await expiredPage.goto(`${base}/fleet/v14?expired=1`);
      await expiredPage.waitForFunction(() => {
        const fresh = document.getElementById('freshness');
        return fresh && fresh.textContent.includes('Session expired');
      });
      const expiredHeader = await expiredPage.evaluate(() => ({
        text: document.getElementById('freshness')?.textContent,
        dotClass: document.getElementById('live-dot')?.className,
      }));
      check('401 state leaves an older unified snapshot but shows session expired',
        expiredHeader.text === 'Session expired · tap to reload'
          && !String(expiredHeader.dotClass).includes('live'),
        JSON.stringify(expiredHeader));
      await expiredPage.close();

      const offlinePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await offlinePage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await offlinePage.goto(`${base}/fleet/v14`);
      await offlinePage.waitForFunction(() => document.getElementById('heroCount')?.textContent === '0');
      await offlinePage.evaluate(() => window.dispatchEvent(new Event('offline')));
      await offlinePage.waitForFunction(() => {
        const fresh = document.getElementById('freshness');
        return fresh && fresh.textContent.includes('Offline');
      });
      const offlineHeader = await offlinePage.evaluate(() => ({
        text: document.getElementById('freshness')?.textContent,
        dotClass: document.getElementById('live-dot')?.className,
      }));
      check('offline state shows retrying and a non-live dot with snapshot present',
        offlineHeader.text === 'Offline · retrying'
          && !String(offlineHeader.dotClass).includes('live'),
        JSON.stringify(offlineHeader));
      await offlinePage.close();

      await page.screenshot({ path: path.join(shotDir, 'settings-390.png') });
      check('no console errors', errors.length === 0, errors.join(' | '));
      await page.close();
    } finally {
      await browser.close();
      server.closeAllConnections?.();
      server.close();
    }
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
