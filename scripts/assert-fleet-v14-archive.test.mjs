// Project archive tier: the archived project leaves active + dormant lists,
// appears behind its own compact row, can be unarchived, and any project can
// be archived from its drawer and from Settings.
//
// Run: node scripts/assert-fleet-v14-archive.test.mjs
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { queueMacAction, createMacActionQueue } from './lib/fleet-status.mjs';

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
const statusSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'lib', 'fleet-status.mjs'), 'utf8');
const pushSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'fleet-snapshot-push.mjs'), 'utf8');

check('fleet-status accepts archived project tier',
  statusSrc.includes("['urgent', 'priority', 'normal', 'paused', 'archived']"),
  'archived tier missing from queue validation');
check('snapshot push forwards archived project tier',
  pushSrc.includes("['urgent', 'priority', 'normal', 'paused', 'archived']"),
  'archived tier missing from push validation');
check('page renders archived projects behind a compact row',
  html.includes('data-archived-projects="1"') && html.includes('function archivedProjectsView'));
check('page drawer and settings expose archive controls',
  html.includes('data-proj-archive') && html.includes('function isArchivedProject'));

{
  const q = createMacActionQueue();
  const okArchived = queueMacAction({ type: 'set_project_policy', slug: 'fleet', tier: 'archived' }, { queue: q });
  check('set_project_policy accepts fleet/archived', okArchived.ok === true);
}

const FIXTURE = {
  schema: 'fleet-snapshot/v1',
  generated_at: '2027-01-01T12:00:00Z',
  ageSec: 5,
  stale: false,
  pipeline: { stages: [], counts: {}, moves: {}, excluded: { not_work: 0, types: [] }, ready_by_hold: {} },
  needs_you: [], blocked_causes: [], awaiting_unset: [], agents: [], machines: [],
  scorecard: { measured: false }, heals: [], error_log: [],
  projects: [
    { slug: 'foundation', name: 'Foundation', paused: false, archived: false, status: 'pending',
      dod: null, earliest_due: '', counts: {} },
    { slug: 'fr-tv', name: 'FR TV', paused: true, archived: false, status: 'paused',
      dod: null, earliest_due: '', counts: {} },
    { slug: 'fleet', name: 'Fleet', paused: false, archived: true, status: 'archived',
      dod: null, earliest_due: '', counts: {} },
  ],
  unlabelled: [], allowance: { models: {} }, capacity: null,
};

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
    const posted = [];
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/fleet/v14' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/fleet/api/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, unified: FIXTURE, generatedAt: '2027-01-01T12:00:00Z' }));
      }
      if (u.pathname === '/fleet/api/settings' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          posted.push(JSON.parse(body || '{}'));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, action: { id: 'act-1' } }));
        });
        return;
      }
      if (u.pathname === '/fleet/api/events') { res.writeHead(204); return res.end(); }
      res.writeHead(204);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.querySelectorAll('#projBody .proj').length === 1);

      const landing = await page.evaluate(() => ({
        slugs: [...document.querySelectorAll('#projBody .proj')].map((el) => el.getAttribute('data-slug')),
        dormant: document.querySelector('#projBody [data-dormant-projects]')?.textContent || '',
        archived: document.querySelector('#projBody [data-archived-projects]')?.textContent || '',
      }));
      check('archived project is excluded from active list',
        landing.slugs.join(',') === 'foundation', JSON.stringify(landing));
      check('paused and archived projects each have their own compact row',
        landing.dormant.includes('Idle & paused projects · 1')
          && landing.archived.includes('Archived projects · 1'), JSON.stringify(landing));

      await page.click('#projBody [data-archived-projects]');
      await page.waitForFunction(() => /Archived projects/.test(document.getElementById('dr-title')?.textContent || ''));
      const drawer = await page.evaluate(() => ({
        title: document.getElementById('dr-title')?.textContent || '',
        text: document.getElementById('dr-body')?.textContent || '',
        hasUnarchive: !!document.querySelector('#dr-body [data-proj-archive="fleet"]'),
      }));
      check('archived row opens the archived drawer with the archived project',
        drawer.title.includes('Archived projects · 1') && drawer.text.includes('Fleet')
          && drawer.hasUnarchive, JSON.stringify(drawer));

      await page.click('#dr-body [data-proj-archive="fleet"]');
      await page.waitForFunction(() => (document.getElementById('archived-proj-msg')?.textContent || '').includes('queued'));
      check('unarchiving posts project_policy fleet->normal',
        posted.some((p) => p.kind === 'project_policy' && p.slug === 'fleet' && p.tier === 'normal'),
        JSON.stringify(posted));
      const rowGone = await page.evaluate(() => !document.querySelector('#dr-body [data-archived-slug="fleet"]'));
      check('unarchived row leaves the archived drawer', rowGone);
      await page.keyboard.press('Escape');

      // Project drawer: archive button posts tier=archived.
      await page.click('#projBody .proj[data-slug="foundation"]');
      await page.waitForFunction(() => !!document.querySelector('#dr-body [data-proj-archive="foundation"]'));
      await page.click('#dr-body [data-proj-archive="foundation"]');
      await page.waitForFunction(() => (document.getElementById('proj-policy-msg')?.textContent || '').includes('queued'));
      check('archiving from the project drawer posts project_policy foundation->archived',
        posted.some((p) => p.kind === 'project_policy' && p.slug === 'foundation' && p.tier === 'archived'),
        JSON.stringify(posted));
      await page.keyboard.press('Escape');

      // Settings: archive control exists alongside pause.
      await page.click('#btn-settings');
      await page.waitForFunction(() => !!document.querySelector('#dr-body [data-proj-archive="fleet"]'));
      const settingsControls = await page.evaluate(() => ({
        pause: !!document.querySelector('#dr-body [data-proj="fleet"]'),
        archive: !!document.querySelector('#dr-body [data-proj-archive="fleet"]'),
      }));
      check('Settings shows Pause and Archive for an active project',
        settingsControls.pause && settingsControls.archive, JSON.stringify(settingsControls));
      await page.keyboard.press('Escape');

      check('no console/page errors', errors.length === 0, JSON.stringify(errors.slice(0, 3)));
    } finally {
      await browser.close();
      server.close();
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
