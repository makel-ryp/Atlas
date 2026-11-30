// Round 14: the outbox cleanup is one recoverable step. A cleanup cut off at any point resends nothing that was acknowledged.
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { Outbox, OUTBOX_NAME, SENT_NAME, REFUSED_NAME, CollectorError } from '../src/outbox.js';
import { createFiles, type Files } from '../src/files.js';
import { createCollector, type PostFn } from '../src/collector.js';
import { RoundBook, parseRoundFile, type ShotRecord } from '../../core/src/index.js';
import { tempDir, removeTemps, startHub, closeAll, rounds, rig, runCopies, standIns, assertKnownAnswer } from './helpers.js';

afterEach(closeAll);
after(removeTemps);

const rec = (id: string, state: string): ShotRecord => ({ ShotID: id, PlayerName: 'ZZTEST-A', State: state }) as unknown as ShotRecord;
/** A clock the test moves: the outbox waits between failed cut-backs by it (1 s, 2 s, 4 s ... 30 s), so a test that wants the next try moves it past the longest wait. */
function clock(): { now: () => number; later: () => void } {
  let t = 5_000_000;
  return { now: () => t, later: () => void (t += 31_000) };
}
const label = (r: ShotRecord): string => `${r.ShotID}:${(r as unknown as { State: string }).State}`;

// ---- a Files that can be cut at the next write of a file ----

type Variant = 'before' | 'temp' | 'after' | 'torn' | 'landed';
interface Arm {
  file: string;
  op: 'write' | 'append';
  variant: Variant;
  /** How many matching writes go through before the cut: 1 makes the cut at the second write of the file (the mark after the count). */
  skip?: number;
  /** For the tally only: the write cut is the one that puts the count of the post on the disk (`prepare`). */
  phase?: 'prepare';
}
interface Cutting extends Files {
  arm(a: Arm | undefined): void;
  readonly fired: Arm[];
  /** While true, `keepPrefix` (the cut-back of a failed append) fails. */
  failCutBack: boolean;
  /** The `code` of the error a failing `keepPrefix` throws (for example 'ENOENT'); none by default. */
  cutBackCode: string | undefined;
}

/**
 * Wraps a Files. The next write that matches `arm` is cut: 'before' writes nothing; 'temp' writes the temporary file and
 * does not rename it (the leftover temporary file stays in the folder); 'after' completes the write and then fails (the
 * process died before it could go on); 'torn' appends half of the first line of the text, with no newline; 'landed' appends
 * the whole text and then fails (the bytes are on the disk, the call throws). Every cut throws.
 */
function cutting(inner: Files): Cutting {
  let armed: Arm | undefined;
  const fired: Arm[] = [];
  const hit = (name: string, op: Arm['op']): Arm | undefined => {
    if (armed === undefined || armed.file !== name || armed.op !== op) return undefined;
    if ((armed.skip ?? 0) > 0) {
      armed = { ...armed, skip: armed.skip! - 1 };
      return undefined;
    }
    const a = armed;
    armed = undefined;
    fired.push(a);
    return a;
  };
  const self: Cutting = {
    ...inner,
    arm: (a) => void (armed = a),
    fired,
    failCutBack: false,
    cutBackCode: undefined,
    keepPrefix(name, bytes) {
      if (self.failCutBack) throw Object.assign(new Error('cut-back failed'), self.cutBackCode === undefined ? {} : { code: self.cutBackCode });
      inner.keepPrefix(name, bytes);
    },
    writeData(name, text) {
      const a = hit(name, 'write');
      if (a === undefined) return inner.writeData(name, text);
      if (a.variant === 'temp') inner.writeData(`${name}.tmp`, text);
      if (a.variant === 'after') inner.writeData(name, text);
      throw new Error('cut off here');
    },
    appendDurable(name, text) {
      const a = hit(name, 'append');
      if (a === undefined) return inner.appendDurable(name, text);
      if (a.variant === 'torn') inner.appendData(name, text.slice(0, Math.max(1, Math.floor(text.indexOf(String.fromCharCode(10)) / 2))));
      if (a.variant === 'landed') inner.appendDurable(name, text);
      throw new Error('cut off here');
    },
    appendData(name, text) {
      const a = hit(name, 'append');
      if (a === undefined) return inner.appendData(name, text);
      if (a.variant === 'torn') inner.appendData(name, text.slice(0, Math.max(1, Math.floor(text.indexOf(String.fromCharCode(10)) / 2))));
      if (a.variant === 'landed') inner.appendData(name, text);
      throw new Error('cut off here');
    },
  };
  return self;
}

// ---- C.1 the reviewer's regression, at the outbox ----

const CUTS: Array<[string, Arm | undefined]> = [
  ['before the outbox is written', { file: OUTBOX_NAME, op: 'write', variant: 'before' }],
  ['after the outbox is replaced and before sent.json is written', { file: SENT_NAME, op: 'write', variant: 'before' }],
  ['inside the write of the outbox (the temporary file written, not renamed)', { file: OUTBOX_NAME, op: 'write', variant: 'temp' }],
  ['inside the write of sent.json (the temporary file written, not renamed)', { file: SENT_NAME, op: 'write', variant: 'temp' }],
  ['after both writes', undefined],
];

/** Three shots, the first revised twice, every post acknowledged: the history of the reviewer's case. */
function history(files: Files): Outbox {
  const a = new Outbox(files);
  a.load();
  assert.equal(a.queue([rec('S1', 'in play'), rec('S2', 'finished'), rec('S3', 'finished')]), 3);
  a.markSent(3);
  assert.equal(a.queue([rec('S1', 'in play 2')]), 1);
  a.markSent(1);
  assert.equal(a.queue([rec('S1', 'finished')]), 1);
  a.markSent(1);
  assert.equal(a.pending, 0);
  return a;
}
const LATEST = [rec('S1', 'finished'), rec('S2', 'finished'), rec('S3', 'finished')];

