// Card 13, fix round 2, sitting B1, item 15: the bay program cuts a post by bytes as well as by count, against the real hosted server
// (the embedded database, port 0, loopback). The key made here is a test value that lives in the test's memory only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollector, MAX_POST_BYTES, statusLine, type Collector, type CollectorOptions, type Timer } from '../collector/src/collector.js';
import { createFiles, type Files } from '../collector/src/files.js';
import { admin, closeAll, copies, expectedView, getRounds, newKey, postCount, startHosted, withDatabase } from './hosted-helper.js';

const NO_TIMER: Timer = { setInterval: () => ({}) as ReturnType<typeof setInterval>, clearInterval: () => undefined };
const MIB = 1024 * 1024;

const temps: string[] = [];
function removeTemps(): void {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** Records of made-up size: the fields the library checks, taken from a recorded shot, and `padChars` characters of padding beside them. */
function padded(n: number, padChars: number, prefix: string): Array<Record<string, unknown>> {
  const t = copies[2]!.records[0]!;
  const pad = 'x'.repeat(padChars);
  return Array.from({ length: n }, (_, i) => ({
    ShotID: `${prefix}-SHOT-${String(i).padStart(4, '0')}`,
    UserGuid: t.UserGuid,
    PlayerName: 'ZZTEST-A',
    CourseKey: t.CourseKey,
    RoundID: 77,
    Hole: 1 + (i % 18),
    HoleShot: 1 + Math.floor(i / 18),
    HolePar: t.HolePar,
    HoleResult: 0,
    ShotResult: t.ShotResult,
    Pad: pad,
  }));
}

const bodyBytes = (recs: unknown[]): number => Buffer.byteLength(JSON.stringify({ records: recs }));

/** The count rule alone, then the byte rule: where the cut falls for records waiting in this order. */
function expectedCuts(recs: Array<Record<string, unknown>>): number[] {
  const frame = bodyBytes([]);
  const sizes = recs.map((r) => Buffer.byteLength(JSON.stringify(r)));
  const cuts: number[] = [];
  let i = 0;
  while (i < recs.length) {
    let n = 1;
    let size = frame + sizes[i]!;
    while (i + n < recs.length && n < 200 && size + 1 + sizes[i + n]! <= MAX_POST_BYTES) {
      size += 1 + sizes[i + n]!;
      n++;
    }
    cuts.push(n);
    i += n;
  }
  return cuts;
}

interface Bay {
  dir: string;
  gspro: string;
  data: string;
  clock: { t: number };
  printed: string[];
  make(extra?: Partial<CollectorOptions>): Collector;
  write(recs: unknown[]): void;
  settle(c: Collector): Promise<void>;
}

function bay(base: string, key: string): Bay {
  const dir = mkdtempSync(join(tmpdir(), 'sim-bytes-test-'));
  temps.push(dir);
  const clock = { t: 1_000_000 };
  const b: Bay = {
    dir,
    gspro: join(dir, 'currentRound.dat'),
    data: join(dir, 'data'),
    clock,
    printed: [],
    make(extra = {}) {
      return createCollector({ gsproFile: b.gspro, dataDir: b.data, hubUrl: base, bay: 'bay-4', bayKey: key, now: () => clock.t, timer: NO_TIMER, onStatus: (s) => b.printed.push(statusLine(s)), ...extra });
    },
    write(recs) {
      writeFileSync(b.gspro, JSON.stringify(recs));
    },
    async settle(c) {
      await c.tick();
      for (let turn = 0; turn < 4 && c.status().pending > 0 && c.status().server !== 'folder-refused'; turn++) {
        clock.t += 31_000;
        await c.tick();
      }
    },
  };
  return b;
}

async function storedPosts(c: Awaited<ReturnType<typeof admin>>): Promise<Array<{ post: number; chars: number }>> {
  const rows = (await c.query('select post, length(records) as chars from sim_posts order by seq')).rows as Array<{ post: string | number; chars: string | number }>;
  return rows.map((r) => ({ post: Number(r.post), chars: Number(r.chars) }));
}

test('B1. 200 records of about 100 KB (20 MB, over the server\'s 16 MiB) are sent as posts of at most 1 MiB with consecutive numbers: nothing is refused and the server holds exactly what the library says', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const b = bay(run.base, key);
      const prog = b.make();
      const recs = padded(200, 100_000, 'BG');
      assert.ok(bodyBytes(recs) > 16 * MIB, 'in one post it would be refused whole (413)');
      const cuts = expectedCuts(recs);
      assert.ok(cuts.length >= 3 && cuts.every((n) => n > 1 && n < 200), `the cuts: ${cuts}`);
      b.write(recs);
      await b.settle(prog);
      assert.equal(prog.status().pending, 0);
      assert.equal(prog.status().sent, 200);
      assert.equal(prog.status().refused, 0);
      assert.ok(['up', 'unknown'].includes(prog.status().server), prog.status().server);
      assert.equal(existsSync(join(b.data, 'refused.jsonl')), false, 'nothing in the refused file');
      const posts = await storedPosts(c);
      assert.deepEqual(posts.map((p) => p.post), cuts.map((_, i) => i + 1), 'consecutive numbers');
      for (const p of posts) assert.ok(p.chars + 12 <= MAX_POST_BYTES, `a post of ${p.chars + 12} bytes`);
      assert.equal(run.lines.all().filter((l) => / 409 | 413 /.test(l)).length, 0);
      const got = await getRounds(run.base, 'bay-4', key);
      assert.equal(got.status, 200);
      assert.equal(got.text, expectedView([recs as never]), 'what the library says for the same records');
      await prog.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('B2. the post reaches the server, the mark fails, more shots arrive, the program restarts: the same count goes again under the same number (a repeat the server answers, no 409), then the rest', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const b = bay(run.base, key);
      let sentWrites = 0;
      let failed = 0;
      const real = createFiles(b.data, b.gspro);
      const files = new Proxy(real, {
        get(target, prop: string) {
          const fn = (target as unknown as Record<string, unknown>)[prop];
          if (typeof fn !== 'function') return fn;
          return (...args: unknown[]) => {
            // the writes of sent.json: 1 the stream (before the outbox), 2 the count before the post, 3 the mark after the answer
            if (prop === 'writeData' && args[0] === 'sent.json' && ++sentWrites === 3) {
              failed++;
              throw new Error('disk trouble (injected): the mark after the post');
            }
            return (fn as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }) as Files;
      const first = b.make({ files });
      const recs = padded(120, 100_000, 'RS');
      const cut = expectedCuts(recs)[0]!;
      b.write(recs);
      await first.tick();
      assert.equal(failed, 1, 'the mark failed');
      assert.equal(await postCount(c), 1, 'the post reached the server');
      assert.equal((JSON.parse(readFileSync(join(b.data, 'sent.json'), 'utf8')) as { covers: number }).covers, cut, 'the count on the disk is the post that was sent');
      await first.stop(); // the program ends here
      const more = padded(40, 100_000, 'RT');
      b.write([...recs, ...more]); // more shots arrive meanwhile
      const second = b.make();
      await b.settle(second);
      assert.equal(second.status().pending, 0);
      assert.equal(second.status().sent, 160);
      assert.equal(run.lines.all().filter((l) => / 409 | 413 /.test(l)).length, 0, 'no refusal: the same body went again under the same number');
      const posts = await storedPosts(c);
      const cuts = expectedCuts([...recs, ...more]);
      assert.equal(cuts[0], cut, 'the first post of the rest is the same cut');
      assert.deepEqual(posts.map((p) => p.post), cuts.map((_, i) => i + 1), 'the repeat added no row; the rest follows in the next numbers');
      const stored = ((await c.query('select records from sim_posts where post = 1')).rows[0] as { records: string }).records;
      assert.equal(stored, JSON.stringify(recs.slice(0, cut)), 'post 1 holds exactly the first count');
      const got = await getRounds(run.base, 'bay-4', key);
      assert.equal(got.text, expectedView([[...recs, ...more] as never]));
      await second.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('B3. one record over 1 MiB and under 16 MiB goes alone and is taken; one over 16 MiB is refused (413), kept in the refused file, and the number is not used up', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const b = bay(run.base, key);
      const prog = b.make();
      const small1 = padded(1, 1_000, 'S1');
      const mid = padded(1, 10_000_000, 'MD');
      const small2 = padded(1, 1_000, 'S2');
      const huge = padded(1, 17_000_000, 'HG');
      const small3 = padded(1, 1_000, 'S3');
      assert.ok(bodyBytes(mid) > MAX_POST_BYTES && bodyBytes(mid) < 16 * MIB);
      assert.ok(bodyBytes(huge) > 16 * MIB);
      const all = [...small1, ...mid, ...small2, ...huge, ...small3];
      b.write(all);
      await b.settle(prog);
      assert.equal(prog.status().pending, 0);
      assert.equal(prog.status().sent, 4);
      assert.equal(prog.status().refused, 1);
      const posts = await storedPosts(c);
      assert.deepEqual(posts.map((p) => p.post), [1, 2, 3, 4], 'the refusal used no number: the last small record is post 4');
      assert.ok(posts[1]!.chars + 12 > MAX_POST_BYTES, 'post 2 is the one record over 1 MiB, alone');
      const refused = readFileSync(join(b.data, 'refused.jsonl'), 'utf8').split('\n').filter((l) => l !== '');
      assert.equal(refused.length, 1);
      const line = JSON.parse(refused[0]!) as { status: number; records: Array<{ ShotID: string }> };
      assert.equal(line.status, 413);
      assert.deepEqual(line.records.map((r) => r.ShotID), ['HG-SHOT-0000']);
      const got = await getRounds(run.base, 'bay-4', key);
      assert.equal(got.text, expectedView([[...small1, ...mid, ...small2, ...small3] as never]), 'the server holds the four taken records');
      await prog.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});
