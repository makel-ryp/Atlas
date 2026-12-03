// A run ends and removes the test database it started itself, and nothing else. There is no clean-up of other runs' databases:
// another checkout's live database, a live database of this checkout whose wrapper process has gone, and a killed run's leftover
// are all left exactly as they are by a run that starts, uses and stops its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PREFIX, portOpen, startTestDb } from './helper.js';

const here = dirname(fileURLToPath(import.meta.url));
const tsx = join(here, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
const exe = (n: string): string => (process.platform === 'win32' ? `${n}.exe` : n);

/** The Postgres programs of this checkout's install (the test's own copy of the lookup, so the test needs nothing of the helper's). */
function realNative(): string {
  const base = join(here, 'node_modules', '@embedded-postgres');
  for (const n of readdirSync(base)) if (existsSync(join(base, n, 'native', 'bin', exe('pg_ctl')))) return join(base, n, 'native');
  throw new Error('no Postgres programs installed');
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = net.createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => ok(port));
    });
  });
}

/** The test's own way to end a database it started, whatever the code under test did: stop it by its folder, remove the folder. */
function endOwn(dir: string): void {
  const data = join(dir, 'data');
  if (existsSync(join(data, 'postmaster.pid'))) spawnSync(join(realNative(), 'bin', exe('pg_ctl')), ['stop', '-D', data, '-m', 'fast', '-w', '-t', '30'], { stdio: 'ignore', timeout: 60_000, windowsHide: true });
  rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
}

/**
 * A live test database that another checkout would have started: the same kind of folder, but its programs are reached by
 * another path (a link to this install's programs, which is how another checkout's own install differs: by its path).
 */
async function otherCheckoutDb(): Promise<{ port: number; dir: string; end(): void }> {
  const linkRoot = mkdtempSync(join(tmpdir(), 'sim-other-checkout-'));
  symlinkSync(realNative(), join(linkRoot, 'native'), 'junction');
  const bin = join(linkRoot, 'native', 'bin');
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  const data = join(dir, 'data');
  const port = await freePort();
  const init = spawnSync(join(bin, exe('initdb')), ['-D', data, '-U', 'sim', '-A', 'trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', timeout: 120_000, windowsHide: true });
  const start = init.status === 0 ? spawnSync(join(bin, exe('pg_ctl')), ['start', '-D', data, '-w', '-t', '60', '-l', join(dir, 'pg.log'), '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c fsync=off`], { stdio: 'ignore', timeout: 90_000, windowsHide: true }) : init;
  if (start.status !== 0) {
    endOwn(dir);
    rmSync(linkRoot, { recursive: true, force: true });
    throw new Error('could not start the stand-in for another checkout database');
  }
  return {
    port, dir,
    end() {
      endOwn(dir);
      rmSync(linkRoot, { recursive: true, force: true }); // removes the link only, never what it points to
    },
  };
}

/** A live database of this checkout started by a separate process (hold-db.ts), which ends it when its input closes. */
async function holder(): Promise<{ port: number; dir: string; child: ChildProcess; release(): Promise<void> }> {
  const child = spawn(process.execPath, [tsx, join(here, 'hold-db.ts')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const ready = await new Promise<{ port: number; dir: string }>((ok, fail) => {
    let buf = '';
    const t = setTimeout(() => fail(new Error('the held database did not start')), 150_000);
    child.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /READY (\d+) (.+)\r?\n/.exec(buf);
      if (m) { clearTimeout(t); ok({ port: Number(m[1]), dir: m[2]! }); }
    });
    child.on('exit', () => { clearTimeout(t); fail(new Error('the child ended early')); });
  });
  return {
    ...ready, child,
    async release() {
      if (child.exitCode === null) {
        const gone = new Promise<void>((r) => child.once('exit', () => r()));
        child.stdin!.end();
        await Promise.race([gone, new Promise((r) => setTimeout(r, 60_000))]);
      }
      endOwn(ready.dir); // a no-op when the holder ended its own database
    },
  };
}

/** What a run of this checkout does with its own database several times over, one of them failing: starts it, uses it, stops it. */
async function ownRuns(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    const db = await startTestDb();
    assert.equal(await portOpen(db.port), true, 'its own database is up');
    await db.stop();
  }
  await assert.rejects(async () => {
    const db = await startTestDb();
    try { throw new Error('a test failed'); } finally { await db.stop(); }
  }, /a test failed/);
}

test('O1. another checkout\'s live test database survives every kind of run of this checkout\'s database stage: its own start and stop, and a failing one', { timeout: 400_000 }, async () => {
  const other = await otherCheckoutDb();
  try {
    await ownRuns();
    assert.equal(await portOpen(other.port), true, 'the other checkout\'s database is still up');
    assert.equal(existsSync(other.dir), true, 'and its folder is still there');
  } finally {
    other.end();
  }
});

test('O2. a live database of this checkout whose wrapper process has gone (its parent pg_ctl has exited) survives the runs of this process', { timeout: 400_000 }, async () => {
  const h = await holder();
  try {
    assert.equal(await portOpen(h.port), true, 'the held database is up');
    await ownRuns();
    assert.equal(await portOpen(h.port), true, 'the held database is still up');
    assert.equal(existsSync(h.dir), true, 'and its folder is still there');
  } finally {
    await h.release();
  }
});

test('O3. a run killed part way leaves its database and folder where they are, and the runs that follow do not touch them', { timeout: 400_000 }, async () => {
  const h = await holder();
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(h.child.pid), '/f', '/t'], { timeout: 30_000, windowsHide: true });
    else h.child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await portOpen(h.port), true, 'the killed run left its database running');
    await ownRuns();
    assert.equal(await portOpen(h.port), true, 'the killed run\'s database is still up');
    assert.equal(existsSync(h.dir), true, 'and its folder is still there');
  } finally {
    await h.release();
  }
});

