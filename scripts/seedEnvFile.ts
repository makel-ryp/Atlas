/**
 * A look at the env files the seed is started with, before it reads any setting or opens any
 * connection. Node's env-file reader (--env-file) needs plain UTF-8 text. A file with a byte-order
 * mark at its start, or with NUL bytes anywhere, is not that, and node does not say so: a setting
 * on a line it cannot read never arrives, and an older setting of the same name, higher in the
 * file, is used in its place. The case that matters: Windows PowerShell's > and >> write UTF-16, so
 * a new SEED_PASSWORD appended below an older one is not read, and when the two are equally long
 * the run looks like a success while the accounts keep the older password.
 *
 * What this cannot see: an env file of another name given in the command, a seed started from
 * another folder, and a wrong encoding with neither a mark nor a NUL byte. It reads the bytes of
 * the file to look at them and puts none of them in a message.
 *
 * Kept apart from seedPassword.ts, which must reach for nothing outside what it is handed. Tested
 * without running the seed:  npm run test:seed
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type EnvFileTrouble = 'byte-order-mark' | 'nul-byte'

/** Which trouble the bytes show, or null when they are plain UTF-8 text as node's env-file reader needs it. Never returns any of the content. */
export function envFileTrouble(bytes: Uint8Array): EnvFileTrouble | null {
  const [a, b, c] = bytes
  const utf8Mark = a === 0xef && b === 0xbb && c === 0xbf
  const utf16Mark = (a === 0xff && b === 0xfe) || (a === 0xfe && b === 0xff)
  if (utf8Mark || utf16Mark) return 'byte-order-mark'
  if (bytes.includes(0)) return 'nul-byte'
  return null
}

/**
 * Looks at each of the named files that exists in the folder, in order, and throws on the first one
 * in trouble, with a plain message that holds the file's name and no byte of its content. A file
 * that is not there is not trouble (node says so itself when the file it is asked for is missing).
 */
export function checkEnvFiles(folder: string, names: string[]): void {
  for (const name of names) {
    let bytes: Uint8Array
    try {
      bytes = readFileSync(join(folder, name))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw err
    }
    if (envFileTrouble(bytes) === null) continue
    throw new Error(
      `${name} is not saved as plain UTF-8 text: it has a byte-order mark or bytes of another ` +
        "encoding, as Windows PowerShell's > and >> write. Node does not read such lines, so a " +
        'setting written there never arrives, and an older one can be used in its place. Save the ' +
        'file as UTF-8 without a byte-order mark, in an editor, and run the seed again. Nothing ' +
        'was changed.',
    )
  }
}
