// Card 13, fix round 2, sitting B1: a data folder belongs to one server address and one bay; a post is cut by bytes as well as by count;
// an empty or unreadable takeover file; the key message. Stand-in posts only (the tests against the real hosted server are in sim/db-test).
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import * as collectorModule from '../src/collector.js';
import { checkBay, type CollectorOptions, type PostFn, type PostMeta } from '../src/collector.js';
import { CollectorError, Outbox, SENT_NAME } from '../src/outbox.js';
import { createFiles } from '../src/files.js';
import { takeFolderLock } from '../src/folder-lock.js';
import { startProgram } from '../src/program.js';
import { copies, manualTimer, removeTemps, closeAll, rig, rigs, runCopies, spyFiles, synth, synthSmall, tempDir, type Rig } from './helpers.js';

afterEach(async () => {
  rigs.length = 0;
  await closeAll();
});
after(removeTemps);

/** A made-up key of the shape the hosted server makes. A test value, never a real key. */
const KEY = 'TESTKEYTESTKEYTESTKEYTESTKEYTESTKEYTESTKEY';
const A = 'http://127.0.0.1:5101';
const B = 'http://127.0.0.1:5102';
const MAX_POST_BYTES = 1024 * 1024;

const okPost: PostFn = async (_u, body) => {
  const n = (JSON.parse(body) as { records: unknown[] }).records.length;
  return { status: 200, body: { added: n, revised: 0, unchanged: 0, conflicts: 0 } };
};

const unkeyed = (url: string): Partial<CollectorOptions> => ({ hubUrl: url, post: okPost });
const keyed = (url: string, bay = 'bay-4'): Partial<CollectorOptions> => ({ hubUrl: url, bay, bayKey: KEY, post: okPost });

/** Every file of a folder with its text, in name order, or '' when there is no folder. */
function snapshot(dir: string): string {
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .sort()
    .map((n) => (statSync(join(dir, n)).isDirectory() ? `${n}/` : `${n}=${readFileSync(join(dir, n), 'utf8')}`))
    .join('\n');
}

function sentOf(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, SENT_NAME), 'utf8')) as Record<string, unknown>;
}

/** A folder written by hand: an outbox of full records and, when given, a sent.json. */
function handFolder(r: Rig, sent: Record<string, unknown> | undefined, records: unknown[]): void {
  mkdirSync(r.data, { recursive: true });
  writeFileSync(join(r.data, 'outbox.jsonl'), records.map((x) => JSON.stringify({ record: x }) + '\n').join(''));
  if (sent !== undefined) writeFileSync(join(r.data, SENT_NAME), JSON.stringify(sent));
}

/** The start is refused with the plain message, before anything is read, sent or changed. */
function assertRefusedAtStart(r: Rig, extra: Partial<CollectorOptions>, why: string): void {
  const before = snapshot(r.data);
  const spy = spyFiles(createFiles(r.data, r.gspro));
  let posts = 0;
  const c = r.make({
    ...extra,
    files: spy.files,
    timer: manualTimer(),
    post: async (u, b, m) => {
      posts++;
      return okPost(u, b, m);
    },
  });
  assert.throws(
    () => c.start(),
    (e: unknown) => {
      assert.ok(e instanceof CollectorError, `${why}: a CollectorError`);
      assert.match(e.message, /move the data folder aside/, why);
      assert.ok(!e.message.includes(KEY), 'the key is not in the message');
      assert.ok(!/127\.0\.0\.1|5101|5102/.test(e.message), 'no address in the message');
      return true;
    },
    why,
  );
  assert.equal(posts, 0, `${why}: nothing was sent`);
  assert.deepEqual(
    spy.calls.map(([m]) => m).filter((m) => m === 'statSource' || m === 'copySource' || m === 'readCopy'),
    [],
    `${why}: GSPro's file was not looked at`,
  );
  assert.equal(snapshot(r.data), before, `${why}: the folder is as it was`);
}

