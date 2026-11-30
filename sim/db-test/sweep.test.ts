// A run that is killed leaves its database behind; the next start's sweep cleans it up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { portOpen, startTestDb, sweep } from './helper.js';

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

    const n = await sweep();
    assert.ok(n >= 1, 'the sweep found the folder');
    assert.equal(await portOpen(ready.port), false, 'the sweep stopped it');
    assert.equal(existsSync(ready.dir), false, 'and removed the folder');
  } finally {
    await sweep(); // never leave it behind, whatever happened above
  }
  const db = await startTestDb(); // a following start has nothing to sweep
  await db.stop();
});
