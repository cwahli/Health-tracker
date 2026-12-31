// #1555 M9 — visual parity with docs/fleet/dashboard/prototype-v14.html.
//
// Contract (the owner's M9 brief):
//   * Machines at the top, all hosts, disk shown once per host.
//   * Horizontal pipeline with counts moved per stage.
//   * Tapping a stage lists its tickets with a plain-English hold reason and
//     next step; no raw codes as primary text.
//   * Projects with DoD bars, blocker and next step.
//   * Unlabelled tickets limited to open items only.
//   * Errors grouped and capped, with the full log in the drawer.
//   * Agents with their ticket and current step.
//
// Run: node scripts/assert-fleet-v14-m9.test.mjs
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

// ---- static: the M9 structure ----------------------------------------------
// #1555 M10: the owner corrected the section order back to the prototype:
// Hero -> Pipeline -> Projects -> Auto-healing -> Machines -> Agents.
check('the sections follow the prototype order (hero, pipeline, projects, heals, machines, agents)',
  html.indexOf('id="heroCard"') < html.indexOf('id="pipeCard"') &&
  html.indexOf('id="pipeCard"') < html.indexOf('id="projCard"') &&
  html.indexOf('id="projCard"') < html.indexOf('id="healCard"') &&
  html.indexOf('id="healCard"') < html.indexOf('id="machCard"') &&
  html.indexOf('id="machCard"') < html.indexOf('id="agentsCard"'),
  String([html.indexOf('id="heroCard"'), html.indexOf('id="pipeCard"'),
          html.indexOf('id="projCard"'), html.indexOf('id="healCard"'),
          html.indexOf('id="machCard"'), html.indexOf('id="agentsCard"')]));

check('the pipeline is a horizontal flow with a per-stage count',
  /\.stages\s*\{[^}]*grid-template-columns:\s*repeat\(8/.test(html) &&
  /class="stage"[^>]*>[\s\S]{0,200}?class="n"/.test(html));

check('the stage hold codes are secondary (a muted .codes line), not the name',
  html.includes('class="codes"') && /\.codes\s*\{[^}]*display:\s*none/.test(html));

check('a hold code maps to a plain-English reason and a next step',
  html.includes('HOLD_PLAIN') && html.includes('Waiting for an agent to claim it') &&
  html.includes('The next dispatcher tick assigns it to a free seat.'));

check('the machines table has one shared header and one row per host',
  html.includes('class="mh"') && html.includes('CPU</span>') &&
  html.includes('Swap</span>') && html.includes('Disk</span>'));

check('disk appears once per host (one Disk column, no second disk metric)',
  (html.match(/bar\(v\.disk[,)]/g) || []).length === 1 &&
  !html.includes("metric('Disk'"));

check('errors are grouped by code and capped',
  html.includes('keys.slice(0, 6)') && html.includes('more kinds'));

check('the error-log header opens the full log in the drawer',
  html.includes('data-errlog') && html.includes("title: 'Errors"));

check('the auto-healing card collapses the healing rows into one row',
  html.includes('fixing themselves') && html.includes('data-heals'));

check('unlabelled tickets are limited to open items (landed/closed statuses are dropped)',
  html.includes('CLOSED_UNL') && /CLOSED_UNL[^}]*done:\s*1/.test(html) &&
  html.includes("'qa-live': 1"));

check('unlabelled tickets are a compact collapsible category',
  html.includes('<details>') && html.includes('class="unl-list"') &&
  html.includes("summary::after") && html.includes("'Show tickets'"));

check('the hero has a Cron counter and the drawer has cron controls',
  html.includes("data-cron=\"1\"") && html.includes('function cronView()') &&
  html.includes('data-cron-check') && html.includes('data-cron-change') &&
  html.includes('data-cron-pause') && html.includes('id="cron-refresh"'));

check('the Fleet page supports explicit light and dark theme modes',
  html.includes(':root[data-theme="light"]') && html.includes(':root[data-theme="dark"]')
    && html.includes("localStorage.getItem('fleetTheme')"));

check('agent rows name the ticket and the current step',
  html.includes("var tk = a.number ? '#' + a.number : ''") &&
  html.includes('var line2 = [label, tk, title, step]'));

check('the hero count is a big red number beside a compact Start',
  /\.hero \.big b\s*\{[^}]*color:\s*var\(--bad\)/.test(html) &&
  /\.hero \.cta\s*\{[^}]*width:\s*auto/.test(html));

check('the CTA is dark text on the light ink (contrast, not white on accent)',
  /\.cta\s*\{[^}]*background:\s*var\(--ink\)/.test(html));

