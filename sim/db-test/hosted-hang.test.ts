// No wait on the database without a deadline (the outside reviewer's first P2 on pull request 7).
// Every test puts a TCP proxy of its own between the server and the embedded Postgres; the proxy can stop forwarding, both
// ways, while keeping both sockets open, which is how a network that stops carrying packets looks to both ends.
// The numbers here are small so the tests are quick; the defaults the server really runs with are in hosted.ts and the papers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { RoundBook } from '../core/src/index.js';
import { DEFAULT_SESSION_LIMITS, ensureSchema, sessionSettings } from '../hub/src/hosted-db.js';
import { runKeys } from '../hub/src/keys-cli.js';
import type { HostedOptions } from '../hub/src/hosted.js';
import { startHangProxy, type HangProxy } from './hang-proxy.js';
import { admin, closeAll, copies, expectEnd, getRounds, newKey, pause, postCount, postShots, raw, startHosted, STREAM_A, until, urlOf, withDatabase, type Running } from './hosted-helper.js';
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
      expectEnd(first);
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
      expectEnd(first); // it is ended by the hang below, on purpose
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
      run = await startHosted(db, { ...quick, session: { idleSessionMs: 7000, idleInTransactionMs: 6000, keepaliveIdleS: 11, keepaliveIntervalS: 4, keepaliveCount: 5, tcpUserTimeoutMs: 12_000, statementMs: 4000, lockMs: 2500, connectionCheckMs: 0 } });
      // with nothing set, a server runs with the documented defaults
      const { createHosted } = await import('../hub/src/hosted.js');
      const d = createHosted({ databaseUrl: 'postgres://unused' }).deadlines();
      assert.deepEqual([d.postDeadlineMs, d.queryDeadlineMs, d.pingEveryMs, d.pingDeadlineMs, d.lookupDeadlineMs, d.healthDeadlineMs, d.schemaDeadlineMs], [5000, 10_000, 3000, 5000, 3000, 3000, 15_000]);
      const s = await run.hosted.writerSettings();
      assert.equal(s.tcp_keepalives_idle, '11');
      assert.equal(s.tcp_keepalives_interval, '4');
      assert.equal(s.tcp_keepalives_count, '5');
      assert.equal(s.idle_in_transaction_session_timeout, '6000');
      assert.equal(s.idle_session_timeout, '7000');
      // round 7: the database's own deadline for a statement still running or waiting inside it, and for a lock wait
      assert.equal(s.statement_timeout, '4000');
      assert.equal(s.lock_timeout, '2500');
      assert.equal(s.client_connection_check_interval, '0');
      // F1-r6: the writer session also asks for tcp_user_timeout (Postgres 12 or later, under the floor), so that a session stuck SENDING to a dead writer is dropped.
      // It is a Linux setting: whether this database can hold it is asked of the database itself, and the test says plainly which it is.
      assert.equal(DEFAULT_SESSION_LIMITS.tcpUserTimeoutMs, 12_000, 'the default is 12 s (round 7 C: 5 s statement + 12 s + 2 s retry = 19 s)');
      assert.deepEqual(sessionSettings({ ...DEFAULT_SESSION_LIMITS, tcpUserTimeoutMs: 12_000 }).find(([n]) => n === 'tcp_user_timeout'), ['tcp_user_timeout', '12000'], 'the server asks for it');
      assert.equal((await c.query("select set_config('tcp_user_timeout', '0', false) as v")).rows[0]!.v, '0');
      const held = (await c.query("select set_config('tcp_user_timeout', '1000', false) as v")).rows[0]!.v === '1000';
      assert.equal(s.tcp_user_timeout, held ? '12000' : '0', held ? 'the database holds the setting the writer session asked for' : 'this database cannot hold the setting: it reads back as 0');
      console.log(`H5: this database ${held ? 'HOLDS' : 'does NOT hold (a Windows database)'} tcp_user_timeout: the writer session read back ${s.tcp_user_timeout}`);
      await c.query('reset tcp_user_timeout');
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

/** A post's records padded to about `bytes`: the shot records of a real copy, repeated, so a post read back at the start is a big page of valid records. */
function padded(bytes: number): string {
  const one = copies[0]!.records.slice(0, 1);
  const unit = JSON.stringify(one).length;
  return JSON.stringify(Array.from({ length: Math.ceil(bytes / unit) }, () => one[0]));
}

