// The key command: make, withdraw and list bay keys. It reads SIM_HUB_DATABASE_URL from the environment.
// It prints a key once, when it is made, and never a fingerprint or the database address.
import pg from 'pg';
import { ensureSchema, KeysError, listKeys, makeKey, withdrawKey } from './hosted-db.js';

const USAGE = 'usage: npm run keys -- make <bay> | withdraw <bay> [<number>] | list';

function plain(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error';
}

/** Runs the command and returns the exit code. `out` and `err` receive whole lines. */
export async function runKeys(argv: readonly string[], env: NodeJS.ProcessEnv, out: (line: string) => void, err: (line: string) => void): Promise<number> {
  const [verb, bay, third] = argv;
  const ok =
    (verb === 'make' && argv.length === 2) ||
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
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  c.on('error', () => undefined);
  try {
    try {
      await c.connect();
    } catch (e) {
      err(`could not reach the database (${plain(e)})`);
      return 1;
    }
    await ensureSchema(c);
    if (verb === 'make') {
      const made = await makeKey(c, bay as string);
      out(`key ${made.number} made for bay ${bay}. It is shown once and cannot be shown again: keep it safe.`);
      out(made.key);
    } else if (verb === 'withdraw') {
      const n = await withdrawKey(c, bay as string, number);
      out(`key ${n} of bay ${bay} is withdrawn; the server refuses it from its next request.`);
    } else {
      const rows = await listKeys(c);
      if (rows.length === 0) out('no keys');
      for (const r of rows) {
        out(`bay ${r.bay}  key ${r.number}  made ${r.made.toISOString()}  ${r.withdrawn === null ? 'live' : `withdrawn ${r.withdrawn.toISOString()}`}`);
      }
    }
    return 0;
  } catch (e) {
    if (e instanceof KeysError) err(e.message);
    else err(`the command failed (${plain(e)})`);
    return 1;
  } finally {
    await c.end().catch(() => undefined);
  }
}
