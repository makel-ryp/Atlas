// Card 13, part 4: the lock on the data folder, sent.json before the outbox, a short write is an error, the refused file's
// line once, the cut-back that waits, and the status words. Each of these tests was seen to fail before its code was written.
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, writeSync as writeSyncReal } from 'node:fs';
import { join } from 'node:path';
import { createCollector, oneAtATime, type PostFn } from '../src/collector.js';
import { CollectorError, Outbox, OUTBOX_NAME, REFUSED_NAME, SENT_NAME } from '../src/outbox.js';
import { createFiles, type Files } from '../src/files.js';
import { takeFolderLock } from '../src/folder-lock.js';
import { startProgram } from '../src/program.js';
import { closeAll, copies, manualTimer, rig, rigs, removeTemps, spyFiles, tempDir } from './helpers.js';

afterEach(async () => {
  rigs.length = 0;
  await closeAll();
});
after(removeTemps);

const NO_TIMER = { setInterval: () => 0 as unknown as ReturnType<typeof setInterval>, clearInterval: () => undefined };
const OK_BODY = (n: number): { added: number; revised: number; unchanged: number; conflicts: number } => ({ added: n, revised: 0, unchanged: 0, conflicts: 0 });

/** The names and the bytes of every file in a folder, to show that a refused start changed nothing. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of readdirSync(dir).sort()) out[n] = readFileSync(join(dir, n), 'utf8');
  return out;
}

/** A process id that belonged to a process which has ended. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  assert.ok(r.pid > 0);
  return r.pid;
}

function env(dir: string, data: string): Record<string, string> {
  return { SIM_GSPRO_FILE: join(dir, 'currentRound.dat'), SIM_HUB_URL: 'http://127.0.0.1:1', SIM_COLLECTOR_DATA: data };
}

function launch(e: Record<string, string>): { c: ReturnType<typeof startProgram>; lines: string[]; exits: number[] } {
  const lines: string[] = [];
  const exits: number[] = [];
  const c = startProgram(e, { log: (l) => lines.push(l), error: (l) => lines.push(l), exit: (n) => exits.push(n) }, { timer: NO_TIMER });
  return { c, lines, exits };
}

// ---- the lock on the data folder ----

test('L1. a second copy on the same data folder refuses to start and changes nothing; the first goes on', async () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  const first = launch(env(dir, data));
  assert.ok(first.c, first.lines.join(' | '));
  const before = snapshot(data);
  const second = launch(env(dir, data));
  assert.equal(second.c, undefined, 'the second copy did not start');
  assert.deepEqual(second.exits, [1]);
  const said = second.lines.join('\n');
  assert.match(said, /did not start/);
  assert.match(said, /another copy/i);
  assert.match(said, /If something went wrong/, 'it points to the README heading');
  assert.ok(!said.includes(dir), 'no path is printed');
  assert.deepEqual(snapshot(data), before, 'the refusal changed nothing in the folder');
  // the first is still the holder: a third is refused too
  assert.equal(launch(env(dir, data)).c, undefined);
  await first.c!.tick();
  assert.equal(first.c!.status().store, 'ok');
  await first.c!.stop();
});

test('L2. after stop() the lock is let go: the next start works and says nothing about a lock', async () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  const a = launch(env(dir, data));
  assert.ok(a.c);
  await a.c!.stop();
  const b = launch(env(dir, data));
  assert.ok(b.c, b.lines.join(' | '));
  assert.ok(!b.lines.some((l) => /lock/i.test(l)), 'no line about a lock');
  assert.equal(readdirSync(data).filter((n) => /lock/.test(n)).length, 1, 'one lock file, the new holder\'s');
  await b.c!.stop();
  assert.deepEqual(readdirSync(data).filter((n) => /lock/.test(n)), [], 'nothing of the lock is left once the copy is stopped');
});

test('L3. a lock left by a killed copy is replaced, with one line saying so', async () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const pid = deadPid();
  writeFileSync(join(data, 'collector.lock'), `${pid} 0123456789abcdef01234567\n`);
  const r = launch(env(dir, data));
  assert.ok(r.c, r.lines.join(' | '));
  const said = r.lines.filter((l) => /replaced/.test(l));
  assert.equal(said.length, 1, `one line: ${r.lines.join(' | ')}`);
  assert.match(said[0]!, /gone/);
  assert.ok(!said[0]!.includes(dir));
  // and it is the holder now
  assert.equal(launch(env(dir, data)).c, undefined);
  await r.c!.stop();
});

test('L4. a lock that names this very process with a token no lock here holds is a leftover and is replaced', () => {
  const dir = tempDir();
  mkdirSync(join(dir, 'd'));
  writeFileSync(join(dir, 'd', 'collector.lock'), `${process.pid} 0123456789abcdef01234567\n`);
  const said: string[] = [];
  const lock = takeFolderLock(join(dir, 'd'), (l) => said.push(l));
  assert.equal(said.length, 1);
  lock.release();
});

test('L5. a lock held by a running process refuses, naming the process and no path; one that is not a lock this program wrote is refused too', () => {
  const dir = tempDir();
  const d = join(dir, 'd');
  const held = takeFolderLock(d, () => undefined);
  assert.throws(
    () => takeFolderLock(d, () => undefined),
    (e: unknown) => e instanceof CollectorError && new RegExp(`process ${process.pid}\\b`).test(e.message) && !e.message.includes(dir),
  );
  held.release();
  writeFileSync(join(d, 'collector.lock'), 'something else\n');
  assert.throws(
    () => takeFolderLock(d, () => undefined),
    (e: unknown) => e instanceof CollectorError && /not a lock/.test(e.message) && !e.message.includes(dir),
  );
  assert.equal(readFileSync(join(d, 'collector.lock'), 'utf8'), 'something else\n', 'it is not touched');
});

test('L6. release lets go only of its own lock: another holder\'s file is left alone', () => {
  const dir = tempDir();
  const d = join(dir, 'd');
  const mine = takeFolderLock(d, () => undefined);
  writeFileSync(join(d, 'collector.lock'), `${deadPid()} aaaaaaaaaaaaaaaaaaaaaaaa\n`); // someone replaced it
  mine.release();
  assert.ok(existsSync(join(d, 'collector.lock')), 'the other\'s lock is still there');
});

test('L7. a start that fails after the lock was taken lets the lock go, so the next start is refused for its own reason', () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  mkdirSync(data);
  writeFileSync(join(data, SENT_NAME), 'not json');
  for (let i = 0; i < 2; i++) {
    const r = launch(env(dir, data));
    assert.equal(r.c, undefined);
    assert.match(r.lines.join('\n'), /damaged/);
    assert.doesNotMatch(r.lines.join('\n'), /another copy/i);
  }
});

// ---- sent.json is written before the outbox is first made ----

test('S1. the first shots: sent.json is written before the outbox file exists, and it holds the stream and the counts at zero', async () => {
  const r = rig('http://127.0.0.1:1');
  const real = createFiles(r.data, r.gspro);
  const { files: spied, calls } = spyFiles(real);
  let atFirstAppend: string | undefined;
  const files: Files = {
    ...spied,
    appendDurable(name, text) {
      if (name === OUTBOX_NAME) atFirstAppend ??= real.readData(SENT_NAME) ?? 'none';
      spied.appendDurable(name, text);
    },
  };
  const c = r.make({ files, post: async () => ({ status: 503 }) });
  r.writeCopy(6);
  await c.tick();
  const firstSent = calls.findIndex(([m, n]) => m === 'writeData' && n === SENT_NAME);
  const firstAppend = calls.findIndex(([m, n]) => (m === 'appendDurable' || m === 'appendData') && n === OUTBOX_NAME);
  assert.ok(firstSent >= 0 && firstAppend >= 0, 'both writes happened');
  assert.ok(firstSent < firstAppend, 'sent.json first');
  assert.notEqual(atFirstAppend, 'none', 'sent.json was there when the outbox was first written');
  const sent = JSON.parse(atFirstAppend!) as Record<string, unknown>;
  assert.equal(typeof sent.stream, 'string');
  assert.equal(sent.cursor, 0);
  assert.equal(sent.ack, 0);
  assert.equal(sent.covers, 0);
  assert.ok(readFileSync(join(r.data, OUTBOX_NAME), 'utf8').length > 0);
});

test('S2. when the write of sent.json fails, the outbox is not made at all, and the same copy is read again on the next pass', async () => {
  const r = rig('http://127.0.0.1:1');
  const real = createFiles(r.data, r.gspro);
  const { files } = spyFiles(real, (method, name) => method === 'writeData' && name === SENT_NAME);
  const c = r.make({ files, post: async () => ({ status: 200, body: OK_BODY(4) }) });
  r.writeCopy(6);
  await c.tick();
  assert.equal(c.status().store, 'error');
  assert.ok(!existsSync(join(r.data, OUTBOX_NAME)), 'no outbox without a sent.json');
  assert.equal(c.status().queued, 0);
  await c.tick();
  assert.equal(c.status().store, 'ok');
  assert.equal(c.status().queued, 4);
  assert.ok(existsSync(join(r.data, SENT_NAME)));
});

test('S3. a start that finds an outbox with shots in it and no sent.json is refused with the move-aside message and changes nothing', () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  mkdirSync(data);
  const rec = JSON.stringify({ record: copies[2]!.records[0] });
  writeFileSync(join(data, OUTBOX_NAME), rec + '\n');
  const before = snapshot(data);
  const r = launch(env(dir, data));
  assert.equal(r.c, undefined);
  assert.deepEqual(r.exits, [1]);
  const said = r.lines.join('\n');
  assert.match(said, /move the data folder aside/);
  assert.doesNotMatch(said, /delete/i);
  assert.deepEqual(snapshot(data), before, 'nothing changed (the lock is let go)');
  assert.throws(() => new Outbox(createFiles(data, join(dir, 'g.dat'))).load(), (e: unknown) => e instanceof CollectorError && /move the data folder aside/.test(e.message));
});

test('S4. an empty outbox file with no sent.json, and a folder with neither, start as before', () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  mkdirSync(data);
  writeFileSync(join(data, OUTBOX_NAME), '');
  new Outbox(createFiles(data, join(dir, 'g.dat'))).load();
  new Outbox(createFiles(join(dir, 'fresh'), join(dir, 'g.dat'))).load();
});

// ---- a short write is an error ----

test('F1. a write that returns having written only part of its text is an error, in every place the module writes', () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  mkdirSync(data);
  const gspro = join(dir, 'g.dat');
  const real = createFiles(data, gspro);
  real.writeData('a.txt', 'whole text');
  real.appendDurable('b.txt', 'first\nsecond\n');
  let mode: 'full' | 'short' = 'full';
  const hooked = createFiles(data, gspro, {
    writeSync: ((fd: number, buf: Buffer, offset: number, length: number) => {
      const full = writeSyncReal(fd, buf, offset, length);
      return mode === 'short' ? Math.max(0, full - 1) : full;
    }) as typeof writeSyncReal,
  });
  hooked.writeData('c.txt', 'fine'); // a whole write is still fine
  assert.equal(readFileSync(join(data, 'c.txt'), 'utf8'), 'fine');
  mode = 'short';
  assert.throws(() => hooked.writeData('a.txt', 'a new text that is longer'), /short write/);
  assert.equal(readFileSync(join(data, 'a.txt'), 'utf8'), 'whole text', 'the old file is not replaced by a short one');
  assert.throws(() => hooked.appendDurable('b.txt', 'third\n'), /short write/);
  const beforeCut = readFileSync(join(data, 'b.txt'), 'utf8');
  assert.throws(() => hooked.keepPrefix('b.txt', 6), /short write/);
  assert.equal(readFileSync(join(data, 'b.txt'), 'utf8'), beforeCut, 'the cut-back that fell short did not replace the file');
});

// ---- the refused file's line, once ----

test('R1. when the write of sent.json after a refusal fails, the refused file still gets its line once, however often the post is refused again', async () => {
  const r = rig('http://127.0.0.1:1');
  const real = createFiles(r.data, r.gspro);
  let armed = false;
  let failedOnce = false;
  const { files } = spyFiles(real, (method, name, previous) => {
    armed = previous.some(([m, n]) => m === 'appendData' && n === REFUSED_NAME);
    if (armed && !failedOnce && method === 'writeData' && name === SENT_NAME) {
      failedOnce = true;
      return true;
    }
    return false;
  });
  const c = r.make({ files, post: async () => ({ status: 400, body: { error: 'unknown_layout' } }) });
  r.writeCopy(6);
  await c.tick();
  assert.equal(c.status().store, 'error', 'the mark failed');
  assert.equal(c.status().pending, 4);
  const lines = (): string[] => readFileSync(join(r.data, REFUSED_NAME), 'utf8').split('\n').filter((l) => l !== '');
  assert.equal(lines().length, 1);
  for (let i = 0; i < 3; i++) {
    r.advance(31_000);
    await c.tick();
    if (i === 0) assert.equal(c.status().pending, 0, 'the second try moved on');
  }
  assert.equal(lines().length, 1, 'still one line');
  const parsed = JSON.parse(lines()[0]!) as { records: unknown[]; status: number };
  assert.equal(parsed.status, 400);
  assert.equal(parsed.records.length, 4);
  assert.equal((JSON.parse(readFileSync(join(r.data, SENT_NAME), 'utf8')) as { refused: number }).refused, 4);
});

test('R2. a later refusal of other records still gets its own line', async () => {
  const r = rig('http://127.0.0.1:1');
  const c = r.make({ post: async () => ({ status: 400, body: { error: 'unknown_layout' } }) });
  r.writeCopy(6);
  await c.tick();
  r.writeCopy(8);
  await c.tick();
  const lines = readFileSync(join(r.data, REFUSED_NAME), 'utf8').split('\n').filter((l) => l !== '');
  assert.ok(lines.length >= 2, `${lines.length} lines`);
});

// ---- the cut-back waits between tries ----

/** A Files whose appends and cut-backs fail on demand, counting the cut-back attempts. */
function failingCutBack(inner: Files): { files: Files; tries: () => number; set(appendFails: boolean, cutBackFails: boolean): void } {
  let appendFails = true;
  let cutBackFails = true;
  let tries = 0;
  const files: Files = {
    ...inner,
    appendDurable(name, text) {
      if (appendFails) {
        inner.appendData(name, text.slice(0, 5)); // part of it lands
        throw new Error('append failed (made up)');
      }
      inner.appendDurable(name, text);
    },
    keepPrefix(name, bytes) {
      tries++;
      if (cutBackFails) throw new Error('cut-back failed (made up)');
      inner.keepPrefix(name, bytes);
    },
  };
  return { files, tries: () => tries, set: (a, c) => ((appendFails = a), (cutBackFails = c)) };
}