// the papers' numbers, not scaled ones: tcp_user_timeout 12 s, and a second copy holds the lock within 20 s
const TCP_USER_MS = 12_000;
const LET_GO_LIMIT_MS = 20_000;

test('H7. F1-r6, review 6 case B: a writer that dies while the database is SENDING it a read-back page larger than the socket buffers is let go within the stated time too (the release part is skipped where the database cannot hold tcp_user_timeout)', { timeout: 240_000 }, async (t) => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const proxy = await startHangProxy(db.port);
    let first: Running | undefined;
    let second: Running | undefined;
    try {
      // a read-back page the database cannot put into the socket buffers: 60 posts of about 400 KB
      const big = padded(400_000);
      for (let i = 1; i <= 60; i++) await c.query('insert into sim_posts (bay, stream, post, records) values ($1, $2, $3, $4)', ['bay-9', 'zzzzzzzzzzzzzzzz', i, big]);
      const held = (await c.query("select set_config('tcp_user_timeout', '1000', false) as v")).rows[0]!.v === '1000';
      await c.query('reset tcp_user_timeout');

      // the proxy stops READING both ways when the read-back is asked for, and keeps both sockets open: the database blocks in its send
      // (round 7 B: the read-back page is now asked for by its own statement, after a first statement that reads only the sizes; the stall is on the page's)
      proxy.stallOn('seq <= $2::bigint');
      const t0 = Date.now();
      first = await startHosted(db, { ...quick, databaseUrl: via(db, proxy), queryDeadlineMs: 2500, session: { ...quick.session, tcpUserTimeoutMs: TCP_USER_MS } }, false);
      expectEnd(first); // the read-back's deadline ends it, on purpose
      await until('the stalled read-back to end the first copy', () => first!.exits.length > 0, 15_000);
      assert.equal(proxy.fired(), true, 'the proxy stalled when the read-back was asked for');
      assert.ok(first.lines.warn.some((l) => /could not read the posts back/.test(l)), 'it ended in the read-back');
      await first.hosted.close();
      const tDead = Date.now();

      // the premise (its own check, and it passes on every database): the dead writer's session is ACTIVE, waiting to write to a client that no longer reads
      // (neither idle timeout applies to it)
      await t.test('H7 premise: the session of the dead writer is active and blocked in its send, not idle', async () => {
        const act = (await c.query("select state, wait_event from pg_stat_activity where query like '%seq <= $2::bigint%' and pid <> pg_backend_pid()")).rows as Array<{ state: string; wait_event: string }>;
        assert.equal(act.length, 1, 'the session of the dead writer is still there');
        assert.deepEqual([act[0]!.state, act[0]!.wait_event], ['active', 'ClientWrite'], 'blocked in its send, not idle');
      });

      // the release (its own check): where the database cannot hold tcp_user_timeout (a Windows build takes the setting and reads it back as 0) nothing here can
      // let the session go, so this is SKIPPED with its reason, never passed. It needs a Linux database (the hosted service's).
      await t.test(
        `H7 release: a second copy takes the writer lock within ${LET_GO_LIMIT_MS} ms of the stalled writer's death (tcp_user_timeout ${TCP_USER_MS} ms)`,
        { skip: held ? false : 'this database does not hold tcp_user_timeout (a Windows build reads it back as 0), so the release was NOT checked here; it needs a Linux database' },
        async () => {
          second = await startHosted(db, { ...quick, databaseUrl: urlOf(db) }, false);
          await until('the second copy to hold the writer lock', () => second!.lines.log.some((l) => /holding the writer lock/.test(l)), LET_GO_LIMIT_MS);
          const waited = Date.now() - tDead;
          assert.ok(waited < LET_GO_LIMIT_MS, `the second copy held the lock ${waited} ms after the first ended (limit ${LET_GO_LIMIT_MS})`);
          await second.hosted.whenReady();
          console.log(`H7: tcp_user_timeout acted: the second copy took the lock ${waited} ms after the stalled writer died`);
        },
      );
    } finally {
      await ends(() => closeAll(first, second), () => c.end(), () => proxy.close());
    }
  });
});

