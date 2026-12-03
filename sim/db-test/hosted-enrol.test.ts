// Card 13, fix round 6: the key is made on the bay PC and only its fingerprint is enrolled (npm run keys -- add); the readiness check (npm run check).
// Everything runs against the embedded Postgres a test starts and a server on loopback. Keys made here stay in memory or in a temporary folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { runBayKey } from '../cli/bay-key-run.js';
import { fingerprintOf } from '../hub/src/hosted-db.js';
import { runKeys } from '../hub/src/keys-cli.js';
import { runCheck, checkedOrigin } from '../hub/src/check-cli.js';
import { admin, closeAll, copies, getRounds, postShots, startHosted, STREAM_A, tablesText, urlOf, withDatabase, type Running } from './hosted-helper.js';
import type { TestDb } from './helper.js';

// F5-r6: every folder these tests make is made here and removed when the file's tests end, whatever they did (a folder holds a test key's file).
const folders: string[] = [];
function tempFolder(): string {
  const d = mkdtempSync(join(tmpdir(), 'sim-enrol-test-'));
  folders.push(d);
  return d;
}
after(() => {
  const made = folders.splice(0);
  assert.ok(made.length >= 4, `the tests made folders to remove (${made.length})`);
  for (const d of made) {
    rmSync(d, { recursive: true, force: true });
    assert.equal(existsSync(d), false, 'a folder these tests made is gone');
  }
});

const STREAM_C = 'c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0';

async function keys(db: TestDb, ...argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runKeys(argv, { SIM_HUB_DATABASE_URL: urlOf(db) }, (l) => out.push(l), (l) => err.push(l));
  return { code, out, err };
}

/** What the set-up command does on a bay PC, in a temporary folder: returns its key (read from its one file) and what it printed. */
function bayPc(dir: string): { key: string; fingerprint: string; check: string; text: string } {
  const file = join(dir, 'bay-key');
  const lines: string[] = [];
  const code = runBayKey([], { SIM_BAY_KEY_FILE: file }, (l) => lines.push(l), (l) => lines.push(l));
  assert.equal(code, 0, lines.join('\n'));
  const text = lines.join('\n');
  const fingerprint = /([0-9a-f]{64})$/m.exec(text)?.[1] as string;
  const check = /check value[^:]*: ([0-9a-f]{8})$/m.exec(text)?.[1] as string;
  return { key: readFileSync(file, 'utf8').trim(), fingerprint, check, text };
}

async function liveCheckKeys(c: pg.Client): Promise<number> {
  return Number(((await c.query("select count(*) as n from sim_keys where bay = 'zz-check' and withdrawn is null")).rows[0] as { n: string }).n);
}

