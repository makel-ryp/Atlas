// A run that is killed leaves its database behind; the next start's sweep cleans it up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PREFIX, portOpen, startTestDb, sweep } from './helper.js';

const here = dirname(fileURLToPath(import.meta.url));
const tsx = join(here, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');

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

    // a run just killed is only minutes old, so the sweep is told to take a database of any age
    const n = await sweep({ minAgeMs: 0 });
    assert.ok(n >= 1, 'the sweep found the folder');
    assert.equal(await portOpen(ready.port), false, 'the sweep stopped it');
    assert.equal(existsSync(ready.dir), false, 'and removed the folder');
  } finally {
    await sweep({ minAgeMs: 0 }); // never leave it behind, whatever happened above
  }
  const db = await startTestDb(); // a following start has nothing to sweep
  await db.stop();
});

test('a database that is running and was started less than fifteen minutes ago is left alone, and the sweep says so in one line', { timeout: 240_000 }, async () => {
  const db = await startTestDb(); // stands for the live database of another checkout's run
  const lines: string[] = [];
  try {
    const n = await sweep({ log: (l) => lines.push(l) });
    assert.equal(n, 0, 'nothing was swept');
    assert.equal(lines.length, 1, `one line: ${JSON.stringify(lines)}`);
    assert.match(lines[0]!, /left 1 running test database alone/);
    assert.match(lines[0]!, /fifteen minutes/);
    assert.equal(lines[0]!.includes(db.dir), false, 'the line names no path');
    assert.equal(await portOpen(db.port), true, 'the live database was not stopped');
    assert.equal(existsSync(db.dir), true, 'and its folder was not removed');

    // the same database, seen sixteen minutes on, is old enough to sweep
    const later: string[] = [];
    const m = await sweep({ log: (l) => later.push(l), now: () => Date.now() + 16 * 60_000 });
    assert.equal(m, 1);
    assert.deepEqual(later, []);
    assert.equal(await portOpen(db.port), false);
    assert.equal(existsSync(db.dir), false);
  } finally {
    await sweep({ minAgeMs: 0 });
    await db.stop(); // nothing left to stop: it only checks, and does not fail
  }
});

test('a folder whose database is not running is swept at once, whatever its age', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  try {
    mkdirSync(join(dir, 'data'));
    // a postmaster.pid left behind by a database that is gone: its process is not running, and it is brand new
    writeFileSync(join(dir, 'data', 'postmaster.pid'), `999999
${dir}/data
${Math.floor(Date.now() / 1000)}
`);
    const lines: string[] = [];
    const n = await sweep({ log: (l) => lines.push(l) });
    assert.ok(n >= 1);
    assert.equal(existsSync(dir), false, 'the folder was removed');
    assert.deepEqual(lines, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
