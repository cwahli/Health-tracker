// #1555 M4 — the v14 page shell (src/miniapp/fleet-v14.html).
//
// Contract:
//   * served at /fleet/v14 behind the same auth door as /fleet/app
//   * one responsive code path: #app.phone is one column, #app.wide (>1000px)
//     is two columns (360px hero + 1fr pipeline), no left sidebar
//   * no horizontal scroll at 320px
//   * every displayed value comes from the unified fleet-snapshot/v1 document
//     (no hard-coded counts in the page)
//   * screenshots at 390x844 and 1440x900, light and dark
//
// Run: node scripts/assert-fleet-v14.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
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

const PAGE = path.join(process.cwd(), 'src', 'miniapp', 'fleet-v14.html');
const html = fs.readFileSync(PAGE, 'utf8');

// ---- static: no hard-coded counts ------------------------------------------
check('the page reads the unified document from /fleet/api/state',
  html.includes("'/fleet/api/state'") && html.includes('data.unified'));
check('the page listens for the unified SSE event',
  html.includes("addEventListener('unified'"));
check('the page has no hard-coded needs-you count',
  !/heroCount[^>]*>\s*\d+\s*</.test(html));
check('the page has no hard-coded stage counts',
  !/class="n">\s*\d+\s*</.test(html));
check('the page has no left sidebar element',
  !/id="sidebar"|class="sidebar"/.test(html));
check('the page switches on a 1000px breakpoint',
  html.includes('(min-width: 1000px)') && html.includes("#app.wide .layout"));
check('Services & Schedules uses a 3-column grid and collapsible groups',
  html.includes('.svc-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));')
  && html.includes('class="svc-group"')
  && html.includes('data-svc-group="')
  && html.includes('svcOpenGroups')
  && html.includes('class="svc-grid"'));
check('all daemon and schedule tiles are clickable buttons',
  html.includes('data-svc-daemon="')
  && html.includes('data-svc-open-cron="')
  && html.includes('function daemonView(')
  && !/<div[^>]*daemon/.test(html));
check('Idle & paused drawer and Project drawer expose direct Pause/Unpause buttons',
  html.includes('data-proj-toggle="')
  && html.includes('function _applyProjectPolicyUi(')
  && html.includes("'Unpause' : 'Pause'"));
const pushSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'fleet-snapshot-push.mjs'), 'utf8');
check('set_project_policy targets Dell gh-mirror port 8794 instead of retired vps2:8792',
  pushSrc.includes('8794') && !pushSrc.includes("8792/project-policy") && !pushSrc.includes("8792/refresh-policy"));
