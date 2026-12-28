// assert-fleet-v14-dell-label.test.mjs — the Dell worker (host id `dell`)
// must render as "Dell" in the fleet-v14 machines table and services table,
// not as the raw lowercase host id.
//
// Run: node scripts/assert-fleet-v14-dell-label.test.mjs
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(ROOT, 'src/miniapp/fleet-v14.html'), 'utf8');
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  PASS  ${name}`);
  else { failed += 1; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}

const rowForAt = src.indexOf('function rowFor(');
const rowForSrc = src.slice(rowForAt, rowForAt + 1400);
check('machines rowFor maps host dell to Dell',
  rowForAt !== -1 && /\^dell\$\/i\.test\(hostRaw\)\)\s*host\s*=\s*'Dell'/.test(rowForSrc));
check('services table maps host dell to Dell',
  /\^dell\$\/i\.test\(hRaw\)\)\s*h\s*=\s*'Dell'/.test(src));

console.log(`\n${failed ? 'FAILED ' + failed : '2'} checks${failed ? '' : ' passed'}`);
process.exit(failed ? 1 : 0);
