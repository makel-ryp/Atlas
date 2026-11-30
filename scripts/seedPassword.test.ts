import { test } from 'node:test'
import assert from 'node:assert/strict'
import { seedPassword } from './seedPassword'

test('a set value comes back unchanged', () => {
  assert.equal(seedPassword({ SEED_PASSWORD: 'purple-giraffe-lamp' }), 'purple-giraffe-lamp')
})

test('a missing setting throws', () => {
  assert.throws(() => seedPassword({}), /SEED_PASSWORD/)
})

test('an empty setting throws', () => {
  assert.throws(() => seedPassword({ SEED_PASSWORD: '' }), /SEED_PASSWORD/)
})

test('a blank setting throws', () => {
  assert.throws(() => seedPassword({ SEED_PASSWORD: '   \t ' }), /SEED_PASSWORD/)
})

test('the message names the setting, the file and the owner, and holds no value', () => {
  let message = ''
  try {
    seedPassword({ SEED_PASSWORD: '  ' })
  } catch (err) {
    message = (err as Error).message
  }
  assert.match(message, /SEED_PASSWORD/)
  assert.match(message, /\.env\.local/)
  assert.match(message, /\.env\b/)
  assert.match(message, /owner/)
  // a value that was set (even a wrong one) must never be echoed back
  const secret = 'made-up-word-never-echoed'
  try {
    seedPassword({ SEED_PASSWORD: secret, OTHER: secret })
  } catch {
    assert.fail('a set value must not throw')
  }
  assert.ok(!message.includes(secret))
})
