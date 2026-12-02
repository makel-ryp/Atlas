// F10-r6: a database test that does not mean to end its server asserts, at its end, that the server never asked to end. This file proves that check bites:
// a server that asked to end is a failure that names the server's own line, unless the test said it means it. No database is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNeverEnded, expectEnd, type Running } from './hosted-helper.js';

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
