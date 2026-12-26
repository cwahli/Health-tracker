#!/usr/bin/env node
// #1012 / #1005: read-only live probe for the Fleet v14 deploy invariants.
//
// Catches exactly the failure that made the live page look stale after #1005:
//   * an old fleet-v14.html still being served (missing the UI markers), or
//   * a Mac-only partial snapshot clobbering VPS2's authoritative document.
//
// Usage:
//   node scripts/assert-fleet-v14-live-probe.mjs --selftest
//   node scripts/assert-fleet-v14-live-probe.mjs --html <fleet-v14.html> --unified <fleet-unified.json>
//   node scripts/assert-fleet-v14-live-probe.mjs --base http://127.0.0.1:8897 [--token-file <path>]
//
// No secrets are printed or stored; --token-file is only read into a request URL.
import fs from 'node:fs';
import path from 'node:path';

export const HTML_MARKERS = [
  '[hidden] { display: none !important; }',
  '.start-here[hidden] { display: none !important; }',
  'class="tip start-here"',
  'data-cron-filter=',
  'data-cron-category=',
  'class="cron-btn cron-delete"',
  'data-dormant-projects="1"',
  'data-agent-pool="1"',
  "window.addEventListener('pageshow', resumeLive)",
  "window.addEventListener('focus', resumeLive)",
  "cache: 'no-store'",
];

export const GATEWAY_MARKERS = [
  'MAC_STANDDOWN_MS',
  'mergeMacPartialUnified',
  'isMacOnlyUnified',
];

export function checkHtml(html) {
  const text = String(html || '');
  const missing = HTML_MARKERS.filter((m) => !text.includes(m));
  return { ok: missing.length === 0, missing, bytes: text.length };
}

export function checkGateway(source) {
  const text = String(source || '');
  const missing = GATEWAY_MARKERS.filter((m) => !text.includes(m));
  return { ok: missing.length === 0, missing };
}

export function checkUnified(data) {
  const doc = data && typeof data === 'object' && data.data && typeof data.data === 'object'
    ? data.data
    : data;
  if (!doc || typeof doc !== 'object') {
    return { ok: false, problems: ['unified document missing'], summary: null };
  }
  const problems = [];
  const warnings = [];
  if (doc.schema !== 'fleet-snapshot/v1') problems.push(`schema ${doc.schema}`);
  const machines = Array.isArray(doc.machines) ? doc.machines : [];
  const hosts = machines.map((m) => String(m && m.host || '').toLowerCase());
  const nonMac = hosts.filter((h) => h && h !== 'mac');
  // A Mac-only partial has zero non-Mac machines; a VPS2 producer degraded by
  // transient SSH reachability still has >=1 non-Mac machine plus pool/cron.
  if (nonMac.length < 1) problems.push(`no non-mac machines (${hosts.join(',') || 'none'}) — Mac partial clobber?`);
  else if (nonMac.length < 3) warnings.push(`only ${nonMac.length} non-mac machine(s) (${hosts.join(',')}) — producer host coverage degraded`);
  const pool = Array.isArray(doc.agent_pool) ? doc.agent_pool : [];
  if (pool.length === 0) problems.push('agent_pool empty (Mac partial clobber?)');
  const jobs = doc.cron && Array.isArray(doc.cron.jobs) ? doc.cron.jobs : [];
  if (jobs.length === 0) problems.push('cron.jobs empty');
  if (!doc.pipeline || typeof doc.pipeline !== 'object') problems.push('pipeline missing');
  return {
    ok: problems.length === 0,
    problems,
    warnings,
    summary: {
      generated_at: doc.generated_at || '',
      machines: hosts,
      agent_pool: pool.length,
      cron_jobs: jobs.length,
      needs_you: Array.isArray(doc.needs_you) ? doc.needs_you.length : null,
      watches: Array.isArray(doc.watches) ? doc.watches.length : null,
    },
  };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : '';
}

