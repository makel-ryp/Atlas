// Card 13, fix round 3, sitting B: the post's size and time limit that fit a bay's uplink (B1), two starters racing for a data folder (B3), and a refused
// folder left as it was when its outbox ends in a torn line (B5). Stand-in servers, a real PC hub and loopback only; two real processes for the race.
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { connect, createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as collectorModule from '../src/collector.js';
import { createCollector, defaultPost, MAX_POST_BYTES, type PostFn, type PostMeta } from '../src/collector.js';
import { CollectorError, Outbox } from '../src/outbox.js';
import { createFiles } from '../src/files.js';
import { takeFolderLock } from '../src/folder-lock.js';
import { assertKnownAnswer, closeAll, copies, manualTimer, rig, rigs, rounds, removeTemps, runCopies, sleep, spyFiles, standIn, startHub, synth, tempDir } from './helpers.js';

afterEach(async () => {
  rigs.length = 0;
  await closeAll();
  for (const s of tcpServers.splice(0)) {
    for (const k of sockets.splice(0)) k.destroy();
    await new Promise<void>((r) => s.close(() => r()));
  }
});
after(removeTemps);

const KEY = 'TESTKEYTESTKEYTESTKEYTESTKEYTESTKEYTESTKEY';
const A = 'http://127.0.0.1:5101';
const B = 'http://127.0.0.1:5102';
const MIB = 1024 * 1024;
const okPost: PostFn = async (_u, body) => ({ status: 200, body: { added: (JSON.parse(body) as { records: unknown[] }).records.length, revised: 0, unchanged: 0, conflicts: 0 } });
const bodyBytes = (recs: unknown[]): number => Buffer.byteLength(JSON.stringify({ records: recs }));
/** Records of made-up size: each holds `kb` thousand characters of padding beside the fields the library checks. */
const big = (n: number, kb: number, prefix = 'BG'): any[] => synth(n, prefix).map((x) => ({ ...x, Pad: 'x'.repeat(kb * 1000) }));

const tcpServers: TcpServer[] = [];
const sockets: Socket[] = [];

/** A proxy on loopback that passes `bytesPerSec` bytes a second from the client to the target (the bay's uplink), and the answer back at once. */
async function slowUplink(targetPort: number, bytesPerSec: number): Promise<number> {
  const server = createTcpServer((client) => {
    const up = connect(targetPort, '127.0.0.1');
    sockets.push(client, up);
    client.on('data', (chunk: Buffer) => {
      client.pause();
      up.write(chunk);
      setTimeout(() => client.resume(), (chunk.length / bytesPerSec) * 1000);
    });
    client.on('end', () => up.end());
    client.on('error', () => up.destroy());
    up.on('error', () => client.destroy());
    up.pipe(client);
  });
  tcpServers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as { port: number }).port;
}

// ---- B1: the cut is 1 MiB and the time limit of a post grows with its body ----

test('Q1. the cut is 1 MiB (1,048,576 bytes); the time limit is 10 s plus 1 s for every whole 64 KiB of body, never more than 55 s; a post just under the cut has 25 s', () => {
  assert.equal(MAX_POST_BYTES, 1_048_576);
  const limit = (collectorModule as Record<string, unknown>).postTimeoutMs as ((bytes: number) => number) | undefined;
  assert.equal(typeof limit, 'function', 'the time limit is a function of the body');
  const f = limit!;
  const K64 = 64 * 1024;
  assert.equal(f(0), 10_000);
  assert.equal(f(1_000), 10_000, 'a small post keeps its 10 seconds');
  assert.equal(f(K64 - 1), 10_000);
  assert.equal(f(K64), 11_000);
  assert.equal(f(100_000), 11_000, 'a post of 100 kB has 11 seconds');
  assert.equal(f(MIB), 26_000, 'a post of exactly 1 MiB has 26 seconds');
  assert.equal(f(MIB - 1), 25_000, 'a post just under the cut has 25 seconds (the papers give the uplink for that worst case)');
  assert.equal(f(1_043_393), 25_000, 'the post that mean-size shots make at the cut has 25 seconds');
  assert.equal(f(45 * K64), 55_000, 'the ceiling is reached at 45 times 64 KiB');
  assert.equal(f(16 * MIB), 55_000, 'one record over 1 MiB goes alone with up to 55 seconds');
  assert.equal(f(1_000 * MIB), 55_000);
  let last = 0;
  for (let b = 0; b <= 20 * MIB; b += 37_000) {
    assert.ok(f(b) >= last, 'never less for a larger body');
    assert.ok(f(b) <= 55_000);
    last = f(b);
  }
});

