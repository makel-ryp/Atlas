// Card 13, fix round 5: the data folder's lock treats "in use" as another starter at work in every file call that can meet the
// other starter's own step (F1-r4). Two real processes for the race (the real takeFolderLock in one, the other starter's step in
// the other), and the rule for each call with its errors made to order in this process.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { takeFolderLock } from '../src/folder-lock.js';

const temps: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'sim-collector-test-'));
  temps.push(d);
  return d;
}
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The id of a process that has ended. */
function deadId(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  assert.ok(r.pid !== undefined && r.pid > 0);
  return r.pid;
}

/** The lines the collector README promises a start that meets another copy, or another starter, on its folder. */
const PROMISED = [/^Another copy of this program \(process N\) holds this data folder/, /^Another copy of this program is starting on this data folder .* try again in a moment/];

// ---- the race with two real processes ----

const CHILD = fileURLToPath(new URL('./lock-busy-child.ts', import.meta.url));

/**
 * The other starter's step, in a process of its own: it makes `file` exclusively with its own (live) id, as a starter makes it, and
 * removes it at once, as `release` removes the lock and a starter that has replaced a lock removes its takeover file; again and
 * again, while the flag file is there, and for 60 seconds at most. It makes the ready file when it begins.
 */
const OTHER = [
  "const fs = require('fs');",
  'const [f, flag, ready] = process.argv.slice(1);',
  'const end = Date.now() + 60000;',
  "fs.writeFileSync(ready, '');",
  'let n = 0;',
  'while (Date.now() < end && fs.existsSync(flag)) {',
  '  for (let i = 0; i < 50; i++) {',
  "    try { const fd = fs.openSync(f, 'wx'); fs.writeSync(fd, process.pid + ' ' + 'b'.repeat(24) + '\\n'); fs.closeSync(fd); fs.unlinkSync(f); n++; } catch {}",
  '  }',
  '}',
  "console.log('cycles ' + n);",
].join('\n');

type Tally = { starts: number; told: Record<string, number>; met: Record<string, number> };

/**
 * Starts the other starter's step on `file`, then the real takeFolderLock again and again for `ms` (more while the window has not been
 * met five times, up to three times that), and returns what the starts were told. Both processes end by themselves; each also has a
 * time limit of its spawn, and the other's flag is taken away whatever happens.
 */
async function race(dir: string, file: string, which: 'takeover' | 'lock', ms: number): Promise<{ tally: Tally; otherSaid: string }> {
  const work = tempDir();
  const flag = join(work, 'run.flag');
  const ready = join(work, 'ready.flag');
  writeFileSync(flag, '');
  const o = spawn(process.execPath, ['-e', OTHER, file, flag, ready], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000, killSignal: 'SIGKILL', windowsHide: true });
  let otherSaid = '';
  o.stdout.on('data', (d: Buffer) => void (otherSaid += d.toString('utf8')));
  o.stderr.on('data', (d: Buffer) => void (otherSaid += d.toString('utf8')));
  const otherEnded = new Promise<void>((r) => o.on('close', () => r()));
  try {
    const until = Date.now() + 30_000;
    while (!existsSync(ready) && Date.now() < until) await sleep(10);
    assert.ok(existsSync(ready), 'the other starter began');
    const s = spawn(process.execPath, ['--import', 'tsx', CHILD, dir, String(ms), which], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000, killSignal: 'SIGKILL', windowsHide: true });
    let out = '';
    s.stdout.on('data', (d: Buffer) => void (out += d.toString('utf8')));
    s.stderr.on('data', (d: Buffer) => void (out += d.toString('utf8')));
    await new Promise<void>((r) => s.on('close', () => r()));
    const line = out.trim().split('\n').pop() ?? '';
    let tally: Tally;
    try {
      tally = JSON.parse(line) as Tally;
    } catch {
      assert.fail(`the starter printed no tally: ${out}`);
    }
    stop();
    await otherEnded;
    return { tally, otherSaid: otherSaid.trim() };
  } finally {
    stop();
    await otherEnded;
  }

  function stop(): void {
    try {
      unlinkSync(flag);
    } catch {
      // gone already
    }
  }
}

