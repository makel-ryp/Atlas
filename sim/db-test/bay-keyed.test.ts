// Card 13, part 3: the bay program, with a key and numbered posts, against the real hosted server (the embedded database, port 0, loopback).
// The key made here is a test value that lives in the test's memory only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCollector, statusLine, type Collector, type CollectorOptions, type Timer } from '../collector/src/collector.js';
import { createFiles, type Files } from '../collector/src/files.js';
import { startProgram } from '../collector/src/program.js';
import { withdrawKey } from '../hub/src/hosted-db.js';
import { admin, assertKnownAnswer, closeAll, copies, expectedView, getRounds, newKey, postCount, startHosted, tablesText, withDatabase, type Running } from './hosted-helper.js';

const NO_TIMER: Timer = { setInterval: () => ({}) as ReturnType<typeof setInterval>, clearInterval: () => undefined };

interface Clock {
  t: number;
}

interface Bay {
  dir: string;
  gspro: string;
  data: string;
  clock: Clock;
  printed: string[];
  make(extra?: Partial<CollectorOptions>): Collector;
  /** Writes copy n (1 to 38) as GSPro's file. */
  write(n: number): void;
  /** One pass, then up to four more passes with the clock moved past the longest wait, while anything waits. */
  settle(c: Collector): Promise<void>;
}

const temps: string[] = [];

