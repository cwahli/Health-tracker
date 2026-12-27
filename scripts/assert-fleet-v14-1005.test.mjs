// #1005 — Fleet v14 UI & snapshot-merge fixes.
//
// Covers all six verified defects:
//   1. Cron drawer category groups, filter pills and visible Delete for user jobs.
//   2. Empty yellow "Start Here" bar hidden at 0 need you.
//   3. Landing shows active projects only; idle/paused behind one drawer row.
//   4. renderAgents() renders agent_pool summary when agents[] is empty.
//   5. visibilitychange/pageshow/focus resume the clock + no-store fetch + SSE;
//      401/offline show a non-green dot even with cached state.unified.
//   6. Mac-only partial snapshots never clobber VPS2's 4-machine unified doc.
//
// Run: node scripts/assert-fleet-v14-1005.test.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  createGateway, isMacOnlyUnified, hasVps2Authority, mergeMacPartialUnified,
} from './tui-gateway.mjs';
import { resetFleetState } from './lib/fleet-status.mjs';
import {
  pushSnapshot, isMacOnlyUnified as pusherIsMacOnly, setMacStandDownUntil,
} from './fleet-snapshot-push.mjs';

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

// ---- 1-5: static wiring ----------------------------------------------------
check('global [hidden] and explicit .start-here[hidden] hide the yellow bar',
  html.includes('[hidden] { display: none !important; }')
  && html.includes('.start-here[hidden] { display: none !important; }')
  && html.includes('class="tip start-here"'));
check('Cron has category groups, four filter pills and visible Delete',
  html.includes('CRON_CATEGORIES')
  && html.includes("['active', 'Active']") && html.includes("['paused', 'Paused']")
  && html.includes("['os', 'OS / System']") && html.includes("['all', 'All']")
  && html.includes('class="cron-btn cron-delete"')
  && html.includes("scope === 'user' ? '<button"));
check('idle/paused projects sit behind a compact drawer row',
  html.includes('data-dormant-projects="1"')
  && html.includes('Idle &amp; paused projects')
  && html.includes('function dormantProjectsView'));
check('renderAgents() renders agent_pool summary and full pool drawer',
  html.includes('data-agent-pool="1"') && html.includes('function agentPoolView')
  && html.includes('Agent pool'));
check('visibilitychange/pageshow/focus resume the 1s tick, no-store fetch and SSE',
  html.includes("document.addEventListener('visibilitychange'")
  && html.includes("window.addEventListener('pageshow', resumeLive)")
  && html.includes("window.addEventListener('focus', resumeLive)")
  && html.includes('setInterval(function () { clockTick(); }, 1000)')
  && html.includes("cache: 'no-store'") && html.includes('connectSse()'));

let chromium = null;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.log('  SKIP  playwright is not installed (DOM checks skipped)');
}

