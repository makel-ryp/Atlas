// Run by name with:  npm run test:seed
// (the same as: node --import tsx/esm --test scripts/seedPassword.test.ts)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedPassword, seedDoneLine, ALLOWED_MARKS } from './seedPassword'
import { checkEnvFiles, checkEnvSettings, envFileTrouble, seedFailureLine } from './seedEnvFile'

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
    assert.throws(() => seedPassword({ SEED_PASSWORD: value, SEED_PASSWORD_LENGTH: length }), /characters long, which is not the length SEED_PASSWORD_LENGTH gives/, length)
  }
})

test('a value cut short by the env file, with the meant length, is refused with the count that arrived and neither the number written nor a character of the value', () => {
  // What node's reader hands over for an unquoted  SEED_PASSWORD=%^*+=#lantern  is the part before the #.
  // Characters chosen so none appears in the message.
  const cut = '%^*+='
  const message = messageFor({ SEED_PASSWORD: cut, SEED_PASSWORD_LENGTH: '12' })
  assert.match(message, /\b5 characters long\b/)
  assert.ok(!message.includes('12'), 'the number written on the length line is not echoed')
  for (const ch of cut) assert.ok(!message.includes(ch))
  assert.match(message, /SEED_PASSWORD_LENGTH/)
  assert.match(message, /number of characters of the password you meant/)
  assert.match(message, /before any account is changed/)
  assert.match(message, /#/)
})

test('the length message gives the count that arrived whatever the value, and nothing of it', () => {
  const a = messageFor({ SEED_PASSWORD: 'abcde', SEED_PASSWORD_LENGTH: '9' })
  const b = messageFor({ SEED_PASSWORD: 'vwxyz', SEED_PASSWORD_LENGTH: '9' })
  assert.equal(a, b)
})

test('the order of the checks: presence, then characters, then length', () => {
  assert.match(messageFor({ SEED_PASSWORD_LENGTH: 'x' }), /SEED_PASSWORD is not set/)
  assert.match(messageFor({ SEED_PASSWORD: 'a#b' }), /does not accept/) // no length setting at all
  assert.match(messageFor({ SEED_PASSWORD: 'abc' }), /SEED_PASSWORD_LENGTH is not set/)
  assert.match(messageFor({ SEED_PASSWORD: 'abc', SEED_PASSWORD_LENGTH: '4' }), /characters long, which is not the length/)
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

test('the minimum message sends the reader to the owner for the current password, and does not tell them to choose one', () => {
  // The sign-in service holds no password under 6 characters, so a short value is never the current one.
  const message = messageFor(both('abcde'))
  assert.match(message, /Ask the owner for the current password/)
  assert.match(message, /only the owner changes the password/)
  assert.ok(!/[Cc]hoose a longer|[Cc]hoose a new|pick a/.test(message), message)
})

test('the minimum is the last check: a short value with a wrong length is refused for its length, a short value with a forbidden character for its character', () => {
  assert.match(messageFor({ SEED_PASSWORD: 'abcde', SEED_PASSWORD_LENGTH: '9' }), /characters long, which is not the length/)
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
      // a listing of what the helper is handed (Object.keys, entries, a for-in) is a read too: a
      // fallback "to any setting whose name ends in _PW" lists it only when SEED_PASSWORD is missing
      ownKeys(target) {
        read.add('<<enumerated>>')
        return Reflect.ownKeys(target)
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

// ── The env file the seed is started with: plain UTF-8 text, or the seed stops ─────────────────
// The files in these tests have made-up names and made-up words and live in a temporary folder,
// outside the repo, that each test removes. Node's env-file reader skips the NUL-filled lines that
// Windows PowerShell's > and >> write, so a setting written there never arrives.

const UTF8_BOM = [0xef, 0xbb, 0xbf]
const UTF16LE_BOM = [0xff, 0xfe]
const UTF16BE_BOM = [0xfe, 0xff]

function utf16le(text: string, withBom: boolean): Buffer {
  const body = Buffer.from(text, 'utf16le')
  return withBom ? Buffer.concat([Buffer.from(UTF16LE_BOM), body]) : body
}

/** Runs body with a fresh temporary folder, and removes the folder whatever happens. */
function inTempFolder(body: (folder: string) => void): void {
  const folder = mkdtempSync(join(tmpdir(), 'seedenvtest-'))
  try {
    body(folder)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

test('plain UTF-8 text is not trouble: with LF line ends, with CRLF, with no final newline, empty, and with other characters', () => {
  assert.equal(envFileTrouble(Buffer.from('A_NAME=made-up-word\nB_NAME=other-word\n')), null)
  assert.equal(envFileTrouble(Buffer.from('A_NAME=made-up-word\r\nB_NAME=other-word\r\n')), null)
  assert.equal(envFileTrouble(Buffer.from('A_NAME=made-up-word')), null)
  assert.equal(envFileTrouble(Buffer.from('')), null)
  assert.equal(envFileTrouble(Buffer.from('# café über \u{1F600}\nA_NAME=made-up-word\n', 'utf8')), null)
})

test('a UTF-8 byte-order mark at the start is trouble, and so is either UTF-16 one', () => {
  assert.equal(envFileTrouble(Buffer.concat([Buffer.from(UTF8_BOM), Buffer.from('A_NAME=made-up-word\n')])), 'byte-order-mark')
  assert.equal(envFileTrouble(Buffer.concat([Buffer.from(UTF16LE_BOM), Buffer.from('A_NAME=x')])), 'byte-order-mark')
  assert.equal(envFileTrouble(Buffer.concat([Buffer.from(UTF16BE_BOM), Buffer.from('A_NAME=x')])), 'byte-order-mark')
  // only the start counts: the same three bytes lower down are not a mark
  assert.equal(envFileTrouble(Buffer.concat([Buffer.from('A_NAME=x\n'), Buffer.from(UTF8_BOM)])), null)
})

test('a file written whole in UTF-16 is trouble, with its mark or without it', () => {
  assert.equal(envFileTrouble(utf16le('A_NAME=made-up-word\r\n', true)), 'byte-order-mark')
  assert.equal(envFileTrouble(utf16le('A_NAME=made-up-word\r\n', false)), 'nul-byte')
})

test('a UTF-8 file with UTF-16 lines added below is trouble: a NUL byte anywhere', () => {
  const older = Buffer.from('OLDER_NAME=orange-penguin\r\n')
  assert.equal(envFileTrouble(Buffer.concat([older, utf16le('NEWER_NAME=purple-giraffe\r\n', false)])), 'nul-byte')
  assert.equal(envFileTrouble(Buffer.concat([older, utf16le('NEWER_NAME=purple-giraffe\r\n', true)])), 'nul-byte')
  assert.equal(envFileTrouble(Buffer.from([0x41, 0x3d, 0x62, 0x00])), 'nul-byte')
})

test(
  "the look's own case, made by really running Windows PowerShell's >> on a UTF-8 file, is refused by checkEnvFiles",
  { skip: process.platform === 'win32' ? false : 'Windows PowerShell exists only on Windows; the same bytes are built by hand in the test above' },
  () => {
    inTempFolder((folder) => {
      const file = join(folder, 'appended.envtest')
      writeFileSync(file, 'OLDER_NAME=orange-penguin\r\nOLDER_LENGTH=14\r\n', 'utf8')
      const ran = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "'NEWER_NAME=purple-giraffe' >> $env:ENVTEST_FILE"],
        { env: { ...process.env, ENVTEST_FILE: file }, windowsHide: true, encoding: 'utf8' },
      )
      assert.equal(ran.status, 0, 'Windows PowerShell ran the append')
      const bytes = readFileSync(file)
      assert.ok(bytes.includes(0), 'the appended lines were written with NUL bytes')
      assert.equal(envFileTrouble(bytes), 'nul-byte')
      assert.throws(() => checkEnvFiles(folder, ['appended.envtest']), /appended\.envtest/)
    })
  },
)

test('a missing file is not trouble, and neither is a folder with none of the files', () => {
  inTempFolder((folder) => {
    assert.doesNotThrow(() => checkEnvFiles(folder, ['first.envtest', 'second.envtest']))
    assert.doesNotThrow(() => checkEnvFiles(folder, []))
    writeFileSync(join(folder, 'second.envtest'), 'A_NAME=made-up-word\r\n')
    assert.doesNotThrow(() => checkEnvFiles(folder, ['first.envtest', 'second.envtest']))
  })
})

test('the message names the file and the way out, holds no word of its content, no path of the folder, and no byte of the file', () => {
  inTempFolder((folder) => {
    writeFileSync(join(folder, 'mine.envtest'), Buffer.concat([Buffer.from(UTF8_BOM), Buffer.from('NEWER_NAME=purple-giraffe\nother-word-one\n')]))
    writeFileSync(join(folder, 'nul.envtest'), Buffer.concat([Buffer.from('NEWER_NAME=silver-badger1\n'), utf16le('OLDER_NAME=orange-penguin\n', false)]))
    const messages: string[] = []
    for (const name of ['mine.envtest', 'nul.envtest']) {
      let message = ''
      try {
        checkEnvFiles(folder, [name])
      } catch (err) {
        message = (err as Error).message
      }
      assert.notEqual(message, '', 'expected checkEnvFiles to throw')
      messages.push(message)
      assert.ok(message.includes(name), 'the file name')
      assert.match(message, /not saved as plain UTF-8 text/)
      assert.match(message, /byte-order mark/)
      assert.match(message, /Windows PowerShell/)
      assert.match(message, /does not read such lines/)
      assert.match(message, /an older one can be used in its place/)
      assert.match(message, /UTF-8 without a byte-order mark/)
      assert.match(message, /Nothing was changed/)
      for (const word of ['purple-giraffe', 'silver-badger1', 'orange-penguin', 'other-word-one', 'NEWER_NAME', 'OLDER_NAME']) {
        assert.ok(!message.includes(word), `no word of the content: ${word}`)
      }
      assert.ok(!message.includes(folder), 'no path of the folder')
      assert.ok(!message.includes('\u0000') && !message.includes('﻿'), 'no byte of the file')
    }
    // the same words whatever the trouble: only the name differs
    assert.equal(messages[0]!.replace('mine.envtest', 'X'), messages[1]!.replace('nul.envtest', 'X'))
  })
})

test('the first file in trouble stops the look: the second is not looked at', () => {
  inTempFolder((folder) => {
    writeFileSync(join(folder, 'first.envtest'), utf16le('A_NAME=made-up-word\r\n', true))
    // a folder under the second name: reading it would throw another error, and that would show
    mkdirSync(join(folder, 'second.envtest'))
    assert.throws(
      () => checkEnvFiles(folder, ['first.envtest', 'second.envtest']),
      (err: Error) => err.message.includes('first.envtest') && !err.message.includes('second.envtest'),
    )
    // and when the first is fine, the second is looked at, and its trouble is the one reported
    writeFileSync(join(folder, 'first.envtest'), 'A_NAME=made-up-word\r\n')
    rmSync(join(folder, 'second.envtest'), { recursive: true })
    writeFileSync(join(folder, 'second.envtest'), Buffer.concat([Buffer.from(UTF8_BOM), Buffer.from('A_NAME=x\n')]))
    assert.throws(() => checkEnvFiles(folder, ['first.envtest', 'second.envtest']), /second\.envtest/)
  })
})

test('a run of these tests leaves no temporary folder behind', () => {
  const mine = () => readdirSync(tmpdir()).filter((name) => name.startsWith('seedenvtest-'))
  const before = mine()
  inTempFolder((folder) => {
    writeFileSync(join(folder, 'a.envtest'), 'A_NAME=made-up-word\n')
    assert.doesNotThrow(() => checkEnvFiles(folder, ['a.envtest']))
  })
  assert.deepEqual(mine(), before)
})

// ── The two settings in the env file: once each, on a line of its own, and what node read ──────
// One check closes every way found so far in which an env file leaves an older password in use
// with no sign: another encoding, a new line joined onto an old last line, a setting written twice,
// a setting in both files. The files are made in a temporary folder of each test's own, outside the
// repo, and hold made-up words. "What node read" is what node's own env-file reader hands a child
// node started with --env-file on that file, with neither setting in its environment.

const ENV_FILES = ['.env.local', '.env']
const OLDER = 'orange-penguin' // 14 characters
const NEWER = 'purple-giraffe' // 14 characters: the same length, so the length line cannot tell them apart
const MADE_UP_WORDS = [OLDER, NEWER, 'silver-badger1', 'other-word-one']

/** What node's env-file reader hands over for the two settings from this file. */
function whatNodeReads(file: string): Record<string, string | undefined> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of Object.keys(env)) {
    if (/^(SEED_PASSWORD|SEED_PASSWORD_LENGTH|NODE_OPTIONS|NODE_TEST_CONTEXT)$/i.test(name)) delete env[name]
  }
  const ran = spawnSync(
    process.execPath,
    [`--env-file=${file}`, '-e', 'process.stdout.write(JSON.stringify([process.env.SEED_PASSWORD ?? null, process.env.SEED_PASSWORD_LENGTH ?? null]))'],
    { env, encoding: 'utf8', windowsHide: true },
  )
  assert.equal(ran.status, 0, 'node read the env file')
  const [password, length] = JSON.parse(ran.stdout) as [string | null, string | null]
  return { SEED_PASSWORD: password ?? undefined, SEED_PASSWORD_LENGTH: length ?? undefined }
}

/** The message checkEnvSettings stops with; fails the test when it does not stop. */
function settingsRefusal(folder: string, handed: Record<string, string | undefined>): string {
  try {
    checkEnvSettings(folder, ENV_FILES, handed)
  } catch (err) {
    return (err as Error).message
  }
  assert.fail('expected checkEnvSettings to stop')
}

/** A refusal holds no word of any value and not the length either. */
function assertNoValue(message: string): void {
  for (const word of MADE_UP_WORDS) assert.ok(!message.includes(word), 'no word of a value')
  assert.ok(!/\b1[45]\b/.test(message), 'not the length')
  assert.match(message, /Nothing was changed/)
}

/** A refusal of a setting holds no word of any value, says nothing was changed, and gives the instruction. */
function assertPlainRefusal(message: string): void {
  assertNoValue(message)
  assert.ok(!/[0-9]/.test(message), 'no digit at all')
  assert.match(message, /once each/)
  assert.match(message, /its own line/)
  assert.match(message, /in one env file/)
  assert.match(message, /in place, in an editor/)
}

/** Appends lines to a file by really running a PowerShell, as a person would. */
function powershellAppends(exe: string, file: string, how: '>>' | 'Add-Content', lines: string[]): void {
  const quoted = lines.map((line) => `'${line}'`).join(',')
  const command = how === '>>' ? `${quoted} >> $env:ENVTEST_FILE` : `Add-Content -Path $env:ENVTEST_FILE -Value ${quoted}`
  const ran = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, ENVTEST_FILE: file },
    windowsHide: true,
    encoding: 'utf8',
  })
  assert.equal(ran.status, 0, `${exe} ran ${how}`)
}

const ON_WINDOWS = process.platform === 'win32'
const HAS_PWSH = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { windowsHide: true }).status === 0
const NOT_WINDOWS = 'Windows PowerShell 5.1 exists only on Windows; the same bytes are built by hand in another test'