check('the due pill is dark text on amber (contrast)',
  /\.due\s*\{[^}]*color:\s*#0a0e14/.test(html));

check('the due pill formats ISO deadlines for people, not raw ISO',
  html.includes('function humanDue(raw, nowMs)') &&
  html.includes("var label = d.getTime() < now ? 'Overdue' : 'Due'") &&
  html.includes("humanDue(p.earliest_due, Date.now())") &&
  !html.includes("String(p.earliest_due).slice(0, 10)"));

check('overdue project pills keep red styling inside the project-header override',
  html.includes('.proj-head .due.overdue') &&
  html.includes('background: var(--bad)') &&
  html.includes('color: #0a0e14'));

// ---- browser: the rendered M9 behaviour -------------------------------------
const FIXTURE = {
  schema: 'fleet-snapshot/v1', generated_at: '2026-12-21T22:00:00Z', ageSec: 5, stale: false,
  pipeline: {
    stages: [
      { id: 'intake', count: 0, items: [] },
      { id: 'ready', count: 2, items: [
        { number: 425, title: 'API-built pages', hold: 'ASSIGN_UNCLAIMED' },
        { number: 678, title: 'Prioritize urgent', hold: 'STALE_SESSION' }] },
      { id: 'doing', count: 1, items: [{ number: 453, title: 'Shared header' }] },
      { id: 'review', count: 0, items: [] }, { id: 'landing', count: 0, items: [] },
      { id: 'verify', count: 0, items: [] }, { id: 'done', count: 7, items: [] }],
    counts: { ready: 2, 'in-progress': 1, done: 7, 'not-work': 85 },
    moves: { merged_today: 3, done_24h: 5 },
    excluded: { not_work: 85, types: ['Trackers', 'Status & digests'] },
    ready_by_hold: { ASSIGN_UNCLAIMED: 1, STALE_SESSION: 1 },
  },
  needs_you: [
    { group: 'frontier_reviews', number: 1641, title: 'G7 require pass', marker: 'FRONTIER-REVIEW' },
    { group: 'decisions', number: 1594, title: 'G8 capacity', marker: 'OWNER-DECIDED' },
    { group: 'provide', number: 1383, title: 'restore', marker: 'RESTORE-OK' }],
  blocked_causes: [], awaiting_unset: [],
  agents: [
    { number: 1555, title: '[UMBRELLA] Fleet Dashboard', session: 'perch-saffron-1555',
      model: '', host: 'mac', state: 'in-progress', since: 1797890064,
      usable: true, working_no_ticket: false },
    { number: 1389, title: 'Routing', session: 'pi:0.0', model: 'm2', host: 'vps2',
      state: 'review', usable: false, working_no_ticket: false }],
  machines: [
    { host: 'vps2', cpu: 8, load1: 2.0, mem_total_mb: 8192, mem_available_mb: 4096,
      swap_used_mb: 0, disk_free_gb: 107, disk_pct: 40, slots: { used: 1, limit: 4 } },
    { host: 'vps3', cpu: 8, load1: 1.0, mem_total_mb: 8192, mem_available_mb: 6144,
      swap_used_mb: 0, disk_free_gb: 90, disk_pct: 31, slots: { used: 0, limit: 2 } },
    { host: 'vps4', cpu: 8, load1: 3.0, mem_total_mb: 8192, mem_available_mb: 2048,
      swap_used_mb: 0, disk_free_gb: 50, disk_pct: 77, slots: { used: 0, limit: 2 } },
    { host: 'mac', cpu: 8, load1: 3.78, mem_total_mb: 8192, mem_available_mb: 1246,
      swap_used_mb: 0, disk_free_gb: 25.2, disk_pct: 89, slots: null }],
  cron: {
    schema: 'fleet-cron/v1',
    generated_at: '2026-12-24T22:00:00Z',
    enabled_count: 3,
    jobs: [
      { id: 'digest.timer', name: 'digest.timer', machine: 'vps2',
        description: 'Rewrite the fleet digest', frequency: 'every 5m',
        frequency_s: 300, enabled: true, paused: false, running: false,
        last_run: '2026-12-24T21:55:00Z', last_result: 'success',
        next_run: '2026-12-24T22:05:00Z', changeable: true,
        min_interval_s: 300, max_interval_s: 3600 },
      { id: 'direct-lane.timer', name: 'direct-lane.timer', machine: 'vps2',
        description: 'Check ready issues', frequency: 'every 1m',
        frequency_s: 60, enabled: true, paused: false, running: true,
        last_run: '2026-12-24T22:00:00Z', last_result: 'running',
        next_run: '2026-12-24T22:01:00Z', changeable: true,
        min_interval_s: 60, max_interval_s: 900 },
      { id: 'co.health-tracker.fleet-snapshot', name: 'co.health-tracker.fleet-snapshot',
        machine: 'mac', description: 'Push Fleet snapshot to the gateway',
        frequency: 'every 30s', frequency_s: 30, enabled: true, paused: false,
        running: false, last_run: '2026-12-24T21:59:30Z', last_result: 'success',
        next_run: '2026-12-24T22:00:30Z', changeable: true,
        min_interval_s: 15, max_interval_s: 300 },
    ],
    history: [
      { at: '2026-12-24T21:58:00Z', machine: 'vps2', job: 'digest.timer',
        action: 'change', result: 'ok' },
    ],
  },
  scorecard: { measured: false },
  heals: [
    { id: 'card-format', state: 'heal', title: 'Card headings', doing: 'agent repair',
      ids: [1502], at: '2026-12-21T17:00:00Z', needs_you: [] },
    { id: 'label-clash', state: 'cant', title: 'Label clash', why: 'two status labels',
      you: 'owner decides', ids: [1501], at: '2026-12-21T17:00:00Z',
      needs_you: [{ number: 1501, group: 'decisions', marker: 'OWNER-DECIDED' }] }],
  projects: [
    { slug: 'foundation', name: 'Foundation', paused: false, status: 'blocked', blocked: 1,
      needs_you: 0, dod: { done: 1, total: 4, items: [
        { id: 'T1', title: 'Canary full loop', done: true, progress: '5/5' },
        { id: 'T2', title: 'Allowance matrix', done: false, progress: '2/5' }] },
      earliest_due: '2026-12-22T12:00:00Z' },
    { slug: 'fleet', name: 'Fleet', paused: false, status: 'pending', blocked: 0,
      needs_you: 1, dod: null, earliest_due: '' }],
  unlabelled: [
    { number: 1383, title: 'restore', status: 'blocked', hold: '' },
    { number: 1003, title: 'done card', status: 'done', hold: '' }],
  error_log: [
    { at: '2026-12-21T18:01:50Z', host: 'vps2', source: 'allowance-manager', severity: 'warning',
      code: 'ALLOWANCE_UNAVAILABLE', message: 'opencode/x billing-dead' },
    { at: '2026-12-21T18:02:50Z', host: 'vps2', source: 'allowance-manager', severity: 'warning',
      code: 'ALLOWANCE_UNAVAILABLE', message: 'opencode/x billing-dead again' },
    { at: '2026-12-21T18:03:50Z', host: 'vps3', source: 'pump', severity: 'error',
      code: 'PUMP_ALARM', message: 'pump stalled' }],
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
      if (u.pathname === '/fleet/v14' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/fleet/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, unified: FIXTURE }));
      }
      if (u.pathname === '/fleet/api/events') { res.writeHead(204); return res.end(); }
      res.writeHead(204); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');

      // --- machines: all four hosts, one row each, disk once ---
      const mach = await page.evaluate(() => ({
        hosts: [...document.querySelectorAll('#machBody .mach')].map((el) => el.getAttribute('data-host')),
        heads: document.querySelectorAll('#machBody .mh').length,
        bars: [...document.querySelectorAll('#machBody .mach')].map((el) => el.querySelectorAll('.mbar').length),
        labels: [...document.querySelectorAll('#machBody .mach')].map((el) => [...el.querySelectorAll('.mval')].map((n) => n.textContent)),
        titles: [...document.querySelectorAll('#machBody .mach')].map((el) => el.getAttribute('title')),
      }));
      check('machines lists all four hosts (vps2, vps3, vps4, mac)',
        mach.hosts.join(',') === 'vps2,vps3,vps4,mac', mach.hosts.join(','));
      check('machines has a shared header and four bars per host (disk once)',
        mach.heads >= 1 && mach.bars.every((n) => n === 4), JSON.stringify(mach));
      check('machines show real values plus CPU % by default',
        mach.labels.every((row) => row.length === 4 && row[0].startsWith('load ') && / \d+%$/.test(row[0])
          && row.slice(1).every((t) => t && !t.includes('%')))
        && /G/.test(mach.labels[0][1]) && /G free/.test(mach.labels[0][3]),
        JSON.stringify(mach.labels));
      check('machines titles carry the real values too',
        mach.titles.every((t) => /load \d/.test(t) && / \d+(?:\.\d+)?\/\d+(?:\.\d+)?G/.test(t) && /G free/.test(t)),
        JSON.stringify(mach.titles));

      // M10: the machine card shows real readings plus CPU % by default.
      const machReal = await page.evaluate(() => [...document.querySelectorAll('#machBody .mach')].map((el) => ({
        host: el.getAttribute('data-host'),
        vals: [...el.querySelectorAll('.mval')].map((n) => n.textContent),
      })));
      check('machine values show real readings plus CPU % by default',
        machReal.length === 4 && machReal.every((m) => m.vals.length === 4
          && /^load \d+\.\d\d · \d+%$/.test(m.vals[0])
          && m.vals.slice(1).every((t) => t && !t.includes('%'))
          && /^[\d.]+\/[\d.]+G$/.test(m.vals[1])
          && /^(?:[\d.]+\/[\d.]+G|[\d.]+G used)$/.test(m.vals[2])
          && /^\d+G free$/.test(m.vals[3])),
        JSON.stringify(machReal));
      check('machine values carry the vps2 real readings (load 2.00 · 25%, 4/8GB RAM, 107GB free)',
        machReal.find((m) => m.host === 'vps2')?.vals.join('|') === 'load 2.00 · 25%|4/8G|0G used|107G free',
        JSON.stringify(machReal.find((m) => m.host === 'vps2')));

      // --- pipeline: horizontal, counts per stage, codes secondary ---
      const pipe = await page.evaluate(() => ({
        title: document.getElementById('pipeTitle').textContent,
        stages: [...document.querySelectorAll('#pipeStages .stage')].map((el) => ({
          id: el.getAttribute('data-stage'),
          n: el.querySelector('.n').textContent,
          name: el.querySelector('.name').textContent,
          codes: el.querySelector('.codes')?.textContent || '',
        })),
        cols: getComputedStyle(document.getElementById('pipeStages')).gridTemplateColumns.split(' ').filter(Boolean).length,
      }));
      check('pipeline title counts the open tickets (Pipeline · 3 open)',
        pipe.title.includes('3 open'), pipe.title);
      check('pipeline is an 8-column horizontal flow', pipe.cols === 8, String(pipe.cols));
      check('each stage carries its own count and name',
        pipe.stages.find((s) => s.id === 'ready')?.n === '2' &&
        pipe.stages.find((s) => s.id === 'ready')?.name === 'Ready');
      check('hold codes are secondary text, not the stage name',
        pipe.stages.find((s) => s.id === 'ready')?.codes.includes('ASSIGN_UNCLAIMED'));

      // --- stage drawer: plain-English hold reason + next step ---
      await page.click('#pipeStages [data-dr="ready"]');
      const dr = await page.evaluate(() => ({
        hidden: document.getElementById('dr').hidden,
        title: document.getElementById('dr-title').textContent,
        rows: document.querySelectorAll('#dr-body .dr-item').length,
        why: document.querySelector('#dr-body .dr-item .why b')?.textContent || '',
        next: document.querySelector('#dr-body .dr-item .why .m')?.textContent || '',
      }));
      check('tapping a stage opens its ticket list (2 rows)', dr.hidden === false && dr.rows === 2,
        JSON.stringify(dr));
      check('the drawer gives a plain-English hold reason (no raw code as primary text)',
        dr.why === 'Waiting for an agent to claim it' && !dr.why.includes('ASSIGN_UNCLAIMED'),
        dr.why);
      check('the drawer gives the next step', dr.next.includes('dispatcher tick'), dr.next);
      await page.keyboard.press('Escape');

      // --- projects: DoD bar, blocker, next step ---
      const proj = await page.evaluate(() => ({
        segs: document.querySelectorAll('#projBody .proj[data-slug="foundation"] .dod-seg').length,
        on: document.querySelectorAll('#projBody .proj[data-slug="foundation"] .dod-seg.on').length,
        meta: document.querySelector('#projBody .proj[data-slug="foundation"] .proj-meta')?.textContent || '',
        next: document.querySelector('#projBody .proj[data-slug="foundation"] .next')?.textContent || '',
      }));
      check('the project DoD bar renders one segment per item (4) with 1 done',
        proj.segs === 4 && proj.on === 1, JSON.stringify([proj.segs, proj.on]));
      check('a project blocker line is rendered from its held pipeline items',
  html.includes('class="proj-blocker"') && html.includes('holdPlain(it.hold)'));