for (const [where, arm] of CUTS) {
  test(`C1. a cleanup cut off ${where}: after a restart nothing is waiting, nothing is resent, the counts are kept, and the round goes on`, () => {
    const dir = tempDir();
    const data = join(dir, 'data');
    const real = createFiles(data, join(dir, 'round.dat'));
    history(real);
    const cut = cutting(real);
    const b = new Outbox(cut);
    b.load();
    cut.arm(arm);
    if (arm === undefined) b.tidy(LATEST);
    else assert.throws(() => b.tidy(LATEST), /cut off here/);
    assert.equal(cut.fired.length, arm === undefined ? 0 : 1, 'the cut happened');

    const c = new Outbox(real);
    c.load();
    const again = c.batch(200).map(label);
    assert.equal(c.pending, 0, `acknowledged records are waiting to be sent again after the restart: ${JSON.stringify(again)}`);
    assert.deepEqual(again, [], 'the next batch is empty');
    assert.equal(c.sent, 5, 'the count of sent is what it was');
    assert.equal(c.refused, 0, 'the count of refused is what it was');
    const sentText = readFileSync(join(data, SENT_NAME), 'utf8');
    const outText = readFileSync(join(data, OUTBOX_NAME), 'utf8');
    // a second load gives the same, and writes nothing that changes the answer
    const d = new Outbox(real);
    d.load();
    assert.equal(d.pending, 0);
    assert.equal(d.sent, 5);
    assert.equal(d.refused, 0);
    assert.equal(readFileSync(join(data, SENT_NAME), 'utf8'), sentText, 'a second load leaves sent.json as it was');
    assert.equal(readFileSync(join(data, OUTBOX_NAME), 'utf8'), outText, 'a second load leaves the outbox as it was');
    // the round goes on: a known copy queues nothing; a new shot and a new revision are queued and only those wait
    assert.equal(d.queue(LATEST), 0, 'what is already known is not queued again');
    assert.equal(d.queue([rec('S4', 'in play'), rec('S2', 'revised')]), 2);
    assert.deepEqual(d.batch(200).map(label), ['S4:in play', 'S2:revised']);
    assert.equal(d.pending, 2);
  });
}

// ---- E1 the write of sent.json fails inside a cleanup and the program goes on (the collector catches a failed cleanup and keeps running) ----

test('E1. the write of sent.json fails once inside a cleanup, the same object goes on and queues a new shot and a new revision of a cleaned shot, then a fresh Outbox loads the folder: no error, exactly those two wait, in order, the counts are what they were, sent.json now carries the generation of the outbox, and a second load leaves both files byte for byte', () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  const real = createFiles(data, join(dir, 'round.dat'));
  const cut = cutting(real);
  const a = new Outbox(cut);
  a.load();
  assert.equal(a.queue([rec('S1', 'in play'), rec('S2', 'finished'), rec('S3', 'finished')]), 3);
  a.markSent(3);
  cut.arm({ file: SENT_NAME, op: 'write', variant: 'before' });
  assert.throws(() => a.tidy([rec('S1', 'in play'), rec('S2', 'finished'), rec('S3', 'finished')]), /cut off here/);
  // the same running program goes on: a new shot and a new revision of a cleaned shot are queued (on the disk, after the short lines); the hub is down
  assert.equal(a.queue([rec('S4', 'finished'), rec('S1', 'finished')]), 2);
  assert.equal(a.pending, 2);

  const b = new Outbox(real);
  assert.doesNotThrow(() => b.load(), 'the start is not refused');
  assert.deepEqual(b.batch(200).map(label), ['S4:finished', 'S1:finished'], 'the next batch holds exactly those two');
  assert.equal(b.pending, 2, 'exactly those two wait');
  assert.deepEqual((b as unknown as { waiting: ShotRecord[] }).waiting.map(label), ['S4:finished', 'S1:finished'], 'in order');
  assert.equal(b.sent, 3);
  assert.equal(b.refused, 0);
  const sentText = readFileSync(join(data, SENT_NAME), 'utf8');
  const sentFields = JSON.parse(sentText) as Record<string, unknown>;
  assert.match(String(sentFields.stream), /^[A-Za-z0-9_-]{8,64}$/, 'the folder has its stream (made before the outbox was first made)');
  delete sentFields.stream;
  assert.deepEqual(sentFields, { cursor: 3, sent: 3, refused: 0, gen: 1, ack: 0, covers: 0 }, 'sent.json carries the generation of the outbox, the position is the short lines');
  const outText = readFileSync(join(data, OUTBOX_NAME), 'utf8');
  const c = new Outbox(real);
  c.load();
  assert.equal(c.pending, 2);
  assert.equal(readFileSync(join(data, SENT_NAME), 'utf8'), sentText, 'a second load leaves sent.json as it was');
  assert.equal(readFileSync(join(data, OUTBOX_NAME), 'utf8'), outText, 'a second load leaves the outbox as it was');
});

// ---- C.2 the same through the program and the real hub: after the restart the hub receives no request at all ----

/** A loopback proxy in front of the hub that counts every request that reaches it, keeps their bodies, and can be made unreachable. */
async function countingProxy(targetUrl: string): Promise<{ url: string; count(): number; reset(): void; setDown(down: boolean): void; bodies(): string[] }> {
  const target = new URL(targetUrl);
  let n = 0;
  let down = false;
  let bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (down) {
        req.socket.destroy(); // the hub is unreachable: the connection is dropped
        return;
      }
      n++;
      const body = Buffer.concat(chunks);
      bodies.push(body.toString('utf8'));
      const up = httpRequest({ host: target.hostname, port: Number(target.port), method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, (u) => {
        res.writeHead(u.statusCode ?? 502, u.headers);
        u.pipe(res);
      });
      up.on('error', () => res.destroy());
      up.end(body);
    });
  });
  standIns.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    count: () => n,
    reset: () => {
      n = 0;
      bodies = [];
    },
    setDown: (d) => void (down = d),
    bodies: () => bodies.slice(),
  };
}

for (const [where, arm] of [CUTS[1]!, CUTS[0]!] as Array<[string, Arm]>) {
  test(`C2. through the program and the real hub: a cleanup cut off ${where}; the program is stopped and another started on the same folder: the hub receives no request at all, its answer is byte for byte what it was, nothing is pending`, async () => {
    const { url } = await startHub(tempDir());
    const proxy = await countingProxy(url);
    const r = rig(proxy.url);
    const first = r.make();
    await runCopies(r, first, 1, 38); // the whole recorded round, shots revised along the way, every post acknowledged
    await first.stop();
    const before = JSON.stringify(await rounds(url));
    assert.ok(proxy.count() > 5, 'the first program posted');

    // the cleanup is made due (a tiny limit) and cut off
    const cut = cutting(createFiles(r.data, r.gspro));
    const second = r.make({ files: cut, tidyOverBytes: 1 });
    cut.arm(arm);
    await second.tick();
    assert.equal(cut.fired.length, 1, 'the cleanup was cut off');
    await second.stop();

    // a new program on the same data folder and the same round file
    proxy.reset();
    const third = r.make();
    third.start();
    for (let i = 0; i < 5; i++) {
      await third.tick();
      assert.equal(proxy.count(), 0, `the hub received a request after the restart (tick ${i + 1})`);
      assert.equal(JSON.stringify(await rounds(url)), before, `the hub's rounds answer changed after the restart (tick ${i + 1})`);
      assert.equal(third.status().pending, 0, 'nothing is pending');
    }
    await third.stop();
  });
}

// ---- E2 the same through the program and the real hub: the cleanup's write of sent.json fails once and the program goes on ----

