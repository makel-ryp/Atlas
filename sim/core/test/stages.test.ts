// The stages of `npm test` in sim/ do not hide one another: a failing first stage still lets the database stage run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const simRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const runnerUrl = pathToFileURL(join(simRoot, 'run-stages.mjs')).href;

/** Runs the runner on fake stages in a child process started through a shell, as npm would start it. */
function viaShell(shell: string | undefined, codes: [number, number]): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sim-stages-'));
  try {
    const file = join(dir, 'drive.mjs');
    writeFileSync(
      file,
      `import { runStages } from ${JSON.stringify(runnerUrl)};
const stage = (name, code, word) => ({ name, command: process.execPath, args: ['-e', 'console.log(' + JSON.stringify(word) + '); process.exit(' + code + ')'] });
process.exit((await runStages([stage('first', ${codes[0]}, 'FIRST-RAN'), stage('database', ${codes[1]}, 'SECOND-RAN')])).code);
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
  const stages = JSON.parse(String(r.stdout)) as Array<{ name: string; args: string[]; timeoutMs?: number }>;
  assert.ok(stages.every((s) => typeof s.timeoutMs === 'number' && s.timeoutMs >= 60_000), 'every stage has a time limit of at least a minute');
  assert.ok(stages.length >= 4, `${stages.length} stages`);
  assert.equal(stages.at(-1)!.name, 'database');
  assert.ok(stages.some((s) => s.args.some((a) => a.includes('core/test/*.test.ts'))), 'the library stage is there');
  assert.ok(stages.some((s) => s.args.includes('-p')), 'the type check is there');
});


test('J1. the runner runs every stage, and ends non-zero when the first fails, whatever form of path it is started by: plain, a junction, another case of the drive letter', { timeout: 180_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-junction-'));
  try {
    // a copy of the runner in a folder with no installs: every real stage fails fast, which is all this needs to see
    const real = join(dir, 'real');
    mkdirSync(real);
    for (const f of ['run-tests.mjs', 'run-stages.mjs']) if (existsSync(join(simRoot, f))) copyFileSync(join(simRoot, f), join(real, f));
    const link = join(dir, 'link');
    symlinkSync(real, link, 'junction');
    const forms: Array<[string, string]> = [['plain', real], ['a junction', link]];
    if (/^[A-Za-z]:/.test(real)) forms.push(['the other case of the drive letter', (real[0] === real[0]!.toLowerCase() ? real[0]!.toUpperCase() : real[0]!.toLowerCase()) + real.slice(1)]);
    for (const [label, folder] of forms) {
      const r = spawnSync(process.execPath, [join(folder, 'run-tests.mjs')], { cwd: dir, encoding: 'utf8', timeout: 150_000, windowsHide: true });
      const out = String(r.stdout) + String(r.stderr);
      assert.match(out, /test stages:/, `${label}: the stages ran and were summarised: ${out}`);
      assert.equal((out.match(/FAIL {2}/g) ?? []).length, 4, `${label}: all four stages ran and failed: ${out}`);
      assert.match(out, /4 of 4 stages failed/, label);
      assert.equal(r.status, 1, `${label}: ${out}`);
    }
  } finally {
    rmSync(join(dir, 'link'), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T1. a stage that hangs is ended with its whole process tree, reported as timed out, and the next stage still runs', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-hang-'));
  try {
    const pidFile = join(dir, 'grandchild.pid');
    // the stage starts a grandchild that also hangs (for 40 s at most, so that a runner that cannot end it still lets this test finish), then hangs itself
    const hang = `const { spawn } = require('node:child_process'); const fs = require('node:fs'); ` +
      `const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 40000)'], { stdio: 'ignore' }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); setTimeout(() => {}, 40000);`;
    const drive = join(dir, 'drive.mjs');
    writeFileSync(
      drive,
      `import { runStages } from ${JSON.stringify(runnerUrl)};
const lines = [];
const t0 = Date.now();
const r = await runStages([
  { name: 'hangs', command: process.execPath, args: ['-e', ${JSON.stringify(hang)}], timeoutMs: 2500 },
  { name: 'next', command: process.execPath, args: ['-e', 'console.log("NEXT-RAN")'], timeoutMs: 60000 },
], (l) => lines.push(l));
console.log(JSON.stringify({ code: r.code, ms: Date.now() - t0, lines }));
`,
    );
    const r = spawnSync(process.execPath, [drive], { encoding: 'utf8', timeout: 100_000, windowsHide: true });
    const out = String(r.stdout);
    assert.match(out, /NEXT-RAN/, `the next stage ran: ${out}`);
    const j = JSON.parse(out.split('\n').filter((l) => l.startsWith('{')).at(-1) ?? '{}') as { code: number; ms: number; lines: string[] };
    assert.equal(j.code, 1);
    assert.ok(j.ms < 30_000, `the hanging stage was ended after its limit, not left to finish by itself (${j.ms} ms)`);
    assert.ok(j.lines.some((l) => /FAIL {2}hangs.*timed out/.test(l)), `reported as failed and timed out: ${JSON.stringify(j.lines)}`);
    assert.ok(j.lines.some((l) => /pass {2}next/.test(l)), JSON.stringify(j.lines));
    const gpid = Number(readFileSync(pidFile, 'utf8'));
    await new Promise((res) => setTimeout(res, 1000));
    assert.throws(() => process.kill(gpid, 0), 'the stage\'s own child (the grandchild) is gone too');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('J2. the runner file always runs its stages when it is started: it holds no check of how it was started', () => {
  const text = readFileSync(join(simRoot, 'run-tests.mjs'), 'utf8');
  const code = text.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.equal(/import\.meta\.url\s*===|argv\[1\]/.test(code), false);
  assert.equal(/\bexport\b/.test(code), false, 'nothing is exported: it is never imported');
  assert.ok(/runStages\(/.test(code) && /process\.exit\(/.test(code));
  // the check bites on the old file's text
  assert.equal(/import\.meta\.url\s*===|argv\[1\]/.test("if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {"), true);
});
