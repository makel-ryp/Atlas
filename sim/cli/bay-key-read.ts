// Reading the bay's key file: the one place the bay program and sim:scores take the key from. It only reads; nothing here writes a file, starts a program or sends anything.
// The file is made by the set-up command (bay-key-file.ts), never by the bay program.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CollectorError } from '../collector/src/outbox.js';

export type Env = Record<string, string | undefined>;

/** The shape of a key this program can send (the same as the bay program's own check). */
export const KEY_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The one line every program on the bay PC gives when SIM_BAY_KEY is set in its environment: the bay program and sim:scores read the key only
 * from the key file, and refuse the environment. (The bay program's own check, in collector/src/program.ts, carries the same text, word for
 * word, because its imports are pinned; a test says they are one.)
 */
export const KEY_IN_ENVIRONMENT_LINE =
  'SIM_BAY_KEY is set in the environment, and this program no longer takes a key from there. Remove SIM_BAY_KEY from the environment (a key left there should be withdrawn by the owner), then start again: the key is read from the file that npm run sim:bay-key made.';

/** A refusal whose text is safe to print: it holds nothing from the file and no key. */
export class KeyFileError extends CollectorError {}

/** Refuses an environment that holds SIM_BAY_KEY (anything but an empty text). The line holds nothing of the value. */
export function refuseKeyInEnvironment(env: Env): void {
  if (env.SIM_BAY_KEY !== undefined && env.SIM_BAY_KEY !== '') throw new KeyFileError(KEY_IN_ENVIRONMENT_LINE);
}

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