function assertOnlyPromised(t: Tally, what: string): void {
  const lines = Object.keys(t.told);
  for (const l of lines) {
    assert.doesNotMatch(l, /cannot be locked|not a lock this program wrote|move that file out/,`${what}: a start was told ${JSON.stringify(l)} (${t.told[l]} of ${t.starts} starts)`);
    assert.ok(l === 'TOOK' || PROMISED.some((re) => re.test(l)), `${what}: a start was told a line the README does not promise: ${JSON.stringify(l)}`);
  }
}

test('W1. a start whose exclusive create of the takeover file lands in the other starter\'s removal of it (its last step) is never told "cannot be locked": it looks again, and is told only promised lines', { timeout: 180_000 }, async () => {
  const dir = join(tempDir(), 'data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'collector.lock'), `${deadId()} ${'a'.repeat(24)}\n`);
  const { tally, otherSaid } = await race(dir, join(dir, 'collector.lock.takeover'), 'takeover', 4_000);
  console.log(`# W1: ${tally.starts} starts, told ${JSON.stringify(tally.told)}; the window met ${JSON.stringify(tally.met)}; the other: ${otherSaid.trim()}`);
  assert.ok(tally.starts >= 20, `only ${tally.starts} starts`);
  assert.ok((tally.told.TOOK ?? 0) >= 1, 'some starts took the folder');
  assert.ok((tally.met['collector.lock.takeover EPERM'] ?? 0) + (tally.met['collector.lock.takeover EBUSY'] ?? 0) >= 1, `the create of the takeover file met the other's removal at least once (else this proves nothing): ${JSON.stringify(tally.met)}`);
  assertOnlyPromised(tally, 'W1');
});

test('W2. a start whose exclusive create of the lock lands in the other copy\'s removal of its lock (release) is never told "cannot be locked": it looks again, and is told only promised lines', { timeout: 180_000 }, async () => {
  const dir = join(tempDir(), 'data');
  mkdirSync(dir, { recursive: true });
  const { tally, otherSaid } = await race(dir, join(dir, 'collector.lock'), 'lock', 4_000);
  console.log(`# W2: ${tally.starts} starts, told ${JSON.stringify(tally.told)}; the window met ${JSON.stringify(tally.met)}; the other: ${otherSaid.trim()}`);
  assert.ok(tally.starts >= 20, `only ${tally.starts} starts`);
  assert.ok((tally.told.TOOK ?? 0) >= 1, 'some starts took the folder');
  assert.ok((tally.met['collector.lock EPERM'] ?? 0) + (tally.met['collector.lock EBUSY'] ?? 0) >= 1, `the create of the lock met the other's removal at least once (else this proves nothing): ${JSON.stringify(tally.met)}`);
  assertOnlyPromised(tally, 'W2');
});

// ---- the rule for each file call, with its error made to order in this process ----

const nodeFs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
type Call = 'create' | 'read' | 'rename' | 'remove';
/** Answers the error code a call of the lock's files should fail with, or undefined to let it run. `name` is the file's own name. */
type Fault = (call: Call, name: string) => string | undefined;

/** Runs `f` with the lock's file calls in `dir` failing as `fault` says; every call is put back afterwards, whatever happens. */
function withFault<T>(dir: string, fault: Fault, f: () => T): T {
  const orig = { openSync: nodeFs.openSync, readFileSync: nodeFs.readFileSync, renameSync: nodeFs.renameSync, unlinkSync: nodeFs.unlinkSync };
  const ask = (call: Call, p: unknown): void => {
    if (typeof p !== 'string' || !p.startsWith(dir)) return;
    const code = fault(call, basename(p));
    if (code !== undefined) throw Object.assign(new Error(`${code}: made to order by the test`), { code });
  };
  const m = nodeFs as unknown as Record<string, unknown>;
  m.openSync = (p: string, flags?: unknown, mode?: unknown) => (flags === 'wx' && ask('create', p), (orig.openSync as (...a: unknown[]) => number)(p, flags, mode));
  m.readFileSync = (p: string, ...rest: unknown[]) => (ask('read', p), (orig.readFileSync as (...a: unknown[]) => unknown)(p, ...rest));
  m.renameSync = (from: string, to: string) => (ask('rename', to), orig.renameSync(from, to));
  m.unlinkSync = (p: string) => (ask('remove', p), orig.unlinkSync(p));
  syncBuiltinESMExports();
  try {
    return f();
  } finally {
    Object.assign(nodeFs, orig);
    syncBuiltinESMExports();
  }
}

/** A fault that answers `code` for the first `times` calls of `call` on the file `name`, and then lets them run. */
function firstFew(call: Call, name: string, code: string, times = 3): { fault: Fault; met: () => number } {
  let n = 0;
  return { fault: (c, f) => (c === call && f === name && n < times ? (n++, code) : undefined), met: () => n };
}

const LOCK = 'collector.lock';
const TAKEOVER = 'collector.lock.takeover';

function leftoverFolder(): string {
  const dir = join(tempDir(), 'data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, LOCK), `${deadId()} ${'a'.repeat(24)}\n`);
  return dir;
}
const emptyFolder = (): string => {
  const dir = join(tempDir(), 'data');
  mkdirSync(dir, { recursive: true });
  return dir;
};
const mineIn = (dir: string): boolean => new RegExp(`^${process.pid} [0-9a-f]{24}\\n$`).test(readFileSync(join(dir, LOCK), 'utf8'));

for (const code of ['EPERM', 'EBUSY']) {
  test(`W3. ${code} from a call of the lock's files is another starter at work: looked at again, and the start goes on (each call in turn)`, () => {
    const cases: Array<[string, () => string, Call, string, (dir: string, said: string[]) => void]> = [
      ['the exclusive create of the lock', emptyFolder, 'create', LOCK, () => undefined],
      ['the exclusive create of the takeover file', leftoverFolder, 'create', TAKEOVER, (_d, said) => assert.equal(said.length, 1, 'the replaced line')],
      ['the read of the lock', leftoverFolder, 'read', LOCK, (_d, said) => assert.equal(said.length, 1)],
      ['the rename over the lock', leftoverFolder, 'rename', LOCK, (_d, said) => assert.equal(said.length, 1)],
      ['the removal of the takeover file', leftoverFolder, 'remove', TAKEOVER, (d) => assert.ok(!existsSync(join(d, TAKEOVER)), 'the takeover file is removed in the end')],
    ];
    for (const [what, make, call, name, more] of cases) {
      const dir = make();
      const f = firstFew(call, name, code);
      const said: string[] = [];
      let lock;
      try {
        lock = withFault(dir, f.fault, () => takeFolderLock(dir, (l) => said.push(l)));
      } catch (e) {
        assert.fail(`${what} answering ${code} three times: the start was told ${JSON.stringify((e as Error).message)}`);
      }
      assert.equal(f.met(), 3, `${what}: the fault was met`);
      assert.ok(mineIn(dir), `${what}: the lock is this copy's`);
      more(dir, said);
      assert.deepEqual(readdirSync(dir).sort(), [LOCK], `${what}: nothing else is left in the folder`);
      lock.release();
      assert.deepEqual(readdirSync(dir), [], `${what}: released`);
    }
  });

  test(`W4. ${code} from the removal of the lock when the copy lets go of it (release) is looked at again: the lock is gone afterwards`, () => {
    const dir = emptyFolder();
    const lock = takeFolderLock(dir, () => undefined);
    const f = firstFew('remove', LOCK, code);
    withFault(dir, f.fault, () => lock.release());
    assert.equal(f.met(), 3);
    assert.deepEqual(readdirSync(dir), [], 'the lock is gone');
  });
}

test('W5. a lock name that keeps answering EPERM to the exclusive create (held "delete pending" by another process for longer than the tries) while the folder itself can be written: "try again in a moment", never "cannot be locked", and the folder is left as it was', () => {
  for (const [what, make, name] of [
    ['the lock', emptyFolder, LOCK],
    ['the takeover file', leftoverFolder, TAKEOVER],
  ] as const) {
    const dir = make();
    const before = readdirSync(dir).sort().map((n) => `${n}=${readFileSync(join(dir, n), 'utf8')}`);
    let said = '';
    try {
      withFault(dir, (call, f) => (call === 'create' && f === name ? 'EPERM' : undefined), () => takeFolderLock(dir, () => undefined));
      said = 'TOOK';
    } catch (e) {
      said = (e as Error).message;
    }
    assert.match(said, /^Another copy of this program is starting on this data folder .* try again in a moment/, what);
    assert.doesNotMatch(said, /cannot be locked/, what);
    assert.deepEqual(readdirSync(dir).sort().map((n) => `${n}=${readFileSync(join(dir, n), 'utf8')}`), before, `${what}: the folder is as it was`);
  }
});

test('W6. a folder that cannot be written (every new file in it answers EPERM, or EACCES) is still told "cannot be locked ... check the folder set by SIM_COLLECTOR_DATA", and nothing is made in it', () => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES', 'EROFS']) {
    for (const make of [emptyFolder, leftoverFolder]) {
      const dir = make();
      const before = readdirSync(dir).sort();
      assert.throws(
        () => withFault(dir, (call) => (call === 'create' ? code : undefined), () => takeFolderLock(dir, () => undefined)),
        (e: unknown) => e instanceof Error && e.message.startsWith(`The data folder cannot be locked (${code}); check the folder set by SIM_COLLECTOR_DATA.`),
        `${code}, ${make === emptyFolder ? 'no lock' : 'a leftover lock'}`,
      );
      assert.deepEqual(readdirSync(dir).sort(), before);
    }
  }
});

