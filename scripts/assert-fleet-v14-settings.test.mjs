// #1555 M7 — settings + authenticated mutations.
//
// Contract:
//   * POST /fleet/api/settings is AUTHENTICATED (same door as
//     /fleet/api/mac-action): an unauthenticated request is refused 401 —
//     never the unauthenticated /refresh-policy pattern (#1622).
//   * it queues one of four actions: set_refresh (15-300), set_project_policy
//     (slug + tier), set_dispatch (paused bool), owner_marker (issue + marker).
//   * an invalid payload is refused 400 and nothing is queued.
//   * the page's settings drawer opens from #btn-settings and posts the four
//     kinds; the owner marker asks for a confirm step first.
//
// Run: node scripts/assert-fleet-v14-settings.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from './tui-gateway.mjs';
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

// ---- static: the settings drawer exists --------------------------------
check('the page has a settings button and a settings view',
  html.includes('id="btn-settings"') && html.includes('function settingsView'));
check('the page posts to /fleet/api/settings',
  html.includes("'/fleet/api/settings'"));
check('the owner marker asks for a confirm step',
  html.includes("window.confirm('Post '"));
check('the refresh slider is bounded 15-300',
  html.includes('min="15" max="300"'));
check('the refresh control is named for Watched agents',
  html.includes('Watched agents refresh rate'));
check('Fleet state fetch uses no-store and credentials',
  html.includes("cache: 'no-store'") && html.includes("credentials: 'same-origin'"));
check('Fleet state fetch handles HTTP 401 explicitly',
  html.includes('res.status === 401') && html.includes('state.authExpired = true'));
check('Fleet header prioritizes auth expiry and offline states',
  html.includes('Session expired · tap to reload') && html.includes('Offline · retrying'));
check('Fleet auth renews through /web/token before TTL',
  html.includes("'/web/token'") && html.includes('600000') && html.includes('setTimeout(renewFleetAuth, 30000)'));
check('Fleet refresh reconnects on visibility and online',
  html.includes("document.addEventListener('visibilitychange'") && html.includes("window.addEventListener('online'")
    && html.includes('fetchState(true)') && html.includes('connectSse();'));

check('the Cron panel posts the existing settings action door',
  html.includes("kind: 'cron_change'") && html.includes("kind: 'cron_check'")
    && html.includes("kind: 'cron_pause'") && html.includes("kind: 'cron_refresh'"));
check('availability list uses Basic (not Simple) and has an icon refresh button',
  !html.includes("label: 'Simple'") && !html.includes("return 'Simple'") && html.includes("label: 'Basic'")
    && html.includes("id=\"availability-refresh\"") && html.includes('>\\u21bb</button>'));
check('expanded group drawer ranks models in use order and shows last check',
  html.includes('use order (first to last)') && html.includes('ap-rank-num')
    && html.includes("item('Last check'") && html.includes("apCheckStampText"));
check('compact allowance rows show window chips for every windowed pool and monthly detail remains available',
  html.includes("(p.poolId === 'agy' ? apAgyQuotaHtml(p) : apPoolWindowsHtml(p))")
    && html.includes('if (monthly) return apWindowRemainingPct(monthly)'));
// ---- 2027-01-01: Machines heading and Services filter tags ----
check('Machines heading and drawer drop the empty tap-a-machine hint',
  !html.includes('tap a machine for detail')
    && !html.includes('tap a machine for full detail')
    && html.includes('<h2><span>Machines</span></h2>'));
check('daemon and schedule counts move from the Services heading into the filter tags',
  !html.includes("' daemons \\u00b7 '")
    && !html.includes("' daemons · '")
    && html.includes("daemonBtn.textContent = 'Daemons ' + activeDaemons + '/' + daemons.length")
    && html.includes("schedBtn.textContent = 'Schedules ' + enabledNonSys")
    && html.includes("if (cnt) cnt.textContent = '';"));
check('#2188 the Allowance Tracker header has a Refresh button and live status',
  html.includes('id="allowance-refresh"') && html.includes('>Refresh</button>')
    && html.includes('id="allowance-check-status"')
    && html.includes('Checking\\u2026')
    && html.includes('auto-check paused 1h')
    && html.includes("kind: 'allowance_refresh'"));
check('#2188 the page auto-checks on open only when stale and pauses for 1h',
  html.includes('function maybeAutoAllowanceRefresh')
    && html.includes('function triggerAllowanceRefresh')
    && html.includes('ALLOWANCE_AUTO_KEY')
    && html.includes('Date.now() - t) >= 3600000')
    && html.includes('force: force === true'));
check('Cron actions carry the discovered systemd scope',
  html.includes('data-scope=')
    && html.includes("var scope = btn.getAttribute('data-scope') || 'system'")
    && fs.readFileSync(path.join(process.cwd(), 'scripts', 'tui-gateway.mjs'), 'utf8').includes("scope: parsed.scope"));
check('the Cron panel offers Delete for user jobs with a confirm step',
  html.includes("kind: 'cron_delete'") && html.includes('data-cron-delete=')
    && html.includes("window.confirm('Delete '")
    && html.includes("scope === 'user' ? '<button")
    && fs.readFileSync(path.join(process.cwd(), 'scripts', 'fleet-snapshot-push.mjs'), 'utf8').includes("'--action', 'delete'"));

// ---- #1027 static: agent badges, ticket refs, cost, filter, set-agent ----
check('#1027 the healthy Cron chip dot is green',
  html.includes('.chip-btn .gdot.ok { background: var(--ok); }')
    && html.includes('class="gdot ok"') && html.includes('data-cron="1"'));
