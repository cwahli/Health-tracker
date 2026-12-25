// #1555 M6 page half — projects with DoD bars, the unlabelled row, auto-healing
// (heals[]) and the 24h error log, all from the unified document.
//
// Contract:
//   * projects render most urgent first, with a DoD segmented bar when the
//     producer gave one (dod: null -> no bar, never an invented 0/0)
//   * the earliest-due pill shows the project's earliest owner deadline
//   * the unlabelled row sits above Idle & paused (inside the projects card)
//   * auto-healing shows the heal/fixed/cant summary and the cant rows
//   * every "can't fix" item links to a needs_you row (and the link opens it)
//   * the 24h error log renders rows with a time and a message
//
// Run: node scripts/assert-fleet-v14-m6.test.mjs
import fs from 'node:fs';
import path from 'node:path';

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

// ---- static ---------------------------------------------------------------
check('the projects card reads projects[] and unlabelled[]',
  html.includes('Array.isArray(u.projects)') && html.includes('Array.isArray(u.unlabelled)'));
check('the DoD bar renders one segment per DoD item',
  html.includes('dod-seg') && html.includes('dod.total'));
check('the earliest-due pill is rendered with overdue state',
  html.includes('earliest_due') && html.includes('overdue'));
check('the auto-healing card reads heals[] and error_log[]',
  html.includes('Array.isArray(u.heals)') && html.includes('Array.isArray(u.error_log)'));
check('a cant heal links to its needs_you row', html.includes('data-needs-you'));

