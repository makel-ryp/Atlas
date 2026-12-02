// Card 13, fix round 6, sitting D, item 5: no statement to the database goes out without a deadline. The rule, as a source pin: in the hosted server's
// own files a statement is sent only through the named helpers (q() with its deadline, and poolQuery(), which goes through q()); a bare `.query` is
// allowed only in the places named below, each with the reason it is bounded. A new bare call, in a new place or an old one, fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../src');

interface Hit {
  where: string;
  text: string;
}

/** Every use of a property or element named `query` (a call or not), and the name of the function it sits in ('' at the top). */
export function queryUses(source: string): Hit[] {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const hits: Hit[] = [];
  const nameOf = (n: ts.Node): string => {
    for (let p: ts.Node | undefined = n.parent; p !== undefined; p = p.parent) {
      if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name !== undefined) return p.name.getText(sf);
      if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent)) return p.parent.name.getText(sf);
      if (ts.isPropertyAssignment(p) && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))) return p.name.getText(sf);
    }
    return '';
  };
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && n.name.text === 'query') hits.push({ where: nameOf(n), text: n.getText(sf) });
    else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === 'query') hits.push({ where: nameOf(n), text: n.getText(sf) });
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

/** The files of the hosted server and the key and check commands. */
const FILES = readdirSync(SRC).filter((f) => f.endsWith('.ts')).sort();

// The only bare `.query` calls, by file and function, with how many and why each is bounded.
const ALLOWED: Record<string, Record<string, { count: number; why: string }>> = {
  'hosted-db.ts': {
    q: { count: 1, why: 'q() is the helper: the statement carries pg query_timeout and q() races it against a timer of its own' },
    withdrawKey: { count: 2, why: 'run only by the key command, whose client has pg query_timeout and whose whole run has a 60 s limit (keys-cli.ts)' },
    listKeys: { count: 1, why: 'the same: run only by the key command, bounded by its client query_timeout and its 60 s limit' },
  },
};

test('D1. a statement goes to the database only through the named helpers: no bare .query in hosted.ts, and in hosted-db.ts only inside q() and the key command\'s own three', () => {
  assert.ok(FILES.includes('hosted.ts') && FILES.includes('hosted-db.ts'), 'the files were found');
  for (const f of FILES) {
    const found = queryUses(readFileSync(join(SRC, f), 'utf8'));
    const allowed = ALLOWED[f] ?? {};
    const byFn = new Map<string, number>();
    for (const h of found) byFn.set(h.where, (byFn.get(h.where) ?? 0) + 1);
    for (const [fn, n] of byFn) {
      const a = allowed[fn];
      assert.ok(a !== undefined, `${f}: a bare .query in ${fn === '' ? 'the top level' : `${fn}()`} (${found.filter((h) => h.where === fn).map((h) => h.text).join('; ')}): send it through q() or poolQuery(), which have the deadline`);
      assert.equal(n, a.count, `${f}: ${fn}() has ${n} bare .query, ${a.count} allowed (${a.why})`);
    }
    for (const fn of Object.keys(allowed)) assert.ok(byFn.has(fn), `${f}: ${fn}() no longer has the bare .query the list names: update the list`);
  }
});

