// Per-pool concurrency quota display and priority-list gating.
//
// Run: node scripts/assert-fleet-v14-concurrency.test.mjs
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { normalizeAgentPriority } from './lib/fleet-status.mjs';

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

const AGENTS_TWO_FREEBUFF = [
  { host: 'Dell', model: 'deepseek-v4.1-flash', pool_id: 'freebuff', state: 'in-progress',
    usable: true, working_no_ticket: true, session: 'a' },
  { host: 'Dell', model: 'deepseek-v4.1-flash-efficient', state: 'in-progress',
    usable: true, working_no_ticket: true, session: 'b' },
  { host: 'Dell', model: 'glm-5.3', pool_id: 'openkodo', state: 'working',
    usable: true, number: 12, session: 'c' },
];
const AGENTS_ONE_FREEBUFF = [AGENTS_TWO_FREEBUFF[1], AGENTS_TWO_FREEBUFF[2]];

const makeFixture = (agents) => ({
  schema: 'fleet-snapshot/v1',
  generated_at: '2026-12-31T12:00:00Z',
  ageSec: 12,
  stale: false,
  pipeline: { stages: [], counts: {}, moves: {}, excluded: { not_work: 0, types: [] }, ready_by_hold: {} },
  needs_you: [], blocked_causes: [], awaiting_unset: [],
  agents,
  agent_pool: [
    { tool: 'freebuff', model: 'deepseek-v4.1-flash', pool_id: 'freebuff', available: true },
    { tool: 'opencode', model: 'openkodo/glm-5.3', pool_id: 'openkodo', available: true },
  ],
  machines: [],
  scorecard: { measured: false }, heals: [], projects: [], allowance: { models: {} }, capacity: null,
});

const apRaw = {
  schema: 'agent-priority/v1',
  generated_at: 1767096000,
  generated_at_iso: '2026-12-30T12:00:00Z',
  models: [
    { tool: 'freebuff', model: 'deepseek-v4.1-flash', model_short: 'deepseek-v4.1-flash', pool_id: 'freebuff',
      tier: 'free', status: 'available', freshness: 'available', work_tier: 'normal',
      supports: ['simple', 'normal'], priority: 1 },
    { tool: 'freebuff', model: 'deepseek-v4.1-flash-efficient', model_short: 'deepseek-v4.1-flash-efficient', pool_id: 'freebuff',
      tier: 'free', status: 'available', freshness: 'available', work_tier: 'normal',
      supports: ['normal'], priority: 2 },
    { tool: 'opencode', model: 'openkodo/glm-5.3', model_short: 'glm-5.3', pool_id: 'openkodo',
      tier: 'subscription', status: 'available', freshness: 'available', work_tier: 'normal',
      supports: ['simple', 'normal'], priority: 1 },
  ],
  groups: { free_pool: [], paid_subscriptions: [], payg: [], human_only_unclassified_blocked: [] },
  pools: {
    // No explicit concurrency: the UI fallback gives Freebuff a limit of 2.
    freebuff: { tier: 'free', status: 'available', freshness: 'available', remaining_raw: '7:00/21:00 hours' },
    openkodo: { tier: 'subscription', status: 'available', freshness: 'available', concurrency: 2,
      windows: { weekly: { cap_usd: 10, used_usd: 6, reset_at: '2027-01-04T11:27:00Z' } } },
    'free-pi': { tier: 'free', status: 'quota_exhausted', freshness: 'quota_exhausted',
      remaining_raw: '2,530 free', windows: { weekly: { used_pct: 46 } } },
    agy: { tier: 'free', status: 'available', freshness: 'available', concurrency: 0 },
  },
  grouped_priority: [
    { group_key: 'freebuff:normal', pool_id: 'freebuff', work_tier: 'normal', status: 'available',
      dispatchable: true, model_count: 2, supports: ['simple', 'normal'],
      primary_model: 'deepseek-v4.1-flash', primary_model_short: 'deepseek-v4.1-flash',
      models: [
        { tool: 'freebuff', model: 'deepseek-v4.1-flash', model_short: 'deepseek-v4.1-flash', pool_id: 'freebuff',
          status: 'available', freshness: 'available', work_tier: 'normal', supports: ['simple', 'normal'], priority: 1 },
        { tool: 'freebuff', model: 'deepseek-v4.1-flash-efficient', model_short: 'deepseek-v4.1-flash-efficient',
          pool_id: 'freebuff', status: 'available', freshness: 'available', work_tier: 'normal',
          supports: ['normal'], priority: 2 },
      ] },
    { group_key: 'openkodo:normal', pool_id: 'openkodo', work_tier: 'normal', status: 'available',
      dispatchable: true, model_count: 1, supports: ['simple', 'normal'],
      primary_model: 'openkodo/glm-5.3', primary_model_short: 'glm-5.3',
      models: [
        { tool: 'opencode', model: 'openkodo/glm-5.3', model_short: 'glm-5.3', pool_id: 'openkodo',
          status: 'available', freshness: 'available', work_tier: 'normal', supports: ['simple', 'normal'], priority: 1 },
      ] },
    { group_key: 'agy:normal', pool_id: 'agy', work_tier: 'normal', status: 'available',
      dispatchable: true, model_count: 1, supports: ['normal'],
      primary_model: 'agy/gemini', primary_model_short: 'gemini',
      models: [
        { tool: 'agy', model: 'agy/gemini', model_short: 'gemini', pool_id: 'agy',
          status: 'available', freshness: 'available', work_tier: 'normal', supports: ['normal'], priority: 1 },
      ] },
  ],
  model_discovery: {},
};