/** One pretend GSPro file and a data folder under the OS temp folder, a clock the test moves, and a program for a bay. */
function bay(base: string, name: string, key: string, shared?: { gspro: string; clock: Clock }, dataName = 'data'): Bay {
  const dir = mkdtempSync(join(tmpdir(), 'sim-keyed-test-'));
  temps.push(dir);
  const clock = shared?.clock ?? { t: 1_000_000 };
  const b: Bay = {
    dir,
    gspro: shared?.gspro ?? join(dir, 'currentRound.dat'),
    data: join(dir, dataName),
    clock,
    printed: [],
    make(extra = {}) {
      return createCollector({
        gsproFile: b.gspro,
        dataDir: b.data,
        hubUrl: base,
        bay: name,
        bayKey: key,
        now: () => clock.t,
        timer: NO_TIMER,
        onStatus: (s) => b.printed.push(statusLine(s)),
        onEvent: (e) => b.printed.push(`event ${e}`),
        ...extra,
      });
    },
    write(n) {
      writeFileSync(b.gspro, JSON.stringify(copies[n - 1]!.records));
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

function removeTemps(): void {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** How many records of copy i (0-based) are new or changed against everything in the copies before it. */
function adds(i: number): number {
  const latest = new Map<string, string>();
  for (const copy of copies.slice(0, i)) for (const r of copy.records) latest.set(r.ShotID, JSON.stringify(r));
  return copies[i]!.records.filter((r) => latest.get(r.ShotID) !== JSON.stringify(r)).length;
}

function lines409(run: Running): number {
  return run.lines.all().filter((l) => / 409 /.test(l)).length;
}

/** Every file under a folder, with its text. */
function allFiles(dir: string, rel = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const name of readdirSync(join(dir, rel))) {
    const path = join(dir, rel, name);
    if (statSync(path).isDirectory()) out.push(...allFiles(dir, `${rel}${name}/`));
    else out.push([`${rel}${name}`, readFileSync(path, 'utf8')]);
  }
  return out;
}

test('1. the recorded round, end to end with a key: the known answer, no refusal on the way', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const b = bay(run.base, 'bay-4', key);
      const prog = b.make();
      for (let n = 1; n <= copies.length; n++) {
        b.write(n);
        await b.settle(prog);
        assert.equal(prog.status().pending, 0, `copy ${n}`);
        assert.ok(['unknown', 'up'].includes(prog.status().server), `copy ${n}: ${prog.status().server}`);
      }
      const got = await getRounds(run.base, 'bay-4', key);
      assert.equal(got.status, 200);
      assertKnownAnswer(got.body);
      assert.equal(got.text, expectedView(copies.map((x) => x.records)), 'what the library says');
      assert.equal(lines409(run), 0);
      assert.ok((await postCount(c)) > 0);
      await prog.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('2. the post reaches the server, the mark fails, two more shots are queued, the program restarts: the same body goes again under the same number, no 409, the scores are right', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const b = bay(run.base, 'bay-4', key);
      // a copy that brings new shots, followed by one that brings more
      let k = 10;
      while (!(adds(k) > 0 && adds(k + 1) > 0)) k++;
      let armed = false;
      let sentWrites = 0;
      let failed = 0;
      const real = createFiles(b.data, b.gspro);
      const files = new Proxy(real, {
        get(target, prop: string) {
          const fn = (target as unknown as Record<string, unknown>)[prop];
          if (typeof fn !== 'function') return fn;
          return (...args: unknown[]) => {
            if (armed && prop === 'writeData' && args[0] === 'sent.json' && ++sentWrites === 2) {
              failed++;
              throw new Error('disk trouble (injected): the mark after the post');
            }
            return (fn as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }) as Files;
      const first = b.make({ files });
      for (let n = 1; n < k; n++) {
        b.write(n);
        await b.settle(first);
      }
      const postsBefore = await postCount(c);
      armed = true;
      b.write(k);
      await first.tick(); // the post is made and answered; the write that marks it fails
      assert.equal(failed, 1, 'the mark failed');
      assert.equal(first.status().store, 'error');
      assert.ok(first.status().pending > 0);
      assert.equal(await postCount(c), postsBefore + 1, 'the post reached the server');
      const covers = (JSON.parse(readFileSync(join(b.data, 'sent.json'), 'utf8')) as { covers: number }).covers;
      assert.equal(covers, first.status().pending, 'the count on the disk is the post that was sent');
      armed = false;
      b.write(k + 1); // more shots, queued while the mark is still not on the disk (the wait after the failure is not over)
      await first.tick();
      assert.ok(first.status().pending > covers, 'more shots wait than the post covers');
      await first.stop(); // the program ends here

      const second = b.make();
      await b.settle(second);
      assert.equal(lines409(run), 0, 'no 409: the same body went again under the same number');
      assert.ok(['up', 'unknown'].includes(second.status().server), second.status().server);
      assert.equal(second.status().pending, 0);
      for (let n = k + 2; n <= copies.length; n++) {
        b.write(n);
        await b.settle(second);
      }
      assert.equal(lines409(run), 0);
      const got = await getRounds(run.base, 'bay-4', key);
      assertKnownAnswer(got.body);
      assert.equal(got.text, expectedView(copies.map((x) => x.records)));
      await second.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('3. a data folder put back from an older copy while the server is ahead: 409, the new state, no older version applied, the scores unchanged; then the README\'s step (a new empty folder): the right scores', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const b = bay(run.base, 'bay-4', key);
      const prog = b.make();
      const snapshot = join(b.dir, 'older-copy');
      for (let n = 1; n <= 30; n++) {
        b.write(n);
        await b.settle(prog);
        if (n === 8) cpSync(b.data, snapshot, { recursive: true });
      }
      await prog.stop();
      const scores = await getRounds(run.base, 'bay-4', key);
      const tables = await tablesText(c);
      const posts = await postCount(c);

      rmSync(b.data, { recursive: true, force: true });
      cpSync(snapshot, b.data, { recursive: true }); // the folder as it was after copy 8
      const old = b.make();
      await b.settle(old); // GSPro's file still holds copy 30
      assert.equal(old.status().server, 'folder-refused');
      assert.equal(lines409(run), 1);
      for (let n = 31; n <= 33; n++) {
        b.write(n);
        b.clock.t += 600_000;
        await old.tick();
      }
      assert.equal(lines409(run), 1, 'nothing more is sent');
      assert.equal((await getRounds(run.base, 'bay-4', key)).text, scores.text, 'no older version applied: the scores are unchanged');
      assert.equal(await tablesText(c), tables, 'and nothing was written');
      assert.equal(await postCount(c), posts);
      await old.stop();

      // the README's step: move the whole folder aside, start with an empty one
      const fresh = bay(run.base, 'bay-4', key, { gspro: b.gspro, clock: b.clock }, 'data-new');
      const again = fresh.make();
      for (let n = 33; n <= copies.length; n++) {
        b.write(n);
        await fresh.settle(again);
      }
      assert.equal(again.status().pending, 0);
      assert.ok(['up', 'unknown'].includes(again.status().server), again.status().server);
      const got = await getRounds(run.base, 'bay-4', key);
      assertKnownAnswer(got.body);
      assert.equal(got.text, expectedView(copies.map((x) => x.records)));
      await again.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('4. sent.json put back alone from an older copy: the same, 409, nothing applied, then the new folder', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const b = bay(run.base, 'bay-4', key);
      const noTidy = { tidyOverBytes: Number.MAX_SAFE_INTEGER }; // a cleanup between the two copies would be a different, older refusal (the outbox and sent.json "do not belong together")
      const prog = b.make(noTidy);
      let older = '';
      for (let n = 1; n <= 30; n++) {
        b.write(n);
        await b.settle(prog);
        if (n === 8) older = readFileSync(join(b.data, 'sent.json'), 'utf8');
      }
      await prog.stop();
      const scores = await getRounds(run.base, 'bay-4', key);
      const tables = await tablesText(c);

      writeFileSync(join(b.data, 'sent.json'), older); // this file alone
      const old = b.make(noTidy);
      await b.settle(old);
      assert.equal(old.status().server, 'folder-refused');
      assert.equal(lines409(run), 1);
      b.clock.t += 600_000;
      await old.tick();
      assert.equal(lines409(run), 1, 'nothing more is sent');
      assert.equal((await getRounds(run.base, 'bay-4', key)).text, scores.text);
      assert.equal(await tablesText(c), tables);
      await old.stop();

      const fresh = bay(run.base, 'bay-4', key, { gspro: b.gspro, clock: b.clock }, 'data-new');
      const again = fresh.make();
      for (let n = 30; n <= copies.length; n++) {
        b.write(n);
        await fresh.settle(again);
      }
      assert.equal(again.status().pending, 0);
      const got = await getRounds(run.base, 'bay-4', key);
      assertKnownAnswer(got.body);
      assert.equal(got.text, expectedView(copies.map((x) => x.records)));
      await again.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('5. a second copy with its own data folder beside the first: the first is refused at its next post, and the server ends right', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const a = bay(run.base, 'bay-4', key);
      const second = bay(run.base, 'bay-4', key, { gspro: a.gspro, clock: a.clock }, 'data-second');
      const first = a.make();
      for (let n = 1; n <= 10; n++) {
        a.write(n);
        await a.settle(first);
      }
      const other = second.make(); // started beside the first, on the same round file, with its own folder
      for (let n = 11; n <= copies.length; n++) {
        a.write(n);
        await other.tick(); // the second copy's first post is post 1 of a stream the server has not seen: it becomes the current one
        await a.settle(other);
        await first.tick();
        a.clock.t += 31_000;
      }
      assert.equal(first.status().server, 'folder-refused', 'the first was refused at its next post');
      assert.equal(lines409(run), 1, 'once: after that it sends nothing');
      assert.equal(other.status().pending, 0);
      assert.ok(['up', 'unknown'].includes(other.status().server));
      const got = await getRounds(run.base, 'bay-4', key);
      assertKnownAnswer(got.body);
      assert.equal(got.text, expectedView(copies.map((x) => x.records)));
      await first.stop();
      await other.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('6. the key is in nothing the program printed and in no file of the data folder, through good posts, a refused key and a refused folder', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const b = bay(run.base, 'bay-4', key);
      const lines: string[] = [];
      const io = { log: (l: string) => lines.push(l), error: (l: string) => lines.push(l), exit: (n: number) => void lines.push(`exit ${n}`) };
      const env = { SIM_GSPRO_FILE: b.gspro, SIM_COLLECTOR_DATA: b.data, SIM_HUB_URL: run.base, SIM_BAY: 'bay-4' };
      // the key is handed in the way a test hands it (the bayKey option): the program takes none from the environment
      const prog = startProgram(env, io, { now: () => b.clock.t, timer: NO_TIMER, bayKey: key })!;
      assert.ok(prog);
      for (let n = 1; n <= 12; n++) {
        b.write(n);
        await b.settle(prog);
      }
      assert.ok(lines.some((l) => /server=up/.test(l)), 'the program printed its states');
      await withdrawKey(c, 'bay-4');
      b.write(13);
      b.clock.t += 31_000;
      await prog.tick();
      assert.ok(lines.some((l) => /server=key-refused/.test(l)), 'the refused key shows');
      await prog.stop();

      // a program with a wrong key, and a start that is refused with the key in the environment
      const wrong = startProgram({ ...env, SIM_COLLECTOR_DATA: join(b.dir, 'data-wrong') }, io, { now: () => b.clock.t, timer: NO_TIMER, bayKey: `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}` })!;
      await wrong.tick();
      await wrong.stop();
      startProgram({ ...env, SIM_HUB_URL: 'http://hub.example.test:5077' }, io, { timer: NO_TIMER, bayKey: key });
      startProgram({ ...env, SIM_BAY: 'Bay 4' }, io, { timer: NO_TIMER, bayKey: key });

      assert.ok(lines.length > 5);
      for (const l of lines) assert.ok(!l.includes(key), `printed: ${l}`);
      for (const l of b.printed) assert.ok(!l.includes(key));
      const files = allFiles(b.data);
      assert.ok(files.length >= 3, 'the data folder holds its files');
      for (const [name, text] of files) assert.ok(!text.includes(key), `${name} holds the key`);
      for (const [name, text] of allFiles(join(b.dir, 'data-wrong'))) assert.ok(!text.includes(key), name);
      for (const l of run.lines.all()) assert.ok(!l.includes(key));
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('7. 401 and 403 each show their word, with the batch still waiting and nothing written at the server', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key4 = await newKey(c, 'bay-4');
      await newKey(c, 'bay-5');
      const tables = await tablesText(c);

      const wrong = bay(run.base, 'bay-4', `${key4.slice(0, -1)}${key4.endsWith('A') ? 'B' : 'A'}`);
      const p1 = wrong.make();
      wrong.write(1);
      await p1.tick();
      assert.equal(p1.status().server, 'key-refused');
      assert.ok(p1.status().pending > 0);
      assert.equal(p1.status().retryDelayMs, 30_000);

      const otherBay = bay(run.base, 'bay-5', key4); // bay 4's key on bay 5's address
      const p2 = otherBay.make();
      otherBay.write(1);
      await p2.tick();
      assert.equal(p2.status().server, 'wrong-bay');
      assert.ok(p2.status().pending > 0);
      assert.equal(p2.status().retryDelayMs, 30_000);

      assert.equal(await tablesText(c), tables, 'nothing was written');
      // the same batch is tried again when the wait is over, and still waits
      wrong.clock.t += 30_000;
      await p1.tick();
      assert.equal(p1.status().server, 'key-refused');
      assert.equal(p1.status().sent, 0);
      await p1.stop();
      await p2.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});

test('8. two copies ran with a folder each, then the runbook step: both stopped and kept, the one folder the server still accepts goes on, no new stream, no shot lost; the refused folder is never replaced by an empty one', { timeout: 600_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key = await newKey(c, 'bay-4');
      const a = bay(run.base, 'bay-4', key);
      const second = bay(run.base, 'bay-4', key, { gspro: a.gspro, clock: a.clock }, 'data-second');
      const first = a.make();
      for (let n = 1; n <= 10; n++) {
        a.write(n);
        await a.settle(first);
      }
      const other = second.make();
      for (let n = 11; n <= 20; n++) {
        a.write(n);
        await other.tick(); // the second folder's first post is post 1 of a stream the server has not seen: it becomes the current one
        await a.settle(other);
        await first.tick();
        a.clock.t += 31_000;
      }
      assert.equal(first.status().server, 'folder-refused', 'two copies ran: the first folder was refused');
      // both stopped, both folders kept; GSPro's file moves on while neither runs
      await first.stop();
      await other.stop();
      a.write(21);
      const stream = async (): Promise<string> => ((await c.query("select stream from sim_bays where bay = 'bay-4'")).rows[0] as { stream: string }).stream;
      const streamBefore = await stream();
      const streamOf = (data: string): string => (JSON.parse(readFileSync(join(data, 'sent.json'), 'utf8')) as { stream: string }).stream;
      assert.equal(streamBefore, streamOf(second.data), 'the server knows the second folder\'s stream');
      assert.notEqual(streamBefore, streamOf(a.data));
      const streams = async (): Promise<number> => Number(((await c.query("select count(distinct stream) as n from sim_posts where bay = 'bay-4'")).rows[0] as { n: string }).n);
      assert.equal(await streams(), 2);
      const postsBefore = await postCount(c);

      // the step, choosing wrongly first: start the folder the server refuses. It sends nothing, says the plain line, replaces nothing.
      const lines: string[] = [];
      const refused = startProgram({ SIM_GSPRO_FILE: a.gspro, SIM_COLLECTOR_DATA: a.data, SIM_HUB_URL: run.base, SIM_BAY: 'bay-4' }, { log: (l) => lines.push(l), error: (l) => lines.push(l), exit: () => undefined }, { bayKey: key, now: () => a.clock.t, timer: NO_TIMER })!;
      assert.ok(refused);
      await refused.tick();
      assert.equal(refused.status().server, 'folder-refused');
      const said = lines.find((l) => /does not expect this data folder/.test(l)) ?? '';
      assert.ok(said, `the refusal is said: ${lines.join(' | ')}`);
      assert.ok(!/empty/.test(said) || /not start with an empty/i.test(said), `it does not tell to start with an empty folder: ${said}`);
      assert.ok(/keep both|both folders/.test(said) && /choose/.test(said), `it names the step: ${said}`);
      assert.ok(!said.includes(key));
      await refused.stop();
      assert.equal(await stream(), streamBefore, 'the stream for the bay is not replaced');
      assert.equal(await postCount(c), postsBefore, 'nothing was written');

      // then the folder the server accepts, on its own folder, with no new stream
      const right = second.make();
      await a.settle(right);
      assert.equal(right.status().pending, 0, 'nothing waits');
      assert.ok(['up', 'unknown'].includes(right.status().server), right.status().server);
      assert.equal(await stream(), streamBefore, 'still the same stream');
      assert.equal(await streams(), 2, 'no third stream');
      assert.equal(streamOf(second.data), streamBefore);
      // no shot GSPro's file holds is lost: the server's view is the view of everything the file held
      const got = await getRounds(run.base, 'bay-4', key);
      assert.equal(got.text, expectedView(copies.slice(0, 21).map((x) => x.records)));
      await right.stop();
    } finally {
      await closeAll(run);
      await c.end();
      removeTemps();
    }
  });
});