check('#1027 the Cron panel shows agent badges and ticket refs',
  html.includes('data-agent-badge')
    && html.includes('https://github.com/cwah123/sage-prototypes/issues/')
    && html.includes('cron-ticket'));
check('#1027 the Cron panel has the Uses agent (N) filter',
  html.includes("'Uses agent (' + agentJobs.length + ')'")
    && html.includes("filter === 'agent'")
    && html.includes('jobUsesAgent(j)'));
check('#1027 the Cron panel renders honest cost strings',
  html.includes("'/run \\u00b7 $'") && html.includes(" total \\u00b7 '")
    && html.includes('Plan/free ($0 \\u00b7 ')
    && html.includes('>Unmeasured</div>'));
check('#1027 the Cron panel has an inline agent select',
  html.includes('data-cron-agent=')
    && html.includes("kind: 'cron_set_agent'")
    && html.includes("r.ok ? 'Delete queued'")
    && html.includes("msg.textContent = 'Saved'")
    && html.includes("sel.value = prev"));
const gatewaySrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'tui-gateway.mjs'), 'utf8');
const pushSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'fleet-snapshot-push.mjs'), 'utf8');
const statusSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'lib', 'fleet-status.mjs'), 'utf8');
check('#1027 the gateway routes kind=cron_set_agent to the queue',
  gatewaySrc.includes("kind === 'cron_set_agent'") && gatewaySrc.includes("type: 'cron_set_agent'"));
check('#2188 the gateway routes kind=allowance_refresh with force boolean',
  gatewaySrc.includes("kind === 'allowance_refresh'")
    && gatewaySrc.includes("type: 'allowance_refresh'")
    && gatewaySrc.includes('force: parsed.force === true'));
check('#2188 fleet-snapshot-push enforces the 1h cooldown and runs the check chain',
  pushSrc.includes("action.type === 'allowance_refresh'")
    && pushSrc.includes("'cooldown'")
    && pushSrc.includes('3600 * 1000')
    && pushSrc.includes('nextAutoCheckAt')
    && pushSrc.includes("'--apply'")
    && pushSrc.includes("'--sniff-errors'")
    && pushSrc.includes("'publish'")
    && pushSrc.includes('last_allowance_check_at')
    && statusSrc.includes("'allowance_refresh'")
    && statusSrc.includes('lastAllowanceCheckAt'));
check('#1027 set-agent travels to the gh-mirror /cron/action writer',
  pushSrc.includes("action.type === 'cron_set_agent'")
    && pushSrc.includes("action: 'set-agent'")
    && pushSrc.includes('http://127.0.0.1:8792/cron/action')
    && pushSrc.includes("'--action', 'set-agent'")
    && statusSrc.includes("'cron_set_agent'"));

