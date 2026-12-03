// Card 13, part 3: the bay program sends a stream and a number with every post, and a key when it has one.
// These tests use stand-in servers and stand-in posts. The tests against the real hosted server are in sim/db-test.
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { checkHubUrl, createCollector, type Collector, type CollectorEvent, type PostMeta } from '../src/collector.js';
import { CollectorError, Outbox, SENT_NAME } from '../src/outbox.js';
import { createFiles, type Files } from '../src/files.js';
import { startProgram } from '../src/program.js';
import { closeAll, heldPost, manualTimer, rig, rigs, removeTemps, standIns, synth, synthSmall, tempDir } from './helpers.js';

afterEach(async () => {
  rigs.length = 0;
  await closeAll();
});
after(removeTemps);

/** A made-up key of the shape the hosted server makes (43 characters of base64url). A test value, never a real key. */
const KEY = 'TESTKEYTESTKEYTESTKEYTESTKEYTESTKEYTESTKEY';
const STREAM_SHAPE = /^[A-Za-z0-9_-]{8,64}$/;

interface Seen {
  url: string;
  headers: IncomingMessage['headers'];
  ids: string[];
}

/** A tiny loopback server that records each request (path, headers, the ShotIDs of the body) and answers through `answer`. */
async function recorder(answer: (seen: Seen, res: ServerResponse, n: number) => void): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (d: Buffer) => chunks.push(d));
    req.on('end', () => {
      let ids: string[] = [];
      try {
        ids = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { records: Array<{ ShotID: string }> }).records.map((x) => x.ShotID);
      } catch {
        // not a post body
      }
      const s: Seen = { url: req.url ?? '', headers: req.headers, ids };
      seen.push(s);
      answer(s, res, seen.length);
    });
  });
  standIns.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

function ok(res: ServerResponse, n: number): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ added: n, revised: 0, unchanged: 0, conflicts: 0 }));
}

function status(code: number): (s: Seen, res: ServerResponse) => void {
  return (_s, res) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end('{}');
  };
}

function sentJson(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, SENT_NAME), 'utf8')) as Record<string, unknown>;
}

// ---- the number and the count on disk ----

test('S1. before a post is sent, the stream, the last number acknowledged and how many records the post covers are on disk; a 200 moves position, number and count in one write', async () => {
  const r = rig('http://127.0.0.1:1', false);
  const held = heldPost();
  const writes: string[] = [];
  const spy = spyOnWrites(createFiles(r.data, r.gspro), writes);
  const atPost: Array<Record<string, unknown>> = [];
  const post = (url: string, body: string, meta?: PostMeta) => {
    atPost.push(sentJson(r.data));
    return held.post(url, body, meta);
  };
  const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: r.hubUrl, now: r.now, timer: manualTimer(), files: spy, post });
  try {
    r.write(JSON.stringify(synth(4)));
    const pass = c.tick();
    await until(() => held.calls.length === 1);
    assert.equal(atPost.length, 1);
    assert.equal(atPost[0]!.covers, 4, 'the count was on the disk when the post was handed to the sender');
    assert.equal(atPost[0]!.ack, 0);
    assert.match(String(atPost[0]!.stream), STREAM_SHAPE);
    assert.deepEqual(held.calls[0]!.meta, { stream: atPost[0]!.stream, number: 1 });
    const writesBefore = writes.filter((w) => w === SENT_NAME).length;
    held.calls[0]!.release();
    await pass;
    assert.equal(writes.filter((w) => w === SENT_NAME).length, writesBefore + 1, 'the answer moves the position, the number and the count in one write');
    // the address the folder sends to is recorded beside the counts (card 13, fix round 2, finding 7); nothing else changed
    assert.deepEqual(sentJson(r.data), { cursor: 4, sent: 4, refused: 0, to: r.hubUrl, stream: atPost[0]!.stream, ack: 1, covers: 0 });
  } finally {
    held.openUp();
    await c.stop();
  }
});

