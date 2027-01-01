// #1555 M5 — the right-side drawer (#dr) with a back stack.
//
// Contract:
//   * a right-side overlay drawer opens from a hero group chip, a pipeline
//     stage, the agents card and the machines card
//   * it has a back stack: opening a second view pushes, #dback pops
//   * Escape and the scrim close it; focus returns to the trigger
//   * EVERY card count equals its drawer list count (same unified document)
//
// Run: node scripts/assert-fleet-v14-drawer.test.mjs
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

// ---- static: the drawer exists with its parts ------------------------------
check('the drawer element #dr exists with role=dialog',
  html.includes('id="dr"') && html.includes('role="dialog"'));
check('the drawer has a back button #dback and a close button #dclose',
  html.includes('id="dback"') && html.includes('id="dclose"'));
check('the drawer has a scrim #dr-scrim', html.includes('id="dr-scrim"'));
check('the page listens for Escape to close the drawer',
  html.includes("ev.key === 'Escape'"));
check('the drawer restores focus to the trigger on close',
  html.includes('drTrigger.focus()'));
check('the drawer keeps a back stack',
  html.includes('drStack') && html.includes('function drBack'));
check('drItem preserves ticket numbers when title is present',
  html.includes('class="dr-num"') && html.includes('dupRe.test(rawTitle)'));
check('watched rows use compact colored metrics and plain right-aligned status',
  html.includes('function watchedItemHtml') &&
  html.includes('function agentMetricsHtml') &&
  html.includes('dr-watch-status') &&
  html.includes("tokS < 30 ? 'metric-bad' : (tokS >= 100 ? 'metric-good' : 'metric-warn')") &&
  !html.includes("'<span class=\"watched-tag\">Watched · '") &&
  !html.includes('(est.)'));
