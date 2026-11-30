import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { CollectorError } from './outbox.js';

export const FOLDER_LOCK_NAME = 'collector.lock';
const TAKEOVER_NAME = 'collector.lock.takeover';
const CONTENT = /^([1-9][0-9]*) ([0-9a-f]{24})\n$/;
const WHERE = 'See "If something went wrong" in the collector README.';

export interface FolderLock {
  /** Lets go of this copy's own lock, and only while the file still holds this copy's own process id and token. */
  release(): void;
}

/** The tokens of the locks the program holds in THIS process. A lock naming this process with any other token is a leftover. */
const heldTokens = new Set<string>();

function codeOf(e: unknown): string {
  const c = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof c === 'string' ? c : 'error';
}

/**
 * True when a process with this id is running (one we may not signal still counts as running). The signal is 0: nothing is sent to
 * the process and nothing runs in it; the call only asks whether it is there.
 */
function isAlive(id: number): boolean {
  try {
    process.kill(id, 0);
    return true;
  } catch (e) {
    return codeOf(e) === 'EPERM';
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return undefined;
    throw e;
  }
}

/** A starter makes the takeover file and then writes it, so a file that looks empty may be one being written: it is looked at a few times, with a short wait between, before it is judged. */
const TAKEOVER_LOOKS = 4;
const TAKEOVER_WAIT_MS = 50;

/** Waits by looking at the clock: this runs only when a takeover file looks empty, a few times at most, and not once on a normal start. */
function pause(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // wait
  }
}

/** What the takeover file holds: the text of a lock (its match), 'gone' when it is not there any more, or 'unclear' when it is empty, cannot be read or holds anything else, however long it is looked at. */
function lookAtTakeover(path: string): RegExpExecArray | 'gone' | 'unclear' {
  for (let look = 0; look < TAKEOVER_LOOKS; look++) {
    let text: string | undefined;
    try {
      text = readText(path);
    } catch {
      text = ''; // cannot be read
    }
    if (text === undefined) return 'gone';
    const m = CONTENT.exec(text);
    if (m !== null) return m;
    if (look + 1 < TAKEOVER_LOOKS) pause(TAKEOVER_WAIT_MS);
  }
  return 'unclear';
}

function dropFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/** Makes `path` with exactly `text`, and fails with EEXIST when the name is taken. */
function makeNew(path: string, text: string): void {
  const fd = openSync(path, 'wx');
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

function refuse(message: string): CollectorError {
  return new CollectorError(`${message} ${WHERE}`);
}

/**
 * Takes the data folder's lock: the file `collector.lock`, holding this process's id and a token only this copy knows, made with an
 * exclusive create, so of two starters at once only one can make it. A second copy on the same folder is refused and changes nothing
 * (the folder may be made, for the lock). A lock whose process is gone (a copy that was killed) is replaced, with one line to `say`.
 *
 * A lock is replaced under a second exclusive file, `collector.lock.takeover`, held only while it happens: the starter reads the lock
 * again under it, and goes on only if it is still the one it judged to be left over. Without that, two starters could each judge the
 * same left-over lock, one replace it, and the other then remove the first one's new lock.
 *
 * The refusal names a process id, never a path. The id of a running process is all a lock can tell: after the PC restarts it may belong
 * to some other program, so the message says to stop nothing on that account.
 */
export function takeFolderLock(dir: string, say: (line: string) => void): FolderLock {
  try {
    return take(dir, say);
  } catch (e) {
    if (e instanceof CollectorError) throw e;
    throw refuse(`The data folder cannot be locked (${codeOf(e)}); check the folder set by SIM_COLLECTOR_DATA.`);
  }
}

function take(dir: string, say: (line: string) => void): FolderLock {
  mkdirSync(dir, { recursive: true });
  const token = randomBytes(12).toString('hex');
  const mine = `${process.pid} ${token}\n`;
  const path = join(dir, FOLDER_LOCK_NAME);
  const held: FolderLock = {
    release() {
      heldTokens.delete(token);
      try {
        if (readText(path) === mine) unlinkSync(path);
      } catch {
        // gone already, or not readable: nothing of another copy's is removed
      }
    },
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      makeNew(path, mine);
      heldTokens.add(token);
      return held;
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e;
    }
    const seen = readText(path);
    if (seen === undefined) continue; // let go of just now: start again
    const m = CONTENT.exec(seen);
    if (m === null) throw refuse('collector.lock is not a lock this program wrote. If no copy of the program is running, move that file out of the data folder and start again.');
    const holder = Number(m[1]);
    const leftover = holder === process.pid && !heldTokens.has(m[2] as string);
    if (!leftover && isAlive(holder)) {
      throw refuse(
        `Another copy of this program (process ${holder}) holds this data folder, so this one did not start and changed nothing. Close the other copy, or give this one its own folder with SIM_COLLECTOR_DATA. If the PC was restarted, ${holder} may be another program: stop nothing, make sure no copy of this program is running, move collector.lock out of the data folder and start again.`,
      );
    }
    // The holder is gone. Replace the lock, under the takeover file.
    const takeover = join(dir, TAKEOVER_NAME);
    try {
      makeNew(takeover, mine);
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e;
      const other = lookAtTakeover(takeover);
      if (other === 'unclear') {
        throw refuse('collector.lock.takeover is empty, cannot be read, or is not text this program wrote: a copy was probably killed while it replaced a lock. If no copy of the program is running, move that file out of the data folder and start again.');
      }
      if (other !== 'gone' && Number(other[1]) !== process.pid && !isAlive(Number(other[1]))) {
        throw refuse('collector.lock.takeover was left by a copy that was killed while it replaced a lock. If no copy of the program is running, move that file out of the data folder and start again.');
      }
      continue; // another starter is replacing it right now: look again
    }
    let replaced = false;
    try {
      if (readText(path) === seen) {
        // renamed over the lock, so that there is no moment with no file
        const next = join(dir, `${FOLDER_LOCK_NAME}.new-${token}`);
        makeNew(next, mine);
        renameSync(next, path);
        replaced = true;
      }
    } finally {
      if (readText(takeover) === mine) dropFile(takeover);
    }
    if (replaced) {
      heldTokens.add(token);
      say(
        leftover
          ? "sim collector: the data folder's lock named this very process and no copy here holds it: a leftover of an earlier run; its lock was replaced"
          : `sim collector: the copy that held this data folder (process ${holder}) is gone; its lock was replaced`,
      );
      return held;
    }
  }
  throw refuse('Another copy of this program is starting on this data folder (the SIM_COLLECTOR_DATA setting); try again in a moment.');
}
