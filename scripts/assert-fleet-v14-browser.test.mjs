// Fleet v14 Browser chip + drawer (unified `browser` block, fleet-browser/v1 usage cards).
//
// Contract:
//   * hero has a Browser chip whose count comes from unified.browser.counts.total (or items.length)
//   * clicking it opens a cards drawer with Playwright / Chromium / Queued and
//     In use / Idle / Orphan summary + one card per item with a usage badge
//   * values come from the unified document (no hard-coded numbers in the page)
//
// Run: node scripts/assert-fleet-v14-browser.test.mjs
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

check('hero renders a Browser chip from unified.browser',
  html.includes('data-browser="1"') && html.includes('Browser <b>') && html.includes('browserCount(u)'));
check('browser count reads counts.total or items.length (no hard-coded count)',
  html.includes('counts.total') && html.includes('browserItems(u)') && !/data-browser="1"[^>]*>\s*Browser\s*<b>\s*\d+/.test(html));
check('browserView reads unified.browser Playwright/Chromium sections',
  html.includes('function browserView()') && html.includes("it.kind === 'playwright'") &&
  html.includes("it.kind === 'chromium'") && html.includes('Chromium slots ') &&
  html.includes('Desktop Chrome '));
check('browser drawer has usage badges + cards (in use / idle / orphan / queued)',
  html.includes('function browserCardHtml(it)') && html.includes('var BROWSER_USAGE =') &&
  html.includes("in_use: { cls: 'in-use', label: 'In use' }") &&
  html.includes(".br-badge.in-use") && html.includes('.br-badge.idle') &&
  html.includes('.br-badge.orphan') && html.includes('.br-badge.queued') &&
  html.includes('data-usage="'));