test('E2. through the program and the real hub: the write of sent.json in the cleanup fails once, the program goes on, the hub is made unreachable, a new shot is read and queued, the program is stopped; a new program on the same folder starts, sends exactly that one record and no acknowledged older revision, and the hub ends equal to what the round file says', async () => {
  const { url } = await startHub(tempDir());
  const proxy = await countingProxy(url);
  const r = rig(proxy.url);
  const first = r.make();
  await runCopies(r, first, 1, 38);
  await first.stop();
  assert.ok(proxy.count() > 5, 'the first program posted');

  const cut = cutting(createFiles(r.data, r.gspro));
  const second = r.make({ files: cut, tidyOverBytes: 1 });
  cut.arm({ file: SENT_NAME, op: 'write', variant: 'before' });
  await second.tick(); // the cleanup replaces the outbox; the write of sent.json fails; the program goes on
  assert.equal(cut.fired.length, 1, 'the write of sent.json failed');
  assert.equal(second.status().store, 'error');

  proxy.setDown(true);
  const records = JSON.parse(r.lastWritten!) as Array<Record<string, unknown>>;
  const fresh = { ...records[records.length - 1]!, ShotID: 'ZZTEST-NEW-SHOT' };
  r.write(JSON.stringify([...records, fresh]));
  await second.tick(); // the new shot is read and queued on the disk; the hub cannot be reached
  assert.equal(second.status().pending, 1, 'the new shot waits');
  await second.stop();

  proxy.setDown(false);
  proxy.reset();
  const third = r.make();
  third.start();
  for (let i = 0; i < 4 && (i === 0 || third.status().pending > 0); i++) await third.tick();
  assert.equal(third.status().pending, 0, 'nothing is pending');
  const sent = proxy.bodies().map((b) => (JSON.parse(b) as { records: Array<{ ShotID: string }> }).records.map((x) => x.ShotID));
  assert.deepEqual(sent, [['ZZTEST-NEW-SHOT']], 'exactly one request, carrying exactly that one record');
  await third.stop();

  // the hub ends equal to a book that was given the final round file at once (the hub also keeps the earlier round of the recording, which this file no longer holds)
  const book = new RoundBook();
  book.ingest(parseRoundFile(r.lastWritten!));
  const hubRounds = ((await rounds(url)) as { rounds: Array<{ roundId: number }> }).rounds;
  assert.ok(book.rounds().length > 0);
  for (const want of book.rounds()) {
    assert.deepEqual(hubRounds.find((x) => x.roundId === want.roundId), JSON.parse(JSON.stringify(want)), `round ${want.roundId} at the hub equals what the round file says`);
  }
});

// ---- C.3 generations that do not belong together ----

const SHORT = (id: string): string => JSON.stringify({ short: { id, fp: 'f'.repeat(64) } }) + '\n';
const BAD = /^(The outbox file (and the record of what was sent do not belong together|is damaged)|The record of what was sent is damaged)\. Stop the program and move the data folder aside/;

function plant(outboxText: string | undefined, sent: object | undefined): { dir: string; files: Files } {
  const dir = tempDir();
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  if (outboxText !== undefined) writeFileSync(join(data, OUTBOX_NAME), outboxText);
  if (sent !== undefined) writeFileSync(join(data, SENT_NAME), JSON.stringify(sent));
  return { dir, files: createFiles(data, join(dir, 'round.dat')) };
}

const MISMATCHES: Array<[string, string, object]> = [
  ['sent.json ahead of the outbox', SHORT('S1') + SHORT('S2'), { cursor: 2, sent: 2, refused: 0, gen: 1 }],
  ['the outbox two ahead of sent.json', '{"gen":2}\n' + SHORT('S1'), { cursor: 1, sent: 1, refused: 0, gen: 0 }],
  ['the outbox two ahead of a sent.json with no gen', '{"gen":2}\n' + SHORT('S1'), { cursor: 1, sent: 1, refused: 0 }],
  ['a header on a later line', SHORT('S1') + '{"gen":1}\n' + SHORT('S2'), { cursor: 1, sent: 1, refused: 0, gen: 0 }],
  ['a header that is a string', '{"gen":"1"}\n' + SHORT('S1'), { cursor: 1, sent: 1, refused: 0, gen: 0 }],
  ['a header that is negative', '{"gen":-1}\n' + SHORT('S1'), { cursor: 1, sent: 1, refused: 0, gen: 0 }],
  ['a header that is not whole', '{"gen":1.5}\n' + SHORT('S1'), { cursor: 1, sent: 1, refused: 0, gen: 0 }],
  ['a short line after a full record in an outbox one ahead (E3)', '{"gen":1}\n' + SHORT('S1') + JSON.stringify({ record: rec('S2', 'x') }) + '\n' + SHORT('S3'), { cursor: 1, sent: 1, refused: 0, gen: 0 }],
  ['a sent.json whose gen is not a whole number', SHORT('S1'), { cursor: 1, sent: 1, refused: 0, gen: 'one' }],
];

for (const [name, outboxText, sent] of MISMATCHES) {
  test(`C3. ${name}: refused with the plain message, nothing sent`, async () => {
    const { files } = plant(outboxText, sent);
    assert.throws(
      () => new Outbox(files).load(),
      (e: unknown) => e instanceof CollectorError && BAD.test(e.message) && !/ZZTEST|S1|S2|fff/.test(e.message),
    );
    // through the program: the start stops with the same refusal and no post is made
    const dir = tempDir();
    const data = join(dir, 'data');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, OUTBOX_NAME), outboxText);
    writeFileSync(join(data, SENT_NAME), JSON.stringify(sent));
    writeFileSync(join(dir, 'round.dat'), JSON.stringify([rec('S9', 'x')]));
    let posts = 0;
    const post: PostFn = async () => {
      posts++;
      return { status: 200, body: { added: 1, revised: 0, unchanged: 0, conflicts: 0 } };
    };
    const c = createCollector({ gsproFile: join(dir, 'round.dat'), dataDir: data, hubUrl: 'http://127.0.0.1:1', post });
    await assert.rejects(c.tick(), (e: unknown) => e instanceof CollectorError && BAD.test(e.message));
    assert.equal(posts, 0, 'nothing was sent');
  });
}

// ---- C.4 a folder written by today's program ----

test('C4. a folder written by today\'s program (no gen, no header): it loads, sends what waits, and its first cleanup moves it to generation 1; a start after that reads it', () => {
  const a = rec('A1', 'one');
  const b = rec('A2', 'two');
  const c = rec('A3', 'three');
  const { dir, files } = plant([a, b, c].map((x) => JSON.stringify({ record: x }) + '\n').join(''), { cursor: 1, sent: 1, refused: 0 });
  const data = join(dir, 'data');
  const ob = new Outbox(files);
  ob.load();
  assert.equal(ob.pending, 2);
  assert.deepEqual(ob.batch(10).map(label), ['A2:two', 'A3:three']);
  ob.markSent(2);
  assert.equal(JSON.parse(readFileSync(join(data, SENT_NAME), 'utf8')).gen, undefined, 'still generation 0 (no field) until a cleanup');
  ob.tidy([a, b, c]);
  assert.equal(JSON.parse(readFileSync(join(data, SENT_NAME), 'utf8')).gen, 1);
  assert.equal(readFileSync(join(data, OUTBOX_NAME), 'utf8').split('\n')[0], '{"gen":1}', 'the outbox begins with its header');
  const after = new Outbox(files);
  after.load();
  assert.equal(after.pending, 0);
  assert.equal(after.sent, 3);
  assert.equal(after.queue([a, b, c]), 0, 'the shots are remembered');
  after.tidy([a, b, c]);
  assert.equal(JSON.parse(readFileSync(join(data, SENT_NAME), 'utf8')).gen, 2);
  const third = new Outbox(files);
  third.load();
  assert.equal(third.pending, 0);
});