// #1555 M10: one meta line "N need you · N stuck", no status word.
      check('the project meta is one line (need you / stuck), not the status word',
        /need you|stuck/.test(proj.meta) && !/^blocked$/.test(proj.meta), proj.meta);
      check('the project shows its next step (the first open DoD item)',
        proj.next.includes('T2') && proj.next.includes('Allowance matrix'), proj.next);

      // --- unlabelled: open items only ---
      const unl = await page.evaluate(() => ({
        rows: [...document.querySelectorAll('#projBody .unl .agent-row')].map((el) => el.textContent),
        collapsed: document.querySelector('#projBody .unl details')?.open === false,
        summary: document.querySelector('#projBody .unl summary')?.textContent || '',
      }));
      check('unlabelled tickets show only open items (the done card is dropped)',
        unl.rows.length === 1 && unl.rows[0].includes('#1383') && !unl.rows.join(' ').includes('#1003'),
        JSON.stringify(unl.rows));
      check('unlabelled tickets render as a collapsed category',
        unl.collapsed && /Unlabelled tickets/.test(unl.summary),
        JSON.stringify(unl));

      // --- cron: summary chip + grouped sheet ---
      await page.click('#heroChips [data-cron="1"]');
      const cron = await page.evaluate(() => ({
        title: document.getElementById('dr-title')?.textContent || '',
        groups: [...document.querySelectorAll('#dr-body [data-cron-category]')].map((el) => el.getAttribute('data-cron-category')),
        rows: [...document.querySelectorAll('#dr-body .cron-row')].map((el) => el.textContent),
        refresh: !!document.getElementById('cron-refresh'),
        controls: document.querySelectorAll('#dr-body [data-cron-change]').length,
      }));
      // #1005: Cron is grouped by category (not flat per machine); machines
      // stay visible as per-row tags.
      check('Cron chip opens the Cron panel with category groups and every job',
        cron.title.includes('Cron') && cron.groups.includes('fleet')
          && cron.rows.length === 3 && cron.rows.join(' ').includes('vps2')
          && cron.rows.join(' ').includes('mac'),
        JSON.stringify(cron));
      check('the Cron panel has refresh and allowlisted controls',
        cron.refresh && cron.controls >= 1,
        JSON.stringify(cron));
      const evidenceDir = path.join(process.cwd(), 'docs', 'evidence', 'cron-panel');
      fs.mkdirSync(evidenceDir, { recursive: true });
      for (const mode of ['light', 'dark']) {
        for (const width of [390, 768, 1024, 1440]) {
          await page.setViewportSize({ width: width, height: width <= 390 ? 844 : 900 });
          await page.evaluate((nextMode) => {
            try { localStorage.setItem('fleetTheme', nextMode); } catch (e) {}
            document.documentElement.dataset.theme = nextMode;
          }, mode);
          await page.reload();
          await page.waitForFunction(() => document.getElementById('heroChips'));
          await page.click('#heroChips [data-cron="1"]');
          await page.screenshot({
            path: path.join(evidenceDir, mode + '-' + width + '.png'),
            fullPage: true,
          });
          await page.keyboard.press('Escape');
        }
      }

      // --- errors: grouped and capped, full log in the drawer ---
      const err = await page.evaluate(() => ({
        rows: document.querySelectorAll('#healBody .err-row').length,
        head: document.querySelector('#healBody .errlog h3')?.textContent || '',
        first: document.querySelector('#healBody .err-row .e-msg')?.textContent || '',
      }));
      check('errors are grouped by code (2 kinds, not 3 rows)', err.rows === 2, String(err.rows));
      check('the grouped row carries the count (×2)', err.first.includes('×2'), err.first);
      check('the error header names the total and the kinds',
        err.head.includes('3') && err.head.includes('2 kinds'), err.head);
      await page.click('#healBody [data-errlog]');
      const fullLog = await page.evaluate(() => ({
        hidden: document.getElementById('dr').hidden,
        rows: document.querySelectorAll('#dr-body .dr-item').length,
      }));
      check('the full 3-row log opens in the drawer',
        fullLog.hidden === false && fullLog.rows === 3, JSON.stringify(fullLog));
      await page.keyboard.press('Escape');

      // --- agents: ticket + current step ---
      const agents = await page.evaluate(() => ({
        title: document.getElementById('agentsTitle').textContent,
        rows: [...document.querySelectorAll('#agentsBody .agent-row')].map((el) => el.textContent),
      }));
      check('agents title counts the agents (Agents & Allowance · 2 active)', agents.title === 'Agents & Allowance · 2 active', agents.title);
      check('an agent row names its ticket and its current step',
        agents.rows.some((r) => r.includes('#1555') && r.includes('in-progress')),
        JSON.stringify(agents.rows));
      await page.close();
    } finally {
      await browser.close();
      server.closeAllConnections?.();
      server.close();
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
