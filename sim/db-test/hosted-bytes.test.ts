// A post that is sent again is answered with the first answer byte for byte, before and after a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admin, closeAll, copies, newKey, postShots, startHosted, STREAM_A, withDatabase } from './hosted-helper.js';

test('B1. the repeat of a post is the first answer byte for byte, live and after a restart', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      // the first post adds, the second adds some and repeats others, so every count is a real number
      const first = await postShots(run.base, 'bay-4', key, STREAM_A, 1, copies[0]!.records);
      assert.equal(first.status, 200);
      const second = await postShots(run.base, 'bay-4', key, STREAM_A, 2, copies[1]!.records);
      assert.equal(second.status, 200);
      assert.ok(second.body.unchanged > 0 || second.body.revised > 0, `a mixed answer: ${second.text}`);

      const again = await postShots(run.base, 'bay-4', key, STREAM_A, 2, copies[1]!.records);
      assert.equal(again.status, 200);
      assert.equal(again.text, second.text, 'live: the repeat is the first answer, byte for byte');

      await run.hosted.close();
      run = await startHosted(db);
      const afterRestart = await postShots(run.base, 'bay-4', key, STREAM_A, 2, copies[1]!.records);
      assert.equal(afterRestart.status, 200);
      assert.equal(afterRestart.text, second.text, `after a restart: the repeat is the first answer, byte for byte (${afterRestart.text} against ${second.text})`);

      // and it holds for every bay's last post, through another restart
      const third = await postShots(run.base, 'bay-4', key, STREAM_A, 3, copies[2]!.records);
      await run.hosted.close();
      run = await startHosted(db);
      assert.equal((await postShots(run.base, 'bay-4', key, STREAM_A, 3, copies[2]!.records)).text, third.text);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
