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

/**
 * A starter makes the takeover file (or a new lock) and then writes it, so a file that looks empty may be one being written: it is looked at 21 times, 100 ms apart (2 seconds
 * in all), before it is judged abandoned. Why 2 seconds: the write follows the create at once, but on a slow disk, a network folder or one a virus scanner is
 * reading it can take a few hundred milliseconds (a delay of 300 ms was seen to be longer than the 150 ms this used to wait); a copy that really was killed at that
 * moment leaves the file empty for good, and costs the person who meets it 2 seconds before the plain message.
 */
const TAKEOVER_LOOKS = 21;
const TAKEOVER_WAIT_MS = 100;
/** The most times a start goes round: a lock that was just let go, another starter replacing a lock, or a file another starter holds or is removing (see OtherStarterAtWork). */
const MOST_ATTEMPTS = 8;
/** The wait before another try when a file was held or being removed by another starter. */
const BUSY_WAIT_MS = 25;
/** How many times a removal of this copy's own file (its lock, its takeover file) is tried when another starter holds the file at that moment. */
const DROP_TRIES = 5;

/** Waits by looking at the clock: this runs only when a file of the lock looks empty or another starter is at work on one, a few times at most, and not once on a normal start. */
function pause(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // wait
  }
}

/**
 * THE RULE for every call on the lock file and the takeover file (read, exclusive create, rename, remove): EPERM or EBUSY is another
 * starter at work, not a fault of the folder. On Windows a call answers so while another process holds the file open in a way that
 * does not allow it (a read, a rename), and also while another process is in the middle of removing that very name (an exclusive
 * create of a name being deleted answers EPERM). Such a call is looked at again after a short pause, within the tries of the start;
 * when they run out the start is told to try again in a moment. Whether the folder itself can be written is then asked once, with a
 * file of a name no other starter uses (see canWriteIn): only a folder that cannot be written is told to check SIM_COLLECTOR_DATA.
 */
function isBusy(e: unknown): boolean {
  const c = codeOf(e);
  return c === 'EPERM' || c === 'EBUSY';
}

/** Thrown by a call on the lock file or the takeover file that EPERM or EBUSY refused (THE RULE above): the start tries again, and after a few tries says to try again in a moment. */
class OtherStarterAtWork extends Error {}

/** Runs one call on the lock file or the takeover file; EPERM or EBUSY becomes OtherStarterAtWork, any other error is passed on. */
function atWork<T>(call: () => T): T {
  try {
    return call();
  } catch (e) {
    if (isBusy(e)) throw new OtherStarterAtWork();
    throw e;
  }
}

/**
 * What the takeover file holds: the text of a lock (its match), 'gone' when it is not there any more, 'busy' when another starter holds it so that it cannot be read
 * on the last look, or 'unclear' when it is empty, cannot be read for any other reason or holds anything else, however long it is looked at.
 */
function lookAtTakeover(path: string): RegExpExecArray | 'gone' | 'busy' | 'unclear' {
  let lastWasBusy = false;
  for (let look = 0; look < TAKEOVER_LOOKS; look++) {
    let text: string | undefined;
    lastWasBusy = false;
    try {
      text = readText(path);
    } catch (e) {
      lastWasBusy = isBusy(e);
      text = ''; // cannot be read
    }
    if (text === undefined) return 'gone';
    const m = CONTENT.exec(text);
    if (m !== null) return m;
    if (look + 1 < TAKEOVER_LOOKS) pause(TAKEOVER_WAIT_MS);
  }
  return lastWasBusy ? 'busy' : 'unclear';
}

/**
 * What the lock holds: the text of a lock (its match), 'gone' when it is not there any more, or 'unclear' when it holds text that is
 * not a lock's. A starter makes a new lock and writes it at once, so an empty lock may be one being written: like the takeover file it
 * is looked at TAKEOVER_LOOKS times, TAKEOVER_WAIT_MS apart, before it is called 'unclear' (a copy killed between making and writing
 * it leaves it empty for good). Text that is there and is not a lock's is 'unclear' at once: a starter writes its whole text in one
 * write. A read that EPERM or EBUSY refuses is another starter at work (THE RULE); any other error is passed on.
 */