test('H8. the idle writer is pinged by a ping that never starts while a post is being written or another ping is in flight', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const proxy = await startHangProxy(db.port);
    const c = await admin(db);
    let first: Running | undefined;
    let second: Running | undefined;
    try {
      const key = await newKey(c, 'bay-h');
      // 1. a post in flight: the commit is held 1.2 s by the test's own hook; pings every 100 ms must stay away for all of it, then go on
      let inCommit = false;
      second = await startHosted(db, {
        ...quick,
        databaseUrl: via(db, proxy),
        pingEveryMs: 100,
        pingDeadlineMs: 5000,
        postDeadlineMs: 20_000,
        hooks: {
          commit: async (client) => {
            inCommit = true;
            await pause(1200);
            await client.query('COMMIT');
            inCommit = false;
          },
        },
      });
      await until('pings to be sent while idle', () => proxy.seen('writer_ping') >= 3, 5000);
      const posting = postShots(second.base, 'bay-h', key, STREAM_A, 1, copies[0]!.records);
      await until('the commit to be pending', () => inCommit, 5000);
      const during0 = proxy.seen('writer_ping');
      await pause(900);
      assert.equal(proxy.seen('writer_ping'), during0, 'no ping starts while a post is being written');
      assert.equal((await posting).status, 200);
      await until('pings to go on after the post', () => proxy.seen('writer_ping') > during0, 3000);
      await closeAll(second);

      // 2. a ping in flight: with the network hung, the first ping waits for its answer and no second one is sent behind it
      first = await startHosted(db, { ...quick, databaseUrl: via(db, proxy), pingEveryMs: 100, pingDeadlineMs: 2500 });
      expectEnd(first); // the hung ping ends it, on purpose
      await pause(300);
      const before = proxy.seen('writer_ping');
      proxy.hang();
      await pause(1200);
      assert.ok(proxy.seen('writer_ping') - before <= 1, `at most one ping was sent into the hang, not one every 100 ms (sent ${proxy.seen('writer_ping') - before})`);
    } finally {
      await ends(() => closeAll(first, second), () => c.end(), () => proxy.close());
    }
  });
});

test('H9. a pool connection dropped hard while a key lookup is in flight is a 503, not the end of the process; the next lookup is answered on a new connection', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const proxy = await startHangProxy(db.port);
    const c = await admin(db);
    let run: Running | undefined;
    try {
      const key = await newKey(c, 'bay-p');
      run = await startHosted(db, { ...quick, databaseUrl: via(db, proxy), pingEveryMs: 600_000, postDeadlineMs: 60_000, lookupDeadlineMs: 8000, healthEveryMs: 600_000 });
      assert.equal((await getRounds(run.base, 'bay-p', key)).status, 200);

      // the lookup is in flight (the network holds the statement), and the pool's socket is closed hard under it
      proxy.hang();
      const t0 = Date.now();
      const pending = getRounds(run.base, 'bay-p', key);
      await pause(400);
      assert.ok(proxy.dropConnectionsThatSent('from sim_keys') >= 1, 'a pool connection was dropped');
      const g = await pending;
      assert.equal(g.status, 503, 'the caller is told 503');
      assert.ok(Date.now() - t0 < 6000, `answered at once (after ${Date.now() - t0} ms), not at the lookup deadline`);
      assert.deepEqual(run.exits, [], 'the process was not asked to end');
      assert.ok(!run.lines.warn.some((l) => /hosted server is ending/.test(l)));

      // the next lookup is answered, and so on a connection that is alive: the dropped one was destroyed, never handed out again (a dead one cannot answer)
      proxy.heal();
      const asked = proxy.seen('select bay from sim_keys');
      assert.equal((await getRounds(run.base, 'bay-p', key)).status, 200);
      assert.ok(proxy.seen('select bay from sim_keys') > asked, 'the lookup reached the database');
      assert.deepEqual(run.exits, []);
    } finally {
      await ends(() => closeAll(run), () => c.end(), () => proxy.close());
    }
  });
});