const FIXTURE = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2026-12-25T20:08:00Z',
  ageSec: 4,
  stale: false,
  refreshIntervalSec: 30,
  needs_you: [],
  blocked_causes: [],
  awaiting_unset: [],
  agents: [],
  agent_pool: Array.from({ length: 30 }, (_, i) => ({
    tool: i % 2 ? 'opencode' : 'claude',
    loc: 'vps2',
    model: i < 12 ? 'anthropic/claude-sonnet' : 'openai/gpt',
    available: i < 12,
    out_of_quota: i >= 24,
    status: i < 12 ? 'idle' : 'busy',
    source: 'allowance',
  })),
  machines: ['vps2', 'vps3', 'vps4', 'mac'].map((host) => ({
    host, cpu: 8, load1: 1.5, mem_total_mb: 8192, mem_available_mb: 4096,
    swap_used_mb: 0, swap_total_mb: 1024, disk_pct: 42,
  })),
  pipeline: { stages: [], counts: {}, moves: { merged_today: 2, done_24h: 3 }, excluded: { not_work: 0, types: [] } },
  cron: {
    schema: 'fleet-cron/v1',
    generated_at: '2026-12-25T20:08:00Z',
    source_machine: 'vps2',
    authoritative_machines: ['vps2', 'vps3', 'vps4', 'mac'],
    jobs: [
      { id: 'digest.timer', name: 'digest.timer', machine: 'vps2', category: 'fleet',
        scope: 'user', enabled: true, paused: false, changeable: true, frequency: 'every 5m',
        frequency_s: 300, min_interval_s: 60, max_interval_s: 600, description: 'Fleet digest' },
      { id: 'co.health-tracker.fleet-snapshot', name: 'co.health-tracker.fleet-snapshot',
        machine: 'mac', category: 'app', scope: 'user', enabled: true, paused: false,
        changeable: false, frequency: 'every 30s', frequency_s: 30, description: 'Local app job' },
      { id: 'orphan-old.timer', name: 'orphan-old.timer', machine: 'vps4', category: 'fleet',
        scope: 'user', enabled: false, paused: true, changeable: false,
        frequency: 'every 1h', frequency_s: 3600, description: 'Non-allowlisted orphan' },
      { id: 'fstrim.timer', name: 'fstrim.timer', machine: 'vps4', category: 'system',
        scope: 'system', enabled: true, paused: false, changeable: false,
        frequency: 'every 1d', frequency_s: 86400, description: 'OS trim' },
    ],
    history: [],
  },
  watches: [{ id: 'watch-453', target: { ticket: '453' }, state: 'watching', remindersUsed: 0, reminderLimit: 3 }],
  heals: [],
  error_log: [],
  projects: [
    { slug: 'fleet', name: 'Fleet', status: 'working', paused: false, dod: null, needs_you: 0, blocked: 0 },
    { slug: 'fr-tv', name: 'FR TV', status: 'idle', paused: true, dod: null, needs_you: 0, blocked: 0 },
  ],
  unlabelled: [],
  allowance: { models: {} },
  capacity: null,
  scorecard: { measured: false },
};

