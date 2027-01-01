// Allowance Tracker compact rows, overlay detail, model usage types/thinking,
// priority sort and daily model discovery display.
//
// Run: node scripts/assert-fleet-v14-allowance-109.test.mjs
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

// ---- 2027-01-01: expired pools collapse; active pools sort by remaining ----
check('expired pools render inside a collapsed <details> Expired group',
  html.includes('id="ap-expired-pools"')
    && html.includes("'<summary class=\"ap-expired-summary\"><span>Expired (' + expired.length + ')</span></summary>'")
    && !html.includes('<details class="ap-expired-group" id="ap-expired-pools" open'));
check('expired pools are detected from unrenewed/inactive or unobserved subscription state',
  html.includes('function apPoolIsExpired')
    && html.includes("sub === 'unrenewed'")
    && html.includes('/^(expired|unrenewed|subscription_inactive)$/')
    && html.includes('!p.observedAt'));
check('active pools sort by remaining allowance highest first, available before exhausted',
  html.includes('function apPoolSortMeta')
    && html.includes('function apPoolSortCompare')
    && html.includes('(a.rank - b.rank) || (b.pct - a.pct) || (a.idx - b.idx)')
    && html.includes('entries.filter(function (e) { return !apPoolIsExpired(e.p); }).sort(apPoolSortCompare)'));
check('RouterPlus appears beside OpenKodo/Vercel and shows Dell/Mac host status',
  html.includes("routerplus: 'RouterPlus'")
    && html.includes('routerplus: 5')
    && html.includes('function apPoolHostBits')
    && html.includes('apPoolHostHtml(p)')
    && html.includes('Hosts: '), 'RouterPlus label/concurrency/host status missing');
check('every non-AGY allowance row renders its 5h/weekly/monthly window chips',
  html.includes("(p.poolId === 'agy' ? apAgyQuotaHtml(p) : apPoolWindowsHtml(p))"),
  'allowance pool rows must render window chips for Perch and other windowed pools');
check('priority group cards render the binding window line',
  html.includes('var windowLine = groupPool ? apPoolWindowLine(groupPool)')
    && html.includes("'<span class=\"ap-group-meta\">' + esc(windowLine)"),
  'priority cards must show window remaining/reset summary');

const perchNorm = normalizeAgentPriority({
  schema: 'agent-priority/v1',
  generated_at: 1767096000,
  pools: {
    perch: {
      tier: 'free', status: 'available', freshness: 'available',
      observed_at: '2027-01-01T19:00:00Z',
      remaining_pct: 42, binding_window: 'monthly',
      windows: {
        '5h': { used_pct: 0, reset_at: '2027-01-01T22:00:00Z' },
        weekly: { used_pct: 90, reset_at: '2027-01-03T19:00:00Z' },
        monthly: { used_pct: 58, used_pt: 11688, cap_pt: 20000, reset_at: '2027-01-20T19:00:00Z' },
      },
    },
  },
});
const perchPool = (perchNorm?.pools || []).find((p) => p.poolId === 'perch');
check('Perch 5h/weekly/monthly PT windows normalize with remaining percentages and resets',
  !!perchPool
    && perchPool.bindingWindow === 'monthly'
    && perchPool.remainingPct === 42
    && perchPool.windows.find((w) => w.name === 'monthly')?.usedPt === 11688
    && perchPool.windows.find((w) => w.name === 'monthly')?.capPt === 20000
    && perchPool.windows.find((w) => w.name === 'weekly')?.remainingPct === 10
    && perchPool.windows.find((w) => w.name === '5h')?.resetAt === '2027-01-01T22:00:00Z',
  JSON.stringify(perchPool));


const FIXTURE = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2026-12-30T12:00:00Z',
  ageSec: 12,
  stale: false,
  pipeline: { stages: [], counts: {}, moves: {}, excluded: { not_work: 0, types: [] }, ready_by_hold: {} },
  needs_you: [], blocked_causes: [], awaiting_unset: [],
  agents: [],
  agent_pool: [{ tool: 'opencode', model: 'opencode/m1', host: 'vps2', available: true }],
  machines: [{ host: 'vps2', cpu: 8, load1: 2.0, mem_total_mb: 8192, mem_available_mb: 4096, swap_used_mb: 0, disk_free_gb: 107, slots: { used: 1, limit: 4 } }],
  scorecard: { measured: false }, heals: [], projects: [], allowance: { models: {} }, capacity: null,
};

