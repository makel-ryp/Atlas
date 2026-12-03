// The hosted server's database: its tables, and the bay keys. Only this module and hosted.ts speak SQL.
import { createHash } from 'node:crypto';
import type pg from 'pg';

/** A bay's name: lower-case letters, digits and hyphens, 1 to 32 characters. */
export const BAY_RE = /^[a-z0-9-]{1,32}$/;

/** The one writer lock, held on the writer connection for as long as the server runs. */
export const WRITER_LOCK_KEY = '4300113013';
/** Taken only while the tables are being made, so two starters cannot race over `create table`. */
const SCHEMA_LOCK_KEY = '4300113014';

/** The bay name only the readiness check (npm run check) may hold a key for. Every hand route refuses it. */
export const CHECK_BAY = 'zz-check';

/** A full fingerprint: 64 hexadecimal characters (SHA-256). */
export const FINGERPRINT_RE = /^[0-9a-fA-F]{64}$/;

/**
 * The first 8 hex characters of a fingerprint: the short check value. It is not a credential: it is 32 bits of a one-way hash of a
 * 256-bit random key, so it neither opens the server nor helps guess the key.
 */
export function checkValueOfFingerprint(fingerprint: string): string {
  return fingerprint.slice(0, 8).toLowerCase();
}

/** The server keeps only this: the SHA-256 of the key's text. A fingerprint sent as a key is a wrong key. */
export function fingerprintOf(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** A refusal whose text is safe to print: it never carries a key, a fingerprint or an address. */
export class KeysError extends Error {}

/** The database itself refused a session setting (its own answer, not a lost connection or a deadline). Names the setting only. */
export class SessionSettingError extends KeysError {
  constructor(readonly setting: string) {
    super(`the database refused the session setting ${setting}`);
  }
}

const SCHEMA = `
create table if not exists sim_keys (
  id bigserial primary key,
  bay text not null,
  fingerprint text not null unique,
  made timestamptz not null default now(),
  withdrawn timestamptz
);
create table if not exists sim_bays (
  bay text primary key,
  stream text not null,
  last_post integer not null,
  last_hash text not null,
  last_counts jsonb not null
);
create table if not exists sim_posts (
  seq bigserial primary key,
  bay text not null,
  stream text not null,
  post integer not null,
  records text not null,
  made timestamptz not null default now(),
  unique (bay, stream, post)
);
`;

/** A wait on the database that went past its deadline. Its text is safe to print: it carries no key, fingerprint or address. */
export class DeadlineError extends Error {
  readonly code = 'DEADLINE';
}

/** Ends a connection's socket at once, without waiting for the database to answer: for a connection that must never be used again. */
export function destroyConnection(c: pg.Client | pg.PoolClient): void {
  try {
    (c as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
  } catch {
    // already gone
  }
}

/**
 * One statement with a deadline. The deadline is pg's own per-query deadline (query_timeout) and, as a second line, a timer
 * of this module, so that a statement the database never answers cannot hold the caller. After a DeadlineError the connection
 * must not be used again: the caller ends it (destroyConnection).
 */
export function q(c: pg.Client | pg.PoolClient, text: string, values: unknown[] | undefined, ms: number, what = 'a database statement'): Promise<pg.QueryResult> {
  let timer: NodeJS.Timeout | undefined;
  const late = (): DeadlineError => new DeadlineError(`${what} did not answer within ${Math.round(ms / 100) / 10} s`);
  // The timer only asks: the deadline is declared one turn of the event loop later (setImmediate), after the loop has read
  // the sockets, so a process whose loop was blocked past the deadline does not condemn an answer that is already in.
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => setImmediate(() => reject(late())), ms);
  });
  // pg's own per-query deadline stays as the backstop, a second later than ours.
  const run = c.query({ text, values, query_timeout: ms + 1000 } as pg.QueryConfig);
  run.catch(() => undefined);
  return Promise.race([run, guard])
    .catch((e: unknown) => {
      if (e instanceof Error && e.message === 'Query read timeout') throw late();
      throw e;
    })
    .finally(() => clearTimeout(timer));
}

