// Card 13, fix round 2, sitting B1, item 7: a data folder belongs to one server address and one bay for life, against the real hosted server
// (the embedded database, port 0, loopback). The review's cases c1 (a folder of this version that has sent to a hub on this PC) and c2 (a folder of
// the merged version that has) are pointed at the hosted server with a key: refused at start, nothing sent, nothing lost. The key made here is a test
// value that lives in the test's memory only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollector, CollectorError, type Collector, type CollectorOptions, type Timer } from '../collector/src/collector.js';
import { createHub } from '../hub/src/server.js';
import { admin, closeAll, copies, expectedView, getRounds, newKey, postCount, startHosted, tablesText, withDatabase } from './hosted-helper.js';

const NO_TIMER: Timer = { setInterval: () => ({}) as ReturnType<typeof setInterval>, clearInterval: () => undefined };

const temps: string[] = [];
function removeTemps(): void {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
}

function make(dir: string, data: string, hubUrl: string, clock: { t: number }, extra: Partial<CollectorOptions> = {}): Collector {
  return createCollector({ gsproFile: join(dir, 'currentRound.dat'), dataDir: data, hubUrl, now: () => clock.t, timer: NO_TIMER, onStatus: () => undefined, ...extra });
}

async function settle(c: Collector, clock: { t: number }): Promise<void> {
  await c.tick();
  for (let turn = 0; turn < 4 && c.status().pending > 0 && c.status().server !== 'folder-refused'; turn++) {
    clock.t += 31_000;
    await c.tick();
  }
}

/** A folder that has sent copies 1 to 20 to a hub on this PC (unkeyed), and is then left as it is. Returns its place and the hub's answer. */
async function usedByThePcHub(): Promise<{ dir: string; data: string; clock: { t: number } }> {
  const dir = mkdtempSync(join(tmpdir(), 'sim-folder-test-'));
  temps.push(dir);
  const data = join(dir, 'data');
  const clock = { t: 1_000_000 };
  const hub = createHub({ dataDir: join(dir, 'hub'), port: 0, log: () => undefined, warn: () => undefined });
  try {
    const a = await hub.listen();
    const url = `http://${a.host}:${a.port}`;
    const prog = make(dir, data, url, clock);
    for (let n = 1; n <= 20; n++) {
      writeFileSync(join(dir, 'currentRound.dat'), JSON.stringify(copies[n - 1]!.records));
      await settle(prog, clock);
    }
    assert.equal(prog.status().pending, 0);
    assert.ok(prog.status().sent > 0);
    await prog.stop();
    return { dir, data, clock };
  } finally {
    await hub.close();
  }
}

test('F1. c1: a folder of this version that has sent to a hub on this PC, pointed at the hosted server with a key: refused at start, before any post, nothing written at the server; the step in the README (an empty folder) then puts it right', { timeout: 600_000 }, async () => {
  const used = await usedByThePcHub();
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const tables = await tablesText(c);
      writeFileSync(join(used.dir, 'currentRound.dat'), JSON.stringify(copies[20]!.records)); // copy 21
      const keyed = make(used.dir, used.data, run.base, used.clock, { bay: 'bay-4', bayKey: key });
      assert.throws(() => keyed.start(), (e: unknown) => e instanceof CollectorError && /move the data folder aside/.test(e.message) && !e.message.includes(key));
      assert.equal(await postCount(c), 0, 'nothing was posted');
      assert.equal(await tablesText(c), tables, 'nothing was written at the server');
      assert.equal(run.lines.all().filter((l) => /shots/.test(l)).length, 0, 'the server saw no post');

      // the README's step: a new, empty data folder
      const fresh = join(used.dir, 'data-new');
      const again = make(used.dir, fresh, run.base, used.clock, { bay: 'bay-4', bayKey: key });
      for (let n = 21; n <= copies.length; n++) {
        writeFileSync(join(used.dir, 'currentRound.dat'), JSON.stringify(copies[n - 1]!.records));
        await settle(again, used.clock);
      }
      assert.equal(again.status().pending, 0);
      assert.equal(run.lines.all().filter((l) => / 409 /.test(l)).length, 0);
      const got = await getRounds(run.base, 'bay-4', key);
      assert.equal(got.status, 200);
      // the new folder sends what GSPro's file holds from copy 21 on: an earlier round that only the hub on this PC has is not copied to the server
      assert.equal(got.text, expectedView(copies.slice(20).map((x) => x.records)), 'what the library says for the copies the new folder saw');
      await again.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('F2. c2: a folder of the merged version (sent.json holds only the three counts) that has sent to a hub on this PC, pointed at the hosted server with a key: refused at start, so the shots the hub acknowledged are not silently dropped', { timeout: 600_000 }, async () => {
  const used = await usedByThePcHub();
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const now = JSON.parse(readFileSync(join(used.data, 'sent.json'), 'utf8')) as Record<string, unknown>;
      writeFileSync(join(used.data, 'sent.json'), JSON.stringify({ cursor: now.cursor, sent: now.sent, refused: now.refused, ...(now.gen === undefined ? {} : { gen: now.gen }) }));
      const copyOfFolder = join(used.dir, 'data-copy');
      cpSync(used.data, copyOfFolder, { recursive: true });
      const tables = await tablesText(c);
      writeFileSync(join(used.dir, 'currentRound.dat'), JSON.stringify(copies[20]!.records));
      const keyed = make(used.dir, used.data, run.base, used.clock, { bay: 'bay-4', bayKey: key });
      assert.throws(() => keyed.start(), (e: unknown) => e instanceof CollectorError && /move the data folder aside/.test(e.message) && !e.message.includes(key));
      assert.equal(await postCount(c), 0);
      assert.equal(await tablesText(c), tables);
      assert.equal(readFileSync(join(used.data, 'sent.json'), 'utf8'), readFileSync(join(copyOfFolder, 'sent.json'), 'utf8'), 'the folder was not changed');

      // the same folder with no key is adopted as before (a hub on this PC): the merged version's behaviour is kept
      const hub = createHub({ dataDir: join(used.dir, 'hub2'), port: 0, log: () => undefined, warn: () => undefined });
      try {
        const a = await hub.listen();
        const unkeyed = make(used.dir, used.data, `http://${a.host}:${a.port}`, used.clock);
        await settle(unkeyed, used.clock);
        assert.equal(unkeyed.status().pending, 0);
        await unkeyed.stop();
      } finally {
        await hub.close();
      }
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});