/** A folder that has sent shots to `extra`'s address (and bay), made by a real run over a few copies. */
async function usedFolder(extra: Partial<CollectorOptions>, url: string): Promise<Rig> {
  const r = rig(url);
  const c = r.make(extra);
  await runCopies(r, c, 1, 3);
  assert.equal(c.status().pending, 0);
  assert.ok(c.status().sent > 0, 'something was sent');
  await c.stop();
  return r;
}

// ---- finding 7: one server address and one bay for life ----

test('I1. sent.json records the address and, when keyed, the bay: never the key; an unkeyed folder records the address only', async () => {
  const k = await usedFolder(keyed(A), A);
  const s = sentOf(k.data);
  assert.equal(s.to, A);
  assert.equal(s.bay, 'bay-4');
  assert.ok(!readFileSync(join(k.data, SENT_NAME), 'utf8').includes(KEY));
  const u = await usedFolder(unkeyed(A), A);
  assert.equal(sentOf(u.data).to, A);
  assert.equal('bay' in sentOf(u.data), false, 'no bay when unkeyed');
});

test('I2. a keyed folder that has sent is started again with the same address and bay: it goes on; the address spelled localhost is the same address', async () => {
  const r = await usedFolder(keyed(A), A);
  const again = r.make({ ...keyed(A), timer: manualTimer() });
  again.start();
  r.writeCopy(4);
  r.advance(31_000);
  await again.tick();
  assert.equal(again.status().pending, 0);
  await again.stop();
  const alias = r.make({ ...keyed('http://localhost:5101'), timer: manualTimer() });
  alias.start();
  await alias.stop();
});

test('I3. a keyed folder is pointed at another address, or at another bay: the start is refused with the move-aside message, before anything is read or sent (case: c1 of the review, a folder that has sent to a server and is pointed elsewhere)', async () => {
  const r = await usedFolder(keyed(A), A);
  assertRefusedAtStart(r, keyed(B), 'another address');
  assertRefusedAtStart(r, keyed(A, 'bay-5'), 'another bay');
  assertRefusedAtStart(r, unkeyed(A), 'the same address, the key and the bay taken off');
  // and the folder still goes on with its own settings
  const own = r.make({ ...keyed(A), timer: manualTimer() });
  own.start();
  await own.stop();
});

test('I4. an unkeyed folder (a hub on this PC) that has sent is given a key: refused; and pointed at another hub address: refused', async () => {
  const r = await usedFolder(unkeyed(A), A);
  assertRefusedAtStart(r, keyed(A), 'given a key, the same address');
  assertRefusedAtStart(r, keyed(B), 'given a key and another address');
  assertRefusedAtStart(r, unkeyed(B), 'another hub address');
});

test('I5. an empty folder takes whatever is configured: no folder at all, a folder with a zero record that names another address, and one with a refusal only is not empty', async () => {
  // no folder at all
  const none = rig(B);
  const c1 = none.make({ ...keyed(B), timer: manualTimer() });
  c1.start();
  await runCopies(none, c1, 1, 2);
  assert.equal(sentOf(none.data).to, B);
  await c1.stop();
  // a folder that names address A and has sent nothing
  const zero = rig(B);
  handFolder(zero, { cursor: 0, sent: 0, refused: 0, to: A }, []);
  const c2 = zero.make({ ...keyed(B), timer: manualTimer() });
  c2.start();
  await runCopies(zero, c2, 1, 2);
  assert.equal(c2.status().pending, 0);
  assert.equal(sentOf(zero.data).to, B);
  assert.equal(sentOf(zero.data).bay, 'bay-4');
  await c2.stop();
  // a folder that only refused something has dealt with shots: not empty
  const refusedOnly = rig(A);
  handFolder(refusedOnly, { cursor: 1, sent: 0, refused: 1, to: A }, synth(1));
  assertRefusedAtStart(refusedOnly, keyed(B), 'a folder that refused a shot is not empty');
});

