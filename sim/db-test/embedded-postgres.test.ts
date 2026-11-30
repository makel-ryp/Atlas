// Proof that the test database works on this machine: starts on loopback, takes two connections,
// shows the advisory lock rules the hosted server will rely on, and leaves nothing behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { portOpen, startTestDb } from './helper.js';

const LOCK_KEY = 4242;

test('the test database starts on loopback, locks like a writer lock, and leaves nothing behind', { timeout: 180_000 }, async () => {
  const db = await startTestDb();
  const clients: pg.Client[] = [];
  let stopMs = -1;
  try {
    assert.equal(await portOpen(db.port), true, 'the port answers while it runs');
    const connect = async (): Promise<pg.Client> => {
      const c = new pg.Client({ host: '127.0.0.1', port: db.port, user: db.user, password: db.password, database: db.database });
      await c.connect();
      clients.push(c);
      return c;
    };
    const a = await connect();
    const b = await connect();
    const take = async (c: pg.Client): Promise<boolean> =>
      ((await c.query('select pg_try_advisory_lock($1) as got', [LOCK_KEY])).rows[0] as { got: boolean }).got;

    assert.equal(await take(a), true, 'the first connection takes the lock');
    assert.equal(await take(b), false, 'the second connection is refused while the first holds it');
    await a.end();
    clients.splice(clients.indexOf(a), 1);
    let got = false;
    for (let i = 0; i < 50 && !got; i++) {
      got = await take(b);
      if (!got) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(got, true, 'the second connection takes it after the first is closed');
    await b.end();
    clients.splice(clients.indexOf(b), 1);
  } finally {
    for (const c of clients) await c.end().catch(() => {});
    // stop() throws, and so fails the test, if the port is still open, a process of ours is left,
    // or the folder cannot be removed.
    ({ stopMs } = await db.stop());
  }
  assert.equal(await portOpen(db.port), false, 'the port is closed after stop');
  assert.equal(existsSync(db.dir), false, 'the temp folder is gone');
  console.log(`test database: start ${db.startMs} ms (initdb included), stop ${stopMs} ms`);
});