check('clicking the Browser chip opens browserView in the drawer',
  html.includes("closest('[data-browser]')") && html.includes('drOpen(browserView(), browserBtn)'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-browser-'));
const env = {
  FLEET_TEST_AUTH: '1',
  FLEET_SNAPSHOT_CACHE_PATH: path.join(tmp, 'snap.json'),
  FLEET_UNIFIED_CACHE_PATH: path.join(tmp, 'unified.json'),
};
const handle = createGateway({ env, log: () => {} });
const res = {
  statusCode: 0, headers: null, body: '',
  writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
  write(chunk) { res.body += String(chunk); },
  end(body) { if (body !== undefined) res.body += String(body); },
};
handle({ method: 'GET', url: '/fleet/v14', headers: {}, on() {} }, res);
check('gateway serves /fleet/v14 with the Browser chip',
  res.statusCode === 200 && res.body.includes('data-browser="1"'));

const FIXTURE = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2026-12-28T15:20:00Z',
  ageSec: 5,
  stale: false,
  pipeline: {
    stages: [
      { id: 'intake', count: 0, items: [] },
      { id: 'ready', count: 1, items: [{ number: 425, title: 'API-built pages', hold: 'NEXT_IN_LINE' }] },
      { id: 'doing', count: 1, items: [{ number: 453, title: 'Shared header' }] },
      { id: 'review', count: 0, items: [] }, { id: 'landing', count: 0, items: [] },
      { id: 'verify', count: 0, items: [] }, { id: 'done', count: 7, items: [] },
    ],
    counts: { ready: 1, 'in-progress': 1, done: 7, 'not-work': 0 },
    moves: { merged_today: 0, done_24h: 0 },
    excluded: { not_work: 0, types: ['Trackers', 'Status & digests'] },
    ready_by_hold: { NEXT_IN_LINE: 1 },
  },
  needs_you: [
    { group: 'decisions', number: 1594, title: 'G8 capacity', marker: 'OWNER-DECIDED' },
  ],
  blocked_causes: [], awaiting_unset: [],
  agents: [
    { number: 453, title: 'Shared header', session: 'ses_a', model: 'm1', host: 'mac',
      state: 'in-progress', usable: true, working_no_ticket: false },
  ],
  machines: [
    { host: 'dell', name: 'Dell (dell-worker)', cpu: 20, load1: 0.3, load15: 0.4,
      mem_total_mb: 31005, mem_available_mb: 27000, swap_used_mb: 0, disk_free_gb: 414,
      disk_pct: 6, slots: null },
  ],
  cron: { schema: 'fleet-cron/v1', jobs: [], history: [], enabled_count: 0 },
  watches: [],
  heals: [], projects: [], unlabelled: [], error_log: [],
  allowance: { models: {} }, capacity: null, scorecard: { measured: false },
  browser: {
    schema: 'fleet-browser/v1',
    generated_at: '2026-12-28T15:20:00Z',
    host: 'dell-worker',
    counts: { playwright: 1, chromium: 1, queued: 1, total: 3, in_use: 1, idle: 1, orphan: 0 },
    playwright: {
      service: 'active', port: 8931, server_pid: 114328, clients: 4,
      headless_browsers: 1, cpu_pct: 0.1,
      agents: [{ tool: 'opencode', session: 'ses_a', title: 'dev-mcp battery and log trail', brief: 'battery trail' }],
    },
    chromium: {
      slots: { name: 'chromium', used: 0, limit: 2 },
      desktop: { running: true, cdp_port: 9222, pages: 1, cdp_clients: 1, cpu_pct: 8.3 },
      holders: [], jobs: [],
      processes: { desktop: 1, other: 0, headless_playwright: 1 },
    },
    items: [
      { id: 'chromium-desktop:tab', kind: 'chromium', engine: 'chromium', subtype: 'desktop',
        state: 'running', visible: true, usage: 'in_use', usage_label: 'In use',
        usage_detail: 'CDP client attached · CPU 8.3% over 30s',
        agent: 'Desktop Chrome (CDP 9222)', what: 'Targus cooling stand — leboncoin',
        url: 'https://www.leboncoin.fr/ad/accessoires_informatique/2906638844', host: 'dell' },
      { id: 'playwright-engine:101', kind: 'playwright', engine: 'playwright', subtype: 'headless-engine',
        state: 'running', visible: false, usage: 'idle', usage_label: 'Idle',
        usage_detail: 'alive 34m · 4 MCP client sockets · CPU 0.1% over 30s · connected, no browser activity in last sample',
        agent: 'Playwright MCP headless engine', what: 'Playwright MCP headless Chrome',
        host: 'dell', clients: 4, cpu_pct: 0.1, age_sec: 2040 },
      { id: 'chromium-job:qa-2', kind: 'chromium', engine: 'chromium', subtype: 'qa-job',
        state: 'queued', visible: false, usage: 'queued', usage_label: 'Queued',
        usage_detail: 'waiting for the Chromium fast slot · queue #1',
        agent: 'OpenCode · QA session', tier: 'fast', url: 'https://example.test/queued',
        queue_position: 1, host: 'dell' },
    ],
  },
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
    const state = { ok: true, unified: FIXTURE, generatedAt: '2026-12-28T15:20:00Z' };
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/fleet/v14' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/fleet/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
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
    const shotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-v14-browser', 'evidence');
    fs.mkdirSync(shotDir, { recursive: true });

    try {
      for (const scheme of ['light', 'dark']) {
        for (const width of [390, 1440]) {
          const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: scheme });
          const errors = [];
          page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
          page.on('pageerror', (e) => errors.push(String(e)));
          await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
          await page.goto(`${base}/fleet/v14`);
          await page.waitForFunction(() => document.querySelector('#heroChips [data-browser]'));
          const chip = await page.evaluate(() => ({
            text: document.querySelector('#heroChips [data-browser]').textContent.trim(),
            zero: document.querySelector('#heroChips [data-browser]').classList.contains('zero'),
          }));
          if (scheme === 'dark' && width === 390) {
            check('Browser chip shows 3 (from browser.counts.total)', chip.text === 'Browser 3', chip.text);
            check('Browser chip is not zero-styled with activity', chip.zero === false);
          }
          await page.click('#heroChips [data-browser]');
          await page.waitForFunction(() => !document.getElementById('dr').hidden);
          const view = await page.evaluate(() => ({
            title: document.getElementById('dr-title').textContent,
            body: document.getElementById('dr-body').innerText.replace(/\s+/g, ' ').trim(),
            cards: [...document.querySelectorAll('#dr-body .br-card')].map((e) => ({
              usage: e.getAttribute('data-usage'),
              text: e.innerText.replace(/\s+/g, ' ').trim(),
            })),
            badges: [...document.querySelectorAll('#dr-body .br-badge')].map((e) => e.textContent.trim()),
          }));
          if (scheme === 'dark' && width === 390) {
            check('drawer title is Browser · 3', view.title === 'Browser · 3', view.title);
            check('summary pills show Playwright 1, Chromium 1, Queued 1',
              view.body.includes('Playwright 1') && view.body.includes('Chromium 1') && view.body.includes('Queued 1'), view.body.slice(0, 220));
            check('usage summary shows In use 1 · Idle 1 · Orphan 0',
              view.badges.includes('In use') && view.badges.includes('Idle') && view.badges.includes('Orphan') &&
              view.body.includes('In use 1') && view.body.includes('Idle 1') && view.body.includes('Orphan 0'));
            check('strip lists MCP sockets/engines/slots/desktop',
              view.body.includes('MCP active :8931') && view.body.includes('4 client sockets') &&
              view.body.includes('1 headless engine') && view.body.includes('Chromium slots 0/2') &&
              view.body.includes('Desktop Chrome up · 1 tab'));
            check('busy agent sessions line names the active session',
              view.body.includes('Busy agent sessions: dev-mcp battery and log trail'));
            check('drawer renders one card per browser item', view.cards.length === 3, String(view.cards.length));
            const desk = view.cards.find((c) => c.usage === 'in-use') || {};
            check('desktop card is In use with visible-desktop label and URL',
              desk.text.includes('Chromium') && desk.text.includes('In use') &&
              desk.text.includes('Visible desktop Chrome') && desk.text.includes('Targus cooling stand — leboncoin') &&
              desk.text.includes('Desktop Chrome (CDP 9222)') &&
              desk.text.includes('https://www.leboncoin.fr/ad/accessoires_informatique/2906638844'), desk.text || '');
            const pw = view.cards.find((c) => c.usage === 'idle') || {};
            check('Playwright card is Idle + headless/not-on-desktop with reasons',
              pw.text.includes('Playwright') && pw.text.includes('Idle') &&
              pw.text.includes('Headless · not on VNC desktop') &&
              pw.text.includes('Playwright MCP headless Chrome') &&
              pw.text.includes('4 MCP client sockets') && pw.text.includes('CPU 0.1% over 30s'), pw.text || '');
            const qa = view.cards.find((c) => c.usage === 'queued') || {};
            check('queued QA card shows Queued · fast tier · queue #1',
              qa.text.includes('Queued') && qa.text.includes('QA job · fast tier · queue #1') &&
              qa.text.includes('OpenCode · QA session') &&
              qa.text.includes('https://example.test/queued'), qa.text || '');
            check('no page error on the Browser drawer', errors.length === 0, errors.join(' | '));
          }
          await page.screenshot({ path: path.join(shotDir, `browser-drawer-${width}-${scheme}.png`), fullPage: true });
          await page.close();
        }
      }
    } finally {
      await browser.close();
      server.close();
    }
  }
}

if (failed) {
  console.error(`\n${passed} passed, ${failed} failed`);
  process.exit(1);
}
console.log(`\n${passed} passed, ${failed} failed`);