const apRaw = {
  schema: 'agent-priority/v1',
  generated_at: 1767096000,
  generated_at_iso: '2026-12-30T12:00:00Z',
  models: [
    { tool: 'opencode', model: 'opencode/m1', model_short: 'm1', pool_id: 'openkodo', tier: 'subscription',
      group: 'paid_subscriptions', status: 'available', freshness: 'available', work_tier: 'normal',
      supports: ['simple', 'normal', 'review'], default_thinking: 'high', priority: 1 },
    { tool: 'opencode', model: 'opencode/m2', model_short: 'm2', pool_id: 'openkodo', tier: 'subscription',
      group: 'paid_subscriptions', status: 'available', freshness: 'available', work_tier: 'normal',
      supports: ['simple'], default_thinking: 'low', priority: 2 },
  ],
  groups: { free_pool: [], paid_subscriptions: [], payg: [], human_only_unclassified_blocked: [] },
  pools: {
    openkodo: { tier: 'subscription', status: 'available', freshness: 'available', observed_at: '2026-12-30T11:56:00Z',
      windows: { weekly: { cap_usd: 10, used_usd: 6, reset_at: '2026-12-31T00:00:00Z' } } },
    codebuddy: { tier: 'subscription', status: 'quota_exhausted', freshness: 'quota_exhausted',
      flagged_at: '2026-12-31T09:00:00Z', status_reason: '429 daily cap reached', last_error: '429 daily cap reached' },
  },
  grouped_priority: [
    { group_key: 'openkodo:normal', pool_id: 'openkodo', work_tier: 'normal', status: 'available', dispatchable: true,
      model_count: 2, supports: ['simple', 'normal', 'review'], primary_model: 'opencode/m1', primary_model_short: 'm1',
      models: [
        { tool: 'opencode', model: 'opencode/m2', model_short: 'm2', pool_id: 'openkodo', status: 'available',
          freshness: 'available', work_tier: 'normal', supports: ['simple'], default_thinking: 'low', priority: 2 },
        { tool: 'opencode', model: 'opencode/m1', model_short: 'm1', pool_id: 'openkodo', status: 'available',
          freshness: 'available', work_tier: 'normal', supports: ['simple', 'normal', 'review'],
          default_thinking: 'high', priority: 1 },
      ] },
    { group_key: 'codebuddy:normal', pool_id: 'codebuddy', work_tier: 'normal', status: 'pool_quota_exhausted',
      dispatchable: false, model_count: 1,
      models: [{ tool: 'codebuddy', model: 'codebuddy/x', model_short: 'x', pool_id: 'codebuddy',
        status: 'stopped', freshness: 'stopped', priority: 1 }] },
  ],
  model_discovery: {
    generated_at: '2026-12-30T23:00:00Z',
    next_check_at: '2026-12-31T23:00:00Z',
    new_models: [{ tool: 'freebuff', pool_id: 'freebuff', model: 'freebuff/new-model', model_short: 'new-model' }],
  },
};