test('E1. add takes only a full fingerprint of the right shape, never a repeat, never the reserved bay; it prints the bay, the number and the check value, no more', { timeout: 240_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const dir = tempFolder();
    try {
      const pc = bayPc(dir);
      const fp = pc.fingerprint;
      const all: string[] = [];
      const note = (r: { out: string[]; err: string[] }): void => void all.push(...r.out, ...r.err);

      for (const [what, bad] of [
        ['short', fp.slice(0, 63)],
        ['long', `${fp}0`],
        ['the check value alone', fp.slice(0, 8)],
        ['non-hex', `${fp.slice(0, 63)}g`],
        ['with a space', `${fp.slice(0, 32)} ${fp.slice(33)}`],
        ['the key itself', pc.key],
      ] as const) {
        const r = await keys(db, 'add', 'bay-4', bad);
        note(r);
        assert.equal(r.code, 1, what);
        assert.match(r.err.join('\n'), /64 hexadecimal characters/, what);
        assert.ok(!r.err.join('\n').includes(bad) || bad.length < 12, `${what}: the refusal does not echo it`);
      }
      assert.equal(JSON.parse(JSON.stringify((await c.query('select count(*) as n from sim_keys')).rows[0])).n, '0', 'nothing was enrolled by a refusal');

      const good = await keys(db, 'add', 'bay-4', fp);
      note(good);
      assert.equal(good.code, 0, good.err.join('\n'));
      assert.deepEqual(good.out, [`key 1 enrolled for bay bay-4, check value ${pc.check}.`], 'the bay, the number and the check value, never more');
      assert.deepEqual(good.err, []);

      // a repeat is refused, for the same bay and for any other
      for (const bay of ['bay-4', 'bay-5']) {
        const again = await keys(db, 'add', bay, fp);
        note(again);
        assert.equal(again.code, 1, bay);
        assert.match(again.err.join('\n'), /already enrolled/);
      }
      const upper = await keys(db, 'add', 'bay-6', fp.toUpperCase());
      note(upper);
      assert.equal(upper.code, 1, 'the same fingerprint in capitals is the same fingerprint');
      // the same fingerprint after it was withdrawn is still refused (a fingerprint is stored once)
      assert.equal((await keys(db, 'withdraw', 'bay-4')).code, 0);
      const afterWithdraw = await keys(db, 'add', 'bay-4', fp);
      note(afterWithdraw);
      assert.equal(afterWithdraw.code, 1);
      // round 6, sitting D, item 3: the line says what to do next, and still never echoes the fingerprint
      const line = afterWithdraw.err.join(' ');
      assert.match(line, /already enrolled/);
      assert.match(line, /withdrawn key counts too/);
      assert.match(line, /make a new key on the bay PC with npm run sim:bay-key/);
      assert.match(line, /compare its full fingerprint/);
      assert.match(line, /add that one/);
      assert.ok(!line.toLowerCase().includes(fp.slice(0, 16)), 'it holds nothing of the fingerprint');

      // the reserved bay, by every hand route
      const other = bayPc(tempFolder());
      for (const argv of [['add', 'zz-check', other.fingerprint], ['withdraw', 'zz-check'], ['withdraw', 'zz-check', '1']]) {
        const r = await keys(db, ...argv);
        note(r);
        assert.equal(r.code, 1, argv.join(' '));
        assert.match(r.err.join('\n'), /reserved for the readiness check/, argv.join(' '));
      }
      const rows = (await c.query("select count(*) as n from sim_keys where bay = 'zz-check'")).rows[0] as { n: string };
      assert.equal(rows.n, '0', 'no key was made for the reserved bay');
      assert.equal((await keys(db, 'add', 'Bad Bay', other.fingerprint)).code, 1);
      assert.equal((await keys(db, 'add', 'bay-4')).code, 2, 'add needs both words');

      // no output holds a whole fingerprint, a key or the address
      for (const line of all) {
        assert.ok(!line.includes(fp) && !line.includes(pc.key) && !line.includes(other.fingerprint) && !line.includes(other.key), line);
        assert.ok(!line.includes(urlOf(db)) && !line.includes(db.password), line);
      }

      // list shows the check value beside each key, and never the whole fingerprint
      const ok = await keys(db, 'add', 'bay-7', other.fingerprint);
      assert.equal(ok.code, 0);
      const listed = await keys(db, 'list');
      const text = listed.out.join('\n');
      assert.match(text, new RegExp(`bay bay-7  key 2  check ${other.check}  made .* live`));
      assert.match(text, new RegExp(`bay bay-4  key 1  check ${pc.check}  made .* withdrawn`));
      assert.ok(!text.includes(fp) && !text.includes(other.fingerprint));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await c.end();
    }
  });
});

test('E7. keys make is gone: an unknown command, refused with the usage, no key is printed and nothing is made (the key command makes no key; the bay PC does)', { timeout: 120_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    try {
      for (const argv of [['make', 'bay-4'], ['make', 'zz-check'], ['make']]) {
        const r = await keys(db, ...argv);
        assert.equal(r.code, 2, argv.join(' '));
        assert.deepEqual(r.out, [], 'nothing on the screen but the usage');
        assert.equal(r.err.length, 1);
        assert.match(r.err[0]!, /^usage: /);
        assert.equal(/make/.test(r.err[0]!), false, 'the usage does not offer it');
        assert.equal(/[A-Za-z0-9_-]{43}/.test(r.out.join('') + r.err.join('')), false, 'no key-shaped text is printed');
      }
      assert.equal((await c.query('select count(*) as n from sim_keys')).rows[0]!.n, '0', 'no key was made');
    } finally {
      await c.end();
    }
  });
});

