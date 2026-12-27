#!/usr/bin/env node
/**
 * assert-fleet-heavy-slot.test.mjs — #1953 M0 / #1963 contracts for the
 * Health-tracker heavy-slot entry point.
 *
 *   1. `run --ttl <minutes>` reaches the shared pool as `--ttl-min <minutes>`
 *      (legacy minutes spelling is not silently read as seconds).
 *   2. SLOTS_FILE defaults to the shared pool's tooling/fleet/slots.json.
 *   3. Missing pool fails closed (non-zero) instead of falling back to an
 *      unguarded run.
 *   4. Default pool lookup resolves $HOME/sage-prototypes/tooling/lib/heavy-slot.sh.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRAPPER = path.join(ROOT, 'tooling', 'heavy-slot.sh');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-heavy-slot-'));
let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`ok   ${name}`);
    pass += 1;
  } else {
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    fail += 1;
  }
}
function run(args, env) {
  return spawnSync('bash', [WRAPPER, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

try {
  // Fake shared repo tree: <fake>/tooling/lib/heavy-slot.sh + fleet/slots.json
  const fakeRepo = path.join(tmp, 'sage-prototypes');
  fs.mkdirSync(path.join(fakeRepo, 'tooling', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(fakeRepo, 'tooling', 'fleet'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'tooling', 'fleet', 'slots.json'), '{"version":1}\n');
  const fakePool = path.join(fakeRepo, 'tooling', 'lib', 'heavy-slot.sh');
  fs.writeFileSync(
    fakePool,
    '#!/usr/bin/env bash\nprintf "ARGS=%s\\n" "$*"\nprintf "SLOTS_FILE=%s\\n" "${SLOTS_FILE:-}"\nexit 0\n',
  );

  const r1 = run(
    ['run', '--name', 'lander-gates', '--ttl', '45', '--wait', '300', '--', 'echo', 'hi'],
    { HEAVY_SLOT_POOL: fakePool },
  );
  check('legacy --ttl 45 maps to --ttl-min 45', /ARGS=run --name lander-gates --ttl-min 45 --wait 300 -- echo hi/.test(r1.stdout), r1.stdout + r1.stderr);
  check('SLOTS_FILE defaults to shared repo slots.json', r1.stdout.includes(`SLOTS_FILE=${path.join(fakeRepo, 'tooling', 'fleet', 'slots.json')}`), r1.stdout);

  const r2 = run(['status'], { HEAVY_SLOT_POOL: fakePool });
  check('status delegates to the shared pool', r2.status === 0 && r2.stdout.includes('ARGS=status'), r2.stdout + r2.stderr);

  const r3 = run(['run', '--name', 'x', '--', 'true'], { HEAVY_SLOT_POOL: path.join(tmp, 'missing-pool.sh') });
  check('missing pool fails closed', r3.status !== 0 && /shared pool not found|missing/.test(r3.stderr), `${r3.status} ${r3.stderr}`);

  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'sage-prototypes', 'tooling', 'lib'), { recursive: true });
  fs.copyFileSync(fakePool, path.join(home, 'sage-prototypes', 'tooling', 'lib', 'heavy-slot.sh'));
  const r4 = spawnSync('bash', [WRAPPER, 'status'], {
    cwd: ROOT,
    env: { ...process.env, HOME: home, HEAVY_SLOT_POOL: '' },
    encoding: 'utf8',
  });
  check('default pool lookup uses $HOME/sage-prototypes', r4.status === 0 && r4.stdout.includes('ARGS=status'), r4.stdout + r4.stderr);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`assert-fleet-heavy-slot: ${pass} pass / ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