// ---- queue validation ---------------------------------------------------
{
  const q = createMacActionQueue();
  const okRefresh = queueMacAction({ type: 'set_refresh', interval_s: 45 }, { queue: q });
  check('set_refresh accepts 45s', okRefresh.ok === true);
  const badRefresh = queueMacAction({ type: 'set_refresh', interval_s: 5 }, { queue: q });
  check('set_refresh refuses 5s (below 15)', badRefresh.ok === false);
  const badRefresh2 = queueMacAction({ type: 'set_refresh', interval_s: 301 }, { queue: q });
  check('set_refresh refuses 301s (above 300)', badRefresh2.ok === false);
  const okProj = queueMacAction({ type: 'set_project_policy', slug: 'fleet', tier: 'paused' }, { queue: q });
  check('set_project_policy accepts fleet/paused', okProj.ok === true);
  const badProj = queueMacAction({ type: 'set_project_policy', slug: 'fleet', tier: 'vibes' }, { queue: q });
  check('set_project_policy refuses an unknown tier', badProj.ok === false);
  const okDispatch = queueMacAction({ type: 'set_dispatch', paused: true }, { queue: q });
  check('set_dispatch accepts paused=true', okDispatch.ok === true);
  const badDispatch = queueMacAction({ type: 'set_dispatch', paused: 'yes' }, { queue: q });
  check('set_dispatch refuses a non-boolean', badDispatch.ok === false);
  const okWatch = queueMacAction({ type: 'set_watch', on: true }, { queue: q });
  check('set_watch accepts on=true', okWatch.ok === true);
  const badWatch = queueMacAction({ type: 'set_watch', on: 'yes' }, { queue: q });
  check('set_watch refuses a non-boolean', badWatch.ok === false);
  const okAllowanceForce = queueMacAction({
    type: 'allowance_refresh', force: true, actor: 'test'
  }, { queue: q });
  check('allowance_refresh accepts force=true',
    okAllowanceForce.ok === true && okAllowanceForce.action?.force === true);
  const okAllowanceAuto = queueMacAction({
    type: 'allowance_refresh', force: false, actor: 'test'
  }, { queue: q });
  check('allowance_refresh defaults force=false',
    okAllowanceAuto.ok === true && okAllowanceAuto.action?.force === false);
  const badAllowanceForce = queueMacAction({
    type: 'allowance_refresh', force: 'yes', actor: 'test'
  }, { queue: q });
  check('allowance_refresh refuses a non-boolean force', badAllowanceForce.ok === false);
  const okCronChange = queueMacAction({
    type: 'cron_change', machine: 'dell', job: 'digest.timer',
    interval_s: 600, actor: 'test'
  }, { queue: q });
  check('cron_change accepts an allowlist-shaped action', okCronChange.ok === true);
  const retiredCronChange = queueMacAction({
    type: 'cron_change', machine: 'vps2', job: 'digest.timer',
    interval_s: 600, actor: 'test'
  }, { queue: q });
  check('cron_change refuses the retired vps2 machine', retiredCronChange.ok === false);
  const badCronChange = queueMacAction({
    type: 'cron_change', machine: 'dell', job: 'digest.timer',
    interval_s: 5, actor: 'test'
  }, { queue: q });
  check('cron_change refuses an interval below the panel floor', badCronChange.ok === false);
  const okCronCheck = queueMacAction({
    type: 'cron_check', machine: 'dell', job: 'digest.timer', actor: 'test'
  }, { queue: q });
  check('cron_check accepts one run-now action', okCronCheck.ok === true);
  const duplicateCronCheck = queueMacAction({
    type: 'cron_check', machine: 'dell', job: 'digest.timer', actor: 'test'
  }, { queue: q });
  check('cron_check deduplicates an already queued run-now', duplicateCronCheck.ok === false);
  const okCronDelete = queueMacAction({
    type: 'cron_delete', machine: 'vps4', job: 'orphan-old.timer', scope: 'user', actor: 'test'
  }, { queue: q });
  check('cron_delete accepts one user-scope timer', okCronDelete.ok === true);
  const badCronDelete = queueMacAction({
    type: 'cron_delete', machine: 'vps4', job: 'fstrim.timer', scope: 'system', actor: 'test'
  }, { queue: q });
  check('cron_delete refuses a system-scope job', badCronDelete.ok === false);
  const okMarker = queueMacAction({ type: 'owner_marker', number: 1555, marker: 'OWNER-APPROVED' }, { queue: q });
  check('owner_marker accepts OWNER-APPROVED on #1555', okMarker.ok === true);
  const badMarker = queueMacAction({ type: 'owner_marker', number: 1555, marker: 'lowercase' }, { queue: q });
  check('owner_marker refuses a lowercase marker', badMarker.ok === false);
  const okSetAgent = queueMacAction({
    type: 'cron_set_agent', machine: 'dell', job: 'digest.timer',
    agent: 'opencode:big-pickle', actor: 'test'
  }, { queue: q });
  check('cron_set_agent accepts a known agent id and defaults scope to user',
    okSetAgent.ok === true && okSetAgent.action?.scope === 'user'
      && okSetAgent.action?.agent === 'opencode:big-pickle');
  const badSetAgent = queueMacAction({
    type: 'cron_set_agent', machine: 'dell', job: 'digest.timer',
    agent: 'evil:../../bin/sh', actor: 'test'
  }, { queue: q });
  check('cron_set_agent refuses a traversal agent id', badSetAgent.ok === false);
  const badSetAgent2 = queueMacAction({
    type: 'cron_set_agent', machine: 'dell', job: 'digest.timer',
    agent: 'opencode:bad;rm -rf /', actor: 'test'
  }, { queue: q });
  check('cron_set_agent refuses shell metacharacters in the agent id', badSetAgent2.ok === false);
  const badSetAgent3 = queueMacAction({
    type: 'cron_set_agent', machine: 'dell', job: '../escape',
    agent: 'opencode:big-pickle', actor: 'test'
  }, { queue: q });
  check('cron_set_agent refuses an invalid job name', badSetAgent3.ok === false);
}

// ---- the gateway route: authenticated, queues, validates -----------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-settings-'));
const env = {
  FLEET_TEST_AUTH: '1',
  FLEET_SNAPSHOT_CACHE_PATH: path.join(tmp, 'snap.json'),
  FLEET_UNIFIED_CACHE_PATH: path.join(tmp, 'unified.json'),
  FLEET_MAC_ACTION_QUEUE_PATH: path.join(tmp, 'actions.json'),
};
const handle = createGateway({ env, log: () => {} });

function fakeRes() {
  const res = {
    statusCode: 0, headers: null, body: '',
    writeHead(code, headers) { res.statusCode = code; res.headers = headers; },
    write(chunk) { res.body += String(chunk); },
    end(body) { if (body !== undefined) res.body += String(body); res.finished = true; },
  };
  return res;
}
function post(payload, { auth = true } = {}) {
  return new Promise((resolve) => {
    const res = fakeRes();
    const req = {
      method: 'POST',
      url: '/fleet/api/settings',
      headers: { 'content-type': 'application/json' },
      on(event, cb) {
        if (event === 'data') cb(JSON.stringify(payload));
        if (event === 'end') cb();
      },
    };
    const origEnd = res.end;
    res.end = (body) => { origEnd.call(res, body); resolve(res); };
    if (!auth) {
      // Same gateway, but with test auth off: the route must refuse.
      const strict = createGateway({ env: { ...env, FLEET_TEST_AUTH: '' }, log: () => {} });
      strict(req, res);
      return;
    }
    handle(req, res);
  });
}

const unauth = await post({ kind: 'refresh', interval_s: 45 }, { auth: false });
check('an unauthenticated settings POST is refused 401', unauth.statusCode === 401, String(unauth.statusCode));

const refresh = await post({ kind: 'refresh', interval_s: 45 });
check('an authenticated refresh POST answers 200', refresh.statusCode === 200, refresh.body.slice(0, 120));
check('the refresh action is queued with interval_s 45',
  JSON.parse(refresh.body).action?.type === 'set_refresh'
  && JSON.parse(refresh.body).action?.interval_s === 45);

const allowanceRefresh = await post({
  kind: 'allowance_refresh', force: true, actor: 'test'
});
check('#2188 an authenticated allowance_refresh POST queues force=true',
  allowanceRefresh.statusCode === 200
    && JSON.parse(allowanceRefresh.body).action?.type === 'allowance_refresh'
    && JSON.parse(allowanceRefresh.body).action?.force === true);