test('H10. the session settings the server runs with, nothing set, are exactly the nine numbers the papers give (and the writer session holds them)', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    try {
      // `session: undefined`: this is the server as the service runs it (the helper hands in deadlines, and roomy statement and lock deadlines unless told not to)
      run = await startHosted(db, { session: undefined });
      // what the server asks for (keepalives 10 s / 5 s / 3 probes, a transaction idle 10 s, a session idle 12 s, tcp_user_timeout 12 s, a statement 5 s, a lock wait 3 s,
      // the connection check every 2 s): the papers' numbers, in words
      assert.deepEqual(run.hosted.sessionAsked(), [
        ['tcp_keepalives_idle', '10'],
        ['tcp_keepalives_interval', '5'],
        ['tcp_keepalives_count', '3'],
        ['tcp_user_timeout', '12000'],
        ['idle_in_transaction_session_timeout', '10000'],
        ['idle_session_timeout', '12000'],
        ['statement_timeout', '5000'],
        ['lock_timeout', '3000'],
        ['client_connection_check_interval', '2000'],
      ]);
      // and the writer's own session, asked of the database, holds them (tcp_user_timeout only where the database can hold it: a Windows one reads 0)
      const s = await run.hosted.writerSettings();
      const held = (await c.query("select set_config('tcp_user_timeout', '1000', false) as v")).rows[0]!.v === '1000';
      await c.query('reset tcp_user_timeout');
      const checkHeld = await holdsConnectionCheck(c);
      assert.deepEqual(
        [s.tcp_keepalives_idle, s.tcp_keepalives_interval, s.tcp_keepalives_count, s.idle_in_transaction_session_timeout, s.idle_session_timeout, s.statement_timeout, s.lock_timeout, s.tcp_user_timeout, s.client_connection_check_interval],
        ['10', '5', '3', '10000', '12000', '5000', '3000', held ? '12000' : '0', checkHeld ? '2000' : '0'],
      );
      // a database that cannot hold client_connection_check_interval does not end the server (it is optional, never a floor); the deploy log says which limits are held
      assert.deepEqual(run.exits, []);
      assert.ok(run.lines.log.includes(`hosted: session limits: tcp_user_timeout ${held ? 'held' : 'NOT held'}, client_connection_check_interval ${checkHeld ? 'held' : 'NOT held'} (a limit the database does not hold is not in force; the other limits are)`), 'the log line says which are held');
    } finally {
      await ends(() => closeAll(run), () => c.end());
    }
  });
});

// ---- round 7: a writer statement still running or waiting INSIDE Postgres after our side has given up ----
// The outside reviewer's P2: the idle timeouts and the TCP limits do not bound a statement that is still running or waiting in the database. The writer
// session now also sets statement_timeout and lock_timeout (and, where the database can hold it, client_connection_check_interval). Each test holds a writer
// statement inside the database (a lock another session holds, or pg_sleep), makes the server give up and end, and shows that the DATABASE ends the statement
// and lets go of the advisory lock, so that a second copy takes the writer lock within the bound the test states. The numbers are smaller than the real ones
// (the real defaults are asserted by H10, and the sums by D4).
const R7_POST_MS = 1500;
const R7_STATEMENT_MS = 3000;
const R7_LOCK_MS = 2500;
const R7_IDLE_TX_MS = 2000;
const R7_IDLE_SESSION_MS = 3000;

/** True where this database can hold client_connection_check_interval (Linux, Postgres 14 or later); a Windows build refuses any value but 0. */
async function holdsConnectionCheck(c: pg.Client): Promise<boolean> {
  try {
    const v = (await c.query("select set_config('client_connection_check_interval', '1000', false) as v")).rows[0]!.v;
    await c.query('reset client_connection_check_interval');
    return v !== '0' && v !== '0ms';
  } catch {
    return false;
  }
}

type HeldKind = 'lock behind a silent network' | 'sleep behind a silent network' | 'lock, socket closed' | 'sleep, socket closed, connection check';

