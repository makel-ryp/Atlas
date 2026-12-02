// No wait on the database without a deadline (the outside reviewer's first P2 on pull request 7).
// Every test puts a TCP proxy of its own between the server and the embedded Postgres; the proxy can stop forwarding, both
// ways, while keeping both sockets open, which is how a network that stops carrying packets looks to both ends.
// The numbers here are small so the tests are quick; the defaults the server really runs with are in hosted.ts and the papers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { RoundBook } from '../core/src/index.js';
import { ensureSchema } from '../hub/src/hosted-db.js';
import { runKeys } from '../hub/src/keys-cli.js';
import type { HostedOptions } from '../hub/src/hosted.js';
import { startHangProxy, type HangProxy } from './hang-proxy.js';
import { admin, closeAll, copies, getRounds, newKey, postCount, postShots, raw, startHosted, STREAM_A, until, urlOf, withDatabase, type Running } from './hosted-helper.js';
import type { TestDb } from './helper.js';

const POST_MS = 1500;
const MARGIN_MS = 2500;
// what the writer's own session is told, in the tests
const IDLE_SESSION_MS = 3000;
const IDLE_TX_MS = 2000;

const quick: Partial<HostedOptions> = {
  postDeadlineMs: POST_MS,
  queryDeadlineMs: 3000,
  pingEveryMs: 300,
  pingDeadlineMs: 600,
  lookupDeadlineMs: 800,
  healthDeadlineMs: 800,
  healthEveryMs: 100,
  session: { idleSessionMs: IDLE_SESSION_MS, idleInTransactionMs: IDLE_TX_MS, keepaliveIdleS: 2, keepaliveIntervalS: 1, keepaliveCount: 3 },
};

function via(db: TestDb, p: HangProxy): string {
  return `postgres://${db.user}:${db.password}@127.0.0.1:${p.port}/${db.database}`;
}

/** The counts a post gets when it is the n-th post of a fresh book, worked out by the library alone. */
function countsOfPost(n: number): { added: number; revised: number; unchanged: number; conflicts: number } {
  const book = new RoundBook();
  let last = { added: 0, revised: 0, unchanged: 0, conflicts: 0 };
  for (let i = 0; i < n; i++) {
    const c = book.ingest(copies[i]!.records);
    last = { added: c.added, revised: c.revised, unchanged: c.unchanged, conflicts: c.conflicts };
  }
  return last;
}

async function ends(...fns: Array<(() => Promise<unknown>) | undefined>): Promise<void> {
  for (const f of fns) {
    if (f === undefined) continue;
    try {
      await Promise.race([f(), new Promise((r) => setTimeout(r, 8000))]);
    } catch {
      // the clean-up goes on
    }
  }
}

async function hangAround(kind: 'before' | 'after'): Promise<void> {
  await withDatabase(async (db) => {
    const proxy = await startHangProxy(db.port);
    const c = await admin(db);
    let first: Running | undefined;
    let second: Running | undefined;
    try {
      const key = await newKey(c, 'bay-h');
      first = await startHosted(db, { ...quick, databaseUrl: via(db, proxy) });
      for (let i = 0; i < 3; i++) assert.equal((await postShots(first.base, 'bay-h', key, STREAM_A, i + 1, copies[i]!.records)).status, 200);
      assert.equal(await postCount(c), 3);

      // the fourth post: its COMMIT is held back before it reaches the database, or let through with its answer held back
      proxy.holdOn('COMMIT\0', kind);
      const t0 = Date.now();
      const out = await postShots(first.base, 'bay-h', key, STREAM_A, 4, copies[3]!.records);
      const took = Date.now() - t0;
      assert.equal(proxy.fired(), true, 'the proxy held the COMMIT');
      assert.notEqual(out.status, 200, 'never 200 when the outcome is not known');
      assert.equal(out.status, 503);
      assert.deepEqual(out.body, { error: 'unavailable' });
      assert.ok(took < POST_MS + MARGIN_MS, `the answer came in ${took} ms, within ${POST_MS} + ${MARGIN_MS}`);

      // the process ends, and the post slots are free
      await until('the process to be told to end', () => first!.exits.length > 0, 5000);
      assert.deepEqual(first.exits, [1]);
      await until('the post slots to be free', () => first!.hosted.activePosts() === 0, 3000);
      assert.equal(first.hosted.state(), 'ending');
      const tHung = Date.now();
      await first.hosted.close(); // ends although the network is not forwarding
      assert.ok(Date.now() - tHung < 4000, 'close does not wait for a connection that does not answer');

      // a second copy takes the writer lock within the stated time, though the first one's session was never closed
      second = await startHosted(db, { ...quick, databaseUrl: urlOf(db) }, false);
      await second.hosted.whenReady();
      const waited = Date.now() - t0;
      const limit = (kind === 'before' ? IDLE_TX_MS : IDLE_SESSION_MS) + 4000;
      assert.ok(waited < limit, `the second copy held the lock after ${waited} ms (limit ${limit})`);

      // after the restart, the same number with the same body
      const committed = kind === 'after';
      assert.equal(await postCount(c), committed ? 4 : 3, 'what the database holds');
      const again = await postShots(second.base, 'bay-h', key, STREAM_A, 4, copies[3]!.records);
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, countsOfPost(4), committed ? 'the first answer\'s counts' : 'taken as new');
      assert.equal(await postCount(c), 4, 'one row for that post, whichever way the hang fell');
      // and the next number goes on
      assert.equal((await postShots(second.base, 'bay-h', key, STREAM_A, 5, copies[4]!.records)).status, 200);
    } finally {
      await ends(() => closeAll(first, second), () => c.end(), () => proxy.close());
    }
  });
}