export interface SchemaOptions {
  /** How long to keep trying for the schema lock. Default 15 s. */
  deadlineMs?: number;
  /** The deadline of each statement. Default 10 s. */
  queryMs?: number;
}

/**
 * Makes the tables when they are missing. Safe to run from several programs at once. The schema lock is tried, not waited for:
 * it is asked for again every 50 ms until the deadline, and then this gives up with a DeadlineError, so a program that holds it and
 * never lets go cannot hold this one for ever. Every statement has its own deadline.
 */
export async function ensureSchema(c: pg.Client, o: SchemaOptions = {}): Promise<void> {
  const total = o.deadlineMs ?? 15_000;
  const queryMs = o.queryMs ?? 10_000;
  const t0 = Date.now();
  for (;;) {
    const got = (await q(c, 'select pg_try_advisory_lock($1::bigint) as got', [SCHEMA_LOCK_KEY], queryMs, 'taking the schema lock')).rows[0] as { got: boolean };
    if (got.got) break;
    if (Date.now() - t0 >= total) throw new DeadlineError(`the schema lock was not free within ${Math.round(total / 100) / 10} s`);
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    await q(c, SCHEMA, undefined, queryMs, 'making the tables');
  } finally {
    await q(c, 'select pg_advisory_unlock($1::bigint)', [SCHEMA_LOCK_KEY], queryMs, 'letting go of the schema lock').catch(() => undefined);
  }
}

export interface SessionLimits {
  /** A session idle this long is ended by the database, and its advisory lock goes with it. Default 12 000 ms. */
  idleSessionMs: number;
  /** A session idle inside a transaction this long is ended. Default 10 000 ms. */
  idleInTransactionMs: number;
  /** The database's own TCP keepalives for this session: idle seconds before the first probe, seconds between probes, probes lost before the connection is dropped. */
  keepaliveIdleS: number;
  keepaliveIntervalS: number;
  keepaliveCount: number;
  /**
   * The database's own TCP user timeout for this session (Postgres 12 or later; Linux): a session whose sent bytes are not acknowledged for this long is closed.
   * It is what lets go of a dead writer that was ACTIVE, blocked in sending it a large answer, to which neither idle timeout applies. Default 12 000 ms.
   * Its clock starts at the first unacknowledged byte, and the statement that produced the answer may have run up to `statementMs` before that byte, so that case
   * is statementMs + this + the second copy's try: 5 + 12 + 2 = 19 s, inside the 20 s claim (15 s would give 22 s). A healthy peer acknowledges in milliseconds.
   * A database that cannot hold it (a Windows one) takes the setting and reads it back as 0.
   */
  tcpUserTimeoutMs: number;
  /**
   * The database's own deadline for any one statement of this session (Postgres, every platform). A statement still running or waiting inside the database
   * after our side has given up (its process gone, its socket silent) is cancelled by the database itself after this long. Default 5 000 ms: the post's and
   * the ping's own deadline, so one number names the slow-but-healthy limit. A read-back page at start must be read in less than this.
   */
  statementMs: number;
  /**
   * The database's own deadline for waiting on a lock (statement_timeout counts lock waits too; this is the shorter, specific one). A healthy writer is the only
   * writer and waits for no lock, so any lock wait is a fault, and it is ended early and with its own error. Default 3 000 ms.
   */
  lockMs: number;
  /**
   * How often the database looks, while a statement runs or waits, whether the client's socket has been closed (Postgres 14 or later; LINUX ONLY: a Windows
   * database refuses any value but 0, and then this server runs without it and says so). A writer whose process is gone is noticed within this time, and its
   * session and lock are let go, instead of at the statement's deadline. Default 2 000 ms. It cannot see a network that silently stops carrying packets: the
   * other limits are for that.
   */
  connectionCheckMs: number;
}

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
  idleSessionMs: 12_000,
  idleInTransactionMs: 10_000,
  keepaliveIdleS: 10,
  keepaliveIntervalS: 5,
  keepaliveCount: 3,
  tcpUserTimeoutMs: 12_000,
  statementMs: 5000,
  lockMs: 3000,
  connectionCheckMs: 2000,
};

