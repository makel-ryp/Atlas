// Run by name with:  npm run test:seed
// (the same as: node --import tsx/esm --test scripts/seedPassword.test.ts)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { seedPassword, seedDoneLine } from './seedPassword'

function messageFor(env: Record<string, string | undefined>): string {
  try {
    seedPassword(env)
  } catch (err) {
    return (err as Error).message
  }
  assert.fail('expected seedPassword to throw')
}

test('a set value comes back unchanged', () => {
  assert.equal(seedPassword({ SEED_PASSWORD: 'purple-giraffe-lamp' }), 'purple-giraffe-lamp')
})

test('a value with spaces at its ends comes back unchanged, not trimmed', () => {
  assert.equal(seedPassword({ SEED_PASSWORD: '  purple giraffe  ' }), '  purple giraffe  ')
})

test('a value holding # or quotes comes back whole', () => {
  assert.equal(seedPassword({ SEED_PASSWORD: 'blue#lantern' }), 'blue#lantern')
  assert.equal(seedPassword({ SEED_PASSWORD: '"blue-lantern' }), '"blue-lantern')
})

test('a missing setting throws', () => {
  assert.throws(() => seedPassword({}), /SEED_PASSWORD/)
})

test('an empty setting throws', () => {
  assert.throws(() => seedPassword({ SEED_PASSWORD: '' }), /SEED_PASSWORD/)
})

test('a blank setting throws, spaces or tabs', () => {
  assert.throws(() => seedPassword({ SEED_PASSWORD: '   ' }), /SEED_PASSWORD/)
  assert.throws(() => seedPassword({ SEED_PASSWORD: '\t\t' }), /SEED_PASSWORD/)
  assert.throws(() => seedPassword({ SEED_PASSWORD: ' \t ' }), /SEED_PASSWORD/)
})

test('only SEED_PASSWORD is read: other names are not a fallback', () => {
  const others = {
    PASSWORD: 'other-word-one',
    DEMO_PASSWORD: 'other-word-two',
    SEED_PASS: 'other-word-three',
    SEED_PASSWORD_FALLBACK: 'other-word-four',
  }
  assert.throws(() => seedPassword(others), /SEED_PASSWORD/)
  assert.throws(() => seedPassword({ ...others, SEED_PASSWORD: '' }), /SEED_PASSWORD/)
})

test('the stop message names the setting, the files, the owner and the shell rule', () => {
  const message = messageFor({})
  assert.match(message, /SEED_PASSWORD/)
  assert.match(message, /\.env\.local/)
  assert.match(message, /\.env\b/)
  assert.match(message, /owner/)
  assert.match(message, /shell/)
  assert.match(message, /empty/)
})

test('the stop message is the same text for every bad input and carries nothing of the input', () => {
  // A blank input made only of tabs and spaces: if the message ever echoed the input, the tab would show.
  const blank = ' \t\t '
  const message = messageFor({ SEED_PASSWORD: blank })
  assert.equal(message, messageFor({}))
  assert.equal(message, messageFor({ SEED_PASSWORD: '' }))
  assert.ok(!message.includes('\t'))
})

test('the closing line gives the length in characters, never the value', () => {
  const line = seedDoneLine('purple-giraffe-lamp')
  assert.match(line, /SEED_PASSWORD/)
  assert.match(line, /\b19 characters\b/)
  assert.ok(!line.includes('purple'))
  assert.ok(!line.includes('lamp'))
})

test('the length shows a value cut short by a #', () => {
  // What node's env-file reader hands over for an unquoted  SEED_PASSWORD=blue#lantern
  const cut = 'blue'
  assert.match(seedDoneLine(cut), /\b4 characters\b/)
  assert.match(seedDoneLine('blue#lantern'), /\b12 characters\b/)
  assert.notEqual(seedDoneLine(cut), seedDoneLine('blue#lantern'))
})

test('the length counts characters, not bytes, and spaces count', () => {
  assert.match(seedDoneLine('  ab  '), /\b6 characters\b/)
  assert.match(seedDoneLine('caf\u00e9'), /\b4 characters\b/)
})

test('the length line holds no part of the value, even a short value', () => {
  const line = seedDoneLine('zebra-quartz')
  for (const part of ['zebra', 'quartz', 'zebra-quartz', 'zeb']) assert.ok(!line.includes(part))
  // Stronger than any list of parts: two different values of the same length give the same line.
  assert.equal(line, seedDoneLine('QWERTY-12345'))
})
