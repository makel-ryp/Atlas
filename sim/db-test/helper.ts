// A real Postgres for the tests, on loopback, in a folder under the OS temp folder.
//
// The package only supplies the Postgres programs. A run starts its own database, stops it the way Postgres is meant to be
// stopped (pg_ctl stop -m fast -w), checks that none of ITS processes is left, and removes ITS folder. Nothing here ever
// ends or removes a database the current run did not start: there is no clean-up of other runs' databases. A run that is
// killed leaves its folder where it is; `leftovers.ts` (run by hand) lists such folders and removes one the developer names.
//
// "Its processes" are told apart by its own data folder and by the process tree under its own postmaster, never by the
// path of the programs alone (another checkout's database runs programs from another path, and a live database of this
// checkout is not ours to touch once another run started it).
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

export function norm(s: string): string {
  return s.replace(/\\/g, '/').toLowerCase();
}

export type Proc = { pid: number; ppid: number; cmd: string };

export function listProcesses(): Proc[] {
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

/**
 * The processes of ONE run's database: those whose command line names its data folder and runs a program of this package
 * (the postmaster, the command wrapper Windows puts around it, pg_ctl, initdb), the root process given, and everything below
 * them in the process tree (workers carry no folder). Never the listing process itself.
 */
function ownedBy(procs: Proc[], dir: string, rootPid?: number): Proc[] {
  const bin = norm(binDir());
  const d = norm(dir);
  const mine = new Set<number>();
  for (const p of procs) {
    if (p.pid === process.pid) continue;
    const c = norm(p.cmd);
    if ((c.includes(d) && c.includes(bin)) || (p.pid === rootPid && (c.includes(bin) || c.includes(d)))) mine.add(p.pid);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) {
      if (p.pid !== process.pid && !mine.has(p.pid) && mine.has(p.ppid)) { mine.add(p.pid); grew = true; }
    }
  }
  return procs.filter((p) => mine.has(p.pid));
}

function endProcess(pid: number): void {
  try {
    if (WIN) spawnSync('taskkill', ['/pid', String(pid), '/f'], { timeout: 30_000, windowsHide: true });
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

// The databases this process started and has not yet stopped. Only these are ever ended by the exit handlers below.
const started = new Map<string, { dir: string; dataDir: string; pid: number }>();
let handlersSet = false;

/** Ends, at once and in order, what this process started and did not stop: used when the run exits, throws or is interrupted. */
function endOwnSync(): void {
  for (const [key, db] of [...started]) {
    started.delete(key);
    try {
      if (existsSync(join(db.dataDir, 'postmaster.pid'))) {
        spawnSync(join(binDir(), exe('pg_ctl')), ['stop', '-D', db.dataDir, '-m', 'fast', '-w', '-t', '20'], { stdio: 'ignore', timeout: 40_000, windowsHide: true });
      }
      for (const p of ownedBy(listProcesses(), db.dir, db.pid)) endProcess(p.pid);
    } catch {
      // the folder is still removed below; a leftover that stays is listed by leftovers.ts
    }
    try { rmSync(db.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left for leftovers.ts */ }
  }
}

function setHandlers(): void {
  if (handlersSet) return;
  handlersSet = true;
  process.on('exit', endOwnSync);
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGBREAK', 149]] as const) {
    try { process.on(sig, () => { endOwnSync(); process.exit(code); }); } catch { /* the platform has no such signal */ }
  }
}

export type TestDb = {
  port: number;
  user: string;
  password: string;
  database: string;
  dir: string;
  pid: number;
  startMs: number;
  /** Stops it, checks nothing of its own is left, removes the folder. Throws if anything was left. */
  stop(): Promise<{ stopMs: number }>;
};

export async function startTestDb(): Promise<TestDb> {
  const t0 = Date.now();
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  const dataDir = join(dir, 'data');
  const key = resolve(dir);
  started.set(key, { dir, dataDir, pid: 0 });
  setHandlers();
  const pw = join(dir, 'pw');
  writeFileSync(pw, PASSWORD + '\n');
  const port = await freePort();
  const init = await run('initdb', ['-D', dataDir, '-U', USER, '-A', 'scram-sha-256', `--pwfile=${pw}`, '-E', 'UTF8', '--no-locale'], 120_000);
  if (init.code !== 0) {
    started.delete(key);
    rmSync(dir, { recursive: true, force: true });
    throw new Error('initdb failed');
  }
  const start = await run('pg_ctl', ['start', '-D', dataDir, '-w', '-t', '60', '-l', join(dir, 'pg.log'), '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c fsync=off`], 90_000);
  if (start.code !== 0) {
    await ctlStop(dataDir);
    for (const p of ownedBy(listProcesses(), dir)) endProcess(p.pid);
    await pause(300);
    started.delete(key);
    rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
    throw new Error('pg_ctl start failed');
  }
  const pid = Number(readFileSync(join(dataDir, 'postmaster.pid'), 'utf8').split('\n')[0]);
  started.set(key, { dir, dataDir, pid });
  const startMs = Date.now() - t0;
  let stopped = false;
  return {
    port, user: USER, password: PASSWORD, database: 'postgres', dir, pid, startMs,
    async stop() {
      if (stopped) return { stopMs: 0 };
      stopped = true;
      const t1 = Date.now();
      const snapshot = new Set(ownedBy(listProcesses(), dir, pid).map((p) => p.pid)); // its own tree, taken before the stop
      await ctlStop(dataDir);
      const stopMs = Date.now() - t1;
      const problems: string[] = [];
      const binN = norm(binDir());
      const leftOf = (): Proc[] => {
        const now = listProcesses();
        // a process of the snapshot that is still running a program of this package (an id reused by anything else is not ours), or
        // anything that still names this folder
        const again = new Set(ownedBy(now, dir).map((p) => p.pid));
        return now.filter((p) => p.pid !== process.pid && ((snapshot.has(p.pid) && norm(p.cmd).includes(binN)) || again.has(p.pid)));
      };
      let open = true;
      let left: Proc[] = [];
      for (let i = 0; i < 30; i++) {
        open = await portOpen(port);
        left = leftOf();
        if (!open && left.length === 0) break;
        await pause(200);
      }
      if (open) problems.push('the port is still open after the stop');
      if (left.length > 0) {
        problems.push(`${left.length} process(es) of its own are still running after the stop`);
        for (const p of left) endProcess(p.pid); // they are its own; end them so nothing of this run is left
        await pause(500);
      }
      started.delete(key);
      rmSync(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
      if (existsSync(resolve(dir))) problems.push('the data folder could not be removed');
      if (problems.length > 0) throw new Error(problems.join('; '));
      return { stopMs };
    },
  };
}