test('S2. a 400 or a 413 goes to the refused file and does not use up the number; the next post has the same number', async () => {
  for (const refusal of [400, 413]) {
    const r = rig('http://127.0.0.1:1', false);
    const held = heldPost();
    const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: r.hubUrl, now: r.now, timer: manualTimer(), post: held.post });
    try {
      r.write(JSON.stringify(synthSmall(250)));
      const pass = c.tick();
      await until(() => held.calls.length === 1);
      held.calls[0]!.release({ status: refusal, body: { error: 'refused' } });
      await until(() => held.calls.length === 2);
      assert.equal(held.calls[0]!.meta!.number, 1);
      assert.equal(held.calls[1]!.meta!.number, 1, `after a ${refusal} the same number is used again`);
      assert.equal(held.calls[1]!.meta!.stream, held.calls[0]!.meta!.stream);
      held.calls[1]!.release();
      await pass;
      const s = sentJson(r.data);
      assert.equal(s.ack, 1);
      assert.equal(s.covers, 0);
      assert.equal(s.refused, 200);
      assert.equal(s.sent, 50);
    } finally {
      held.openUp();
      await c.stop();
    }
  }
});

test('S3. a program started on a folder that holds a count sends exactly those records again under the same number, however many more are waiting; the rest follow in the next post', async () => {
  const r = rig('http://127.0.0.1:1', false);
  const first = createCollector({
    gsproFile: r.gspro,
    dataDir: r.data,
    hubUrl: r.hubUrl,
    now: r.now,
    timer: manualTimer(),
    post: () => Promise.reject(new Error('the network is down')),
  });
  r.write(JSON.stringify(synth(5)));
  await first.tick(); // five records queued, the count of five on disk, the post failed
  assert.equal(sentJson(r.data).covers, 5);
  r.write(JSON.stringify(synth(12))); // seven more shots
  r.advance(60_000);
  await first.tick(); // queued; the retry sends the same five (see S4)
  await first.stop();

  const held = heldPost();
  const second = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: r.hubUrl, now: r.now, timer: manualTimer(), post: held.post });
  try {
    const pass = second.tick();
    await until(() => held.calls.length === 1);
    assert.deepEqual(held.calls[0]!.ids, synth(5).map((x) => x.ShotID), 'exactly the five that the count says, though twelve wait');
    assert.equal(held.calls[0]!.meta!.number, 1);
    held.calls[0]!.release();
    await until(() => held.calls.length === 2);
    assert.deepEqual(held.calls[1]!.ids, synth(12).slice(5).map((x) => x.ShotID), 'the rest follow');
    assert.equal(held.calls[1]!.meta!.number, 2);
    held.calls[1]!.release();
    await pass;
    assert.equal(second.status().pending, 0);
  } finally {
    held.openUp();
    await second.stop();
  }
});

test('S4. within one run too, a post that failed is sent again as it was (the server may have taken it), and the records that arrived since follow under the next number', async () => {
  const r = rig('http://127.0.0.1:1', false);
  const held = heldPost();
  let n = 0;
  const post = (url: string, body: string, meta?: PostMeta) => (++n === 1 ? Promise.reject(new Error('the answer was lost')) : held.post(url, body, meta));
  const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: r.hubUrl, now: r.now, timer: manualTimer(), post });
  try {
    r.write(JSON.stringify(synth(5)));
    await c.tick();
    assert.equal(c.status().server, 'down');
    r.write(JSON.stringify(synth(12)));
    r.advance(60_000);
    const pass = c.tick();
    await until(() => held.calls.length === 1);
    assert.deepEqual(held.calls[0]!.ids, synth(5).map((x) => x.ShotID));
    assert.equal(held.calls[0]!.meta!.number, 1);
    held.calls[0]!.release();
    await until(() => held.calls.length === 2);
    assert.deepEqual(held.calls[1]!.ids, synth(12).slice(5).map((x) => x.ShotID));
    assert.equal(held.calls[1]!.meta!.number, 2);
    held.calls[1]!.release();
    await pass;
  } finally {
    held.openUp();
    await c.stop();
  }
});

