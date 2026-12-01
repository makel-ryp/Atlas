// The hosted server's database: its tables, and the bay keys. Only this module and hosted.ts speak SQL.
import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';

/** A bay's name: lower-case letters, digits and hyphens, 1 to 32 characters. */
export const BAY_RE = /^[a-z0-9-]{1,32}$/;

/** The one writer lock, held on the writer connection for as long as the server runs. */
export const WRITER_LOCK_KEY = '4300113013';
/** Taken only while the tables are being made, so two starters cannot race over `create table`. */
const SCHEMA_LOCK_KEY = '4300113014';

/** The server keeps only this: the SHA-256 of the key's text. A fingerprint sent as a key is a wrong key. */
export function fingerprintOf(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** A refusal whose text is safe to print: it never carries a key, a fingerprint or an address. */
export class KeysError extends Error {}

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

/** Makes the tables when they are missing. Safe to run from several programs at once. */
export async function ensureSchema(c: pg.Client): Promise<void> {
  await c.query('select pg_advisory_lock($1::bigint)', [SCHEMA_LOCK_KEY]);
  try {
    await c.query(SCHEMA);
  } finally {
    await c.query('select pg_advisory_unlock($1::bigint)', [SCHEMA_LOCK_KEY]);
  }
}

/** Makes a key for a bay and returns it. Nothing can print it again: only its fingerprint is kept. */
export async function makeKey(c: pg.Client, bay: string): Promise<{ number: number; key: string }> {
  if (!BAY_RE.test(bay)) throw new KeysError('a bay name is 1 to 32 characters: lower-case letters, digits and hyphens');
  // A key never begins with `-` or `_`: Windows' own commands (setx among them) take a word that begins with `-` as a switch. A key is made again until
  // its first character is a letter or a digit (about one in thirty-two is made again). Keys already made stay valid; the server's check is unchanged.
  let key = randomBytes(32).toString('base64url');
  while (!/^[A-Za-z0-9]/.test(key)) key = randomBytes(32).toString('base64url');
  const r = await c.query('insert into sim_keys (bay, fingerprint) values ($1, $2) returning id', [bay, fingerprintOf(key)]);
  return { number: Number((r.rows[0] as { id: string }).id), key };
}

/**
 * Withdraws one key of a bay. A bay may hold several live keys (so one can be replaced before the old one goes), so when
 * there is more than one the number must be said; with exactly one live key it may be left out.
 */
export async function withdrawKey(c: pg.Client, bay: string, number?: number): Promise<number> {
  if (!BAY_RE.test(bay)) throw new KeysError('a bay name is 1 to 32 characters: lower-case letters, digits and hyphens');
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

export interface KeyRow {
  number: number;
  bay: string;
  made: Date;
  withdrawn: Date | null;
}

/** Bay names, key numbers and dates. Never a key and never a fingerprint. */
export async function listKeys(c: pg.Client): Promise<KeyRow[]> {
  const r = await c.query('select id, bay, made, withdrawn from sim_keys order by bay, id');
  return r.rows.map((x: { id: string; bay: string; made: Date; withdrawn: Date | null }) => ({ number: Number(x.id), bay: x.bay, made: x.made, withdrawn: x.withdrawn }));
}
