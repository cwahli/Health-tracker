#!/usr/bin/env node
'use strict';
/**
 * release-gates.js — Health-tracker's lander gate entrypoint (fleet onboarding).
 *
 * The fleet lander (sage tooling/lander/lander.js, runGates) invokes, from the
 * composed train tree:
 *
 *   bash tooling/heavy-slot.sh run --name lander-gates --ttl 45 --wait 300 -- \
 *     node tooling/release-gates.js --run --fast
 *
 * and parses the summary in sage format: `  ok <name>` / `  FAIL <name>` lines,
 * a final `<N> pass / <M> fail` line, and a refusal line
 * (`release-gates: refusing — ...`) when anything failed. Exit 1 on refusal,
 * 0 when every gate passes. Keep that output contract — the lander depends on it.
 *
 * Gate set v1 mirrors HT CI's tree-static named gates (.github/workflows/ci.yml):
 *   lint     — npm run lint          (tsc --noEmit)
 *   prepush  — npm run test:prepush  (receptionist + bio + food + bot-host +
 *                                     free-lanes + external-health + bugctl)
 *   sync     — npm run test:sync     (sync regression suite)
 * Never `npm test` — HT policy (AGENTS.md: the ~97-file suite is not a gate;
 * CI runs named gates only). CI's PR-range assert-* gates (author identity,
 * no-undo, PR-body contracts) judge the PR, not the tree, so they stay in
 * GitHub CI; this shim is the lander's tree gate. `--fast` selects the same
 * set (HT has one gate tier); the flag is accepted so the lander invocation
 * works unchanged.
 *
 *   node tooling/release-gates.js --check   # gate preconditions only, no runs
 *   node tooling/release-gates.js --run --fast
 *
 * Per-gate timeout: GATE_TIMEOUT_MS env (default 1200000 = 20 min).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ESM shim: HT's package.json is "type": "module", so no require() here.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = Number(process.env.GATE_TIMEOUT_MS || 1200000);

const GATES = [
  { name: 'lint', cmd: ['npm', 'run', 'lint'] },
  { name: 'prepush', cmd: ['npm', 'run', 'test:prepush'] },
  { name: 'sync', cmd: ['npm', 'run', 'test:sync'] },
];

function tailLines(text, n) {
  const lines = String(text || '').split('\n').filter((l) => l.trim() !== '');
  return lines.slice(-n);
}

function runGate(gate) {
  const [bin, ...args] = gate.cmd;
  const proc = spawnSync(bin, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${proc.stdout || ''}\n${proc.stderr || ''}`;
  if (proc.error && proc.error.code === 'ETIMEDOUT') {
    return { ok: false, note: `timed out after ${Math.round(TIMEOUT_MS / 1000)}s`, out };
  }
  if (proc.error) return { ok: false, note: String(proc.error.message || proc.error), out };
  return { ok: proc.status === 0, note: proc.status === 0 ? '' : `exit ${proc.status}`, out };
}

function checkGates() {
  let failed = 0;
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const scripts = pkg.scripts || {};
  for (const gate of GATES) {
    const script = gate.cmd[1] === 'run' ? gate.cmd[2] : gate.cmd[1];
    if (scripts[script]) {
      console.log(`  ok ${gate.name}`);
    } else {
      failed += 1;
      console.log(`  FAIL ${gate.name}`);
      console.error(`release-gates --check: package.json has no script "${script}" for gate ${gate.name}`);
    }
  }
  console.log(`${GATES.length - failed} pass / ${failed} fail`);
  return failed === 0 ? 0 : 1;
}

function runGates() {
  let pass = 0;
  const failedNames = [];
  for (const gate of GATES) {
    const started = Date.now();
    const r = runGate(gate);
    const secs = Math.round((Date.now() - started) / 1000);
    if (r.ok) {
      pass += 1;
      console.log(`  ok ${gate.name} (${secs}s)`);
    } else {
      failedNames.push(gate.name);
      console.log(`  FAIL ${gate.name} (${secs}s${r.note ? ` — ${r.note}` : ''})`);
      for (const line of tailLines(r.out, 15)) console.log(`    | ${line}`);
    }
  }
  console.log(`${pass} pass / ${failedNames.length} fail`);
  if (failedNames.length > 0) {
    console.log(`release-gates: refusing — new gate failure(s): ${failedNames.join(', ')}`);
    return 1;
  }
  return 0;
}

const args = process.argv.slice(2);
if (args.includes('--check')) {
  process.exit(checkGates());
} else if (args.includes('--run')) {
  process.exit(runGates());
} else {
  console.error('usage: node tooling/release-gates.js (--check | --run [--fast])');
  process.exit(2);
}
