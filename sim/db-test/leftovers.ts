// What a run that was stopped from outside leaves behind, seen and removed by hand.
//
// A run ends and removes the database it started; one that is stopped from outside (a closed window, a crash, a forced end of its
// process) cannot, and its folder stays. Nothing ever cleans those up by itself. This module lists them, and removes ONE folder
// the developer names, and only when no process holds it. It never ends a process, never takes a pattern, a list or an age.
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { PREFIX, listProcesses, norm, type Proc } from './helper.js';

export interface Leftover {
  path: string;
  /**
   * Time since the folder's own last change: since an entry was last made or removed at its top level. A write to a file that is
   * there, or anything below its subfolders, does not move it. For a folder of this tool that is about when its run started its
   * database (the run makes `pw`, `data` and then `pg.log` at the top level), or later if the run was stopped while it removed the
   * folder. It is shown to help a person choose; nothing is removed by age.
   */
  ageMs: number;
  /** Whether any process other than this command and the programs that started it names the folder on its command line. */
  held: boolean;
}

export interface Options {
  /** Default the OS temp folder. */
  tmp?: string;
  /** Default Date.now. */
  now?: () => number;
  /** Default: the machine's processes. */
  processes?: () => Proc[];
}

/** This process and every process above it: the command that started it (npm, tsx) names its arguments, which is not a holder. */
function ownLine(procs: Proc[]): Set<number> {
  const mine = new Set<number>([process.pid]);
  for (let again = true; again;) {
    again = false;
    for (const p of procs) if (mine.has(p.pid) && !mine.has(p.ppid) && p.ppid > 0) { mine.add(p.ppid); again = true; }
  }
  return mine;
}

function holders(folder: string, procs: Proc[]): Proc[] {
  const own = ownLine(procs);
  const f = norm(folder);
  return procs.filter((p) => !own.has(p.pid) && norm(p.cmd).includes(f));
}

const isOurName = (name: string): boolean => name.startsWith(PREFIX);

export function listLeftovers(o: Options = {}): Leftover[] {
  const tmp = o.tmp ?? tmpdir();
  const now = (o.now ?? Date.now)();
  const procs = (o.processes ?? listProcesses)();
  const out: Leftover[] = [];
  for (const e of readdirSync(tmp, { withFileTypes: true })) {
    if (!e.isDirectory() || !isOurName(e.name)) continue;
    const path = join(tmp, e.name);
    out.push({ path, ageMs: Math.max(0, now - lstatSync(path).mtimeMs), held: holders(path, procs).length > 0 });
  }
  return out;
}

/**
 * Removes the one folder named. Refuses (throws) when it is not a plain folder of this tool directly in the temp folder, or when
 * a process holds it. It ends no process.
 */
export function removeLeftover(folder: string, o: Options = {}): void {
  const tmp = resolve(o.tmp ?? tmpdir());
  if (typeof folder !== 'string' || folder.trim() === '' || /[*?\n\r,;|<>"]/.test(folder)) throw new Error('name one folder exactly: no pattern, no list');
  if (!isAbsolute(folder)) throw new Error('name the folder by its whole path, as the list prints it');
  const path = resolve(folder);
  if (norm(dirname(path)) !== norm(tmp) || !isOurName(basename(path)) || basename(path) === PREFIX) throw new Error('not a test-database folder of this tool directly in the temp folder');
  let st;
  try { st = lstatSync(path); } catch { throw new Error('there is no such folder'); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('not a plain folder (a link is never followed or removed)');
  const held = holders(path, (o.processes ?? listProcesses)());
  if (held.length > 0) throw new Error(`held by a process (${held.length}): end it yourself first if you mean to; this command ends nothing`);
  rmSync(path, { recursive: true, force: false, maxRetries: 10, retryDelay: 200 });
}

export function formatAge(ms: number): string {
  const min = Math.floor(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}