test('Q2. a post of 1 MiB through a loopback proxy that passes 64 KiB a second is taken (it needs about 16 seconds; the old limit of 10 seconds gave up)', { timeout: 60_000 }, async () => {
  const hit = await standIn((_q, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"added":0,"revised":0,"unchanged":0,"conflicts":0}');
  });
  const port = await slowUplink(hit.port, 64 * 1024);
  const body = JSON.stringify({ records: [], pad: 'x'.repeat(MIB - 23) });
  assert.equal(Buffer.byteLength(body), MIB, 'a body of exactly 1 MiB');
  const t0 = Date.now();
  const out = await defaultPost(`http://127.0.0.1:${port}/v0/shots`, body);
  const took = Date.now() - t0;
  assert.equal(out.status, 200);
  assert.equal(hit.hits.length, 1);
  assert.equal(hit.hits[0]!.bodyBytes, MIB, 'the whole body arrived');
  assert.ok(took >= 14_000 && took < 26_000, `the proxy held it back (took ${took} ms): the uplink was really slow, and the post still finished inside its 26 seconds`);
});

test('Q3. a post already out whose count makes it larger than 1 MiB is sent again as it is: all its records, the same stream and number', async () => {
  const r = rig(A);
  const recs = big(12, 100, 'OUT'); // 12 records of about 100 KB: over 1 MiB together
  assert.ok(bodyBytes(recs) > MAX_POST_BYTES);
  // a folder in which the count of 12 was written before the post, and the post never got its answer
  const ob = new Outbox(createFiles(r.data, r.gspro), undefined, undefined, { to: A });
  ob.load();
  ob.queue(recs);
  const meta = ob.prepare(12);
  const seen: Array<{ meta: PostMeta; body: string }> = [];
  const c = r.make({
    hubUrl: A,
    timer: manualTimer(),
    post: async (u, b, m) => {
      seen.push({ meta: m!, body: b });
      return okPost(u, b, m);
    },
  });
  r.write(JSON.stringify([...recs, ...big(3, 100, 'LATER')])); // more shots arrive meanwhile
  await c.tick();
  assert.equal(seen[0]!.meta.number, meta.number);
  assert.equal(seen[0]!.meta.stream, meta.stream);
  const first = (JSON.parse(seen[0]!.body) as { records: Array<{ ShotID: string }> }).records;
  assert.equal(first.length, 12, 'exactly the count on the disk');
  assert.ok(Buffer.byteLength(seen[0]!.body) > MAX_POST_BYTES, 'although that is more than the cut');
  assert.equal(seen[0]!.body, JSON.stringify({ records: recs }), 'byte for byte the same body');
  assert.equal(c.status().sent, 15);
  assert.equal(c.status().refused, 0);
  await c.stop();
});

test('Q4. a backlog is cut at 1 MiB with consecutive numbers (through the program with a stand-in post)', async () => {
  const r = rig(A);
  const bodies: Array<{ meta: PostMeta; size: number; n: number }> = [];
  const c = r.make({
    hubUrl: A,
    timer: manualTimer(),
    post: async (u, b, m) => {
      bodies.push({ meta: m!, size: Buffer.byteLength(b), n: (JSON.parse(b) as { records: unknown[] }).records.length });
      return okPost(u, b, m);
    },
  });
  const recs = big(100, 20, 'BK'); // 100 records of about 20 KB (the recording's mean is 20,064 bytes)
  r.write(JSON.stringify(recs));
  await c.tick();
  assert.ok(bodies.length >= 2, `${bodies.length} posts`);
  assert.deepEqual(bodies.map((b) => b.meta.number), bodies.map((_, i) => i + 1));
  for (const b of bodies) assert.ok(b.size <= MAX_POST_BYTES, `a post of ${b.size} bytes`);
  assert.equal(bodies.reduce((s, b) => s + b.n, 0), 100);
  assert.equal(c.status().refused, 0);
  await c.stop();
});

