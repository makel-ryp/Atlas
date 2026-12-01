// The stages of `npm test` in sim/, run one after another so that none hides another: when one fails, the next still
// runs, every result is printed at the end, and the exit code is non-zero if any stage failed. It starts each program
// itself (no shell), so it behaves the same from cmd, from PowerShell and from sh.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** The stages of the real suite, in order. The database stage is last and is run whatever the others did. */
export function realStages() {
  const node = process.execPath;
  const tsx = join(here, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const tsc = join(here, 'node_modules', 'typescript', 'bin', 'tsc');
  return [
    { name: 'installs', command: node, args: [join(here, 'db-test', 'run.mjs'), 'check'] },
    { name: 'types', command: node, args: [tsc, '-p', join(here, 'tsconfig.json')] },
    { name: 'library, PC hub, bay program', command: node, args: [tsx, '--test', 'core/test/*.test.ts', 'hub/test/*.test.ts', 'collector/test/*.test.ts'] },
    { name: 'database', command: node, args: [join(here, 'db-test', 'run.mjs')] },
  ];
}

/**
 * Runs every stage, whatever the earlier ones did. Returns each stage's result and the exit code the command should end
 * with: 0 only when every stage exited 0. `say` receives the summary lines.
 */
export function runStages(stages, say = (line) => console.log(line), cwd = here) {
  const results = [];
  for (const s of stages) {
    const r = spawnSync(s.command, s.args, { cwd, stdio: 'inherit', windowsHide: true });
    const code = r.status === null ? 1 : r.status;
    results.push({ name: s.name, code, ok: code === 0 });
  }
  say('');
  say('test stages:');
  for (const r of results) say(`  ${r.ok ? 'pass' : 'FAIL'}  ${r.name}${r.ok ? '' : ` (exit ${r.code})`}`);
  const failed = results.filter((r) => !r.ok);
  say(failed.length === 0 ? 'all stages passed' : `${failed.length} of ${results.length} stages failed`);
  return { results, code: failed.length === 0 ? 0 : 1 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runStages(realStages()).code);
}
