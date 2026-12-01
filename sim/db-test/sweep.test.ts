// A run that is killed leaves its database behind; the next start's sweep cleans it up.
// Every sweep made here is given the folders it may take (its own): no call sweeps with no grace across every checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PREFIX, portOpen, startTestDb, sweep } from './helper.js';

const here = dirname(fileURLToPath(import.meta.url));
const tsx = join(here, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');

/** The text of a postmaster.pid: the process id, the data folder, the start time in seconds. */
const pidFile = (pid: number | string, dir: string, startSeconds: number): string => [pid, `${dir}/data`, startSeconds, ''].join('\n');

test('a run killed part-way leaves its database up, and the next start sweeps it away', { timeout: 240_000 }, async () => {
  const child = spawn(process.execPath, [tsx, join(here, 'hold-db.ts')], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const ready = await new Promise<{ port: number; dir: string }>((ok, fail) => {
    let buf = '';
    const t = setTimeout(() => fail(new Error('the held database did not start')), 150_000);
    child.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /READY (\d+) (.+)\r?\n/.exec(buf);
      if (m) { clearTimeout(t); ok({ port: Number(m[1]), dir: m[2]! }); }
    });
    child.on('exit', () => { clearTimeout(t); fail(new Error('the child ended early')); });
  });
  try {
    assert.equal(await portOpen(ready.port), true, 'the held database is up');
    // Kill the run (and its tree), as a crash or a closed window would.
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], { timeout: 30_000 });
    else child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await portOpen(ready.port), true, 'the killed run left its database running');
    assert.equal(existsSync(ready.dir), true, 'and its folder');

    // a run just killed is only minutes old, so the sweep is told to take this one folder of any age: and only this one
    const n = await sweep({ folders: [ready.dir], minAgeMs: 0 });
    assert.equal(n, 1, 'the sweep found the folder, and only that one');
    assert.equal(await portOpen(ready.port), false, 'the sweep stopped it');
    assert.equal(existsSync(ready.dir), false, 'and removed the folder');
  } finally {
    await sweep({ folders: [ready.dir], minAgeMs: 0 }); // never leave it behind, whatever happened above
  }
  const db = await startTestDb(); // a following start has nothing to sweep
  await db.stop();
});

test('a database that is running and was started less than fifteen minutes ago is left alone, and the sweep says so in one line', { timeout: 240_000 }, async () => {
  const db = await startTestDb(); // stands for the live database of another checkout's run
  const lines: string[] = [];
  try {
    const n = await sweep({ folders: [db.dir], log: (l) => lines.push(l) });
    assert.equal(n, 0, 'nothing was swept');
    assert.equal(lines.length, 1, `one line: ${JSON.stringify(lines)}`);
    assert.match(lines[0]!, /left 1 running test database alone/);
    assert.match(lines[0]!, /fifteen minutes/);
    assert.equal(lines[0]!.includes(db.dir), false, 'the line names no path');
    assert.equal(await portOpen(db.port), true, 'the live database was not stopped');
    assert.equal(existsSync(db.dir), true, 'and its folder was not removed');

    // the same database, seen sixteen minutes on, is old enough to sweep
    const later: string[] = [];
    const m = await sweep({ folders: [db.dir], log: (l) => later.push(l), now: () => Date.now() + 16 * 60_000 });
    assert.equal(m, 1);
    assert.deepEqual(later, []);
    assert.equal(await portOpen(db.port), false);
    assert.equal(existsSync(db.dir), false);
  } finally {
    await sweep({ folders: [db.dir], minAgeMs: 0 });
    await db.stop(); // nothing left to stop: it only checks, and does not fail
  }
});

test('a folder whose database is not running is swept at once, whatever its age', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  try {
    mkdirSync(join(dir, 'data'));
    // a postmaster.pid left behind by a database that is gone: its process is not running, and it is brand new
    writeFileSync(join(dir, 'data', 'postmaster.pid'), pidFile(999999, dir, Math.floor(Date.now() / 1000)));
    const lines: string[] = [];
    const n = await sweep({ folders: [dir], log: (l) => lines.push(l) });
    assert.equal(n, 1);
    assert.equal(existsSync(dir), false, 'the folder was removed');
    assert.deepEqual(lines, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the sweep takes only the folders it is given: another old folder of ours, and a folder that is not ours, are left as they are', { timeout: 120_000 }, async () => {
  const mine = mkdtempSync(join(tmpdir(), PREFIX));
  const other = mkdtempSync(join(tmpdir(), PREFIX)); // stands for a folder of another checkout, old and with no database running
  const notOurs = mkdtempSync(join(tmpdir(), 'sim-not-a-test-db-'));
  try {
    for (const d of [mine, other]) {
      mkdirSync(join(d, 'data'));
      writeFileSync(join(d, 'data', 'postmaster.pid'), pidFile(999999, d, 1));
    }
    const n = await sweep({ folders: [mine, notOurs, join(tmpdir(), PREFIX + 'does-not-exist')], minAgeMs: 0, log: () => undefined });
    assert.equal(n, 1, 'only the folder it was given and that is ours');
    assert.equal(existsSync(mine), false);
    assert.equal(existsSync(other), true, 'the other folder was not touched');
    assert.equal(existsSync(notOurs), true, 'a folder that is not ours was not touched');
  } finally {
    rmSync(mine, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    rmSync(notOurs, { recursive: true, force: true });
  }
});

test('"running" is the process id in postmaster.pid and that process\'s command line: a plain process that names the folder keeps nothing and is not ended', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  const decoy = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 90000)', join(dir, 'data')], { stdio: 'ignore', windowsHide: true });
  try {
    mkdirSync(join(dir, 'data'));
    await new Promise((r) => setTimeout(r, 500));
    // the file names the decoy's own process id: a live process whose command line names the folder, but not a Postgres
    writeFileSync(join(dir, 'data', 'postmaster.pid'), pidFile(decoy.pid!, dir, Math.floor(Date.now() / 1000)));
    const lines: string[] = [];
    const n = await sweep({ folders: [dir], log: (l) => lines.push(l) }); // with the default grace
    assert.equal(n, 1, 'not a running database, so swept although brand new');
    assert.deepEqual(lines, []);
    assert.equal(existsSync(dir), false);
    assert.equal(decoy.exitCode, null, 'the plain process was not ended');
    assert.doesNotThrow(() => process.kill(decoy.pid!, 0), 'and is still alive');
    // a process id that is this process's own is never a database either
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'postmaster.pid'), pidFile(process.pid, dir, Math.floor(Date.now() / 1000)));
    assert.equal(await sweep({ folders: [dir], log: () => undefined }), 1);
  } finally {
    decoy.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no call of the sweep in this suite is made without the folders it may take', () => {
  const text = readFileSync(join(here, 'sweep.test.ts'), 'utf8');
  const calls = text.split(/\bsweep\(/).slice(1).map((rest) => rest.slice(0, 40));
  assert.ok(calls.length >= 8, `found ${calls.length} calls`);
  for (const c of calls) assert.ok(c.startsWith('{ folders: '), `a call without folders: ${c}`);
  // a grace of zero is only ever given beside folders
  for (const m of text.matchAll(new RegExp('minAge' + 'Ms: 0', 'g'))) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    assert.ok(text.slice(lineStart, m.index).includes('folders: '), 'a grace of zero without folders');
  }
});