if (chromium) {
  let browser;
  try {
    browser = await chromium.launch();
  } catch {
    console.log('  SKIP  chromium is not installed (DOM checks skipped)');
    browser = null;
  }
  if (browser) {
    const state = { ok: true, unified: FIXTURE, generatedAt: '2026-12-25T20:08:00Z' };
    let stateMode = 'ok';
    const stateRequests = [];
    const eventRequests = [];
    const posted = [];
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/fleet/v14' || u.pathname === '/fleet/app' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/fleet/api/state') {
        stateRequests.push(u.search || '');
        if (stateMode === '401') {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'session expired' }));
        }
        if (stateMode === '500') {
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'offline' }));
        }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(state));
      }
      if (u.pathname === '/fleet/api/events') {
        eventRequests.push(u.search || '');
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        return res.end(': ok\n\n');
      }
      if (u.pathname === '/fleet/api/settings' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          posted.push(JSON.parse(body || '{}'));
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      if (u.pathname === '/web/token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ token: 'test-token' }));
      }
      res.writeHead(204);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const shotDir = path.join(process.cwd(), 'docs', 'evidence', 'fleet-v14-1005');
    fs.mkdirSync(shotDir, { recursive: true });

    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('console', (m) => {
        if (m.type() === 'error' && !/EventSource|401 \(Unauthorized\)/.test(m.text())) errors.push(m.text());
      });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.addInitScript(() => {
        window.__fetchCalls = [];
        window.__sseCalls = 0;
        const orig = window.fetch;
        window.fetch = function (url, init) {
          window.__fetchCalls.push({ url: String(url), cache: init && init.cache });
          return orig.apply(this, arguments);
        };
        const OrigES = window.EventSource;
        window.EventSource = function (...args) {
          window.__sseCalls++;
          return new OrigES(...args);
        };
      });
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '0');

      // 2. Empty yellow Start Here bar is display:none at 0 need you.
      const tip = await page.evaluate(() => {
        const el = document.getElementById('heroTip');
        return { hidden: el.hidden, display: getComputedStyle(el).display, text: el.textContent };
      });
      check('0 need you hides the yellow Start Here bar (computed display: none)',
        tip.hidden === true && tip.display === 'none' && !tip.text.includes('Start here'),
        JSON.stringify(tip));

      // 3. Active projects only on the landing page; dormant projects in drawer.
      const landing = await page.evaluate(() => ({
        slugs: [...document.querySelectorAll('#projBody .proj[data-slug]')].map((e) => e.getAttribute('data-slug')),
        dormant: document.querySelector('#projBody [data-dormant-projects]')?.textContent || '',
      }));
      check('landing renders only the active project and one dormant row',
        landing.slugs.join(',') === 'fleet' && landing.dormant.includes('Idle & paused projects · 1')
        && landing.dormant.includes('›'), JSON.stringify(landing));
      await page.click('#projBody [data-dormant-projects]');
      const dormantDrawer = await page.evaluate(() => ({
        title: document.getElementById('dr-title').textContent,
        rows: [...document.querySelectorAll('#dr-body .dr-item')].map((e) => e.textContent),
      }));
      check('the dormant row opens the drawer listing idle & paused projects',
        dormantDrawer.title.includes('Idle & paused projects · 1')
        && dormantDrawer.rows.join(' ').includes('FR TV')
        && dormantDrawer.rows.join(' ').includes('paused'), JSON.stringify(dormantDrawer));
      await page.keyboard.press('Escape');

      // 4. Agents: empty agents[] with populated agent_pool.
      const agents = await page.evaluate(() => ({
        text: document.getElementById('agentsBody').textContent,
        btn: document.getElementById('agentsAll').textContent,
        hidden: document.getElementById('agentsAll').hidden,
      }));
      check('empty agents[] with agent_pool renders availability/quota summary (not "No agents reported yet")',
        agents.text.includes('Agent pool · 30 models · 12 available · 6 out of quota')
        && !agents.text.includes('No agents reported yet')
        && agents.btn === 'Pool 30' && agents.hidden === false, JSON.stringify(agents));
      await page.click('#agentsBody [data-agent-pool]');
      const poolDrawer = await page.evaluate(() => ({
        title: document.getElementById('dr-title').textContent,
        rows: document.querySelectorAll('#dr-body .dr-item').length,
      }));
      check('the pool summary opens the full agent pool drawer',
        poolDrawer.title === 'Agent pool · 30' && poolDrawer.rows === 30, JSON.stringify(poolDrawer));
      await page.keyboard.press('Escape');

      // 1. Cron drawer: category groups, collapsed system, filter pills, visible Delete.
      await page.click('#heroChips [data-cron]');
      const cron0 = await page.evaluate(() => ({
        groups: [...document.querySelectorAll('#dr-body [data-cron-category]')].map((e) => ({
          cat: e.getAttribute('data-cron-category'),
          open: e.open === true || e.tagName === 'SECTION',
          title: (e.querySelector('h3, summary') || {}).textContent || '',
        })),
        pills: [...document.querySelectorAll('#dr-body [data-cron-filter]')].map((e) => e.textContent),
        activePill: document.querySelector('#dr-body [data-cron-filter][aria-pressed="true"]')?.getAttribute('data-cron-filter'),
        deleteOrphan: [...document.querySelectorAll('#dr-body [data-cron-delete]')].map((e) => e.getAttribute('data-cron-delete')),
        systemVisible: [...document.querySelectorAll('#dr-body [data-cron-category="system"] .cron-row')]
          .some((e) => e.checkVisibility ? e.checkVisibility() : e.offsetParent !== null),
      }));
      check('Cron groups by category app → fleet → system (system collapsed by default)',
        cron0.groups.map((g) => g.cat).join(',') === 'app,fleet,system'
        && cron0.groups[0].title.includes('Apps & Monitors')
        && cron0.groups[1].title.includes('Fleet')
        && cron0.groups[2].title.includes('OS / System')
        && cron0.groups[2].open === false && cron0.systemVisible === false,
        JSON.stringify(cron0));
      check('Cron filter pills are Active, Paused, Uses agent (N), OS / System, All (default Active)',
        cron0.pills.join('|') === 'Active|Paused|Uses agent (0)|OS / System|All' && cron0.activePill === 'active',
        JSON.stringify(cron0.pills));
      check('active filters show visible Delete only on user-owned jobs',
        cron0.deleteOrphan.join(',') === 'co.health-tracker.fleet-snapshot,digest.timer'
        && cron0.deleteOrphan.length === 2, JSON.stringify(cron0.deleteOrphan));

      // 8 light/dark viewport screenshots (390/768/1024/1440) with the Cron drawer open.
      for (const mode of ['light', 'dark']) {
        for (const width of [390, 768, 1024, 1440]) {
          await page.setViewportSize({ width, height: width <= 390 ? 844 : 900 });
          await page.evaluate((nextMode) => {
            try { localStorage.setItem('fleetTheme', nextMode); } catch (e) {}
            document.documentElement.dataset.theme = nextMode;
          }, mode);
          await page.reload();
          await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '0');
          await page.click('#heroChips [data-cron]');
          await page.screenshot({ path: path.join(shotDir, `${mode}-${width}.png`), fullPage: true });
          await page.keyboard.press('Escape');
        }
      }
      check('8 light/dark viewport screenshots were captured (390/768/1024/1440)',
        ['light', 'dark'].every((m) => [390, 768, 1024, 1440].every((w) =>
          fs.existsSync(path.join(shotDir, `${m}-${w}.png`)))));

      // Paused filter reveals the non-allowlisted orphan with a visible Delete button.
      await page.click('#heroChips [data-cron]');
      await page.click('#dr-body [data-cron-filter="paused"]');
      const paused = await page.evaluate(() => {
        const btn = document.querySelector('#dr-body [data-cron-delete="orphan-old.timer"]');
        return {
          pressed: document.querySelector('#dr-body [data-cron-filter][aria-pressed="true"]')?.getAttribute('data-cron-filter'),
          exists: !!btn,
          visible: btn ? btn.getBoundingClientRect().height > 0 && getComputedStyle(btn).display !== 'none' : false,
          systemDelete: document.querySelectorAll('#dr-body [data-cron-delete="fstrim.timer"]').length,
        };
      });
      check('Paused pill shows non-allowlisted orphan with a visible Delete; system has none',
        paused.pressed === 'paused' && paused.exists && paused.visible && paused.systemDelete === 0,
        JSON.stringify(paused));
      page.once('dialog', (d) => d.accept());
      await page.click('#dr-body [data-cron-delete="orphan-old.timer"]');
      await page.waitForFunction(() => document.getElementById('cron-refresh-msg')?.textContent.includes('Delete queued'));
      check('Delete on the orphan queues kind=cron_delete (scope user)',
        posted.some((p) => p.kind === 'cron_delete' && p.job === 'orphan-old.timer' && p.scope === 'user'),
        JSON.stringify(posted));

      await page.click('#dr-body [data-cron-filter="os"]');
      const osOnly = await page.evaluate(() => ({
        pressed: document.querySelector('#dr-body [data-cron-filter][aria-pressed="true"]')?.getAttribute('data-cron-filter'),
        systemOpen: document.querySelector('#dr-body [data-cron-category="system"]')?.open === true,
        cats: [...document.querySelectorAll('#dr-body [data-cron-category]')].map((e) => e.getAttribute('data-cron-category')),
        hasFstrim: !!document.querySelector('#dr-body [data-cron-job="fstrim.timer"]'),
      }));
      check('OS / System pill expands and filters to system jobs',
        osOnly.pressed === 'os' && osOnly.systemOpen && osOnly.cats.join(',') === 'system'
        && osOnly.hasFstrim, JSON.stringify(osOnly));

      await page.click('#dr-body [data-cron-filter="all"]');
      const all = await page.evaluate(() =>
        [...document.querySelectorAll('#dr-body .cron-row')].length);
      check('All pill renders every scheduled job', all === 4, String(all));
      await page.keyboard.press('Escape');

      // 5. Clock resume + no-store fetch + SSE reconnect + 401/offline dot.
      const beforeState = stateRequests.length;
      const beforeSse = await page.evaluate(() => window.__sseCalls);
      await page.evaluate(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('pageshow'));
        window.dispatchEvent(new Event('focus'));
      });
      await page.waitForTimeout(300);
      const calls = await page.evaluate(() => window.__fetchCalls.filter((c) => c.url.includes('/fleet/api/state')));
      check('visibilitychange/pageshow/focus each trigger a no-store fetchState()',
        stateRequests.length >= beforeState + 3
        && calls.slice(-3).every((c) => c.cache === 'no-store'),
        JSON.stringify({ before: beforeState, after: stateRequests.length, last: calls.slice(-3) }));
      const afterSse = await page.evaluate(() => window.__sseCalls);
      check('foreground events reconnect SSE', afterSse >= beforeSse + 3,
        `${beforeSse} -> ${afterSse}`);
      // "Just checked" pins the header for 3s after a successful fetch.
      await page.waitForTimeout(3200);
      const tick = await page.evaluate(async () => {
        const first = document.getElementById('freshness').textContent;
        await new Promise((r) => setTimeout(r, 1300));
        return { first, second: document.getElementById('freshness').textContent };
      });
      check('the 1s countdown tick is running after foreground resume',
        /next check \d+s/.test(tick.first) && /next check \d+s/.test(tick.second)
        && tick.first !== tick.second, JSON.stringify(tick));

      stateMode = '401';
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await page.waitForFunction(() => document.getElementById('freshness').textContent.includes('Session expired'));
      const authDot = await page.evaluate(() => ({
        text: document.getElementById('freshness').textContent,
        cls: document.getElementById('live-dot').className,
        count: document.getElementById('heroCount').textContent,
      }));
      check('HTTP 401 shows non-green expired dot even with cached state.unified',
        authDot.text === 'Session expired · tap to reload'
        && !String(authDot.cls).includes('live') && String(authDot.cls).includes('off')
        && authDot.count === '0', JSON.stringify(authDot));

      stateMode = 'ok';
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await page.waitForFunction(() => !document.getElementById('freshness').textContent.includes('Session expired'));
      await page.evaluate(() => { window.dispatchEvent(new Event('offline')); });
      const offDot = await page.evaluate(() => ({
        text: document.getElementById('freshness').textContent,
        cls: document.getElementById('live-dot').className,
      }));
      check('offline shows non-green retrying dot even with cached state.unified',
        offDot.text === 'Offline · retrying' && !String(offDot.cls).includes('live'),
        JSON.stringify(offDot));
      await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
      await page.waitForFunction(() => !document.getElementById('freshness').textContent.includes('Offline'));

      check('no browser console errors', errors.length === 0, errors.join(' | '));
      await page.close();
    } finally {
      await browser.close();
      server.closeAllConnections?.();
      server.close();
    }
  }
}

