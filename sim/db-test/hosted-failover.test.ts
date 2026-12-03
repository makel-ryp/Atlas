// Hosted server: one writer, and what happens when a commit or the writer connection fails (tests 7 and 8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admin, closeAll, copies, expectEnd, expectedView, getRounds, newKey, postCount, postShots, raw, startHosted, STREAM_A, until, withDatabase } from './hosted-helper.js';

test('7. a second server on the same database waits: healthz 200, posts and reads 503; when the first ends the second answers what the first held', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const first = await startHosted(db);
    let second: Awaited<ReturnType<typeof startHosted>> | undefined;
    try {
      const key = await newKey(c, 'bay-7');
      for (const [i, copy] of copies.slice(0, 12).entries()) assert.equal((await postShots(first.base, 'bay-7', key, STREAM_A, i + 1, copy.records)).status, 200);
      const held = await getRounds(first.base, 'bay-7', key);

      second = await startHosted(db, {}, false);
      // waiting: connected, its session settings taken, and the writer lock not free (a copy waiting like this is healthy: it is what a rollout looks like)
      await until('the second server to be connected and waiting', () => second!.hosted.state() === 'waiting' && second!.lines.log.some((l) => /connected to the database, waiting for the writer lock/.test(l)));
      assert.equal((await raw(second.base, { path: '/healthz' })).status, 200);
      const p = await postShots(second.base, 'bay-7', key, STREAM_A, 13, copies[12]!.records);
      assert.equal(p.status, 503);
      assert.deepEqual(p.body, { error: 'busy' });
      assert.equal(p.headers['retry-after'], '1');
      const g = await getRounds(second.base, 'bay-7', key);
      assert.equal(g.status, 503);
      assert.deepEqual(g.body, { error: 'busy' });
      assert.equal((await getRounds(second.base, 'bay-7', 'A'.repeat(43))).status, 401, 'the key is checked first');
      assert.equal(await postCount(c), 12, 'the waiting server wrote nothing');
      // the first keeps answering
      assert.equal((await postShots(first.base, 'bay-7', key, STREAM_A, 13, copies[12]!.records)).status, 200);
      const held13 = await getRounds(first.base, 'bay-7', key);

      await first.hosted.close();
      await second.hosted.whenReady();
      const now = await getRounds(second.base, 'bay-7', key);
      assert.equal(now.status, 200);
      assert.equal(now.text, held13.text);
      assert.notEqual(held.text, held13.text);
      assert.equal((await postShots(second.base, 'bay-7', key, STREAM_A, 14, copies[13]!.records)).status, 200);
    } finally {
      await closeAll(first, second);
      await c.end();
    }
  });
});

test('8a. a commit made to fail: 503, the process is told to end, and a read in between shows nothing of that post', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let mode: 'ok' | 'hold-then-fail' | 'fail-after-commit' = 'ok';
    let release: () => void = () => undefined;
    let held: Promise<void> = Promise.resolve();
    let inCommit = false;
    const withHooks = {
      hooks: {
        commit: async (client: import('pg').Client) => {
          if (mode === 'hold-then-fail') {
            inCommit = true;
            await held;
            throw Object.assign(new Error('the commit did not happen'), { code: 'ZZ_TEST' });
          }
          if (mode === 'fail-after-commit') {
            await client.query('COMMIT');
            throw Object.assign(new Error('the answer to the commit was lost'), { code: 'ZZ_TEST' });
          }
          await client.query('COMMIT');
        },
      },
    };
    let run = await startHosted(db, withHooks);
    try {
      const key = await newKey(c, 'bay-8');
      for (const [i, copy] of copies.slice(0, 5).entries()) assert.equal((await postShots(run.base, 'bay-8', key, STREAM_A, i + 1, copy.records)).status, 200);
      const before = await getRounds(run.base, 'bay-8', key);
      assert.equal(before.text, expectedView(copies.slice(0, 5).map((x) => x.records)));

      // 1. the commit does not happen. While it is pending, a read shows nothing of the post.
      mode = 'hold-then-fail';
      held = new Promise<void>((r) => { release = r; });
      const failing = postShots(run.base, 'bay-8', key, STREAM_A, 6, copies[20]!.records);
      await until('the commit to be pending', () => inCommit);
      const during = await getRounds(run.base, 'bay-8', key);
      assert.equal(during.status, 200);
      assert.equal(during.text, before.text, 'a read while the commit is pending shows nothing of the post');
      release();
      const out = await failing;
      assert.equal(out.status, 503);
      assert.deepEqual(out.body, { error: 'unavailable' });
      await until('the process to be told to end', () => run.exits.length > 0);
      assert.deepEqual(run.exits, [1]);
      const after = await getRounds(run.base, 'bay-8', key);
      assert.equal(after.status, 503, 'no read after the failure');
      assert.equal((await postShots(run.base, 'bay-8', key, STREAM_A, 6, copies[5]!.records)).status, 503);
      expectEnd(run);
      // F4-r6: a server that is ending is not healthy, though its database answers (this line said 200 before round 6, sitting C)
      assert.equal((await raw(run.base, { path: '/healthz' })).status, 503);
      await run.hosted.close();

      // what the database holds is what was committed: not the failed post
      assert.equal(await postCount(c), 5);
      run = await startHosted(db, withHooks);
      assert.equal((await getRounds(run.base, 'bay-8', key)).text, before.text, 'a restarted server shows nothing of the failed post');

      // 2. the commit happened but the server could not learn that: it ends, and the restart finds the truth
      mode = 'fail-after-commit';
      const unknown = await postShots(run.base, 'bay-8', key, STREAM_A, 6, copies[5]!.records);
      assert.equal(unknown.status, 503);
      expectEnd(run);
      await until('the process to be told to end again', () => run.exits.length > 0);
      assert.equal((await getRounds(run.base, 'bay-8', key)).status, 503);
      await run.hosted.close();
      assert.equal(await postCount(c), 6);
      mode = 'ok';
      run = await startHosted(db, withHooks);
      assert.equal((await getRounds(run.base, 'bay-8', key)).text, expectedView(copies.slice(0, 6).map((x) => x.records)));
      // the bay program sends the very same post again: the same answer, nothing new
      const again = await postShots(run.base, 'bay-8', key, STREAM_A, 6, copies[5]!.records);
      assert.equal(again.status, 200);
      assert.equal(await postCount(c), 6);
    } finally {
      release();
      await closeAll(run);
      await c.end();
    }
  });
});

test('8b. a lost writer connection: the process is told to end, reads and posts are 503', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-8');
      for (const [i, copy] of copies.slice(0, 3).entries()) assert.equal((await postShots(run.base, 'bay-8', key, STREAM_A, i + 1, copy.records)).status, 200);
      const rows = (await c.query("select pid from pg_locks where locktype = 'advisory' and granted")).rows as Array<{ pid: number }>;
      assert.equal(rows.length, 1, 'one backend holds the writer lock');
      await c.query('select pg_terminate_backend($1)', [rows[0]!.pid]);
      expectEnd(run);
      await until('the process to be told to end', () => run.exits.length > 0);
      assert.deepEqual(run.exits, [1]);
      assert.equal((await getRounds(run.base, 'bay-8', key)).status, 503);
      assert.equal((await postShots(run.base, 'bay-8', key, STREAM_A, 4, copies[3]!.records)).status, 503);
      assert.equal(await postCount(c), 3);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