const rpNorm = normalizeAgentPriority({
  ...apRaw,
  pools: {
    ...apRaw.pools,
    routerplus: {
      tier: 'subscription', status: 'available', freshness: 'available',
      observed_at: '2026-12-30T11:57:00Z',
      hosts: {
        'dell-worker': { status: 'available', observed_at: '2026-12-30T11:57:00Z', source: 't3' },
        mac: { status: 'unknown', observed_at: '2026-12-30T11:50:00Z', source: 'mac-snapshot' },
      },
    },
  },
});
const rpPool = (rpNorm?.pools || []).find((p) => p.poolId === 'routerplus');
check('normalizeAgentPriority keeps RouterPlus per-host availability for Dell and Mac',
  !!rpPool && rpPool.hosts?.['dell-worker']?.status === 'available'
    && rpPool.hosts?.mac?.status === 'unknown', JSON.stringify(rpPool?.hosts));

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
    const state = { ok: true, unified: FIXTURE, agentPriority: normalizeAgentPriority(apRaw), generatedAt: '2026-12-30T12:00:00Z' };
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
      res.writeHead(204); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
      const errors = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('agentsTitle')?.textContent.includes('Agents'));

      const compact = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#ap-allowance-list .ap-pool-row')];
        return {
          count: rows.length,
          texts: rows.map((r) => r.textContent),
          bars: rows.map((r) => r.querySelectorAll('.ap-pbar').length),
          badRow: !!document.querySelector('[data-allowance-pool="codebuddy"]')?.classList.contains('bad'),
          badDot: !!document.querySelector('[data-allowance-pool="codebuddy"] .ap-pool-dot.bad'),
          trackerMeta: document.querySelector('.ap-allowance-submeta')?.textContent || '',
          discovery: document.getElementById('agentsBody').textContent.includes('New models found: freebuff/new-model'),
        };
      });
      check('two allowance pool rows render', compact.count === 2, JSON.stringify(compact));
      check('each row is compact (bar only; no status/meta/open link under the bar)',
        compact.bars.every((n) => n === 1)
        && compact.texts.every((t) => !t.includes('Out of quota') && !t.includes('Open ') && !t.includes('$6.00')),
        JSON.stringify(compact.texts));
      check('empty pool keeps its colour (bad row + dot)', compact.badRow && compact.badDot, JSON.stringify(compact));
      check('model discovery shows new model and next check',
        /1 new model/.test(compact.trackerMeta) && /next model check/.test(compact.trackerMeta) && compact.discovery,
        JSON.stringify({ meta: compact.trackerMeta, discovery: compact.discovery }));

      await page.click('[data-allowance-pool="codebuddy"]');
      const cb = await page.evaluate(() => ({
        open: !document.getElementById('dr').hidden,
        title: document.getElementById('dr-title').textContent,
        body: document.getElementById('dr-body').textContent,
      }));
      check('empty pool overlay carries the out-of-quota message and exact error',
        cb.open && cb.title.includes('CodeBuddy') && cb.body.includes('EMPTY · Out of quota')
        && cb.body.includes('429 daily cap reached') && cb.body.includes('weekly') === false,
        JSON.stringify(cb));
      await page.keyboard.press('Escape');

      await page.click('[data-allowance-pool="openkodo"]');
      const ok = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#dr-body .ap-dr-row')];
        return {
          titles: rows.map((r) => r.querySelector('.ap-m')?.textContent || ''),
          texts: rows.map((r) => r.textContent),
          body: document.getElementById('dr-body').textContent,
        };
      });
      check('models are sorted by priority within the tool (#1 then #2)',
        ok.titles.length === 2 && ok.titles[0] === '#1 m1' && ok.titles[1] === '#2 m2', JSON.stringify(ok.titles));
      check('each model shows usage types and default thinking mode',
        ok.texts[0].includes('Types: Basic · Normal · Review')
        && ok.texts[0].includes('Thinking: high')
        && ok.texts[1].includes('Types: Basic')
        && ok.texts[1].includes('Thinking: low'),
        JSON.stringify(ok.texts));
      check('overlay keeps window detail below the bar', ok.body.includes('$6.00 / $10.00 used'), ok.body);
      await page.keyboard.press('Escape');

      await page.click('#agentsAll');
      const prio = await page.evaluate(() => document.getElementById('dr-body').textContent);
      check('priority list reflects the same model order and priority', prio.includes('#1 opencode/m1') && prio.includes('#2 opencode/m2'), prio.slice(0, 300));
      await page.keyboard.press('Escape');

      const listUi = await page.evaluate(() => ({
        filters: [...document.querySelectorAll('#ap-filters .ap-filter-pill')].map((b) => b.textContent.trim()),
        refreshBtn: !!document.getElementById('availability-refresh'),
        refreshLabel: document.getElementById('availability-refresh')?.getAttribute('aria-label') || '',
        cardText: document.querySelector('[data-group-key="openkodo:normal"]')?.textContent || '',
      }));
      check('availability filter uses Basic and shows an icon refresh button',
        listUi.filters.includes('Basic') && !listUi.filters.includes('Simple')
        && listUi.refreshBtn && /Check availability/.test(listUi.refreshLabel), JSON.stringify(listUi));
      check('availability card shows how old the check is', /checked /.test(listUi.cardText), listUi.cardText);
      await page.click('[data-group-key="openkodo:normal"]');
      const ranked = await page.evaluate(() => ({
        rows: [...document.querySelectorAll('#dr-body .ap-rank-row')].map((r) => r.textContent),
        body: document.getElementById('dr-body').textContent,
      }));
      check('expanded group ranks models first to last in use order',
        ranked.rows.length === 2 && ranked.rows[0].includes('#1') && ranked.rows[0].includes('opencode/m1')
        && ranked.rows[0].includes('use first') && ranked.rows[1].includes('#2') && ranked.rows[1].includes('opencode/m2')
        && ranked.rows[1].includes('last fallback'), JSON.stringify(ranked.rows));
      check('expanded group shows the last check time', /Last check/.test(ranked.body), ranked.body.slice(0, 200));
      await page.keyboard.press('Escape');
      check('no console errors', errors.length === 0, JSON.stringify(errors));
      await page.close();

      // 2027-01-01: expired pools collapse, active pools sort highest remaining first.
      const extendedRaw = {
        ...apRaw,
        pools: {
          openkodo: { tier: 'subscription', status: 'available', freshness: 'available', observed_at: '2026-12-30T11:56:00Z',
            windows: { weekly: { cap_usd: 10, used_usd: 6, reset_at: '2026-12-31T00:00:00Z' } } },
          vercel: { tier: 'subscription', status: 'available', freshness: 'available', observed_at: '2026-12-30T11:56:00Z',
            windows: { weekly: { cap_usd: 5, used_usd: 1, reset_at: '2026-12-31T00:00:00Z' } } },
          codebuddy: { tier: 'subscription', status: 'quota_exhausted', freshness: 'quota_exhausted',
            flagged_at: '2026-12-31T09:00:00Z', status_reason: '429 daily cap reached' },
          opendesign: { tier: 'subscription', status: 'subscription_inactive', freshness: 'subscription_inactive' },
          tokenharbor: { tier: 'subscription', status: 'unknown', freshness: 'unknown' },
          'opencode-go': { tier: 'subscription', status: 'subscription_inactive', freshness: 'subscription_inactive' },
        },
      };
      state.agentPriority = normalizeAgentPriority(extendedRaw);
      const expPage = await browser.newPage({ viewport: { width: 1024, height: 900 } });
      const expErrors = [];
      expPage.on('console', (m) => { if (m.type() === 'error') expErrors.push(m.text()); });
      expPage.on('pageerror', (e) => expErrors.push(String(e)));
      await expPage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await expPage.goto(`${base}/fleet/v14`);
      await expPage.waitForFunction(() => !!document.getElementById('ap-expired-pools'));
      const expiredUi = await expPage.evaluate(() => {
        const det = document.getElementById('ap-expired-pools');
        const activeRows = [...document.querySelectorAll('#ap-allowance-list > .ap-pool-row')];
        const expiredRows = [...det.querySelectorAll('.ap-expired-list .ap-pool-row')];
        const rect = expiredRows[0]?.getBoundingClientRect();
        return {
          tag: det?.tagName || '',
          open: !!det?.open,
          summary: det?.querySelector('.ap-expired-summary')?.textContent.trim() || '',
          active: activeRows.map((r) => r.getAttribute('data-allowance-pool')),
          expired: expiredRows.map((r) => r.getAttribute('data-allowance-pool')),
          expiredVisible: expiredRows.some((r) => (typeof r.checkVisibility === 'function' ? r.checkVisibility() : (r.getClientRects().length > 0))),
        };
      });
      check('expired pools are collapsed in an Expired (3) details group until expanded',
        expiredUi.tag === 'DETAILS' && expiredUi.open === false && expiredUi.summary === 'Expired (3)'
          && expiredUi.expired.slice().sort().join(',') === 'opencode-go,opendesign,tokenharbor' && expiredUi.expiredVisible === false,
        JSON.stringify(expiredUi));
      check('active pools sort highest remaining first, available before exhausted/empty',
        expiredUi.active.join(',') === 'vercel,openkodo,codebuddy',
        JSON.stringify(expiredUi.active));
      await expPage.click('#ap-expired-pools > .ap-expired-summary');
      const expanded = await expPage.evaluate(() => {
        const det = document.getElementById('ap-expired-pools');
        const row = det?.querySelector('.ap-expired-list .ap-pool-row');
        const rect = row?.getBoundingClientRect();
        return { open: !!det?.open, visible: !!rect && rect.width > 0 && rect.height > 0 };
      });
      check('expanding the Expired group shows the expired pool rows',
        expanded.open === true && expanded.visible === true, JSON.stringify(expanded));
      check('expired group page has no console errors', expErrors.length === 0, JSON.stringify(expErrors));
      await expPage.close();
    } finally {
      await browser.close();
      server.closeAllConnections?.();
      server.close();
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