test('E2. a key made by the set-up command and enrolled by add is accepted; the old key works until it is withdrawn; a fingerprint as a credential is 401; a wrong enrolment is undone by withdraw', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    const dir = tempFolder();
    try {
      run = await startHosted(db);
      const first = bayPc(dir);
      assert.equal((await keys(db, 'add', 'bay-4', first.fingerprint)).code, 0);
      assert.equal((await postShots(run.base, 'bay-4', first.key, STREAM_A, 1, copies[0]!.records)).status, 200, 'the enrolled key is accepted');
      assert.equal((await getRounds(run.base, 'bay-4', first.key)).status, 200);
      assert.equal((await postShots(run.base, 'bay-4', first.fingerprint, STREAM_A, 2, copies[1]!.records)).status, 401, 'the fingerprint as a credential is refused');
      assert.equal((await getRounds(run.base, 'bay-4', first.fingerprint)).status, 401);
      assert.equal((await getRounds(run.base, 'bay-4', first.fingerprint.slice(0, 8))).status, 401, 'the check value as a credential is refused');

      // replacing: the set-up command run again makes a new key; the new one is added, the old one keeps working until it is withdrawn
      const second = bayPc(dir);
      assert.notEqual(second.key, first.key);
      assert.ok(/replaced/.test(second.text));
      assert.equal((await getRounds(run.base, 'bay-4', second.key)).status, 401, 'before it is enrolled the new key is not accepted');
      assert.equal((await keys(db, 'add', 'bay-4', second.fingerprint)).code, 0);
      assert.equal((await postShots(run.base, 'bay-4', second.key, STREAM_A, 2, copies[1]!.records)).status, 200, 'the new key is accepted');
      assert.equal((await postShots(run.base, 'bay-4', first.key, STREAM_A, 3, copies[2]!.records)).status, 200, 'the old key still works');
      const vague = await keys(db, 'withdraw', 'bay-4');
      assert.equal(vague.code, 1, 'two live keys: the number must be said');
      assert.equal((await keys(db, 'withdraw', 'bay-4', '1')).code, 0);
      assert.equal((await getRounds(run.base, 'bay-4', first.key)).status, 401, 'the old key is refused from its next request');
      assert.equal((await postShots(run.base, 'bay-4', second.key, STREAM_A, 4, copies[3]!.records)).status, 200);

      // a wrong enrolment: someone else's key enrolled for bay-5; the owner finds it in list by bay and check value, and withdraws it
      const stranger = bayPc(tempFolder());
      assert.equal((await keys(db, 'add', 'bay-5', stranger.fingerprint)).code, 0);
      assert.equal((await getRounds(run.base, 'bay-5', stranger.key)).status, 200, 'the wrong key is in');
      const listed = (await keys(db, 'list')).out.find((l) => l.startsWith('bay bay-5') && l.includes(`check ${stranger.check}`));
      assert.ok(listed, 'list shows it by bay and check value');
      const number = /key (\d+)/.exec(listed as string)?.[1] as string;
      assert.equal((await keys(db, 'withdraw', 'bay-5', number)).code, 0);
      assert.equal((await getRounds(run.base, 'bay-5', stranger.key)).status, 401, 'withdrawn: refused from its next request');

      // no key is in any table, any server line or any line the commands printed
      const tables = await tablesText(c);
      for (const k of [first.key, second.key, stranger.key]) {
        assert.ok(!tables.includes(k), 'no table holds a key');
        for (const l of run.lines.all()) assert.ok(!l.includes(k));
      }
      assert.ok(tables.includes(fingerprintOf(second.key)), 'the fingerprint is what is kept');
    } finally {
      await closeAll(run);
      rmSync(dir, { recursive: true, force: true });
      await c.end();
    }
  });
});

// ---- the readiness check ----

