// A real Postgres for the tests, on loopback, in a folder under the OS temp folder.
//
// The package only supplies the Postgres programs. It is stopped the way Postgres is meant to be
// stopped (pg_ctl stop -m fast -w), never by the package's own forced stop, which on Windows leaves
// worker processes alive. After every stop the helper checks the port is closed and that none of
// our processes is left, and it fails if one is.
//
// "Ours" is told apart by the data folder, or by the path of the programs inside this package
// (a worker that outlives its postmaster carries no data folder). Any other Postgres on the
// machine is never listed, stopped or connected to.
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PREFIX = 'sim-pg-test-';
const WIN = process.platform === 'win32';
const exe = (n: string): string => (WIN ? `${n}.exe` : n);
const here = dirname(fileURLToPath(import.meta.url));
const PASSWORD = 'sim-test-only';
const USER = 'sim';

function binDir(): string {
  const base = join(here, 'node_modules', '@embedded-postgres');
  if (!existsSync(base)) throw new Error('the database tests need an install: npm --prefix sim/db-test ci');
  const names = readdirSync(base);
  for (const n of names) {
    const d = join(base, n, 'native', 'bin');
    if (existsSync(join(d, exe('pg_ctl')))) return d;
  }
  throw new Error('no Postgres programs found under sim/db-test/node_modules/@embedded-postgres');
}

function norm(s: string): string {
  return s.replace(/\\/g, '/').toLowerCase();
}

type Proc = { pid: number; ppid: number; cmd: string };

function listProcesses(): Proc[] {
  const out: Proc[] = [];
  if (WIN) {
    const script = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)" }';
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error('could not list processes');
    for (const line of r.stdout.split(/\r?\n/)) {
      const [pid, ppid, ...rest] = line.split('\t');
      if (pid && /^\d+$/.test(pid)) out.push({ pid: Number(pid), ppid: Number(ppid), cmd: rest.join('\t') });
    }
  } else {
    const r = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error('could not list processes');
    for (const line of r.stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! });
    }
  }
  return out;
}

/** The program a command line starts: its first word, which may be quoted. */
function programOf(cmd: string): string {
  const c = cmd.trim();
  if (c.startsWith('"')) return c.slice(1, Math.max(1, c.indexOf('"', 1)));
  return c.split(/\s/)[0] ?? '';
}

/** A program of the Postgres that this package supplies (postgres, pg_ctl, initdb...): never any other process that happens to name a folder. */
function isOurPostgres(p: Proc): boolean {
  return norm(programOf(p.cmd)).startsWith(norm(binDir()) + '/');
}

/** Our processes: the listing's own helper process is never ours. With a folder, only programs of our Postgres that name it. */
function ours(procs: Proc[], folder?: string): Proc[] {
  const bin = norm(binDir());
  const dir = folder ? norm(folder) : undefined;
  const alive = new Set(procs.map((p) => p.pid));
  return procs.filter((p) => {
    if (p.pid === process.pid) return false;
    const c = norm(p.cmd);
    if (dir !== undefined) return (c.includes(dir) && isOurPostgres(p)) || (c.includes(bin) && (!alive.has(p.ppid) || p.ppid === 1));
    return c.includes(bin);
  });
}

/**
 * Whether the database of a data folder is running: the process id on the first line of its postmaster.pid is a process of
 * our Postgres whose command line names that folder. A pid that runs nothing, or runs something else, is not a database.
 */
function isRunning(folder: string, procs: Proc[]): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(join(folder, 'data', 'postmaster.pid'), 'utf8').split('\n')[0]);
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  const p = procs.find((q) => q.pid === pid);
  return p !== undefined && isOurPostgres(p) && norm(p.cmd).includes(norm(join(folder, 'data')));
}

function endProcess(pid: number): void {
  try {
    if (WIN) spawnSync('taskkill', ['/pid', String(pid), '/f'], { timeout: 30_000 });
    else process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

// No pipes: a started Postgres would inherit them and keep them open after pg_ctl has returned.
function run(program: string, args: string[], timeoutMs: number): Promise<{ code: number | null }> {
  return new Promise((ok) => {
    const c = spawn(join(binDir(), exe(program)), args, { windowsHide: true, stdio: 'ignore' });
    const t = setTimeout(() => { c.kill(); }, timeoutMs);
    c.on('exit', (code) => { clearTimeout(t); ok({ code }); });
    c.on('error', () => { clearTimeout(t); ok({ code: null }); });
  });
}

export function portOpen(port: number): Promise<boolean> {
  return new Promise((ok) => {
    const c = net.connect({ host: '127.0.0.1', port });
    c.once('connect', () => { c.destroy(); ok(true); });
    c.once('error', () => ok(false));
  });
}

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = net.createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => ok(port));
    });
  });
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function ctlStop(dataDir: string): Promise<void> {
  if (!existsSync(join(dataDir, 'postmaster.pid'))) return;
  await run('pg_ctl', ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '30'], 60_000);
}

/** A database that is running and was started less than this long ago is left alone by the sweep. */
export const LIVE_GRACE_MS = 15 * 60_000;

export interface SweepOptions {
  /**
   * The data folders the sweep may stop and remove, and no others. Given, the sweep looks at these folders only (each must be
   * a folder of ours: its name begins with PREFIX and it lies in the OS temp folder). Left out, it looks at every folder of
   * ours, which only the start of a test database does, always with the grace below.
   */
  folders?: string[];
  /** Default LIVE_GRACE_MS. A killed run's database is swept only when it is older than this; 0 takes any age. */
  minAgeMs?: number;
  /** Default Date.now. A test moves the clock to see an old database. */
  now?: () => number;
  /** Where the one line about databases left alone goes. Default console.log. */
  log?: (line: string) => void;
}

