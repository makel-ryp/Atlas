// F10-r6: a database test that does not mean to end its server asserts, at its end, that the server never asked to end. This file proves that check bites:
// a server that asked to end is a failure that names the server's own line, unless the test said it means it. N1 needs no database; N2 starts one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admin, assertNeverEnded, closeAll, copies, expectEnd, newKey, postShots, startHosted, STREAM_A, withDatabase, type Running } from './hosted-helper.js';

function fake(exits: number[], warn: string[] = []): Running {
  return { hosted: undefined as never, base: 'http://127.0.0.1:1', lines: { log: [], warn, all: () => warn }, exits };
}

test('N1. a server that never asked to end passes; one that asked to end fails and the failure names its line; one a test said it means to end passes', () => {
  assert.doesNotThrow(() => assertNeverEnded([fake([])]));
  assert.throws(
    () => assertNeverEnded([fake([]), fake([1], ['hosted server is ending: the writer connection did not answer a ping (DEADLINE)'])]),
    (e: Error) => /asked to end \(exit 1\) in a test that does not mean to end it/.test(e.message) && /did not answer a ping/.test(e.message),
  );
  const meant = fake([1], ['hosted server is ending: a commit failed']);
  expectEnd(meant);
  assert.doesNotThrow(() => assertNeverEnded([meant]));
  // the mark is on that server only
  assert.throws(() => assertNeverEnded([meant, fake([1])]), /asked to end/);
});

test('N1b. a server whose ending line is there but whose exit hook had not yet run (it asked to end and was closed within 100 ms) fails too, and the failure names the line', () => {
  const line = 'hosted server is ending: a commit failed or its outcome is not known (ZZ_TEST)';
  assert.throws(
    () => assertNeverEnded([fake([], [line])]),
    (e: Error) => /asked to end/.test(e.message) && /a commit failed/.test(e.message),
  );
  // a warning that only has the letters in it ("sending", "pending") is not an ending line
  assert.doesNotThrow(() => assertNeverEnded([fake([], ['hosted: a request is pending, sending the answer'])]));
  // the floor's own line counts
  assert.throws(() => assertNeverEnded([fake([], ['hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later'])]), /asked to end/);
});

test('N2. the probe of review 6c: a server made to fail a commit and closed at once (less than 100 ms after it asked to end, so its exit hook never ran) is caught', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    try {
      run = await startHosted(db, { hooks: { commit: async () => { throw Object.assign(new Error('probe: the commit did not happen'), { code: 'ZZ_TEST' }); } } } as never);
      const key = await newKey(c, 'bay-8');
      assert.equal((await postShots(run.base, 'bay-8', key, STREAM_A, 1, copies[0]!.records)).status, 503);
      await closeAll(run); // at once: close() clears the exit timer
      assert.deepEqual(run.exits, [], 'the exit hook never ran, as in the probe');
      assert.ok(run.lines.warn.some((l) => /hosted server is ending/.test(l)), 'but the server did ask to end');
      assert.throws(() => assertNeverEnded([run!]), /asked to end/, 'the guard sees it');
      expectEnd(run); // this test meant it: the check after the test is left alone
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