test('C1. a cut-back that keeps failing is tried again after 1 s, 2 s, 4 s ... at most 30 s, not on every pass', () => {
  const dir = tempDir();
  const inner = createFiles(join(dir, 'data'), join(dir, 'g.dat'));
  inner.ensureDataDir();
  inner.writeData(SENT_NAME, '{"cursor":0,"sent":0,"refused":0}');
  const f = failingCutBack(inner);
  let t = 1_000_000;
  const box = new Outbox(f.files, undefined, () => t);
  box.load();
  const recs = (n: number, tag: string): never[] => Array.from({ length: n }, (_, i) => ({ ShotID: `${tag}-${i}`, PlayerName: 'ZZTEST-A' }) as never);
  assert.throws(() => box.queue(recs(1, 'a')), /append failed/);
  assert.equal(f.tries(), 1, 'the first cut-back is made at once');
  const expectWaits = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
  for (const wait of expectWaits) {
    const before = f.tries();
    for (let pass = 0; pass < 5; pass++) assert.throws(() => box.queue(recs(1, 'b')), Error);
    assert.equal(f.tries(), before, `no try inside the wait of ${wait} ms (five passes)`);
    t += wait - 1;
    assert.throws(() => box.queue(recs(1, 'b')), Error);
    assert.equal(f.tries(), before, 'one millisecond short of the wait');
    t += 1;
    assert.throws(() => box.queue(recs(1, 'b')), Error);
    assert.equal(f.tries(), before + 1, `a try once ${wait} ms are over`);
  }
  // it works again: the cut-back succeeds, the wait is forgotten, and the append that follows goes in
  f.set(false, false);
  t += 30_000;
  assert.equal(box.queue(recs(1, 'c')), 1);
  assert.equal(box.pending, 1);
  const text = readFileSync(join(dir, 'data', OUTBOX_NAME), 'utf8');
  assert.equal(text.split('\n').filter((l) => l !== '').length, 1, 'the outbox holds the one shot, no part of an earlier failed append');
  assert.equal(box.queue(recs(1, 'c')), 0, 'nothing new, nothing tried');
});

