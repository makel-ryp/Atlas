// What a caller with no key (or a key and a big post) can cost the hosted server: findings 4 and 5 of the review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admin, closeAll, copies, newKey, postShots, raw, startHosted, STREAM_A, tablesText, until, withDatabase, type Raw } from './hosted-helper.js';
import { MAX_BODY_BYTES } from '../hub/src/server.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIB = 1024 * 1024;

/** Writes text to a socket on loopback and reports what came back and when the server closed it. */
function talk(base: string, text: string, waitMs: number): Promise<{ text: string; closed: boolean; closedAfterMs: number }> {
  const u = new URL(base);
  return new Promise((resolve) => {
    const s = net.connect({ host: u.hostname, port: Number(u.port) });
    const t0 = Date.now();
    let got = '';
    let closed = false;
    let closedAfterMs = -1;
    const done = (): void => {
      clearTimeout(timer);
      s.destroy();
      resolve({ text: got, closed, closedAfterMs });
    };
    const timer = setTimeout(done, waitMs);
    s.on('data', (d) => {
      got += d.toString('latin1');
    });
    s.on('error', () => undefined);
    s.on('close', () => {
      closed = true;
      closedAfterMs = Date.now() - t0;
      done();
    });
    s.write(text);
  });
}

test('H1. /healthz answers from what the server already knows: 150 requests make at most the first look at the database', { timeout: 240_000 }, async () => {
  await withDatabase(async (db) => {
    let looks = 0;
    const run = await startHosted(db, {
      healthEveryMs: 60_000,
      hooks: {
        health: async () => {
          looks++;
        },
      },
    });
    try {
      await until('the first look', () => looks >= 1);
      const before = looks;
      const answers = await Promise.all(Array.from({ length: 150 }, () => raw(run.base, { path: '/healthz' })));
      assert.ok(answers.every((a) => a.status === 200 && a.text === '{"ok":true}'));
      assert.ok(looks - before <= 1, `${looks - before} looks at the database for 150 requests`);
      assert.ok(looks <= 2, `${looks} looks in all`);
    } finally {
      await closeAll(run);
    }
  });
});

test('H2. /healthz shows the last look: 503 database_unreachable after a failed look, 200 again after a good one', { timeout: 240_000 }, async () => {
  await withDatabase(async (db) => {
    let down = false;
    const run = await startHosted(db, {
      healthEveryMs: 40,
      hooks: {
        health: async () => {
          if (down) throw new Error('down');
        },
      },
    });
    try {
      assert.equal((await raw(run.base, { path: '/healthz' })).status, 200);
      down = true;
      let last: Raw | undefined;
      await until('a failed look to show', async () => (last = await raw(run.base, { path: '/healthz' })).status === 503);
      assert.deepEqual(last?.body, { error: 'database_unreachable' });
      down = false;
      await until('a good look to show', async () => (await raw(run.base, { path: '/healthz' })).status === 200);
    } finally {
      await closeAll(run);
    }
  });
});

test('H3. key lookups in flight are capped: above the cap the answer is 503 busy at once and nothing is queued', { timeout: 240_000 }, async () => {
  await withDatabase(async (db) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started = 0;
    const run = await startHosted(db, {
      maxKeyLookups: 2,
      hooks: {
        keyLookup: async () => {
          started++;
          await gate;
        },
      },
    });
    try {
      const results: Array<Raw | undefined> = [];
      const sent = Array.from({ length: 5 }, (_, i) =>
        raw(run.base, { path: '/v1/bays/bay-4/rounds', headers: { Authorization: `Bearer ${'A'.repeat(42)}${i}` } }).then((r) => {
          results.push(r);
          return r;
        }),
      );
      await until('three answers while two lookups are held', () => results.length >= 3);
      assert.equal(started, 2, 'two lookups are in flight');
      assert.ok(results.every((r) => r?.status === 503 && r.text === '{"error":"busy"}'), JSON.stringify(results.map((r) => r?.status)));
      assert.equal((await raw(run.base, { path: '/healthz' })).status, 200, 'the health check does not wait for lookups');
      release();
      const all = await Promise.all(sent);
      assert.equal(all.filter((r) => r.status === 401).length, 2, 'the two held lookups end as 401 (a wrong key)');
      assert.equal(all.filter((r) => r.status === 503).length, 3);
      // the count came back down: the next request is looked up and refused as a wrong key
      assert.equal((await raw(run.base, { path: '/v1/bays/bay-4/rounds', headers: { Authorization: `Bearer ${'B'.repeat(43)}` } })).status, 401);
    } finally {
      release();
      await closeAll(run);
    }
  });
});