test('S5. a sent.json from the merged version, with no stream, is given one before anything is sent, and the old counts are kept', async () => {
  const r = rig('http://127.0.0.1:1', false);
  // a folder as the merged version left it: written through the outbox, by the old calls
  const files = createFiles(r.data, r.gspro);
  const old = new Outbox(files);
  old.load();
  old.queue(synth(3) as never);
  old.markSent(3);
  // the outbox now makes sent.json with a stream before its first line; the merged version's file had none, so it is written as it was
  writeFileSync(join(r.data, SENT_NAME), '{"cursor":3,"sent":3,"refused":0}');
  assert.equal('stream' in sentJson(r.data), false, 'control: the old file has no stream');
  const held = heldPost();
  const seen: Array<Record<string, unknown>> = [];
  const post = (url: string, body: string, meta?: PostMeta) => {
    seen.push(sentJson(r.data));
    return held.post(url, body, meta);
  };
  const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: r.hubUrl, now: r.now, timer: manualTimer(), post });
  try {
    r.write(JSON.stringify(synth(5)));
    const pass = c.tick();
    await until(() => held.calls.length === 1);
    assert.match(String(seen[0]!.stream), STREAM_SHAPE);
    assert.equal(seen[0]!.sent, 3);
    assert.equal(seen[0]!.cursor, 3);
    assert.equal(seen[0]!.ack, 0);
    assert.equal(seen[0]!.covers, 2);
    assert.deepEqual(held.calls[0]!.ids, synth(5).slice(3).map((x) => x.ShotID));
    held.calls[0]!.release();
    await pass;
  } finally {
    held.openUp();
    await c.stop();
  }
});

// ---- what goes over the wire ----

test('S6. every post, keyed or not, carries Sim-Stream and Sim-Post; a keyed one also carries the key and goes to the bay\'s address; an unkeyed one goes to /v0/shots with no key', async () => {
  for (const keyed of [true, false]) {
    const s = await recorder((q, res) => ok(res, q.ids.length));
    const r = rig(s.url, false);
    const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: s.url, now: r.now, timer: manualTimer(), ...(keyed ? { bay: 'bay-4', bayKey: KEY } : {}) });
    r.write(JSON.stringify(synth(4)));
    await c.tick();
    r.write(JSON.stringify(synth(6)));
    await c.tick();
    assert.equal(s.seen.length, 2, `keyed=${keyed}`);
    const [a, b] = s.seen as [Seen, Seen];
    assert.equal(a.url, keyed ? '/v1/bays/bay-4/shots' : '/v0/shots');
    assert.equal(a.headers.authorization, keyed ? `Bearer ${KEY}` : undefined);
    assert.match(String(a.headers['sim-stream']), STREAM_SHAPE);
    assert.equal(a.headers['sim-post'], '1');
    assert.equal(b.headers['sim-post'], '2');
    assert.equal(b.headers['sim-stream'], a.headers['sim-stream']);
    assert.equal(b.headers.authorization, keyed ? `Bearer ${KEY}` : undefined);
    assert.equal(c.status().server, 'up');
    await c.stop();
  }
});

// ---- the new states ----

for (const [code, word] of [
  [401, 'key-refused'],
  [403, 'wrong-bay'],
] as const) {
  test(`S7. a ${code} shows as ${word}, the batch stays, it tries again at the longest wait, with the same records under the same number`, async () => {
    const s = await recorder(status(code));
    const r = rig(s.url, false);
    const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: s.url, now: r.now, timer: manualTimer(), bay: 'bay-4', bayKey: KEY });
    r.write(JSON.stringify(synth(4)));
    await c.tick();
    assert.equal(c.status().server, word);
    assert.equal(c.status().pending, 4);
    assert.equal(c.status().sent, 0);
    assert.equal(c.status().retryDelayMs, 30_000);
    r.advance(29_999);
    await c.tick();
    assert.equal(s.seen.length, 1, 'not before the longest wait');
    r.advance(1);
    await c.tick();
    assert.equal(s.seen.length, 2);
    assert.deepEqual(s.seen[1]!.ids, s.seen[0]!.ids);
    assert.equal(s.seen[1]!.headers['sim-post'], s.seen[0]!.headers['sim-post']);
    assert.equal(c.status().pending, 4);
    await c.stop();
  });
}

