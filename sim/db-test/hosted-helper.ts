// Shared by the hosted-server tests: a database, a server on port 0 on loopback, keys, and small requests.
import assert from 'node:assert/strict';
import { afterEach } from 'node:test';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadRecording, RoundBook, type Copy, type ShotRecord } from '../core/src/index.js';
import { createHosted, type Hosted, type HostedOptions } from '../hub/src/hosted.js';
import { addKey, ensureSchema, fingerprintOf } from '../hub/src/hosted-db.js';
import { makeKeyText } from '../cli/bay-key-file.js';
import { startTestDb, type TestDb } from './helper.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RECORDING = join(HERE, '../fixtures/gspro-4.1.13/2026-11-23');
export const copies: Copy[] = loadRecording(RECORDING);

export function urlOf(db: TestDb): string {
  return `postgres://${db.user}:${db.password}@127.0.0.1:${db.port}/${db.database}`;
}

export interface Lines {
  log: string[];
  warn: string[];
  all(): string[];
}

export interface Running {
  hosted: Hosted;
  base: string;
  lines: Lines;
  /** The codes the server asked the process to end with (its exit hook). */
  exits: number[];
  /** Set by a test that means this server to end (expectEnd); every other server must never ask to end. */
  mayEnd?: boolean;
}

// Round 6, F10-r6: every database test that does not mean to end its server asserts, when it is over, that the server never asked to end, so a deadline that
// fires in a test that is about something else is a failure named as such (and not a later assertion that happens to trip).
const started: Running[] = [];

/** Says that this test means this server to end (a failed commit, a lost connection, a refused setting, a hang): the check below leaves it alone. */
export function expectEnd(run: Running): void {
  run.mayEnd = true;
}

/** The lines a server prints when it asks to end: a failed or unknown commit, a lost writer, a ping or read-back that did not answer (fatal), and a database below the floor. */
const ENDING_LINE = /hosted server is ending|refused the session setting/;

/**
 * Fails, naming the server's own line, for any server that asked to end and was not said to be meant to. A server asked to end when its exit hook was called
 * OR when it printed its ending line: a server closed within 100 ms of asking never runs its hook (close() cancels it), and is caught by the line.
 */
export function assertNeverEnded(runs: readonly Running[]): void {
  for (const r of runs) {
    if (r.mayEnd === true) continue;
    const lines = r.lines.warn.filter((l) => ENDING_LINE.test(l));
    if (r.exits.length === 0 && lines.length === 0) continue;
    const how = r.exits.length > 0 ? `exit ${r.exits.join(', ')}` : 'its exit hook had not yet run when the test closed it';
    assert.fail(`the server asked to end (${how}) in a test that does not mean to end it: ${lines.slice(0, 2).join(' / ') || 'no line'}`);
  }
}

afterEach(() => {
  assertNeverEnded(started.splice(0));
});

/** Starts a hosted server on port 0, loopback, and waits until it holds the writer lock and has read its posts back. */
export async function startHosted(db: TestDb, extra: Partial<HostedOptions> = {}, waitReady = true): Promise<Running> {
  const lines: Lines = { log: [], warn: [], all: () => [...lines.log, ...lines.warn] };
  const exits: number[] = [];
  const hosted = createHosted({
    databaseUrl: urlOf(db),
    port: 0,
    host: '127.0.0.1',
    lockRetryMs: 25,
    // The deadlines are generous here: these tests are about other things, and a loaded PC (a database starting a backend, a
    // blocked event loop) must not end a server for being slow. hosted-hang.test.ts sets small ones and tests them.
    postDeadlineMs: 30_000,
    queryDeadlineMs: 30_000,
    pingDeadlineMs: 15_000,
    lookupDeadlineMs: 15_000,
    healthDeadlineMs: 15_000,
    log: (l) => lines.log.push(l),
    warn: (l) => lines.warn.push(l),
    exit: (code) => exits.push(code),
    ...extra,
    // The database's own statement and lock deadlines are roomy here for the same reason (round 7): these tests are about other things. A test that is about
    // the defaults passes `session: undefined` and gets the server's own; a test that sets a `session` gets its numbers, with these two roomy unless it names them.
    session: 'session' in extra && extra.session === undefined ? undefined : { statementMs: 60_000, lockMs: 60_000, ...extra.session },
  });
  const a = await hosted.listen();
  const running: Running = { hosted, base: `http://${a.host}:${a.port}`, lines, exits };
  started.push(running);
  if (waitReady) await hosted.whenReady();
  return running;
}

export async function admin(db: TestDb): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: urlOf(db) });
  await c.connect();
  await ensureSchema(c);
  return c;
}

/**
 * A test key made the way a bay PC makes one: the set-up command's key maker makes the bytes, in memory, and only the fingerprint is enrolled, through
 * the library call that `npm run keys -- add` uses. The key itself is never printed or written anywhere.
 */
