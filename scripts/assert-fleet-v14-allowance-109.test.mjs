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
const orderGuardMatches = html.match(/order\[String\(a\.name \|\| ''\)\.toLowerCase\(\)\] != null \?/g) || [];
check('allowance window chips sort 5h (index 0) before Weekly/Monthly without || 9 turning 0 into 9',
  orderGuardMatches.length >= 2 && !/order\[[^\]]+\]\s*\|\|\s*9/.test(html),
  `guards=${orderGuardMatches.length}`);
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


const nullRemNorm = normalizeAgentPriority({
  schema: 'agent-priority/v1',
  generated_at: 1767096000,
  pools: {
    perch: {
      tier: 'free', status: 'quota_exhausted', freshness: 'quota_exhausted',
      observed_at: '2027-01-01T19:00:00Z', remaining_pct: null, remainingPct: null,
      binding_window: '5h',
      windows: {
        '5h': { used_pct: null, remaining_pct: null, used_pt: null, cap_pt: null,
      reset_at: '2027-01-02T00:35:00Z' },
      },
    },
  },
});
const nullRemPool = (nullRemNorm?.pools || []).find((p) => p.poolId === 'perch');
check('null remaining_pct and null PT fields stay null (not coerced to 0)',
  !!nullRemPool
    && nullRemPool.remainingPct === null
    && nullRemPool.windows[0]?.remainingPct === null
    && nullRemPool.windows[0]?.usedPt === null
    && nullRemPool.windows[0]?.capPt === null,
  JSON.stringify(nullRemPool));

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
    const state = { ok: true, unified: FIXTURE, agentPriority: normalizeAgentPriority(apRaw),
      generatedAt: '2026-12-30T12:00:00Z', settingsActions: [] };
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
      if (u.pathname === '/fleet/api/settings' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          try { state.settingsActions.push(JSON.parse(body)); } catch { state.settingsActions.push({ raw: body }); }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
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

      // 2027-01-01: allowance pool popup — empty-since, working count, refresh,
      // and deduced reset schedule for every pool (no hardcoded provider clock).
      const schedRaw = {
        schema: 'agent-priority/v1',
        generated_at: 1798840800,
        generated_at_iso: '2027-01-01T22:00:00Z',
        last_allowance_check_at: '2027-01-01T21:59:00Z',
        models: [],
        groups: { free_pool: [], paid_subscriptions: [], payg: [], human_only_unclassified_blocked: [] },
        pools: {
          freebuff: {
            tier: 'free', status: 'quota_exhausted', freshness: 'quota_exhausted',
            observed_at: '2027-01-01T22:01:20Z', concurrency: 2,
            flagged_at: '2027-01-01T18:46:00Z',
            empty_since_at: '2027-01-01T18:27:30Z',
            next_check_at: '2027-01-02T00:00:00Z',
            next_ping_at: '2027-01-02T00:00:00Z',
            status_reason: '0:00/21:00 hours remaining',
            schedule: { kind: 'unknown', confidence: 'none', source: 'none', interval_s: null,
              at_utc: null, offset_hours: null, next_reset_at: null,
              next_refresh_at: '2027-01-02T00:00:00Z',
              evidence: [
                { at: '2026-12-31T02:26:03Z', event: 'exhausted' },
                { at: '2027-01-01T18:27:30Z', event: 'exhausted' },
              ] },
          },
          'free-pi': {
            tier: 'free', status: 'quota_exhausted', freshness: 'quota_exhausted',
            observed_at: '2027-01-01T22:01:00Z', concurrency: 1,
            flagged_at: '2027-01-01T21:47:35Z',
            empty_since_at: '2027-01-01T21:47:35Z',
            reset_hint: 'reset at 8:00 AM+8', reset_interval_s: 86400,
            next_reset_at: '2027-01-02T00:00:00Z', next_ping_at: '2027-01-02T00:00:00Z',
            schedule: { kind: 'daily_clock', interval_s: 86400, at_utc: '00:00',
              offset_hours: 8, next_reset_at: '2027-01-02T00:00:00Z',
              next_refresh_at: '2027-01-02T00:00:00Z', confidence: 'medium',
              source: 'reset_hint', evidence: [
                { at: '2026-12-31T17:36:47Z', event: 'renewed' },
                { at: '2027-01-01T21:47:35Z', event: 'exhausted' },
              ] },
          },
        },
        grouped_priority: [
          { group_key: 'freebuff:normal', pool_id: 'freebuff', work_tier: 'normal',
            status: 'pool_quota_exhausted', dispatchable: false, model_count: 1,
            flagged_at: '2027-01-01T18:46:00Z', empty_since_at: '2027-01-01T18:27:30Z',
            next_check_at: '2027-01-02T00:00:00Z', next_ping_at: '2027-01-02T00:00:00Z',
            schedule: { kind: 'unknown', confidence: 'none', source: 'none',
              next_refresh_at: '2027-01-02T00:00:00Z',
              evidence: [{ at: '2026-12-31T02:26:03Z', event: 'exhausted' },
                { at: '2027-01-01T18:27:30Z', event: 'exhausted' }] },
            models: [{
              tool: 'freebuff', model: 'freebuff/deepseek-v4.1-flash-efficient',
              model_short: 'deepseek-v4.1-flash-efficient', pool_id: 'freebuff',
              status: 'stopped', freshness: 'stopped', priority: 1,
              flagged_at: '2027-01-01T18:27:30Z', empty_since_at: '2027-01-01T18:27:30Z',
            }] },
          { group_key: 'free-pi:normal', pool_id: 'free-pi', work_tier: 'normal',
            status: 'pool_quota_exhausted', dispatchable: false, model_count: 1,
            flagged_at: '2027-01-01T21:47:35Z', empty_since_at: '2027-01-01T21:47:35Z',
            reset_hint: 'reset at 8:00 AM+8', next_reset_at: '2027-01-02T00:00:00Z',
            next_ping_at: '2027-01-02T00:00:00Z',
            schedule: { kind: 'daily_clock', interval_s: 86400, at_utc: '00:00',
              offset_hours: 8, next_reset_at: '2027-01-02T00:00:00Z',
              next_refresh_at: '2027-01-02T00:00:00Z', confidence: 'medium',
              source: 'reset_hint',
              evidence: [{ at: '2026-12-31T17:36:47Z', event: 'renewed' }] },
            models: [{
              tool: 'free-pi', model: 'pi/free', model_short: 'free', pool_id: 'free-pi',
              status: 'stopped', freshness: 'stopped', priority: 1,
              flagged_at: '2027-01-01T21:47:35Z',
            }] },
        ],
        model_discovery: { generated_at: '2027-01-01T22:00:00Z',
          next_check_at: '2027-01-02T22:00:00Z', new_models: [] },
      };
      state.unified = {
        ...FIXTURE,
        agents: [{
          model: 'deepseek-v4.1-flash-efficient', pool_id: 'freebuff',
          state: 'in-progress', usable: false, unusable_reason: 'pool_quota_exhausted',
          working_no_ticket: true, session: '5f4c4884-86b4-4a56-b2d1-ea4276b391e7',
        }],
        agent_pool: [], allowance: { models: {} },
      };
      state.agentPriority = normalizeAgentPriority(schedRaw);
      state.generatedAt = '2027-01-01T22:00:00Z';
      state.settingsActions = [];
      const schedPage = await browser.newPage({ viewport: { width: 1024, height: 900 } });
      const schedErrors = [];
      schedPage.on('console', (m) => { if (m.type() === 'error') schedErrors.push(m.text()); });
      schedPage.on('pageerror', (e) => schedErrors.push(String(e)));
      await schedPage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await schedPage.goto(`${base}/fleet/v14`);
      await schedPage.waitForFunction(() => !!document.querySelector('[data-allowance-pool="freebuff"]'));
      const compactFreebuff = await schedPage.evaluate(() => {
        const row = document.querySelector('[data-allowance-pool="freebuff"]');
        return { text: row?.textContent || '' };
      });
      check('compact freebuff row counts the working agent even when usable is false',
        /1\/2 working/.test(compactFreebuff.text), compactFreebuff.text);

      await schedPage.click('[data-allowance-pool="freebuff"]');
      const fb = await schedPage.evaluate(() => ({
        open: !document.getElementById('dr').hidden,
        title: document.getElementById('dr-title').textContent,
        body: document.getElementById('dr-body').textContent,
        hasRefresh: !!document.getElementById('drawer-allowance-refresh'),
      }));
      check('freebuff popup shows working count, earliest empty-since, deduced schedule and next ping',
        fb.open && fb.title.includes('Freebuff')
        && fb.body.includes('Working now: 1 of 2 working')
        && fb.body.includes('Empty since') && fb.body.includes('Jan 1 18:27 UTC')
        && !fb.body.includes('Jan 1 18:46 UTC')
        && fb.body.includes('Reset schedule') && fb.body.includes('Reset time not deduced yet')
        && fb.body.includes('2 observations')
        && fb.body.includes('Next ping') && fb.body.includes('Jan 2 00:00 UTC')
        && fb.body.includes('probe checks whether the pool is back')
        && fb.hasRefresh,
        JSON.stringify(fb));
      check('freebuff model row uses the earliest empty timestamp',
        fb.body.includes('flagged empty Jan 1 18:27 UTC'), fb.body);

      await schedPage.click('#drawer-allowance-refresh');
      await schedPage.waitForFunction(() => {
        const s = document.querySelector('.ap-drawer-check-status');
        return s && s.textContent.includes('Checking');
      });
      const duringRefresh = await schedPage.evaluate(() => ({
        btnDisabled: document.getElementById('drawer-allowance-refresh')?.disabled,
        status: document.querySelector('.ap-drawer-check-status')?.textContent || '',
      }));
      check('drawer Refresh sets checking state and queues allowance_refresh force=true',
        duringRefresh.btnDisabled === true && /Checking/.test(duringRefresh.status)
        && state.settingsActions.some((a) => a.kind === 'allowance_refresh' && a.force === true),
        JSON.stringify({ duringRefresh, actions: state.settingsActions }));
      state.agentPriority = normalizeAgentPriority({
        ...schedRaw, last_allowance_check_at: new Date().toISOString(),
      });
      await schedPage.evaluate(() => window.dispatchEvent(new Event('focus')));
      await schedPage.waitForFunction(() => {
        const s = document.querySelector('.ap-drawer-check-status');
        return s && !s.textContent.includes('Checking');
      });
      const afterRefresh = await schedPage.evaluate(() => ({
        open: !document.getElementById('dr').hidden,
        btnDisabled: document.getElementById('drawer-allowance-refresh')?.disabled,
        status: document.querySelector('.ap-drawer-check-status')?.textContent || '',
        body: document.getElementById('dr-body').textContent,
      }));
      check('drawer re-renders after a fresh snapshot and clears the checking state',
        afterRefresh.open && afterRefresh.btnDisabled === false
        && /just now/.test(afterRefresh.status)
        && afterRefresh.body.includes('Resets') === false && afterRefresh.body.includes('Reset time not deduced yet'),
        JSON.stringify(afterRefresh));
      await schedPage.keyboard.press('Escape');

      await schedPage.click('[data-allowance-pool="free-pi"]');
      const fpi = await schedPage.evaluate(() => ({
        title: document.getElementById('dr-title').textContent,
        body: document.getElementById('dr-body').textContent,
      }));
      check('free-pi popup shows the deduced daily clock, offset and source (not hardcoded)',
        fpi.title.includes('Free Pi') || /Free Pi|Free-pi/i.test(fpi.title)
          || fpi.title.toLowerCase().includes('free-pi') || fpi.title.toLowerCase().includes('free pi'),
        JSON.stringify(fpi.title));
      check('free-pi popup shows daily 00:00 UTC clock with provider hint offset and confidence',
        fpi.body.includes('Resets daily at 00:00 UTC (source clock UTC+8)')
        && fpi.body.includes('provider reset hint') && fpi.body.includes('medium confidence')
        && fpi.body.includes('Next reset') && fpi.body.includes('Jan 2 00:00 UTC')
        && fpi.body.includes('Empty since') && fpi.body.includes('Jan 1 21:47 UTC'),
        JSON.stringify(fpi.body));
      await schedPage.keyboard.press('Escape');
      check('allowance popup page has no console errors', schedErrors.length === 0, JSON.stringify(schedErrors));
      await schedPage.close();
    } finally {
      await browser.close();
      server.closeAllConnections?.();
      server.close();
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