test(
  'the encoding: a pair appended by really running Windows PowerShell 5.1 >> under an older pair is refused',
  { skip: ON_WINDOWS ? false : NOT_WINDOWS },
  () => {
    inTempFolder((folder) => {
      const file = join(folder, '.env.local')
      writeFileSync(file, `# made-up words only\nSEED_PASSWORD=${OLDER}\nSEED_PASSWORD_LENGTH=14\n`)
      powershellAppends('powershell.exe', file, '>>', [`SEED_PASSWORD=${NEWER}`, 'SEED_PASSWORD_LENGTH=14'])
      const read = whatNodeReads(file)
      assert.equal(read.SEED_PASSWORD, OLDER, 'node kept the older password: the danger this test is about')
      const message = settingsRefusal(folder, read)
      assert.match(message, /\.env\.local is not saved as plain UTF-8 text/)
      assertNoValue(message)
    })
  },
)

test(
  'the joined last line: a pair added by really running Add-Content in Windows PowerShell 5.1 to a file whose last line has no line break is refused',
  { skip: ON_WINDOWS ? false : NOT_WINDOWS },
  () => {
    inTempFolder((folder) => {
      const file = join(folder, '.env.local')
      writeFileSync(file, `SEED_PASSWORD=${OLDER}\nSEED_PASSWORD_LENGTH=14`) // no line break at the end
      powershellAppends('powershell.exe', file, 'Add-Content', [`SEED_PASSWORD=${NEWER}`, 'SEED_PASSWORD_LENGTH=14'])
      assert.equal(envFileTrouble(readFileSync(file)), null, 'plain UTF-8: the byte check alone lets it through')
      const read = whatNodeReads(file)
      assert.equal(read.SEED_PASSWORD, OLDER, 'node kept the older password: the danger this test is about')
      assert.equal(read.SEED_PASSWORD_LENGTH, '14')
      const message = settingsRefusal(folder, read)
      assert.match(message, /SEED_PASSWORD is written more than once, in \.env\.local\b/)
      assertPlainRefusal(message)
    })
  },
)