// ---- status words ----

async function wordFor(post: PostFn): Promise<string> {
  const r = rig('http://127.0.0.1:1');
  const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: r.hubUrl, now: r.now, timer: manualTimer(), post });
  r.writeCopy(6);
  await c.tick();
  assert.equal(c.status().pending, 4, 'nothing was marked');
  return c.status().server;
}

test('W1. a post the gate refused (one is still unanswered) shows its own word, not "down"; a real failure is still "down"', async () => {
  assert.equal(await wordFor(async () => Promise.reject(new Error('a post is already out; this one was not sent'))), 'answer-pending');
  assert.equal(await wordFor(async () => Promise.reject(new Error('connect ECONNREFUSED'))), 'down');
  // the real gate: a second call while the first is unanswered
  let release: (() => void) | undefined;
  const gated = oneAtATime(() => new Promise((res) => (release = () => res({ status: 503 }))));
  void gated('u', 'b');
  assert.equal(await wordFor(gated), 'answer-pending');
  release?.();
});

test('W2. the PC hub\'s 503 journal_unavailable shows its own word; any other 503 is still busy', async () => {
  assert.equal(await wordFor(async () => ({ status: 503, body: { error: 'journal_unavailable' } })), 'hub-needs-restart');
  assert.equal(await wordFor(async () => ({ status: 503, body: { error: 'busy' } })), 'busy');
  assert.equal(await wordFor(async () => ({ status: 503, body: { error: 'unavailable' } })), 'busy');
  assert.equal(await wordFor(async () => ({ status: 503 })), 'busy');
});