// ---- 6: Mac-only partial must never clobber VPS2's 4-machine snapshot -------
const VPS2_FULL = {
  ...FIXTURE,
  generated_at: '2026-12-25T20:08:00Z',
  machines: ['vps2', 'vps3', 'vps4', 'mac'].map((host) => ({ host, cpu: 11, disk_pct: 21 })),
  agent_pool: FIXTURE.agent_pool, // 30 rows
  cron: {
    schema: 'fleet-cron/v1',
    generated_at: '2026-12-25T20:08:00Z',
    source_machine: 'vps2',
    authoritative_machines: ['vps2', 'vps3', 'vps4', 'mac'],
    jobs: Array.from({ length: 100 }, (_, i) => ({
      id: `job-${i}.timer`, name: `job-${i}.timer`,
      machine: ['vps2', 'vps3', 'vps4', 'mac'][i % 4],
      category: i % 10 === 0 ? 'system' : 'fleet',
      scope: i % 10 === 0 ? 'system' : 'user',
      enabled: true, paused: false, changeable: false,
    })),
    history: [],
  },
  pipeline: { stages: [{ id: 'doing', count: 3, items: [] }] },
  watches: [{ id: 'watch-453', target: { ticket: '453' }, state: 'watching' }],
  needs_you: [{ group: 'decisions', number: 1594, marker: 'OWNER-DECIDED' }],
};
const MAC_PARTIAL = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2026-12-25T20:08:30Z',
  machines: [{ host: 'mac', cpu: 22, disk_pct: 88 }],
  agents: [],
  needs_you: [],
  projects: FIXTURE.projects,
  pipeline: { stages: [] },
  // Deliberately absent: agent_pool, cron, watches (the live Mac partial shape)
};

