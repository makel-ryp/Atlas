// The stages of `npm test` in sim/ do not hide one another: a failing first stage still lets the database stage run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const simRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const runnerUrl = pathToFileURL(join(simRoot, 'run-tests.mjs')).href;

/** Runs the runner on fake stages in a child process started through a shell, as npm would start it. */
function viaShell(shell: string | undefined, codes: [number, number]): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sim-stages-'));
  try {
    const file = join(dir, 'drive.mjs');
    writeFileSync(
      file,
      `import { runStages } from ${JSON.stringify(runnerUrl)};
const stage = (name, code, word) => ({ name, command: process.execPath, args: ['-e', 'console.log(' + JSON.stringify(word) + '); process.exit(' + code + ')'] });
process.exit(runStages([stage('first', ${codes[0]}, 'FIRST-RAN'), stage('database', ${codes[1]}, 'SECOND-RAN')]).code);
`,
    );
    const line = `"${process.execPath}" "${file}"`;
    const r = shell === undefined
      ? spawnSync(line, { shell: true, encoding: 'utf8', timeout: 60_000, windowsHide: true })
      : spawnSync(shell, ['-c', line.replace(/\\/g, '/')], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    return { status: r.status, out: String(r.stdout) + String(r.stderr) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hasSh = spawnSync('sh', ['-c', 'exit 0'], { windowsHide: true }).status === 0;

for (const [label, shell] of [['the platform shell (cmd on Windows)', undefined], ['sh', 'sh']] as const) {
  test(`S1. ${label}: a failing first stage still lets the database stage run, both results are printed and the command ends non-zero`, { skip: shell === 'sh' && !hasSh ? 'no sh on this machine' : false }, () => {
    const r = viaShell(shell, [3, 0]);
    assert.ok(r.out.includes('FIRST-RAN') && r.out.includes('SECOND-RAN'), `both stages ran: ${r.out}`);
    assert.match(r.out, /FAIL {2}first \(exit 3\)/);
    assert.match(r.out, /pass {2}database/);
    assert.notEqual(r.status, 0);
  });

  test(`S2. ${label}: a failing database stage ends the command non-zero, and two passing stages end it with 0`, { skip: shell === 'sh' && !hasSh ? 'no sh on this machine' : false }, () => {
    const bad = viaShell(shell, [0, 5]);
    assert.ok(bad.out.includes('SECOND-RAN'));
    assert.match(bad.out, /FAIL {2}database \(exit 5\)/);
    assert.notEqual(bad.status, 0);
    const good = viaShell(shell, [0, 0]);
    assert.equal(good.status, 0, good.out);
    assert.match(good.out, /all stages passed/);
  });
}

test('S3. the real suite is this runner, with the database stage last, and the test script chains nothing with &&', () => {
  const pkg = JSON.parse(readFileSync(join(simRoot, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts.test, 'node run-tests.mjs');
  assert.equal(pkg.scripts.test!.includes('&&'), false);
  // read in a child process, so that no import of this file names its module by an expression
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import('${runnerUrl}').then((m) => console.log(JSON.stringify(m.realStages())))`], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, String(r.stderr));
  const stages = JSON.parse(String(r.stdout)) as Array<{ name: string; args: string[] }>;
  assert.ok(stages.length >= 4, `${stages.length} stages`);
  assert.equal(stages.at(-1)!.name, 'database');
  assert.ok(stages.some((s) => s.args.some((a) => a.includes('core/test/*.test.ts'))), 'the library stage is there');
  assert.ok(stages.some((s) => s.args.includes('-p')), 'the type check is there');
});
