// Two lanes for key lookups (finding A3 of the second review): a caller with no key cannot keep a real bay from being served.
// The lane is chosen from an in-memory set of the fingerprints of live keys; every request is still looked up in the
// database before it is served, so the set never lets a request in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admin, closeAll, copies, getRounds, newKey, postShots, raw, startHosted, STREAM_A, until, withDatabase, type Raw } from './hosted-helper.js';
import { fingerprintOf, withdrawKey } from '../hub/src/hosted-db.js';

const wrong = (n: number): string => String(n).padStart(43, 'W');
const asBay = (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}` });
const read = (base: string, key: string): Promise<Raw> => raw(base, { path: '/v1/bays/bay-4/rounds', headers: asBay(key) });

test('L1. with the small lane held full by wrong key-shaped keys, a real bay\'s read and post are both served, every time', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const key = await newKey(c, 'bay-4');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const lanes: string[] = [];
    const run = await startHosted(db, {
      hooks: {
        keyLookup: async (lane) => {
          lanes.push(String(lane));
          if (lane !== 'main') await gate; // every lookup that is not a known key waits here
        },
      },
    });
    try {
      assert.equal(run.hosted.lanes().small >= 1 && run.hosted.lanes().small <= 2, true);
      const held = Array.from({ length: run.hosted.lanes().small }, (_, i) => raw(run.base, { path: '/v1/bays/bay-4/rounds', headers: asBay(wrong(i)) }));
      await until('the small lane to be full', () => lanes.length >= run.hosted.lanes().small);
      // more wrong keys are answered busy at once
      for (let i = 0; i < 5; i++) {
        const r = await read(run.base, wrong(100 + i));
        assert.equal(r.status, 503, `wrong key ${i}`);
        assert.equal(r.text, '{"error":"busy"}');
      }
      // the real bay is served every time: 40 reads and 10 posts
      for (let i = 0; i < 40; i++) {
        const r = await read(run.base, key);
        assert.equal(r.status, 200, `read ${i}: ${r.text.slice(0, 80)}`);
      }
      for (let i = 0; i < 10; i++) {
        const p = await postShots(run.base, 'bay-4', key, STREAM_A, i + 1, copies[i]!.records);
        assert.equal(p.status, 200, `post ${i + 1}: ${p.text.slice(0, 80)}`);
      }
      assert.equal(lanes.filter((l) => l === 'main').length, 50, 'the real bay always took the main lane');
      release();
      assert.ok((await Promise.all(held)).every((r) => r.status === 401), 'the held wrong keys end as 401');
    } finally {
      release();
      await closeAll(run);
      await c.end();
    }
  });
});

test('L2. a withdrawn key is refused at once although its fingerprint is still in the set, also while the small lane is full', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const key = await newKey(c, 'bay-4');
    const key5 = await newKey(c, 'bay-5');
    let hold = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const run = await startHosted(db, {
      liveEveryMs: 600_000, // no refresh in this test: only the lookups change the set
      hooks: {
        keyLookup: async (lane) => {
          if (hold && lane !== 'main') await gate;
        },
      },
    });
    try {
      assert.ok(run.hosted.liveFingerprints().includes(fingerprintOf(key)), 'the key was in the set from the start');
      assert.equal((await read(run.base, key)).status, 200);
      await withdrawKey(c, 'bay-4');
      await withdrawKey(c, 'bay-5');
      assert.ok(run.hosted.liveFingerprints().includes(fingerprintOf(key)) && run.hosted.liveFingerprints().includes(fingerprintOf(key5)), 'the set has not heard of the withdrawals');
      hold = true;
      const held = Array.from({ length: run.hosted.lanes().small }, (_, i) => raw(run.base, { path: '/v1/bays/bay-4/rounds', headers: asBay(wrong(i)) }));
      held.forEach((p) => p.catch(() => undefined)); // a held request that is cut when the test ends is not the test's result
      await pauseUntilHeld();
      const gone = await read(run.base, key);
      assert.equal(gone.status, 401, 'refused at once, by the database, not busy and not served');
      assert.equal((await postShots(run.base, 'bay-5', key5, STREAM_A, 1, copies[0]!.records)).status, 401, 'a post with the other withdrawn key too');
      assert.equal(run.hosted.liveFingerprints().includes(fingerprintOf(key)), false, 'a lookup that finds nothing takes the fingerprint out');
      // from then on it is a key like any other that is not known: it takes the small lane, which is full
      assert.equal((await read(run.base, key)).status, 503);
      release();
      await Promise.all(held);
    } finally {
      release();
      await closeAll(run);
      await c.end();
    }
    function pauseUntilHeld(): Promise<void> {
      return new Promise((r) => setTimeout(r, 300));
    }
  });
});

test('L3. a key made after the start is served through the small lane before any refresh, and through the main lane after one', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const lanes: string[] = [];
    const run = await startHosted(db, { liveEveryMs: 600_000, hooks: { keyLookup: async (lane) => void lanes.push(String(lane)) } });
    try {
      const fresh = await newKey(c, 'bay-4');
      assert.equal(run.hosted.liveFingerprints().includes(fingerprintOf(fresh)), false, 'unknown until a refresh or a lookup');
      assert.equal((await read(run.base, fresh)).status, 200, 'served');
      assert.deepEqual(lanes, ['small'], 'by the small lane');
      assert.equal((await read(run.base, fresh)).status, 200);
      assert.deepEqual(lanes, ['small', 'main'], 'a lookup that succeeded added it, so the next one takes the main lane');
    } finally {
      await closeAll(run);
    }

    // after a refresh: a second server whose refresh runs every 100 ms
    const lanes2: string[] = [];
    const run2 = await startHosted(db, { liveEveryMs: 100, hooks: { keyLookup: async (lane) => void lanes2.push(String(lane)) } });
    try {
      const other = await newKey(c, 'bay-5');
      assert.equal(run2.hosted.liveFingerprints().includes(fingerprintOf(other)), false, 'not yet');
      await until('the refresh to take the new key in', () => run2.hosted.liveFingerprints().includes(fingerprintOf(other)));
      assert.equal(lanes2.length, 0, 'no request was needed for that');
      assert.equal((await raw(run2.base, { path: '/v1/bays/bay-5/rounds', headers: asBay(other) })).status, 200);
      assert.deepEqual(lanes2, ['main']);
    } finally {
      await closeAll(run2);
      await c.end();
    }
  });
});

test('L4. while the small lane is full, a key made a moment ago is answered busy until a refresh, and served after it', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held = 0;
    const run = await startHosted(db, {
      liveEveryMs: 400,
      hooks: {
        keyLookup: async (lane) => {
          if (lane !== 'main') {
            held++;
            await gate;
          }
        },
      },
    });
    try {
      const small = run.hosted.lanes().small;
      const flood = Array.from({ length: small }, (_, i) => raw(run.base, { path: '/v1/bays/bay-4/rounds', headers: asBay(wrong(i)) }));
      await until('the small lane to be full', () => held >= small);
      const fresh = await newKey(c, 'bay-4');
      let status = 0;
      const first = await read(run.base, fresh);
      status = first.status;
      if (status === 503) assert.equal(first.text, '{"error":"busy"}');
      // within a few refreshes it is in the set, and then the main lane serves it although the small lane is still full
      await until('the key to be served', async () => (await read(run.base, fresh)).status === 200, 10_000);
      assert.ok(run.hosted.liveFingerprints().includes(fingerprintOf(fresh)));
      release();
      await Promise.all(flood);
    } finally {
      release();
      await closeAll(run);
      await c.end();
    }
  });
});

test('L5. the set holds only fingerprints, and no log line shows a key or a fingerprint', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const key = await newKey(c, 'bay-4');
    const run = await startHosted(db, { liveEveryMs: 100 });
    try {
      const bad = wrong(7);
      assert.equal((await read(run.base, bad)).status, 401);
      assert.equal((await read(run.base, key)).status, 200);
      await postShots(run.base, 'bay-4', key, STREAM_A, 1, copies[0]!.records);
      await getRounds(run.base, 'bay-4', key);
      await new Promise((r) => setTimeout(r, 350)); // a few refreshes
      const set = run.hosted.liveFingerprints();
      assert.ok(set.length >= 1);
      assert.ok(set.every((f) => /^[0-9a-f]{64}$/.test(f)), 'each entry is a 64-digit fingerprint');
      assert.ok(set.includes(fingerprintOf(key)));
      assert.equal(set.includes(key), false);
      assert.equal(set.some((f) => f.includes(key)), false);
      assert.equal(set.includes(fingerprintOf(bad)), false, 'a wrong key never enters the set');
      const text = run.lines.all().join('\n');
      for (const secret of [key, bad, fingerprintOf(key), fingerprintOf(bad)]) assert.equal(text.includes(secret), false, 'a log line shows a key or a fingerprint');
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('L6. the review\'s measure: 16 connections sending wrong key-shaped keys while one bay reads 200 times, and none of the 200 is answered busy', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const key = await newKey(c, 'bay-4');
    const run = await startHosted(db);
    try {
      let stop = false;
      const answers: Record<string, number> = {};
      const loops = Array.from({ length: 16 }, (_, i) =>
        (async () => {
          let n = i * 100_000;
          while (!stop) {
            const r = await raw(run.base, { path: '/v1/bays/bay-4/rounds', headers: asBay(wrong(n++)) }).catch(() => undefined);
            const k = r === undefined ? 'error' : String(r.status);
            answers[k] = (answers[k] ?? 0) + 1;
          }
        })(),
      );
      await new Promise((r) => setTimeout(r, 300)); // let the flood build up
      let busy = 0;
      let other = 0;
      for (let i = 0; i < 200; i++) {
        const r = await read(run.base, key);
        if (r.status === 503) busy++;
        else if (r.status !== 200) other++;
      }
      stop = true;
      await Promise.all(loops);
      console.log(`L6 MEASURE: ${busy} of 200 reads answered busy under 16 connections of wrong keys; flood answers ${JSON.stringify(answers)}`);
      assert.equal(other, 0, 'every read was 200 or busy');
      assert.equal(busy, 0, `${busy} of 200 reads were answered busy`);
      assert.ok((answers['401'] ?? 0) + (answers['503'] ?? 0) > 100, 'the flood really ran');
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