async function heldInside(kind: HeldKind): Promise<void> {
  await withDatabase(async (db) => {
    const proxy = await startHangProxy(db.port);
    const c = await admin(db);
    const silent = kind.endsWith('behind a silent network');
    const waitsOnLock = kind.startsWith('lock');
    let holder: pg.Client | undefined;
    let first: Running | undefined;
    let second: Running | undefined;
    try {
      const key = await newKey(c, 'bay-h');
      const session = {
        ...quick.session,
        idleSessionMs: R7_IDLE_SESSION_MS,
        idleInTransactionMs: R7_IDLE_TX_MS,
        statementMs: kind === 'sleep, socket closed, connection check' ? 60_000 : R7_STATEMENT_MS,
        lockMs: R7_LOCK_MS,
        connectionCheckMs: kind === 'sleep, socket closed, connection check' ? 500 : 0,
      };
      first = await startHosted(db, {
        ...quick,
        databaseUrl: silent ? via(db, proxy) : urlOf(db),
        postDeadlineMs: R7_POST_MS,
        pingEveryMs: 600_000,
        queryDeadlineMs: 20_000,
        session,
        // the sleep: inside the post's transaction, on the writer's own session, in the place the commit would be
        hooks: waitsOnLock
          ? undefined
          : {
              commit: async (w) => {
                await w.query('select pg_sleep(120)').catch(() => undefined);
              },
            },
      });
      expectEnd(first);
      if (waitsOnLock) {
        // another session holds the table: the writer's insert waits for it inside the database, for as long as the other session holds it
        holder = new pg.Client({ connectionString: urlOf(db) });
        await holder.connect();
        await holder.query('begin');
        await holder.query('lock table sim_posts in share mode');
      }
      const t0 = Date.now();
      const posting = postShots(first.base, 'bay-h', key, STREAM_A, 1, copies[0]!.records);
      // premise: the writer's statement is held INSIDE the database (a lock wait, or a running pg_sleep), not on our side
      const where = waitsOnLock ? "wait_event_type = 'Lock' and query like 'insert into sim_posts%'" : "state = 'active' and query like 'select pg_sleep%'";
      await until('the writer statement to be held inside the database', async () => (await c.query(`select 1 from pg_stat_activity where ${where} and pid <> pg_backend_pid()`)).rows.length === 1, 1200);
      if (silent) proxy.hang(); // from here the network carries nothing and no close reaches the database
      const out = await posting;
      assert.equal(out.status, 503, 'the caller is told 503 at our own deadline');
      assert.notEqual(out.status, 200);
      await until('the process to be told to end', () => first!.exits.length > 0, 5000);
      await first.hosted.close(); // our side is gone: its socket is destroyed (and, behind a silent network, the database is not told)

      // the DATABASE ends the statement by its own setting and lets go of the lock the writer held: a second copy takes the writer lock within the bound
      second = await startHosted(db, { ...quick, databaseUrl: urlOf(db), session: { statementMs: 60_000, lockMs: 60_000 } }, false);
      const bound =
        kind === 'sleep, socket closed, connection check'
          ? 500 + 3000 // the check interval and a margin: far under the statement's own 60 s
          : kind === 'lock, socket closed'
            ? R7_LOCK_MS + 3500 // the lock wait ends, the answer cannot be sent, the session ends
            : (waitsOnLock ? R7_LOCK_MS : R7_STATEMENT_MS) + R7_IDLE_TX_MS + 3500; // the statement ends, the session is idle in an aborted transaction, which the database ends
      await until('a second copy to take the writer lock', () => second!.lines.log.some((l) => /holding the writer lock/.test(l)), bound);
      const waited = Date.now() - t0;
      assert.ok(waited < bound, `the second copy held the lock after ${waited} ms (bound ${bound})`);
      await second.hosted.whenReady();
      // and the database has nothing of the first copy's write: nothing was committed, and once the other session lets go the next try is taken as new
      await holder?.query('rollback');
      assert.equal(await postCount(c), 0, 'nothing of the held write was committed');
      const again = await postShots(second.base, 'bay-h', key, STREAM_A, 1, copies[0]!.records);
      assert.equal(again.status, 200);
      assert.equal(await postCount(c), 1);
      console.log(`H11 (${kind}): a second copy took the writer lock ${waited} ms after the held statement began (bound ${bound})`);
    } finally {
      await ends(async () => void (await holder?.query('rollback').catch(() => undefined)), async () => void (await holder?.end()), () => closeAll(first, second), () => c.end(), () => proxy.close());
    }
  });
}