test('E3. the readiness check passes against a ready server, withdraws its key, prints neither key nor fingerprint, and changes no real bay\'s stream or view', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let run: Running | undefined;
    try {
      run = await startHosted(db);
      const bay = (await c.query("insert into sim_keys (bay, fingerprint) values ('bay-4', $1) returning id", [fingerprintOf('REALBAYKEYREALBAYKEY0123456789')])).rows.length;
      assert.equal(bay, 1);
      assert.equal((await postShots(run.base, 'bay-4', 'REALBAYKEYREALBAYKEY0123456789', STREAM_A, 1, copies[0]!.records)).status, 200);
      const snap = async (): Promise<string> =>
        JSON.stringify([(await c.query("select * from sim_bays where bay = 'bay-4'")).rows, (await c.query("select * from sim_posts where bay = 'bay-4' order by seq")).rows, (await getRounds(run!.base, 'bay-4', 'REALBAYKEYREALBAYKEY0123456789')).text]);
      const before = await snap();

      const out: string[] = [];
      const err: string[] = [];
      const code = await runCheck([run.base], { SIM_HUB_DATABASE_URL: urlOf(db) }, (l) => out.push(l), (l) => err.push(l));
      assert.equal(code, 0, err.join('\n'));
      assert.deepEqual(out, ['writer ready: a test shot was committed and read back']);
      assert.deepEqual(err, []);

      assert.equal(await liveCheckKeys(c), 0, 'the key is withdrawn after a pass');
      assert.equal(Number(((await c.query("select count(*) as n from sim_keys where bay = 'zz-check' and withdrawn is not null")).rows[0] as { n: string }).n), 1);
      const post = (await c.query("select stream, post, records from sim_posts where bay = 'zz-check'")).rows as Array<{ stream: string; post: number; records: string }>;
      assert.equal(post.length, 1, 'one small row stays under the test bay');
      assert.equal(post[0]!.post, 1);
      assert.ok(post[0]!.records.includes('ZZTEST-CHECK') && post[0]!.records.includes('zz-check'), 'the made-up shot is plainly test data');
      assert.equal(await snap(), before, 'a real bay\'s stream, posts and view are unchanged');

      // the key and the fingerprint are in no output and no server line; no table holds a key
      const fp = ((await c.query("select fingerprint from sim_keys where bay = 'zz-check'")).rows[0] as { fingerprint: string }).fingerprint;
      for (const l of [...out, ...err, ...run.lines.all()]) {
        assert.ok(!l.includes(fp) && !/[0-9a-f]{64}/.test(l) && !/[A-Za-z0-9_-]{43}/.test(l), `a line holds a key or a fingerprint: ${l}`);
      }

      // and again: a second check is a new stream, the same bay, and again leaves no live key
      assert.equal(await runCheck([run.base], { SIM_HUB_DATABASE_URL: urlOf(db) }, () => undefined, () => undefined), 0);
      assert.equal(await liveCheckKeys(c), 0);
      assert.equal(await snap(), before);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('E4. the check fails with the status and one plain line when the writer is not ready (a second copy waiting busy), and withdraws its key; a key left by a check that died is withdrawn at the next start', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let first: Running | undefined;
    let second: Running | undefined;
    try {
      first = await startHosted(db);
      second = await startHosted(db, {}, false);
      // a key left by an earlier check that died, known to the server: live, for the reserved bay
      const left = 'LEFTBYADEADCHECKLEFTBYADEADCHECK0123';
      await c.query("insert into sim_keys (bay, fingerprint) values ('zz-check', $1)", [fingerprintOf(left)]);
      assert.equal((await getRounds(first.base, 'zz-check', left)).status, 200, 'the left key is live and accepted');
      assert.equal(await liveCheckKeys(c), 1);

      const out: string[] = [];
      const err: string[] = [];
      const code = await runCheck([second.base], { SIM_HUB_DATABASE_URL: urlOf(db) }, (l) => out.push(l), (l) => err.push(l));
      assert.equal(code, 1);
      assert.deepEqual(out, []);
      assert.equal(err.length, 1, err.join('\n'));
      assert.match(err[0]!, /^check failed \(503\): /);
      assert.equal(await liveCheckKeys(c), 0, 'the key is withdrawn after a fail, and so is the one left by the dead check');
      assert.equal((await getRounds(first.base, 'zz-check', left)).status, 401, 'the left key no longer opens anything');
      for (const l of [...out, ...err]) assert.ok(!/[0-9a-f]{64}/.test(l) && !/[A-Za-z0-9_-]{43}/.test(l) && !l.includes(left));
      assert.equal(Number(((await c.query("select count(*) as n from sim_posts where bay = 'zz-check'")).rows[0] as { n: string }).n), 0, 'a failed check wrote nothing');
    } finally {
      await closeAll(first, second);
      await c.end();
    }
  });
});