const allowanceAuto = await post({
  kind: 'allowance_refresh', actor: 'test'
});
check('#2188 an allowance_refresh POST without force queues force=false',
  allowanceAuto.statusCode === 200
    && JSON.parse(allowanceAuto.body).action?.type === 'allowance_refresh'
    && JSON.parse(allowanceAuto.body).action?.force === false);
const cronChange = await post({
  kind: 'cron_change', machine: 'dell', job: 'digest.timer',
  interval_s: 600, actor: 'test'
});
check('an authenticated cron_change POST queues the action',
  cronChange.statusCode === 200
    && JSON.parse(cronChange.body).action?.type === 'cron_change'
    && JSON.parse(cronChange.body).action?.interval_s === 600);
const cronCheck = await post({
  kind: 'cron_check', machine: 'dell', job: 'digest.timer', actor: 'test'
});
check('an authenticated cron_check POST queues one run-now action',
  cronCheck.statusCode === 200
    && JSON.parse(cronCheck.body).action?.type === 'cron_check');
const cronDelete = await post({
  kind: 'cron_delete', machine: 'vps4', job: 'orphan-old.timer', scope: 'user', actor: 'test'
});
check('an authenticated cron_delete POST queues the delete action',
  cronDelete.statusCode === 200
    && JSON.parse(cronDelete.body).action?.type === 'cron_delete'
    && JSON.parse(cronDelete.body).action?.scope === 'user');
const badCronDeletePost = await post({
  kind: 'cron_delete', machine: 'vps4', job: 'fstrim.timer', scope: 'system', actor: 'test'
});
check('a system-scope cron_delete POST is refused 400', badCronDeletePost.statusCode === 400,
  String(badCronDeletePost.statusCode));
const setAgentPost = await post({
  kind: 'cron_set_agent', machine: 'dell', job: 'digest.timer', scope: 'system',
  agent: 'opencode:big-pickle', actor: 'test'
});
check('an authenticated cron_set_agent POST queues the agent change',
  setAgentPost.statusCode === 200
    && JSON.parse(setAgentPost.body).action?.type === 'cron_set_agent'
    && JSON.parse(setAgentPost.body).action?.agent === 'opencode:big-pickle'
    && JSON.parse(setAgentPost.body).action?.scope === 'system');
const badSetAgentPost = await post({
  kind: 'cron_set_agent', machine: 'dell', job: 'digest.timer',
  agent: 'not-an-agent', actor: 'test'
});
check('a cron_set_agent POST with an unknown agent is refused 400',
  badSetAgentPost.statusCode === 400, String(badSetAgentPost.statusCode));

const bad = await post({ kind: 'refresh', interval_s: 5 });
check('an out-of-range refresh is refused 400 and not queued', bad.statusCode === 400, String(bad.statusCode));

const unknown = await post({ kind: 'nonsense' });
check('an unknown settings kind is refused 400', unknown.statusCode === 400);

const marker = await post({ kind: 'owner_marker', number: 1555, marker: 'OWNER-APPROVED' });
check('an owner_marker POST queues the marker action',
  marker.statusCode === 200 && JSON.parse(marker.body).action?.marker === 'OWNER-APPROVED');

const queueOnDisk = JSON.parse(fs.readFileSync(env.FLEET_MAC_ACTION_QUEUE_PATH, 'utf8'));
check('the queue on disk holds the queued actions (refresh + marker)',
  queueOnDisk.actions.some((a) => a.type === 'set_refresh')
  && queueOnDisk.actions.some((a) => a.type === 'owner_marker'));

