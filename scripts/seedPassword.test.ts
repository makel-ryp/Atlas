// Run by name with:  npm run test:seed
// (the same as: node --import tsx/esm --test scripts/seedPassword.test.ts)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { seedPassword, seedDoneLine, ALLOWED_MARKS } from './seedPassword'

const LETTERS_AND_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** The two settings as a person writes them: the value and its true length. */
function both(value: string): Record<string, string> {
  return { SEED_PASSWORD: value, SEED_PASSWORD_LENGTH: String(Array.from(value).length) }
}

function messageFor(env: Record<string, string | undefined>): string {
  try {
    seedPassword(env)
  } catch (err) {
    return (err as Error).message
  }
  assert.fail('expected seedPassword to throw')
}

test('a set value with its true length comes back unchanged', () => {
  assert.equal(seedPassword(both('purple-giraffe-lamp')), 'purple-giraffe-lamp')
})

test('every allowed character comes back whole, first, in the middle and last', () => {
  for (const c of [...LETTERS_AND_DIGITS, ...ALLOWED_MARKS]) {
    for (const v of [c + 'abcd12', 'ab' + c + 'cd12', 'abcd12' + c]) {
      assert.equal(seedPassword(both(v)), v)
    }
  }
  const all = LETTERS_AND_DIGITS + ALLOWED_MARKS.join('')
  assert.equal(seedPassword(both(all)), all)
})

test('the allowed marks are exactly the thirteen the env file was proved to keep whole', () => {
  assert.deepEqual([...ALLOWED_MARKS].sort(), [...'!@%^*-_+=.,:?'].sort())
})

test('the pattern and the exported list agree: of every printable ASCII character, exactly the letters, digits and listed marks are accepted', () => {
  const expected = new Set([...LETTERS_AND_DIGITS, ...ALLOWED_MARKS])
  const accepted = new Set<string>()
  for (let code = 32; code <= 126; code++) {
    const c = String.fromCharCode(code)
    try {
      seedPassword(both('abc' + c + 'def'))
      accepted.add(c)
    } catch {
      // refused
    }
  }
  assert.deepEqual([...accepted].sort(), [...expected].sort())
})

test('a value holding a #, a quote, a backslash, a space, a tab or another character is refused, whatever its length setting', () => {
  const refused = [
    'blue#lantern',
    "blue'lantern",
    'blue"lantern',
    'blue`lantern',
    '"bluelantern"',
    "'bluelantern'",
    'blue\\nlantern',
    'blue\\lantern',
    'blue lantern',
    ' bluelantern',
    'bluelantern ',
    'blue\tlantern',
    'bluelantern\n',
    'blueélantern',
    'blue$lantern',
    'blue/lantern',
    'blue~lantern',
    'blue(lantern',
    'blue<lantern',
    'blue|lantern',
    'blue;lantern',
    'blue{lantern',
    'blue[lantern',
    'blue\u{1F600}lantern',
  ]
  for (const v of refused) {
    assert.throws(() => seedPassword(both(v)), /SEED_PASSWORD/, `refused value of ${v.length} units`)
  }
})

test('a forbidden character in a long value is refused too (thirty or more characters)', () => {
  const long = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (const bad of ['#', ' ', '"', "'", '\\', '$']) {
    const v = long.slice(0, 20) + bad + long.slice(20)
    assert.ok(v.length >= 30)
    assert.throws(() => seedPassword(both(v)), /does not accept/, `bad character at position 20 of ${v.length}`)
  }
})

test('a refusal for a character says what may be used and carries no character of the value', () => {
  // These characters appear nowhere in the message, so any echo of the value would show.
  const value = '€ÿ§☃'
  const message = messageFor(both(value))
  for (const ch of value) assert.ok(!message.includes(ch))
  assert.match(message, /SEED_PASSWORD/)
  assert.match(message, /A to Z/)
  assert.match(message, /quotes/)
  assert.match(message, /spaces/)
  for (const mark of ALLOWED_MARKS) assert.ok(message.includes(mark), mark)
  assert.notEqual(message, messageFor({}))
  assert.equal(message, messageFor(both('x#y')))
  assert.equal(message, messageFor(both('a b')))
})