async function readFromBase(base, tokenFile) {
  const token = tokenFile ? fs.readFileSync(tokenFile, 'utf8').trim() : '';
  const suffix = token ? `?token=${encodeURIComponent(token)}` : '';
  const root = String(base).replace(/\/+$/, '');
  const page = await fetch(`${root}/fleet/app${suffix}`, { cache: 'no-store' });
  if (!page.ok) throw new Error(`GET /fleet/app returned ${page.status}`);
  const html = await page.text();
  const state = await fetch(`${root}/fleet/api/state${suffix}`, { cache: 'no-store' });
  if (!state.ok) throw new Error(`GET /fleet/api/state returned ${state.status}`);
  const stateJson = await state.json();
  return { html, unified: stateJson.unified, generatedAt: stateJson.generatedAt };
}

function selftest() {
  const repo = process.cwd();
  const liveHtml = fs.readFileSync(path.join(repo, 'src', 'miniapp', 'fleet-v14.html'), 'utf8');
  const liveGateway = fs.readFileSync(path.join(repo, 'scripts', 'tui-gateway.mjs'), 'utf8');
  const htmlOk = checkHtml(liveHtml);
  const gatewayOk = checkGateway(liveGateway);
  const good = checkUnified({
    data: {
      schema: 'fleet-snapshot/v1',
      generated_at: '2026-12-26T01:00:00Z',
      machines: [{ host: 'vps2' }, { host: 'vps3' }, { host: 'vps4' }, { host: 'mac' }],
      agent_pool: [{ model: 'a' }, { model: 'b' }],
      cron: { jobs: [{ id: 'a' }, { id: 'b' }] },
      pipeline: { stages: [] },
      needs_you: [],
      watches: [],
    },
  });
  const degraded = checkUnified({
    data: {
      schema: 'fleet-snapshot/v1',
      machines: [{ host: 'vps2' }],
      agent_pool: [{ model: 'a' }],
      cron: { jobs: [{ id: 'a' }] },
      pipeline: { stages: [] },
    },
  });
  const macPartial = checkUnified({
    data: {
      schema: 'fleet-snapshot/v1',
      machines: [{ host: 'mac' }],
      agents: [],
      needs_you: [],
    },
  });
  const legacyHtml = checkHtml('<!doctype html><button class="tip" id="heroTip" hidden></button>');
  const checks = [
    ['current fleet-v14.html carries all #1005 markers', htmlOk.ok, htmlOk.missing.join(',')],
    ['current tui-gateway.mjs carries Mac merge/stand-down', gatewayOk.ok, gatewayOk.missing.join(',')],
    ['VPS2-shaped unified document passes', good.ok, good.problems.join(',')],
    ['VPS2 with degraded host coverage passes with a warning', degraded.ok && degraded.warnings.length === 1,
      JSON.stringify(degraded.warnings)],
    ['Mac-only partial unified document fails', macPartial.ok === false, 'expected non-mac/agent_pool/cron problems'],
    ['pre-#1005 HTML fails', legacyHtml.ok === false, 'expected missing markers'],
  ];
  for (const [name, cond, detail] of checks) {
    console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && detail ? ` — ${detail}` : ''}`);
  }
  return checks.every(([, cond]) => cond) ? 0 : 1;
}

async function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const base = arg('--base');
  let html = '';
  let unified = null;
  if (base) {
    const got = await readFromBase(base, arg('--token-file'));
    html = got.html;
    unified = got.unified;
  } else {
    const htmlPath = arg('--html');
    const unifiedPath = arg('--unified');
    if (!htmlPath || !unifiedPath) {
      console.error('usage: --selftest | --base <url> [--token-file <path>] | --html <path> --unified <path>');
      return 2;
    }
    html = fs.readFileSync(htmlPath, 'utf8');
    const raw = JSON.parse(fs.readFileSync(unifiedPath, 'utf8'));
    unified = raw.data ? raw : { data: raw };
  }
  const h = checkHtml(html);
  const u = checkUnified(unified);
  console.log(JSON.stringify({ html: h, unified: u }, null, 2));
  return h.ok && u.ok ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error(`fleet-v14-live-probe: ${err.message}`);
    process.exit(1);
  });
}