test('I6. a folder of the merged version (no stream, nothing recorded) that has sent or queued: refused when the program has a key; with no key it is adopted as before: the shot waiting is sent, a stream and the address are recorded', async () => {
  const recs = synth(3, 'MG');
  const merged = (): Rig => {
    const r = rig(A);
    handFolder(r, { cursor: 2, sent: 2, refused: 0 }, recs);
    return r;
  };
  assertRefusedAtStart(merged(), keyed(A), 'merged folder with a key (loopback address)');
  assertRefusedAtStart(merged(), keyed(B), 'merged folder with a key, another address');
  // queued and nothing sent is also used
  const queuedOnly = rig(A);
  handFolder(queuedOnly, { cursor: 0, sent: 0, refused: 0 }, recs);
  assertRefusedAtStart(queuedOnly, keyed(A), 'merged folder with shots queued and none sent');
  // no key: adopted
  const r = merged();
  const c = r.make({ ...unkeyed(A), timer: manualTimer() });
  c.start();
  await c.tick();
  assert.equal(c.status().pending, 0);
  assert.equal(c.status().sent, 3);
  const s = sentOf(r.data);
  assert.equal(s.to, A);
  assert.equal(typeof s.stream, 'string');
  assert.equal(s.cursor, 3);
  await c.stop();
});

test('I7. a folder of the first keyed version (a stream, no recorded address) that has sent: refused when keyed, adopted with no key, and its stream and number are kept', async () => {
  const recs = synth(3, 'P3');
  const stream = 'abcdefgh12345678';
  const part3 = (): Rig => {
    const r = rig(A);
    handFolder(r, { cursor: 2, sent: 2, refused: 0, stream, ack: 1, covers: 0 }, recs);
    return r;
  };
  assertRefusedAtStart(part3(), keyed(A), 'a stream and no address, keyed');
  const r = part3();
  const seen: PostMeta[] = [];
  const c = r.make({ ...unkeyed(A), timer: manualTimer(), post: async (u, b, m) => (seen.push(m!), okPost(u, b, m)) });
  c.start();
  await c.tick();
  assert.deepEqual(seen, [{ stream, number: 2 }]);
  assert.equal(sentOf(r.data).to, A);
  assert.equal(sentOf(r.data).stream, stream);
  await c.stop();
});

test('I8. an empty folder that is only a sent.json of zeros, and a folder with no sent.json and no outbox, are empty; a damaged address or bay in sent.json is refused as damaged', () => {
  for (const bad of [{ to: 5 }, { to: '' }, { to: A, bay: 7 }, { bay: 'bay-4' }, { to: 'x'.repeat(400) }]) {
    const r = rig(A);
    handFolder(r, { cursor: 0, sent: 0, refused: 0, ...bad }, []);
    const c = r.make({ ...unkeyed(A), timer: manualTimer() });
    assert.throws(() => c.start(), (e: unknown) => e instanceof CollectorError && /damaged/.test(e.message), JSON.stringify(bad));
  }
});

test('I9. the address and the bay survive a cleanup of the outbox and every later write', async () => {
  const r = rig(A);
  const c = r.make({ ...keyed(A), tidyOverBytes: 1, timer: manualTimer() });
  c.start();
  await runCopies(r, c, 1, 6);
  assert.ok(Number(sentOf(r.data).gen) >= 1, 'a cleanup happened');
  assert.equal(sentOf(r.data).to, A);
  assert.equal(sentOf(r.data).bay, 'bay-4');
  await c.stop();
  assertRefusedAtStart(r, keyed(B), 'after a cleanup');
});

test('I10. through the program: a folder used for one server and started for another prints one plain line, exits 1, and leaves no lock behind', async () => {
  const r = await usedFolder(keyed(A), A);
  const lines: string[] = [];
  const codes: number[] = [];
  const env = { SIM_GSPRO_FILE: r.gspro, SIM_COLLECTOR_DATA: r.data, SIM_HUB_URL: B, SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY };
  const before = snapshot(r.data);
  const got = startProgram(env, { log: (l) => lines.push(l), error: (l) => lines.push(l), exit: (n) => void codes.push(n) }, { post: okPost, timer: manualTimer() });
  assert.equal(got, undefined);
  assert.deepEqual(codes, [1]);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^sim collector did not start: /);
  assert.match(lines[0]!, /move the data folder aside/);
  assert.ok(!lines[0]!.includes(KEY));
  assert.equal(snapshot(r.data), before);
  assert.equal(existsSync(join(r.data, 'collector.lock')), false);
});

