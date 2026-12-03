// An early answer on a connection sent with `Connection: close` (finding A2 of the second review): a request refused
// before its body is read is still answered, because the socket is kept until the body has ended or the drain's time is over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, request } from 'node:http';
import { closeAll, copies, newKey, admin, startHosted, STREAM_A, until, withDatabase } from './hosted-helper.js';

/** Sends a post with `Connection: close` the way the review's probe did and says what status it read, or the error it met. */
function postClose(base: string, key: string, body: string): Promise<string> {
  const u = new URL(base);
  return new Promise((resolve) => {
    const req = request(
      {
        host: u.hostname,
        port: u.port,
        path: '/v1/bays/bay-4/shots',
        method: 'POST',
        agent: false,
        headers: { Connection: 'close', 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), 'Sim-Stream': STREAM_A, 'Sim-Post': '1', Authorization: `Bearer ${key}` },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(String(res.statusCode)));
        res.on('error', (e) => resolve(`error ${(e as NodeJS.ErrnoException).code}`));
      },
    );
    req.on('error', (e) => resolve(`error ${(e as NodeJS.ErrnoException).code ?? e.message}`));
    req.end(body);
  });
}

const bigBody = JSON.stringify({ records: copies.flatMap((c) => c.records).slice(0, 20) });

test('C1. a post refused before its body is read (no key, 401) is answered every time when sent with Connection: close, 50 of 50', { timeout: 300_000 }, async () => {
  assert.ok(bigBody.length > 500_000, `the body is ${bigBody.length} bytes`);
  await withDatabase(async (db) => {
    const run = await startHosted(db);
    try {
      const answers: string[] = [];
      for (let i = 0; i < 50; i++) answers.push(await postClose(run.base, `${'N'.repeat(42)}${i % 10}`, bigBody));
      assert.deepEqual(answers.filter((a) => a !== '401'), [], 'every answer was read');
    } finally {
      await closeAll(run);
    }
  });
});

test('C2. a post refused busy (503) before its body is read, with Connection: close, is answered 50 of 50', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held = 0;
    const run = await startHosted(db, {
      maxUnknownLookups: 1,
      hooks: {
        keyLookup: async (lane) => {
          if (lane === 'small') {
            held++;
            await gate;
          }
        },
      },
    });
    try {
      const first = postClose(run.base, `${'H'.repeat(42)}0`, '{}'); // takes the one slot of the small lane
      await until('the slot to be taken', () => held >= 1);
      const answers: string[] = [];
      for (let i = 0; i < 50; i++) answers.push(await postClose(run.base, `${'N'.repeat(42)}${i % 10}`, bigBody));
      assert.deepEqual(answers.filter((a) => a !== '503'), [], 'every busy answer was read');
      release();
      await first;
    } finally {
      release();
      await closeAll(run);
    }
  });
});

test('C3. a refusal still reaches a client that sent the whole large body first, and a keep-alive client can use its connection again', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const key = await newKey(c, 'bay-4');
    const run = await startHosted(db);
    try {
      // a good key, a route that is not there: refused 404 before the body is read, close asked
      const u = new URL(run.base);
      const code = await new Promise<string>((resolve) => {
        const req = request({ host: u.hostname, port: u.port, path: '/v1/bays/bay-4/nothing', method: 'POST', agent: false, headers: { Connection: 'close', Authorization: `Bearer ${key}`, 'Content-Length': String(Buffer.byteLength(bigBody)) } }, (res) => {
          res.resume();
          res.on('end', () => resolve(String(res.statusCode)));
        });
        req.on('error', (e) => resolve(`error ${(e as NodeJS.ErrnoException).code}`));
        req.end(bigBody);
      });
      assert.equal(code, '404');
      // keep-alive: two refusals on one connection
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      const one = (): Promise<{ status: number; reused: boolean }> =>
        new Promise((resolve, reject) => {
          const req = request({ host: u.hostname, port: u.port, path: '/v1/bays/bay-4/shots', method: 'POST', agent, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${'K'.repeat(43)}` } }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode ?? 0, reused: req.reusedSocket }));
          });
          req.on('error', reject);
          req.end('{"records":[]}');
        });
      assert.equal((await one()).status, 401);
      const second = await one();
      assert.equal(second.status, 401);
      assert.equal(second.reused, true, 'the second request used the same connection');
      agent.destroy();
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
