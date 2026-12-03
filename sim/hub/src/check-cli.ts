// The readiness check: `npm run check -- https://<domain>`, run in the service's shell from the owner's own computer.
// /healthz is not writer readiness (a server that waits for the writer lock answers it 200). This check makes a temporary key for the reserved test
// bay, in memory, posts one made-up shot as post 1 of a new stream for that bay, reads it back with the key, and withdraws the key, in every ending.
// It never prints the key or a fingerprint, never touches a real bay's stream, never follows a redirect, and has a deadline on every wait.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { CHECK_BAY, destroyConnection, enrolCheckKey, ensureSchema, fingerprintOf, liveCheckKeys, shutCheckKey, withdrawCheckKeys } from './hosted-db.js';

export interface CheckOptions {
  /** Ends the check early (the owner pressed Ctrl+C): the key is still withdrawn. */
  signal?: AbortSignal;
  connectMs?: number;
  queryMs?: number;
  /** Each request to the server (the post, and the read). */
  requestMs?: number;
  /** The whole check, until the key is withdrawn. */
  totalMs?: number;
  /**
   * For the tests: makes every attempt to withdraw the test key fail, as if the database were gone ('fails'), or makes the withdrawal statement run and do nothing
   * ('does-nothing'), so a pass cannot rest on the statement not throwing: only reading the table after it shows whether the key is gone.
   */
  injectWithdrawal?: 'fails' | 'does-nothing';
  /**
   * For the tests: replaces the enrol of the test key. It is told the key's fingerprint (a test value) and the real enrol to run, and decides what happens: it may
   * never run it and never answer (the enrol is lost), run it and never answer (committed, the answer lost), or leave it for the test to make later.
   */
  hooks?: { enrol?: (fingerprint: string, send: () => Promise<void>) => Promise<void> };
}

/**
 * What the operator reads when the test key could not be confirmed withdrawn. The step is the next check: it withdraws any live key for the reserved bay at its
 * start (and says so by passing only when none is live at its end). It names no key and no fingerprint.
 */
const KEY_MAY_BE_LIVE =
  `the test key may still be live (it opens only the reserved test bay ${CHECK_BAY}, nothing else): run npm run check again once the database answers; ` +
  'it withdraws any leftover test key when it starts, and it passes only when none is live';

const USAGE = 'usage: npm run check -- https://<domain>   (or http://127.0.0.1:<port> for a server on this computer)';

/** The address the check accepts: https, or http on this computer only; no path, no user name, no query. Returns the origin, or undefined. */
export function checkedOrigin(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) return undefined;
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '' || (u.pathname !== '/' && u.pathname !== '')) return undefined;
  if (u.protocol === 'http:' && u.port === '') return undefined;
  return u.origin;
}

class Fail extends Error {
  constructor(readonly status: string, line: string) {
    super(line);
  }
}

/** The plain line for a status the server answered. Nothing from the answer's body is used. */
function lineFor(status: number, step: string): Fail {
  if (status === 503) return new Fail('503', `the server is not ready to take a post (it may still be waiting for the writer lock, or reading its posts back): wait a minute and run the check again; if it stays so, look at the deploy log (${step})`);
  if (status === 401) return new Fail('401', `the server did not accept the test key: this address may not be served from this database (${step})`);
  if (status === 409) return new Fail('409', `the server refused the test post as out of order (${step})`);
  if (status >= 300 && status < 400) return new Fail(String(status), `the server answered with a redirect, which the check never follows: use the address that serves directly (${step})`);
  return new Fail(String(status), `the server did not give the answer a ready server gives (${step})`);
}

