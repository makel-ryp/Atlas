// Card 13, fix round 3, sitting B, item 8 (finding B7): the key command never makes a key that begins with `-` or `_`
// (so that every key is plain to type; it is not needed for `setx`, which the third review found saves such values).
// No database: makeKey is given a stand-in client that records what it was asked to store. A key made here stays in this
// test's memory and is never printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { fingerprintOf, makeKey } from '../src/hosted-db.js';

/** A client that stores nothing and hands back an id, and keeps the fingerprints it was asked to store. */
function standInClient(): { client: pg.Client; fingerprints: string[] } {
  const fingerprints: string[] = [];
  let next = 0;
  const client = {
    query: async (_sql: string, params?: unknown[]) => {
      fingerprints.push(String(params?.[1]));
      next++;
      return { rows: [{ id: String(next) }] };
    },
  } as unknown as pg.Client;
  return { client, fingerprints };
}

test('K1. a thousand keys are made: each begins with a letter or a digit, each is 43 characters of the allowed set, and no two are the same', async () => {
  const { client, fingerprints } = standInClient();
  const keys: string[] = [];
  for (let i = 0; i < 1000; i++) keys.push((await makeKey(client, 'bay-4')).key);
  assert.equal(keys.length, 1000);
  const bad = keys.filter((k) => !/^[A-Za-z0-9][A-Za-z0-9_-]{42}$/.test(k));
  assert.equal(bad.length, 0, `${bad.length} of 1000 keys are not 43 characters of the allowed set beginning with a letter or a digit`);
  assert.equal(new Set(keys).size, 1000, 'no two the same');
  // what is stored is the fingerprint of the key that was returned, in the same order
  assert.deepEqual(fingerprints, keys.map(fingerprintOf));
  // the first character is not stuck on one value: the remaining 62 characters all turn up in a thousand keys
  const firsts = new Set(keys.map((k) => k[0]));
  assert.ok(firsts.size >= 50, `${firsts.size} different first characters in 1000 keys`);
});

test('K2. the guard bites: keys made the plain way (43 characters of base64url) begin with - or _ in about one case in thirty-two, and the test above would see them', () => {
  let begin = 0;
  for (let i = 0; i < 4000; i++) if (/^[-_]/.test(randomBytes(32).toString('base64url'))) begin++;
  assert.ok(begin > 0, 'the plain way gives keys that begin with - or _ (expected about 125 of 4000)');
  assert.ok(!/^[A-Za-z0-9][A-Za-z0-9_-]{42}$/.test('-' + 'a'.repeat(42)), 'the shape check refuses a key that begins with -');
  assert.ok(!/^[A-Za-z0-9][A-Za-z0-9_-]{42}$/.test('_' + 'a'.repeat(42)), 'and one that begins with _');
});

test('K3. the key is still the server\'s: it is accepted by the shape the bay program checks (16 to 128 of letters, digits, - and _)', async () => {
  const { client } = standInClient();
  for (let i = 0; i < 50; i++) assert.match((await makeKey(client, 'bay-4')).key, /^[A-Za-z0-9_-]{16,128}$/);
});