function stand(handler: (res: import('node:http').ServerResponse) => void): Promise<{ server: Server; url: string; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      req.resume();
      handler(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, port: (server.address() as { port: number }).port }));
  });
}

test('E5. the check never follows a redirect, gives up on a server that does not answer, refuses addresses it should not use, and withdraws its key every time', { timeout: 300_000 }, async () => {
  assert.equal(checkedOrigin('https://example.test'), 'https://example.test');
  assert.equal(checkedOrigin('https://example.test/'), 'https://example.test');
  assert.equal(checkedOrigin('http://127.0.0.1:5077'), 'http://127.0.0.1:5077');
  assert.equal(checkedOrigin('http://localhost:5077'), 'http://localhost:5077');
  for (const bad of ['http://example.test', 'http://example.test:80', 'http://127.0.0.2:5077', 'http://127.0.0.1', 'ftp://example.test', 'https://u@example.test', 'https://example.test/x', 'https://example.test/?a=1', 'not an address', '']) {
    assert.equal(checkedOrigin(bad), undefined, bad);
  }
  const noDb = { SIM_HUB_DATABASE_URL: 'postgres://nothing.invalid/none' };
  const e: string[] = [];
  assert.equal(await runCheck(['http://example.test'], noDb, () => undefined, (l) => e.push(l)), 2, 'a refused address ends before any database is touched');
  assert.equal(await runCheck([], noDb, () => undefined, (l) => e.push(l)), 2);
  assert.equal(await runCheck(['https://a.test', 'https://b.test'], noDb, () => undefined, (l) => e.push(l)), 2);

  await withDatabase(async (db) => {
    const c = await admin(db);
    const redirect = await stand((res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:9/elsewhere' });
      res.end();
    });
    const silent = await stand(() => undefined);
    try {
      const err: string[] = [];
      const code = await runCheck([redirect.url], { SIM_HUB_DATABASE_URL: urlOf(db) }, () => undefined, (l) => err.push(l));
      assert.equal(code, 1);
      assert.match(err.join('\n'), /^check failed \(302\): .*redirect/);
      assert.equal(await liveCheckKeys(c), 0, 'withdrawn after a redirect');

      const t0 = Date.now();
      const err2: string[] = [];
      const code2 = await runCheck([silent.url], { SIM_HUB_DATABASE_URL: urlOf(db) }, () => undefined, (l) => err2.push(l), { requestMs: 800 });
      assert.equal(code2, 1);
      assert.ok(Date.now() - t0 < 10_000, 'it gave up at its deadline');
      assert.match(err2.join('\n'), /^check failed \(no answer\): /);
      assert.equal(await liveCheckKeys(c), 0, 'withdrawn after a wait that ran out');

      // stopped by the owner (Ctrl+C) while it waits: it ends and the key is withdrawn
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 600);
      const err3: string[] = [];
      assert.equal(await runCheck([silent.url], { SIM_HUB_DATABASE_URL: urlOf(db) }, () => undefined, (l) => err3.push(l), { signal: stop.signal }), 1);
      assert.match(err3.join('\n'), /^check failed \(stopped\)/);
      assert.equal(await liveCheckKeys(c), 0, 'withdrawn after a stop');

      // the whole check has a limit too
      const err4: string[] = [];
      assert.equal(await runCheck([silent.url], { SIM_HUB_DATABASE_URL: urlOf(db) }, () => undefined, (l) => err4.push(l), { totalMs: 1500 }), 1);
      assert.match(err4.join('\n'), /^check failed \(timeout\)/);
      assert.equal(await liveCheckKeys(c), 0);
    } finally {
      redirect.server.close();
      silent.server.closeAllConnections();
      silent.server.close();
      await c.end();
    }
  });
});

