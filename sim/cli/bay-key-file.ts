// The bay's key, kept in one file in the Windows user's own profile. Only the set-up command (bay-key.ts) writes it; the bay program only reads it.
// The key is made here from 32 random bytes and is never shown, never put in an argument, an environment variable or the data folder.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { CollectorError } from '../collector/src/outbox.js';

export type Env = Record<string, string | undefined>;

/** The shape of a key this program can send (the same as the bay program's own check). */
export const KEY_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

/** A refusal whose text is safe to print: it holds nothing from the file and no key. */
export class KeyFileError extends CollectorError {}

/**
 * Where the key file is. `SIM_BAY_KEY_FILE` names it (for tests: a test sets it on the child process it starts, never on the PC).
 * Otherwise it is `AtlasSimBay\bay-key` under the user's own local application folder (`LOCALAPPDATA`): inside the Windows user's profile,
 * outside the data folder and outside the repository copy. undefined when neither is known (a program started with a hand-made environment).
 */
export function keyFilePath(env: Env): string | undefined {
  if (env.SIM_BAY_KEY_FILE !== undefined && env.SIM_BAY_KEY_FILE !== '') return env.SIM_BAY_KEY_FILE;
  if (env.LOCALAPPDATA !== undefined && env.LOCALAPPDATA !== '') return join(env.LOCALAPPDATA, 'AtlasSimBay', 'bay-key');
  return undefined;
}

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

/**
 * Reads the key from the file. Returns undefined when the file does not exist. A file that is empty or not a key is a KeyFileError whose
 * text holds nothing of the file.
 */
export function readKeyFile(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  let text: string;
  try {
    if (!statSync(path).isFile()) throw new Error('not a file');
    text = readFileSync(path, 'utf8');
  } catch {
    throw new KeyFileError('the bay key file could not be read: run npm run sim:bay-key again on this PC');
  }
  const key = text.trim();
  if (key === '') throw new KeyFileError('the bay key file is empty: run npm run sim:bay-key again on this PC');
  if (!KEY_SHAPE.test(key)) throw new KeyFileError('the bay key file is not a key this program can send (16 to 128 characters: letters, digits, - and _): run npm run sim:bay-key again on this PC');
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