for (const mode of ['exit', 'throw'] as const) {
  test(`O4. a run that ${mode === 'exit' ? 'exits' : 'throws'} without stopping its database ends it and removes its folder itself`, { timeout: 300_000 }, async () => {
    const child = spawn(process.execPath, [tsx, join(here, 'unstopped-db.ts'), mode], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let buf = '';
    child.stdout.on('data', (d: Buffer) => { buf += d.toString(); });
    await new Promise<void>((r) => child.once('exit', () => r()));
    const m = /READY (\d+) (.+)\r?\n/.exec(buf);
    assert.ok(m, `the child started its database: ${buf}`);
    const [port, dir] = [Number(m![1]), m![2]!];
    try {
      assert.equal(await portOpen(port), false, 'its database is ended');
      assert.equal(existsSync(dir), false, 'and its folder is removed');
    } finally {
      endOwn(dir);
    }
  });
}

/** What may not appear in the test tools: a clean-up of other runs' databases, or a way for the hand-run tools to end a process. */
function toolProblems(file: string, text: string): string[] {
  const out: string[] = [];
  const code = text.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*')).join('\n');
  if (/\bsweep\b|LIVE_GRACE|SweepOptions/i.test(code)) out.push(`${file}: names a sweep`);
  if (/readdirSync\(\s*(tmp|tmpdir\(\))/.test(code) && file === 'helper.ts') out.push(`${file}: reads the temp folder for databases of other runs`);
  if (file.startsWith('leftovers') && /child_process|\bkill\b|taskkill/.test(code)) out.push(`${file}: can end a process`);
  return out;
}

test('O5. the test tools hold no sweep and the hand-run tools no way to end a process; the guard finds each fault in made-up text', () => {
  for (const f of ['helper.ts', 'hold-db.ts', 'unstopped-db.ts', 'leftovers.ts', 'leftovers-cli.ts']) {
    assert.ok(existsSync(join(here, f)), `${f} exists`);
    assert.deepEqual(toolProblems(f, readFileSync(join(here, f), 'utf8')), [], f);
  }
  assert.deepEqual(toolProblems('helper.ts', 'export async function sweep(o) {}'), ['helper.ts: names a sweep']);
  assert.deepEqual(toolProblems('helper.ts', 'const all = readdirSync(tmp).filter(x)'), ['helper.ts: reads the temp folder for databases of other runs']);
  assert.deepEqual(toolProblems('leftovers.ts', "import { spawnSync } from 'node:child_process';"), ['leftovers.ts: can end a process']);
  assert.deepEqual(toolProblems('leftovers-cli.ts', 'process.kill(pid)'), ['leftovers-cli.ts: can end a process']);
  assert.deepEqual(toolProblems('helper.ts', '// the old sweep is gone\nconst x = 1;'), []);
});