test('W7. a lock that another starter has just made and not yet written (empty for a moment) is looked at again: written 600 ms late by a live process, the start is told that copy holds the folder, not to move the file out', { timeout: 60_000 }, async () => {
  const dir = emptyFolder();
  const lock = join(dir, LOCK);
  const script = [
    "const fs = require('fs');",
    'const [t, wait, hold] = process.argv.slice(1);',
    "const fd = fs.openSync(t, 'wx');",
    'const end = Date.now() + Number(wait);',
    'while (Date.now() < end) {}',
    "fs.writeSync(fd, process.pid + ' ' + 'b'.repeat(24) + '\\n');",
    'fs.closeSync(fd);',
    'setTimeout(() => { try { fs.unlinkSync(t); } catch {} process.exit(0); }, Number(hold));',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script, lock, '600', '4000'], { stdio: 'ignore', timeout: 20_000, killSignal: 'SIGKILL', windowsHide: true });
  const ended = new Promise<void>((r) => child.on('close', () => r()));
  try {
    const until = Date.now() + 10_000;
    while (!existsSync(lock) && Date.now() < until) await sleep(5);
    assert.ok(existsSync(lock), 'the other starter made its lock');
    assert.equal(readFileSync(lock, 'utf8'), '', 'and it is empty at this moment');
    let said = '';
    try {
      takeFolderLock(dir, () => undefined).release();
      said = 'TOOK';
    } catch (e) {
      said = (e as Error).message;
    }
    assert.match(said, /^Another copy of this program \(process \d+\) holds this data folder/);
  } finally {
    await ended;
  }
});

