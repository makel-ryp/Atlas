// The key command: add (a bay PC's fingerprint), withdraw and list bay keys; make is kept for tests only. It reads SIM_HUB_DATABASE_URL from the environment.
// A bay's key is made on the bay PC and only its fingerprint comes here (add). make prints a key once and is not for a bay. Nothing prints a whole fingerprint or the database address.
import pg from 'pg';
import { addKey, DeadlineError, destroyConnection, ensureSchema, KeysError, listKeys, makeKey, withdrawKey } from './hosted-db.js';

const USAGE = 'usage: npm run keys -- add <bay> <fingerprint> | withdraw <bay> [<number>] | list   (make <bay> is kept for tests and is not for a bay: it prints a secret)';

function plain(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error';
}

/** The command's deadlines: connecting, each statement, and the whole command. Defaults 15 s, 10 s and 60 s. */
export interface KeysDeadlines {
  connectMs?: number;
  queryMs?: number;
  totalMs?: number;
}

/** Runs the command and returns the exit code. `out` and `err` receive whole lines. No wait on the database is without a deadline. */
export async function runKeys(argv: readonly string[], env: NodeJS.ProcessEnv, out: (line: string) => void, err: (line: string) => void, deadlines: KeysDeadlines = {}): Promise<number> {
  const connectMs = deadlines.connectMs ?? 15_000;
  const queryMs = deadlines.queryMs ?? 10_000;
  const totalMs = deadlines.totalMs ?? 60_000;
  let client: pg.Client | undefined;
  let timer: NodeJS.Timeout | undefined;
  const stopped = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), totalMs);
  });
  const lines: string[] = [];
  const work = runKeysInner(argv, env, (l) => lines.push(l), err, { connectMs, queryMs }, (c) => (client = c));
  work.catch(() => undefined);
  try {
    const r = await Promise.race([work, stopped]);
    if (r === 'deadline') {
      if (client !== undefined) destroyConnection(client);
      err(`the database did not answer within ${Math.round(totalMs / 1000)} s: the command was stopped`);
      return 1;
    }
    for (const l of lines) out(l);
    return r;
  } finally {
    clearTimeout(timer);
  }
}

async function runKeysInner(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  err: (line: string) => void,
  d: { connectMs: number; queryMs: number },
  seen: (c: pg.Client) => void,
): Promise<number> {
  const [verb, bay, third] = argv;
  const ok =
    (verb === 'make' && argv.length === 2) ||
    (verb === 'add' && argv.length === 3) ||
    (verb === 'withdraw' && (argv.length === 2 || argv.length === 3)) ||
    (verb === 'list' && argv.length === 1);
  if (!ok) {
    err(USAGE);
    return 2;
  }
  let number: number | undefined;
  if (verb === 'withdraw' && third !== undefined) {
    if (!/^[1-9][0-9]{0,15}$/.test(third)) {
      err('the key number is a whole number, as shown by: list');
      return 2;
    }
    number = Number(third);
  }
  const url = env.SIM_HUB_DATABASE_URL;
  if (url === undefined || url === '') {
    err('SIM_HUB_DATABASE_URL is not set');
    return 1;
  }
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: d.connectMs, query_timeout: d.queryMs });
  c.on('error', () => undefined);
  seen(c);
  try {
    try {
      await c.connect();
    } catch (e) {
      err(e instanceof Error && /timeout/i.test(e.message) ? 'the database did not answer: the connection was not made in time' : `could not reach the database (${plain(e)})`);
      return 1;
    }
    await ensureSchema(c, { deadlineMs: d.queryMs, queryMs: d.queryMs });
    if (verb === 'add') {
      const added = await addKey(c, bay as string, third as string, d.queryMs);
      out(`key ${added.number} enrolled for bay ${bay}, check value ${added.check}.`);
    } else if (verb === 'make') {
      const made = await makeKey(c, bay as string);
      out(`key ${made.number} made for bay ${bay}. It is shown once and cannot be shown again: keep it safe.`);
      out(made.key);
      out('warning: this key is now in this screen and its scrollback. make is not the route for a bay: make the key on the bay PC with npm run sim:bay-key and enrol it here with add.');
    } else if (verb === 'withdraw') {
      const n = await withdrawKey(c, bay as string, number);
      out(`key ${n} of bay ${bay} is withdrawn; the server refuses it from its next request.`);
    } else {
      const rows = await listKeys(c);
      if (rows.length === 0) out('no keys');
      for (const r of rows) {
        out(`bay ${r.bay}  key ${r.number}  check ${r.check}  made ${r.made.toISOString()}  ${r.withdrawn === null ? 'live' : `withdrawn ${r.withdrawn.toISOString()}`}`);
      }
    }
    return 0;
  } catch (e) {
    if (e instanceof KeysError) err(e.message);
    else if (e instanceof DeadlineError || (e instanceof Error && e.message === 'Query read timeout')) err('the database did not answer in time: the command was stopped');
    else err(`the command failed (${plain(e)})`);
    return 1;
  } finally {
    destroyConnection(c);
    void c.end().catch(() => undefined);
  }
}
