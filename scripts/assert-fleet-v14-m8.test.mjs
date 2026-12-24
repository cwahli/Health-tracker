// #1555 M8 — accessibility, parity and cutover.
//
// Contract:
//   * WCAG 2.2 AA: axe reports 0 serious/critical violations; no text under
//     13px; every interactive target at least 44x44px.
//   * screenshots at 390, 768, 1024 and 1440, light and dark.
//   * cutover: /fleet/app now serves the v14 page (the old 7-tab view is
//     retired from the gateway).
//   * parity: the page's counts match the unified document (one timestamp).
//
// Run: node scripts/assert-fleet-v14-m8.test.mjs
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

const PAGE = path.join(process.cwd(), 'src', 'miniapp', 'fleet-v14.html');
const html = fs.readFileSync(PAGE, 'utf8');

// ---- static: the 13px floor and the 44px target floor --------------------
const fontSizes = [...html.matchAll(/font-size:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
check('no font-size below the 13px floor in the stylesheet',
  fontSizes.length > 0 && fontSizes.every((n) => n >= 13),
  JSON.stringify(fontSizes.filter((n) => n < 13)));
check('the hero chip buttons carry a 44px minimum target',
  /button\.chip-btn\s*\{[^}]*min-height:\s*44px/.test(html));
check('the Watched hero chip is present',
  html.includes('data-watched="1"') && html.includes('Watched <b>'));
check('watched agent and ticket rows carry state/reminder tags',
  html.includes('class="watched-tag"') || html.includes('function watchTag'));
check('the settings label names Watched agents refresh rate',
  html.includes('Watched agents refresh rate'));
check('the header supports checking and just-checked countdown states',
  html.includes('Checking…') && html.includes('Just checked · next check') && html.includes('setInterval(function ()'));
check('the icon buttons carry a 44px minimum target',
  /\.icon-btn\s*\{[^}]*min-height:\s*44px/.test(html));

// ---- cutover: /fleet/app serves the v14 page -----------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-m8-'));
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
// #1555 M10: the two cutover assertions moved to
// scripts/assert-fleet-v14-cutover.test.mjs. They are red until the owner
// posts OWNER-APPROVED fleet-dashboard-v14 live and #932's revert is undone:
// /fleet/app still serves the old 7-tab view by design. Skipped here with
// that reason so this suite is green before the cutover.
const v14 = get('/fleet/v14');
check('/fleet/v14 still serves the v14 page', v14.statusCode === 200 && v14.body.includes('id="heroCard"'));

// ---- browser: axe, targets, screenshots, parity --------------------------
const FIXTURE = {
  schema: 'fleet-snapshot/v1', generated_at: '2026-12-21T19:00:00Z', ageSec: 5, stale: false,
  refreshIntervalSec: 45,
  watches: [
    { id: 'watch-453', target: { host: 'vps2', tool: 'opencode', sessionId: 'ses_a', ticket: '453' }, state: 'busy', remindersUsed: 1, reminderLimit: 3 },
    { id: 'watch-1383', target: { host: 'vps2', tool: 'pi', ticket: '1383' }, state: 'waiting_completion', remindersUsed: 2, reminderLimit: 3 }],
  pipeline: {
    stages: [
      { id: 'intake', count: 0, items: [] },
      { id: 'ready', count: 2, items: [{ number: 425, title: 'API-built pages', hold: 'NEXT_IN_LINE' }, { number: 678, title: 'Prioritize urgent', hold: 'STALE_SESSION' }] },
      { id: 'doing', count: 1, items: [{ number: 453, title: 'Shared header' }] },
      { id: 'review', count: 0, items: [] }, { id: 'landing', count: 0, items: [] },
      { id: 'verify', count: 0, items: [] }, { id: 'done', count: 7, items: [] }],
    counts: { ready: 2, 'in-progress': 1, done: 7, 'not-work': 40 },
    moves: { merged_today: 3, done_24h: 5 },
    excluded: { not_work: 40, types: ['Trackers', 'Status & digests', 'Owner queue', 'Batches', 'Lanes', 'Contracts'] },
    ready_by_hold: { NEXT_IN_LINE: 1, STALE_SESSION: 1 },
  },
  needs_you: [
    { group: 'frontier_reviews', number: 1641, title: 'G7 require pass', marker: 'FRONTIER-REVIEW' },
    { group: 'decisions', number: 1594, title: 'G8 capacity', marker: 'OWNER-DECIDED' },
    { group: 'provide', number: 1383, title: 'restore', marker: 'RESTORE-OK' }],
  blocked_causes: [], awaiting_unset: [],
  agents: [
    { number: 453, title: 'Shared header', session: 'ses_a', model: 'm1', host: 'vps2', usable: true, working_no_ticket: false },
    { number: 1389, title: 'Routing', session: 'pi:0.0', model: 'm2', host: 'vps2', usable: false, working_no_ticket: false }],
  machines: [
    { host: 'vps2', cpu: 8, load1: 2.0, mem_total_mb: 8192, mem_available_mb: 4096, swap_used_mb: 0, disk_free_gb: 107, slots: { used: 1, limit: 4 } },
    { host: 'mac', cpu: 8, load1: 3.78, mem_total_mb: 8192, mem_available_mb: 1246, swap_used_mb: 0, disk_free_gb: 25.2, slots: null }],
  scorecard: { measured: false },
  heals: [
    { id: 'card-format', state: 'heal', title: 'Card headings', doing: 'agent repair', ids: [1502], at: '2026-12-21T17:00:00Z', needs_you: [] },
    { id: 'label-clash', state: 'cant', title: 'Label clash', why: 'two status labels', you: 'owner decides', ids: [1501], at: '2026-12-21T17:00:00Z', needs_you: [{ number: 1501, group: 'decisions', marker: 'OWNER-DECIDED' }] }],
  projects: [
    { slug: 'foundation', name: 'Foundation', paused: false, status: 'blocked', blocked: 1, needs_you: 0, dod: { done: 1, total: 4, items: [] }, earliest_due: '2026-12-22T12:00:00Z' },
    { slug: 'fleet', name: 'Fleet', paused: false, status: 'pending', blocked: 0, needs_you: 1, dod: null, earliest_due: '' }],
  unlabelled: [{ number: 1383, title: 'restore', status: 'blocked', hold: '' }],
  error_log: [{ at: '2026-12-21T18:01:50Z', host: 'vps2', source: 'allowance-manager', severity: 'warning', code: 'ALLOWANCE_UNAVAILABLE', message: 'opencode/x billing-dead' }],
  allowance: { models: {} }, capacity: null,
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
    const http = await import('node:http');
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/fleet/v14' || u.pathname === '/fleet/app' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/fleet/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, unified: FIXTURE, generatedAt: '2026-12-21T19:00:00Z' }));
      }
      if (u.pathname === '/fleet/api/events') { res.writeHead(204); return res.end(); }
      res.writeHead(204);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const shotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-v14-m8', 'evidence');
    fs.mkdirSync(shotDir, { recursive: true });

    // axe source: read from a local axe-core if present, else skip the axe check.
    let axeSource = '';
    try {
      const axeMod = await import('axe-core');
      axeSource = axeMod.default?.source || axeMod.source || '';
    } catch { axeSource = ''; }

    try {
      // --- screenshots at 390, 768, 1024, 1440 in light and dark ---
      for (const width of [390, 768, 1024, 1440]) {
        for (const scheme of ['light', 'dark']) {
          const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: scheme });
          const errors = [];
          page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
          page.on('pageerror', (e) => errors.push(String(e)));
          await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
          await page.goto(`${base}/fleet/v14`);
          await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');
          const watchDom = await page.evaluate(() => {
            const chip = [...document.querySelectorAll('[data-watched]')].map((el) => el.textContent.trim()).join('|');
            const agentTags = document.getElementById('agentsBody')?.textContent || '';
            const ticketTags = document.getElementById('projBody')?.textContent || '';
            return { chip, agentTags: /Watched/.test(agentTags), ticketTags: /Watched/.test(ticketTags) };
          });
          check(`${width} ${scheme}: Watched chip and tags render`,
            /Watched/.test(watchDom.chip) && /2/.test(watchDom.chip) && watchDom.agentTags && watchDom.ticketTags,
            JSON.stringify(watchDom));
          const scroll = await page.evaluate(() => ({ w: document.documentElement.scrollWidth, i: window.innerWidth }));
          check(`${width} ${scheme}: no horizontal scroll`, scroll.w <= scroll.i, `${scroll.w} > ${scroll.i}`);
          check(`${width} ${scheme}: no console errors`, errors.length === 0, errors.join(' | '));
          await page.screenshot({ path: path.join(shotDir, `v14-${width}-${scheme}.png`), fullPage: true });
          await page.close();
        }
      }

      // --- 1-second header countdown and settings refresh control ---
      const countdownPage = await browser.newPage({ viewport: { width: 390, height: 900 } });
      await countdownPage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await countdownPage.goto(`${base}/fleet/v14`);
      await countdownPage.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');
      await countdownPage.waitForTimeout(3200);
      const before = await countdownPage.textContent('#freshness');
      await countdownPage.waitForTimeout(1100);
      const after = await countdownPage.textContent('#freshness');
      check('the header countdown advances every second',
        /next check 44s|next check 43s|next check 45s/.test(before || '')
        && /next check 44s|next check 43s|next check 42s/.test(after || '')
        && before !== after,
        `${before} -> ${after}`);
      await countdownPage.click('#btn-settings');
      const refreshDom = await countdownPage.evaluate(() => ({
        label: document.querySelector('#dr-body [for="set-refresh"]')?.textContent || '',
        value: document.querySelector('#dr-body #set-refresh')?.value || ''
      }));
      check('the settings drawer exposes Watched agents refresh rate',
        /Watched agents refresh rate/.test(refreshDom.label) && refreshDom.value === '45',
        JSON.stringify(refreshDom));
      await countdownPage.close();

      // --- axe + targets + text floor at 390 and 1440 ---
      for (const width of [390, 1440]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
        await page.goto(`${base}/fleet/v14`);
        await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');

        if (axeSource) {
          await page.addScriptTag({ content: axeSource });
          const violations = await page.evaluate(async () => {
            const r = await window.axe.run(document, { resultTypes: ['violations'] });
            return r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length }));
          });
          const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
          check(`${width}: axe reports 0 serious/critical violations`, serious.length === 0, JSON.stringify(serious));
          check(`${width}: axe reports 0 violations at all`, violations.length === 0, JSON.stringify(violations));
        } else {
          console.log('  SKIP  axe-core is not installed (axe check skipped)');
        }

        const tiny = await page.evaluate(() => {
          const out = [];
          document.querySelectorAll('*').forEach((el) => {
            const fs = parseFloat(getComputedStyle(el).fontSize);
            if (fs < 13 && el.textContent && el.textContent.trim()) out.push({ tag: el.tagName, cls: el.className, fs });
          });
          return out.slice(0, 10);
        });
        check(`${width}: no rendered text under 13px`, tiny.length === 0, JSON.stringify(tiny));

        const small = await page.evaluate(() => {
          const out = [];
          document.querySelectorAll('button, a, [role="button"], input, select').forEach((el) => {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return;
            if (r.height < 44 || r.width < 44) out.push({ tag: el.tagName, id: el.id, cls: el.className, w: Math.round(r.width), h: Math.round(r.height) });
          });
          return out;
        });
        check(`${width}: every interactive target is at least 44x44`, small.length === 0, JSON.stringify(small));
        await page.close();
      }

      // --- parity: the page's counts equal the unified document ---
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');
      const parity = await page.evaluate(() => ({
        hero: document.getElementById('heroCount').textContent,
        agentsTitle: document.getElementById('agentsTitle').textContent,
        machines: document.querySelectorAll('#machBody .mach').length,
        projects: document.querySelectorAll('#projBody .proj').length,
        unlabelled: document.querySelectorAll('#projBody .unl .agent-row').length,
        errRows: document.querySelectorAll('#healBody .err-row').length,
      }));
      check('parity: hero count == needs_you length (3)', parity.hero === '3', parity.hero);
      check('parity: agents title count == agents length (2)', parity.agentsTitle === 'Agents · 2', parity.agentsTitle);
      check('parity: machine cards == machines length (2)', parity.machines === 2, String(parity.machines));
      check('parity: project rows == projects length (2)', parity.projects === 2, String(parity.projects));
      check('parity: unlabelled rows == unlabelled length (1)', parity.unlabelled === 1, String(parity.unlabelled));
      check('parity: error-log rows == error_log length (1)', parity.errRows === 1, String(parity.errRows));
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