// ---- the README heading the 409 line points to ----

test('D1. the 409 line names a README heading, and that heading is there exactly once', () => {
  const program = readFileSync(new URL('../src/program.ts', import.meta.url), 'utf8');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const quoted = /see "([^"]+)" in the collector README/.exec(program);
  assert.ok(quoted, 'the line quotes a heading');
  const headings = readme.split(/\r?\n/).filter((l) => /^#{1,6} /.test(l) && l.replace(/^#+ /, '') === quoted![1]);
  assert.equal(headings.length, 1);
  for (const w of ['SIM_BAY', 'SIM_BAY_KEY', 'key-refused', 'wrong-bay', 'folder-refused', 'answer-pending', 'hub-needs-restart']) assert.ok(readme.includes(w), `the README names ${w}`);
});

// ---- process.kill is allowed in the pin's list only as a look, never as a signal ----

/** Every occurrence of the whole word `kill` in a source text, however it is spelled round it (a call, an alias, a destructured name, a quoted property): one entry per occurrence, holding the line it stands on. */
function killWords(src: string): string[] {
  const found: string[] = [];
  for (const line of src.split(/\r?\n/)) for (const _ of unescaped(line).matchAll(/\bkill\b/g)) found.push(line.trim());
  return found;
}

/** A text with its `\uXXXX`, `\u{X...}` and `\xXX` escapes read as JavaScript reads them, so `kill` is the word `kill` (B4-r3). */
function unescaped(text: string): string {
  return text
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_m, h: string) => String.fromCodePoint(Math.min(0x10ffff, parseInt(h, 16))))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
}

