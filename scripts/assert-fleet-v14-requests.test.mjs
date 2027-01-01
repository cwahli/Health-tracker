// Fleet v14 follow-up requests: Done cap, ticket vs direct working clarity,
// Ready/blocked hold + slot clarity, and agy quota / Machine CPU defaults.
//
// Run: node scripts/assert-fleet-v14-requests.test.mjs
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { normalizeAgentPriority } from './lib/fleet-status.mjs';

let passed = 0;
let failed = 0;
const check = (name, cond, detail) => {
  if (cond) { console.log(`  PASS  ${name}`); passed++; }
  else { console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failed++; }
};

const PAGE = path.join(process.cwd(), 'src', 'miniapp', 'fleet-v14.html');
const html = fs.readFileSync(PAGE, 'utf8');

const DONE_ITEMS = [];
for (let i = 14; i >= 1; i -= 1) DONE_ITEMS.push({ number: 9000 + i, title: 'landed item ' + i });

const FIXTURE = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2027-01-01T14:00:00Z',
  ageSec: 10,
  stale: false,
  pipeline: {
    stages: [
      { id: 'intake', count: 0, items: [] },
      { id: 'ready', count: 3, items: [
        { number: 425, title: 'API-built pages', hold: 'NEXT_IN_LINE',
          slots_by_host: [{ host: 'Dell', host_id: 'dell', used: 1, limit: 2, tickets: [425] }],
          clears_when: 'when a Dell builder slot frees' },
        { number: 678, title: 'Prioritize urgent', hold: 'SECONDARY_REPO_DISABLED',
          clears_when: 'when the secondary repo is re-enabled' },
        { number: 679, title: 'Queue card', hold: 'SECONDARY_REPO_DISABLED',
          clears_when: 'when the secondary repo is re-enabled' },
      ] },
      { id: 'doing', count: 0, items: [] },
      { id: 'review', count: 0, items: [] },
      { id: 'landing', count: 0, items: [] },
      { id: 'verify', count: 0, items: [] },
      { id: 'blocked', count: 1, items: [
        { number: 7, title: 'Government Gateway', status: 'blocked', hold: 'HUMAN_DECISION' }] },
      { id: 'done', count: 14, items: DONE_ITEMS },
    ],
    counts: { 'in-progress': 0, ready: 3, blocked: 1, done: 14, 'not-work': 0 },
    moves: { merged_today: 2, done_24h: 14 },
    excluded: { not_work: 0, types: [] },
    ready_by_hold: { NEXT_IN_LINE: 1, SECONDARY_REPO_DISABLED: 2 },
  },
  needs_you: [],
  blocked_causes: [{
    number: 7,
    cause: 'owner decision required for the blocked decision (route=owner)',
    clears_when: 'when the owner posts the decision named in the card Blocked metadata',
  }],
  awaiting_unset: [],
  agents: [
    { number: null, title: 'ephemeral reviewer subagent-1', session: 'ses_1', model: 'deepseek-v4.1-flash-1214',
      host: 'Dell', state: 'in-progress', usable: true, working_no_ticket: true },
    { number: null, title: 'ephemeral reviewer subagent-2', session: 'ses_2', model: 'codebuddy/glm-5.3',
      host: 'Dell', state: 'in-progress', usable: true, working_no_ticket: true },
  ],
  agent_pool: [{ tool: 'agy', model: 'agy/gemini', pool_id: 'agy', available: true }],
  machines: [
    { host: 'dell', cpu: 20, cpu_pct: 3.6, load1: 1.8, mem_total_mb: 31005,
      mem_used_mb: 7000, swap_used_mb: 748, swap_total_mb: 8000,
      disk_used_mb: 100000, disk_total_mb: 480000, disk_free_gb: 370, slots: { used: 1, limit: 2 } },
  ],
  capacity: {
    summary: 'busy: 1/2 Dell | 0/2 VPS4',
    hosts: [
      { host: 'Dell', host_id: 'dell', used: 1, limit: 2, tickets: [425] },
      { host: 'VPS4', host_id: 'vps4', used: 0, limit: 2, tickets: [] },
    ],
  },
  scorecard: { measured: false }, heals: [], projects: [], unlabelled: [],
  allowance: { models: {} },
};