test(
  "the joined last line: a pair added by really running PowerShell 7's >> and Add-Content to a file whose last line has no line break is refused",
  { skip: HAS_PWSH ? false : 'PowerShell 7 (pwsh) is not on this PC' },
  () => {
    for (const how of ['>>', 'Add-Content'] as const) {
      inTempFolder((folder) => {
        const file = join(folder, '.env.local')
        writeFileSync(file, `SEED_PASSWORD=${OLDER}\nSEED_PASSWORD_LENGTH=14`) // no line break at the end
        powershellAppends('pwsh', file, how, [`SEED_PASSWORD=${NEWER}`, 'SEED_PASSWORD_LENGTH=14'])
        assert.equal(envFileTrouble(readFileSync(file)), null, `${how}: plain UTF-8`)
        const read = whatNodeReads(file)
        assert.equal(read.SEED_PASSWORD, OLDER, `${how}: node kept the older password`)
        const message = settingsRefusal(folder, read)
        assert.match(message, /SEED_PASSWORD is written more than once, in \.env\.local\b/, how)
        assertPlainRefusal(message)
      })
    }
  },
)

test('a setting written twice in one file is refused: a second line, a commented-out line, a spaced name, a name joined after other text', () => {
  const cases: [string, RegExp][] = [
    [`SEED_PASSWORD=${OLDER}\nSEED_PASSWORD_LENGTH=14\nSEED_PASSWORD=${NEWER}\n`, /SEED_PASSWORD is written more than once/],
    [`# SEED_PASSWORD=${OLDER}\nSEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=14\n`, /SEED_PASSWORD is written more than once/],
    [`SEED_PASSWORD =${OLDER}\nSEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=14\n`, /SEED_PASSWORD is written more than once/],
    [`OTHER_NAME=1SEED_PASSWORD=${OLDER}\nSEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=14\n`, /SEED_PASSWORD is written more than once/],
    [`SEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=15\nSEED_PASSWORD_LENGTH=14\n`, /SEED_PASSWORD_LENGTH is written more than once/],
  ]
  for (const [text, expected] of cases) {
    inTempFolder((folder) => {
      writeFileSync(join(folder, '.env.local'), text)
      const message = settingsRefusal(folder, whatNodeReads(join(folder, '.env.local')))
      assert.match(message, expected)
      assert.match(message, /in \.env\.local\b/)
      assertPlainRefusal(message)
    })
  }
})

test('a setting in both files with different values is refused, and the message names both files', () => {
  inTempFolder((folder) => {
    writeFileSync(join(folder, '.env.local'), `SEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=14\n`)
    writeFileSync(join(folder, '.env'), `SEED_PASSWORD=${OLDER}\nSEED_PASSWORD_LENGTH=14\n`)
    const message = settingsRefusal(folder, whatNodeReads(join(folder, '.env.local')))
    assert.match(message, /SEED_PASSWORD is written more than once, in \.env\.local and \.env\b/)
    assertPlainRefusal(message)
  })
})

test('a setting in both files with the same value is refused too', () => {
  inTempFolder((folder) => {
    writeFileSync(join(folder, '.env.local'), `SEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=14\n`)
    writeFileSync(join(folder, '.env'), `SEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=14\n`)
    const message = settingsRefusal(folder, whatNodeReads(join(folder, '.env.local')))
    assert.match(message, /SEED_PASSWORD is written more than once, in \.env\.local and \.env\b/)
    assertPlainRefusal(message)
  })
})

test('the ordinary set-up passes: one file, the two lines, LF or CRLF, with other settings and comments around them, in .env.local or in .env alone', () => {
  const around = (end: string) =>
    [
      '# Set SEED_PASSWORD and SEED_PASSWORD_LENGTH once each, each on its own line.',
      'OTHER_NAME=other-word-one',
      `SEED_PASSWORD=${NEWER}`,
      '# the number of characters',
      'SEED_PASSWORD_LENGTH=14',
      'MY_SEED_PASSWORD_LENGTH_NOTE_IS_NOT_A_SETTING',
      'LAST_NAME=silver-badger1',
      '',
    ].join(end)
  for (const end of ['\n', '\r\n']) {
    for (const name of ['.env.local', '.env']) {
      inTempFolder((folder) => {
        writeFileSync(join(folder, name), around(end))
        if (name === '.env.local') writeFileSync(join(folder, '.env'), `OTHER_NAME=other-word-one${end}`)
        const read = whatNodeReads(join(folder, name))
        assert.deepEqual(read, { SEED_PASSWORD: NEWER, SEED_PASSWORD_LENGTH: '14' }, 'node read the two lines as written')
        assert.doesNotThrow(() => checkEnvSettings(folder, ENV_FILES, read), `${name}, ${JSON.stringify(end)}`)
      })
    }
  }
})

test("the repo's own .env.example, with the two settings filled in, passes as .env.local", () => {
  const sample = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  // a checkout may hold the sample with CRLF line ends: keep whichever it has
  const filled = sample.replace(/^SEED_PASSWORD=(\r?)$/m, `SEED_PASSWORD=${NEWER}$1`).replace(/^SEED_PASSWORD_LENGTH=(\r?)$/m, 'SEED_PASSWORD_LENGTH=14$1')
  assert.match(filled, new RegExp(`^SEED_PASSWORD=${NEWER}\\r?$`, 'm'), 'the password was filled in')
  assert.match(filled, /^SEED_PASSWORD_LENGTH=14\r?$/m, 'the length was filled in')
  inTempFolder((folder) => {
    writeFileSync(join(folder, '.env.local'), filled)
    const read = whatNodeReads(join(folder, '.env.local'))
    assert.deepEqual(read, { SEED_PASSWORD: NEWER, SEED_PASSWORD_LENGTH: '14' })
    assert.doesNotThrow(() => checkEnvSettings(folder, ENV_FILES, read))
  })
})

test('a value that is not what node read is refused: a shell setting that won, a quoted value, a setting in the file node did not read', () => {
  inTempFolder((folder) => {
    writeFileSync(join(folder, '.env.local'), `SEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=14\n`)
    // the shell held another word, and the shell wins over the file
    let message = settingsRefusal(folder, { SEED_PASSWORD: OLDER, SEED_PASSWORD_LENGTH: '14' })
    assert.match(message, /SEED_PASSWORD in \.env\.local is not what node read/)
    assertPlainRefusal(message)
    // quotes: node hands over what is inside them, the line holds them too
    writeFileSync(join(folder, '.env.local'), `SEED_PASSWORD="${NEWER}"\nSEED_PASSWORD_LENGTH=14\n`)
    message = settingsRefusal(folder, whatNodeReads(join(folder, '.env.local')))
    assert.match(message, /SEED_PASSWORD in \.env\.local is not what node read/)
    assertPlainRefusal(message)
    // the two settings split across the two files: node reads .env.local only, so the length never arrives
    writeFileSync(join(folder, '.env.local'), `SEED_PASSWORD=${NEWER}\n`)
    writeFileSync(join(folder, '.env'), 'SEED_PASSWORD_LENGTH=14\n')
    message = settingsRefusal(folder, whatNodeReads(join(folder, '.env.local')))
    assert.match(message, /SEED_PASSWORD_LENGTH in \.env is not what node read/)
    assertPlainRefusal(message)
  })
})