test('H4. the server sets its own header, request and keep-alive timeouts, and each one acts', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const key = await newKey(c, 'bay-4');
    let run = await startHosted(db);
    try {
      assert.deepEqual(run.hosted.limits(), {
        maxBodyBytes: 16 * MIB,
        maxKeyLookups: 4,
        healthEveryMs: 3000,
        headersTimeoutMs: 10_000,
        requestTimeoutMs: 60_000,
        keepAliveTimeoutMs: 5000,
      });
      await run.hosted.close();

      // headers that never finish
      run = await startHosted(db, { headersTimeoutMs: 300, requestTimeoutMs: 2000 });
      const slow = await talk(run.base, 'GET /healthz HTTP/1.1\r\nHost: x\r\nX-Slow: ', 6000);
      assert.equal(slow.closed, true, 'the server closed a connection whose headers never finished');
      assert.ok(slow.closedAfterMs < 5000, `closed after ${slow.closedAfterMs} ms`);
      await run.hosted.close();

      // a request whose body never finishes (a good key, so the body is awaited)
      run = await startHosted(db, { headersTimeoutMs: 300, requestTimeoutMs: 600 });
      const head = `POST /v1/bays/bay-4/shots HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/json\r\nContent-Length: 100000\r\nSim-Stream: ${STREAM_A}\r\nSim-Post: 1\r\n\r\n{"records":[`;
      const body = await talk(run.base, head, 6000);
      assert.equal(body.closed, true, 'the server closed a request whose body never finished');
      assert.ok(body.closedAfterMs < 5000, `closed after ${body.closedAfterMs} ms`);
      await run.hosted.close();

      // an idle keep-alive connection
      run = await startHosted(db, { keepAliveTimeoutMs: 300 });
      const idle = await talk(run.base, 'GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n', 6000);
      assert.match(idle.text, /^HTTP\/1\.1 200 /);
      assert.equal(idle.closed, true, 'the server closed an idle keep-alive connection');
      assert.ok(idle.closedAfterMs < 4000, `closed after ${idle.closedAfterMs} ms (the default would be about 6000)`);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('H5. a post is limited to what the bay program can send in one go, under the 32 MB of the hub of one PC, which does not change', { timeout: 300_000 }, async () => {
  // The sum: the bay program sends at most BATCH_RECORDS records per post (read from its source), and the largest record
  // GSPro really wrote in the recording is the size of one record.
  const batch = Number(/const BATCH_RECORDS = (\d+);/.exec(readFileSync(join(HERE, '..', 'collector', 'src', 'collector.ts'), 'utf8'))?.[1]);
  assert.equal(batch, 200, 'the bay program sends 200 records at most; if this changed, the limit must be thought over again');
  const all = copies.flatMap((x) => x.records);
  const biggest = all.reduce((a, b) => (JSON.stringify(b).length > JSON.stringify(a).length ? b : a));
  const biggestBytes = Buffer.byteLength(JSON.stringify(biggest));
  const worstBatch = batch * (biggestBytes + 1) + 14; // the commas and {"records":[]}
  assert.equal(MAX_BODY_BYTES, 32 * MIB, 'the hub of one PC keeps its 32 MB');

  await withDatabase(async (db) => {
    const c = await admin(db);
    const key = await newKey(c, 'bay-4');
    const run = await startHosted(db);
    try {
      const limit = run.hosted.limits().maxBodyBytes;
      assert.equal(limit, 16 * MIB);
      assert.ok(limit >= worstBatch * 1.25, `room to spare: ${limit} against the worst batch ${worstBatch}`);
      assert.ok(limit < MAX_BODY_BYTES);

      // over the limit: refused at once, from the declared length, before the body is read
      const huge = await talk(run.base, `POST /v1/bays/bay-4/shots HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/json\r\nContent-Length: ${17 * MIB}\r\nSim-Stream: ${STREAM_A}\r\nSim-Post: 1\r\n\r\n`, 5000);
      assert.match(huge.text, /^HTTP\/1\.1 413 /);
      assert.equal((await tablesText(c)).includes('"records"'), false);

      // the worst batch the bay program can send is taken
      const records = Array.from({ length: batch }, (_, i) => ({ ...biggest, ShotID: `ZZTEST-BIG-${String(i).padStart(4, '0')}` }));
      const p = await postShots(run.base, 'bay-4', key, STREAM_A, 1, records);
      assert.equal(p.status, 200, p.text.slice(0, 200));
      assert.equal(p.body.added, batch);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('H6. what is stored is the records as the library validated them and nothing a caller put beside them', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const key = await newKey(c, 'bay-4');
    const run = await startHosted(db);
    try {
      const records = copies[0]!.records;
      const res = await raw(run.base, {
        method: 'POST',
        path: '/v1/bays/bay-4/shots',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Sim-Stream': STREAM_A, 'Sim-Post': '1' },
        body: JSON.stringify({ records, ZZAdded: 'x'.repeat(100_000), note: { deep: ['ZZ-NOT-STORED'] } }),
      });
      assert.equal(res.status, 200);
      const stored = ((await c.query('select records from sim_posts')).rows[0] as { records: string }).records;
      assert.equal(stored, JSON.stringify(records));
      assert.equal((await tablesText(c)).includes('ZZAdded'), false);
      assert.equal((await tablesText(c)).includes('ZZ-NOT-STORED'), false);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
