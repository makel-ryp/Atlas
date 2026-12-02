// The bay's key, kept in one file in the Windows user's own profile. Only the set-up command (bay-key.ts) writes it; the bay program only reads it.
// The key is made here from 32 random bytes and is never shown, never put in an argument, an environment variable or the data folder.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { KeyFileError, keyFilePath, type Env } from './bay-key-read.js';

export { KEY_SHAPE, KeyFileError, keyFilePath, readKeyFile, type Env } from './bay-key-read.js';

export function fingerprintOfKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** The first 8 hex characters of the fingerprint. */
export function checkValueOf(key: string): string {
  return fingerprintOfKey(key).slice(0, 8);
}

/** 32 random bytes as base64url (43 characters), made again until it begins with a letter or a digit, as the server's own keys do. */
export function makeKeyText(): string {
  let key = randomBytes(32).toString('base64url');
  while (!/^[A-Za-z0-9]/.test(key)) key = randomBytes(32).toString('base64url');
  return key;
}

/** The Windows system tools by their own path (a shell with Unix tools on its PATH has another whoami), from the system folder the environment names. */
function systemTool(name: string): string {
  const root = process.env.SystemRoot ?? process.env.windir;
  return root === undefined || root === '' ? name : join(root, 'System32', name);
}

/** On Windows: only this user, the administrators and SYSTEM may read or change the file. Throws when that cannot be done. */
function lockDown(file: string): void {
  if (process.platform !== 'win32') return; // elsewhere the file's mode (0600) does it
  const who = spawnSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(((who.stdout as string | null) ?? '').trim())?.[1];
  if (who.status !== 0 || sid === undefined) throw new KeyFileError('could not tell which Windows user this is, so the key file was not made');
  const r = spawnSync(systemTool('icacls.exe'), [file, '/inheritance:r', '/grant:r', `*${sid}:(F)`, '*S-1-5-32-544:(F)', '*S-1-5-18:(F)'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  if (r.status !== 0) throw new KeyFileError('could not restrict the key file to this user, the administrators and SYSTEM, so it was not made');
}

/**
 * Writes the key to `path`, replacing a file that is there. The file is made empty and locked down before the key goes into it, and
 * put in place by a rename, so a key is never in a file others can read and never half written. Returns whether a file was replaced.
 */
export function writeKeyFile(path: string, key: string): { replaced: boolean } {
  const replaced = existsSync(path);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.new-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, '', { flag: 'wx', mode: 0o600 });
    lockDown(tmp);
    writeFileSync(tmp, `${key}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // not there
    }
    if (e instanceof KeyFileError) throw e;
    throw new KeyFileError('the key file could not be written');
  }
  return { replaced };
}

/** Removes the file. Returns false when there was none. */
export function removeKeyFile(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    unlinkSync(path);
  } catch {
    throw new KeyFileError('the key file could not be removed');
  }
  return true;
}