export async function enrolKey(c: pg.Client, bay: string): Promise<{ number: number; key: string }> {
  const key = makeKeyText();
  const added = await addKey(c, bay, fingerprintOf(key), 10_000);
  return { number: added.number, key };
}

export async function newKey(c: pg.Client, bay: string): Promise<string> {
  return (await enrolKey(c, bay)).key;
}

/** The whole text of the three tables, for "nothing was written" and "the key is in no table". */
export async function tablesText(c: pg.Client): Promise<string> {
  const parts: string[] = [];
  for (const q of ['select * from sim_keys order by id', 'select * from sim_bays order by bay', 'select * from sim_posts order by seq']) {
    parts.push(JSON.stringify((await c.query(q)).rows));
  }
  return parts.join('\n');
}

export async function postCount(c: pg.Client): Promise<number> {
  return Number(((await c.query('select count(*) as n from sim_posts')).rows[0] as { n: string }).n);
}

export type Raw = { status: number; text: string; body: any; headers: Record<string, string | string[] | undefined> };

export function raw(base: string, o: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<Raw> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    let answered: Raw | undefined;
    const req = request({ host: u.hostname, port: u.port, path: o.path, method: o.method ?? 'GET', headers: o.headers ?? {}, agent: false }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let body: any = text;
        try {
          body = JSON.parse(text);
        } catch {
          // not JSON: left as text
        }
        answered = { status: res.statusCode ?? 0, text, body, headers: res.headers };
        resolve(answered);
      });
    });
    req.on('error', (e) => (answered ? resolve(answered) : reject(e)));
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

export function postShots(base: string, bay: string, key: string | undefined, stream: string | undefined, number: number | string | undefined, records: unknown, extraHeaders: Record<string, string> = {}): Promise<Raw> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extraHeaders };
  if (key !== undefined) headers.Authorization = `Bearer ${key}`;
  if (stream !== undefined) headers['Sim-Stream'] = stream;
  if (number !== undefined) headers['Sim-Post'] = String(number);
  return raw(base, { method: 'POST', path: `/v1/bays/${bay}/shots`, headers, body: JSON.stringify({ records }) });
}

export function getRounds(base: string, bay: string, key: string | undefined): Promise<Raw> {
  return raw(base, { path: `/v1/bays/${bay}/rounds`, headers: key === undefined ? {} : { Authorization: `Bearer ${key}` } });
}

export const STREAM_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
export const STREAM_B = '0f9e8d7c6b5a49382716f5e4d3c2b1a0';

/** The known answer for the whole recording. */
export function assertKnownAnswer(data: any): void {
  const r19 = data.rounds.find((r: any) => r.roundId === 19);
  assert.ok(r19, 'round 19');
  assert.equal(r19.courseKey, 'bluejack_gsp');
  const a = r19.players.find((p: any) => p.name === 'ZZTEST-A');
  const b = r19.players.find((p: any) => p.name === 'ZZTEST-B');
  assert.ok(a && b);
  const finished = (p: any) => p.holes.filter((h: any) => h.status === 'finished').map((h: any) => [h.hole, h.strokes]);
  assert.deepEqual(finished(a), [[3, 6], [12, 4], [15, 8]]);
  assert.equal(a.total, 18);
  assert.deepEqual(finished(b), [[3, 5], [12, 5], [15, 10]]);
  assert.equal(b.total, 20);
  const r18 = data.rounds.find((r: any) => r.roundId === 18);
  assert.ok(r18, 'round 18');
  assert.equal(r18.players.length, 2);
  for (const p of r18.players) {
    assert.equal(p.holes.length, 1);
    assert.equal(p.holes[0].hole, 1);
    assert.equal(p.holes[0].status, 'in_play');
    assert.equal(p.holes[0].strokesSoFar, 1);
  }
}

/** What the library says for these copies, in the shape the server answers. */
export function expectedView(recordLists: ShotRecord[][]): string {
  const book = new RoundBook();
  for (const r of recordLists) book.ingest(r);
  return JSON.stringify({ rounds: book.rounds(), rangeShots: book.rangeShots, issues: book.issues() });
}

/** Runs fn with a fresh database, and stops the database whatever happens. */
export async function withDatabase(fn: (db: TestDb) => Promise<void>): Promise<void> {
  const db = await startTestDb();
  let failed = false;
  try {
    await fn(db);
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    try {
      await db.stop();
    } catch (e) {
      if (!failed) throw e;
    }
  }
}

export async function closeAll(...running: Array<Running | undefined>): Promise<void> {
  for (const r of running) await r?.hosted.close().catch(() => undefined);
}

export const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until(what: string, fn: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await pause(20);
  }
  assert.fail(`timed out waiting for ${what}`);
}