// ---- C.5 a seeded random drive of the outbox, with a cut at a random write ----

/** An in-memory data folder: the same operations as the real file module, with no disk, so thousands of steps are cheap. */
function memFiles(): Files {
  const store = new Map<string, string>();
  const cut = (name: string, bytes: number): void => {
    if (!store.has(name)) throw Object.assign(new Error('no such file'), { code: 'ENOENT' }); // as the real file module: a file that is not there cannot be cut
    store.set(name, Buffer.from(store.get(name)!, 'utf8').subarray(0, bytes).toString('utf8'));
  };
  return {
    statSource: () => undefined,
    copySource: () => undefined,
    readCopy: () => '',
    ensureDataDir: () => undefined,
    readData: (name) => store.get(name),
    readLines(name, _piece, onLine) {
      const text = store.get(name);
      if (text === undefined) return { validBytes: 0, tornBytes: 0 };
      const end = text.lastIndexOf('\n') + 1;
      for (const line of text.slice(0, end === 0 ? 0 : end - 1).split('\n')) if (end > 0) onLine(line);
      return { validBytes: Buffer.byteLength(text.slice(0, end)), tornBytes: Buffer.byteLength(text.slice(end)) };
    },
    keepPrefix: (name, bytes) => cut(name, bytes),
    appendData: (name, text) => void store.set(name, (store.get(name) ?? '') + text),
    appendDurable: (name, text) => void store.set(name, (store.get(name) ?? '') + text),
    writeData: (name, text) => void store.set(name, text),
  };
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rev = (r: ShotRecord): number => (r as unknown as { Rev: number }).Rev;
const shot = (id: string, n: number): ShotRecord => ({ ShotID: id, PlayerName: 'ZZTEST-A', Rev: n }) as unknown as ShotRecord;
const same = (x: ShotRecord, y: ShotRecord): boolean => x.ShotID === y.ShotID && rev(x) === rev(y);

type Op = 'queue' | 'ack' | 'refuse' | 'tidy';
/** What the drive counts: every kind of write cut, with the variant of the cut. */
type Tally = Record<string, number>;

/**
 * One seed. The model the test keeps: `pending` (queued, not yet done), `done` (the latest revision of each shot that is
 * certainly acknowledged or refused), `latest` (the latest revision of each shot, the copy a cleanup is given) and `uncertain`
 * (the one batch whose acknowledgement was the write that was cut: the hub already holds that content).
 */
function driveOne(seed: number, steps: number, tally: Tally): void {
  const rand = seeded(seed);
  const pick = (n: number): number => Math.floor(rand() * n);
  const mem = cutting(memFiles());
  let ob = new Outbox(mem);
  ob.load();
  let pending: ShotRecord[] = [];
  const done = new Map<string, number>();
  const latest = new Map<string, number>();
  let uncertain: ShotRecord[] = [];
  let doneCount = 0; // sent + refused, certainly
  let ackModel = 0; // posts certainly acknowledged: the number on the disk is this, or one more when the one batch whose mark was cut took
  let nextShot = 1;
  let step = 0;
  const where = (): string => `seed ${seed}, step ${step}`;

  const restartAndCheck = (what: string): void => {
    let fresh = new Outbox(mem);
    // sometimes the start's own repair write fails: that load throws, and the next load on the same folder repairs
    if (rand() < 0.3) mem.arm({ file: SENT_NAME, op: 'write', variant: 'before' });
    try {
      fresh.load();
    } catch (e) {
      if ((e as Error).message !== 'cut off here') throw new Error(`${where()} (${what}): a folder the program wrote is refused: ${(e as Error).message}`);
      tally['load/repair-write-failed'] = (tally['load/repair-write-failed'] ?? 0) + 1;
      mem.arm(undefined);
      fresh = new Outbox(mem);
      try {
        fresh.load();
      } catch (e2) {
        throw new Error(`${where()} (${what}): a folder the program wrote is refused after a failed repair: ${(e2 as Error).message}`);
      }
    }
    mem.arm(undefined);
    const waiting = (fresh as unknown as { waiting: ShotRecord[] }).waiting.slice();
    // a second load gives the same
    const again = new Outbox(mem);
    again.load();
    assert.deepEqual((again as unknown as { waiting: ShotRecord[] }).waiting, waiting, `${where()} (${what}): a second load gives the same`);
    for (const w of waiting) {
      const inU = uncertain.some((u) => same(u, w));
      const inPending = pending.some((p) => same(p, w));
      assert.ok(inU || inPending, `${where()} (${what}): a record waits that was neither never acknowledged nor the batch whose acknowledgement was cut: ${label(w)}`);
      const d = done.get(w.ShotID);
      assert.ok(inU || d === undefined || rev(w) > d, `${where()} (${what}): an older revision of an acknowledged shot waits: ${label(w)} (revision ${d} was acknowledged)`);
    }
    for (const p of pending) if (!uncertain.some((u) => same(u, p))) assert.ok(waiting.some((w) => same(w, p)), `${where()} (${what}): a record that was queued and never acknowledged is missing: ${label(p)}`);
    // the order of what waits is the order it was queued in
    const order = waiting.map((w) => uncertain.findIndex((u) => same(u, w)) >= 0 ? -1 : pending.findIndex((p) => same(p, w)));
    for (let i = 1; i < order.length; i++) assert.ok(order[i]! > order[i - 1]! || order[i - 1]! === -1 || order[i]! === -1, `${where()} (${what}): the waiting records are out of order`);
    // the counts: certainly done, plus the uncertain batch if its write took
    const total = fresh.sent + fresh.refused;
    const resent = waiting.filter((w) => uncertain.some((u) => same(u, w))).length;
    assert.ok(total >= doneCount && total <= doneCount + uncertain.length, `${where()} (${what}): the counts of sent and refused are ${total}, expected ${doneCount} to ${doneCount + uncertain.length}`);
    // sync the model with what the disk says
    for (const u of uncertain) {
      if (!waiting.some((w) => same(w, u))) {
        done.set(u.ShotID, Math.max(done.get(u.ShotID) ?? 0, rev(u)));
        doneCount++;
      }
    }
    // the number and the count on the disk (card 13, fix round 2, finding 10): the number is what the model says, or one more when the batch whose mark was cut took;
    // a count on the disk covers exactly records that a post was prepared for, and a start sends exactly that many again, whatever the batch size asked for
    const st = (fresh as unknown as { state: { ack: number; covers: number } }).state;
    assert.ok(st.ack === ackModel || (st.ack === ackModel + 1 && uncertain.length > 0), `${where()} (${what}): the number on the disk is ${st.ack}, expected ${ackModel}${uncertain.length > 0 ? ' or one more' : ''}`);
    if (st.covers > 0) {
      assert.ok(st.covers <= waiting.length, `${where()} (${what}): the count on the disk is more than what waits`);
      for (const w of waiting.slice(0, st.covers)) assert.ok(uncertain.some((u) => same(u, w)), `${where()} (${what}): the count on the disk covers a record no post was prepared for: ${label(w)}`);
      assert.equal(fresh.batch(1 + pick(4)).length, st.covers, `${where()} (${what}): a post that is out is sent again with exactly its count`);
    }
    ackModel = st.ack;
    void resent;
    pending = waiting.filter((w) => pending.some((p) => same(p, w)) || uncertain.some((u) => same(u, w)));
    uncertain = st.covers > 0 ? waiting.slice(0, st.covers) : []; // a count still on the disk after the start is still a post that may have reached the hub
    ob = fresh;
  };

  const markDone = (batch: ShotRecord[]): void => {
    for (const b of batch) done.set(b.ShotID, Math.max(done.get(b.ShotID) ?? 0, rev(b)));
    doneCount += batch.length;
    pending = pending.filter((p) => !batch.some((b) => same(b, p)));
  };

  for (step = 1; step <= steps; step++) {
    const op: Op = (['queue', 'queue', 'queue', 'ack', 'ack', 'refuse', 'tidy', 'tidy'] as const)[pick(8)]!;
    const cutHere = rand() < 0.35;
    // a cut of a write of sent.json in an ack or a refusal: at the write that puts the count of the post on the disk (`prepare`), or at the mark after it
    const sentArm = (): Arm => {
      const variant = (['before', 'temp', 'after'] as const)[pick(3)]!;
      const st = (ob as unknown as { state: { covers: number; stream?: string } }).state;
      const prepareWrites = st.covers === 0 || st.stream === undefined;
      return prepareWrites && rand() < 0.5 ? { file: SENT_NAME, op: 'write', variant, phase: 'prepare' } : { file: SENT_NAME, op: 'write', variant, skip: prepareWrites ? 1 : 0 };
    };
    const variants = (): Variant => (['before', 'temp', 'after', 'torn'] as const)[pick(4)]!;
    let arm: Arm | undefined;
    if (cutHere) {
      if (op === 'queue') arm = { file: OUTBOX_NAME, op: 'append', variant: (['before', 'torn', 'landed'] as const)[pick(3)]! };
      else if (op === 'ack') arm = sentArm();
      else if (op === 'refuse') arm = rand() < 0.4 ? { file: REFUSED_NAME, op: 'append', variant: rand() < 0.5 ? 'before' : 'torn' } : sentArm();
      else arm = { file: rand() < 0.5 ? OUTBOX_NAME : SENT_NAME, op: 'write', variant: (['before', 'temp', 'after'] as const)[pick(3)]! };
      void variants;
    }
    // a second way for a cut to end: the write fails (nothing reaches the disk) and the same object goes on, as the collector does after a failed write
    const goOn = arm !== undefined && rand() < 0.4;
    // a write that fails and goes on leaves nothing of itself in the file, except an append to the outbox (whole or in part), which `queue` cuts back
    if (goOn && arm !== undefined) arm = { ...arm, variant: arm.file === REFUSED_NAME && arm.variant === 'torn' ? 'before' : arm.op === 'write' && arm.variant === 'after' ? 'temp' : arm.variant };
    mem.arm(arm);
    // when the process ends at an append, nothing of its code runs after it: the cut-back of `queue` must not happen either
    mem.failCutBack = arm !== undefined && arm.op === 'append' && !goOn;
    const firedBefore = mem.fired.length;
    let batch: ShotRecord[] = [];
    let threw = false;
    let queuedRecords: ShotRecord[] = [];
    let shrank = false;
    try {
      if (op === 'queue') {
        const records: ShotRecord[] = [];
        const n = 1 + pick(3);
        for (let i = 0; i < n; i++) {
          if (latest.size > 0 && rand() < 0.5) {
            const ids = [...latest.keys()];
            const id = ids[pick(ids.length)]!;
            const r = shot(id, latest.get(id)! + 1 + (records.some((x) => x.ShotID === id) ? 1 : 0));
            if (!records.some((x) => x.ShotID === id)) records.push(r);
          } else {
            records.push(shot(`S${nextShot++}`, 1));
          }
        }
        queuedRecords = records;
        const got = ob.queue(records);
        assert.equal(got, records.length, `${where()}: every new record is queued`);
        for (const r of records) {
          pending.push(r);
          latest.set(r.ShotID, rev(r));
        }
      } else if (op === 'ack') {
        batch = ob.batch(1 + pick(4));
        if (batch.length > 0) {
          uncertain = [...uncertain, ...batch.filter((b) => !uncertain.some((u) => same(u, b)))];
          ob.prepare(batch.length); // the count goes to the disk before the post
          ob.markSent(batch.length);
          ackModel++;
          uncertain = uncertain.filter((u) => !batch.some((b) => same(b, u)));
          markDone(batch);
        }
      } else if (op === 'refuse') {
        batch = ob.batch(1 + pick(3));
        if (batch.length > 0) {
          uncertain = [...uncertain, ...batch.filter((b) => !uncertain.some((u) => same(u, b)))];
          ob.prepare(batch.length);
          ob.markRefused(batch.length, 400, step);
          uncertain = uncertain.filter((u) => !batch.some((b) => same(b, u)));
          markDone(batch);
        }
      } else if (ob.needsTidy(1)) {
        const all = [...latest].map(([id, n]) => shot(id, n));
        shrank = rand() < 0.3; // GSPro began a new round: the copy holds only a few shots, fewer than the position that sent.json held
        ob.tidy(shrank ? all.slice(-(1 + pick(3))) : all);
      }
    } catch (e) {
      assert.equal((e as Error).message, 'cut off here', `${where()}: ${(e as Error).message}`);
      threw = true;
    }
    mem.arm(undefined);
    mem.failCutBack = false;
    if (shrank) tally['tidy/shrinking-copy'] = (tally['tidy/shrinking-copy'] ?? 0) + 1;
    if (threw) {
      const a = mem.fired[mem.fired.length - 1]!;
      assert.equal(mem.fired.length, firedBefore + 1);
      const key = `${op}/${a.file}/${a.op}/${a.variant}${a.phase === 'prepare' ? '/prepare' : ''}${goOn ? '/goes-on' : ''}`;
      tally[key] = (tally[key] ?? 0) + 1;
      if (shrank && goOn && a.file === SENT_NAME) tally['tidy/shrinking-copy/sent-write-failed-and-goes-on'] = (tally['tidy/shrinking-copy/sent-write-failed-and-goes-on'] ?? 0) + 1;
      // an append that landed and was then cut by the process ending: its records are on the disk, were never acknowledged, and wait
      if (op === 'queue' && a.variant === 'landed' && !goOn) {
        for (const r of queuedRecords) {
          pending.push(r);
          latest.set(r.ShotID, rev(r));
        }
      }
      // a queue that was cut did not queue: nothing of it is in the model. A write that failed and went on leaves the batch (if any) uncertain until the next restart
      if (!goOn) restartAndCheck(`after a cut of ${key}`);
    } else if (mem.fired.length === firedBefore && rand() < 0.1) {
      restartAndCheck('a plain restart');
    }
  }
}

test('C5. a seeded random drive of the outbox with a cut at a random write, ending in a restart or in a failed write that the same object goes on from: after every restart no acknowledged older revision waits, nothing queued and not acknowledged is missing, the counts are right; every kind of write is cut many times (counted and asserted)', () => {
  const tally: Tally = {};
  const SEEDS = 120;
  for (let seed = 1; seed <= SEEDS; seed++) driveOne(seed, 400, tally);
  const kinds = [
    'queue/outbox.jsonl/append/before',
    'queue/outbox.jsonl/append/torn',
    'ack/sent.json/write/before',
    'ack/sent.json/write/temp',
    'ack/sent.json/write/after',
    'refuse/refused.jsonl/append/before',
    'refuse/refused.jsonl/append/torn',
    'refuse/sent.json/write/before',
    'refuse/sent.json/write/temp',
    'refuse/sent.json/write/after',
    // the cut is at the write of the count of the post (`prepare`), before the post
    'ack/sent.json/write/before/prepare',
    'ack/sent.json/write/temp/prepare',
    'ack/sent.json/write/after/prepare',
    'refuse/sent.json/write/before/prepare',
    'refuse/sent.json/write/temp/prepare',
    'refuse/sent.json/write/after/prepare',
    'tidy/outbox.jsonl/write/before',
    'tidy/outbox.jsonl/write/temp',
    'tidy/outbox.jsonl/write/after',
    'tidy/sent.json/write/before',
    'tidy/sent.json/write/temp',
    'tidy/sent.json/write/after',
    // the write fails and the same object goes on
    'queue/outbox.jsonl/append/before/goes-on',
    'ack/sent.json/write/before/goes-on',
    'ack/sent.json/write/before/prepare/goes-on',
    'refuse/sent.json/write/before/prepare/goes-on',
    'ack/sent.json/write/temp/goes-on',
    'refuse/refused.jsonl/append/before/goes-on',
    'refuse/sent.json/write/before/goes-on',
    'refuse/sent.json/write/temp/goes-on',
    'tidy/outbox.jsonl/write/before/goes-on',
    'tidy/outbox.jsonl/write/temp/goes-on',
    'tidy/sent.json/write/before/goes-on',
    'tidy/sent.json/write/temp/goes-on',
    // an append that reaches the disk (whole or in part) and then fails, with the same object going on and with the process ending there
    'queue/outbox.jsonl/append/landed/goes-on',
    'queue/outbox.jsonl/append/landed',
    'queue/outbox.jsonl/append/torn/goes-on',
    // a copy that shrinks (a new round), a cleanup of it whose write of sent.json fails and the object goes on, and a start whose own repair write fails
    'tidy/shrinking-copy',
    'tidy/shrinking-copy/sent-write-failed-and-goes-on',
    'load/repair-write-failed',
  ];
  console.log(`C5 cuts: ${JSON.stringify(tally)}`);
  for (const k of kinds) assert.ok((tally[k] ?? 0) >= 20, `coverage shrank: ${k} was cut ${tally[k] ?? 0} times, at least 20 are asked for (${JSON.stringify(tally)})`);
});

// ---- C.6 an empty copy never starts a cleanup ----

test('C6. an empty copy when a cleanup is due changes nothing in the data folder, and the next full read queues nothing', async () => {
  const { url } = await startHub(tempDir());
  const r = rig(url);
  const c = r.make({ tidyOverBytes: 1 });
  await runCopies(r, c, 1, 10);
  const outBefore = readFileSync(join(r.data, OUTBOX_NAME), 'utf8');
  const sentBefore = readFileSync(join(r.data, SENT_NAME), 'utf8');
  const queuedBefore = c.status().queued;
  r.write('[]'); // GSPro's file reads as empty at the moment a cleanup is due
  await c.tick();
  assert.equal(readFileSync(join(r.data, OUTBOX_NAME), 'utf8'), outBefore, 'the outbox is as it was');
  assert.equal(readFileSync(join(r.data, SENT_NAME), 'utf8'), sentBefore, 'sent.json is as it was');
  r.writeCopy(10);
  await c.tick();
  assert.equal(c.status().queued, queuedBefore, 'the next full read queues nothing');
  assert.equal(c.status().pending, 0);
  assert.ok(existsSync(join(r.data, OUTBOX_NAME)));
  await c.stop();
  // the same at the outbox
  const dir = tempDir();
  const real = createFiles(join(dir, 'data'), join(dir, 'round.dat'));
  const ob = history(real);
  ob.tidy(LATEST);
  const o1 = readFileSync(join(dir, 'data', OUTBOX_NAME), 'utf8');
  const s1 = readFileSync(join(dir, 'data', SENT_NAME), 'utf8');
  ob.tidy([]);
  assert.equal(readFileSync(join(dir, 'data', OUTBOX_NAME), 'utf8'), o1);
  assert.equal(readFileSync(join(dir, 'data', SENT_NAME), 'utf8'), s1);
});

// ---- round 15: the saved generation is held by a test; a failed append is cut back before anything else is appended ----

const X = (ids: string[]): ShotRecord[] => ids.map((id) => rec(id, 'finished'));
const occurrences = (text: string, id: string): number => text.split(`"ShotID":"${id}"`).length - 1;

for (const how of ['acknowledged', 'refused'] as const) {
  test(`F1. the saved generation after a good write of sent.json (${how}): the cleanup's write of sent.json fails and the program goes on; two records are queued and ${how}; a second cleanup, for a copy with fewer shots (a new round), fails at the same write; five shots are queued; a fresh Outbox loads: all five wait, in order, nothing else, the counts are what they were`, () => {
    const dir = tempDir();
    const real = createFiles(join(dir, 'data'), join(dir, 'round.dat'));
    const cut = cutting(real);
    const a = new Outbox(cut);
    a.load();
    assert.equal(a.queue(X(['X1', 'X2', 'X3'])), 3);
    a.markSent(3);
    cut.arm({ file: SENT_NAME, op: 'write', variant: 'before' });
    assert.throws(() => a.tidy(X(['X1', 'X2', 'X3'])), /cut off here/);
    assert.equal(a.queue(X(['Y1', 'Y2'])), 2);
    if (how === 'acknowledged') a.markSent(2);
    else a.markRefused(2, 400, 1);
    cut.arm({ file: SENT_NAME, op: 'write', variant: 'before' });
    assert.throws(() => a.tidy(X(['N1'])), /cut off here/); // GSPro began a new round: the copy holds one shot
    assert.equal(a.queue(X(['N2', 'N3', 'N4', 'N5', 'N6'])), 5);

    const b = new Outbox(real);
    b.load();
    assert.deepEqual((b as unknown as { waiting: ShotRecord[] }).waiting.map(label), ['N2:finished', 'N3:finished', 'N4:finished', 'N5:finished', 'N6:finished'], 'all five wait, in order, and nothing else');
    assert.equal(b.sent, how === 'acknowledged' ? 5 : 3);
    assert.equal(b.refused, how === 'acknowledged' ? 0 : 2);
  });
}

test('F2. a start whose own repair write fails: that load throws; the next load on the same folder repairs and nothing acknowledged waits', () => {
  const dir = tempDir();
  const data = join(dir, 'data');
  const real = createFiles(data, join(dir, 'round.dat'));
  history(real);
  const cutTidy = cutting(real);
  const b = new Outbox(cutTidy);
  b.load();
  cutTidy.arm({ file: SENT_NAME, op: 'write', variant: 'before' });
  assert.throws(() => b.tidy(LATEST), /cut off here/); // the process ends here: the outbox is one generation ahead
  const failing = cutting(real);
  failing.arm({ file: SENT_NAME, op: 'write', variant: 'before' });
  assert.throws(() => new Outbox(failing).load(), /cut off here/, 'the repair write of the first start fails: that load throws');
  const c = new Outbox(real);
  c.load();
  assert.equal(c.pending, 0, 'the next load repairs and nothing acknowledged waits');
  assert.equal(c.sent, 5);
  const sentFields = JSON.parse(readFileSync(join(data, SENT_NAME), 'utf8')) as Record<string, unknown>;
  assert.match(String(sentFields.stream), /^[A-Za-z0-9_-]{8,64}$/);
  delete sentFields.stream;
  assert.deepEqual(sentFields, { cursor: 3, sent: 5, refused: 0, gen: 1, ack: 0, covers: 0 });
});

function landedFiles(dir: string): { real: Files; cut: Cutting; text: () => string } {
  const real = createFiles(join(dir, 'data'), join(dir, 'round.dat'));
  return { real, cut: cutting(real), text: () => readFileSync(join(dir, 'data', OUTBOX_NAME), 'utf8') };
}

test('G1. an append that reaches the disk and then fails, twice (shots A and B), then T and its revision T r2, all acknowledged, then a fresh Outbox: nothing waits, and the outbox holds every record once', () => {
  const dir = tempDir();
  const { real, cut, text } = landedFiles(dir);
  const a = new Outbox(cut);
  a.load();
  for (const id of ['A', 'B']) {
    cut.arm({ file: OUTBOX_NAME, op: 'append', variant: 'landed' });
    assert.throws(() => a.queue([rec(id, 'r1')]), /cut off here/);
    assert.equal(a.queue([rec(id, 'r1')]), 1, 'the collector reads the same copy again and queues the same record'); // the second append
    a.markSent(1);
  }
  assert.equal(a.queue([rec('T', 'r1')]), 1);
  a.markSent(1);
  assert.equal(a.queue([rec('T', 'r2')]), 1);
  a.markSent(1);
  const b = new Outbox(real);
  b.load();
  const waiting = (b as unknown as { waiting: ShotRecord[] }).waiting.map(label);
  assert.equal(b.pending, 0, `acknowledged records are waiting to be sent again after the restart: ${JSON.stringify(waiting)}`);
  for (const id of ['A', 'B', 'T']) assert.ok(occurrences(text(), id) === (id === 'T' ? 2 : 1), `the outbox holds ${id} ${id === 'T' ? 'twice (two revisions)' : 'once'}`);
});

test('G2. part of the text lands (half of the first line, no newline) and the call throws: the file is byte for byte what it was; the next queue appends once; a fresh Outbox loads without dropping a line', () => {
  const dir = tempDir();
  const { real, cut, text } = landedFiles(dir);
  const a = new Outbox(cut);
  a.load();
  assert.equal(a.queue([rec('A', 'r1')]), 1);
  a.markSent(1);
  const before = text();
  cut.arm({ file: OUTBOX_NAME, op: 'append', variant: 'torn' });
  assert.throws(() => a.queue([rec('B', 'r1')]), /cut off here/);
  assert.equal(text(), before, 'byte for byte what it was before the append');
  assert.equal(a.pending, 0, 'nothing is counted');
  assert.equal(a.queue([rec('B', 'r1')]), 1);
  const b = new Outbox(real);
  assert.equal(b.load().droppedLine, false, 'no line is dropped');
  assert.deepEqual((b as unknown as { waiting: ShotRecord[] }).waiting.map(label), ['B:r1']);
  assert.equal(occurrences(text(), 'B'), 1);
});

test('G3. the cut-back fails too: the next queue appends nothing and throws; when the cut-back can succeed again, the one after appends once; at no point does the file hold a record twice', () => {
  const dir = tempDir();
  const { real, cut, text } = landedFiles(dir);
  const clk = clock();
  const a = new Outbox(cut, undefined, clk.now);
  a.load();
  cut.arm({ file: OUTBOX_NAME, op: 'append', variant: 'landed' });
  cut.failCutBack = true;
  assert.throws(() => a.queue([rec('A', 'r1')]), /cut off here/);
  assert.equal(occurrences(text(), 'A'), 1, 'the landed copy is still there, once');
  const stuck = text();
  clk.later(); // a failed cut-back waits before it is tried again (that wait is tested in round16.test.ts, C1)
  assert.throws(() => a.queue([rec('A', 'r1')]), /cut-back failed/, 'the next queue throws');
  assert.equal(text(), stuck, 'and appends nothing');
  assert.equal(a.pending, 0);
  cut.failCutBack = false;
  clk.later();
  assert.equal(a.queue([rec('A', 'r1')]), 1, 'the one after cuts back and appends once');
  assert.equal(occurrences(text(), 'A'), 1, 'the file holds the record once');
  const b = new Outbox(real);
  b.load();
  assert.deepEqual((b as unknown as { waiting: ShotRecord[] }).waiting.map(label), ['A:r1']);
  // a load clears the memory of a failed cut-back: it reads the file as it is
  cut.arm({ file: OUTBOX_NAME, op: 'append', variant: 'landed' });
  cut.failCutBack = true;
  assert.throws(() => a.queue([rec('C', 'r1')]), /cut off here/);
  a.load();
  cut.failCutBack = false;
  assert.equal(a.queue([rec('D', 'r1')]), 1, 'after a load the object appends again');
});

test('G4. through the program and the real hub behind the counting proxy: an append lands and throws on two reads, the round goes on with revised shots, everything is acknowledged, the program is stopped and a new one started on the same folder: from the restart on the hub receives no request', async () => {
  const { url } = await startHub(tempDir());
  const proxy = await countingProxy(url);
  const r = rig(proxy.url);
  const cut = cutting(createFiles(r.data, r.gspro));
  const first = r.make({ files: cut });
  for (let n = 1; n <= 38; n++) {
    if (n === 4 || n === 9) cut.arm({ file: OUTBOX_NAME, op: 'append', variant: 'landed' });
    r.writeCopy(n);
    await first.tick();
  }
  await runCopies(r, first, 38, 38); // the last copy again, and the drain
  assert.equal(cut.fired.length, 2, 'the append landed and threw twice');
  assert.equal(first.status().pending, 0);
  assertKnownAnswer(await rounds(url));
  await first.stop();
  proxy.reset();
  const second = r.make();
  second.start();
  for (let i = 0; i < 4; i++) {
    await second.tick();
    assert.equal(proxy.count(), 0, `the hub received a request after the restart (tick ${i + 1})`);
    assert.equal(second.status().pending, 0);
  }
  await second.stop();
});

// ---- round 16: a cut-back takes "the file is not there" only when nothing was counted ----

for (const how of ['landed', 'torn'] as const) {
  test(`H1. the append ${how === 'landed' ? 'lands (all of the text)' : 'lands in part (half of the first line)'} and throws, and the cut-back fails with ENOENT while the object has counted bytes: the next queue appends nothing until a cut-back succeeds; after it does the file is what the object counted plus the one new append, no record is in it twice, and a fresh Outbox loads it with nothing acknowledged waiting`, () => {
    const dir = tempDir();
    const { real, cut, text } = landedFiles(dir);
    const clk = clock();
    const a = new Outbox(cut, undefined, clk.now);
    a.load();
    assert.equal(a.queue([rec('A', 'r1')]), 1);
    a.markSent(1);
    const counted = text();
    cut.arm({ file: OUTBOX_NAME, op: 'append', variant: how });
    cut.failCutBack = true;
    cut.cutBackCode = 'ENOENT'; // the outbox is there, but the cut-back is told it is not (its temporary file gone before the rename, the folder not reachable for a moment)
    assert.throws(() => a.queue([rec('B', 'r1')]), /cut off here/);
    const stuck = text();
    clk.later();
    assert.throws(() => a.queue([rec('B', 'r1')]), /cut-back failed/, 'the next queue does not append while the cut-back fails');
    assert.equal(text(), stuck, 'nothing was appended');
    cut.failCutBack = false;
    clk.later();
    assert.equal(a.queue([rec('B', 'r1')]), 1);
    assert.equal(text(), counted + JSON.stringify({ record: rec('B', 'r1') }) + String.fromCharCode(10), 'the file is what the object had counted plus the one new append');
    assert.equal(occurrences(text(), 'B'), 1, 'no record is in the file twice');
    const b = new Outbox(real);
    assert.equal(b.load().droppedLine, false);
    assert.deepEqual((b as unknown as { waiting: ShotRecord[] }).waiting.map(label), ['B:r1'], 'only what was never acknowledged waits');
  });
}

test('H2. ENOENT with nothing counted (bytes 0) is still not an error: the first append ever fails before the file exists; the next queue appends as if nothing had happened', () => {
  const dir = tempDir();
  const { cut, text } = landedFiles(dir);
  const a = new Outbox(cut);
  a.load();
  cut.arm({ file: OUTBOX_NAME, op: 'append', variant: 'before' }); // nothing is written: the file is not made
  assert.throws(() => a.queue([rec('A', 'r1')]), /cut off here/);
  assert.equal(a.pending, 0);
  assert.equal(a.queue([rec('A', 'r1')]), 1, 'the next queue appends at once');
  assert.equal(text(), JSON.stringify({ record: rec('A', 'r1') }) + String.fromCharCode(10));
});

test('H3. load clears the memory of a failed cut-back: after a cut-back has failed, load is called on the same object; with keepPrefix still failing, the next queue appends at once and does not try a cut-back first', () => {
  const dir = tempDir();
  const { text, cut } = landedFiles(dir);
  const clk = clock();
  const a = new Outbox(cut, undefined, clk.now);
  a.load();
  assert.equal(a.queue([rec('A', 'r1')]), 1);
  a.markSent(1);
  cut.arm({ file: OUTBOX_NAME, op: 'append', variant: 'landed' });
  cut.failCutBack = true;
  assert.throws(() => a.queue([rec('B', 'r1')]), /cut off here/);
  clk.later();
  assert.throws(() => a.queue([rec('C', 'r1')]), /cut-back failed/, 'the flag is set: a cut-back is tried first and fails');
  a.load(); // the file is read as it is (B landed and waits)
  assert.equal(a.queue([rec('C', 'r1')]), 1, 'after a load the next queue appends at once, with keepPrefix still failing');
  assert.equal(occurrences(text(), 'C'), 1);
});

test('H4. the cut-back fails with ENOENT before anything has been acknowledged (the position is 0, bytes is more than 0): two shots queued and none acknowledged, then a third whose append lands and throws: the next queue appends nothing until a cut-back succeeds, and no record is in the file twice', () => {
  const dir = tempDir();
  const { real, cut, text } = landedFiles(dir);
  const clk = clock();
  const a = new Outbox(cut, undefined, clk.now);
  a.load();
  assert.equal(a.queue([rec('S1', 'r1'), rec('S2', 'r1')]), 2);
  const counted = text();
  cut.arm({ file: OUTBOX_NAME, op: 'append', variant: 'landed' });
  cut.failCutBack = true;
  cut.cutBackCode = 'ENOENT';
  assert.throws(() => a.queue([rec('S3', 'r1')]), /cut off here/);
  const stuck = text();
  clk.later();
  assert.throws(() => a.queue([rec('S3', 'r1')]), /cut-back failed/, 'the next queue does not append while the cut-back fails');
  assert.equal(text(), stuck, 'nothing was appended');
  cut.failCutBack = false;
  clk.later();
  assert.equal(a.queue([rec('S3', 'r1')]), 1);
  assert.equal(text(), counted + JSON.stringify({ record: rec('S3', 'r1') }) + String.fromCharCode(10), 'the file is what the object had counted plus the one new append');
  for (const id of ['S1', 'S2', 'S3']) assert.equal(occurrences(text(), id), 1, `${id} is in the file once`);
  const b = new Outbox(real);
  b.load();
  assert.deepEqual((b as unknown as { waiting: ShotRecord[] }).waiting.map(label), ['S1:r1', 'S2:r1', 'S3:r1']);
});
