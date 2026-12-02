// Card 13, fix round 7, sitting B, item 1: the read-back at start is bounded by its BYTES as well as its posts, so that no page of it can outlast the writer's own
// statement deadline (statement_timeout, 5 s). The rule for the family: every statement of the writer reads or writes a bounded amount, set so that at a stated
// slowest rate it ends well inside the statement's deadline. The posts here are put straight into the table (as an earlier run of the server would have left them),
// with made-up padding that does not compress (a stored text is compressed by the database; the bytes sent to the server are the raw ones).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { copies, admin, closeAll, expectEnd, expectedView, getRounds, newKey, startHosted, STREAM_A, until, withDatabase, type Running } from './hosted-helper.js';
import type { ShotRecord } from '../core/src/index.js';

const MIB = 1024 * 1024;
/** The largest body the hosted server takes (hosted.ts HOSTED_MAX_BODY_BYTES), written out so that this file does not depend on the new exports. */
const LARGEST_BODY = 16 * MIB;

/** One record of the made-up size: the fields the library checks, taken from a recorded shot, and `padChars` characters of padding that do not compress. */
function record(i: number, padChars: number): Record<string, unknown> {
  const t = copies[2]!.records[0]!;
  return {
    ShotID: `ZZTEST-PAGE-${String(i).padStart(5, '0')}`,
    UserGuid: t.UserGuid,
    PlayerName: 'ZZTEST-A',
    CourseKey: t.CourseKey,
    RoundID: 90,
    Hole: 1 + (i % 18),
    HoleShot: 1 + Math.floor(i / 18),
    HolePar: t.HolePar,
    HoleResult: 0,
    ShotResult: t.ShotResult,
    Pad: padChars === 0 ? '' : randomBytes(Math.ceil((padChars * 3) / 4)).toString('base64').slice(0, padChars),
  };
}

async function putPosts(c: pg.Client, bay: string, lists: Array<Array<Record<string, unknown>>>): Promise<number> {
  let total = 0;
  for (let i = 0; i < lists.length; i++) {
    const text = JSON.stringify(lists[i]);
    total += Buffer.byteLength(text);
    await c.query('insert into sim_posts (bay, stream, post, records) values ($1, $2, $3, $4)', [bay, STREAM_A, i + 1, text]);
  }
  return total;
}

async function storedBytes(c: pg.Client): Promise<number> {
  return Number(((await c.query('select coalesce(sum(octet_length(records)), 0) as n from sim_posts')).rows[0] as { n: string }).n);
}