test('Q5. the recorded round is sent through a real PC hub in posts of at most 1 MiB, and gives the known scores', async () => {
  const { url } = await startHub(tempDir());
  const r = rig(url);
  const sizes: number[] = [];
  const c = r.make({
    hubUrl: url,
    post: async (u, b, m) => {
      sizes.push(Buffer.byteLength(b));
      return defaultPost(u, b, m);
    },
  });
  await runCopies(r, c, 1, copies.length);
  assert.ok(sizes.length >= copies.length / 2, `${sizes.length} posts`);
  assert.ok(Math.max(...sizes) <= MAX_POST_BYTES);
  assert.ok(Math.max(...sizes) < MAX_POST_BYTES / 8, 'the recorded round never comes near the cut');
  assert.equal(c.status().pending, 0);
  assert.equal(c.status().refused, 0);
  assertKnownAnswer(await rounds(url));
  await c.stop();
});

// ---- B3: two starters racing for a data folder ----

/** The id of a process that has ended. */
function deadId(): number {
  const r = spawnSync(process.execPath, ['-e', '0']);
  assert.ok(r.pid !== undefined && r.pid > 0);
  return r.pid;
}

const CHILD = fileURLToPath(new URL('./lock-race-child.ts', import.meta.url));

/** Runs one starter as its own process, ending by itself (its own hold, and a time limit of the spawn). Resolves to the one line it printed. */
function starter(dir: string, startAt: number, holdMs: number): Promise<string> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--import', 'tsx', CHILD, dir, `${startAt}`, `${holdMs}`], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 40_000, killSignal: 'SIGKILL', windowsHide: true });
    let out = '';
    p.stdout.on('data', (d: Buffer) => void (out += d.toString('utf8')));
    p.stderr.on('data', (d: Buffer) => void (out += d.toString('utf8')));
    p.on('close', () => resolve(out.trim()));
    p.on('error', (e) => resolve(`ERROR ${e.message}`));
  });
}

const PROMISED = [/^REFUSED Another copy of this program \(process \d+\) holds this data folder/, /^REFUSED Another copy of this program is starting on this data folder .* try again in a moment/];

test('R1. two real starters race for a folder whose lock names a process that is gone: exactly one takes it, and the other is told one of the two lines the README promises, 20 pairs one after another', { timeout: 600_000 }, async () => {
  const tally = { took: 0, holds: 0, moment: 0 };
  for (let pair = 1; pair <= 20; pair++) {
    const dir = join(tempDir(), 'data');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'collector.lock'), `${deadId()} ${'a'.repeat(24)}\n`);
    const startAt = Date.now() + 3_000;
    const [one, two] = await Promise.all([starter(dir, startAt, 1_500), starter(dir, startAt, 1_500)]);
    const lines = [one, two];
    const took = lines.filter((l) => l === 'TOOK');
    assert.equal(took.length, 1, `pair ${pair}: exactly one took the folder: ${JSON.stringify(lines)}`);
    const other = lines.find((l) => l !== 'TOOK')!;
    assert.ok(PROMISED.some((re) => re.test(other)), `pair ${pair}: the other was told one of the two promised lines, not: ${other}`);
    assert.doesNotMatch(other, /cannot be locked|move that file out/, `pair ${pair}`);
    tally.took++;
    if (/holds this data folder/.test(other)) tally.holds++;
    else tally.moment++;
  }
  assert.equal(tally.took, 20);
  console.log(`# R1: 20 pairs; the other starter was told "holds this data folder" ${tally.holds} times and "try again in a moment" ${tally.moment} times`);
});

