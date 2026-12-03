/**
 * A look at the env files the seed is started with, before the password checks and before any
 * connection. The danger: an env file that leaves an older password in use with no sign, when the
 * new and the old are equally long. Ways found: a file in another encoding (Windows PowerShell's >
 * and >> write UTF-16, whose lines node's reader skips); a new line appended onto an old last line
 * that had no line break, so the two are joined; a setting written twice; a setting in both files.
 *
 * checkEnvFiles stops on a file that is not valid UTF-8 text: a byte-order mark, a NUL byte, or
 * bytes that a strict UTF-8 decoder refuses (it refuses them rather than replacing them).
 * checkEnvSettings makes that check and then stops unless each setting is in the files once, on a
 * line of its own, holding the value the seed was handed. Together they close every way above.
 * Neither puts a byte of a file, or the text of a system error, in a message.
 *
 * Both are handed the folder, the file names and the values, and read nothing but those files.
 * Kept apart from seedPassword.ts, which must reach for nothing outside what it is handed.
 *
 * seedFailureLine is the one line seed.ts's own handler prints when a run fails after these checks:
 * the step it was at, and an error code or standard error name of a known shape, never the error's
 * own text. An error raised elsewhere (a dropped database connection, for example) can still be
 * printed by node or by the database helper, so seed output is kept out of public places.
 *
 * Tested without running the seed:  npm run test:seed
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type EnvFileTrouble = 'byte-order-mark' | 'nul-byte' | 'not-utf8'

/** The text of the bytes when they are valid UTF-8; null when a strict decoder refuses them. */
function strictUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** Which trouble the bytes show, or null when they are valid UTF-8 text as node's env-file reader needs it. Never returns any of the content. */
export function envFileTrouble(bytes: Uint8Array): EnvFileTrouble | null {
  const [a, b, c] = bytes
  const utf8Mark = a === 0xef && b === 0xbb && c === 0xbf
  const utf16Mark = (a === 0xff && b === 0xfe) || (a === 0xfe && b === 0xff)
  if (utf8Mark || utf16Mark) return 'byte-order-mark'
  if (bytes.includes(0)) return 'nul-byte'
  if (strictUtf8(bytes) === null) return 'not-utf8'
  return null
}

/**
 * The text of the named file in the folder, or null when it is not there (node says so itself when
 * the file it is asked for is missing). Throws, with a plain message that holds the file's name and
 * no byte of its content, when the file is in trouble or cannot be read. The text returned is the
 * strict decoding of the very bytes that were checked.
 */
function readEnvFile(folder: string, name: string): string | null {
  let bytes: Uint8Array
  try {
    bytes = readFileSync(join(folder, name))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    const shown = errorCodeToShow(err)
    throw new Error(
      `${name} could not be read${shown === null ? '' : ` (error code ${shown})`}. Nothing was changed. ` +
        'Make it a file the seed may read, and run the seed again.',
    )
  }
  const trouble = envFileTrouble(bytes)
  if (trouble === 'not-utf8') {
    throw new Error(
      `${name} is not valid UTF-8 text. Save the file again as UTF-8 without a byte-order mark, in ` +
        'an editor, and run the seed again. Nothing was changed.',
    )
  }
  if (trouble !== null) {
    throw new Error(
      `${name} is not saved as plain UTF-8 text: it has a byte-order mark or bytes of another ` +
        "encoding, as Windows PowerShell's > and >> write. Node does not read such lines, so a " +
        'setting written there never arrives, and an older one can be used in its place. Save the ' +
        'file as UTF-8 without a byte-order mark, in an editor, and run the seed again. Nothing ' +
        'was changed.',
    )
  }
  return strictUtf8(bytes)
}

/**
 * Looks at each of the named files that exists in the folder, in order, and throws on the first one
 * in trouble, with a plain message that holds the file's name and no byte of its content. A file
 * that is not there is not trouble.
 */
export function checkEnvFiles(folder: string, names: string[]): void {
  for (const name of names) readEnvFile(folder, name)
}