test('H11. round 7, P2: a writer insert WAITING on a lock inside Postgres, the network silent and our side gone, is ended by the database (at the first of lock_timeout and statement_timeout: H15 shows lock_timeout acting alone); a second copy takes the writer lock within the bound', { timeout: 120_000 }, async () => {
  await heldInside('lock behind a silent network');
});

test('H12. round 7, P2: a writer statement RUNNING inside Postgres (pg_sleep in the post transaction), the network silent and our side gone, is ended by the database (statement_timeout); a second copy takes the writer lock within the bound', { timeout: 120_000 }, async () => {
  await heldInside('sleep behind a silent network');
});

test('H13. round 7, P2: a writer insert waiting on a lock, its process and socket gone (a plain close), is ended by the database (at the first of lock_timeout and statement_timeout) and a second copy takes the writer lock', { timeout: 120_000 }, async () => {
  await heldInside('lock, socket closed');
});

test('H14. round 7, P2: where the database holds client_connection_check_interval (Linux), a running statement of a writer whose socket was closed is ended within the check interval, long before statement_timeout (the release part is skipped where the database cannot hold it)', { timeout: 120_000 }, async (t) => {
  let held = false;
  await withDatabase(async (db) => {
    const c = await admin(db);
    try {
      held = await holdsConnectionCheck(c);
    } finally {
      await c.end();
    }
  });
  console.log(`H14: this database ${held ? 'HOLDS' : 'does NOT hold (a Windows database refuses any value but 0)'} client_connection_check_interval`);
  await t.test(
    'H14 release: the check interval ends the session of a writer whose socket is closed',
    { skip: held ? false : 'this database does not hold client_connection_check_interval (a Windows build refuses it), so the release was NOT checked here; it needs a Linux database' },
    async () => {
      await heldInside('sleep, socket closed, connection check');
    },
  );
  // and where the database cannot hold it, the server runs without it and says so: it is never a floor, and never claimed to act (H10 reads the line)
  await t.test('H14 server: a database that refuses the setting does not end the server and the line says it is not held', async () => {
    await withDatabase(async (db) => {
      const c = await admin(db);
      let run: Running | undefined;
      try {
        run = await startHosted(db, { session: undefined });
        const line = run.lines.log.find((l) => /session limits:/.test(l));
        assert.ok(line, 'the server says which limits the database holds');
        assert.match(line!, /client_connection_check_interval (held|NOT held)/);
        const heldHere = await holdsConnectionCheck(c);
        assert.equal(/client_connection_check_interval held/.test(line!), heldHere, 'the line is true of this database');
        assert.deepEqual(run.exits, [], 'a refused optional setting does not end the server');
      } finally {
        await ends(() => closeAll(run), () => c.end());
      }
    });
  });
});

// ---- round 7, sitting B (review 7, findings 2 and 4) ----
test('H15. lock_timeout acts: a writer insert waiting on a lock another session holds is ended by the database at lock_timeout, with the database\'s own lock-timeout error (55P03), long before statement_timeout would end it', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let holder: pg.Client | undefined;
    let first: Running | undefined;
    try {
      const key = await newKey(c, 'bay-h');
      const LOCK_MS = 1000;
      const STATEMENT_MS = 15_000;
      // our own deadlines are far above both: only the database can end the wait
      first = await startHosted(db, { ...quick, postDeadlineMs: 30_000, queryDeadlineMs: 30_000, pingEveryMs: 600_000, session: { ...quick.session, statementMs: STATEMENT_MS, lockMs: LOCK_MS } });
      expectEnd(first);
      holder = new pg.Client({ connectionString: urlOf(db) });
      await holder.connect();
      await holder.query('begin');
      await holder.query('lock table sim_posts in share mode');
      const t0 = Date.now();
      const out = await postShots(first.base, 'bay-h', key, STREAM_A, 1, copies[0]!.records);
      const took = Date.now() - t0;
      assert.equal(out.status, 503, 'the caller is told 503');
      // the database's own answer: the writer's insert was refused for waiting on the lock (SQLSTATE 55P03 is lock_not_available); statement_timeout would say 57014
      assert.ok(first.lines.warn.some((l) => /hosted server is ending: a commit failed or its outcome is not known \(55P03\)/.test(l)), `the ending line names the database's lock-timeout error: ${first.lines.warn.join(' / ')}`);
      assert.ok(took >= LOCK_MS - 100, `the wait lasted the lock limit (${took} ms)`);
      assert.ok(took < STATEMENT_MS / 3, `and was ended long before statement_timeout (${took} ms against ${STATEMENT_MS} ms)`);
      // the lock was still held when it ended: it was lock_timeout, not the other session letting go
      assert.equal(((await holder.query("select count(*)::int as n from pg_locks where locktype = 'relation' and mode = 'ShareLock' and granted")).rows[0] as { n: number }).n >= 1, true);
      assert.equal(await postCount(c), 0);
    } finally {
      await ends(async () => void (await holder?.query('rollback').catch(() => undefined)), async () => void (await holder?.end()), () => closeAll(first), () => c.end());
    }
  });
});

