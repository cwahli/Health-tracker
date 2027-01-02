// assert-fleet-telemetry.test.mjs — rich fleet telemetry contract.
// Run: node scripts/assert-fleet-telemetry.test.mjs
import fs from 'node:fs';
import { normalizeAgentWatch } from './lib/fleet-status.mjs';

let passed = 0, failed = 0;
const check = (name, cond, detail) => {
  if (cond) { console.log(`  PASS  ${name}`); passed++; }
  else { console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); failed++; }
};
const page = fs.readFileSync('src/miniapp/fleet-v14.html', 'utf8');
const push = fs.readFileSync('scripts/fleet-snapshot-push.mjs', 'utf8');
const status = fs.readFileSync('scripts/lib/fleet-status.mjs', 'utf8');

const raw = {
  machines: [{
    name: 'Dell (dell-worker)', ok: true,
    cpu: 20, cores: 20, logicalCores: 20, physicalCores: 14,
    cpuModel: '12th Gen Intel(R) Core(TM) i7-12800H',
    cpuPct: 12.7, load1: 2.34, load5: 2.49, load15: 2.67,
    cpuSampleSec: 0.5, pollIntervalSec: 30, staleAfterSec: 180,
    collectedAt: '2027-01-02T02:45:00Z', checkedAt: '2027-01-02T02:45:00Z',
    cpuBreakdown: { totalPct: 12.7, userPct: 8.1, systemPct: 4.2, iowaitPct: 0.4,
      idlePct: 87.3, stealPct: 0, iowaitIncludedInTotal: false, sampleSec: 0.5 },
    cpuTopology: { model: 'i7-12800H', hybrid: true, pCores: 6, eCores: 8,
      baseMhz: 2400, boostMhz: 4800,
      cores: [{ coreIndex: 0, type: 'P', cpus: [0, 1], pct: 41, currentMhz: 3300,
        maxMhz: 4800, baseMhz: 2400 }] },
    topProcesses: [{ pid: 123, name: 'python3', command: '/usr/bin/python3', cpuPct: 62,
      boxPct: 3.1, memPct: 4.2, rssMb: 512, state: 'R', stateLabel: 'running' }],
    pressure: { cpu: { some: { avg10: 0, avg60: 0, avg300: 0, total: 0 }, full: { avg10: 0, avg60: 0, avg300: 0, total: 0 } },
      memory: { some: { avg10: 0, avg60: 0, avg300: 0, total: 0 }, full: { avg10: 0, avg60: 0, avg300: 0, total: 0 } },
      io: { some: { avg10: 0, avg60: 0, avg300: 0, total: 0 }, full: { avg10: 0.4, avg60: 0.1, avg300: 0, total: 0 } } },
    swap: { totalMb: 16192, usedMb: 700, siMbPerSec: 0, soMbPerSec: 0, sampleSec: 0.5 },
    siMbPerSec: 0, soMbPerSec: 0,
    memTotalMb: 31744, memUsedMb: 7200, memAvailableMb: 23500,
    swapTotalMb: 16192, swapUsedMb: 700,
    diskTotalMb: 476546, diskUsedMb: 87082, diskAvailableMb: 365184,
    diskReservedMb: 24279, diskFreeGb: 356.6, diskPct: 19.3,
    uptimeSec: 224300, cpuPackagePowerW: null,
    power: { available: false, source: 'rapl', reason: 'RAPL energy_uj is root-only' },
    igpu: { present: true, driver: 'i915', currentMhz: 300, maxMhz: 1400, busyPct: 0,
      rc6ResidencyMs: 123456, rc6Enabled: true },
    battery: { capacity: 62, capacityPct: 62, chargeLimitPct: 55, capPct: 55,
      healthPct: 74.3, wearPct: 25.7, energyNowWh: 45.4, energyFullWh: 73.2,
      energyDesignWh: 97, tempC: 24.8, acOnline: true, status: 'Not charging' },
    smart: { percentageUsed: 4, mediaErrors: 0, tempC: 38, tempLabel: 'SMART' },
    thermals: {
      cpuTempC: 60, fanRpm: 1864, fanStatus: 'ok_spinning',
      nvmeCompositeTempC: 36.9, nvmeSmartTempC: 38,
      tgpuC: null, tgpuSuspended: true,
      fans: [{ id: 'fan1', name: 'fan1', label: 'CPU fan', rpm: 1864, maxRpm: 3300,
        pct: 56.5, pwm: 128, pwmPct: 50.2, controlMode: 'manual', status: 'ok_spinning', hwmon: 'dell_smm' }],
      primaryTemps: [{ id: 'TCPU', label: 'CPU package', tempC: 60, category: 'cpu' }],
      zoneDetails: [{ id: 'INT3400', type: 'INT3400 Thermal', label: 'INT3400 Thermal',
        tempC: 20, category: 'virtual', virtual: true, display: false, note: 'virtual' }],
      throttle: { core_throttle_count: 37, core_throttle_max_time_ms: 26,
        package_throttle_count: 74, package_throttle_max_time_ms: 29,
        deltas: { '1m': { covered: false, core_throttle_count: null, core_throttle_max_time_ms: null,
          package_throttle_count: null, package_throttle_max_time_ms: null } } },
    },
    screen: { blPower: 4, blPowerLabel: 'Off (powerdown)', powerState: 'off',
      brightnessPct: 0, dpms: 'On', connectorDpms: 'On' },
    gpu: { present: true, t600PowerState: 'D3cold', t600RuntimeStatus: 'suspended',
      t600Suspended: true, t600Driver: 'unbound' },
  }],
};
const aw = normalizeAgentWatch(raw, {});
const m = aw.machines[0];
check('normalizer keeps CPU % and load1/5/15', m.cpuPct === 12.7 && m.load1 === 2.34 && m.load5 === 2.49 && m.load15 === 2.67);
check('normalizer keeps CPU breakdown + iowait convention', m.cpuBreakdown && m.cpuBreakdown.iowaitPct === 0.4 && m.cpuBreakdown.iowaitIncludedInTotal === false);
check('normalizer keeps P/E topology and busiest-core clocks', m.cpuTopology && m.cpuTopology.pCores === 6 && m.cpuTopology.eCores === 8 && m.cpuTopology.cores[0].currentMhz === 3300);
check('normalizer keeps top processes with state', m.topProcesses[0].pid === 123 && m.topProcesses[0].cpuPct === 62 && m.topProcesses[0].state === 'R');
check('normalizer keeps structured PSI and swap I/O', m.pressure.io.full.avg10 === 0.4 && m.swap.siMbPerSec === 0);
check('normalizer keeps disk total/used/available/reserved', m.diskTotalMb === 476546 && m.diskUsedMb === 87082 && m.diskAvailableMb === 365184 && m.diskReservedMb === 24279);
check('normalizer keeps battery health/wear/Wh/limit', m.battery.healthPct === 74.3 && m.battery.wearPct === 25.7 && Math.round((m.battery.healthPct + m.battery.wearPct) * 10) / 10 === 100 && m.battery.energyNowWh === 45.4 && m.battery.chargeLimitPct === 55);
check('normalizer keeps fan rpm/max/pct/control/status', m.thermals.fans[0].rpm === 1864 && m.thermals.fans[0].maxRpm === 3300 && m.thermals.fans[0].pct === 56.5 && m.thermals.fans[0].controlMode === 'manual' && m.thermals.fans[0].status === 'ok_spinning');
check('normalizer keeps dGPU suspended with null tgpuC', m.thermals.tgpuC === null && m.thermals.tgpuSuspended === true && m.gpu.t600PowerState === 'D3cold');
check('normalizer keeps decoded screen state', m.screen.blPower === 4 && m.screen.blPowerLabel === 'Off (powerdown)' && m.screen.connectorDpms === 'On');
check('normalizer keeps iGPU/power/uptime/collectedAt', m.igpu.present === true && m.igpu.currentMhz === 300 && m.uptimeSec === 224300 && m.cpuPackagePowerW === null && m.power.available === false && String(m.collectedAt).startsWith('2027-01-02T02:45:00'));
check('push allows rich machine fields through', push.includes("'cpu_breakdown'") && push.includes("'top_processes'") && push.includes("'igpu'") && push.includes("'thermals'") && push.includes("'screen'") && push.includes("'gpu'"));
check('normalizer is backward compatible with missing fields', normalizeAgentWatch({ machines: [{ name: 'VPS3', cpu: 8, load15: 0.2 }] }, {}).machines[0].name === 'VPS3');
check('UI detail has freshness/stale badge', page.includes('_machineFreshness') && page.includes('Stale snapshot'));
check('UI detail shows CPU breakdown + iowait convention', page.includes('CPU breakdown') && page.includes('iowait convention') && page.includes('not counted in total busy %'));
check('UI detail shows topology, busiest core and per-core clocks', page.includes('CPU topology') && page.includes('Busiest core') && page.includes('Per-core load'));
check('UI detail shows top processes table', page.includes('Top processes (CPU)') && page.includes("p.command"));
check('UI detail shows PSI, swap I/O, disk GiB/reserved', page.includes('PSI pressure stalls') && page.includes('MB/s') && page.includes('reserved (ext4 root)') && page.includes('GiB'));
check('UI detail shows battery health/wear and fan status', page.includes('charge limit') && page.includes('health ') && page.includes('wear ') && page.includes('Fans') && page.includes('controlMode') && page.includes('f.status'));
check('UI detail never shows contradictory screen state', page.includes('Backlight: ') && page.includes('Connector DPMS: '));
check('UI renders suspended T600 as N/A (suspended)', page.includes("N/A (suspended / D3cold)") && page.includes("temp N/A (suspended)"));
check('UI marks unreachable fans unavailable, not 0', page.includes('Unavailable (no readable fan sensor; not reported as 0 RPM)'));
check('UI shows non-laptop fields N/A on VPS/desktop', page.includes('N/A (server/desktop host - not a laptop)'));
check('UI battery chip uses healthPct not legacy wearPct label', /health '\s*\+\s*Math\.round\(bHealth\)/.test(page) || page.includes("' · health ' + Math.round(bHealth)"));
check('UI throttle deltas include 1m/5m/1h', page.includes("['1m', '5m', '1h']") || page.includes('1m: core '));
check('backend keeps legacy psi fields for alerts', raw.machines[0].pressure && status.includes('sanitizePressure'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