/**
 * The one strict check of the two settings, made after the byte check above (which it makes again
 * first). It is handed the folder, the env file names, and each setting's name with the value the
 * seed was handed for it, and reads nothing but those files. It throws, with a plain message that
 * holds no byte of a value, unless each setting, across all the files that exist:
 *   - appears exactly once as its name followed by = (spaces allowed before the =), anywhere in any
 *     line, comments included, also after other characters on a line (as on a joined line);
 *   - is that one time a line of its own: NAME=value from the start of the line, and nothing more
 *     but a carriage return at its end;
 *   - holds on that line exactly the value the seed was handed.
 * No repair, no guessing, no fallback.
 */
export function checkEnvSettings(
  folder: string,
  fileNames: readonly string[],
  handed: Readonly<Record<string, string | undefined>>,
): void {
  checkEnvFiles(folder, [...fileNames])
  const files: { name: string; text: string }[] = []
  for (const name of fileNames) {
    // The same checks again, on the bytes this text is decoded from.
    const text = readEnvFile(folder, name)
    if (text !== null) files.push({ name, text })
  }
  for (const [setting, value] of Object.entries(handed)) {
    const name = escapeForPattern(setting)
    const occurrence = new RegExp(`${name}[ \\t]*=`, 'g')
    const found: { file: string; line: string }[] = []
    for (const file of files) {
      for (const line of file.text.split('\n')) {
        const times = line.match(occurrence)?.length ?? 0
        for (let i = 0; i < times; i++) found.push({ file: file.name, line })
      }
    }
    if (found.length === 0) {
      stop(`${setting} is missing: it is in neither ${orList(fileNames)}.`)
    }
    if (found.length > 1) {
      stop(`${setting} is written more than once, in ${andList([...new Set(found.map((f) => f.file))])}.`)
    }
    const { file, line } = found[0]!
    const own = new RegExp(`^${name}=([^\\r\\n]*)\\r?$`).exec(line)
    if (own === null) {
      stop(`${setting} in ${file} is not a line of its own (${setting}=value from the start of the line, and nothing else on it).`)
    }
    if (own[1] !== value) {
      stop(`${setting} in ${file} is not what node read from it.`)
    }
  }
}

function stop(what: string): never {
  throw new Error(
    `${what} Nothing was changed. Set SEED_PASSWORD and SEED_PASSWORD_LENGTH once each, each on ` +
      'its own line, in one env file (.env.local, or .env if there is no .env.local), change a ' +
      'value in place, in an editor, and run the seed again.',
  )
}

/** An error code of a known shape: a system or Node code (ECONNREFUSED, ERR_...), a Postgres SQLSTATE (28P01), or a sign-in code (auth/user-not-found). */
const ERROR_CODE = /^(?:[A-Z][A-Z0-9_]{1,63}|[0-9][0-9A-Z]{4}|[a-z][a-z0-9-]{0,30}\/[a-z0-9-]{1,63})$/

const STANDARD_ERROR_NAMES = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError'])

/** The error's code when it is a string of a known shape, else null. Reads no other field of the error, and never throws. */
function errorCodeToShow(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null
  try {
    const code: unknown = (err as { code?: unknown }).code
    return typeof code === 'string' && ERROR_CODE.test(code) ? code : null
  } catch {
    return null
  }
}

/**
 * The one line the seed's own handler prints when a run fails: the step it was at (plain words of
 * seed.ts's own), then the error's code when it has a known shape, else its name when that is a
 * standard one. Never the error's message, stack or any other field: a library's error can hold a
 * value. It never throws: everything that touches the error (the code, the instanceof test, the
 * name) is inside one try, and anything that throws there leaves the line without a code or name.
 */
export function seedFailureLine(step: string, err: unknown): string {
  let shown = ''
  try {
    const code = errorCodeToShow(err)
    if (code !== null) {
      shown = ` (error code ${code})`
    } else if (err instanceof Error) {
      const name: unknown = err.name
      if (typeof name === 'string' && STANDARD_ERROR_NAMES.has(name)) shown = ` (${name})`
    }
  } catch {
    // an error that cannot be looked at (a revoked Proxy, a trap that throws) shows no code or name
    shown = ''
  }
  return `seed failed while ${step}${shown}. The error's own text is not shown, since it could hold a value.`
}

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function orList(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} nor ${names[names.length - 1]}`
}

function andList(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}