test('R2. a takeover file that is still empty after a starter made it is given time to be written (a slow or scanned disk) before it is called abandoned: written 600 ms late, the start is told to try again in a moment', { timeout: 60_000 }, async () => {
  const dir = join(tempDir(), 'data');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'collector.lock'), `${deadId()} ${'a'.repeat(24)}\n`);
  const takeover = join(dir, 'collector.lock.takeover');
  // a real starter of another process: it makes the takeover file, writes its text 600 ms later, holds it a few seconds, and ends by itself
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
  const child = spawn(process.execPath, ['-e', script, takeover, '600', '4000'], { stdio: 'ignore', timeout: 20_000, killSignal: 'SIGKILL', windowsHide: true });
  const ended = new Promise<void>((r) => child.on('close', () => r()));
  const until = Date.now() + 10_000;
  while (!existsSync(takeover) && Date.now() < until) await sleep(5);
  assert.ok(existsSync(takeover), 'the other starter made its takeover file');
  assert.equal(statSync(takeover).size, 0, 'and it is empty at this moment');
  let said = '';
  try {
    takeFolderLock(dir, () => undefined);
    said = 'TOOK';
  } catch (e) {
    said = (e as Error).message;
  }
  await ended;
  assert.match(said, /try again in a moment/);
  assert.doesNotMatch(said, /move that file out/);
});

// ---- B5: a folder refused at start is left byte for byte as it was ----

function snapshot(dir: string): string {
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .sort()
    .map((n) => (statSync(join(dir, n)).isDirectory() ? `${n}/` : `${n}=${readFileSync(join(dir, n), 'utf8')}`))
    .join('\n');
}

/** A folder that has sent shots to `A` as bay-4 (a real run), and then a last outbox line cut short, as a crash leaves it. */
async function tornFolder(): Promise<ReturnType<typeof rig>> {
  const r = rig(A);
  const c = r.make({ hubUrl: A, bay: 'bay-4', bayKey: KEY, post: okPost, timer: manualTimer() });
  await runCopies(r, c, 1, 3);
  assert.ok(c.status().sent > 0);
  await c.stop();
  const path = join(r.data, 'outbox.jsonl');
  writeFileSync(path, readFileSync(path, 'utf8') + '{"record":{"ShotID":"CUT-SHO');
  return r;
}

test('F1. a folder whose outbox ends in a torn line and that is refused for its address or its bay is left byte for byte as it was', async () => {
  for (const [what, extra] of [
    ['another address', { hubUrl: B, bay: 'bay-4', bayKey: KEY }],
    ['another bay', { hubUrl: A, bay: 'bay-5', bayKey: KEY }],
    ['no key (the PC hub)', { hubUrl: A }],
  ] as const) {
    const r = await tornFolder();
    const before = snapshot(r.data);
    assert.ok(readFileSync(join(r.data, 'outbox.jsonl'), 'utf8').endsWith('CUT-SHO'), 'the outbox does end in a torn line');
    const spy = spyFiles(createFiles(r.data, r.gspro));
    let posts = 0;
    const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, files: spy.files, timer: manualTimer(), post: async (u, b, m) => (posts++, okPost(u, b, m)), ...extra });
    assert.throws(
      () => c.start(),
      (e: unknown) => e instanceof CollectorError && /another server address or another bay/.test(e.message),
      what,
    );
    assert.equal(posts, 0, `${what}: nothing was sent`);
    assert.equal(snapshot(r.data), before, `${what}: the folder is as it was, the torn line included`);
    assert.deepEqual(
      spy.calls.map(([m]) => m).filter((m) => m === 'keepPrefix' || m === 'writeData' || m === 'appendData' || m === 'appendDurable'),
      [],
      `${what}: nothing was written`,
    );
  }
});

test('F2. the same folder started with the address and the bay it recorded still has its torn line cut, and says so (the cut is not lost)', async () => {
  const r = await tornFolder();
  const events: string[] = [];
  const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: A, bay: 'bay-4', bayKey: KEY, timer: manualTimer(), post: okPost, onEvent: (e) => void events.push(e) });
  c.start();
  assert.deepEqual(events, ['dropped-line']);
  assert.ok(!snapshot(r.data).includes('CUT-SHO'), 'the torn line is gone');
  await c.stop();
});