test('S8. a 409 shows as folder-refused, one line is given once, nothing more is sent until the program is restarted, and the records keep waiting on disk', async () => {
  const s = await recorder(status(409));
  const r = rig(s.url, false);
  const events: CollectorEvent[] = [];
  const make = (): Collector => createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: s.url, now: r.now, timer: manualTimer(), bay: 'bay-4', bayKey: KEY, onEvent: (e) => events.push(e) });
  const c = make();
  r.write(JSON.stringify(synth(4)));
  await c.tick();
  assert.equal(c.status().server, 'folder-refused');
  assert.deepEqual(events, ['folder-refused']);
  for (let i = 0; i < 5; i++) {
    r.advance(10 * 60_000);
    r.write(JSON.stringify(synth(5 + i)));
    await c.tick();
  }
  assert.equal(s.seen.length, 1, 'nothing more is sent');
  assert.deepEqual(events, ['folder-refused'], 'the line is given once');
  assert.equal(c.status().server, 'folder-refused');
  assert.ok(c.status().pending >= 4, 'what is queued stays queued');
  await c.stop();
  const again = make(); // a restart: the program tries again
  await again.tick();
  assert.equal(s.seen.length, 2);
  await again.stop();
});

for (const code of [301, 302, 303, 307, 308]) {
  test(`S9. a ${code} redirect: nothing is sent to the new address, with or without a key`, async () => {
    const target = await recorder(status(200));
    for (const keyed of [true, false]) {
      const s = await recorder((_q, res) => {
        res.writeHead(code, { Location: `${target.url}/elsewhere` });
        res.end();
      });
      const r = rig(s.url, false);
      const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: s.url, now: r.now, timer: manualTimer(), ...(keyed ? { bay: 'bay-4', bayKey: KEY } : {}) });
      r.write(JSON.stringify(synth(4)));
      await c.tick();
      assert.equal(s.seen.length, 1);
      assert.equal(c.status().server, 'redirect', `keyed=${keyed}`);
      assert.equal(c.status().pending, 4);
      assert.equal(target.seen.length, 0, `keyed=${keyed}: nothing reached the new address`);
      await c.stop();
    }
  });
}

test('S10. the answer the sender reads has a size limit: a huge answer (with or without a length) shows as unexpected and nothing is marked sent', async () => {
  for (const chunked of [false, true]) {
    const s = await recorder((_q, res) => {
      const big = JSON.stringify({ added: 4, revised: 0, unchanged: 0, conflicts: 0, pad: 'x'.repeat(3_000_000) });
      if (chunked) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write(big.slice(0, 1_000_000));
        res.write(big.slice(1_000_000));
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(big) });
        res.end(big);
      }
    });
    const r = rig(s.url, false);
    const c = createCollector({ gsproFile: r.gspro, dataDir: r.data, hubUrl: s.url, now: r.now, timer: manualTimer(), bay: 'bay-4', bayKey: KEY });
    r.write(JSON.stringify(synth(4)));
    await c.tick();
    assert.equal(c.status().server, 'unexpected', `chunked=${chunked}`);
    assert.equal(c.status().sent, 0);
    assert.equal(c.status().pending, 4);
    await c.stop();
  }
});

// ---- the start rules ----

interface Started {
  started: boolean;
  lines: string[];
  exits: number[];
}

function start(env: Record<string, string>): Started {
  const dir = tempDir();
  const lines: string[] = [];
  const exits: number[] = [];
  const timer = manualTimer();
  // The key is handed in the way a test hands it (the bayKey option): the program no longer takes one from the environment.
  const { SIM_BAY_KEY, ...rest } = env;
  const c = startProgram(
    { SIM_GSPRO_FILE: join(dir, 'currentRound.dat'), SIM_COLLECTOR_DATA: join(dir, 'data'), ...rest },
    { log: (l) => lines.push(l), error: (l) => lines.push(l), exit: (n) => exits.push(n) },
    { timer, ...(SIM_BAY_KEY === undefined ? {} : { bayKey: SIM_BAY_KEY }) },
  );
  void c?.stop();
  return { started: c !== undefined, lines, exits };
}

