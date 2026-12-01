// Card 13, fix round 3, sitting B, item 7 (finding B1): a backlog of records of the recording's mean size (20,064 bytes) goes to the real hosted server in posts of
// at most 1 MiB with consecutive numbers, nothing refused (the embedded database, port 0, loopback). The key made here is a test value in this test's memory only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollector, MAX_POST_BYTES, statusLine, type Timer } from '../collector/src/collector.js';
import { admin, closeAll, copies, expectedView, getRounds, newKey, startHosted, withDatabase } from './hosted-helper.js';

const NO_TIMER: Timer = { setInterval: () => ({}) as ReturnType<typeof setInterval>, clearInterval: () => undefined };
const MEAN_RECORD_BYTES = 20_064;

/** Records whose text is about `size` bytes each: the fields the library checks, taken from a recorded shot, and padding beside them. */
function ofSize(n: number, size: number, prefix: string): Array<Record<string, unknown>> {
  const t = copies[2]!.records[0]!;
  const make = (pad: number): Array<Record<string, unknown>> =>
    Array.from({ length: n }, (_, i) => ({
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
      Pad: 'x'.repeat(pad),
    }));
  const bare = Buffer.byteLength(JSON.stringify(make(0)[0]));
  return make(size - bare);
}

test('B1. 400 records of the recording\'s mean size (about 8 MB) go out in posts of at most 1 MiB with consecutive numbers, nothing is refused, and the server holds what the library says', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    const dir = mkdtempSync(join(tmpdir(), 'sim-backlog-test-'));
    try {
      const key = await newKey(c, 'bay-4');
      const clock = { t: 1_000_000 };
      const printed: string[] = [];
      const gspro = join(dir, 'currentRound.dat');
      const data = join(dir, 'data');
      const prog = createCollector({ gsproFile: gspro, dataDir: data, hubUrl: run.base, bay: 'bay-4', bayKey: key, now: () => clock.t, timer: NO_TIMER, onStatus: (s) => printed.push(statusLine(s)) });
      const recs = ofSize(400, MEAN_RECORD_BYTES, 'BL');
      assert.equal(Buffer.byteLength(JSON.stringify(recs[0])), MEAN_RECORD_BYTES);
      assert.ok(Buffer.byteLength(JSON.stringify({ records: recs })) > 7_900_000, 'a backlog of about 8 MB');
      writeFileSync(gspro, JSON.stringify(recs));
      await prog.tick();
      for (let turn = 0; turn < 4 && prog.status().pending > 0; turn++) {
        clock.t += 31_000;
        await prog.tick();
      }
      assert.equal(prog.status().pending, 0);
      assert.equal(prog.status().sent, 400);
      assert.equal(prog.status().refused, 0);
      assert.equal(existsSync(join(data, 'refused.jsonl')), false, 'nothing in the refused file');
      const rows = (await c.query('select post, length(records) as chars from sim_posts order by seq')).rows as Array<{ post: string | number; chars: string | number }>;
      const posts = rows.map((r) => ({ post: Number(r.post), chars: Number(r.chars) }));
      assert.ok(posts.length >= 8 && posts.length <= 12, `${posts.length} posts`);
      assert.deepEqual(posts.map((p) => p.post), posts.map((_, i) => i + 1), 'consecutive numbers');
      for (const p of posts) assert.ok(p.chars + 12 <= MAX_POST_BYTES, `a post of ${p.chars + 12} bytes`);
      assert.equal(run.lines.all().filter((l) => / 409 | 413 /.test(l)).length, 0, 'the server refused nothing');
      const got = await getRounds(run.base, 'bay-4', key);
      assert.equal(got.status, 200);
      assert.equal(got.text, expectedView([recs as never]), 'what the library says for the same records');
      await prog.stop();
    } finally {
      await closeAll(run);
      await c.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