test('H16. a statement held inside Postgres OUTSIDE a transaction (a page of the read-back, waiting on a lock), the network silent and our side gone: statement_timeout ends it, the session is then idle until idle_session_timeout, and a second copy takes the writer lock after both (the longest case: statement 5 s + idle 12 s + the second copy\'s next try 2 s = 19 s with the real values)', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const proxy = await startHangProxy(db.port);
    const c = await admin(db);
    let holder: pg.Client | undefined;
    let first: Running | undefined;
    let second: Running | undefined;
    try {
      // scaled values with the real defaults asserted elsewhere (H10 for the settings, D4 for the sum): statement 3 s, idle 3 s
      const STATEMENT_MS = 3000;
      const IDLE_MS = 3000;
      holder = new pg.Client({ connectionString: urlOf(db) });
      await holder.connect();
      await holder.query('begin');
      await holder.query('lock table sim_posts in access exclusive mode');
      // the first copy's read-back page waits behind that lock, outside any transaction; lock_timeout is above the statement's, so it is statement_timeout that acts
      first = await startHosted(
        db,
        { ...quick, databaseUrl: via(db, proxy), queryDeadlineMs: 30_000, pingEveryMs: 600_000, session: { ...quick.session, idleSessionMs: IDLE_MS, idleInTransactionMs: IDLE_TX_MS, statementMs: STATEMENT_MS, lockMs: 60_000, connectionCheckMs: 0 } },
        false,
      );
      expectEnd(first);
      const held = "select (query_start = xact_start) as alone from pg_stat_activity where wait_event_type = 'Lock' and query like 'select seq, %from sim_posts%' and pid <> pg_backend_pid()";
      await until('the read-back statement to be held inside the database', async () => (await c.query(held)).rows.length === 1, 10_000);
      assert.equal(((await c.query(held)).rows[0] as { alone: boolean }).alone, true, 'premise: the held statement is its own transaction (it is outside any BEGIN)');
      const t0 = Date.now();
      proxy.hang(); // from here the network carries nothing and no close reaches the database
      await first.hosted.close(); // our side is gone
      second = await startHosted(db, { ...quick, databaseUrl: urlOf(db), session: { statementMs: 60_000, lockMs: 60_000 } }, false);
      const bound = STATEMENT_MS + IDLE_MS + 3500;
      await until('a second copy to take the writer lock', () => second!.lines.log.some((l) => /holding the writer lock/.test(l)), bound);
      const waited = Date.now() - t0;
      assert.ok(waited < bound, `the second copy held the lock after ${waited} ms (bound ${bound})`);
      // after BOTH the statement's end and the idle tail: not at the statement's end alone, and not at the socket's close (nobody told the database)
      assert.ok(waited >= STATEMENT_MS + IDLE_MS - 1500, `the lock was let go only after the statement and the idle tail (${waited} ms)`);
      await holder.query('rollback');
      await second.hosted.whenReady();
      console.log(`H16: a second copy took the writer lock ${waited} ms after the held read-back statement began (bound ${bound})`);
    } finally {
      await ends(async () => void (await holder?.query('rollback').catch(() => undefined)), async () => void (await holder?.end()), () => closeAll(first, second), () => c.end(), () => proxy.close());
    }
  });
});