test('a missing setting throws', () => {
  assert.throws(() => seedPassword({}), /SEED_PASSWORD is not set/)
  assert.throws(() => seedPassword({ SEED_PASSWORD_LENGTH: '5' }), /SEED_PASSWORD is not set/)
})

test('an empty setting throws', () => {
  assert.throws(() => seedPassword({ SEED_PASSWORD: '', SEED_PASSWORD_LENGTH: '0' }), /SEED_PASSWORD is not set/)
})

test('a blank setting throws as not set, spaces or tabs', () => {
  assert.throws(() => seedPassword({ SEED_PASSWORD: '   ', SEED_PASSWORD_LENGTH: '3' }), /not set/)
  assert.throws(() => seedPassword({ SEED_PASSWORD: '\t\t', SEED_PASSWORD_LENGTH: '2' }), /not set/)
  assert.throws(() => seedPassword({ SEED_PASSWORD: ' \t ', SEED_PASSWORD_LENGTH: '3' }), /not set/)
})

test('only SEED_PASSWORD is read: other names are not a fallback', () => {
  const others = {
    PASSWORD: 'other-word-one',
    DEMO_PASSWORD: 'other-word-two',
    SEED_PASS: 'other-word-three',
    SEED_PASSWORD_FALLBACK: 'other-word-four',
    SEED_PASSWORD_LENGTH: '14',
  }
  assert.throws(() => seedPassword(others), /SEED_PASSWORD is not set/)
  assert.throws(() => seedPassword({ ...others, SEED_PASSWORD: '' }), /SEED_PASSWORD is not set/)
})

test('the length setting is required: missing, empty, not a number, a decimal, negative, spaced, or a sign', () => {
  const value = 'purple-giraffe'
  for (const length of [undefined, '', 'abc', '12.5', '-14', ' 14', '14 ', '1 4', '+14', '1e1', '0x0e', '14\n']) {
    const env: Record<string, string | undefined> = { SEED_PASSWORD: value }
    if (length !== undefined) env.SEED_PASSWORD_LENGTH = length
    assert.throws(() => seedPassword(env), /SEED_PASSWORD_LENGTH is not set, or is not a whole number/, JSON.stringify(length))
  }
})

test('a length that is too small or too large is refused, a right one passes', () => {
  const value = 'purple-giraffe' // 14 characters
  assert.equal(seedPassword({ SEED_PASSWORD: value, SEED_PASSWORD_LENGTH: '14' }), value)
  assert.equal(seedPassword({ SEED_PASSWORD: value, SEED_PASSWORD_LENGTH: '014' }), value)
  for (const length of ['0', '1', '13', '15', '140', '99999999999999999999']) {
    assert.throws(() => seedPassword({ SEED_PASSWORD: value, SEED_PASSWORD_LENGTH: length }), /characters long, but SEED_PASSWORD_LENGTH says/, length)
  }
})