check('the header keeps the shell burger next to the Fleet heading',
  /<header class="hdr">\s*<button id="shell-burger" aria-label="Menu" title="Mini apps menu"[^>]*>&#x2630;<\/button>\s*<span id="live-dot"[^>]*><\/span>\s*<h1>Fleet<\/h1>/.test(html));
check('the burger posts shell:menu to the parent shell when framed',
  html.includes('window.parent.postMessage({type:"shell:menu"},"*")'));
check('the burger returns top-level browser sessions to the shell fleet tab',
  html.includes('("/app/app?token="+encodeURIComponent(t)+"&tab=fleet")')
  && html.includes('("/app/login?tab=fleet")'));
check('the burger returns top-level Telegram sessions to the shell',
  html.includes('window.location.href="/app/?bot="+encodeURIComponent(bot)+"&initData="+encodeURIComponent(init)'));

// ---- gateway: /fleet/v14 is served behind the auth door ---------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-v14-'));
const env = {
  FLEET_TEST_AUTH: '1',
  FLEET_SNAPSHOT_CACHE_PATH: path.join(tmp, 'snap.json'),
  FLEET_UNIFIED_CACHE_PATH: path.join(tmp, 'unified.json'),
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
  const req = { method: 'GET', url: pathname, headers: {}, on() {} };
  handle(req, res);
  return res;
}

const served = get('/fleet/v14');
check('/fleet/v14 answers 200 with the v14 page',
  served.statusCode === 200 && served.body.includes('id="app"'));
check('/fleet/v14 serves the v14 shell (hero + pipeline + machines)',
  served.body.includes('id="heroCard"') && served.body.includes('id="pipeCard"')
  && served.body.includes('id="machCard"'));
check('/fleet/v14 is the v14 file, not the legacy 7-tab page',
  served.body.includes('id="app"') && !served.body.includes('tab-label-fleet'));

// Without test auth the same route must refuse.
const noAuth = createGateway({ env: { ...env, FLEET_TEST_AUTH: '' }, log: () => {} });
const refused = fakeRes();
noAuth({ method: 'GET', url: '/fleet/v14', headers: {}, on() {} }, refused);
check('/fleet/v14 refuses an unauthenticated request',
  refused.statusCode === 401);

// ---- browser: layout, values from unified, screenshots ----------------------
const FIXTURE = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2026-12-21T16:00:00Z',
  ageSec: 12,
  stale: false,
  pipeline: {
    stages: [
      { id: 'intake', count: 0, items: [] },
      { id: 'ready', count: 2, items: [
        { number: 425, title: 'API-built pages', hold: 'NEXT_IN_LINE' },
        { number: 678, title: 'Prioritize urgent', hold: 'STALE_SESSION' },
      ] },
      { id: 'doing', count: 1, items: [{ number: 453, title: 'Shared header' }] },
      { id: 'review', count: 0, items: [] },
      { id: 'landing', count: 0, items: [] },
      { id: 'verify', count: 0, items: [] },
      { id: 'blocked', count: 2, items: [{ number: 1749, title: 'Needs owner', hold: 'NEEDS_OWNER' }] },
      { id: 'done', count: 7, items: [] },
    ],
    counts: { ready: 2, 'in-progress': 1, blocked: 2, done: 7, 'not-work': 40 },
    moves: { merged_today: 3, done_24h: 5 },
    excluded: { not_work: 40, types: ['Trackers', 'Status & digests', 'Owner queue', 'Batches', 'Lanes', 'Contracts'] },
    ready_by_hold: { NEXT_IN_LINE: 1, STALE_SESSION: 1 },
  },
  needs_you: [
    { group: 'frontier_reviews', number: 1641, title: 'G7 require pass', marker: 'FRONTIER-REVIEW' },
    { group: 'decisions', number: 1594, title: 'G8 capacity', marker: 'OWNER-DECIDED' },
    { group: 'provide', number: 1383, title: 'restore', marker: 'RESTORE-OK' },
  ],
  blocked_causes: [],
  awaiting_unset: [],
  agents: [
    { number: 453, title: 'Shared header', session: 'ses_a', model: 'm1', host: 'vps2', usable: true, working_no_ticket: false },
    { number: 1389, title: 'Routing', session: 'pi:0.0', model: 'm2', host: 'vps2', usable: false, working_no_ticket: false },
    { number: 0, title: '', session: 'ses_b', model: 'm3', host: 'mac', usable: null, working_no_ticket: true },
  ],
  machines: [
    { host: 'vps2', cpu: 8, load1: 2.0, mem_total_mb: 8192, mem_available_mb: 4096, swap_used_mb: 0, disk_free_gb: 107, slots: { used: 1, limit: 4 } },
    { host: 'mac', cpu: 8, load1: 3.78, mem_total_mb: 8192, mem_available_mb: 1246, swap_used_mb: 0, disk_free_gb: 25.2, slots: null },
  ],
  scorecard: { measured: false },
  heals: [],
  projects: [],
  allowance: { models: {} },
  capacity: null,
};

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
    // A tiny static server: the page + the state document it reads.
    const http = await import('node:http');
    const state = { ok: true, unified: FIXTURE, generatedAt: '2026-12-21T16:00:00Z' };
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/fleet/v14' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/frame') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><iframe id="fleet-frame" src="/fleet/v14"></iframe>' +
          '<script>window.addEventListener("message",function(e){window.__menu=e.data;});</script>');
      }
      if (u.pathname === '/app/app' || u.pathname === '/app/login' || u.pathname === '/app/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><title>shell</title>');
      }
      if (u.pathname === '/fleet/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (u.searchParams.get('zero') === '1') {
          const zero = JSON.parse(JSON.stringify(state));
          const legacyStages = [
            { id: 'intake', count: 0, items: [] },
            { id: 'ready', count: 2, items: [] },
            { id: 'doing', count: 1, items: [] },
            { id: 'review', count: 0, items: [] },
            { id: 'landing', count: 0, items: [] },
            { id: 'verify', count: 0, items: [] },
            { id: 'done', count: 7, items: [] },
          ];
          zero.unified.pipeline = {
            ...zero.unified.pipeline,
            stages: legacyStages,
            counts: { ...zero.unified.pipeline.counts, blocked: 0 },
          };
          return res.end(JSON.stringify(zero));
        }
        return res.end(JSON.stringify(state));
      }
      if (u.pathname === '/fleet/api/events') {
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(204);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const shotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-v14-m4', 'evidence');
    fs.mkdirSync(shotDir, { recursive: true });

    try {
      // --- 390x844 phone, light and dark ---
      for (const scheme of ['light', 'dark']) {
        const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: scheme });
        const errors = [];
        page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
        await page.goto(`${base}/fleet/v14`);
        await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');

        const phone = await page.evaluate(() => ({
          cls: document.getElementById('app').className,
          cols: getComputedStyle(document.querySelector('.layout')).gridTemplateColumns,
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
        }));
        check(`390 ${scheme}: #app is phone (one column)`,
          phone.cls.includes('phone') && !phone.cls.includes('wide'));
        check(`390 ${scheme}: no horizontal scroll`, phone.scrollW <= phone.innerW,
          `${phone.scrollW} > ${phone.innerW}`);
        check(`390 ${scheme}: no console errors`, errors.length === 0, errors.join(' | '));
        await page.screenshot({ path: path.join(shotDir, `v14-390-${scheme}.png`), fullPage: true });
        await page.close();
      }

      // --- 1440x900 desktop, light and dark ---
      for (const scheme of ['light', 'dark']) {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
        const errors = [];
        page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
        await page.goto(`${base}/fleet/v14`);
        await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');

        const wide = await page.evaluate(() => {
          const app = document.getElementById('app');
          const layout = document.querySelector('.layout');
          const cols = getComputedStyle(layout).gridTemplateColumns.split(' ').filter(Boolean);
          return {
            cls: app.className,
            cols,
            scrollW: document.documentElement.scrollWidth,
            innerW: window.innerWidth,
          };
        });
        check(`1440 ${scheme}: #app is wide`, wide.cls.includes('wide'));
        check(`1440 ${scheme}: two columns, hero 360px + 1fr`,
          wide.cols.length === 2 && Math.round(parseFloat(wide.cols[0])) === 360,
          wide.cols.join(' '));
        check(`1440 ${scheme}: no horizontal scroll`, wide.scrollW <= wide.innerW);
        check(`1440 ${scheme}: no console errors`, errors.length === 0, errors.join(' | '));
        await page.screenshot({ path: path.join(shotDir, `v14-1440-${scheme}.png`), fullPage: true });
        await page.close();
      }

      // --- values come from unified, not the page ---
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');
      const values = await page.evaluate(() => ({
        hero: document.getElementById('heroCount').textContent,
        chips: document.getElementById('heroChips').textContent,
        tip: document.getElementById('heroTip').textContent,
        stages: [...document.querySelectorAll('#pipeStages .stage')].map((el) => ({
          id: el.getAttribute('data-stage'),
          n: el.querySelector('.n').textContent,
          pills: el.textContent,
        })),
        moves: document.getElementById('pipeMoves').textContent,
        excluded: document.getElementById('pipeExcludedSummary').textContent,
        machines: [...document.querySelectorAll('#machBody .mach')].map((el) => el.getAttribute('data-host')),
        agentsTitle: document.getElementById('agentsTitle').textContent,
        agents: document.getElementById('agentsBody').textContent,
      }));
      check('chip buttons use a 5px gap',
        /gap\s*:\s*5px/.test(fs.readFileSync('src/miniapp/fleet-v14.html','utf8')),
        'chip gap');
      check('blocked stage uses an explicit pipeline count, including zero',
        /realBlocked\s*=\s*null/.test(fs.readFileSync('src/miniapp/fleet-v14.html','utf8'))
          && /realBlocked\s*!==\s*null/.test(fs.readFileSync('src/miniapp/fleet-v14.html','utf8')),
        'blocked count');
      check('the pipeline grid has eight columns for eight stages',
        /repeat\(8,\s*minmax\(0,\s*1fr\)\)/.test(fs.readFileSync('src/miniapp/fleet-v14.html','utf8')),
        'grid columns');
      check('dispatcher summary fallback normalizes to eight v14 stages',
        /combineSummary\(\['awaiting', 'needs_frontier_review'\]\)/.test(fs.readFileSync('src/miniapp/fleet-v14.html','utf8'))
          && /id:\s*'blocked'/.test(fs.readFileSync('src/miniapp/fleet-v14.html','utf8')),
        'summary fallback');
      const zeroPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await zeroPage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await zeroPage.goto(`${base}/fleet/v14?zero=1`);
      await zeroPage.waitForFunction(() => document.querySelectorAll('#pipeStages .stage').length >= 8);
      const zeroBlocked = await zeroPage.evaluate(() => {
        const stages = Array.from(document.querySelectorAll('#pipeStages .stage'));
        const blocked = stages.find((s) => s.getAttribute('data-stage') === 'blocked');
        return {
          ok: stages.length === 8 && !!blocked && blocked.querySelector('.n')?.textContent === '0',
          stages: stages.length,
          blocked: blocked ? blocked.querySelector('.n')?.textContent : null,
        };
      });
      await zeroPage.close();
      check('zero pipeline blocked count adds an eighth zero stage', zeroBlocked.ok,
        JSON.stringify(zeroBlocked));
      check('hero count equals needs_you length', values.hero === '3', values.hero);
      check('hero chips break down by group (Reviews 1, Decisions 1, Provide 1)',
        /Reviews\s*1/.test(values.chips) && /Decisions\s*1/.test(values.chips) && /Provide\s*1/.test(values.chips),
        values.chips);
      // #1555 M10: the tip names the item and the action in words — never the
      // raw marker (the owner asked for words, not FRONTIER-REVIEW).
      check('hero tip names the highest-impact item in words (no raw marker)',
        values.tip.includes('#1641') && /Approve|review/i.test(values.tip)
        && !values.tip.includes('FRONTIER-REVIEW'), values.tip);
      check('pipeline renders all 8 stages with the fixture counts',
        values.stages.length === 8
        && values.stages.find((s) => s.id === 'ready')?.n === '2'
        && values.stages.find((s) => s.id === 'doing')?.n === '1'
        && values.stages.find((s) => s.id === 'blocked')?.n === '2'
        && values.stages.find((s) => s.id === 'done')?.n === '7',
        JSON.stringify(values.stages.map((s) => [s.id, s.n])));
      check('stage pills carry the real hold codes',
        values.stages.find((s) => s.id === 'ready')?.pills.includes('NEXT_IN_LINE')
        && values.stages.find((s) => s.id === 'ready')?.pills.includes('STALE_SESSION'));
      check('moves come from pipeline.moves',
        values.moves.includes('+3 PRs merged today') && values.moves.includes('5 PRs landed in 24h'), values.moves);
      check('excluded drawer shows the not-work count',
        values.excluded.includes('+40 not work'), values.excluded);
      check('machines render one card per host',
        values.machines.join(',') === 'vps2,mac', values.machines.join(','));
      check('agents title carries the real count', values.agentsTitle === 'Agents & Allowance · 3 active', values.agentsTitle);
      check('agents list shows building and working-no-ticket rows',
        values.agents.includes('Building') && values.agents.includes('Working, no ticket'),
        values.agents.slice(0, 200));
      check('agents legend counts usable and unusable',
        /Available\s*1/.test(values.agents) && /Empty \/ stopped\s*1/.test(values.agents),
        values.agents.slice(0, 300));
      await page.close();

      // --- 320px: no horizontal scroll ---
      const narrow = await browser.newPage({ viewport: { width: 320, height: 700 } });
      await narrow.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await narrow.goto(`${base}/fleet/v14`);
      await narrow.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');
      const at320 = await narrow.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
      }));
      check('320px: no horizontal scroll', at320.scrollW <= at320.innerW,
        `${at320.scrollW} > ${at320.innerW}`);
      await narrow.close();

      // --- shell burger: framed opens the drawer, top-level returns to shell ---
      const framed = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await framed.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await framed.goto(`${base}/frame`);
      const fleetFrame = framed.frames().find((f) => f.url().includes('/fleet/v14'));
      await fleetFrame.waitForSelector('#shell-burger');
      await fleetFrame.click('#shell-burger');
      await framed.waitForFunction(() => window.__menu && window.__menu.type === 'shell:menu');
      const framedMenu = await framed.evaluate(() => window.__menu);
      check('framed v14 burger posts shell:menu to open the shell drawer',
        framedMenu.type === 'shell:menu', JSON.stringify(framedMenu));
      await framed.close();

      const top = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await top.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await top.goto(`${base}/fleet/v14?token=test-token`);
      await top.click('#shell-burger');
      await top.waitForURL(/\/app\/app\?token=test-token&tab=fleet$/);
      check('top-level browser burger returns to the shell fleet tab',
        new URL(top.url()).pathname === '/app/app'
        && new URL(top.url()).searchParams.get('tab') === 'fleet',
        top.url());
      await top.close();

      const loggedOut = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await loggedOut.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await loggedOut.goto(`${base}/fleet/v14`);
      await loggedOut.click('#shell-burger');
      await loggedOut.waitForURL(/\/app\/login\?tab=fleet$/);
      check('top-level burger without a session returns to login on the fleet tab',
        new URL(loggedOut.url()).pathname === '/app/login'
        && new URL(loggedOut.url()).searchParams.get('tab') === 'fleet',
        loggedOut.url());
      await loggedOut.close();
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