test('E6. a database that is not there is a plain line, and the check never prints the address', { timeout: 120_000 }, async () => {
  const err: string[] = [];
  const url = 'postgres://ZZTEST-USER:ZZTEST-PASSWORD@127.0.0.1:1/none';
  const code = await runCheck(['http://127.0.0.1:5077'], { SIM_HUB_DATABASE_URL: url }, () => undefined, (l) => err.push(l), { connectMs: 1500 });
  assert.equal(code, 1);
  assert.ok(err.length >= 1);
  for (const l of err) assert.ok(!l.includes('ZZTEST-PASSWORD') && !l.includes('127.0.0.1:1') && !l.includes('postgres://'), l);
  assert.ok(existsSync(tmpdir()));
});

// ---- round 7 (the outside reviewer's P3): a pass of the check means a test shot was committed and read back AND no key for the reserved bay is live ----
test('E8. the check passes only when its test key is CONFIRMED withdrawn (the table is read after the withdrawal): a withdrawal that fails, or that runs and does nothing, is a non-zero exit with one plain line; the next check withdraws the key and passes', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let first: Running | undefined;
    let second: Running | undefined;
    try {
      first = await startHosted(db);
      second = await startHosted(db, {}, false); // a copy waiting for the writer lock: the check against it fails with 503
      const env = { SIM_HUB_DATABASE_URL: urlOf(db) };
      const noSecrets = async (lines: string[]): Promise<void> => {
        const fps = ((await c.query("select fingerprint from sim_keys where bay = 'zz-check'")).rows as Array<{ fingerprint: string }>).map((r) => r.fingerprint);
        for (const l of lines) {
          assert.ok(!/[0-9a-f]{64}/.test(l) && !/[A-Za-z0-9_-]{43}/.test(l), `a line holds a key or a fingerprint: ${l}`);
          for (const fp of fps) assert.ok(!l.includes(fp) && !l.includes(fp.slice(0, 8)), 'a line holds a fingerprint');
        }
      };

      for (const how of ['fails', 'does-nothing'] as const) {
        // 1. the shot is committed and read back, but the key cannot be confirmed withdrawn: NOT a pass
        const out: string[] = [];
        const err: string[] = [];
        const code = await runCheck([first.base], env, (l) => out.push(l), (l) => err.push(l), { injectWithdrawal: how });
        assert.equal(code, 1, `${how}: a check whose key is not confirmed withdrawn exits non-zero`);
        assert.deepEqual(out, [], `${how}: no pass line`);
        assert.equal(err.length, 1, `${how}: one plain line: ${err.join(' / ')}`);
        assert.match(err[0]!, /^check failed \(test key not withdrawn\): the test shot was committed and read back, but the test key may still be live /);
        assert.ok(err[0]!.includes('reserved test bay zz-check') && err[0]!.includes('npm run check again') && err[0]!.includes('withdraws any leftover test key when it starts'), `${how}: the line names the step`);
        assert.equal(await liveCheckKeys(c), 1, `${how}: the key IS live, as the line says (it was not claimed withdrawn)`);
        await noSecrets(err);

        // 2. the named step: the next check withdraws it at its start and passes only when none is live at its end
        const out2: string[] = [];
        const err2: string[] = [];
        assert.equal(await runCheck([first.base], env, (l) => out2.push(l), (l) => err2.push(l)), 0, err2.join('\n'));
        assert.deepEqual(out2, ['writer ready: a test shot was committed and read back']);
        assert.deepEqual(err2, []);
        assert.equal(await liveCheckKeys(c), 0, `${how}: after the next check no key for zz-check is live`);
      }

      // 3. a check that FAILS for its own reason and whose key cannot be confirmed withdrawn says both, in two lines, and still exits non-zero
      const out3: string[] = [];
      const err3: string[] = [];
      assert.equal(await runCheck([second.base], env, (l) => out3.push(l), (l) => err3.push(l), { injectWithdrawal: 'fails' }), 1);
      assert.deepEqual(out3, []);
      assert.equal(err3.length, 2, err3.join(' / '));
      assert.match(err3[0]!, /^check failed \(503\): /);
      assert.match(err3[1]!, /^the test key may still be live /);
      assert.equal(await liveCheckKeys(c), 1);
      await noSecrets(err3);
      assert.equal(await runCheck([first.base], env, () => undefined, () => undefined), 0);
      assert.equal(await liveCheckKeys(c), 0);

      // 4. a pass leaves no live key (the family's other half), also when read from the table and not from the check's own word
      assert.equal(await runCheck([first.base], env, () => undefined, () => undefined), 0);
      assert.equal(await liveCheckKeys(c), 0, 'a check that passes leaves no live zz-check key');
    } finally {
      await closeAll(first, second);
      await c.end();
    }
  });
});