test('a value cut short by the env file, with the meant length, is refused with both numbers and no character of the value', () => {
  // What node's reader hands over for an unquoted  SEED_PASSWORD=%^*+=#lantern  is the part before the #.
  // Characters chosen so none appears in the message.
  const cut = '%^*+='
  const message = messageFor({ SEED_PASSWORD: cut, SEED_PASSWORD_LENGTH: '12' })
  assert.match(message, /\b5 characters long\b/)
  assert.match(message, /\bsays 12\b/)
  for (const ch of cut) assert.ok(!message.includes(ch))
  assert.match(message, /SEED_PASSWORD_LENGTH/)
  assert.match(message, /number of characters of the password you meant/)
  assert.match(message, /before any account is changed/)
  assert.match(message, /#/)
})

test('the length message gives the two numbers whatever the value, and nothing of it', () => {
  const a = messageFor({ SEED_PASSWORD: 'abcde', SEED_PASSWORD_LENGTH: '9' })
  const b = messageFor({ SEED_PASSWORD: 'vwxyz', SEED_PASSWORD_LENGTH: '9' })
  assert.equal(a, b)
})

test('the order of the checks: presence, then characters, then length', () => {
  assert.match(messageFor({ SEED_PASSWORD_LENGTH: 'x' }), /SEED_PASSWORD is not set/)
  assert.match(messageFor({ SEED_PASSWORD: 'a#b' }), /does not accept/) // no length setting at all
  assert.match(messageFor({ SEED_PASSWORD: 'abc' }), /SEED_PASSWORD_LENGTH is not set/)
  assert.match(messageFor({ SEED_PASSWORD: 'abc', SEED_PASSWORD_LENGTH: '4' }), /characters long, but/)
})

test('the stop message for a missing value names the setting, the files, the owner and the shell rule', () => {
  const message = messageFor({})
  assert.match(message, /SEED_PASSWORD/)
  assert.match(message, /\.env\.local/)
  assert.match(message, /\.env\b/)
  assert.match(message, /owner/)
  assert.match(message, /shell/)
  assert.match(message, /empty/)
})

test('the stop message is the same text for every missing input and carries nothing of the input', () => {
  const blank = ' \t\t '
  const message = messageFor({ SEED_PASSWORD: blank })
  assert.equal(message, messageFor({}))
  assert.equal(message, messageFor({ SEED_PASSWORD: '' }))
  assert.ok(!message.includes('\t'))
})

test('no stop message says a # "is refused" (an unquoted one is cut before the check sees it)', () => {
  const all = [
    messageFor({}),
    messageFor(both('x#y')),
    messageFor({ SEED_PASSWORD: 'abc' }),
    messageFor({ SEED_PASSWORD: 'abc', SEED_PASSWORD_LENGTH: '4' }),
  ]
  for (const m of all) assert.ok(!/is refused|are refused|will be refused/.test(m))
})

test('the closing line gives the length in characters, never the value', () => {
  const line = seedDoneLine('purple-giraffe-lamp')
  assert.match(line, /SEED_PASSWORD/)
  assert.match(line, /\b19 characters\b/)
  assert.ok(!line.includes('purple'))
  assert.ok(!line.includes('lamp'))
})

test('the length shows a value cut short', () => {
  assert.match(seedDoneLine('blue'), /\b4 characters\b/)
  assert.match(seedDoneLine('blue#lantern'), /\b12 characters\b/)
  assert.notEqual(seedDoneLine('blue'), seedDoneLine('blue#lantern'))
})

test('the length is exact for every allowed value: one allowed character is one unit', () => {
  const all = LETTERS_AND_DIGITS + ALLOWED_MARKS.join('')
  assert.equal(all.length, 75)
  assert.match(seedDoneLine(all), /\b75 characters\b/)
  assert.match(seedDoneLine('ab'), /\b2 characters\b/)
})

test('the length counts characters, not bytes or UTF-16 units', () => {
  assert.match(seedDoneLine('café'), /\b4 characters\b/)
  assert.match(seedDoneLine('a\u{1F600}'), /\b2 characters\b/)
})

test('the length line holds no part of the value, even a short value', () => {
  const line = seedDoneLine('zebra-quartz')
  for (const part of ['zebra', 'quartz', 'zebra-quartz', 'zeb']) assert.ok(!line.includes(part))
  assert.equal(line, seedDoneLine('QWERTY-12345'))
})

test('both length messages name the three usual causes in plain words and hold no character of the value', () => {
  // Characters chosen so none of them appears in any message.
  const value = '%^*+='
  const format = messageFor({ SEED_PASSWORD: value })
  const mismatch = messageFor({ SEED_PASSWORD: value, SEED_PASSWORD_LENGTH: '12' })
  for (const message of [format, mismatch]) {
    for (const ch of value) assert.ok(!message.includes(ch), message)
    assert.match(message, /read differently/) // 1. a character the env file read differently
    assert.match(message, /#/)
    assert.match(message, /also set in the shell/) // 2. one of the two settings also set in the shell
    assert.match(message, /wins over the file/)
    assert.match(message, /SEED_PASSWORD or SEED_PASSWORD_LENGTH/)
    assert.match(message, /written twice in the file/) // 3. a name written twice
    assert.match(message, /lower line/)
    assert.ok(!/backslash/.test(message))
  }
})

test('the length-format message does not read as if the owner gives out the length', () => {
  const format = messageFor({ SEED_PASSWORD: 'abc' })
  assert.match(format, /SEED_PASSWORD_LENGTH is not set, or is not a whole number/)
  assert.match(format, /number of characters of the password you meant/)
  assert.ok(!/owner/.test(format))
})

test('the not-set message says the shell wins for both settings', () => {
  const message = messageFor({})
  assert.match(message, /SEED_PASSWORD or SEED_PASSWORD_LENGTH/)
  assert.match(message, /wins over that file/)
})

test('the character message says a character outside the list is refused or silently shortens the value, and claims nothing else', () => {
  const message = messageFor(both('x#y'))
  assert.match(message, /either refused or, like a #, silently shortens the value/)
  assert.match(message, /SEED_PASSWORD_LENGTH/)
  assert.ok(!/turned into|cut before|changes? the value/.test(message))
})

test('the not-set message also names a second, empty line of the same name lower in the file', () => {
  const message = messageFor({})
  assert.match(message, /second, empty line of the same name lower in the file/)
  assert.match(message, /lower line counts/)
  // a value of characters that appear nowhere in the message is not echoed either
  const blank = messageFor({ SEED_PASSWORD: ' \t ' })
  assert.equal(blank, message)
})

test('a value shorter than 6 characters is refused, as the last check; 6 is taken', () => {
  for (const v of ['a', 'abcd', 'abcde', '%^*+=', '12345']) {
    assert.throws(() => seedPassword(both(v)), /at least 6 characters/, `${v.length} characters`)
  }
  for (const v of ['abcdef', 'abcdefg', '%^*+=!', '123456']) {
    assert.equal(seedPassword(both(v)), v)
  }
})

test('the minimum message names the minimum, holds no character of the value, and is the same for every short value', () => {
  // These characters appear nowhere in the message, so any echo of the value would show.
  const message = messageFor(both('%^*+='))
  for (const ch of '%^*+=') assert.ok(!message.includes(ch))
  assert.match(message, /at least 6 characters/)
  assert.match(message, /SEED_PASSWORD/)
  assert.match(message, /Nothing was changed/)
  assert.equal(message, messageFor(both('abcde')))
  assert.equal(message, messageFor(both('1')))
})

test('the minimum is the last check: a short value with a wrong length is refused for its length, a short value with a forbidden character for its character', () => {
  assert.match(messageFor({ SEED_PASSWORD: 'abcde', SEED_PASSWORD_LENGTH: '9' }), /characters long, but/)
  assert.match(messageFor({ SEED_PASSWORD: 'ab#', SEED_PASSWORD_LENGTH: '3' }), /does not accept/)
  assert.match(messageFor({ SEED_PASSWORD: 'abcde' }), /SEED_PASSWORD_LENGTH is not set/)
})

test('exactly two names are read from the environment: SEED_PASSWORD and SEED_PASSWORD_LENGTH', () => {
  const read = new Set<string>()
  const source: Record<string, string> = { SEED_PASSWORD: 'purple-giraffe', SEED_PASSWORD_LENGTH: '14', OTHER_ONE: 'x' }
  const spy = new Proxy(source, {
    get(target, name) {
      if (typeof name === 'string') read.add(name)
      return target[name as string]
    },
    has(target, name) {
      if (typeof name === 'string') read.add(name)
      return name in target
    },
    ownKeys() {
      read.add('<<enumerated>>')
      return Reflect.ownKeys(source)
    },
  })
  seedPassword(spy)
  assert.deepEqual([...read].sort(), ['SEED_PASSWORD', 'SEED_PASSWORD_LENGTH'])
  read.clear()
  for (const env of [{}, { SEED_PASSWORD: 'a#b' }, { SEED_PASSWORD: 'abc' }, { SEED_PASSWORD: 'abcdefgh', SEED_PASSWORD_LENGTH: '3' }]) {
    const spy2 = new Proxy(env as Record<string, string>, {
      get(target, name) {
        if (typeof name === 'string') read.add(name)
        return target[name as string]
      },
    })
    try {
      seedPassword(spy2)
    } catch {
      // refused
    }
  }
  for (const name of read) assert.ok(['SEED_PASSWORD', 'SEED_PASSWORD_LENGTH'].includes(name), name)
})

test('with other settings set to words of the same length, the value of SEED_PASSWORD is what comes back', () => {
  const env = {
    SEED_PASSWORD: 'purple-giraffe', // 14
    SEED_PASSWORD_LENGTH: '14',
    SEED_PASSWORD_OVERRIDE: 'orange-penguin', // 14
    PASSWORD: 'yellow-dolphin',
    DEMO_PASSWORD: 'silver-badger1',
    SEED_PASS: 'golden-falcon-',
    SEED_PASSWORD_FALLBACK: 'bronze-lizard-',
    seed_password: 'copper-heron-1',
  }
  assert.equal(seedPassword(env), 'purple-giraffe')
})

test('the not-set message also names a value that begins with a #, which arrives empty', () => {
  const message = messageFor({})
  assert.match(message, /begins with a #/)
  assert.match(message, /nothing is left of it/)
  assert.equal(messageFor({ SEED_PASSWORD: '' }), message)
})

test("the process's own environment is not read: with other names, and SEED_PASSWORD itself, set there to words of the same length, the value handed over comes back", () => {
  const meant = 'purple-giraffe' // 14
  const mine = { SEED_PASSWORD: meant, SEED_PASSWORD_LENGTH: '14' }
  const planted: Record<string, string> = {
    SEED_PASSWORD: 'orange-penguin', // 14: the process's own SEED_PASSWORD must not win either
    SEED_PASSWORD_OVERRIDE: 'yellow-dolphin',
    SEED_PASSWORD_FALLBACK: 'silver-badger1',
    SEED_PASS: 'golden-falcon-',
    PASSWORD: 'bronze-lizard-',
    DEMO_PASSWORD: 'copper-heron-1',
  }
  const saved = new Map<string, string | undefined>()
  try {
    for (const [name, word] of Object.entries(planted)) {
      saved.set(name, process.env[name])
      process.env[name] = word
    }
    assert.equal(seedPassword(mine), meant)
    // handed an empty object, it must not find anything in the process's environment either
    assert.throws(() => seedPassword({}), /SEED_PASSWORD is not set/)
  } finally {
    for (const [name, before] of saved) {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    }
  }
  for (const name of Object.keys(planted)) assert.equal(process.env[name], saved.get(name))
})

/** What a source text reaches for beyond what it is handed: the process, the global object, a loader, a dynamic evaluator. Comments are ignored. */
function reachesOutside(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const found: string[] = []
  for (const [label, pattern] of [
    ['process', /\bprocess\b/],
    ['globalThis', /\bglobalThis\b/],
    ['global', /\bglobal\b/],
    ['require', /\brequire\b/],
    ['import', /\bimport\b/],
    ['eval', /\beval\b/],
    ['Function', /\bFunction\b/],
  ] as const) {
    if (pattern.test(code)) found.push(label)
  }
  return found
}

test('the helper reaches for nothing outside what it is handed: no process, globalThis, global, require, import, eval or Function in its code', () => {
  const source = readFileSync(new URL('./seedPassword.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('export function seedPassword'), 'the right file was read')
  assert.deepEqual(reachesOutside(source), [])
})

test('the source check bites: it sees each kind of reach, and ignores a comment', () => {
  for (const [label, line] of [
    ['process', 'const v = process.env.OTHER_NAME || env.SEED_PASSWORD'],
    ['globalThis', 'const v = globalThis.x'],
    ['global', 'const v = global.x'],
    ['require', "const v = require('fs')"],
    ['import', "const v = await import('node:fs')"],
    ['eval', 'eval(env.X)'],
    ['Function', "new Function('return 1')()"],
  ] as const) {
    assert.deepEqual(reachesOutside(line), [label], label)
  }
  assert.deepEqual(reachesOutside('// process is not read here\n/* require, import */\nconst a = 1'), [])
})