const apRaw = {
  schema: 'agent-priority/v1',
  generated_at: 1798812000,
  generated_at_iso: '2027-01-01T14:00:00Z',
  models: [
    { tool: 'agy', model: 'agy/gemini', model_short: 'gemini', pool_id: 'agy',
      tier: 'payg', status: 'available', freshness: 'available', work_tier: 'normal',
      supports: ['normal'], priority: 1 },
  ],
  groups: { free_pool: [], paid_subscriptions: [], payg: [], human_only_unclassified_blocked: [] },
  pools: {
    agy: {
      tier: 'payg', status: 'available', freshness: 'available', concurrency: 0,
      probe_capability: 'human_only',
      remaining_raw: 'Gemini 3% weekly · Claude/GPT 22% weekly',
      quota_groups: [
        { name: 'Gemini Models', weekly_remaining_pct: 3, weekly_reset_at: '2027-01-02T23:41:43Z',
          five_hour_remaining_pct: 100, five_hour_reset_at: '2027-01-01T17:09:30Z' },
        { name: 'Claude and GPT models', weekly_remaining_pct: 22, weekly_reset_at: '2027-01-03T00:36:19Z',
          five_hour_remaining_pct: 100, five_hour_reset_at: null },
      ],
    },
  },
  grouped_priority: [
    { group_key: 'agy:normal', pool_id: 'agy', work_tier: 'normal', status: 'available',
      dispatchable: true, model_count: 1, supports: ['normal'],
      primary_model: 'agy/gemini', primary_model_short: 'gemini',
      models: [{ tool: 'agy', model: 'agy/gemini', model_short: 'gemini', pool_id: 'agy',
        status: 'available', freshness: 'available', work_tier: 'normal', supports: ['normal'], priority: 1 }] },
  ],
  model_discovery: {},
};
const normalized = normalizeAgentPriority(apRaw);

let chromium;
try { ({ chromium } = await import('playwright')); }
catch { console.log('  SKIP  playwright is not installed (browser checks skipped)'); chromium = null; }