test('a setting that is not a line of its own is refused: an export line, a space before the name, a space before the =', () => {
  for (const line of [`export SEED_PASSWORD=${NEWER}`, ` SEED_PASSWORD=${NEWER}`, `SEED_PASSWORD =${NEWER}`]) {
    inTempFolder((folder) => {
      writeFileSync(join(folder, '.env.local'), `${line}\nSEED_PASSWORD_LENGTH=14\n`)
      const message = settingsRefusal(folder, whatNodeReads(join(folder, '.env.local')))
      assert.match(message, /SEED_PASSWORD in \.env\.local is not a line of its own/, line.slice(0, 15))
      assertPlainRefusal(message)
    })
  }
})

test('a missing setting is refused: in neither file, or given only in the shell', () => {
  inTempFolder((folder) => {
    writeFileSync(join(folder, '.env.local'), 'SEED_PASSWORD_LENGTH=14\n')
    let message = settingsRefusal(folder, whatNodeReads(join(folder, '.env.local')))
    assert.match(message, /SEED_PASSWORD is missing: it is in neither \.env\.local nor \.env\b/)
    assertPlainRefusal(message)
    message = settingsRefusal(folder, { SEED_PASSWORD: NEWER, SEED_PASSWORD_LENGTH: '14' })
    assert.match(message, /SEED_PASSWORD is missing/)
    assertPlainRefusal(message)
    rmSync(join(folder, '.env.local'))
    message = settingsRefusal(folder, { SEED_PASSWORD: NEWER, SEED_PASSWORD_LENGTH: '14' })
    assert.match(message, /SEED_PASSWORD is missing/)
  })
})

test('a refusal holds no word of a value: every refusal of the cases above, the same words whatever the value', () => {
  inTempFolder((folder) => {
    const messages: string[] = []
    for (const word of [OLDER, NEWER]) {
      writeFileSync(join(folder, '.env.local'), `SEED_PASSWORD=${word}\nSEED_PASSWORD_LENGTH=14\nSEED_PASSWORD=${word}\n`)
      messages.push(settingsRefusal(folder, { SEED_PASSWORD: word, SEED_PASSWORD_LENGTH: '14' }))
      writeFileSync(join(folder, '.env.local'), `SEED_PASSWORD=${word}\nSEED_PASSWORD_LENGTH=14\n`)
      messages.push(settingsRefusal(folder, { SEED_PASSWORD: 'silver-badger1', SEED_PASSWORD_LENGTH: '14' }))
    }
    for (const message of messages) assertPlainRefusal(message)
    assert.equal(messages[0], messages[2])
    assert.equal(messages[1], messages[3])
  })
})

test('a NUL byte far into a file is seen: past byte 3,000, as a Windows PowerShell 5.1 append makes it at the end of a sample-sized file', () => {
  const head = Buffer.from('# a comment of made-up words, about as long as a line of the sample file\n'.repeat(45) + `SEED_PASSWORD=${OLDER}\nSEED_PASSWORD_LENGTH=14\n`)
  const bytes = Buffer.concat([head, utf16le(`SEED_PASSWORD=${NEWER}\r\nSEED_PASSWORD_LENGTH=14\r\n`, false)])
  assert.ok(bytes.indexOf(0) > 3000, 'the first NUL is past byte 3,000')
  assert.equal(envFileTrouble(bytes), 'nul-byte')
  inTempFolder((folder) => {
    writeFileSync(join(folder, '.env.local'), bytes)
    const message = settingsRefusal(folder, { SEED_PASSWORD: OLDER, SEED_PASSWORD_LENGTH: '14' })
    assert.match(message, /\.env\.local is not saved as plain UTF-8 text/)
    assertNoValue(message)
  })
})

// ── Only valid UTF-8 is read ──────────────────────────────────────────────────────────────────
// The files are decoded with a decoder that refuses malformed UTF-8 rather than one that replaces
// it, so "the file must be plain UTF-8" is true and not only "it has no mark and no NUL byte".

/** A file holding a comment line with the given bytes in it, then the two settings with NEWER and its length. */
function withCommentBytes(bytes: number[]): Buffer {
  return Buffer.concat([
    Buffer.from('# a comment of made-up words '),
    Buffer.from(bytes),
    Buffer.from(` and more of them\nSEED_PASSWORD=${NEWER}\nSEED_PASSWORD_LENGTH=14\n`),
  ])
}

/** One malformed piece of UTF-8 each; none holds a NUL byte or stands at the start, so the mark and NUL checks pass them all. */
const MALFORMED: [string, number[]][] = [
  ['a lone 0xC3', [0xc3]],
  ['a lone 0xFF', [0xff]],
  ['a lone continuation byte', [0x80]],
  ['an overlong encoding', [0xc0, 0xaf]],
  ['a surrogate written as UTF-8', [0xed, 0xa0, 0x80]],
  ['a three-byte sequence cut short', [0xe2, 0x82]],
]

const NOT_UTF8_MESSAGE =
  '.env.local is not valid UTF-8 text. Save the file again as UTF-8 without a byte-order mark, in an editor, and run the seed again. Nothing was changed.'

test('a file with one malformed byte in a comment, whose two settings still look right to node, is refused', () => {
  const handed = { SEED_PASSWORD: NEWER, SEED_PASSWORD_LENGTH: '14' }
  for (const [how, bytes] of MALFORMED) {
    const file = withCommentBytes(bytes)
    assert.equal(file.indexOf(0), -1, `${how}: no NUL byte`)
    assert.equal(envFileTrouble(file), 'not-utf8', how)
    inTempFolder((folder) => {
      writeFileSync(join(folder, '.env.local'), file)
      assert.deepEqual(whatNodeReads(join(folder, '.env.local')), handed, `${how}: node reads the two settings as handed`)
      assert.equal(settingsRefusal(folder, handed), NOT_UTF8_MESSAGE, how)
      assert.throws(() => checkEnvFiles(folder, ['.env.local']), (err: Error) => err.message === NOT_UTF8_MESSAGE, how)
    })
  }
})

test('an ordinary UTF-8 file with non-ASCII characters in a comment still passes: an accent, an em dash, a character outside the BMP', () => {
  const handed = { SEED_PASSWORD: NEWER, SEED_PASSWORD_LENGTH: '14' }
  for (const comment of ['# café', '# made-up words — more of them', '# über \u{1F600}']) {
    const text = `${comment}\nSEED_PASSWORD=${NEWER}\r\nSEED_PASSWORD_LENGTH=14\n`
    assert.equal(envFileTrouble(Buffer.from(text, 'utf8')), null, comment)
    inTempFolder((folder) => {
      writeFileSync(join(folder, '.env.local'), text, 'utf8')
      assert.deepEqual(whatNodeReads(join(folder, '.env.local')), handed, comment)
      assert.doesNotThrow(() => checkEnvSettings(folder, ENV_FILES, handed), comment)
    })
  }
})

test('the not-UTF-8 message is fixed: the same words whatever the bytes, and no byte, offset or word of the file', () => {
  inTempFolder((folder) => {
    for (const [how, bytes] of MALFORMED) {
      writeFileSync(join(folder, '.env.local'), withCommentBytes(bytes))
      let message = ''
      try {
        checkEnvFiles(folder, ['.env.local'])
      } catch (err) {
        message = (err as Error).message
      }
      assert.equal(message, NOT_UTF8_MESSAGE, how)
    }
  })
  assert.ok(/^[\x20-\x7e]+$/.test(NOT_UTF8_MESSAGE), 'printable ASCII only: no byte of the file and no replacement character')
  assert.ok(!/[0-9]/.test(NOT_UTF8_MESSAGE.split('UTF-8').join('')), 'no offset: no digit but the 8 of UTF-8')
  for (const word of [...MADE_UP_WORDS, 'made-up', 'comment']) assert.ok(!NOT_UTF8_MESSAGE.includes(word), word)
})

