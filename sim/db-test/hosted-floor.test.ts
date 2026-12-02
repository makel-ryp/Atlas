// The Postgres floor: a session setting the database refuses gives one plain line that names the setting and the floor, and the server ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeAll, pause, startHosted, until, withDatabase, type Running } from './hosted-helper.js';

test('F1. a session setting the database refuses: one plain line naming the setting and the floor, nothing of the address, and the server ends instead of trying for ever', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    let run: Running | undefined;
    try {
      // -5 is outside the range Postgres allows for idle_session_timeout: the database refuses it, as a database without the setting would.
      run = await startHosted(db, { session: { idleSessionMs: -5, idleInTransactionMs: 10_000, keepaliveIdleS: 10, keepaliveIntervalS: 5, keepaliveCount: 3 } }, false);
      await until('the server to end', () => run!.exits.length > 0, 20_000);
      await pause(1500); // it must not go on trying
      const all = run.lines.all().join('\n');
      assert.deepEqual(run.exits, [1]);
      assert.deepEqual(run.lines.warn.filter((l) => /session setting/.test(l)), ['hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later']);
      assert.ok(!/database not ready/.test(all), 'it is not the "not ready, trying again" line');
      assert.ok(!all.includes('postgres://') && !all.includes('127.0.0.1') && !all.includes(String(db.port)) && !all.includes(db.password), 'nothing of the database address or login');
      // and it does not look like a server that is merely slow: it takes no post
      assert.equal((await fetch(`${run.base}/v1/bays/zz-floor/rounds`, { headers: { Authorization: 'Bearer notakey0123456789abcdef' } }).then((r) => r.status)), 503);
    } finally {
      await closeAll(run);
    }
  });
});
