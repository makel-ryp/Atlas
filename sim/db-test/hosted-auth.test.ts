// Hosted server: who may ask (tests 1, 2, 9, 10 of the brief's list).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admin, closeAll, copies, enrolKey, expectEnd, getRounds, postCount, postShots, raw, startHosted, STREAM_A, tablesText, urlOf, withDatabase } from './hosted-helper.js';
import { fingerprintOf, withdrawKey } from '../hub/src/hosted-db.js';
import { makeKeyText } from '../cli/bay-key-file.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIM = join(HERE, '..');
const TSX = join(SIM, 'node_modules', 'tsx', 'dist', 'cli.mjs');

/** Runs the real key command as a process, with the database address only in its environment. */
function keysCommand(url: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [TSX, join(SIM, 'hub', 'src', 'keys.ts'), ...args], {
    cwd: SIM,
    env: { ...process.env, SIM_HUB_DATABASE_URL: url },
    encoding: 'utf8',
    timeout: 90_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('1. no key, a wrong key, a withdrawn key and a fingerprint used as a key are each 401, and the tables do not change', { timeout: 240_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const good = await enrolKey(c, 'bay-4');
      const old = await enrolKey(c, 'bay-4');
      await withdrawKey(c, 'bay-4', old.number);
      const fp = ((await c.query('select fingerprint from sim_keys where id = $1', [good.number])).rows[0] as { fingerprint: string }).fingerprint;
      const before = await tablesText(c);
      const bad: Array<[string, string | undefined]> = [
        ['no key', undefined],
        ['a wrong key', 'A'.repeat(43)],
        ['a withdrawn key', old.key],
        ['a fingerprint', fp],
        ['a key with junk in it', 'not a key!'],
      ];
      for (const [what, key] of bad) {
        const p = await postShots(run.base, 'bay-4', key, STREAM_A, 1, copies[0]!.records);
        assert.equal(p.status, 401, `post with ${what}`);
        assert.deepEqual(p.body, { error: 'unauthorized' });
        const g = await getRounds(run.base, 'bay-4', key);
        assert.equal(g.status, 401, `read with ${what}`);
        const other = await raw(run.base, { path: '/somewhere/else', headers: key === undefined ? {} : { Authorization: `Bearer ${key}` } });
        assert.equal(other.status, 401, `another address with ${what}`);
      }
      assert.equal(await tablesText(c), before, 'the tables are unchanged');
      // the key itself works, and /healthz needs no key
      assert.equal((await postShots(run.base, 'bay-4', good.key, STREAM_A, 1, copies[0]!.records)).status, 200);
      assert.equal((await raw(run.base, { path: '/healthz' })).status, 200);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('1b. the answer is decided before the body is read', { timeout: 240_000 }, async () => {
  await withDatabase(async (db) => {
    const run = await startHosted(db);
    try {
      const u = new URL(run.base);
      const answer = await new Promise<string>((resolve, reject) => {
        const s = net.connect({ host: u.hostname, port: Number(u.port) });
        let text = '';
        const t = setTimeout(() => { s.destroy(); reject(new Error('no answer before the body was sent')); }, 5000);
        s.on('data', (d) => {
          text += d.toString();
          if (text.includes('\r\n\r\n')) { clearTimeout(t); s.destroy(); resolve(text); }
        });
        s.on('error', () => undefined);
        // the headers promise a big body that never comes
        s.write(`POST /v1/bays/bay-4/shots HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5000000\r\nSim-Stream: ${STREAM_A}\r\nSim-Post: 1\r\n\r\n{"rec`);
      });
      assert.match(answer, /^HTTP\/1\.1 401 /);
    } finally {
      await closeAll(run);
    }
  });
});

test('2. bay 4\'s key on bay 5\'s address is 403 and writes nothing; a good key is 200', { timeout: 240_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const k4 = await newKeyFor(c, 'bay-4');
      await newKeyFor(c, 'bay-5');
      const before = await tablesText(c);
      const p = await postShots(run.base, 'bay-5', k4, STREAM_A, 1, copies[0]!.records);
      assert.equal(p.status, 403);
      assert.deepEqual(p.body, { error: 'wrong_bay' });
      assert.equal((await getRounds(run.base, 'bay-5', k4)).status, 403);
      assert.equal(await tablesText(c), before, 'the tables are unchanged');
      const ok = await postShots(run.base, 'bay-4', k4, STREAM_A, 1, copies[0]!.records);
      assert.equal(ok.status, 200);
      assert.equal(await postCount(c), 1);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

async function newKeyFor(c: import('pg').Client, bay: string): Promise<string> {
  return (await enrolKey(c, bay)).key;
}

test('9. the key command enrols a bay PC\'s fingerprint and never shows a key (it makes none); no table holds the key; list shows neither key nor fingerprint; withdraw makes the next request 401', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    const url = urlOf(db);
    try {
      // the bay PC makes the key; only its fingerprint comes to the key command
      const key = makeKeyText();
      const fp = fingerprintOf(key);
      const made = keysCommand(url, 'add', 'bay-9', fp);
      assert.equal(made.code, 0, made.err);
      assert.equal(made.out.includes(key), false, 'the command never shows a key');
      assert.equal(made.out.includes(fp), false, 'nor the whole fingerprint');
      assert.equal(made.err.includes(key), false);
      assert.equal((await tablesText(c)).includes(key), false, 'no table holds the key');
      assert.ok((await tablesText(c)).includes(fp), 'the fingerprint is what is kept');

      const listed = keysCommand(url, 'list');
      assert.equal(listed.code, 0, listed.err);
      assert.ok(listed.out.includes('bay-9'));
      for (const secret of [key, fp]) {
        assert.equal(listed.out.includes(secret), false);
        assert.equal(listed.err.includes(secret), false);
      }

      assert.equal((await postShots(run.base, 'bay-9', key, STREAM_A, 1, copies[0]!.records)).status, 200);

      // a second live key for the bay: withdraw must now say which
      const key2 = makeKeyText();
      const second = keysCommand(url, 'add', 'bay-9', fingerprintOf(key2));
      assert.equal(second.code, 0, second.err);
      assert.equal((await postShots(run.base, 'bay-9', key2, STREAM_A, 2, copies[1]!.records)).status, 200, 'a second key for the same bay works');
      const vague = keysCommand(url, 'withdraw', 'bay-9');
      assert.notEqual(vague.code, 0);
      assert.match(vague.err, /more than one live key/);
      assert.equal((await postShots(run.base, 'bay-9', key, STREAM_A, 3, copies[2]!.records)).status, 200, 'nothing was withdrawn');
      const number = (await c.query('select id from sim_keys order by id limit 1')).rows[0] as { id: string };
      const gone = keysCommand(url, 'withdraw', 'bay-9', number.id);
      assert.equal(gone.code, 0, gone.err);
      // no restart: the very next request is refused
      assert.equal((await postShots(run.base, 'bay-9', key, STREAM_A, 4, copies[3]!.records)).status, 401);
      assert.equal((await getRounds(run.base, 'bay-9', key)).status, 401);
      assert.equal((await postShots(run.base, 'bay-9', key2, STREAM_A, 4, copies[3]!.records)).status, 200, 'the other key still works');
      for (const out of [made.out, made.err, listed.out, listed.err, gone.out, gone.err, vague.out, vague.err]) {
        assert.equal(out.includes(url), false);
        assert.equal(out.includes(db.password), false);
      }
      assert.notEqual(keysCommand(url, 'add', 'Bad Bay!', fp).code, 0);
      // make is gone: an unknown command, refused with the usage, and it prints no key
      const gone2 = keysCommand(url, 'make', 'bay-9');
      assert.equal(gone2.code, 2);
      assert.equal(gone2.out, '');
      assert.equal(/[A-Za-z0-9_-]{43}/.test(gone2.out + gone2.err), false, 'no key is printed');
      assert.equal(/\bmake\b/.test(gone2.err.replace(/^usage:.*$/m, '')), false);
      assert.notEqual(keysCommand(url, 'frobnicate').code, 0);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});

test('10. nothing the server or the command prints holds a key, a fingerprint, the database address, or a player name or id', { timeout: 300_000 }, async () => {
  await withDatabase(async (db) => {
    const c = await admin(db);
    const url = urlOf(db);
    const key = makeKeyText();
    const fp = fingerprintOf(key);
    const made = keysCommand(url, 'add', 'bay-10', fp);
    assert.equal(made.code, 0, made.err);
    const uniqueName = `ZZTEST-UNIQUE-${randomUUID()}`;
    const uniqueGuid = randomUUID();
    const run = await startHosted(db, {
      hooks: {
        commit: async (client) => {
          if (failNext) throw Object.assign(new Error(`could not commit for ${uniqueName} ${key} ${url}`), { code: 'ZZ_TEST' });
          await client.query('COMMIT');
        },
      },
    });
    let failNext = false;
    expectEnd(run); // this test makes one commit fail on purpose, and the server then asks to end
    try {
      const mine = copies[0]!.records.map((r) => ({ ...r, PlayerName: uniqueName, UserGuid: uniqueGuid }));
      assert.equal((await postShots(run.base, 'bay-10', key, STREAM_A, 1, mine)).status, 200);
      assert.equal((await postShots(run.base, 'bay-10', key, STREAM_A, 1, mine)).status, 200);
      assert.equal((await postShots(run.base, 'bay-10', key, STREAM_A, 5, mine)).status, 409);
      assert.equal((await postShots(run.base, 'bay-10', key, STREAM_A, 2, [mine[0], { ...mine[1], HoleShot: uniqueName }])).status, 400);
      assert.equal((await postShots(run.base, 'bay-10', 'x'.repeat(43), STREAM_A, 1, mine)).status, 401);
      assert.equal((await postShots(run.base, 'bay-11', key, STREAM_A, 1, mine)).status, 403);
      assert.equal((await raw(run.base, { method: 'POST', path: '/v1/bays/bay-10/shots', headers: { Authorization: `Bearer ${key}`, 'Sim-Stream': STREAM_A, 'Sim-Post': '2', 'Content-Type': 'application/json' }, body: `{"records": ${uniqueName}` })).status, 400);
      assert.equal((await getRounds(run.base, 'bay-10', key)).status, 200);
      failNext = true;
      assert.equal((await postShots(run.base, 'bay-10', key, STREAM_A, 2, mine.slice(0, 1))).status, 503);
      await new Promise((r) => setTimeout(r, 600));
      const everything = [...run.lines.all(), made.out, made.err].join('\n');
      assert.ok(run.lines.log.length > 5, 'something was printed to check');
      for (const secret of [fp, uniqueName, uniqueGuid, url, db.password, `127.0.0.1:${db.port}`, `:${db.port}/`]) {
        assert.equal(everything.includes(secret), false, `printed text holds ${secret.slice(0, 12)}...`);
      }
      // the key is shown by nothing: the key command never sees it
      assert.equal(run.lines.all().join('\n').includes(key), false);
      assert.equal(made.err.includes(key), false);
    } finally {
      await closeAll(run);
      await c.end();
    }
  });
});