test("a file that cannot be read stops with a message of the seed's own: its name and an error code, no path and no text of the system's error", () => {
  inTempFolder((folder) => {
    // A folder under the file's name: reading it fails with an error of the system's.
    mkdirSync(join(folder, '.env.local'))
    let message = ''
    try {
      checkEnvFiles(folder, ['.env.local'])
    } catch (err) {
      message = (err as Error).message
    }
    assert.match(message, /^\.env\.local could not be read \(error code E[A-Z]+\)\. Nothing was changed\./)
    assert.ok(!message.includes(folder), 'no path')
    assert.ok(!/illegal|operation|directory|, read/i.test(message), "no text of the system's error")
    assert.equal(settingsRefusal(folder, { SEED_PASSWORD: NEWER, SEED_PASSWORD_LENGTH: '14' }), message)
  })
})

// ── The failure line holds no error's own text ───────────────────────────────────────────────
// What a downstream library puts in an error (its message, stack, or any field) is never in the
// line the seed's own handler prints: only the step the seed was at, and a code or a standard error
// name of a known shape. (An error raised outside main's promise can still be printed by node or by
// the database helper; these tests cannot see that, and do not claim it.)

const STEP = 'writing a demo account to the database'
const UNSHOWN = `seed failed while ${STEP}. The error's own text is not shown, since it could hold a value.`

/** An error whose message, stack and other fields hold made-up words, as a library's error might hold a value. */
function loadedError(fields: Record<string, unknown>): Error {
  const err = new Error(`could not sign in with ${NEWER}`)
  err.stack = `Error: ${NEWER}\n    at somewhere (${OLDER})`
  Object.assign(err, { detail: OLDER, password: NEWER, config: { password: NEWER } }, fields)
  return err
}

test('the failure line names the step and an error code of a known shape, and nothing else of the error', () => {
  for (const code of ['auth/user-not-found', 'auth/invalid-password', 'app/invalid-credential', 'ECONNREFUSED', 'ENOTFOUND', 'ERR_INVALID_ARG_TYPE', '28P01', '42501', 'XX000']) {
    const line = seedFailureLine(STEP, loadedError({ code }))
    assert.equal(line, `seed failed while ${STEP} (error code ${code}). The error's own text is not shown, since it could hold a value.`)
  }
})

test('a code of another shape is not shown, and then only a standard error name is', () => {
  const notCodes: unknown[] = [NEWER, 'Purple-Giraffe', 'has a space', 'A', 'X'.repeat(65), '28p01', 'auth/', 'ECONN\nREFUSED', '', 42, { toString: () => 'ECONNREFUSED' }, null]
  for (const code of notCodes) {
    assert.equal(seedFailureLine(STEP, loadedError({ code })), UNSHOWN.replace('. The', ' (Error). The'), String(code))
  }
  const typeError = Object.assign(new TypeError(`bad ${NEWER}`), { detail: OLDER })
  assert.equal(seedFailureLine(STEP, typeError), UNSHOWN.replace('. The', ' (TypeError). The'))
  for (const name of ['FirebaseAuthError', NEWER, 'DatabaseError']) {
    const err = loadedError({})
    err.name = name
    assert.equal(seedFailureLine(STEP, err), UNSHOWN, name)
  }
})

test('the failure line holds nothing of what was thrown when it is not an error: a string, an object, null, undefined, or one whose fields throw', () => {
  const throwing = Object.defineProperty({}, 'code', { get: () => { throw new Error(NEWER) } })
  for (const thrown of [NEWER, { message: NEWER, code: NEWER }, { name: 'TypeError', message: NEWER }, null, undefined, throwing]) {
    assert.equal(seedFailureLine(STEP, thrown), UNSHOWN)
  }
})

test('the failure line never throws: a revoked Proxy, a Proxy whose getPrototypeOf trap throws, and one whose every trap throws, each give the fixed line', () => {
  const { proxy: revoked, revoke } = Proxy.revocable({}, {})
  revoke()
  const prototypeTrap = new Proxy(new Error(NEWER), {
    getPrototypeOf() {
      throw new Error(NEWER)
    },
  })
  const boom = () => {
    throw new Error(NEWER)
  }
  const everyTrap = new Proxy(new Error(NEWER), {
    get: boom,
    has: boom,
    getPrototypeOf: boom,
    getOwnPropertyDescriptor: boom,
    ownKeys: boom,
  })
  for (const thrown of [revoked, prototypeTrap, everyTrap]) {
    let line = ''
    assert.doesNotThrow(() => {
      line = seedFailureLine(STEP, thrown)
    })
    assert.equal(line, UNSHOWN)
  }
})

/** seed.ts's code with its comments taken out, whitespace kept. */
function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/**
 * Every console call in the code (comments taken out), in the order they stand: its method and its
 * argument text, all whitespace taken out, brackets matched.
 */