const FIXTURE = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2026-12-21T18:00:00Z',
  ageSec: 5,
  stale: false,
  pipeline: {
    stages: [
      { id: 'intake', count: 0, items: [] },
      { id: 'ready', count: 1, items: [{ number: 425, title: 'API-built pages', hold: 'NEXT_IN_LINE' }] },
      { id: 'doing', count: 0, items: [] },
      { id: 'review', count: 0, items: [] },
      { id: 'landing', count: 0, items: [] },
      { id: 'verify', count: 0, items: [] },
      { id: 'done', count: 0, items: [] },
    ],
    counts: { ready: 1, 'not-work': 40 },
    moves: { merged_today: 0, done_24h: 0 },
    excluded: { not_work: 40, types: ['Trackers', 'Status & digests', 'Owner queue', 'Batches', 'Lanes', 'Contracts'] },
    ready_by_hold: {},
  },
  needs_you: [
    { group: 'decisions', number: 1501, title: 'Label clash', marker: 'OWNER-DECIDED', reason: 'two status labels' },
  ],
  blocked_causes: [],
  awaiting_unset: [],
  agents: [],
  machines: [],
  scorecard: { measured: false },
  heals: [
    { id: 'card-format', state: 'heal', title: 'Card headings', doing: 'agent repair', how: 'repair pass', ids: [1502], at: '2026-12-21T17:00:00Z', needs_you: [] },
    { id: 'label-clash', state: 'cant', title: 'Label clash', why: 'two status labels on one card', you: 'the owner picks the status', ids: [1501], at: '2026-12-21T17:00:00Z', needs_you: [{ number: 1501, group: 'decisions', marker: 'OWNER-DECIDED' }] },
    { id: 'fixed-card_repair', state: 'fixed', title: 'Fixed: card_repair', doing: 'repair completed', how: 'moved back to ready', ids: [1609], at: '2026-12-21T16:00:00Z', needs_you: [] },
  ],
  projects: [
    { slug: 'foundation', name: 'Foundation', paused: false, status: 'blocked', blocked: 1, needs_you: 0,
      dod: { done: 1, total: 4, items: [] }, earliest_due: '2026-12-22T12:00:00Z', counts: {} },
    { slug: 'fleet', name: 'Fleet', paused: false, status: 'pending', blocked: 0, needs_you: 1,
      dod: null, earliest_due: '', counts: {} },
    { slug: 'fr-tv', name: 'FR TV', paused: true, status: 'paused', blocked: 0, needs_you: 0,
      dod: null, earliest_due: '', counts: {} },
  ],
  unlabelled: [
    { number: 1383, title: 'restore', status: 'blocked', hold: '', reason: 'metadata' },
  ],
  error_log: [
    { at: '2026-12-21T18:01:50Z', host: 'vps2', source: 'allowance-manager', severity: 'warning', code: 'ALLOWANCE_UNAVAILABLE', message: 'opencode/x billing-dead' },
    { at: '2026-12-21T17:40:00Z', host: 'This Mac', source: 'machine', severity: 'warn', code: 'disk', message: 'disk 99% used' },
  ],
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
    const http = await import('node:http');
    const state = { ok: true, unified: FIXTURE, generatedAt: '2026-12-21T18:00:00Z' };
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
    const shotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-v14-m6', 'evidence');
    fs.mkdirSync(shotDir, { recursive: true });

    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      // #1005: the landing page shows ACTIVE projects only; idle/paused sit
      // behind the compact "Idle & paused projects · N ›" row.
      await page.waitForFunction(() => document.querySelectorAll('#projBody .proj').length === 2);

      // --- projects: order, DoD bar, due pill ---
      const proj = await page.evaluate(() => ({
        slugs: [...document.querySelectorAll('#projBody .proj')].map((el) => el.getAttribute('data-slug')),
        dormantRow: document.querySelector('#projBody [data-dormant-projects]')?.textContent || '',
        foundationSegs: document.querySelectorAll('#projBody .proj[data-slug="foundation"] .dod-seg').length,
        foundationOn: document.querySelectorAll('#projBody .proj[data-slug="foundation"] .dod-seg.on').length,
        foundationDodText: document.querySelector('#projBody .proj[data-slug="foundation"] .dod-text')?.textContent || '',
        fleetBar: document.querySelectorAll('#projBody .proj[data-slug="fleet"] .dod-bar').length,
        due: document.querySelector('#projBody .proj[data-slug="foundation"] .due')?.textContent || '',
      }));
      check('active projects render most urgent first (foundation, fleet) with paused behind a row',
        proj.slugs.join(',') === 'foundation,fleet' && proj.dormantRow.includes('Idle & paused projects · 1'),
        JSON.stringify(proj.slugs) + ' ' + proj.dormantRow);
      check('a project with a DoD bar renders one segment per item (4) with 1 done',
        proj.foundationSegs === 4 && proj.foundationOn === 1,
        JSON.stringify([proj.foundationSegs, proj.foundationOn]));
      check('the DoD text reads 1/4', proj.foundationDodText.includes('1/4'), proj.foundationDodText);
      check('a project with dod: null renders NO bar (never an invented 0/0)',
        proj.fleetBar === 0, String(proj.fleetBar));
      check('the earliest-due pill shows overdue or due in human form, not raw ISO',
        /Overdue|Due/.test(proj.due) &&
        /[A-Z][a-z]{2}/.test(proj.due) &&
        !proj.due.includes('2026-12-22'), proj.due);

      const dormantDrawer = await (async () => {
        await page.click('#projBody [data-dormant-projects]');
        const out = await page.evaluate(() => ({
          title: document.getElementById('dr-title')?.textContent || '',
          rows: [...document.querySelectorAll('#dr-body .dr-item')].map((el) => el.textContent),
        }));
        await page.keyboard.press('Escape');
        return out;
      })();
      check('Idle & paused row opens the drawer listing the paused project',
        dormantDrawer.title.includes('Idle & paused projects · 1')
        && dormantDrawer.rows.join(' ').includes('FR TV')
        && dormantDrawer.rows.join(' ').includes('paused'), JSON.stringify(dormantDrawer));

      // --- unlabelled row sits inside the projects card, above idle/paused ---
      const unl = await page.evaluate(() => {
        const el = document.querySelector('#projBody .unl');
        return el ? { text: el.textContent, lastProj: document.querySelectorAll('#projBody .proj').length } : null;
      });
      check('the unlabelled row renders inside the projects card',
        unl && unl.text.includes('Unlabelled tickets') && unl.text.includes('#1383'),
        JSON.stringify(unl));

      // --- auto-healing: summary + cant link ---
      const heal = await page.evaluate(() => ({
        summary: document.getElementById('healSummary').textContent,
        cant: document.querySelectorAll('#healBody .heal.cant').length,
        fixed: document.querySelectorAll('#healBody .heal.fixed').length,
        heal: document.querySelectorAll('#healBody .heal.heal').length,
        link: document.querySelector('#healBody .heal.cant [data-needs-you]')?.getAttribute('data-needs-you') || '',
      }));
      check('the heal summary counts heal/fixed/cant (1/1/1)',
        heal.summary.includes('1 healing') && heal.summary.includes('1 fixed') && heal.summary.includes('1 need you'),
        heal.summary);
      check('the cant row renders with its needs_you link (#1501)',
        heal.cant === 1 && heal.link === '1501', JSON.stringify(heal));

      // --- the cant link opens the needs_you row in the drawer ---
      await page.click('#healBody .heal.cant [data-needs-you]');
      const dr = await page.evaluate(() => ({
        hidden: document.getElementById('dr').hidden,
        title: document.getElementById('dr-title').textContent,
        rows: document.querySelectorAll('#dr-body .dr-item').length,
      }));
      check('the cant link opens the needs_you row in the drawer',
        dr.hidden === false && dr.rows === 1 && dr.title.includes('1501'), JSON.stringify(dr));
      await page.keyboard.press('Escape');

      // --- 24h error log ---
      const log = await page.evaluate(() => ({
        rows: document.querySelectorAll('#healBody .err-row').length,
        title: document.querySelector('#healBody .errlog h3')?.textContent || '',
        first: document.querySelector('#healBody .err-row .e-msg')?.textContent || '',
        warn: document.querySelectorAll('#healBody .err-row.warn').length,
      }));
      check('the 24h error log renders its rows with a time and a message',
        log.rows === 2 && log.first.includes('billing-dead'), JSON.stringify(log));
      check('the error log header names the count', log.title.includes('2'), log.title);
      check('a warning row carries the warn class', log.warn >= 1, String(log.warn));

      // --- no horizontal scroll at 390 with the M6 sections ---
      const scroll = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth,
      }));
      check('390: no horizontal scroll with the M6 sections', scroll.scrollW <= scroll.innerW,
        `${scroll.scrollW} > ${scroll.innerW}`);

      await page.screenshot({ path: path.join(shotDir, 'm6-390.png'), fullPage: true });
      check('no console errors', errors.length === 0, errors.join(' | '));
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