test('D2. the allowed places are bounded as said: the key command\'s and the check\'s clients carry pg query_timeout; q() sets query_timeout on its statement; poolQuery goes through q()', () => {
  for (const f of ['keys-cli.ts', 'check-cli.ts']) {
    const src = readFileSync(join(SRC, f), 'utf8');
    const clients = [...src.matchAll(/new pg\.Client\(\{[^}]*\}\)/g)].map((m) => m[0]);
    assert.ok(clients.length >= 1, `${f} makes a client`);
    for (const c of clients) assert.match(c, /query_timeout:/, `${f}: a client without query_timeout: ${c}`);
    assert.equal((src.match(/new pg\.Client\(/g) ?? []).length, clients.length, `${f}: every client was seen`);
  }
  const db = readFileSync(join(SRC, 'hosted-db.ts'), 'utf8');
  assert.match(db, /c\.query\(\{ text, values, query_timeout: ms \+ 1000 \}/, 'q() gives its statement a query_timeout');
  const hosted = readFileSync(join(SRC, 'hosted.ts'), 'utf8');
  assert.match(hosted, /const r = await q\(c, text, values, ms, what\);/, 'poolQuery sends its statement through q()');
});

test('D3. the guard bites: a bare lock try, a bare settings call, a bare read-back, a statement through an alias or an element access, each is found', () => {
  const src = `
    async function takeLock(w) { return await w.query('select pg_try_advisory_lock($1::bigint)', [1]); }
    const settings = async (w) => w.query('select set_config($1, $2, false)', ['a', 'b']);
    class X { async readBack() { return this.w['query']('select 1'); } }
    const run = writer.query;
    function q(c) { return c.query('select 1'); }
  `;
  const found = queryUses(src);
  assert.deepEqual(found.map((h) => h.where), ['takeLock', 'settings', 'readBack', '', 'q']);
  // and the real files' list is judged by the same function: a copy of hosted.ts with the lock try made bare is not accepted
  const real = readFileSync(join(SRC, 'hosted.ts'), 'utf8');
  const mutated = real.replace("await q(writer, 'select pg_try_advisory_lock($1::bigint) as got', [WRITER_LOCK_KEY], queryMs, 'taking the writer lock')", "await writer.query('select pg_try_advisory_lock($1::bigint) as got', [WRITER_LOCK_KEY])");
  assert.notEqual(mutated, real, 'the mutation was applied to the copy');
  assert.deepEqual(queryUses(real), []);
  assert.equal(queryUses(mutated).length, 1);
});

// Round 7 (the outside reviewer's P2): the bound on "a dead writer's lock is let go and a second copy takes it" is a SUM, case by case, of the database's own
// settings and the second copy's next try. The sum is computed here from the defaults the server runs with, so a paper cannot keep a number the settings do not give.
import { DEFAULT_SESSION_LIMITS, sessionSettings } from '../src/hosted-db.js';
import { createHosted, DEFAULT_LOCK_RETRY_MS } from '../src/hosted.js';

// The second copy's next try is READ from the server (its own deadlines(), the interval it really runs with, which comes from DEFAULT_LOCK_RETRY_MS), never
// written here again: a default changed in the server changes every sum below, and the papers' numbers are pinned to the sums.
const SECOND_COPY_TRIES_EVERY_MS = createHosted({ databaseUrl: 'postgres://unused' }).deadlines().lockRetryMs;
const CLAIM_MS = 20_000;

/** The cases of a writer's session outliving its process, and the bound each gives (ms) from the moment the writer was last known to be alive. */
export function boundsOf(l: typeof DEFAULT_SESSION_LIMITS): Record<string, number> {
  const retry = SECOND_COPY_TRIES_EVERY_MS;
  return {
    'idle': l.idleSessionMs + retry,
    'idle in a transaction': l.idleInTransactionMs + retry,
    'sending an answer nobody acknowledges': l.tcpUserTimeoutMs + retry,
    // running or waiting: the statement ends at its deadline (the longer of the two: a lock wait is also a statement), and what is left is idle
    'running or waiting, inside a transaction (a post write), with the aborted-transaction tail': l.statementMs + l.idleInTransactionMs + retry,
    'running or waiting, outside a transaction (the ping, a read-back page), with the idle tail': l.statementMs + l.idleSessionMs + retry,
  };
}

test('D4. the bound of every case is the sum of the settings the server runs with, and none is over the 20 seconds the papers claim', () => {
  assert.equal(SECOND_COPY_TRIES_EVERY_MS, DEFAULT_LOCK_RETRY_MS, 'the server runs with the one exported interval');
  assert.equal(SECOND_COPY_TRIES_EVERY_MS, 2000, 'the second copy tries every 2 s: the papers say so');
  const b = boundsOf(DEFAULT_SESSION_LIMITS);
  assert.deepEqual(Object.values(b), [14_000, 12_000, 17_000, 17_000, 19_000], 'the numbers the papers give: 14, 12, 17, 17 and 19 seconds');
  assert.equal(Object.keys(b).length, 5);
  for (const [name, ms] of Object.entries(b)) assert.ok(ms <= CLAIM_MS, `${name}: ${ms} ms is over the ${CLAIM_MS} ms the papers claim`);
  // lock_timeout is the shorter, specific limit: it is under the statement's, so a lock wait ends no later than any other statement
  assert.ok(DEFAULT_SESSION_LIMITS.lockMs < DEFAULT_SESSION_LIMITS.statementMs);
  // the statement limit is the post's and the ping's own deadline (one number: the slow-but-healthy limit); the settings are really asked for
  assert.equal(DEFAULT_SESSION_LIMITS.statementMs, 5000);
  const asked = Object.fromEntries(sessionSettings(DEFAULT_SESSION_LIMITS));
  assert.equal(asked.statement_timeout, '5000');
  assert.equal(asked.lock_timeout, '3000');
  assert.equal(asked.client_connection_check_interval, '2000');
  // negative: a setting that would break a case's bound is seen (the sum is not a constant)
  assert.ok(boundsOf({ ...DEFAULT_SESSION_LIMITS, idleSessionMs: 15_000 })['running or waiting, outside a transaction (the ping, a read-back page), with the idle tail']! > CLAIM_MS, 'idle_session_timeout 15 s with a 5 s statement would give 22 s');
});