test('S11. the start rules for SIM_HUB_URL, SIM_BAY and SIM_BAY_KEY', () => {
  const ok = (what: string, env: Record<string, string>): void => {
    const s = start(env);
    assert.equal(s.started, true, `${what}: ${s.lines.join(' | ')}`);
    assert.deepEqual(s.exits, [], what);
    assert.ok(!s.lines.join('\n').includes(KEY), `${what}: the key is not printed`);
  };
  const refused = (what: string, env: Record<string, string>, expect: RegExp): void => {
    const s = start(env);
    assert.equal(s.started, false, what);
    assert.deepEqual(s.exits, [1], what);
    const text = s.lines.join('\n');
    assert.match(text, expect, what);
    assert.ok(!text.includes(KEY), `${what}: the key is not in the message`);
  };

  // without a key: as merged
  ok('no key, loopback http', { SIM_HUB_URL: 'http://127.0.0.1:5077' });
  ok('no key, localhost http', { SIM_HUB_URL: 'http://localhost:5077' });
  ok('no settings at all', {});
  refused('no key, https', { SIM_HUB_URL: 'https://hub.example.test' }, /sim:bay-key/);
  refused('no key, http beyond this PC', { SIM_HUB_URL: 'http://hub.example.test:5077' }, /this PC/);
  refused('no key, a bay but no key', { SIM_HUB_URL: 'http://127.0.0.1:5077', SIM_BAY: 'bay-4' }, /sim:bay-key/);
  refused('an empty key is no key (https)', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY_KEY: '' }, /sim:bay-key/);

  // with a key
  ok('key, https', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY });
  ok('key, https with a port', { SIM_HUB_URL: 'https://hub.example.test:8443', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY });
  ok('key, loopback http', { SIM_HUB_URL: 'http://127.0.0.1:5077', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY });
  ok('key, localhost http', { SIM_HUB_URL: 'http://localhost:5077', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY });
  ok('key, a key with white space round it', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: 'bay-4', SIM_BAY_KEY: ` ${KEY}\n` });
  refused('key, no bay', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY_KEY: KEY }, /bay's name/);
  refused('key, empty bay', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: '', SIM_BAY_KEY: KEY }, /bay's name/);
  refused('key, a bay in capitals', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: 'Bay-4', SIM_BAY_KEY: KEY }, /bay's name/);
  refused('key, a bay with an underscore', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: 'bay_4', SIM_BAY_KEY: KEY }, /bay's name/);
  refused('key, a bay of 33 characters', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: 'a'.repeat(33), SIM_BAY_KEY: KEY }, /bay's name/);
  refused('key, http beyond this PC', { SIM_HUB_URL: 'http://hub.example.test:5077', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }, /https/);
  refused('key, http on a public address', { SIM_HUB_URL: 'http://203.0.113.9:5077', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }, /https/);
  refused('key, a made-up scheme', { SIM_HUB_URL: 'ftp://hub.example.test', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }, /https/);
  refused('key, https with a path', { SIM_HUB_URL: 'https://hub.example.test/x', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }, /https/);
  refused('key, https with a user name', { SIM_HUB_URL: 'https://someone@hub.example.test', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }, /https/);
  refused('key, https with a query', { SIM_HUB_URL: 'https://hub.example.test/?a=1', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }, /https/);
  refused('key, not an address', { SIM_HUB_URL: 'not a url', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }, /https/);
  refused('key, a key that is too short', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: 'bay-4', SIM_BAY_KEY: 'short' }, /bay key is not one/);
  refused('key, a key with a space inside', { SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: 'bay-4', SIM_BAY_KEY: 'TESTKEYTESTKEYTESTKEY TESTKEYTESTKEYTESTKEY' }, /bay key is not one/);

  // the address check on its own
  assert.equal(checkHubUrl('https://hub.example.test', true), 'https://hub.example.test');
  assert.equal(checkHubUrl('https://hub.example.test:8443/', true), 'https://hub.example.test:8443');
  assert.throws(() => checkHubUrl('https://hub.example.test'), /sim:bay-key/);
  assert.equal(checkHubUrl('http://127.0.0.1:5077'), 'http://127.0.0.1:5077');
});

