// Runs the database tests one file at a time, or (with "check") only checks that both installs exist.
// A missing install is a plain failure, never a skip.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sim = dirname(here);
const missing = [];
if (!existsSync(join(sim, 'node_modules', 'tsx'))) missing.push('sim/  (run: npm --prefix sim ci)');
if (!existsSync(join(here, 'node_modules', 'embedded-postgres'))) missing.push('sim/db-test/  (run: npm --prefix sim/db-test ci)');
if (missing.length > 0) {
  console.error('The tests cannot run: an install is missing in:\n  ' + missing.join('\n  '));
  process.exit(1);
}
if (process.argv[2] === 'check') process.exit(0);

const tsx = join(sim, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const r = spawnSync(process.execPath, [tsx, '--test', '--test-concurrency=1', join(here, '*.test.ts')], { cwd: sim, stdio: 'inherit' });
process.exit(r.status ?? 1);