// ---- the page: the settings drawer opens and posts ----------------------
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
    const FIXTURE = {
      schema: 'fleet-snapshot/v1', generated_at: '2026-12-21T19:00:00Z', ageSec: 5, stale: false,
      refreshIntervalSec: 45,
      cron: {
        jobs: [
          { id: 'orphan-old.timer', name: 'orphan-old.timer', machine: 'vps4', scope: 'user',
            kind: 'systemd.timer', paused: true, enabled: false, changeable: false, description: 'one-off' },
          { id: 'fstrim.timer', name: 'fstrim.timer', machine: 'vps4', scope: 'system',
            kind: 'systemd.timer', paused: false, enabled: true, changeable: false, description: 'OS timer' },
          { id: 'agent-cost.timer', name: 'agent-cost.timer', machine: 'dell', scope: 'system',
            kind: 'systemd.timer', paused: false, enabled: true, changeable: false,
            uses_agent: true, agent_tool: 'opencode', agent_model: 'big-pickle',
            agent_configurable: true, cost_source: 'opencode_db',
            cost_per_run_usd: 0.1234, total_cost_usd: 12.34, run_count: 100,
            ticket_refs: ['#1908'], description: 'agent job with measured cost' },
          { id: 'agent-plan.timer', name: 'agent-plan.timer', machine: 'dell', scope: 'user',
            kind: 'systemd.timer', paused: false, enabled: true, changeable: false,
            uses_agent: true, agent_tool: 'opencode', agent_model: 'big-pickle',
            agent_configurable: false, cost_source: 'plan_included',
            tokens_in: 1000, tokens_out: 200, run_count: 5,
            ticket_refs: ['#1027'], description: 'agent job on a plan' },
          { id: 'agent-unmeasured.timer', name: 'agent-unmeasured.timer', machine: 'mac', scope: 'user',
            kind: 'systemd.timer', paused: false, enabled: true, changeable: false,
            uses_agent: true, agent_tool: 'pi', agent_model: 'sonnet',
            agent_configurable: true, cost_source: 'unknown', run_count: 3,
            ticket_refs: [], description: 'agent job with no cost reading' },
          { id: 'plain.timer', name: 'plain.timer', machine: 'dell', scope: 'user',
            kind: 'systemd.timer', paused: false, enabled: true, changeable: false,
            uses_agent: false, description: 'plain cron job' },
        ],
        available_agents: [
          { value: 'opencode:big-pickle', label: 'opencode / big-pickle', status: 'available' },
          { value: 'pi:sonnet', label: 'pi / sonnet', status: 'available' },
        ],
        history: [],
      },
      watches: [
        { id: 'watch-453', target: { host: 'vps2', tool: 'opencode', sessionId: 'ses_a', ticket: '453' }, state: 'busy', remindersUsed: 1, reminderLimit: 3 }],
      pipeline: { stages: [], counts: {}, moves: { merged_today: 0, done_24h: 0 },
        excluded: { not_work: 0, types: [] }, ready_by_hold: {} },
      needs_you: [], blocked_causes: [], awaiting_unset: [], agents: [], machines: [],
      services: Array.from({ length: 24 }, (_, i) => ({ id: 'svc-' + i, label: 'svc-' + i, host: 'dell', state: 'active' })),
      scorecard: { measured: false }, heals: [], error_log: [],
      projects: [{ slug: 'fleet', name: 'Fleet', paused: false, dod: null }],
      unlabelled: [], allowance: { models: {} }, capacity: null,
      agent_priority: {
        schema: 'agent-priority/v1', generated_at_iso: '2026-12-21T19:00:00Z',
        last_allowance_check_at: '2026-12-20T00:00:00Z',
        recommended_next: {}, by_tag: {}, models: [], empty_models: [], grouped_priority: [],
        groups: { free_pool: [], paid_subscriptions: [], payg: [], human_only_unclassified_blocked: [] },
        pools: { 'free-pi': { tier: 'free', status: 'quota_exhausted', observed_at: '2026-12-20T00:00:00Z' } },
      },
    };
    const posted = [];
    let stateRequests = 0;
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/fleet/v14' || u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      if (u.pathname === '/fleet/api/state') {
        if (u.searchParams.get('expired') === '1') {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'session expired' }));
        }
        stateRequests += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, unified: FIXTURE, generatedAt: '2026-12-21T19:00:00Z' }));
      }
      if (u.pathname === '/fleet/api/settings' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          posted.push(parsed);
          if (parsed.kind === 'cron_set_agent' && parsed.job === 'agent-unmeasured.timer') {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'refused test' }));
            return;
          }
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
    const shotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-v14-m7', 'evidence');
    fs.mkdirSync(shotDir, { recursive: true });

    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      let expectedRefusal400 = 0;
      page.on('console', (m) => {
        if (m.type() !== 'error') return;
        // The refusal check deliberately makes the fixture answer 400; the
        // browser logs that one failed request. Any other error is a failure.
        if (/status of 400/.test(m.text()) && String(m.location()?.url || '').includes('/fleet/api/settings')) {
          expectedRefusal400 += 1;
          return;
        }
        errors.push(m.text());
      });
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await page.goto(`${base}/fleet/v14`);
      await page.waitForFunction(() => document.getElementById('heroCount')?.textContent === '0');
      await page.waitForFunction(() => !!document.getElementById('allowance-refresh'));
      const allowanceUi = await page.evaluate(() => {
        const btn = document.getElementById('allowance-refresh');
        const status = document.getElementById('allowance-check-status');
        return {
          exists: !!btn, text: btn?.textContent.trim() || '',
          visible: !!btn && btn.offsetParent !== null,
          status: status?.textContent.trim() || '',
        };
      });
      check('#2188 the Allowance Tracker header shows a visible Refresh button',
        allowanceUi.exists && allowanceUi.visible && allowanceUi.text === 'Refresh', JSON.stringify(allowanceUi));
      await page.waitForTimeout(250);
      check('#2188 a stale last_allowance_check_at auto-triggers force=false on page open',
        posted.some((p) => p.kind === 'allowance_refresh' && p.force === false), JSON.stringify(posted));
      const svcUi = await page.evaluate(() => ({
        headerCount: document.getElementById('svcCount')?.textContent.trim() || '',
        daemons: document.querySelector('#svcFilters [data-svc-filter="daemons"]')?.textContent.trim() || '',
        schedules: document.querySelector('#svcFilters [data-svc-filter="schedules"]')?.textContent.trim() || '',
        machTitle: document.querySelector('#machCard h2')?.textContent.trim() || '',
      }));
      check('daemon and schedule counts live in the filter tags, not the header',
        svcUi.headerCount === '' && svcUi.daemons === 'Daemons 24/24'
          && /^Schedules \d+$/.test(svcUi.schedules),
        JSON.stringify(svcUi));
      check('Machines heading has no tap-a-machine hint',
        svcUi.machTitle === 'Machines', JSON.stringify(svcUi));
      const statusBeforeClick = await page.evaluate(() => document.getElementById('allowance-check-status')?.textContent.trim() || '');
      check('#2188 live status shows Checking while a refresh is in flight',
        /Checking/.test(statusBeforeClick), statusBeforeClick);
      await page.click('#allowance-refresh');
      await page.waitForTimeout(150);
      check('#2188 clicking Refresh posts allowance_refresh with force=true',
        posted.some((p) => p.kind === 'allowance_refresh' && p.force === true), JSON.stringify(posted));

      await page.click('#btn-settings');
      const opened = await page.evaluate(() => ({
        hidden: document.getElementById('dr').hidden,
        title: document.getElementById('dr-title').textContent,
        hasRefresh: !!document.querySelector('#dr-body #set-refresh'),
        hasDispatch: !!document.querySelector('#dr-body #set-dispatch-pause'),
        hasProject: !!document.querySelector('#dr-body [data-proj="fleet"]'),
        hasMarker: !!document.querySelector('#dr-body #set-marker-confirm'),
      }));
      check('the settings button opens the drawer titled Settings',
        opened.hidden === false && opened.title === 'Settings', JSON.stringify(opened));
      const markerOpts = await page.evaluate(() =>
        [...document.querySelectorAll('#dr-body #set-marker-kind option')].map((o) => o.value));
      check('the marker select offers all six allowlisted markers',
        markerOpts.length === 6 && markerOpts.includes('FRONTIER-REVIEW') && markerOpts.includes('REVIEW-OK'),
        JSON.stringify(markerOpts));
      check('the settings drawer has refresh, dispatch, project and marker controls',
        opened.hasRefresh && opened.hasDispatch && opened.hasProject && opened.hasMarker,
        JSON.stringify(opened));

      // refresh save posts kind=refresh
      await page.evaluate(() => { document.getElementById('set-refresh').value = '60'; });
      await page.click('#set-refresh-save');
      await page.waitForFunction(() => document.getElementById('set-refresh-msg')?.textContent.includes('queued'));
      check('saving the refresh posts kind=refresh with the interval',
        posted.some((p) => p.kind === 'refresh' && p.interval_s === 60), JSON.stringify(posted));

      // the Watch toggle posts kind=watch (never the #102 dispatch switch)
      await page.click('#set-watch-toggle');
      await page.waitForFunction(() => document.getElementById('set-watch-msg')?.textContent.includes('queued'));
      check('the Watch toggle posts kind=watch on=true (not dispatch)',
        posted.some((p) => p.kind === 'watch' && p.on === true)
        && !posted.some((p) => p.kind === 'dispatch' && p.paused === false),
        JSON.stringify(posted));

      // dispatch pause posts kind=dispatch paused=true
      await page.click('#set-dispatch-pause');
      await page.waitForFunction(() => document.getElementById('set-dispatch-msg')?.textContent.includes('queued'));
      check('pausing dispatch posts kind=dispatch paused=true',
        posted.some((p) => p.kind === 'dispatch' && p.paused === true), JSON.stringify(posted));

      // project pause posts kind=project_policy
      await page.click('#dr-body [data-proj="fleet"]');
      await page.waitForFunction(() => document.getElementById('set-proj-msg')?.textContent.includes('queued'));
      check('pausing a project posts kind=project_policy fleet->paused',
        posted.some((p) => p.kind === 'project_policy' && p.slug === 'fleet' && p.tier === 'paused'),
        JSON.stringify(posted));

      // owner marker: confirm step is required (dialog dismissed -> nothing posted)
      let before = posted.length;
      page.once('dialog', (d) => d.dismiss());
      await page.fill('#set-marker-num', '1555');
      await page.click('#set-marker-confirm');
      await page.waitForTimeout(200);
      check('dismissing the confirm step posts no owner marker', posted.length === before);

      page.once('dialog', (d) => d.accept());
      await page.click('#set-marker-confirm');
      await page.waitForFunction(() => document.getElementById('set-marker-msg')?.textContent.includes('queued'));
      check('accepting the confirm step posts kind=owner_marker OWNER-APPROVED #1555',
        posted.some((p) => p.kind === 'owner_marker' && p.number === 1555 && p.marker === 'OWNER-APPROVED'),
        JSON.stringify(posted));

      // Cron delete: user jobs only, with a confirm step.
      // #1005: orphan-old.timer is paused, so switch to the Paused filter pill.
      await page.keyboard.press('Escape');
      await page.click('[data-cron]');
      await page.click('#dr-body [data-cron-filter="paused"]');
      await page.waitForFunction(() => !!document.querySelector('#dr-body [data-cron-delete="orphan-old.timer"]'));
      const deleteBtns = await page.evaluate(() => ({
        user: document.querySelectorAll('#dr-body [data-cron-delete="orphan-old.timer"]').length,
        system: document.querySelectorAll('#dr-body [data-cron-delete="fstrim.timer"]').length,
      }));
      check('the Cron drawer shows Delete only for the user-scope timer',
        deleteBtns.user === 1 && deleteBtns.system === 0, JSON.stringify(deleteBtns));
      await page.evaluate(() => {
        const row = document.querySelector('#dr-body [data-cron-row="orphan-old.timer"]');
        if (row) row.open = true;
      });
      before = posted.length;
      page.once('dialog', (d) => d.dismiss());
      await page.click('#dr-body [data-cron-delete="orphan-old.timer"]');
      await page.waitForTimeout(200);
      check('dismissing the delete confirm posts nothing', posted.length === before);
      page.once('dialog', (d) => d.accept());
      await page.click('#dr-body [data-cron-delete="orphan-old.timer"]');
      await page.waitForFunction(() => document.getElementById('cron-refresh-msg')?.textContent.includes('Delete queued'));
      check('accepting the delete confirm posts kind=cron_delete for the user timer',
        posted.some((p) => p.kind === 'cron_delete' && p.machine === 'vps4'
          && p.job === 'orphan-old.timer' && p.scope === 'user'),
        JSON.stringify(posted));

      // #1027: green Cron chip dot, agent filter, badges, cost, select.
      const chipDot = await page.evaluate(() => {
        const dot = document.querySelector('.chip-btn[data-cron] .gdot.ok');
        const ref = document.createElement('span');
        ref.style.background = 'var(--ok)';
        document.body.appendChild(ref);
        const dotColor = dot ? getComputedStyle(dot).backgroundColor : '';
        const okColor = getComputedStyle(ref).backgroundColor;
        ref.remove();
        return { dotColor, okColor, chipClass: dot?.parentElement?.className || '' };
      });
      check('#1027 the Cron chip healthy dot is rendered in var(--ok)',
        chipDot.dotColor === chipDot.okColor && chipDot.dotColor !== ''
          && !String(chipDot.chipClass).includes('zero'), JSON.stringify(chipDot));

      await page.click('#dr-body [data-cron-filter="agent"]');
      await page.waitForFunction(() => document.querySelectorAll('#dr-body [data-cron-job]').length === 3);
      const agentUi = await page.evaluate(() => {
        const q = (s) => document.querySelector(s);
        const qa = (s) => [...document.querySelectorAll(s)];
        return {
          filterLabel: qa('#dr-body [data-cron-filter]').map((b) => b.textContent.trim()).find((t) => t.startsWith('Uses agent')),
          rows: qa('#dr-body [data-cron-job]').map((r) => r.getAttribute('data-cron-job')),
          badges: qa('#dr-body [data-agent-badge]').map((b) => b.textContent.trim()),
          tickets: qa('#dr-body .cron-ticket').map((a) => ({ text: a.textContent.trim(), href: a.getAttribute('href') || '' })),
          costs: qa('#dr-body .cron-cost').map((c) => ({ source: c.getAttribute('data-cost-source'), text: c.textContent.trim() })),
          selects: qa('#dr-body select[data-cron-agent]').map((s) => ({
            key: s.getAttribute('data-cron-agent'),
            value: s.value,
            options: [...s.options].map((o) => o.value),
          })),
          summary: q('#cron-agent-summary')?.textContent.trim() || '',
          plainRow: !!q('#dr-body [data-cron-job="plain.timer"]'),
        };
      });
      check('#1027 the Uses agent (N) filter shows its count and only agent rows',
        agentUi.filterLabel === 'Uses agent (3)'
          && agentUi.rows.length === 3 && agentUi.rows.includes('agent-cost.timer')
          && agentUi.rows.includes('agent-plan.timer') && agentUi.rows.includes('agent-unmeasured.timer')
          && agentUi.plainRow === false, JSON.stringify(agentUi));
      check('#1027 agent rows show Agent badges with tool/model',
        agentUi.badges.length === 3
          && agentUi.badges.includes('Agent · opencode/big-pickle')
          && agentUi.badges.includes('Agent · pi/sonnet'), JSON.stringify(agentUi.badges));
      check('#1027 ticket_refs render as issue links',
        agentUi.tickets.some((t) => t.text === '#1908' && t.href.endsWith('/issues/1908'))
          && agentUi.tickets.some((t) => t.text === '#1027' && t.href.endsWith('/issues/1027')),
        JSON.stringify(agentUi.tickets));
      check('#1027 the three cost states are rendered honestly',
        agentUi.costs.some((c) => c.source === 'opencode_db' && c.text === '$0.1234/run · $12.34 total · 100 runs')
          && agentUi.costs.some((c) => c.source === 'plan_included' && c.text === 'Plan/free ($0 · 1200 tok · 5 runs)')
          && agentUi.costs.some((c) => c.source === 'unmeasured' && c.text === 'Unmeasured'),
        JSON.stringify(agentUi.costs));
      check('#1027 the agent summary totals measured cost and runs',
        agentUi.summary.includes('Agent-backed 3') && agentUi.summary.includes('measured $12.34')
          && agentUi.summary.includes('108 runs') && agentUi.summary.includes('plan/free 1')
          && agentUi.summary.includes('unmeasured 1'), agentUi.summary);
      check('#1027 the agent select offers available agents and marks the current one',
        agentUi.selects.length === 2
          && agentUi.selects.some((s) => s.key === 'dell|system|agent-cost.timer'
            && s.value === 'opencode:big-pickle'
            && s.options.includes('opencode:big-pickle') && s.options.includes('pi:sonnet'))
          && agentUi.selects.some((s) => s.key === 'mac|user|agent-unmeasured.timer'
            && s.value === 'pi:sonnet'),
        JSON.stringify(agentUi.selects));

      const beforeRefresh = stateRequests;
      await page.evaluate(() => {
        const sel = document.querySelector('select[data-cron-agent="dell|system|agent-cost.timer"]');
        sel.value = 'pi:sonnet';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForFunction(() =>
        document.querySelector('[data-cron-agent-msg="dell|system|agent-cost.timer"]')?.textContent === 'Saved');
      await page.waitForTimeout(150);
      const saveOutcome = await page.evaluate(() => {
        const sel = document.querySelector('select[data-cron-agent="dell|system|agent-cost.timer"]');
        return {
          value: sel.value,
          prev: sel.getAttribute('data-prev'),
          current: sel.getAttribute('data-current'),
          disabled: sel.disabled,
          msg: document.querySelector('[data-cron-agent-msg="dell|system|agent-cost.timer"]')?.textContent,
          msgClass: document.querySelector('[data-cron-agent-msg="dell|system|agent-cost.timer"]')?.className,
        };
      });
      check('#1027 changing the select posts kind=cron_set_agent with the job, scope and agent',
        posted.some((p) => p.kind === 'cron_set_agent' && p.machine === 'dell'
          && p.job === 'agent-cost.timer' && p.scope === 'system'
          && p.agent === 'pi:sonnet' && p.actor === 'fleet-v14'), JSON.stringify(posted));
      check('#1027 a saved agent change shows Saved and refreshes the snapshot',
        saveOutcome.value === 'pi:sonnet' && saveOutcome.prev === 'pi:sonnet'
          && saveOutcome.current === 'pi:sonnet' && saveOutcome.disabled === false
          && saveOutcome.msg === 'Saved' && String(saveOutcome.msgClass).includes('ok')
          && stateRequests > beforeRefresh, JSON.stringify({ saveOutcome, beforeRefresh, stateRequests }));

      await page.evaluate(() => {
        const sel = document.querySelector('select[data-cron-agent="mac|user|agent-unmeasured.timer"]');
        sel.value = 'opencode:big-pickle';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.waitForFunction(() =>
        document.querySelector('[data-cron-agent-msg="mac|user|agent-unmeasured.timer"]')?.textContent.startsWith('Refused:'));
      const refuseOutcome = await page.evaluate(() => {
        const sel = document.querySelector('select[data-cron-agent="mac|user|agent-unmeasured.timer"]');
        return {
          value: sel.value,
          prev: sel.getAttribute('data-prev'),
          disabled: sel.disabled,
          msg: document.querySelector('[data-cron-agent-msg="mac|user|agent-unmeasured.timer"]')?.textContent,
          msgClass: document.querySelector('[data-cron-agent-msg="mac|user|agent-unmeasured.timer"]')?.className,
        };
      });
      check('#1027 a refused agent change rolls the select back and shows the error',
        refuseOutcome.value === 'pi:sonnet' && refuseOutcome.prev === 'pi:sonnet'
          && refuseOutcome.disabled === false
          && refuseOutcome.msg.includes('Refused: refused test')
          && String(refuseOutcome.msgClass).includes('err'), JSON.stringify(refuseOutcome));

      const expiredPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await expiredPage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await expiredPage.goto(`${base}/fleet/v14?expired=1`);
      await expiredPage.waitForFunction(() => {
        const fresh = document.getElementById('freshness');
        return fresh && fresh.textContent.includes('Session expired');
      });
      const expiredHeader = await expiredPage.evaluate(() => ({
        text: document.getElementById('freshness')?.textContent,
        dotClass: document.getElementById('live-dot')?.className,
      }));
      check('401 state leaves an older unified snapshot but shows session expired',
        expiredHeader.text === 'Session expired · tap to reload'
          && !String(expiredHeader.dotClass).includes('live'),
        JSON.stringify(expiredHeader));
      await expiredPage.close();

      const offlinePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await offlinePage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
      await offlinePage.goto(`${base}/fleet/v14`);
      await offlinePage.waitForFunction(() => document.getElementById('heroCount')?.textContent === '0');
      await offlinePage.evaluate(() => window.dispatchEvent(new Event('offline')));
      await offlinePage.waitForFunction(() => {
        const fresh = document.getElementById('freshness');
        return fresh && fresh.textContent.includes('Offline');
      });
      const offlineHeader = await offlinePage.evaluate(() => ({
        text: document.getElementById('freshness')?.textContent,
        dotClass: document.getElementById('live-dot')?.className,
      }));
      check('offline state shows retrying and a non-live dot with snapshot present',
        offlineHeader.text === 'Offline · retrying'
          && !String(offlineHeader.dotClass).includes('live'),
        JSON.stringify(offlineHeader));
      await offlinePage.close();

      await page.screenshot({ path: path.join(shotDir, 'settings-390.png') });
      check('no console errors', errors.length === 0 && expectedRefusal400 === 1,
        errors.join(' | ') + ` (expected refusal 400s: ${expectedRefusal400})`);
      await page.close();

      // #1027 evidence: 390/768/1024/1440 in light and dark.
      const agentShotDir = path.join(process.cwd(), 'specs', 'checkpoints', 'fleet-v14-1027', 'evidence');
      fs.mkdirSync(agentShotDir, { recursive: true });
      const shotResults = [];
      for (const width of [390, 768, 1024, 1440]) {
        for (const theme of ['light', 'dark']) {
          // #1027: the agent drawer content is taller than 900px; at 900 the
          // measured-cost row sits below the fold, so its $/run line never
          // appears in the evidence PNGs. A taller viewport keeps every
          // width accurate while fitting all three cost states in frame.
          const shotPage = await browser.newPage({ viewport: { width, height: 1600 } });
          await shotPage.addInitScript((t) => {
            try { localStorage.setItem('fleetTheme', t); } catch { /* storage blocked */ }
          }, theme);
          await shotPage.route('https://telegram.org/**', (r) => r.fulfill({ contentType: 'application/javascript', body: '' }));
          await shotPage.goto(`${base}/fleet/v14`);
          await shotPage.waitForFunction(() => document.getElementById('heroCount')?.textContent === '0');
          await shotPage.click('[data-cron]');
          await shotPage.click('#dr-body [data-cron-filter="agent"]');
          await shotPage.waitForFunction(() => document.querySelectorAll('#dr-body [data-cron-job]').length === 3);
          await shotPage.evaluate(() => {
            document.querySelectorAll('#dr-body details').forEach((d) => { d.open = true; });
          });
          const hasMeasuredCost = await shotPage.evaluate(() =>
            [...document.querySelectorAll('#dr-body .cron-cost')]
              .some((c) => c.textContent.trim() === '$0.1234/run · $12.34 total · 100 runs'));
          const file = path.join(agentShotDir, `cron-agent-${width}-${theme}.png`);
          await shotPage.screenshot({ path: file, fullPage: true });
          const actualTheme = await shotPage.evaluate(() => document.documentElement.dataset.theme);
          const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
          shotResults.push({ width, theme, actualTheme, size, hasMeasuredCost });
          await shotPage.close();
        }
      }
      check('#1027 evidence screenshots exist for 390/768/1024/1440 light+dark',
        shotResults.length === 8 && shotResults.every((r) => r.size > 1000 && r.actualTheme === r.theme && r.hasMeasuredCost),
        JSON.stringify(shotResults));
    } finally {
      await browser.close();
      server.closeAllConnections?.();
      server.close();
    }
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