/** Every `\u` or `\x` escape in a source text: one entry per occurrence, holding the line it stands on. The bay program's sources have none, so none can hide a word. */
function escapes(src: string): string[] {
  const found: string[] = [];
  for (const line of src.split(/\r?\n/)) for (const _ of line.matchAll(/\\u|\\x[0-9a-fA-F]{2}/g)) found.push(line.trim());
  return found;
}

/** The look itself, alone on its line: nothing else may stand on that line. */
const LOOK = 'process.kill(id, 0);';

test('K1. the one whole word kill in the bay program is the look (process.kill with signal 0), alone on its line, and a made-up alias, quoted name, real signal or a second call on the same line is found', () => {
  const src = new URL('../src/', import.meta.url);
  const names = readdirSync(src).filter((n) => n.endsWith('.ts'));
  assert.ok(names.length >= 6, 'the sources were found');
  const found: Array<[string, string]> = [];
  for (const n of names) for (const line of killWords(readFileSync(new URL(n, src), 'utf8'))) found.push([n, line]);
  assert.equal(found.length, 1, `exactly one whole word kill in the bay program's sources: ${JSON.stringify(found)}`);
  assert.equal(found[0]![0], 'folder-lock.ts');
  assert.equal(found[0]![1], LOOK, 'and it is the look, signal 0, the whole statement alone on its line');
  // B4-r3: no escape of any kind in the bay program's sources, and a word spelled with one is read as the word it is
  const escaped: Array<[string, string]> = [];
  for (const n of names) for (const line of escapes(readFileSync(new URL(n, src), 'utf8'))) escaped.push([n, line]);
  assert.deepEqual(escaped, [], 'no \\u or \\x escape anywhere in the bay program sources');
  const review = "process.kil\\u006c(id, 'SIGTERM');"; // the review's spelling: a unicode escape inside the name
  assert.equal(killWords(`${LOOK}\n${review}`).length, 2, "the review's spelling is counted as the word kill");
  assert.equal(escapes(review).length, 1, 'and the escape itself is found');
  assert.equal(killWords("process.ki\\x6cl(id, 'SIGTERM');").length, 1, 'a hex escape is read too');
  assert.equal(killWords("process.kil\\u{6c}(id, 'SIGTERM');").length, 1, 'and a braced unicode escape');
  assert.equal(escapes('const s = "a\\nb";').length, 0, 'a newline escape is not one of them');
  // the check bites: each of these, added beside the look, makes two
  assert.equal(killWords(LOOK).length, 1);
  const beside: Array<[string, string]> = [
    ['an alias called with a real signal', "const k = process.kill; if (id < 0) k(id, 'SIGTERM');"],
    ['a quoted property', "process['kill'](id, 'SIGTERM');"],
    ['process.kill.call', "process.kill.call(process, id, 'SIGTERM');"],
    ['a destructured name', 'const { kill } = process;'],
    ['an import of the name', "import { kill } from 'node:process';"],
    ['a call with a real signal', "process.kill(id, 'SIGTERM');"],
    ['a call with no signal', 'process.kill(id);'],
  ];
  for (const [what, text] of beside) assert.equal(killWords(`${LOOK}\n${text}`).length, 2, what);
  // a second call on the look's own line is counted too (the case the earlier check let through), and the look no longer stands alone on its line
  const sameLine = `${LOOK} if (id < 0) process.kill(id, 'SIGTERM');`;
  assert.equal(killWords(sameLine).length, 2, 'two occurrences on one line are two');
  assert.notEqual(killWords(`${LOOK} doSomethingElse();`)[0], LOOK, 'a statement beside the look is not the look alone');
  assert.equal(killWords(`  ${LOOK}`)[0], LOOK, 'the indent does not matter');
  // the old check (a call spelled kill( with a second argument that is not 0) did not see the alias
  const oldCounter = (t: string): number => (t.match(/\bkill\s*\(/g) ?? []).length;
  assert.equal(oldCounter(`${LOOK}\nconst k = process.kill; k(id, 'SIGTERM');`), 1, 'the old count saw only the look');
});