// ---- round 7, sitting B (review 7, finding 5): an enrol whose outcome is not known counts as enrolled, and the confirmation cannot be outrun by it ----
test('E9. an enrol whose answer is lost counts as enrolled: it can never leave a live key behind the check (the table refuses it after the withdrawal), and when the withdrawal cannot be confirmed the line says so', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    let first: Running | undefined;
    try {
      first = await startHosted(db);
      const env = { SIM_HUB_DATABASE_URL: urlOf(db) };
      const lateEnrol = (fp: string): Promise<unknown> => c.query("insert into sim_keys (bay, fingerprint) values ('zz-check', $1)", [fp]);
      const clean = (lines: string[]): void => {
        for (const l of lines) assert.ok(!/[0-9a-f]{64}/.test(l) && !/[A-Za-z0-9_-]{43}/.test(l), `a line holds a key or a fingerprint: ${l}`);
      };

      // (a) the enrol is lost on its way and reaches the table only AFTER the check has withdrawn and read: the table refuses it, no key is ever live
      let fpA = '';
      const errA: string[] = [];
      const codeA = await runCheck([first.base], env, () => undefined, (l) => errA.push(l), {
        totalMs: 1500,
        hooks: { enrol: async (fp) => { fpA = fp; await new Promise<void>(() => undefined); } },
      });
      assert.equal(codeA, 1, 'a check whose enrol never answered is not a pass');
      assert.equal(errA.length, 1, errA.join(' / '));
      assert.match(errA[0]!, /^check failed \(timeout\): /);
      assert.equal(await liveCheckKeys(c), 0, 'confirmed: no key is live when the check ends');
      assert.match(fpA, /^[0-9a-f]{64}$/);
      await assert.rejects(() => lateEnrol(fpA), (e: { code?: string }) => e.code === '23505', 'the late enrol is refused by the table');
      assert.equal(await liveCheckKeys(c), 0, 'and no key is live after it either');
      clean(errA);

      // (b) the enrol was committed and its answer lost: the withdrawal takes it
      const errB: string[] = [];
      const codeB = await runCheck([first.base], env, () => undefined, (l) => errB.push(l), {
        totalMs: 1500,
        hooks: { enrol: async (_fp, send) => { await send(); await new Promise<void>(() => undefined); } },
      });
      assert.equal(codeB, 1);
      assert.equal(errB.length, 1, errB.join(' / '));
      assert.equal(await liveCheckKeys(c), 0, 'the committed key was withdrawn and read as withdrawn');
      clean(errB);

      // (c) the enrol is lost AND the withdrawal cannot be confirmed: an enrol whose outcome is unknown counts as enrolled, so the line about the key is said,
      // and it is true: the late enrol makes a live key, which the next check withdraws at its start
      let fpC = '';
      const errC: string[] = [];
      const codeC = await runCheck([first.base], env, () => undefined, (l) => errC.push(l), {
        totalMs: 1500,
        injectWithdrawal: 'fails',
        hooks: { enrol: async (fp) => { fpC = fp; await new Promise<void>(() => undefined); } },
      });
      assert.equal(codeC, 1);
      assert.equal(errC.length, 2, errC.join(' / '));
      assert.match(errC[0]!, /^check failed \(timeout\): /);
      assert.match(errC[1]!, /^the test key may still be live /);
      clean(errC);
      await lateEnrol(fpC);
      assert.equal(await liveCheckKeys(c), 1, 'the line was true: the enrol that was in flight made a live key');

      // the next check withdraws it at its start and passes only when none is live at its end
      const out2: string[] = [];
      assert.equal(await runCheck([first.base], env, (l) => out2.push(l), () => undefined), 0);
      assert.deepEqual(out2, ['writer ready: a test shot was committed and read back']);
      assert.equal(await liveCheckKeys(c), 0, 'the next check leaves no live key');
    } finally {
      await closeAll(first);
      await c.end();
    }
  });
});

void STREAM_C;