/** The one setting a database may legitimately be unable to hold (a Windows build refuses client_connection_check_interval): it is skipped, never a floor. */
export const OPTIONAL_SETTINGS: readonly string[] = ['client_connection_check_interval'];

/** The settings a session of the writer sets on itself, name and value, in the order they are set. */
export function sessionSettings(l: SessionLimits): Array<[string, string]> {
  return [
    ['tcp_keepalives_idle', String(l.keepaliveIdleS)],
    ['tcp_keepalives_interval', String(l.keepaliveIntervalS)],
    ['tcp_keepalives_count', String(l.keepaliveCount)],
    ['tcp_user_timeout', String(l.tcpUserTimeoutMs)],
    ['idle_in_transaction_session_timeout', String(l.idleInTransactionMs)],
    ['idle_session_timeout', String(l.idleSessionMs)],
    ['statement_timeout', String(l.statementMs)],
    ['lock_timeout', String(l.lockMs)],
    ['client_connection_check_interval', String(l.connectionCheckMs)],
  ];
}

/**
 * Sets them on this session (each is allowed per session). A setting the database refuses is a plain error naming it, except an optional one
 * (client_connection_check_interval, which a Windows database cannot hold): that one is skipped, and its name is returned so the server can say so.
 */
export async function applySessionLimits(c: pg.Client, l: SessionLimits, queryMs: number): Promise<string[]> {
  const skipped: string[] = [];
  for (const [name, value] of sessionSettings(l)) {
    try {
      await q(c, 'select set_config($1, $2, false)', [name, value], queryMs, `setting ${name}`);
    } catch (e) {
      if (e instanceof DeadlineError) throw e;
      // Only the database's own answer to the setting (an SQLSTATE that is not a lost connection or a stop) is a refusal.
      const code = (e as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && !code.startsWith('08') && !code.startsWith('57')) {
        if (OPTIONAL_SETTINGS.includes(name)) {
          skipped.push(name);
          continue;
        }
        throw new SessionSettingError(name);
      }
      throw e;
    }
  }
  return skipped;
}

/**
 * Withdraws one key of a bay. A bay may hold several live keys (so one can be replaced before the old one goes), so when
 * there is more than one the number must be said; with exactly one live key it may be left out.
 */
export async function withdrawKey(c: pg.Client, bay: string, number?: number): Promise<number> {
  if (!BAY_RE.test(bay)) throw new KeysError('a bay name is 1 to 32 characters: lower-case letters, digits and hyphens');
  if (bay === CHECK_BAY) throw new KeysError(RESERVED_LINE);
  const live = (await c.query('select id from sim_keys where bay = $1 and withdrawn is null order by id', [bay])).rows.map((r: { id: string }) => Number(r.id));
  let which: number;
  if (number === undefined) {
    if (live.length === 0) throw new KeysError(`bay ${bay} has no live key`);
    if (live.length > 1) throw new KeysError(`bay ${bay} has more than one live key (numbers ${live.join(', ')}): say which, as: withdraw ${bay} <number>`);
    which = live[0] as number;
  } else {
    if (!live.includes(number)) throw new KeysError(`bay ${bay} has no live key number ${number}${live.length > 0 ? ` (live: ${live.join(', ')})` : ''}`);
    which = number;
  }
  await c.query('update sim_keys set withdrawn = now() where id = $1 and bay = $2 and withdrawn is null', [which, bay]);
  return which;
}

/** A fingerprint is stored once, for good. The line says so, that a withdrawn key counts too, and what to do next. It holds nothing of the fingerprint. */
const ALREADY_ENROLLED =
  'that fingerprint is already enrolled (a withdrawn key counts too: a fingerprint is stored once, for good): nothing was changed. To enrol this bay with another key, make a new key on the bay PC with npm run sim:bay-key, compare its full fingerprint, and add that one';

const RESERVED_LINE = `the bay name ${CHECK_BAY} is reserved for the readiness check (npm run check): no key can be made, added or withdrawn for it by hand`;

/**
 * Enrols the fingerprint of a key the bay PC made (npm run sim:bay-key). Only a full fingerprint of the right shape; never one that is already
 * enrolled (for any bay, withdrawn or not: a fingerprint is stored once); never the reserved name. The refusals hold no fingerprint.
 */