check('isMacOnlyUnified distinguishes the Mac partial from VPS2 full',
  isMacOnlyUnified(MAC_PARTIAL) === true && isMacOnlyUnified(VPS2_FULL) === false
  && pusherIsMacOnly(MAC_PARTIAL) === true && pusherIsMacOnly(VPS2_FULL) === false
  && hasVps2Authority(VPS2_FULL) === true);
check('mergeMacPartialUnified keeps all VPS2 fields and replaces only the mac row',
  (() => {
    const merged = mergeMacPartialUnified(
      { ...VPS2_FULL, ageSec: 200 }, MAC_PARTIAL, { standDownMs: 90_000 });
    return merged.standDown === false && merged.merged === true
      && merged.unified.machines.length === 4
      && merged.unified.machines.find((m) => m.host === 'mac').cpu === 22
      && merged.unified.machines.find((m) => m.host === 'vps2').cpu === 11
      && merged.unified.agent_pool.length === 30
      && merged.unified.cron.jobs.length === 100
      && merged.unified.pipeline.stages.length === 1
      && merged.unified.watches.length === 1
      && merged.unified.needs_you.length === 1
      && merged.unified.generated_at === VPS2_FULL.generated_at;
  })());
check('mergeMacPartialUnified stands down when VPS2 pushed recently',
  mergeMacPartialUnified({ ...VPS2_FULL, ageSec: 5 }, MAC_PARTIAL, { standDownMs: 90_000 }).standDown === true);