check('Start here drawer uses consistent warn tone styling',
  /el\('heroTip'\)[\s\S]{0,700}tone:\s*'warn'/.test(html) &&
  html.includes('.drawer[data-tone="warn"] .dr-head h2') &&
  html.includes('.drawer[data-tone="warn"] .icon-btn:focus-visible') &&
  html.includes("setAttribute('data-tone'") &&
  html.includes("removeAttribute('data-tone')"));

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
      { id: 'done', count: 7, items: [] },
    ],
    counts: { ready: 2, 'in-progress': 1, done: 7, 'not-work': 40 },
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
    const http = await import('node:http');
    const state = { ok: true, unified: FIXTURE, generatedAt: '2026-12-21T16:00:00Z' };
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
    const shotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-v14-m5', 'evidence');
    fs.mkdirSync(shotDir, { recursive: true });

    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '3');

      // --- the drawer is hidden at rest ---
      const closed = await page.evaluate(() => document.getElementById('dr').hidden);
      check('drawer is hidden at rest', closed === true);

      // --- hero chip opens its group; the chip count == the drawer list count ---
      await page.click('#heroChips [data-group="frontier_reviews"]');
      const opened = await page.evaluate(() => ({
        hidden: document.getElementById('dr').hidden,
        title: document.getElementById('dr-title').textContent,
        count: document.querySelector('#dr-body .dr-count').textContent,
        items: document.querySelectorAll('#dr-body .dr-item').length,
        chip: document.querySelector('#heroChips [data-group="frontier_reviews"] b').textContent,
      }));
      check('clicking a hero chip opens the drawer', opened.hidden === false);
      check('the drawer title is the group label', opened.title === 'Reviews', opened.title);
      check('the drawer list count equals the chip count (1 == 1)',
        opened.items === 1 && opened.count.startsWith('1 ') && opened.chip === '1',
        JSON.stringify(opened));

      // --- Start here banner opens amber drawer with ticket numbers ---
      await page.evaluate(() => window.__fleetV14.closeDrawer());
      await page.click('#heroTip');
      const startView = await page.evaluate(() => {
        const dr = document.getElementById('dr');
        const firstTitle = document.querySelector('#dr-body .dr-item .t')?.textContent || '';
        const num = document.querySelector('#dr-body .dr-item .dr-num');
        const titleEl = document.getElementById('dr-title');
        const closeEl = document.getElementById('dclose');
        const tipB = document.querySelector('#heroTip b');
        const readWarn = () => ({
          theme: document.documentElement.dataset.theme || '',
          tipColor: tipB ? getComputedStyle(tipB).color : '',
          titleColor: getComputedStyle(titleEl).color,
          numColor: num ? getComputedStyle(num).color : '',
          closeColor: getComputedStyle(closeEl).color,
          closeOutlineColor: getComputedStyle(closeEl).outlineColor,
        });
        const prevTheme = document.documentElement.dataset.theme;
        document.documentElement.dataset.theme = 'light';
        const light = readWarn();
        document.documentElement.dataset.theme = 'dark';
        const dark = readWarn();
        if (prevTheme) document.documentElement.dataset.theme = prevTheme;
        else delete document.documentElement.dataset.theme;
        return {
          tone: dr.getAttribute('data-tone'),
          title: titleEl.textContent,
          firstTitle,
          lead: document.querySelector('#dr-body .why.warn')?.textContent || '',
          light,
          dark,
        };
      });
      check('Start here drawer sets data-tone="warn" and shows #1641 with its title',
        startView.tone === 'warn' &&
        startView.title === 'Start here · 3' &&
        startView.firstTitle.includes('#1641') &&
        startView.firstTitle.includes('G7 require pass'),
        JSON.stringify(startView));
      const sameAsTip = (s) =>
        Boolean(s.tipColor) &&
        s.titleColor === s.tipColor &&
        s.numColor === s.tipColor &&
        s.closeColor === s.tipColor &&
        s.closeOutlineColor === s.tipColor;
      check('Start here drawer matches active theme --warn in light and dark modes',
        sameAsTip(startView.light) &&
        startView.light.tipColor === 'rgb(161, 92, 0)' &&
        sameAsTip(startView.dark) &&
        startView.dark.tipColor === 'rgb(255, 181, 71)' &&
        startView.lead.includes('#1641'),
        JSON.stringify(startView));

      // --- back stack: open a second view, #dback pops, then closes ---
      await page.evaluate(() => window.__fleetV14.closeDrawer());
      // Open stage "ready" (2 items) then push agents (3 items).
      await page.click('#pipeStages [data-dr="ready"]');
      const stageTone = await page.evaluate(() => document.getElementById('dr').getAttribute('data-tone'));
      check('closing Start here clears data-tone on subsequent drawer views', stageTone === null, String(stageTone));
      const stage = await page.evaluate(() => ({
        title: document.getElementById('dr-title').textContent,
        items: document.querySelectorAll('#dr-body .dr-item').length,
        stageCount: document.querySelector('#pipeStages [data-dr="ready"] .n').textContent,
        backHidden: document.getElementById('dback').hidden,
      }));
      check('a pipeline stage opens its item list', stage.items === 2, JSON.stringify(stage));
      check('the stage drawer list count equals the stage count (2 == 2)',
        stage.items === Number(stage.stageCount));
      check('the back button is hidden with a single view', stage.backHidden === true);
      const backVis = await page.evaluate(() => {
        const b = document.getElementById('dback');
        const r = b.getBoundingClientRect();
        return { display: getComputedStyle(b).display, w: Math.round(r.width), h: Math.round(r.height) };
      });
      check('the back button is not rendered with a single view (computed)',
        backVis.display === 'none' && backVis.w === 0 && backVis.h === 0,
        JSON.stringify(backVis));

      await page.evaluate(() => window.__fleetV14.openDrawer({ title: 'Agents', rows: window.__fleetV14.state.unified.agents }));
      const pushed = await page.evaluate(() => ({
        depth: window.__fleetV14.drawerStack().length,
        backHidden: document.getElementById('dback').hidden,
        items: document.querySelectorAll('#dr-body .dr-item').length,
      }));
      check('a second view pushes onto the back stack', pushed.depth === 2, JSON.stringify(pushed));
      check('the back button shows once the stack has two views', pushed.backHidden === false);
      check('the agents drawer list count equals the agents card count (3 == 3)',
        pushed.items === 3);

      await page.click('#dback');
      const popped = await page.evaluate(() => ({
        depth: window.__fleetV14.drawerStack().length,
        title: document.getElementById('dr-title').textContent,
        hidden: document.getElementById('dr').hidden,
      }));
      check('#dback pops to the previous view', popped.depth === 1 && popped.title.startsWith('Ready'),
        JSON.stringify(popped));

      // --- Escape closes ---
      await page.keyboard.press('Escape');
      const afterEsc = await page.evaluate(() => ({
        hidden: document.getElementById('dr').hidden,
        scrim: document.getElementById('dr-scrim').hidden,
      }));
      check('Escape closes the drawer', afterEsc.hidden === true && afterEsc.scrim === true);

      // --- scrim closes ---
      await page.click('#pipeStages [data-dr="ready"]');
      // At 390px the drawer covers 92vw, so the scrim is the visible strip on
      // the left. Click there (the centre of the scrim sits under the drawer).
      await page.click('#dr-scrim', { position: { x: 6, y: 400 } });
      const afterScrim = await page.evaluate(() => document.getElementById('dr').hidden);
      check('clicking the scrim closes the drawer', afterScrim === true);

      // --- focus returns to the trigger ---
      await page.click('#heroChips [data-group="decisions"]');
      await page.keyboard.press('Escape');
      const focusBack = await page.evaluate(() => {
        var a = document.activeElement;
        return a ? (a.getAttribute('data-group') || a.id || a.tagName) : '';
      });
      check('focus returns to the trigger after close', focusBack === 'decisions', focusBack);

      // --- count parity across every stage, including a bounded item list ---
      const stageParity = await page.evaluate(() => {
        const out = [];
        const stages = window.__fleetV14.state.unified.pipeline.stages;
        for (const st of stages) {
          window.__fleetV14.openDrawer({ title: st.id, rows: st.items || [], count: st.count });
          const cardN = document.querySelector(`#pipeStages [data-dr="${st.id}"] .n`);
          const countLine = document.querySelector('#dr-body .dr-count').textContent;
          out.push({ id: st.id, card: cardN ? cardN.textContent : null,
                     count: st.count, items: (st.items || []).length,
                     line: countLine });
          window.__fleetV14.closeDrawer();
        }
        return out;
      });
      const badParity = stageParity.filter((s) => {
        const card = Number(s.card);
        const line = s.line;
        // The drawer must name the card's count; when the list is bounded it
        // says "showing N" rather than claiming the card count is wrong.
        if (s.items === s.count) return !line.startsWith(String(card) + ' item');
        return !(line.startsWith(String(card) + ' item') && line.includes('showing ' + s.items));
      });
      check('every stage drawer count equals its card count (all 7 stages)',
        badParity.length === 0, JSON.stringify(badParity));
      const doneRow = stageParity.find((s) => s.id === 'done');
      check('a bounded stage (done: 7, items []) says 7 items, showing 0',
        doneRow && doneRow.line.startsWith('7 items') && doneRow.line.includes('showing 0'),
        JSON.stringify(doneRow));

      // --- a machine row opens its full detail directly (no summary screen) ---
      const machCards = await page.evaluate(() => document.querySelectorAll('#machBody .mach').length);
      const machBodyTxt = await page.evaluate(() => document.getElementById('machBody').textContent);
      check('machine rows show CPU % by default', machCards === 2 && machBodyTxt.includes('%'), machBodyTxt);
      await page.click('#machBody .mach[data-host="mac"]');
      const mach = await page.evaluate(() => ({
        open: !document.getElementById('dr').hidden,
        title: document.getElementById('dr-title').textContent,
        items: document.querySelectorAll('#dr-body .dr-item').length,
        summaryList: document.querySelectorAll('#dr-body .mach-list').length,
        bodyText: document.getElementById('dr-body').textContent,
      }));
      check('clicking a machine row opens its full detail directly (no machine summary list)',
        machCards === 2 && mach.open && mach.summaryList === 0 && mach.title.includes('Mac') && mach.items > 0,
        JSON.stringify(mach));
      check('machine detail shows CPU % by default', mach.bodyText.includes('% used'), mach.bodyText.slice(0, 200));
      const machCpu = await page.evaluate(() => {
        const items = [...document.querySelectorAll('#dr-body .dr-item')];
        const cpu = items.find((i) => i.querySelector('.t')?.textContent === 'CPU');
        return cpu?.querySelector('.m')?.textContent || '';
      });
      check('machine detail CPU line does not repeat load or percent',
        (machCpu.match(/load\s+\d/g) || []).length <= 1 && (machCpu.match(/%/g) || []).length <= 1, machCpu);
      await page.keyboard.press('Escape');

      // --- drawer is a right-side overlay, not inline ---
      await page.click('#pipeStages [data-dr="ready"]');
      const geo = await page.evaluate(() => {
        const r = document.getElementById('dr').getBoundingClientRect();
        return { right: Math.round(r.right), width: Math.round(r.width),
                 innerW: window.innerWidth, position: getComputedStyle(document.getElementById('dr')).position };
      });
      check('the drawer is a fixed overlay on the right edge',
        geo.position === 'fixed' && geo.right === geo.innerW && geo.width <= geo.innerW,
        JSON.stringify(geo));
      await page.screenshot({ path: path.join(shotDir, 'drawer-390.png') });

      // --- keyboard activation: Enter on a role=button stage opens the drawer ---
      await page.evaluate(() => window.__fleetV14.closeDrawer());
      await page.focus('#pipeStages [data-dr="ready"]');
      await page.keyboard.press('Enter');
      const kbd = await page.evaluate(() => document.getElementById('dr').hidden);
      check('Enter on a stage opens the drawer', kbd === false);

      // --- focus trap: Tab stays inside the open drawer ---
      const trap = await page.evaluate(() => {
        const d = document.getElementById('dr');
        const inside = [];
        for (let i = 0; i < 8; i++) {
          const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true });
          document.dispatchEvent(ev);
          inside.push(d.contains(document.activeElement));
        }
        return inside;
      });
      check('Tab stays inside the open drawer (focus trap)', trap.every(Boolean),
        JSON.stringify(trap));
      await page.evaluate(() => window.__fleetV14.closeDrawer());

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