if (chromium) {
  let browser = null;
  try { browser = await chromium.launch(); } catch { browser = null; }
  if (!browser) console.log('  SKIP  chromium is not installed (browser checks skipped)');
  else {
    const state = { ok: true, unified: FIXTURE, agentPriority: normalized, generatedAt: FIXTURE.generated_at };
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/fleet/v14' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/fleet/api/state') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(JSON.stringify(state));
      }
      res.writeHead(204); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
      const errors = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('agentsTitle')?.textContent.includes('Agents'));

      // 1) Done drawer caps at latest 10 with clear count.
      await page.click('#pipeStages [data-dr="done"]');
      const done = await page.evaluate(() => ({
        rows: [...document.querySelectorAll('#dr-body .dr-item .dr-num')].map((n) => n.textContent),
        countLine: document.querySelector('#dr-body .dr-count')?.textContent || '',
      }));
      check('Done drawer caps visible items at latest 10', done.rows.length === 10, JSON.stringify(done.rows));
      check('Done drawer shows the newest 10 first', done.rows[0] === '#9014' && done.rows[9] === '#9005',
        JSON.stringify([done.rows[0], done.rows[9]]));
      check('Done drawer shows the full count clearly', done.countLine.includes('14 items') && /showing latest 10/.test(done.countLine), done.countLine);
      await page.keyboard.press('Escape');

      // 2) Ticket Building vs working direct/no-ticket clarity.
      const clear = await page.evaluate(() => ({
        moves: document.getElementById('pipeMoves').textContent,
        summary: document.querySelector('.agent-pool-summary')?.textContent || '',
        agents: [...document.querySelectorAll('#agentsBody .agent-row')].map((el) => el.textContent),
      }));
      check('pipeline legend separates ticket in progress from working direct (no ticket)',
        clear.moves.includes('0 ticket in progress (Building)') && clear.moves.includes('2 working direct (no ticket)'),
        clear.moves);
      check('agents summary separates ticket building from working direct (no ticket)',
        clear.summary.includes('0 ticket building') && clear.summary.includes('2 working direct (no ticket)'), clear.summary);
      check('agents list labels no-ticket workers plainly',
        clear.agents.filter((t) => t.includes('Working, no ticket')).length === 2, JSON.stringify(clear.agents));
      check('no raw contradictory count: ticket in-progress is 0 while direct workers are named separately',
        clear.moves.includes('0 ticket in progress') && !clear.moves.includes('undefined'), clear.moves);

      // 3) Ready drawer: ready_by_hold, slot limits + holders, clears_when; blocked cause clears_when.
      await page.click('#pipeStages [data-dr="ready"]');
      const ready = await page.evaluate(() => ({
        holds: document.querySelector('#dr-body .hold-summary')?.textContent || '',
        slots: document.querySelector('#dr-body .slot-summary')?.textContent || '',
        clears: [...document.querySelectorAll('#dr-body .hold-clears')].map((n) => n.textContent),
        text: document.getElementById('dr-body').textContent,
      }));
      check('Ready drawer shows ready_by_hold groups in plain language',
        ready.holds.includes('Ready holds:') && ready.holds.includes('Next in line for a seat') &&
        ready.holds.includes('×1') && ready.holds.includes('×2'), ready.holds);
      check('Ready drawer shows slot limits and consolidated ticket holders',
        ready.slots.includes('Slots:') && ready.slots.includes('Dell 1/2 (holders #425)') &&
        ready.slots.includes('VPS4 0/2'), ready.slots);
      check('Ready drawer shows the clears_when ("Clears when ...") text',
        ready.clears.some((t) => /Clears when a Dell builder slot frees/.test(t)) &&
        ready.clears.some((t) => /Clears when the secondary repo is re-enabled/.test(t)),
        JSON.stringify(ready.clears));
      await page.keyboard.press('Escape');

      await page.click('#pipeStages [data-dr="blocked"]');
      const blocked = await page.evaluate(() => ({
        text: document.getElementById('dr-body').textContent,
        clears: [...document.querySelectorAll('#dr-body .hold-clears')].map((n) => n.textContent),
      }));
      check('Blocked drawer shows the blocked_causes cause and clears_when',
        blocked.text.includes('owner decision required') &&
        blocked.clears.some((t) => /Clears when the owner posts the decision/.test(t)),
        JSON.stringify(blocked));
      await page.keyboard.press('Escape');

      // 4) agy quota groups and Machine CPU % default.
      const agyRow = await page.evaluate(() => {
        const el = document.querySelector('[data-allowance-pool="agy"]');
        return el ? el.textContent : '';
      });
      check('agy pool row shows Gemini 3% weekly and Claude/GPT 22% weekly',
        agyRow.includes('Gemini 3% weekly') && agyRow.includes('Claude/GPT 22% weekly') && /5h resets/.test(agyRow), agyRow);
      await page.click('[data-allowance-pool="agy"]');
      const agyDrawer = await page.evaluate(() => ({
        title: document.getElementById('dr-title').textContent,
        text: document.getElementById('dr-body').textContent,
      }));
      check('agy detail shows the 5h window and reset time',
        agyDrawer.text.includes('5h') && agyDrawer.text.includes('resets') &&
        agyDrawer.text.includes('Gemini Models') && agyDrawer.text.includes('Claude and GPT models'),
        agyDrawer.text.slice(0, 500));
      await page.keyboard.press('Escape');

      const mach = await page.evaluate(() => ({
        card: document.querySelector('#machBody .mach[data-host="dell"]')?.textContent || '',
        vals: [...document.querySelectorAll('#machBody .mach[data-host="dell"] .mval')].map((n) => n.textContent),
      }));
      check('Machine row shows the default CPU % beneath the bar', /4%/.test(mach.card) &&
        mach.vals[0] === '4% · 1.80', JSON.stringify(mach));
      await page.click('#machBody .mach[data-host="dell"]');
      const machDetail = await page.evaluate(() => document.getElementById('dr-body').textContent);
      check('Machine detail shows CPU % used', machDetail.includes('3.6% used'), machDetail.slice(0, 200));
      await page.keyboard.press('Escape');

      check('390px has no horizontal overflow', await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth));
      const evidenceDir = path.join(process.cwd(), 'docs', 'evidence', 'fleet-v14-requests');
      fs.mkdirSync(evidenceDir, { recursive: true });
      for (const width of [390, 768, 1024, 1440]) {
        await page.setViewportSize({ width, height: width <= 390 ? 844 : 900 });
        await page.reload();
        await page.waitForFunction(() => document.getElementById('agentsTitle')?.textContent.includes('Agents'));
        check(`${width}px has no horizontal overflow`, await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth));
        await page.screenshot({ path: path.join(evidenceDir, `fleet-v14-requests-${width}.png`), fullPage: true });
      }
      check('no console or page errors', errors.length === 0, JSON.stringify(errors));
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