function outputCalls(source: string): string[] {
  const flat = codeOf(source).replace(/\s+/g, '')
  const calls: string[] = []
  const start = /console\.(\w+)\(/g
  let hit: RegExpExecArray | null
  while ((hit = start.exec(flat)) !== null) {
    let depth = 1
    let i = start.lastIndex
    for (; i < flat.length && depth > 0; i++) {
      if (flat[i] === '(') depth++
      else if (flat[i] === ')') depth--
    }
    calls.push(`${hit[1]}(${flat.slice(start.lastIndex, i - 1)})`)
  }
  return calls
}

/**
 * A whitelist of what the code may print. True only when its console calls are exactly the ones
 * listed, in that order, by method and text; `console` is named nowhere else (no alias, no import of
 * it, no bracket access); and nothing names stdout or stderr or calls a write.
 */
function outputIsExactly(source: string, allowed: readonly string[]): boolean {
  const code = codeOf(source)
  const calls = outputCalls(source)
  // counted with the whitespace kept, so a name cannot run on into the next line's first word
  const mentions = code.match(/(?<![\w$])console(?![\w$])/g)?.length ?? 0
  if (mentions !== calls.length) return false
  if (/\bstd(out|err)\b|\.write\(|writeSync\(/.test(code)) return false
  return calls.length === allowed.length && calls.every((call, i) => call === allowed[i])
}

/** Everything seed.ts prints, as outputCalls gives it: its own messages, the account ticks, the closing line and the failure line. */
const SEED_OUTPUT = [
  // requireEnv: a database setting that is not set, by name only
  String.raw`error(${'`'}${'${'}name}isnotset.Putitin.env.local(or.envifthereisno.env.local),as.env.exampleshows,andruntheseedagain.Nothingwaschanged.${'`'})`,
  // main's first two catches: the env-file checks' and the password helper's own messages
  'error((errasError).message)',
  'error((errasError).message)',
  // a tick per account and per coach edge: addresses and names the file itself holds, never the password
  String.raw`log(${'`'}✓${'${'}person.email.padEnd(30)}${'${'}person.role.padEnd(6)}${'${'}userId}${'`'})`,
  String.raw`log(${'`'}✓coach_of:${'${'}coach.person.displayName}->${'${'}firstPlayer.person.displayName}(requested,thenapprovedbytheplayer)${'`'},)`,
  String.raw`log(${'`'}✓coach_of:${'${'}coach.person.displayName}->${'${'}secondPlayer.person.displayName}(PENDING—leftunapproveddeliberately)${'`'},)`,
  // the closing line: the password's length only
  String.raw`log(${'`'}\n${'${'}seedDoneLine(password)}${'`'})`,
  // main().catch: the failure line
  'error(seedFailureLine(step,err))',
]

/** True when seed.ts ends with main().catch printing only the failure line and ending the run with code 1. */
function finalCatchPrintsOnlyTheLine(source: string): boolean {
  const flat = codeOf(source).replace(/\s+/g, '')
  return /main\(\)\.catch\(\(?(\w+)\)?=>\{console\.error\(seedFailureLine\(step,\1\)\)process\.exit\(1\)\}\)$/.test(flat)
}

/**
 * A whitelist of the uses of `step`. True only when every line of code that names it is one of:
 * `let step = '<plain words>'` (exactly once), `step = '<plain words>'` alone on its line (at least
 * three), or the final catch's `console.error(seedFailureLine(step, <name>))` (exactly once). Any
 * other form (`+=`, `||=`, a destructuring, a template, a concatenation, another read) is refused.
 */
function stepIsOnlyPlainWords(source: string): boolean {
  let declared = 0
  let set = 0
  let read = 0
  for (const line of codeOf(source).split(/\r?\n/)) {
    const uses = line.match(/(?<![\w$.])step(?![\w$])/g)?.length ?? 0
    if (uses === 0) continue
    if (uses > 1) return false
    const statement = line.trim()
    if (/^let step = '[A-Za-z_ -]+'$/.test(statement)) declared++
    else if (/^step = '[A-Za-z_ -]+'$/.test(statement)) set++
    else if (/^console\.error\(seedFailureLine\(step, \w+\)\)$/.test(statement)) read++
    else return false
  }
  return declared === 1 && set >= 3 && read === 1
}

test("seed.ts's own output is a whitelist: exactly its eight console calls, by method and text, no stdout or stderr write, and main().catch prints only the failure line", () => {
  const source = readFileSync(new URL('./seed.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('async function main()'), 'the right file was read')
  assert.equal(outputCalls(source).length, 8, 'the eight calls were collected')
  assert.deepEqual(outputCalls(source), SEED_OUTPUT)
  assert.ok(outputIsExactly(source, SEED_OUTPUT))
  assert.ok(finalCatchPrintsOnlyTheLine(source), 'main().catch prints the failure line only, and exits with code 1')
})

test("every use of seed.ts's step is a whitelisted form: one declaration and plain-word assignments, read only by the failure line", () => {
  const source = readFileSync(new URL('./seed.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('async function main()'), 'the right file was read')
  assert.ok(stepIsOnlyPlainWords(source))
})

/** A small seed-shaped source for the bites tests, with its own whitelist. */
const SHAPED_OUTPUT = ['error((errasError).message)', 'log(`done${count}`)', 'error(seedFailureLine(step,err))']
const shaped = (inside = '', last = 'main().catch((err) => {\n  console.error(seedFailureLine(step, err))\n  process.exit(1)\n})') =>
  [
    "let step = 'starting'",
    'async function main() {',
    '  try {',
    '    a()',
    '  } catch (err) {',
    '    console.error((err as Error).message)',
    '    process.exit(1)',
    '  }',
    "  step = 'opening the pools'",
    `  ${inside}`,
    "  step = 'writing rows'",
    "  step = 'linking rows'",
    '  console.log(`done ${count}`)',
    '}',
    '',
    last,
    '',
  ].join('\n')

test("the output whitelist bites: each way round the old blacklist, and the shapes it saw, is refused", () => {
  assert.ok(outputIsExactly(shaped(), SHAPED_OUTPUT))
  assert.ok(finalCatchPrintsOnlyTheLine(shaped()))
  const escapes = [
    // ways round the old blacklist (the hq lead's final check of round 12)
    ".catch((rollbackErr: unknown) => console.error('rollback failed', rollbackErr))",
    'x.catch(async (e) => console.error(e))',
    "appPool.on('error', (poolErr) => console.error(poolErr))",
    "process.on('uncaughtException', (reason) => { console.error(reason) })",
    "try { c() } catch (e) { const why = e instanceof Error ? e.message : String(e); console.error('rolled back:', why) }",
    'try { c() } catch ({ message }) { console.error(message) }',
    "try { c() } catch (e) { process.stderr.write(String(e) + '\\n'); throw e }",
    "try { c() } catch (e) { process['stderr'].write(String(e)) }",
    'const { stdout } = process',
    'function report(x: unknown) { console.error(x) }',
    'const say = console.error',
    "const { error: say } = console",
    "globalThis['console'].error(problem)",
    'fs.writeSync(2, String(problem))',
    // shapes the old blacklist saw
    'try { c() } catch (e) { console.log(e.stack) }',
    'try { c() } catch (e) { console.error(`failed: ${e}`) }',
    'console.error((err as Error).message)',
  ]
  for (const inside of escapes) assert.ok(!outputIsExactly(shaped(inside), SHAPED_OUTPUT), inside)
  const old = "main().catch((err) => {\n  console.error('seed failed:', err)\n  process.exit(1)\n})"
  assert.ok(!outputIsExactly(shaped('', old), SHAPED_OUTPUT), 'the old final catch')
  assert.ok(!finalCatchPrintsOnlyTheLine(shaped('', old)), 'the old final catch')
  assert.ok(!finalCatchPrintsOnlyTheLine(shaped().replace('\n  process.exit(1)\n})', '\n})')), 'no exit')
  assert.ok(!outputIsExactly(shaped().replace('console.log(`done ${count}`)', 'console.log(`done ${count} ${password}`)'), SHAPED_OUTPUT), 'a whitelisted call with more in it')
  assert.ok(!outputIsExactly(shaped().replace('console.log(`done ${count}`)', 'console.error(`done ${count}`)'), SHAPED_OUTPUT), 'the same text by another method')
})

test('the step whitelist bites: a compound assignment, a destructuring, a template, a concatenation, an increment or another read is refused', () => {
  assert.ok(stepIsOnlyPlainWords(shaped()))
  const escapes = [
    'step += person.email',
    "step += ' for ' + password",
    'step ||= person.email',
    'step ??= person.email',
    '[step] = [person.email]',
    '({ step } = person)',
    'step = `writing ${person.email}`',
    "step = 'writing ' + person.email",
    'step = person.email',
    "step = 'writing rows'; step = person.email",
    'step++',
    'report(step)',
    'console.log(step)',
  ]
  for (const inside of escapes) assert.ok(!stepIsOnlyPlainWords(shaped(inside)), inside)
  assert.ok(!stepIsOnlyPlainWords(shaped().replace("let step = 'starting'", 'let step = `starting ${x}`')), 'a declaration built from a value')
  assert.ok(!stepIsOnlyPlainWords(shaped().replace("  step = 'writing rows'\n  step = 'linking rows'\n", '')), 'fewer than three plain-word steps')
})

/** The code of seed.ts's main(), comments and all whitespace taken out, a trailing comma before a closing bracket dropped. */
function mainBody(source: string): string | null {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const start = code.indexOf('async function main()')
  if (start < 0) return null
  return code
    .slice(code.indexOf('{', start) + 1)
    .replace(/\s+/g, '')
    .replace(/,([}\])])/g, '$1')
}

const BYTE_CHECK = "checkEnvFiles(process.cwd(),['.env.local','.env'])"
const SETTINGS_CHECK =
  "checkEnvSettings(process.cwd(),['.env.local','.env'],{SEED_PASSWORD:process.env.SEED_PASSWORD,SEED_PASSWORD_LENGTH:process.env.SEED_PASSWORD_LENGTH})"

/** True when main() starts with the byte check, then the settings check, both before the password helper and before any pool or connection. */
function envChecksComeFirst(source: string): boolean {
  const body = mainBody(source)
  if (body === null || !body.startsWith('try{' + BYTE_CHECK)) return false
  const settings = body.indexOf(SETTINGS_CHECK)
  const password = body.indexOf('seedPassword(process.env)')
  const pool = body.indexOf('newpg.Pool')
  const required = body.indexOf('requireEnv(')
  const connect = body.indexOf('.connect(')
  if (settings < 0 || password < 0 || pool < 0 || required < 0) return false
  return settings > BYTE_CHECK.length && settings < password && settings < pool && settings < required && (connect < 0 || settings < connect)
}

/** True when the two checks sit alone in main()'s first try, whose catch prints the message and ends the run with exit code 1. */
function refusalEndsTheRun(source: string): boolean {
  const body = mainBody(source)
  if (body === null) return false
  const head = 'try{' + BYTE_CHECK + SETTINGS_CHECK + '}catch('
  if (!body.startsWith(head)) return false
  const handler = /^(\w+)\)\{([^{}]*)\}/.exec(body.slice(head.length))
  if (!handler) return false
  const [, name, code] = handler
  return code === `console.error((${name}asError).message)process.exit(1)`
}

test('seed.ts makes the byte check, then the settings check, as the first thing main does, before the password helper and before any pool or connection', () => {
  const source = readFileSync(new URL('./seed.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('async function main()'), 'the right file was read')
  assert.match(source, /import \{ checkEnvFiles, checkEnvSettings, seedFailureLine \} from '\.\/seedEnvFile'/)
  assert.ok(envChecksComeFirst(source))
})

test('the order check bites: a settings check that is missing, before the byte check, after the helper or after a pool is seen', () => {
  const tail = "seedPassword(process.env)\n  new pg.Pool(requireEnv('X'))\n}"
  const settings = "checkEnvSettings(process.cwd(), ['.env.local', '.env'], {\n    SEED_PASSWORD: process.env.SEED_PASSWORD,\n    SEED_PASSWORD_LENGTH: process.env.SEED_PASSWORD_LENGTH,\n  })"
  const bytes = "checkEnvFiles(process.cwd(), ['.env.local', '.env'])"
  const main = (inside: string, rest = tail) => `async function main() {\n  try {\n    ${inside}\n  } catch (e) {}\n  ${rest}`
  assert.ok(envChecksComeFirst(main(`${bytes}\n    ${settings}`)))
  assert.ok(!envChecksComeFirst(main(bytes)), 'no settings check')
  assert.ok(!envChecksComeFirst(main(`${settings}\n    ${bytes}`)), 'settings check before the byte check')
  assert.ok(!envChecksComeFirst(main(bytes, tail.replace('new pg.Pool', `${settings}\n  new pg.Pool`))), 'after the helper')
  assert.ok(!envChecksComeFirst(main(bytes, `new pg.Pool(requireEnv('X'))\n  ${settings}\n  seedPassword(process.env)\n}`)), 'after a pool')
  assert.ok(!envChecksComeFirst(main(`${bytes}\n    ${settings.replace('process.env.SEED_PASSWORD,', "'x',")}`)), 'not the value node read')
  assert.ok(!envChecksComeFirst(`async function main() {\n  const a = 1\n  try {\n    ${bytes}\n    ${settings}\n  } catch (e) {}\n  ${tail}`), 'not the first statement')
  assert.ok(!envChecksComeFirst(`// async function main() {} in a comment\nconst a = 1`), 'no main at all')
})

test("a refusal of either check ends the run: seed.ts's catch prints the message and exits with code 1", () => {
  const source = readFileSync(new URL('./seed.ts', import.meta.url), 'utf8')
  assert.ok(refusalEndsTheRun(source))
})

test('the end-of-run check bites: a catch without the exit, an empty catch, or the try taken away is seen', () => {
  const settings = "checkEnvSettings(process.cwd(), ['.env.local', '.env'], {\n    SEED_PASSWORD: process.env.SEED_PASSWORD,\n    SEED_PASSWORD_LENGTH: process.env.SEED_PASSWORD_LENGTH,\n  })"
  const bytes = "checkEnvFiles(process.cwd(), ['.env.local', '.env'])"
  const rest = '\n  seedPassword(process.env)\n}'
  const withCatch = (handler: string) => `async function main() {\n  try {\n    ${bytes}\n    ${settings}\n  } catch (err) {\n    ${handler}\n  }${rest}`
  assert.ok(refusalEndsTheRun(withCatch('console.error((err as Error).message)\n    process.exit(1)')))
  assert.ok(!refusalEndsTheRun(withCatch('console.error((err as Error).message)')), 'no exit')
  assert.ok(!refusalEndsTheRun(withCatch('')), 'an empty catch')
  assert.ok(!refusalEndsTheRun(withCatch('console.error((err as Error).message)\n    process.exit(0)')), 'exit code 0')
  assert.ok(!refusalEndsTheRun(`async function main() {\n  ${bytes}\n  ${settings}${rest}`), 'no try at all')
})

test('the length stop echoes no digit of what was written on the SEED_PASSWORD_LENGTH line, even when a password was typed there', () => {
  // A digits-only password typed on the length line by mistake: made up, none of its digits is 5, the count that arrived.
  const typed = '7897897'
  const message = messageFor({ SEED_PASSWORD: 'abcde', SEED_PASSWORD_LENGTH: typed })
  assert.match(message, /\b5 characters long\b/, 'the count the seed measured is still given')
  for (const digit of new Set(typed)) assert.ok(!message.includes(digit), `digit ${digit} of the length line is in the message`)
  assert.ok(!/\d{2,}/.test(message), 'no run of digits')
  // And with a long all-digit value that Number() would print in part or in exponent form.
  const long = '98765432109876543210987'
  const longMessage = messageFor({ SEED_PASSWORD: 'abcde', SEED_PASSWORD_LENGTH: long })
  for (const digit of ['7', '8', '9']) assert.ok(!longMessage.includes(digit))
})

/** The calls of console.<method>(...) in code with its whitespace removed: each one's argument text, with brackets matched. */
function consoleCalls(body: string): string[] {
  const calls: string[] = []
  const start = /console\.\w+\(/g
  let hit: RegExpExecArray | null
  while ((hit = start.exec(body)) !== null) {
    let depth = 1
    let i = start.lastIndex
    for (; i < body.length && depth > 0; i++) {
      if (body[i] === '(') depth++
      else if (body[i] === ')') depth--
    }
    calls.push(body.slice(start.lastIndex, i - 1))
  }
  return calls
}

const HELPER_CALL = 'password=seedPassword(process.env)'

/** True when the helper's call sits alone in its own try, whose catch prints the message and ends the run with exit code 1 (and there is exactly one such call). */
function passwordRefusalEndsTheRun(source: string): boolean {
  const body = mainBody(source)
  if (body === null || body.split('seedPassword(').length !== 2) return false
  const head = 'try{' + HELPER_CALL + '}catch('
  const at = body.indexOf(head)
  if (at < 0) return false
  const handler = /^(\w+)\)\{([^{}]*)\}/.exec(body.slice(at + head.length))
  if (!handler) return false
  const [, name, code] = handler
  return code === `console.error((${name}asError).message)process.exit(1)`
}

/** True when the helper's return value is what the accounts get as their password, and the one console call that names the password is the done line. */
function passwordIsTheHelpersAndOnlyTheDoneLineNamesIt(source: string): boolean {
  const body = mainBody(source)
  if (body === null || !body.includes(HELPER_CALL)) return false
  if (!/import\{seedPassword,seedDoneLine\}from'\.\/seedPassword'/.test(source.replace(/\s+/g, ''))) return false
  const sends = body.match(/upsertFirebaseUser\(([^()]*)\)/g) ?? []
  if (sends.length === 0 || !sends.every((call) => call.endsWith(',password)'))) return false
  const naming = consoleCalls(body).filter((args) => /\bpassword\b/.test(args))
  return naming.length === 1 && naming[0] === '`\\n${seedDoneLine(password)}`'
}

/** True when the password helper's call comes before the first pool, the first requireEnv and any connection. */
function passwordHelperComesBeforeAnyConnection(source: string): boolean {
  const body = mainBody(source)
  if (body === null) return false
  const helper = body.indexOf(HELPER_CALL)
  if (helper < 0) return false
  const found = ['newpg.Pool', 'requireEnv(', '.connect(', 'firebaseAuth(', 'upsertFirebaseUser('].map((text) => body.indexOf(text))
  return found[0]! >= 0 && found.every((at) => at < 0 || helper < at)
}

const GOOD_TRY = 'try {\n    password = seedPassword(process.env)\n  } catch (err) {\n    console.error((err as Error).message)\n    process.exit(1)\n  }'
const POOL = "const p = new pg.Pool({ connectionString: requireEnv('X') })"
const MAIN_WITH = (middle: string) =>
  `async function main() {\n  let password: string\n  ${middle}\n  ${POOL}\n  await upsertFirebaseUser(a, b, password)\n  console.log(\`\\n\${seedDoneLine(password)}\`)\n}`
const HELPER_IMPORT = "import { seedPassword, seedDoneLine } from './seedPassword'\n"

test("a refusal of the password helper ends the run: seed.ts's second catch prints the message and exits with code 1", () => {
  const source = readFileSync(new URL('./seed.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('async function main()'), 'the right file was read')
  assert.ok(passwordRefusalEndsTheRun(source))
})

test('the helper-stop check bites: no exit, an empty catch, exit code 0, no try, or a second helper call is seen', () => {
  assert.ok(passwordRefusalEndsTheRun(MAIN_WITH(GOOD_TRY)))
  assert.ok(!passwordRefusalEndsTheRun(MAIN_WITH(GOOD_TRY.replace('\n    process.exit(1)', ''))), 'no exit')
  assert.ok(!passwordRefusalEndsTheRun(MAIN_WITH(GOOD_TRY.replace('console.error((err as Error).message)\n    process.exit(1)', ''))), 'empty catch')
  assert.ok(!passwordRefusalEndsTheRun(MAIN_WITH(GOOD_TRY.replace('exit(1)', 'exit(0)'))), 'exit code 0')
  assert.ok(!passwordRefusalEndsTheRun(MAIN_WITH('password = seedPassword(process.env)')), 'no try')
  assert.ok(!passwordRefusalEndsTheRun(MAIN_WITH(GOOD_TRY + '\n  password = seedPassword(process.env)')), 'a second call outside the try')
})

test("seed.ts sends the helper's value as the accounts' password, and only the done line names the password in a console call", () => {
  const source = readFileSync(new URL('./seed.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('async function main()'), 'the right file was read')
  assert.ok(passwordIsTheHelpersAndOnlyTheDoneLineNamesIt(source))
})

test('the password-use check bites: no import of the helpers, a literal sent, the value printed in place of the done line, or a second console call naming it', () => {
  const source = MAIN_WITH(GOOD_TRY)
  assert.ok(passwordIsTheHelpersAndOnlyTheDoneLineNamesIt(HELPER_IMPORT + source))
  assert.ok(!passwordIsTheHelpersAndOnlyTheDoneLineNamesIt(source), 'no import of the helpers')
  assert.ok(!passwordIsTheHelpersAndOnlyTheDoneLineNamesIt(HELPER_IMPORT + source.replace('upsertFirebaseUser(a, b, password)', "upsertFirebaseUser(a, b, 'x')")), 'a literal sent')
  assert.ok(!passwordIsTheHelpersAndOnlyTheDoneLineNamesIt(HELPER_IMPORT + source.replace('seedDoneLine(password)', 'password')), 'the value printed')
  assert.ok(!passwordIsTheHelpersAndOnlyTheDoneLineNamesIt(HELPER_IMPORT + source.replace('console.log(', 'console.log(password)\n  console.log(')), 'a second console call')
})

test('the password helper runs before the first pool, the first requireEnv and any connection in seed.ts', () => {
  const source = readFileSync(new URL('./seed.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('async function main()'), 'the right file was read')
  assert.ok(passwordHelperComesBeforeAnyConnection(source))
})

test('the helper-order check bites: the helper after a pool, a requireEnv, a connect or a sign-in call is seen', () => {
  const before = (extra: string) => `async function main() {\n  ${extra}\n  ${GOOD_TRY}\n  ${POOL}\n}`
  assert.ok(passwordHelperComesBeforeAnyConnection(MAIN_WITH(GOOD_TRY)))
  assert.ok(!passwordHelperComesBeforeAnyConnection(before(POOL)), 'after a pool')
  assert.ok(!passwordHelperComesBeforeAnyConnection(before("const e = requireEnv('X')")), 'after a requireEnv')
  assert.ok(!passwordHelperComesBeforeAnyConnection(before('const c = await appPool.connect()')), 'after a connect')
  assert.ok(!passwordHelperComesBeforeAnyConnection(before('const a = firebaseAuth()')), 'after a sign-in call')
  assert.ok(!passwordHelperComesBeforeAnyConnection(`async function main() {\n  ${GOOD_TRY}\n}`), 'no pool at all')
  assert.ok(!passwordHelperComesBeforeAnyConnection(`async function main() {\n  ${POOL}\n}`), 'no helper at all')
})

// ── The seed's own messages print as themselves ──────────────────────────────────────────────
// A database setting that is not set is the seed's own stop, named and printed as itself, before
// `step` is first set to anything that can fail by a foreign error (which only the failure line shows).

const APP_SETTING = "requireEnv('DATABASE_URL')"
const BILLING_SETTING = "requireEnv('BILLING_DATABASE_URL')"

/** True when main() reads the two database settings once each, after the password helper and before the first `step =` and the first pool. */
function databaseSettingsComeBeforeTheFirstStep(source: string): boolean {
  const body = mainBody(source)
  if (body === null || body.split('requireEnv(').length !== 3) return false
  const helper = body.indexOf(HELPER_CALL)
  const app = body.indexOf(APP_SETTING)
  const billing = body.indexOf(BILLING_SETTING)
  const firstStep = body.search(/(?<![\w$.])step=(?!=)/)
  const pool = body.indexOf('newpg.Pool')
  if (helper < 0 || app < 0 || billing < 0 || firstStep < 0 || pool < 0) return false
  return helper < app && helper < billing && Math.max(app, billing) < firstStep && Math.max(app, billing) < pool
}

/** True when requireEnv prints the seed's own line for a setting that is not set (its name, no value) and ends the run with code 1, without throwing. */
function requireEnvStopsWithItsOwnLine(source: string): boolean {
  const flat = codeOf(source).replace(/\s+/g, '')
  return /functionrequireEnv\(name:string\):string\{constvalue=process\.env\[name\]if\(!value\)\{console\.error\(`\$\{name\}isnotset\.[^`$]*Nothingwaschanged\.`\)process\.exit\(1\)\}returnvalue\}/.test(flat)
}

test("seed.ts checks DATABASE_URL and BILLING_DATABASE_URL before step is first set, and a missing one prints the seed's own line and exits 1", () => {
  const source = readFileSync(new URL('./seed.ts', import.meta.url), 'utf8')
  assert.ok(source.includes('async function main()'), 'the right file was read')
  assert.ok(databaseSettingsComeBeforeTheFirstStep(source), 'the two settings are read before the first step and the first pool')
  assert.ok(requireEnvStopsWithItsOwnLine(source), 'requireEnv prints its own line and exits 1')
})

test('the database-setting checks bite: the settings read after a step, after a pool, only one of them, a throw in place of the line, or no exit is seen', () => {
  const requireEnv = (inside: string) => `function requireEnv(name: string): string {\n  const value = process.env[name]\n  if (!value) {\n${inside}\n  }\n  return value\n}\n`
  const printed = "    console.error(`${name} is not set. Put it in .env.local. Nothing was changed.`)\n    process.exit(1)"
  const main = (middle: string) =>
    `async function main() {\n  ${GOOD_TRY}\n  ${middle}\n}`
  const reads = `const a = ${APP_SETTING}\n  const b = ${BILLING_SETTING}`
  const good = main(`${reads}\n  step = 'opening the pools'\n  const p = new pg.Pool({ connectionString: a })`)
  assert.ok(databaseSettingsComeBeforeTheFirstStep(good))
  assert.ok(requireEnvStopsWithItsOwnLine(requireEnv(printed)))
  assert.ok(!databaseSettingsComeBeforeTheFirstStep(main(`step = 'reading the settings'\n  ${reads}\n  const p = new pg.Pool({ connectionString: a })`)), 'after a step (as at round 12)')
  assert.ok(!databaseSettingsComeBeforeTheFirstStep(main(`step = 'opening the pools'\n  const p = new pg.Pool({ connectionString: ${APP_SETTING} })\n  const q = new pg.Pool({ connectionString: ${BILLING_SETTING} })`)), 'inside the pools, after a step')
  assert.ok(!databaseSettingsComeBeforeTheFirstStep(main(`const a = ${APP_SETTING}\n  step = 'opening the pools'\n  const p = new pg.Pool({ connectionString: a })`)), 'only one of them')
  assert.ok(!requireEnvStopsWithItsOwnLine(requireEnv("    throw new Error(`${name} is not set — copy .env.example and fill it in`)")), 'a throw in place of the line (as at round 12)')
  assert.ok(!requireEnvStopsWithItsOwnLine(requireEnv("    console.error(`${name} is not set. Put it in .env.local. Nothing was changed.`)")), 'no exit')
  assert.ok(!requireEnvStopsWithItsOwnLine(requireEnv("    console.error(`${name} is not set: ${value}. Nothing was changed.`)\n    process.exit(1)")), 'a value in the line')
})