function lookAtLock(path: string): RegExpExecArray | 'gone' | 'unclear' {
  for (let look = 0; look < TAKEOVER_LOOKS; look++) {
    const text = atWork(() => readText(path));
    if (text === undefined) return 'gone';
    const m = CONTENT.exec(text);
    if (m !== null) return m;
    if (text !== '') return 'unclear';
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

/**
 * Removes `path` when it still holds exactly `text` (this copy's own). A read or a removal that EPERM or EBUSY refuses (another starter
 * holds the file at that moment) is tried again, DROP_TRIES times in all. A file still held after them, or one that cannot be removed
 * for another reason, is left as it is: a lock then names this process, and once it has ended the next start replaces it with one
 * line; a takeover file then names a process that has ended, and the next start that meets it is told to move it out.
 */
function dropIfMine(path: string, text: string): void {
  for (let i = 0; i < DROP_TRIES; i++) {
    try {
      if (readText(path) === text) unlinkSync(path);
      return;
    } catch (e) {
      if (!isBusy(e)) return;
      pause(BUSY_WAIT_MS);
    }
  }
}

/**
 * Whether a new file can be made in the folder: one of a name only this start uses, made and removed at once. Asked only when the
 * tries of a start have run out. Undefined when it can; otherwise the code of the error. Such a name cannot be held or being removed
 * by another starter, so EPERM here is the folder itself (Windows answers EPERM for a folder this user may not write in).
 */
function canWriteIn(dir: string, token: string): string | undefined {
  const probe = join(dir, `${FOLDER_LOCK_NAME}.probe-${token}`);
  try {
    closeSync(openSync(probe, 'wx'));
  } catch (e) {
    return codeOf(e);
  }
  for (let i = 0; i < DROP_TRIES; i++) {
    try {
      unlinkSync(probe);
      return undefined;
    } catch (e) {
      if (!isBusy(e)) return undefined;
      pause(BUSY_WAIT_MS);
    }
  }
  return undefined;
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
      // only while it still holds this copy's own text: nothing of another copy's is removed (THE RULE: a removal held off is tried again)
      dropIfMine(path, mine);
    },
  };
  for (let attempt = 0; attempt < MOST_ATTEMPTS; attempt++) {
    try {
      try {
        atWork(() => makeNew(path, mine));
        heldTokens.add(token);
        return held;
      } catch (e) {
        if (codeOf(e) !== 'EEXIST') throw e;
      }
      const looked = lookAtLock(path);
      if (looked === 'gone') continue; // let go of just now: start again
      if (looked === 'unclear') throw refuse('collector.lock is not a lock this program wrote. If no copy of the program is running, move that file out of the data folder and start again.');
      const m = looked;
      const seen = m[0];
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
        atWork(() => makeNew(takeover, mine));
      } catch (e) {
        if (codeOf(e) !== 'EEXIST') throw e;
        const other = lookAtTakeover(takeover);
        if (other === 'busy') throw new OtherStarterAtWork();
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
        if (atWork(() => readText(path)) === seen) {
          // renamed over the lock, so that there is no moment with no file
          const next = join(dir, `${FOLDER_LOCK_NAME}.new-${token}`);
          // a name only this start uses: an error here is the folder's, not another starter's
          makeNew(next, mine);
          try {
            // Windows refuses the rename while another starter has the lock open to read it (THE RULE)
            atWork(() => renameSync(next, path));
          } catch (e) {
            dropFile(next);
            throw e;
          }
          replaced = true;
        }
      } finally {
        dropIfMine(takeover, mine);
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
    } catch (e) {
      if (!(e instanceof OtherStarterAtWork)) throw e;
      // another starter holds or is removing a file of the lock at this moment (EPERM or EBUSY): wait a little, a little differently for each process, and look again
      pause(BUSY_WAIT_MS + (process.pid % 7) * 7);
    }
  }
  // The tries ran out. A folder that cannot be written answers EPERM too: only then is the folder to be checked.
  const cannot = canWriteIn(dir, token);
  if (cannot !== undefined) throw refuse(`The data folder cannot be locked (${cannot}); check the folder set by SIM_COLLECTOR_DATA.`);
  throw refuse('Another copy of this program is starting on this data folder (the SIM_COLLECTOR_DATA setting); try again in a moment.');
}