test('PG1. a read-back of posts many times the budget is read whole and in order, and no page holds more bytes than the budget', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    try {
      const key = await newKey(c, 'bay-big');
      const budget = 4 * MIB;
      const lists = Array.from({ length: 48 }, (_, i) => [record(i, 1_000_000)]);
      const total = await putPosts(c, 'bay-big', lists);
      assert.equal(total, await storedBytes(c));
      assert.ok(total > 10 * budget, `the posts are many times the budget (${total} bytes against ${budget})`);

      const pages: Array<{ posts: number; bytes: number }> = [];
      run = await startHosted(db, { readBackPageBytes: budget, hooks: { page: (p) => pages.push(p) } }, false);
      await run.hosted.whenReady();
      assert.ok(pages.length >= 12, `the read-back took ${pages.length} pages, not one`);
      for (const p of pages) assert.ok(p.bytes <= budget, `a page of ${p.posts} posts holds ${p.bytes} bytes, over the budget ${budget}`);
      assert.equal(pages.reduce((n, p) => n + p.posts, 0), 48, 'every post was in a page, once');
      assert.equal(pages.reduce((n, p) => n + p.bytes, 0), total, 'every byte was in a page, once');
      assert.ok(run.lines.log.includes('hosted: ready, 48 posts read back for 1 bays'));
      const got = await getRounds(run.base, 'bay-big', key);
      assert.equal(got.status, 200);
      assert.equal(got.text, expectedView(lists as unknown as ShotRecord[][]), 'what was read back is every post, in order');
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('PG2. a lone post of the largest size the server takes is read back, with the default budget and with a budget below it (a page always holds at least one post)', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    try {
      const key = await newKey(c, 'bay-big');
      // a body at the limit: {"records":[ ... ]} is 12 bytes of frame around the records
      const frame = Buffer.byteLength(JSON.stringify({ records: [] })) - 2;
      const probe = Buffer.byteLength(JSON.stringify(record(0, 0)));
      const largest = [record(0, LARGEST_BODY - frame - probe - 2)];
      const small = [record(1, 10)];
      const lists = [largest, small];
      await putPosts(c, 'bay-big', lists);
      const biggest = Number(((await c.query('select max(octet_length(records)) as n from sim_posts')).rows[0] as { n: string }).n);
      assert.ok(biggest > LARGEST_BODY - 4096 && biggest <= LARGEST_BODY, `the lone post is the largest the server takes (${biggest} bytes)`);

      for (const budget of [undefined, MIB]) {
        const pages: Array<{ posts: number; bytes: number }> = [];
        run = await startHosted(db, { ...(budget === undefined ? {} : { readBackPageBytes: budget }), hooks: { page: (p) => pages.push(p) } }, false);
        await run.hosted.whenReady();
        assert.equal(pages.reduce((n, p) => n + p.posts, 0), 2, `budget ${budget ?? 'default'}: both posts were read`);
        if (budget !== undefined) assert.deepEqual(pages.map((p) => p.posts), [1, 1], 'a budget below the post: the post is a page of its own');
        const got = await getRounds(run.base, 'bay-big', key);
        assert.equal(got.status, 200);
        assert.equal(got.text, expectedView(lists as unknown as ShotRecord[][]), `budget ${budget ?? 'default'}: the lone largest post and the next are in the view`);
        await closeAll(run);
        run = undefined;
      }
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('PG3. with a statement_timeout that one 200-post page of these posts would NOT meet and a budget-bounded page does, the server becomes ready (the old paging ends every start with 57014)', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    try {
      const lists = Array.from({ length: 120 }, (_, i) => [record(i, 1_000_000)]);
      const total = await putPosts(c, 'bay-big', lists);
      assert.ok(total > 100 * MIB);
      // what the whole read costs here: the least of three tries (a cold first one is slower than a warm one, and the limit is set from the fastest)
      const everything = 'select seq, bay, stream, records from sim_posts where seq > 0::bigint order by seq limit 200';
      let whole = Infinity;
      for (let i = 0; i < 3; i++) {
        const t0 = Date.now();
        await c.query(everything);
        whole = Math.min(whole, Date.now() - t0);
      }
      assert.ok(whole >= 60, `reading all 120 posts at once takes ${whole} ms here, enough to set a limit under`);
      const statementMs = Math.floor(whole / 2);
      // premise: the old page (everything, 200 posts at most) does not meet that limit on a session set the way the writer's is
      const probe = new pg.Client({ connectionString: `postgres://${db.user}:${db.password}@127.0.0.1:${db.port}/${db.database}` });
      await probe.connect();
      try {
        await probe.query(`set statement_timeout = ${statementMs}`);
        await assert.rejects(() => probe.query(everything), (e: { code?: string }) => e.code === '57014', 'one page of everything is cancelled by the database at that limit');
      } finally {
        await probe.end();
      }
      const pages: Array<{ posts: number; bytes: number }> = [];
      run = await startHosted(db, { readBackPageBytes: 8 * MIB, session: { statementMs }, hooks: { page: (p) => pages.push(p) } }, false);
      // started without waiting, so that a server that ends instead of becoming ready is still held here and closed below
      await run.hosted.whenReady();
      assert.equal(run.hosted.state(), 'ready');
      assert.deepEqual(run.exits, []);
      assert.ok(pages.length >= 14, `the posts came in ${pages.length} pages`);
      assert.ok(!run.lines.warn.some((l) => /could not read the posts back/.test(l)));
      assert.ok(run.lines.log.includes('hosted: ready, 120 posts read back for 1 bays'));
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

// ---- round 7, sitting C, item 4 ----

test('PG4. the page budget the service really runs with: a server started with no page option (as main.ts starts it) reports 200 posts and 32 MiB, and reads posts over that budget in pages that hold no more', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    try {
      // five posts of about 7.6 MiB: 38 MiB in all, over the 32 MiB budget, so a server that really pages by the default reads them in at least two pages
      const lists = Array.from({ length: 5 }, (_, i) => [record(i, 8_000_000)]);
      await putPosts(c, 'bay-big', lists);
      const pages: Array<{ posts: number; bytes: number }> = [];
      // no readBackPageBytes: the options main.ts passes (the database address and the port) leave the page budget to the server's own default
      run = await startHosted(db, { hooks: { page: (p) => pages.push(p) } }, false);
      await run.hosted.whenReady();
      assert.deepEqual(run.hosted.readBackPage(), { posts: 200, bytes: 32 * MIB }, 'what the server reports for its read-back page: 200 posts and 32 MiB');
      assert.ok(pages.length >= 2, `the posts were read in ${pages.length} page(s): the default budget cuts them`);
      for (const p of pages) assert.ok(p.bytes <= 32 * MIB || p.posts === 1, `a page of ${p.posts} posts holds ${p.bytes} bytes, over the default budget`);
      assert.equal(pages.reduce((n, p) => n + p.posts, 0), 5);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('PG5. a page that cannot be read inside the statement_timeout ends the server with exit 1 and the very line the papers tell the operator to look for, the SQLSTATE included', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    try {
      const lists = Array.from({ length: 120 }, (_, i) => [record(i, 1_000_000)]);
      await putPosts(c, 'bay-big', lists);
      // the limit is set from what the whole read costs here (the least of three tries), as PG3 does, and a budget above the limit puts every post into one page
      const everything = 'select seq, bay, stream, records from sim_posts where seq > 0::bigint order by seq limit 200';
      let whole = Infinity;
      for (let i = 0; i < 3; i++) {
        const t0 = Date.now();
        await c.query(everything);
        whole = Math.min(whole, Date.now() - t0);
      }
      assert.ok(whole >= 60, `reading all 120 posts at once takes ${whole} ms here, enough to set a limit under`);
      const statementMs = Math.floor(whole / 2);
      run = await startHosted(db, { readBackPageBytes: 1000 * MIB, session: { statementMs } }, false);
      expectEnd(run); // the page is cancelled by the database, on purpose
      await until('the server to end', () => run!.exits.length > 0, 60_000);
      assert.deepEqual(run.exits, [1]);
      assert.deepEqual(run.lines.warn.filter((l) => /could not read the posts back/.test(l)), ['hosted server is ending: could not read the posts back (57014)']);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