test('S12. the key is in no message the start rules print, and the program started with a key says where it sends', () => {
  const s = start({ SIM_HUB_URL: 'https://hub.example.test', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY });
  assert.equal(s.started, true);
  const text = s.lines.join('\n');
  assert.ok(!text.includes(KEY));
  assert.ok(!text.includes('sends to this PC only'), 'a program that sends to a server must not say it sends to this PC only');
  assert.match(text, /bay-4/);
});

// ---- small helpers ----

/** A real file module that records the name of every writeData call. */
function spyOnWrites(real: Files, names: string[]): Files {
  return new Proxy(real, {
    get(target, prop: string) {
      const fn = (target as unknown as Record<string, unknown>)[prop];
      if (typeof fn !== 'function') return fn;
      return (...args: unknown[]) => {
        if (prop === 'writeData') names.push(String(args[0]));
        return (fn as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as Files;
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}

// ---- what a sent.json may hold ----

test('S13. a sent.json with a damaged stream, number or count is refused at start with the plain message; a count that is more than what waits is refused too', () => {
  const STREAM = 'a1b2c3d4e5f60718';
  const bad: Array<[string, Record<string, unknown>]> = [
    ['a stream with nothing else', { cursor: 0, sent: 0, refused: 0, stream: STREAM }],
    ['a stream too short', { cursor: 0, sent: 0, refused: 0, stream: 'abc', ack: 0, covers: 0 }],
    ['a stream with a space', { cursor: 0, sent: 0, refused: 0, stream: 'abcdefgh ijkl', ack: 0, covers: 0 }],
    ['a stream that is not text', { cursor: 0, sent: 0, refused: 0, stream: 7, ack: 0, covers: 0 }],
    ['a number below zero', { cursor: 0, sent: 0, refused: 0, stream: STREAM, ack: -1, covers: 0 }],
    ['a number that is not whole', { cursor: 0, sent: 0, refused: 0, stream: STREAM, ack: 1.5, covers: 0 }],
    ['a number at the server\'s limit', { cursor: 0, sent: 0, refused: 0, stream: STREAM, ack: 999_999_999, covers: 0 }],
    ['a count below zero', { cursor: 0, sent: 0, refused: 0, stream: STREAM, ack: 0, covers: -2 }],
    ['a count with no stream', { cursor: 0, sent: 0, refused: 0, covers: 2 }],
    ['a number with no stream', { cursor: 0, sent: 0, refused: 0, ack: 2 }],
    ['a count of three with nothing waiting', { cursor: 0, sent: 0, refused: 0, stream: STREAM, ack: 0, covers: 3 }],
  ];
  for (const [what, sent] of bad) {
    const r = rig('http://127.0.0.1:1', false);
    mkdirSync(r.data, { recursive: true });
    writeFileSync(join(r.data, SENT_NAME), JSON.stringify(sent));
    const outbox = new Outbox(createFiles(r.data, r.gspro));
    assert.throws(() => outbox.load(), (e: Error) => e instanceof CollectorError && /Stop the program and move the data folder aside/.test(e.message), what);
  }
  // and a good one loads
  const r = rig('http://127.0.0.1:1', false);
  mkdirSync(r.data, { recursive: true });
  writeFileSync(join(r.data, SENT_NAME), JSON.stringify({ cursor: 0, sent: 0, refused: 0, stream: STREAM, ack: 7, covers: 0 }));
  assert.doesNotThrow(() => new Outbox(createFiles(r.data, r.gspro)).load());
});