/** When the database of a data folder was started: the postmaster's own start time, else the age of its pid file or folder. */
function startedAt(folder: string): number {
  const pidFile = join(folder, 'data', 'postmaster.pid');
  try {
    const startSeconds = Number(readFileSync(pidFile, 'utf8').split('\n')[2]);
    if (Number.isFinite(startSeconds) && startSeconds > 0) return startSeconds * 1000;
    return statSync(pidFile).mtimeMs;
  } catch {
    return statSync(folder).birthtimeMs;
  }
}

/**
 * Stops every data folder with our prefix left by a killed run, and removes it. Returns how many it removed.
 * A folder whose database is running (the process id in its postmaster.pid is a process of our Postgres that names the folder) and was started less than
 * fifteen minutes ago is left alone, because it may be a run of another checkout that is still going; one line says so.
 */
export async function sweep(o: SweepOptions = {}): Promise<number> {
  const minAge = o.minAgeMs ?? LIVE_GRACE_MS;
  const now = o.now ?? Date.now;
  const log = o.log ?? ((l: string) => console.log(l));
  const tmp = tmpdir();
  const all = o.folders === undefined ? readdirSync(tmp).filter((n) => n.startsWith(PREFIX)).map((n) => join(tmp, n)) : o.folders.map((f) => resolve(f)).filter((f) => dirname(f) === resolve(tmp) && basename(f).startsWith(PREFIX) && existsSync(f));
  const folders: string[] = [];
  let kept = 0;
  const procs = listProcesses();
  for (const f of all) {
    const running = isRunning(f, procs);
    if (running && now() - startedAt(f) < minAge) kept++;
    else folders.push(f);
  }
  if (kept > 0) log(`sweep: left ${kept} running test database${kept === 1 ? '' : 's'} alone (started less than fifteen minutes ago, so it may be another checkout's run)`);
  for (const f of folders) {
    await ctlStop(join(f, 'data'));
    for (const p of ours(listProcesses(), f)) endProcess(p.pid);
    await pause(300);
    rmSync(f, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
    if (existsSync(f)) throw new Error('the sweep could not remove a data folder of ours');
  }
  // A worker whose postmaster is gone and whose folder is already removed is still ours.
  const orphan = (p: Proc, alive: Set<number>): boolean => !alive.has(p.ppid) || p.ppid === 1;
  const alive0 = new Set(listProcesses().map((q) => q.pid));
  for (const p of ours(listProcesses()).filter((q) => orphan(q, alive0))) endProcess(p.pid);
  const after = listProcesses();
  const alive1 = new Set(after.map((q) => q.pid));
  // what counts as left: orphans of ours, and anything of ours that names a folder just swept (a live database that was kept is not left)
  const left = ours(after).filter((p) => orphan(p, alive1) || folders.some((f) => norm(p.cmd).includes(norm(f))));
  if (left.length > 0 && folders.length > 0) throw new Error(`the sweep left ${left.length} process(es) of ours`);
  return folders.length;
}

export type TestDb = {
  port: number;
  user: string;
  password: string;
  database: string;
  dir: string;
  pid: number;
  startMs: number;
  /** Stops it, checks nothing of ours is left, removes the folder. Throws if anything was left. */
  stop(): Promise<{ stopMs: number }>;
};

export async function startTestDb(): Promise<TestDb> {
  const swept = await sweep();
  if (swept > 0) console.log(`sweep: cleaned ${swept} data folder(s) left by a killed run`);
  const t0 = Date.now();
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  const dataDir = join(dir, 'data');
  const pw = join(dir, 'pw');
  writeFileSync(pw, PASSWORD + '\n');
  const port = await freePort();
  const init = await run('initdb', ['-D', dataDir, '-U', USER, '-A', 'scram-sha-256', `--pwfile=${pw}`, '-E', 'UTF8', '--no-locale'], 120_000);
  if (init.code !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error('initdb failed');
  }
  const start = await run('pg_ctl', ['start', '-D', dataDir, '-w', '-t', '60', '-l', join(dir, 'pg.log'), '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c fsync=off`], 90_000);
  if (start.code !== 0) {
    await ctlStop(dataDir);
    for (const p of ours(listProcesses(), dir)) endProcess(p.pid);
    await pause(300);
    rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
    throw new Error('pg_ctl start failed');
  }
  const pid = Number(readFileSync(join(dataDir, 'postmaster.pid'), 'utf8').split('\n')[0]);
  const startMs = Date.now() - t0;
  let stopped = false;
  return {
    port, user: USER, password: PASSWORD, database: 'postgres', dir, pid, startMs,
    async stop() {
      if (stopped) return { stopMs: 0 };
      stopped = true;
      const t1 = Date.now();
      await ctlStop(dataDir);
      const stopMs = Date.now() - t1;
      const problems: string[] = [];
      let open = true;
      let left: Proc[] = [];
      for (let i = 0; i < 30; i++) {
        open = await portOpen(port);
        left = ours(listProcesses(), dir);
        if (!open && left.length === 0) break;
        await pause(200);
      }
      if (open) problems.push('the port is still open after the stop');
      if (left.length > 0) {
        problems.push(`${left.length} process(es) of ours are still running after the stop`);
        for (const p of left) endProcess(p.pid); // they are ours; end them so the next run starts clean
        await pause(500);
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
      if (existsSync(resolve(dir))) problems.push('the data folder could not be removed');
      if (problems.length > 0) throw new Error(problems.join('; '));
      return { stopMs };
    },
  };
}