// ---- item 15: a post is cut by bytes as well as by count ----

const bodyBytes = (recs: unknown[]): number => Buffer.byteLength(JSON.stringify({ records: recs }));
/** Records of made-up size: each holds `kb` thousand characters of padding beside the fields the library checks. */
const big = (n: number, kb: number, prefix = 'BG'): any[] => synth(n, prefix).map((x) => ({ ...x, Pad: 'x'.repeat(kb * 1000) }));

function freshOutbox(): { ob: Outbox; dir: string; reopen: () => Outbox } {
  const dir = tempDir();
  const open = (): Outbox => {
    const o = new Outbox(createFiles(join(dir, 'data'), join(dir, 'gspro.dat')));
    o.load();
    return o;
  };
  return { ob: open(), dir, reopen: open };
}

test('P1. the limit is 1 MiB of body and the batch of 200 is unchanged', () => {
  assert.equal((collectorModule as Record<string, unknown>).MAX_POST_BYTES, MAX_POST_BYTES);
});

test('P2. a batch stops before the record that would take the body past 1 MiB, by the bytes of the body as it will be sent; below the limit the count of 200 still rules', () => {
  const { ob } = freshOutbox();
  const recs = big(150, 100);
  ob.queue(recs);
  const first = ob.batch(200, MAX_POST_BYTES);
  assert.ok(first.length > 1 && first.length < 150, `the cut came at ${first.length}`);
  assert.ok(bodyBytes(first) <= MAX_POST_BYTES, 'the body is within the limit');
  assert.ok(bodyBytes(recs.slice(0, first.length + 1)) > MAX_POST_BYTES, 'one more would pass it');
  assert.deepEqual(first, recs.slice(0, first.length), 'the first records, in order');
  // small records: the count of 200 rules, as before
  const small = freshOutbox();
  small.ob.queue(synthSmall(450, 'SM'));
  assert.equal(small.ob.batch(200, MAX_POST_BYTES).length, 200);
});

test('P3. a post always holds at least one record: one record over the limit goes alone, and so does the next one that is over it', () => {
  const { ob } = freshOutbox();
  const recs = [...big(1, 9_000, 'HG'), ...big(2, 100, 'SM')];
  ob.queue(recs);
  assert.equal(bodyBytes(recs.slice(0, 1)) > MAX_POST_BYTES, true, 'the record is over 1 MiB');
  assert.deepEqual(ob.batch(200, MAX_POST_BYTES), recs.slice(0, 1));
  const tiny = freshOutbox();
  tiny.ob.queue(big(3, 100, 'TN'));
  assert.equal(tiny.ob.batch(200, 1000).length, 1, 'a limit below one record still sends one');
});

test('P4. a record whose ShotID is already in the batch still ends it', () => {
  const { ob } = freshOutbox();
  const a = synth(1, 'DUP')[0];
  ob.queue([a, { ...a, HoleResult: 5 }, ...synth(2, 'OT')]);
  assert.equal(ob.batch(200, MAX_POST_BYTES).length, 1);
});

test('P5. a post that is already out (its count is on the disk) is sent again with exactly that count, whatever the cut would now say', () => {
  const { ob, reopen } = freshOutbox();
  const recs = big(120, 100, 'CV');
  ob.queue(recs);
  const cutSays = ob.batch(200, MAX_POST_BYTES).length;
  assert.ok(cutSays < 120);
  const prepared = ob.prepare(120); // a post that was prepared for 120 records (more than the cut now allows)
  const after1 = reopen();
  assert.equal(after1.batch(200, MAX_POST_BYTES).length, 120, 'the same 120 again');
  assert.deepEqual(after1.prepare(120), prepared, 'under the same stream and number');
  const small = freshOutbox();
  small.ob.queue(recs);
  small.ob.prepare(50);
  assert.equal(small.reopen().batch(200, MAX_POST_BYTES).length, 50, 'and a count below the cut is sent as it was');
});

