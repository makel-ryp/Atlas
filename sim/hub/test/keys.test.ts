// Card 13, fix round 3, sitting B, item 8 (finding B7), moved in round 6 (sitting C): the key command no longer makes keys (the bay PC does, with
// npm run sim:bay-key), so the property these tests pin moves to the set-up command's key maker: every key begins with a letter or a digit (so that it
// is plain to type), is 43 characters of the allowed set, and is the shape the bay program sends and the server accepts. A key made here stays in
// this test's memory and is never printed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fingerprintOf } from '../src/hosted-db.js';
import { fingerprintOfKey, makeKeyText } from '../../cli/bay-key-file.js';

test('K1. a thousand keys are made: each begins with a letter or a digit, each is 43 characters of the allowed set, and no two are the same', () => {
  const keys: string[] = [];
  for (let i = 0; i < 1000; i++) keys.push(makeKeyText());
  assert.equal(keys.length, 1000);
  const bad = keys.filter((k) => !/^[A-Za-z0-9][A-Za-z0-9_-]{42}$/.test(k));
  assert.equal(bad.length, 0, `${bad.length} of 1000 keys are not 43 characters of the allowed set beginning with a letter or a digit`);
  assert.equal(new Set(keys).size, 1000, 'no two the same');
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

test('K3. the key is still one the server takes: it is accepted by the shape the bay program checks (16 to 128 of letters, digits, - and _), and the fingerprint the bay PC shows is the one the server keeps', () => {
  for (let i = 0; i < 50; i++) {
    const key = makeKeyText();
    assert.match(key, /^[A-Za-z0-9_-]{16,128}$/);
    assert.equal(fingerprintOfKey(key), fingerprintOf(key), 'the bay PC and the server take the same SHA-256 of the same text');
  }
});