export async function addKey(c: pg.Client, bay: string, fingerprint: string, ms: number): Promise<{ number: number; check: string }> {
  if (!BAY_RE.test(bay)) throw new KeysError('a bay name is 1 to 32 characters: lower-case letters, digits and hyphens');
  if (bay === CHECK_BAY) throw new KeysError(RESERVED_LINE);
  if (!FINGERPRINT_RE.test(fingerprint)) throw new KeysError('a fingerprint is exactly 64 hexadecimal characters: the FULL fingerprint that npm run sim:bay-key shows on the bay PC');
  const fp = fingerprint.toLowerCase();
  const dup = await q(c, 'select 1 from sim_keys where fingerprint = $1', [fp], ms, 'looking for the fingerprint');
  if (dup.rows.length > 0) throw new KeysError(ALREADY_ENROLLED);
  try {
    const r = await q(c, 'insert into sim_keys (bay, fingerprint) values ($1, $2) returning id', [bay, fp], ms, 'enrolling the key');
    return { number: Number((r.rows[0] as { id: string }).id), check: checkValueOfFingerprint(fp) };
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === '23505') throw new KeysError(ALREADY_ENROLLED);
    throw e;
  }
}

/** For the readiness check only: enrols a temporary key for the reserved bay. */
export async function enrolCheckKey(c: pg.Client, fingerprint: string, ms: number): Promise<void> {
  await q(c, 'insert into sim_keys (bay, fingerprint) values ($1, $2)', [CHECK_BAY, fingerprint], ms, 'enrolling the check key');
}

/**
 * For the readiness check only: puts the check key's fingerprint into the table ALREADY WITHDRAWN, if it is not there yet. A fingerprint is stored once (unique), so an
 * enrol of the same key that is still in flight, or whose answer was lost, and that reaches the table after this, is refused by the table itself (23505) and
 * cannot make a live key; one that got there first is a row this does nothing to, and the withdrawal after it takes care of. This is what makes the confirmation
 * "no key for the reserved bay is live" impossible to outrun by an enrol that commits later. It holds only the fingerprint, and prints nothing.
 */
export async function shutCheckKey(c: pg.Client, fingerprint: string, ms: number): Promise<void> {
  await q(c, 'insert into sim_keys (bay, fingerprint, withdrawn) values ($1, $2, now()) on conflict (fingerprint) do nothing', [CHECK_BAY, fingerprint], ms, 'shutting the check key');
}

/** For the readiness check only: withdraws every live key of the reserved bay (its own, and any left by a check that died). Returns how many. */
export async function withdrawCheckKeys(c: pg.Client, ms: number): Promise<number> {
  const r = await q(c, 'update sim_keys set withdrawn = now() where bay = $1 and withdrawn is null', [CHECK_BAY], ms, 'withdrawing the check key');
  return r.rowCount ?? 0;
}

/** For the readiness check only: how many keys for the reserved bay are live now, read from the table (the proof that a withdrawal took effect). */
export async function liveCheckKeys(c: pg.Client, ms: number): Promise<number> {
  const r = await q(c, 'select count(*) as n from sim_keys where bay = $1 and withdrawn is null', [CHECK_BAY], ms, 'looking for a live check key');
  return Number((r.rows[0] as { n: string }).n);
}

export interface KeyRow {
  number: number;
  bay: string;
  made: Date;
  withdrawn: Date | null;
  /** The first 8 characters of the fingerprint. */
  check: string;
}

/** Bay names, key numbers, dates and the short check value. Never a key and never a whole fingerprint. */
export async function listKeys(c: pg.Client): Promise<KeyRow[]> {
  const r = await c.query('select id, bay, made, withdrawn, substr(fingerprint, 1, 8) as check from sim_keys order by bay, id');
  return r.rows.map((x: { id: string; bay: string; made: Date; withdrawn: Date | null; check: string }) => ({ number: Number(x.id), bay: x.bay, made: x.made, withdrawn: x.withdrawn, check: x.check }));
}
