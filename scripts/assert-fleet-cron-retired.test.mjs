// assert-fleet-cron-retired.test.mjs — retired hosts (VPS2, terminated
// 2026-12-27) must not survive a gateway Cron merge from an older base doc.
//
// Run: node scripts/assert-fleet-cron-retired.test.mjs
import { mergeCronDocs } from './tui-gateway.mjs';

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else { failed += 1; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}

const base = {
  schema: 'fleet-cron/v1',
  generated_at: '2026-12-25T15:03:28Z',
  source_machine: 'mac',
  authoritative_machines: ['mac'],
  jobs: [
    { id: 'legacy.timer', name: 'legacy.timer', machine: 'vps2', scope: 'user', enabled: true },
    { id: 'mac.timer', name: 'mac.timer', machine: 'mac', scope: 'user', enabled: true },
  ],
  history: [],
};
const incoming = {
  schema: 'fleet-cron/v1',
  generated_at: '2026-12-28T13:40:00Z',
  jobs: [
    { id: 'no-vps2', name: 'no-vps2', machine: 'vps2', scope: 'user', enabled: true },
    { id: 'dell-dev-mcp.timer', name: 'dell-dev-mcp.timer', machine: 'dell', scope: 'user', enabled: true },
    { id: 'vps4-fleet.timer', name: 'vps4-fleet.timer', machine: 'vps4', scope: 'user', enabled: true },
  ],
  history: [],
};
const merged = mergeCronDocs(base, incoming);
const machines = [...new Set(merged.jobs.map((j) => j.machine))].sort();
check('retired vps2 jobs are dropped from both base and incoming',
  machines.join(',') === 'dell,mac,vps4', machines.join(','));
check('still keeps jobs from other machines (dell, vps4, mac)',
  merged.jobs.some((j) => j.machine === 'dell') && merged.jobs.some((j) => j.machine === 'mac'));
check('enabled_count matches the filtered jobs',
  merged.enabled_count === merged.jobs.length, String(merged.enabled_count));

console.log(`\n${failed ? 'FAILED ' + failed : '3'} checks${failed ? '' : ' passed'}`);
process.exit(failed ? 1 : 0);