test('H1. a hang before the COMMIT reaches the database: 503 within the deadline, never 200; the process ends; the restart takes the post as new', { timeout: 120_000 }, async () => {
  await hangAround('before');
});

test('H2. a hang after the COMMIT reached the database: 503 within the deadline, never 200; the restart answers the same post from what was committed', { timeout: 120_000 }, async () => {
  await hangAround('after');
});

test('H3. the idle writer is pinged: a hang with no post in flight ends the process; a healthy one is left alone; a second copy takes the lock in time', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const proxy = await startHangProxy(db.port);
    const c = await admin(db);
    let first: Running | undefined;
    let second: Running | undefined;
    try {
      first = await startHosted(db, { ...quick, databaseUrl: via(db, proxy) });
      await new Promise((r) => setTimeout(r, 1500)); // several pings, all answered
      assert.deepEqual(first.exits, [], 'a healthy idle writer is not ended');
      assert.equal(first.hosted.state(), 'ready');
      const tHang = Date.now();
      proxy.hang();
      await until('the ping to catch the hang', () => first!.exits.length > 0, 6000);
      const caught = Date.now() - tHang;
      assert.ok(caught < 300 + 600 + MARGIN_MS, `caught after ${caught} ms`);
      assert.deepEqual(first.exits, [1]);
      assert.ok(first.lines.warn.some((l) => /ping/.test(l)), 'the warning says it was the ping');
      await first.hosted.close();
      second = await startHosted(db, { ...quick, databaseUrl: urlOf(db) }, false);
      await second.hosted.whenReady();
      const waited = Date.now() - tHang;
      assert.ok(waited < IDLE_SESSION_MS + 4000, `the second copy held the lock ${waited} ms after the hang`);
    } finally {
      await ends(() => closeAll(first, second), () => c.end(), () => proxy.close());
    }
  });
});

test('H4. a key lookup and the health look during a hang answer 503 within their deadlines; the pool connection they used is destroyed and never handed out again', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const proxy = await startHangProxy(db.port);
    const c = await admin(db);
    let run: Running | undefined;
    try {
      const key = await newKey(c, 'bay-h');
      // no ping and a long post deadline: only the lookups and the health look are in play
      run = await startHosted(db, { ...quick, databaseUrl: via(db, proxy), pingEveryMs: 600_000, postDeadlineMs: 60_000 });
      assert.equal((await getRounds(run.base, 'bay-h', key)).status, 200);
      assert.equal((await raw(run.base, { path: '/healthz' })).status, 200);
      const closedBefore = proxy.conns().filter((x) => x.clientClosed).length;

      proxy.hang();
      const t0 = Date.now();
      const g = await getRounds(run.base, 'bay-h', key);
      const took = Date.now() - t0;
      assert.equal(g.status, 503);
      assert.ok(took < 800 + MARGIN_MS, `the lookup answered after ${took} ms`);
      // the health look: the answer is from the last look, so it turns 503 within a look and its deadline
      await until('/healthz to be 503', async () => (await raw(run!.base, { path: '/healthz' })).status === 503, 100 + 800 + MARGIN_MS);
      // every pool connection that was used while hung was ended by the server, not kept
      await until('the hung pool connections to be closed by the server', () => proxy.conns().filter((x) => x.clientClosed).length > closedBefore, 3000);
      const hungIds = new Set(proxy.conns().filter((x) => x.clientClosed).map((x) => x.id));
      assert.ok(hungIds.size >= 1);

      // the network comes back: the next lookup is made on a new connection, which is the only way it can be answered
      proxy.heal();
      await until('a lookup to be answered again', async () => (await getRounds(run!.base, 'bay-h', key)).status === 200, 6000);
      const used = proxy.conns().filter((x) => !x.clientClosed && !hungIds.has(x.id));
      assert.ok(used.length >= 1, 'a connection that was not destroyed is in use');
      await until('/healthz to be 200 again', async () => (await raw(run!.base, { path: '/healthz' })).status === 200, 6000);
    } finally {
      await ends(() => closeAll(run), () => c.end(), () => proxy.close());
    }
  });
});

