// Hosted server: the recorded round, restarts, two bays, and every line of decision 8 (tests 3 to 6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admin, assertKnownAnswer, closeAll, copies, expectedView, getRounds, newKey, postCount, postShots, startHosted, STREAM_A, STREAM_B, tablesText, withDatabase } from './hosted-helper.js';

test('3 and 4. the 38 recorded copies as numbered posts end on the known answer, and a restart answers the same bytes', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      for (const [i, copy] of copies.entries()) {
        const p = await postShots(run.base, 'bay-4', key, STREAM_A, i + 1, copy.records);
        assert.equal(p.status, 200, `copy ${copy.number}`);
        assert.equal(typeof p.body.added, 'number');
        assert.deepEqual(Object.keys(p.body).sort(), ['added', 'conflicts', 'revised', 'unchanged']);
      }
      const live = await getRounds(run.base, 'bay-4', key);
      assert.equal(live.status, 200);
      assertKnownAnswer(live.body);
      assert.equal(live.text, expectedView(copies.map((x) => x.records)), 'the answer is what the library says');
      assert.equal(await postCount(c), 38);

      await run.hosted.close();
      run = await startHosted(db);
      const again = await getRounds(run.base, 'bay-4', key);
      assert.equal(again.text, live.text, 'byte for byte after a restart');
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('5. two bays that each post a round 19 stay apart, and each key reads only its own', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const ka = await newKey(c, 'bay-a');
      const kb = await newKey(c, 'bay-b');
      for (const [i, copy] of copies.entries()) assert.equal((await postShots(run.base, 'bay-a', ka, STREAM_A, i + 1, copy.records)).status, 200);
      // bay b is part-way through the same round number
      const upTo = copies.findIndex((x) => x.round === 19) + 3;
      for (const [i, copy] of copies.slice(0, upTo).entries()) assert.equal((await postShots(run.base, 'bay-b', kb, STREAM_B, i + 1, copy.records)).status, 200);
      const a = await getRounds(run.base, 'bay-a', ka);
      const b = await getRounds(run.base, 'bay-b', kb);
      assertKnownAnswer(a.body);
      assert.equal(a.text, expectedView(copies.map((x) => x.records)));
      assert.equal(b.text, expectedView(copies.slice(0, upTo).map((x) => x.records)));
      assert.notEqual(a.text, b.text);
      assert.equal((await getRounds(run.base, 'bay-a', kb)).status, 403);
      assert.equal((await getRounds(run.base, 'bay-b', ka)).status, 403);
      // bay b's posts have their own numbers: its stream is not bay a's
      assert.equal((await postShots(run.base, 'bay-b', kb, STREAM_A, 1, copies[0]!.records)).status, 200, 'a stream id seen on another bay is new here');
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('6. every line of decision 8', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-6');
      const A = copies[0]!.records;
      const B = copies[3]!.records;
      const post = (stream: string | undefined, n: number | string | undefined, recs: unknown) => postShots(run.base, 'bay-6', key, stream, n, recs);
      const refused = async (what: string, stream: string, n: number, recs: unknown, word: string) => {
        const before = await tablesText(c);
        const r = await post(stream, n, recs);
        assert.equal(r.status, 409, what);
        assert.deepEqual(r.body, { error: word }, what);
        assert.equal(await tablesText(c), before, `${what}: nothing written`);
      };

      const first = await post(STREAM_A, 1, A);
      assert.equal(first.status, 200);
      assert.equal(await postCount(c), 1);
      // the same number and body again: the same counts, no new row
      const rows = await tablesText(c);
      const same = await post(STREAM_A, 1, A);
      assert.equal(same.status, 200);
      assert.deepEqual(same.body, first.body);
      assert.equal(await tablesText(c), rows, 'no new row');
      await refused('same number, another body', STREAM_A, 1, B, 'different_body');
      const second = await post(STREAM_A, 2, B);
      assert.equal(second.status, 200);
      assert.equal(await postCount(c), 2);
      await refused('a lower number', STREAM_A, 1, A, 'old_post');
      assert.deepEqual((await post(STREAM_A, 2, B)).body, second.body, 'the last post can still be repeated');
      await refused('a gap', STREAM_A, 4, B, 'gap');
      await refused('a new stream above 1', STREAM_B, 5, B, 'bad_start');
      await refused('a new stream at 2', STREAM_B, 2, B, 'bad_start');

      // a new stream's post 1 is taken; the old stream is then refused
      const fresh = await post(STREAM_B, 1, copies[5]!.records);
      assert.equal(fresh.status, 200);
      assert.equal(await postCount(c), 3);
      await refused('the old stream, next number', STREAM_A, 3, B, 'old_stream');
      await refused('the old stream, its last number again', STREAM_A, 2, B, 'old_stream');
      assert.deepEqual((await post(STREAM_B, 1, copies[5]!.records)).body, fresh.body);

      // a restart keeps all of it: the repeat of the last post answers the same
      await run.hosted.close();
      run = await startHosted(db);
      assert.deepEqual((await post(STREAM_B, 1, copies[5]!.records)).body, fresh.body, 'after a restart');
      await refused('the old stream after a restart', STREAM_A, 3, B, 'old_stream');
      assert.equal((await post(STREAM_B, 2, B)).status, 200);

      // headers that are missing or malformed are a plain 400 and write nothing
      const before = await tablesText(c);
      for (const [s, n] of [[undefined, 3], [STREAM_B, undefined], ['short', 3], [STREAM_B, 'x'], [STREAM_B, 0], [STREAM_B, '03']] as const) {
        const r = await post(s, n, A);
        assert.equal(r.status, 400, `${String(s)} ${String(n)}`);
        assert.deepEqual(r.body, { error: 'bad_post_headers' });
      }
      assert.equal(await tablesText(c), before);
      // a record the library refuses is a 400 and does not use up the number
      const bad = await post(STREAM_B, 3, [{ ...A[0], HoleShot: 'x' }]);
      assert.equal(bad.status, 400);
      assert.deepEqual(bad.body, { error: 'unknown_layout' });
      assert.equal((await post(STREAM_B, 3, B)).status, 200);
      assert.equal((await postShots(run.base, 'bay-6', key, STREAM_B, 4, undefined)).status, 400);
      assert.equal(await tablesText(c) === before, false);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('6b. a body too large is 413 and writes nothing', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db, { maxBodyBytes: 2000 });
    try {
      const key = await newKey(c, 'bay-6');
      const before = await tablesText(c);
      const r = await postShots(run.base, 'bay-6', key, STREAM_A, 1, copies[37]!.records);
      assert.equal(r.status, 413);
      assert.deepEqual(r.body, { error: 'too_large' });
      assert.equal(await tablesText(c), before);
      const wrong = await postShots(run.base, 'bay-6', key, STREAM_A, 1, copies[0]!.records.slice(0, 1), { 'Content-Type': 'text/plain' });
      assert.equal(wrong.status, 415);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
