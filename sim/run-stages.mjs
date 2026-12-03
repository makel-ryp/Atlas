// The stages of `npm test` in sim/, run one after another so that none hides another: when one fails, the next still
// runs, every result is printed at the end, and the exit code is non-zero if any stage failed. It starts each program
// itself (no shell), so it behaves the same from cmd, from PowerShell and from sh. Each stage has a time limit: a stage that
// hangs is ended with its whole process tree, counts as failed ("timed out"), and the next stage still runs.
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const MIN = 60_000;

/**
 * The stages of the real suite, in order. The database stage is last and is run whatever the others did.
 * The limits are about four times what each stage took on this PC at below-normal priority, rounded up (installs: an existence
 * check, a second; types: about a minute; library, PC hub and bay program: about five to eight minutes; database: about ten
 * to fifteen), so that a slow or busy machine passes and only a stage that has really hung is ended.
 */
export function realStages() {
  const node = process.execPath;
  const tsx = join(here, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const tsc = join(here, 'node_modules', 'typescript', 'bin', 'tsc');
  return [
    { name: 'installs', command: node, args: [join(here, 'db-test', 'run.mjs'), 'check'], timeoutMs: 2 * MIN },
    { name: 'types', command: node, args: [tsc, '-p', join(here, 'tsconfig.json')], timeoutMs: 10 * MIN },
    { name: 'library, PC hub, bay program', command: node, args: [tsx, '--test', 'core/test/*.test.ts', 'hub/test/*.test.ts', 'collector/test/*.test.ts'], timeoutMs: 40 * MIN },
    { name: 'database', command: node, args: [join(here, 'db-test', 'run.mjs')], timeoutMs: 60 * MIN },
  ];
}

/** Ends a stage's own child and everything it started: on Windows `taskkill /T /F /PID` of that child only. */
function endTree(child) {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, timeout: 30_000, stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL'); // the child leads its own process group (detached below)
  } catch {
    // already gone
  }
}

function runOne(s, cwd) {
  return new Promise((done) => {
    const t0 = Date.now();
    const child = spawn(s.command, s.args, { cwd, stdio: 'inherit', windowsHide: true, detached: process.platform !== 'win32' });
    let timedOut = false;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      clearTimeout(backstop);
      done({ code: timedOut ? 1 : code, timedOut, ms: Date.now() - t0 });
    };
    let backstop;
    const limit = s.timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true;
      endTree(child);
      backstop = setTimeout(() => finish(1), 15_000); // if the end of the tree is never reported, the stage still counts as failed
    }, s.timeoutMs);
    child.on('error', () => finish(1)); // a program that does not exist
    child.on('close', (code) => finish(code === null ? 1 : code));
  });
}

/**
 * Runs every stage, whatever the earlier ones did. Resolves to each stage's result and the exit code the command should end
 * with: 0 only when every stage exited 0 in time. `say` receives the summary lines.
 */
export async function runStages(stages, say = (line) => console.log(line), cwd = here) {
  const results = [];
  for (const s of stages) {
    const r = await runOne(s, cwd);
    results.push({ name: s.name, code: r.code, ok: r.code === 0 && !r.timedOut, timedOut: r.timedOut, ms: r.ms, limitMs: s.timeoutMs });
  }
  say('');
  say('test stages:');
  for (const r of results) {
    const why = r.timedOut ? ` (timed out after ${Math.round((r.limitMs ?? 0) / 1000)} s and ended)` : r.ok ? '' : ` (exit ${r.code})`;
    say(`  ${r.ok ? 'pass' : 'FAIL'}  ${r.name}${why}  [${Math.round(r.ms / 1000)} s]`);
  }
  const failed = results.filter((r) => !r.ok);
  say(failed.length === 0 ? 'all stages passed' : `${failed.length} of ${results.length} stages failed`);
  return { results, code: failed.length === 0 ? 0 : 1 };
}