test('H5. the writer session sets its own keepalives and its own timeouts, and the schema lock is a try-loop with a deadline', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    let holder: pg.Client | undefined;
    try {
      run = await startHosted(db, { ...quick, session: { idleSessionMs: 7000, idleInTransactionMs: 6000, keepaliveIdleS: 11, keepaliveIntervalS: 4, keepaliveCount: 5 } });
      // with nothing set, a server runs with the documented defaults
      const { createHosted } = await import('../hub/src/hosted.js');
      const d = createHosted({ databaseUrl: 'postgres://unused' }).deadlines();
      assert.deepEqual([d.postDeadlineMs, d.queryDeadlineMs, d.pingEveryMs, d.pingDeadlineMs, d.lookupDeadlineMs, d.healthDeadlineMs, d.schemaDeadlineMs], [5000, 10_000, 3000, 2000, 3000, 3000, 15_000]);
      const s = await run.hosted.writerSettings();
      assert.equal(s.tcp_keepalives_idle, '11');
      assert.equal(s.tcp_keepalives_interval, '4');
      assert.equal(s.tcp_keepalives_count, '5');
      assert.equal(s.idle_in_transaction_session_timeout, '6000');
      assert.equal(s.idle_session_timeout, '7000');
      // negative: a plain session of the same database has none of them
      const plain = (await c.query("select name, setting from pg_settings where name in ('idle_in_transaction_session_timeout', 'idle_session_timeout')")).rows as Array<{ name: string; setting: string }>;
      for (const r of plain) assert.equal(r.setting, '0', `${r.name} is off for an ordinary session`);

      // the schema lock: held by another session, ensureSchema gives up at its deadline with a plain error and never waits for ever
      holder = new pg.Client({ connectionString: urlOf(db) });
      await holder.connect();
      await holder.query('select pg_advisory_lock($1::bigint)', ['4300113014']);
      const t0 = Date.now();
      await assert.rejects(ensureSchema(c, { deadlineMs: 600, queryMs: 2000 }), (e: Error) => /schema/.test(e.message) && !/postgres:/.test(e.message));
      assert.ok(Date.now() - t0 < 600 + MARGIN_MS);
      await holder.query('select pg_advisory_unlock($1::bigint)', ['4300113014']);
      await ensureSchema(c, { deadlineMs: 2000 }); // free again: it goes through
    } finally {
      await ends(() => closeAll(run), async () => void (await holder?.end()), () => c.end());
    }
  });
});

test('H6. the key command has deadlines too: a database that stops answering gives one plain line and exit 1, within the deadline', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const proxy = await startHangProxy(db.port);
    const c = await admin(db);
    try {
      await newKey(c, 'bay-h');
      // the list query is held back after the connection and the schema were made
      proxy.holdOn('order by bay, id', 'before');
      const out: string[] = [];
      const err: string[] = [];
      const t0 = Date.now();
      const code = await runKeys(['list'], { SIM_HUB_DATABASE_URL: via(db, proxy) }, (l) => out.push(l), (l) => err.push(l), { connectMs: 1500, queryMs: 800, totalMs: 4000 });
      assert.equal(code, 1);
      assert.ok(Date.now() - t0 < 4000 + MARGIN_MS, `ended after ${Date.now() - t0} ms`);
      assert.equal(err.length, 1);
      assert.match(err[0]!, /did not answer/);
      assert.deepEqual(out, []);
      assert.ok(!err.join('\n').includes('postgres://') && !err.join('\n').includes(String(db.port)), 'no address in the line');

      // a database that does not answer at all from the start: the connect deadline
      const dead = await startHangProxy(db.port);
      dead.hang();
      const err2: string[] = [];
      const t1 = Date.now();
      const code2 = await runKeys(['list'], { SIM_HUB_DATABASE_URL: via(db, dead) }, () => undefined, (l) => err2.push(l), { connectMs: 800, queryMs: 800, totalMs: 4000 });
      await dead.close();
      assert.equal(code2, 1);
      assert.ok(Date.now() - t1 < 800 + MARGIN_MS);
      assert.equal(err2.length, 1);
    } finally {
      await ends(() => c.end(), () => proxy.close());
    }
  });
});
