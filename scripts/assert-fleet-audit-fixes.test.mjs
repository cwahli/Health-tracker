// Audit fixes: pool-scoped refresh, AGY metadata/counts, project sessions.
import fs from 'node:fs';
import path from 'node:path';

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { console.log(`  PASS  ${name}`); passed++; }
  else { console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failed++; }
};
const page = fs.readFileSync(path.join(process.cwd(), 'src', 'miniapp', 'fleet-v14.html'), 'utf8');
const push = fs.readFileSync(path.join(process.cwd(), 'scripts', 'fleet-snapshot-push.mjs'), 'utf8');
const gateway = fs.readFileSync(path.join(process.cwd(), 'scripts', 'tui-gateway.mjs'), 'utf8');
const status = fs.readFileSync(path.join(process.cwd(), 'scripts', 'lib', 'fleet-status.mjs'), 'utf8');

check('Refresh sends optional pool scope', page.includes("if (pid) payload.pool = pid;") && page.includes("triggerAllowanceRefresh(true, pid)"));
check('Refresh fallback timeout is not 45s', !page.includes('}, 45000);') && page.includes('200000'));
check('SSE acknowledgement/failure wired', page.includes("mac_actions_acknowledged") && page.includes("mac_actions_failed"));
check('AGY sessions count toward pool working', page.includes("pid = 'agy'"));
check('Human-only wording omits 0 of 0', page.includes("working (human-only, not auto-dispatched)"));
check('Projects render working and unsettled sessions', page.includes('working_sessions') && page.includes('unsettled_sessions') && page.includes('unsettled session:'));
check('Gateway forwards validated pool scope', gateway.includes('parsed.pool') && gateway.includes('pool: parsed.pool'));
check('Push executor runs pool-scoped source refresh', push.includes("'--apply', '--only', pool, '--force'"));
check('Action result carries type for SSE failure', push.includes("type: String(action.type || '')"));
check('Normalizer keeps safe pool scope only', status.includes("/^[a-z0-9][a-z0-9_-]{0,39}$/") && status.includes('...(pool ? { pool } : {})'));
const queueBlock = status.slice(status.indexOf("if (type === 'allowance_refresh')"), status.indexOf("if (type === 'cron_set_agent')"));
check('Queued allowance action keeps validated pool scope', queueBlock.includes('const pool = typeof action.pool') && queueBlock.includes('...(pool ? { pool } : {})'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