test('P6. through the program with a stand-in post: records that pass 1 MiB at fewer than 200 are cut into posts of at most 1 MiB with consecutive numbers, none refused', async () => {
  const r = rig(A);
  const bodies: string[] = [];
  const metas: PostMeta[] = [];
  const c = r.make({
    hubUrl: A,
    timer: manualTimer(),
    post: async (u, b, m) => {
      bodies.push(b);
      metas.push(m!);
      return okPost(u, b, m);
    },
  });
  const recs = big(120, 100, 'TW');
  r.write(JSON.stringify(recs));
  await c.tick();
  // each record is about 136 kB, so the 1 MiB cut holds 7 of them (951,635 bytes; an eighth would pass the cut): 17 full posts and one record, 18 in all
  assert.equal(bodies.length, 18, `${bodies.length} posts`);
  assert.deepEqual(metas.map((m) => m.number), bodies.map((_, i) => i + 1));
  assert.equal(new Set(metas.map((m) => m.stream)).size, 1, 'one stream');
  for (const b of bodies) assert.ok(Buffer.byteLength(b) <= MAX_POST_BYTES);
  const counts = bodies.map((b) => (JSON.parse(b) as { records: unknown[] }).records.length);
  assert.deepEqual(counts, [...Array(17).fill(7), 1], 'the program fills every post up to the cut');
  assert.equal(counts.reduce((s, n) => s + n, 0), 120);
  assert.equal(c.status().sent, 120);
  assert.equal(c.status().refused, 0);
  assert.equal(c.status().pending, 0);
  assert.equal(existsSync(join(r.data, 'refused.jsonl')), false, 'nothing refused');
  await c.stop();
});

test('P7. a restart between prepare and the answer sends the same count again under the same number, though more records wait by then', async () => {
  const r = rig(A);
  const first: Array<{ meta: PostMeta; body: string }> = [];
  const c1 = r.make({
    hubUrl: A,
    timer: manualTimer(),
    post: async (_u, b, m) => {
      first.push({ meta: m!, body: b });
      throw new Error('the network went');
    },
  });
  const recs = big(120, 100, 'RS');
  r.write(JSON.stringify(recs));
  await c1.tick();
  assert.equal(first.length, 1);
  const covers = (JSON.parse(first[0]!.body) as { records: unknown[] }).records.length;
  assert.equal(sentOf(r.data).covers, covers, 'the count is on the disk');
  await c1.stop();
  r.write(JSON.stringify([...recs, ...big(40, 100, 'RT')])); // more shots arrive meanwhile
  const again: Array<{ meta: PostMeta; body: string }> = [];
  const c2 = r.make({
    hubUrl: A,
    timer: manualTimer(),
    post: async (u, b, m) => {
      again.push({ meta: m!, body: b });
      return okPost(u, b, m);
    },
  });
  await c2.tick();
  assert.deepEqual(again[0]!.meta, first[0]!.meta, 'the same stream and number');
  assert.equal(again[0]!.body, first[0]!.body, 'the same body, byte for byte');
  assert.deepEqual(again.map((x) => x.meta.number), again.map((_, i) => i + 1), 'numbers go on one by one');
  for (const x of again) assert.ok(Buffer.byteLength(x.body) <= MAX_POST_BYTES);
  assert.equal(c2.status().pending, 0);
  assert.equal(c2.status().sent, 160);
  await c2.stop();
});

test('P8. the recorded round is sent in the same posts as before the byte cut (the count rule alone)', () => {
  const a = freshOutbox();
  const b = freshOutbox();
  let posts = 0;
  let largest = 0;
  for (const copy of copies) {
    a.ob.queue(copy.records);
    b.ob.queue(copy.records);
    while (a.ob.pending > 0 || b.ob.pending > 0) {
      const before = a.ob.batch(200);
      const withCut = b.ob.batch(200, MAX_POST_BYTES);
      assert.deepEqual(withCut, before, 'the same records in the same post');
      largest = Math.max(largest, bodyBytes(withCut));
      a.ob.prepare(before.length);
      a.ob.markSent(before.length);
      b.ob.prepare(withCut.length);
      b.ob.markSent(withCut.length);
      posts++;
    }
  }
  assert.ok(posts >= copies.length / 2, `the round made ${posts} posts`);
  assert.ok(largest < MAX_POST_BYTES / 4, `the largest real post is ${largest} bytes, far below the cut`);
});