/** Returns the exit code: 0 for a pass, 1 for a fail, 2 for a wrong command. */
export async function runCheck(argv: readonly string[], env: NodeJS.ProcessEnv, out: (line: string) => void, err: (line: string) => void, options: CheckOptions = {}): Promise<number> {
  if (argv.length !== 1) {
    err(USAGE);
    return 2;
  }
  const origin = checkedOrigin(argv[0] as string);
  if (origin === undefined) {
    err(`the address must be https, or http on this computer with a port, and nothing after the name. ${USAGE}`);
    return 2;
  }
  const url = env.SIM_HUB_DATABASE_URL;
  if (url === undefined || url === '') {
    err('SIM_HUB_DATABASE_URL is not set');
    return 1;
  }
  const connectMs = options.connectMs ?? 15_000;
  const queryMs = options.queryMs ?? 10_000;
  const requestMs = options.requestMs ?? 15_000;
  const totalMs = options.totalMs ?? 90_000;

  let client: pg.Client | undefined;
  let result: { code: number; line: string; to: 'out' | 'err' } | undefined;
  // True from the moment the enrol is ATTEMPTED: an enrol whose outcome is not known (its answer lost, or the check stopped while it was in flight) counts as enrolled.
  let enrolled = false;
  let checkFingerprint: string | undefined;
  let after: string | undefined; // a second line, printed after the result line
  const whole = new AbortController();
  const timer = setTimeout(() => whole.abort(), totalMs);
  const signals = [whole.signal, ...(options.signal === undefined ? [] : [options.signal])];
  const stopped = (): boolean => signals.some((s) => s.aborted);
  const steps = async (): Promise<void> => {
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: connectMs, query_timeout: queryMs });
    c.on('error', () => undefined);
    client = c;
    try {
      await c.connect();
    } catch {
      throw new Fail('no database', 'could not reach the database');
    }
    await ensureSchema(c, { deadlineMs: queryMs, queryMs });
    // what an earlier check that died may have left
    await withdrawCheckKeys(c, queryMs);
    const key = randomBytes(32).toString('base64url').replace(/^[^A-Za-z0-9]/, 'k');
    if (stopped()) throw new Fail('stopped', 'the check was stopped');
    const fp = fingerprintOf(key);
    checkFingerprint = fp;
    enrolled = true;
    const send = (): Promise<void> => enrolCheckKey(c, fp, queryMs);
    if (options.hooks?.enrol) await options.hooks.enrol(fp, send);
    else await send();
    const token = randomBytes(4).toString('hex');
    const stream = randomBytes(16).toString('hex');
    const base = `${origin}/v1/bays/${CHECK_BAY}`;
    const request = async (path: string, init: RequestInit, step: string): Promise<Response> => {
      if (stopped()) throw new Fail('stopped', 'the check was stopped');
      try {
        return await fetch(`${base}${path}`, { ...init, redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(requestMs), ...signals]) });
      } catch {
        if (stopped()) throw new Fail('stopped', 'the check was stopped');
        throw new Fail('no answer', `the server did not answer in time, or could not be reached (${step})`);
      }
    };
    // one made-up shot, plainly test data: the player is ZZTEST-CHECK, the course and the user are the reserved name
    const shot = { ShotID: `${CHECK_BAY}-${token}`, UserGuid: `${CHECK_BAY}-${token}`, PlayerName: `ZZTEST-CHECK-${token}`, CourseKey: CHECK_BAY, RoundID: 1 + (randomBytes(4).readUInt32BE() % 1_000_000_000), Hole: 1, HoleShot: 1, HolePar: 4, HoleResult: 0, ShotResult: 0 };
    const auth = { Authorization: `Bearer ${key}` };
    const posted = await request('/shots', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'Sim-Stream': stream, 'Sim-Post': '1' }, body: JSON.stringify({ records: [shot] }) }, 'the test post');
    if (posted.status !== 200) throw lineFor(posted.status, 'the test post');
    const counts = (await posted.json().catch(() => undefined)) as { added?: unknown } | undefined;
    if (counts?.added !== 1) throw new Fail('200', 'the server took the test post but did not count it as one new shot (the test post)');
    const read = await request('/rounds', { method: 'GET', headers: auth }, 'the read-back');
    if (read.status !== 200) throw lineFor(read.status, 'the read-back');
    const text = await read.text().catch(() => '');
    if (!text.includes(`ZZTEST-CHECK-${token}`)) throw new Fail('200', 'the server answered the read-back without the test shot in it (the read-back)');
    result = { code: 0, line: 'writer ready: a test shot was committed and read back', to: 'out' };
  };
  try {
    await Promise.race([steps(), new Promise<never>((_, reject) => whole.signal.addEventListener('abort', () => reject(new Fail('timeout', `the check did not finish within ${Math.round(totalMs / 1000)} s`))))]);
  } catch (e) {
    if (e instanceof Fail) result = { code: 1, line: `check failed (${e.status}): ${e.message}`, to: 'err' };
    else if (e instanceof Error && /did not answer within|schema lock|timeout/i.test(e.message)) result = { code: 1, line: 'check failed (no database answer): the database did not answer in time', to: 'err' };
    else result = { code: 1, line: 'check failed: the check could not run (the database refused a step)', to: 'err' };
  } finally {
    clearTimeout(timer);
    // The key is withdrawn in every ending, on a connection of its own if the first one is not to be trusted.
    if (enrolled || client !== undefined) {
      // Withdrawn means CONFIRMED: after the withdrawal, the table is read, and no key for the reserved bay is live. A statement that did not throw proves nothing.
      // An enrol whose outcome is not known cannot outrun this: its fingerprint is shut in the table first (shutCheckKey), so a late enrol is refused by the table.
      let confirmed = false;
      for (let attempt = 0; attempt < 2 && !confirmed; attempt++) {
        const w = new pg.Client({ connectionString: url, connectionTimeoutMillis: connectMs, query_timeout: queryMs });
        w.on('error', () => undefined);
        try {
          await w.connect();
          if (options.injectWithdrawal === 'fails') throw new Error('injected');
          if (options.injectWithdrawal !== 'does-nothing') {
            // First the fingerprint is put in the table already withdrawn (so an enrol that is still on its way, or whose answer was lost, can no longer make a live
            // key: the table refuses a second row for it), then every live key of the bay is withdrawn, then the table is read.
            if (checkFingerprint !== undefined) await shutCheckKey(w, checkFingerprint, queryMs);
            await withdrawCheckKeys(w, queryMs);
          }
          confirmed = (await liveCheckKeys(w, queryMs)) === 0;
        } catch {
          // tried again once
        } finally {
          destroyConnection(w);
          void w.end().catch(() => undefined);
        }
      }
      if (!confirmed && enrolled) {
        if (result?.code === 0) result = { code: 1, line: `check failed (test key not withdrawn): the test shot was committed and read back, but ${KEY_MAY_BE_LIVE}`, to: 'err' };
        else after = KEY_MAY_BE_LIVE;
      }
    }
    if (client !== undefined) {
      destroyConnection(client);
      void client.end().catch(() => undefined);
    }
  }
  (result?.to === 'out' ? out : err)(result?.line ?? 'check failed');
  if (after !== undefined) err(after);
  return result?.code ?? 1;
}
