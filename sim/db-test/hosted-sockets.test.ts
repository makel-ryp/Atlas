// A refused request's own socket is closed by the server (finding A3-r3 of the third review). After an early refusal (no key, 401)
// of a request that asked `Connection: close`, the server ends the request's socket once its body has ended, or when the one
// drain timer (2 s) is over; a keep-alive socket after an early refusal is closed too, within the keep-alive time. Callers with
// no key can therefore not hold a server socket for as long as they like.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { closeAll, raw, startHosted, withDatabase, type Running } from './hosted-helper.js';

/** The longest the server may keep the socket of a refused request that asked `Connection: close`: its drain timer is 2 s. */
const DRAIN_MS = 2000;
/** What a test allows on top, for a slow PC. */
const SLACK_MS = 2000;
/** What a caller with no key is told: 401, or 503 when the lane for keys not seen before is full (32 callers at once fill it). Both are refusals before the body is read. */
const REFUSED = ['HTTP/1.1 401 Unauthorized', 'HTTP/1.1 503 Service Unavailable'];

interface Seen {
  answer: string;
  /** ms from the start of the request until the server ended the connection, or -1 when it had not by the time the test looked. */
  closedAfterMs: number;
}

/**
 * One raw socket: sends a post with no key (and so refused 401 before its body is read), then sends `sent` bytes of the `declared` ones
 * (none at all, or all) and stays silent. Resolves when the server ends the connection or after `waitMs`.
 */
function refusedCaller(base: string, o: { connection: 'close' | 'keep-alive'; declared: number; sent: number; waitMs: number }): Promise<Seen> {
  const u = new URL(base);
  return new Promise((resolve) => {
    const t0 = Date.now();
    const parts: Buffer[] = [];
    let done = false;
    const finish = (closedAfterMs: number): void => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      socket.destroy();
      resolve({ answer: Buffer.concat(parts).toString('utf8').split('\r\n')[0] ?? '', closedAfterMs });
    };
    const socket = net.connect({ host: u.hostname, port: Number(u.port) });
    const limit = setTimeout(() => finish(-1), o.waitMs);
    socket.on('data', (c: Buffer) => parts.push(c));
    socket.on('close', () => finish(Date.now() - t0));
    socket.on('error', () => undefined);
    socket.on('connect', () => {
      const head = [
        'POST /v1/bays/bay-4/shots HTTP/1.1',
        `Host: ${u.host}`,
        `Connection: ${o.connection}`,
        'Content-Type: application/json',
        `Content-Length: ${o.declared}`,
        'Sim-Stream: a1b2c3d4e5f60718293a4b5c6d7e8f90',
        'Sim-Post: 1',
        `Authorization: Bearer ${'N'.repeat(43)}`,
        '',
        '',
      ].join('\r\n');
      socket.write(Buffer.concat([Buffer.from(head), Buffer.alloc(o.sent, 0x20)]));
    });
  });
}

async function many(n: number, base: string, o: Parameters<typeof refusedCaller>[1]): Promise<Seen[]> {
  return Promise.all(Array.from({ length: n }, () => refusedCaller(base, o)));
}

function summary(seen: Seen[]): string {
  return JSON.stringify({ answers: [...new Set(seen.map((s) => s.answer))], closed: seen.filter((s) => s.closedAfterMs >= 0).length, slowest: Math.max(...seen.map((s) => s.closedAfterMs)) });
}

async function withServer(extra: Parameters<typeof startHosted>[1], fn: (run: Running) => Promise<void>): Promise<void> {
  await withDatabase(async (db) => {
    const run = await startHosted(db, extra);
    try {
      await fn(run);
    } finally {
      await closeAll(run);
    }
  });
}

test('S1. 32 callers with no key, each a refused `Connection: close` post whose whole body was sent, are all ended by the server within the drain time, each after its refusal', { timeout: 120_000 }, async () => {
  await withServer({}, async (run) => {
    const t0 = Date.now();
    const rss0 = process.memoryUsage().rss;
    const seen = await many(32, run.base, { connection: 'close', declared: 700_000, sent: 700_000, waitMs: 30_000 });
    assert.deepEqual(seen.filter((s) => !REFUSED.includes(s.answer)), [], `every answer was read: ${summary(seen)}`);
    assert.deepEqual(seen.filter((s) => s.closedAfterMs < 0 || s.closedAfterMs > DRAIN_MS + SLACK_MS), [], `every socket ended by the server within ${DRAIN_MS + SLACK_MS} ms: ${summary(seen)}`);
    console.log(`S1 32 callers, whole body: ${summary(seen)}; all done after ${Date.now() - t0} ms; this process (server and callers) grew by ${Math.round((process.memoryUsage().rss - rss0) / 1024)} KiB`);
    assert.equal((await raw(run.base, { path: '/healthz' })).status, 200, 'the server still answers');
  });
});

test('S2. 32 callers with no key that declare a body and send none (`Connection: close`) are ended by the server within the one drain timer, each after its refusal', { timeout: 120_000 }, async () => {
  await withServer({}, async (run) => {
    const t0 = Date.now();
    const rss0 = process.memoryUsage().rss;
    const seen = await many(32, run.base, { connection: 'close', declared: 700_000, sent: 0, waitMs: 30_000 });
    assert.deepEqual(seen.filter((s) => !REFUSED.includes(s.answer)), [], `every answer was read: ${summary(seen)}`);
    assert.deepEqual(seen.filter((s) => s.closedAfterMs < 0 || s.closedAfterMs > DRAIN_MS + SLACK_MS), [], `every socket ended by the server within ${DRAIN_MS + SLACK_MS} ms: ${summary(seen)}`);
    console.log(`S2 32 callers, no body sent: ${summary(seen)}; all done after ${Date.now() - t0} ms; this process (server and callers) grew by ${Math.round((process.memoryUsage().rss - rss0) / 1024)} KiB`);
    assert.equal((await raw(run.base, { path: '/healthz' })).status, 200, 'the server still answers');
  });
});

test('S3. a keep-alive caller with no key whose refused post was sent whole is closed by the server within the keep-alive time, after its refusal', { timeout: 120_000 }, async () => {
  const keepAliveMs = 1000;
  await withServer({ keepAliveTimeoutMs: keepAliveMs }, async (run) => {
    const seen = await many(8, run.base, { connection: 'keep-alive', declared: 700_000, sent: 700_000, waitMs: 30_000 });
    assert.deepEqual(seen.filter((s) => !REFUSED.includes(s.answer)), [], `every answer was read: ${summary(seen)}`);
    assert.deepEqual(seen.filter((s) => s.closedAfterMs < 0 || s.closedAfterMs > keepAliveMs + SLACK_MS), [], `every keep-alive socket ended within ${keepAliveMs + SLACK_MS} ms: ${summary(seen)}`);
  });
});

test('S4. a keep-alive caller with no key that declares a body and sends none is closed by the server within the one drain timer', { timeout: 120_000 }, async () => {
  await withServer({ keepAliveTimeoutMs: 1000 }, async (run) => {
    const seen = await many(8, run.base, { connection: 'keep-alive', declared: 700_000, sent: 0, waitMs: 30_000 });
    assert.deepEqual(seen.filter((s) => !REFUSED.includes(s.answer)), [], `every answer was read: ${summary(seen)}`);
    assert.deepEqual(seen.filter((s) => s.closedAfterMs < 0 || s.closedAfterMs > DRAIN_MS + SLACK_MS), [], `every socket ended within ${DRAIN_MS + SLACK_MS} ms: ${summary(seen)}`);
  });
});