test('W8. a lock left empty for good (a copy killed between making it and writing it) is still refused with "not a lock this program wrote", after the looks', () => {
  const dir = emptyFolder();
  writeFileSync(join(dir, LOCK), '');
  const t0 = Date.now();
  assert.throws(() => takeFolderLock(dir, () => undefined), (e: unknown) => e instanceof Error && /^collector\.lock is not a lock this program wrote/.test(e.message) && /move that file out/.test(e.message));
  const took = Date.now() - t0;
  assert.ok(took >= 1_900 && took < 10_000, `looked at for about 2 seconds (${took} ms)`);
  assert.equal(readFileSync(join(dir, LOCK), 'utf8'), '', 'not touched');
});

test('W9. the collector README says what the lock now does, and the lines it quotes are the code\'s', () => {
  const flat = (s: string): string => s.replace(/\s+/g, ' ');
  const readme = flat(readFileSync(new URL('../README.md', import.meta.url), 'utf8'));
  const code = readFileSync(new URL('../src/folder-lock.ts', import.meta.url), 'utf8');
  for (const said of [
    'any call on `collector.lock` or `collector.lock.takeover` (a read, the exclusive create, the rename, the removal) can fail with `EPERM` or `EBUSY` for a moment while the other starter holds that file or is removing it',
    'It never sends such a start to check the folder set by `SIM_COLLECTOR_DATA`',
    'a start made while another copy is letting go of its lock',
    'it makes and removes a file of a name only it uses in the data folder: only when that fails too (the folder cannot be written',
    'An empty `collector.lock` is looked at the same way',
  ]) {
    assert.ok(readme.includes(said), `the README says: ${said}`);
  }
  for (const quoted of ['collector.lock is not a lock this program wrote', 'The data folder cannot be locked (', '); check the folder set by SIM_COLLECTOR_DATA.', 'try again in a moment']) {
    assert.ok(code.includes(quoted) && readme.includes(quoted), `quoted and in the code: ${quoted}`);
  }
  assert.equal(readme.includes('a read or a rename that the other starter holds off'), false, 'the old, narrower sentence is gone');
});