const normalized = normalizeAgentPriority(apRaw);
check('Pool concurrency is carried through normalizeAgentPriority',
  normalized && normalized.pools.find((p) => p.poolId === 'openkodo')?.concurrency === 2,
  JSON.stringify(normalized?.pools));

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.log('  SKIP  playwright is not installed (browser checks skipped)');
  chromium = null;
}

if (chromium) {
  let browser = null;
  try { browser = await chromium.launch(); } catch { browser = null; }
  if (!browser) {
    console.log('  SKIP  chromium is not installed (browser checks skipped)');
  } else {
    let unified = makeFixture(AGENTS_TWO_FREEBUFF);
    const state = { ok: true, unified, agentPriority: normalized, generatedAt: '2026-12-31T12:00:00Z' };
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

      const atLimit = await page.evaluate(() => ({
        cards: [...document.querySelectorAll('#ap-grouped-list [data-group-key]')].map((c) => c.getAttribute('data-group-key')),
        headerMeta: document.querySelector('.ap-subhdr .ap-meta-r')?.textContent.trim() || '',
        note: document.querySelector('.ap-conc-note')?.textContent.trim() || '',
        freebuffBar: document.querySelector('[data-allowance-pool="freebuff"] .ap-pbar-lbl')?.textContent.trim() || '',
        freebuffConcClass: document.querySelector('[data-allowance-pool="freebuff"] .ap-conc-lbl')?.className || '',
        openkodoBar: document.querySelector('[data-allowance-pool="openkodo"] .ap-pbar-lbl')?.textContent.trim() || '',
        freePiBar: {
          lbl: document.querySelector('[data-allowance-pool="free-pi"] .ap-pbar-lbl')?.textContent.trim() || '',
          now: document.querySelector('[data-allowance-pool="free-pi"] .ap-pbar')?.getAttribute('aria-valuenow') || '',
          width: document.querySelector('[data-allowance-pool="free-pi"] .ap-pbar > i')?.style.width || '',
          cls: document.querySelector('[data-allowance-pool="free-pi"] .ap-pbar > i')?.className || '',
        },
        summary: document.querySelector('.agent-pool-summary')?.textContent.trim() || '',
        legendAvail: [...document.querySelectorAll('.legend .lg')].find((x) => x.textContent.includes('Available'))?.textContent.trim() || '',
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      }));
      check('a pool at its concurrency limit is hidden from the availability list',
        atLimit.cards.join(',') === 'openkodo:normal', JSON.stringify(atLimit.cards));
      check('the availability header counts only dispatchable groups',
        atLimit.headerMeta === '1 available', atLimit.headerMeta);
      check('the hidden pool is explained in a concurrency note',
        atLimit.note.includes('At concurrency limit') && atLimit.note.includes('Freebuff (2/2 working)')
          && !atLimit.note.includes('Antigravity'), atLimit.note);
      check('an exhausted pool forces a 0% bar even with stale window data',
        atLimit.freePiBar.now === '0' && atLimit.freePiBar.width === '0%'
          && atLimit.freePiBar.cls.includes('bad') && atLimit.freePiBar.lbl.startsWith('0% left')
          && atLimit.freePiBar.lbl.includes('Weekly'), JSON.stringify(atLimit.freePiBar));
      check('available count filters the priority list by pool limit',
        atLimit.summary.startsWith('1 available') && atLimit.legendAvail === 'Available 1',
        JSON.stringify({ summary: atLimit.summary, legend: atLimit.legendAvail }));
      check('the allowance bar shows working/max and marks the limit',
        atLimit.freebuffBar.includes('2/2 working') && atLimit.freebuffConcClass.includes('at-limit'),
        JSON.stringify({ bar: atLimit.freebuffBar, cls: atLimit.freebuffConcClass }));
      check('a pool under its limit shows its working count',
        atLimit.openkodoBar.includes('1/2 working'), atLimit.openkodoBar);
      check('the 390px page has no horizontal overflow', atLimit.overflow === false);

      await page.click('[data-allowance-pool="freebuff"]');
      await page.waitForSelector('#dr:not([hidden])');
      const drawer = await page.evaluate(() => ({
        title: document.getElementById('dr-title').textContent,
        body: document.getElementById('dr-body').textContent,
      }));
      check('the pool drawer states how many agents are working now once',
        drawer.title.includes('Freebuff') && drawer.body.includes('Working now: 2 of 2')
          && !drawer.body.includes('2/2 working'),
        JSON.stringify(drawer));
      await page.keyboard.press('Escape');

      // A slot frees: the same group returns to the list.
      unified = makeFixture(AGENTS_ONE_FREEBUFF);
      state.unified = unified;
      await page.reload();
      await page.waitForFunction(() => document.getElementById('agentsTitle')?.textContent.includes('Agents'));
      const freed = await page.evaluate(() => ({
        cards: [...document.querySelectorAll('#ap-grouped-list [data-group-key]')].map((c) => c.getAttribute('data-group-key')),
        headerMeta: document.querySelector('.ap-subhdr .ap-meta-r')?.textContent.trim() || '',
        note: document.querySelector('.ap-conc-note')?.textContent.trim() || '',
        freebuffBar: document.querySelector('[data-allowance-pool="freebuff"] .ap-pbar-lbl')?.textContent.trim() || '',
        legendAvail: [...document.querySelectorAll('.legend .lg')].find((x) => x.textContent.includes('Available'))?.textContent.trim() || '',
      }));
      check('when a slot frees, the pool is added back to the availability list',
        freed.cards.includes('freebuff:normal') && freed.cards.includes('openkodo:normal')
          && freed.headerMeta === '2 available',
        JSON.stringify(freed));
      check('the concurrency note disappears when the pool is under its limit',
        freed.note === '' && freed.freebuffBar.includes('1/2 working')
          && freed.legendAvail === 'Available 3', JSON.stringify(freed));
      check('no console errors', errors.length === 0, JSON.stringify(errors));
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