// Gateway end-to-end: VPS2 push followed immediately by a Mac partial push.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-1005-gw-'));
  const env = {
    FLEET_TEST_AUTH: '1',
    FLEET_TELEMETRY_SECRET: 'vps2-secret',
    FLEET_TELEMETRY_SECRET_MAC: 'mac-secret',
    FLEET_SNAPSHOT_CACHE_PATH: path.join(tmp, 'rows.json'),
    FLEET_UNIFIED_CACHE_PATH: path.join(tmp, 'unified.json'),
    FLEET_MAC_ACTION_QUEUE_PATH: path.join(tmp, 'actions.json'),
  };
  const server = http.createServer(createGateway({ env, log: () => {} }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, headers = {}) => fetch(`${base}/fleet/api/snapshot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));
  const current = () => JSON.parse(fs.readFileSync(env.FLEET_UNIFIED_CACHE_PATH, 'utf8')).data;

  try {
    const vps2 = await post({ source: 'fleet-snapshot.py', unified: VPS2_FULL },
      { 'x-fleet-telemetry-secret': 'vps2-secret', 'x-fleet-host': 'vps2' });
    check('VPS2 push accepted (auth intact)', vps2.status === 200 && vps2.json.ok === true,
      JSON.stringify(vps2));
    check('VPS2 unified holds 4 machines, 30 agent_pool, 100 cron, pipeline, watches, needs_you',
      (() => {
        const d = current();
        return d.machines.length === 4 && d.agent_pool.length === 30
          && d.cron.jobs.length === 100 && d.pipeline.stages.length === 1
          && d.watches.length === 1 && d.needs_you.length === 1;
      })());

    const mac = await post({ source: 'fleet-status.py', status: { project: 'x', channels: [] },
      mac: { host: 'mac', cpu: 22 }, unified: MAC_PARTIAL },
    { 'x-fleet-telemetry-secret': 'mac-secret', 'x-fleet-host': 'mac' });
    check('Mac-only partial during VPS2 stand-down is refused overwrite (200 + standDown)',
      mac.status === 200 && mac.json.standDown === true && mac.json.macMerged === false,
      JSON.stringify(mac));
    check('VPS2 4-machine snapshot survives a Mac partial push intact',
      (() => {
        const d = current();
        return d.machines.map((m) => m.host).sort().join(',') === 'mac,vps2,vps3,vps4'
          && d.machines.find((m) => m.host === 'vps2').cpu === 11
          && d.agent_pool.length === 30 && d.cron.jobs.length === 100
          && d.pipeline.stages.length === 1 && d.watches.length === 1
          && d.needs_you.length === 1 && d.generated_at === VPS2_FULL.generated_at;
      })(), JSON.stringify(Object.keys(current())));

    // Also verify the merge path once the VPS2 snapshot has aged past stand-down.
    const agedPath = env.FLEET_UNIFIED_CACHE_PATH;
    const aged = JSON.parse(fs.readFileSync(agedPath, 'utf8'));
    aged.at = Date.now() - 120_000;
    fs.writeFileSync(agedPath, JSON.stringify(aged), 'utf8');
    // Drop the in-memory cache so a fresh gateway reads the aged disk cache.
    resetFleetState();
    const server2 = http.createServer(createGateway({ env, log: () => {} }));
    await new Promise((r) => server2.listen(0, '127.0.0.1', r));
    const base2 = `http://127.0.0.1:${server2.address().port}`;
    try {
      const mergedRes = await fetch(`${base2}/fleet/api/snapshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-fleet-telemetry-secret': 'mac-secret', 'x-fleet-host': 'mac' },
        body: JSON.stringify({ source: 'fleet-status.py', unified: MAC_PARTIAL }),
      });
      const mergedJson = await mergedRes.json();
      const d2 = current();
      check('aged snapshot accepts a Mac partial merge of only the mac host row',
        mergedJson.macMerged === true && d2.machines.length === 4
        && d2.machines.find((m) => m.host === 'mac').cpu === 22
        && d2.machines.find((m) => m.host === 'vps3').cpu === 11
        && d2.agent_pool.length === 30 && d2.cron.jobs.length === 100
        && d2.pipeline.stages.length === 1 && d2.watches.length === 1
        && d2.needs_you.length === 1, JSON.stringify(mergedJson));
    } finally {
      server2.closeAllConnections?.();
      server2.close();
    }

    // Pusher-side stand-down: no unified POST while VPS2 is fresh.
    setMacStandDownUntil(0);
    let bodies = [];
    const stubFetch = async (url, init = {}) => {
      if (String(url).includes('/fleet/api/snapshot')) {
        bodies.push(JSON.parse(String(init.body || '{}')));
        return { ok: true, text: async () => JSON.stringify({ ok: true, standDown: true }) };
      }
      return { ok: true, json: async () => ({ project: 'x', channels: [{ name: 'Mac', resources: [] }] }) };
    };
    const firstPush = await pushSnapshot({
      sourceUrl: 'http://127.0.0.1:1/status.json', gatewayUrl: 'http://gateway.test',
      fetchImpl: stubFetch, fallbackOnSourceError: true, fleetSnapshot: MAC_PARTIAL,
    });
    check('pusher tags Mac-only partials with source_machine: mac',
      firstPush.ok === true && bodies.length === 1
      && bodies[0].unified?.source_machine === 'mac'
      && bodies[0].unified?.authoritative_machines.join(',') === 'mac',
      JSON.stringify(bodies[0]?.unified || {}).slice(0, 300));
    const skipped = await pushSnapshot({
      sourceUrl: 'http://127.0.0.1:1/status.json', gatewayUrl: 'http://gateway.test',
      fetchImpl: stubFetch, fallbackOnSourceError: true, fleetSnapshot: MAC_PARTIAL,
    });
    check('pusher honours stand-down when VPS2 pushed recently (omits unified, keeps Mac telemetry)',
      skipped.ok === true && skipped.standDown === true
      && bodies.length === 2 && !('unified' in bodies[1]),
      JSON.stringify(skipped));
    setMacStandDownUntil(0);
    // Strict gateway (no FLEET_TEST_AUTH): telemetry secret still required.
    const strict = http.createServer(createGateway({
      env: { ...env, FLEET_TEST_AUTH: '' }, log: () => {},
    }));
    await new Promise((r) => strict.listen(0, '127.0.0.1', r));
    try {
      const strictBase = `http://127.0.0.1:${strict.address().port}`;
      check('per-host telemetry secret is still required (no auth bypass)',
        (await fetch(`${strictBase}/fleet/api/snapshot`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ unified: MAC_PARTIAL }),
        })).status === 401);
      const withMacSecret = await fetch(`${strictBase}/fleet/api/snapshot`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-fleet-telemetry-secret': 'mac-secret' },
        body: JSON.stringify({ unified: MAC_PARTIAL }),
      });
      check('an authenticated Mac secret reaches stand-down without overwriting VPS2',
        withMacSecret.status === 200 && (await withMacSecret.json()).standDown === true);
    } finally {
      strict.closeAllConnections?.();
      strict.close();
    }
  } finally {
    setMacStandDownUntil(0);
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