// ---- finding 11: an empty or unreadable takeover file ----

/** The id of a process that has ended. */
function deadId(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  assert.ok(r.pid !== undefined && r.pid > 0);
  return r.pid;
}

function lockFolder(takeover: (dir: string) => void): string {
  const dir = join(tempDir(), 'data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'collector.lock'), `${deadId()} ${'a'.repeat(24)}\n`);
  takeover(dir);
  return dir;
}

test('L1. an empty collector.lock.takeover beside a lock of a dead process: the message says to move that file out, not to try again in a moment', () => {
  const dir = lockFolder((d) => writeFileSync(join(d, 'collector.lock.takeover'), ''));
  assert.throws(
    () => takeFolderLock(dir, () => undefined),
    (e: unknown) => {
      assert.ok(e instanceof CollectorError);
      assert.match(e.message, /collector\.lock\.takeover/);
      assert.match(e.message, /move that file out/);
      assert.doesNotMatch(e.message, /try again in a moment/);
      return true;
    },
  );
});

test('L2. a takeover file that cannot be read, or whose text is not one this program wrote, gets the same message', () => {
  for (const make of [(d: string) => mkdirSync(join(d, 'collector.lock.takeover')), (d: string) => writeFileSync(join(d, 'collector.lock.takeover'), 'not a lock text\n')]) {
    const dir = lockFolder(make);
    assert.throws(
      () => takeFolderLock(dir, () => undefined),
      (e: unknown) => e instanceof CollectorError && /collector\.lock\.takeover/.test(e.message) && /move that file out/.test(e.message) && !/try again in a moment/.test(e.message),
    );
  }
});

test('L3. a takeover file of another copy that is running still gets "try again in a moment" (a starter is replacing the lock right now)', () => {
  const dir = lockFolder((d) => writeFileSync(join(d, 'collector.lock.takeover'), `${process.ppid} ${'b'.repeat(24)}\n`));
  assert.throws(
    () => takeFolderLock(dir, () => undefined),
    (e: unknown) => e instanceof CollectorError && /try again in a moment/.test(e.message),
  );
});

test('L4. a takeover file of a dead process still gets its own message (as before)', () => {
  const dir = lockFolder((d) => writeFileSync(join(d, 'collector.lock.takeover'), `${deadId()} ${'c'.repeat(24)}\n`));
  assert.throws(
    () => takeFolderLock(dir, () => undefined),
    (e: unknown) => e instanceof CollectorError && /left by a copy that was killed/.test(e.message),
  );
});

// ---- finding 13: the message for a key that is too short or too long ----

test('M1. a key that is too short or too long is told the length rule, and the message never holds the key', () => {
  for (const key of ['short', 'a'.repeat(15), 'a'.repeat(129)]) {
    assert.throws(
      () => checkBay('bay-4', key),
      (e: unknown) => e instanceof CollectorError && /16 to 128/.test(e.message) && /letters, digits, - and _/.test(e.message) && !e.message.includes(key),
      `a key of ${key.length} characters`,
    );
  }
  assert.throws(
    () => checkBay('bay-4', 'has a space in it, sixteen or more'),
    (e: unknown) => e instanceof CollectorError && /16 to 128/.test(e.message),
  );
  assert.equal(checkBay('bay-4', 'a'.repeat(16)), 'a'.repeat(16));
  assert.equal(checkBay('bay-4', 'a'.repeat(128)), 'a'.repeat(128));
});

test('M2. main.ts no longer says the program sends only to this PC', () => {
  const text = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(text, /sends only to this PC/);
  assert.match(text, /SIM_BAY_KEY/);
});
