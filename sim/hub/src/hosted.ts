// The hosted server: the same scoring library as the PC hub, kept in a database, open to the internet
// only with a key per bay. It is a second server beside server.ts, not a change to it.
//
// What it promises:
// - A post is answered 200 only after its transaction is committed. If a commit fails or its outcome is not
//   known, or the writer connection is lost, it answers 503 and asks the process to end; Railway starts it
//   again and it reads the truth back.
// - No answer shows a post that is not committed: reads are served from a view made after each commit.
// - One writer: the writer connection holds a database advisory lock for as long as the server runs. A
//   second copy waits, answering 503 busy, and takes over when the first ends.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { RoundBook, UnknownLayoutError, validateRecord, MAX_RECORDS, type IngestCounts, type ShotRecord } from '../../core/src/index.js';
import { MAX_ACTIVE_POSTS } from './server.js';
import { applySessionLimits, BAY_RE, SessionSettingError, DEFAULT_SESSION_LIMITS, DeadlineError, destroyConnection, ensureSchema, fingerprintOf, q, sessionSettings, WRITER_LOCK_KEY, type SessionLimits } from './hosted-db.js';

export type HostedState = 'waiting' | 'loading' | 'ready' | 'ending';

/**
 * The most a post may hold on the hosted server, 16 MiB. The sum: the bay program sends at most 200 records in one post
 * (BATCH_RECORDS in collector.ts), and the largest record GSPro wrote in the recording is 62,082 bytes, so the worst post
 * it can really send is 200 x 62,083 + 14 = 12,416,614 bytes; 16 MiB (16,777,216) leaves about 35 percent over that.
 * The library caps a record's number of values, not its bytes, so the bay program's own batch is the real bound; a post
 * over this is refused 413, and the bay program does not send it again. The hub of one PC keeps its own 32 MB.
 */
export const HOSTED_MAX_BODY_BYTES = 16 * 1024 * 1024;
/**
 * Key lookups that may be in flight at once for a key the server knows to be live (the main lane). Every request is
 * looked up in the database before it is served; the lane only says which cap it counts against.
 */
export const MAX_KEY_LOOKUPS = 4;
/**
 * Key lookups in flight at once for any other key-shaped key (the small lane): a wrong key, a withdrawn one, or a key made
 * since the server last read the live keys. A caller with no key can fill this lane and nothing else, so a real bay's
 * lookups never wait behind it. When it is full the answer is 503 busy at once.
 */
export const MAX_UNKNOWN_LOOKUPS = 2;
/**
 * How often a copy that does not hold the writer lock tries again, in ms. One value, read by the server (the default of `lockRetryMs`) and by the tests and
 * papers that add it to every bound of a dead writer's lock being let go: the second copy takes the lock at its next try, so every bound includes this.
 */
export const DEFAULT_LOCK_RETRY_MS = 2000;
/**
 * The most bytes of posts one page of the read-back at start may hold (the sum of the posts' `records` text), 32 MiB, and the most posts in a page, 200.
 * The rule for every statement of the writer: it reads or writes a bounded amount, set so that at a stated slowest rate it ends well inside the
 * statement's own deadline (statement_timeout, 5 s). The sum: the largest post the server takes is 16 MiB (HOSTED_MAX_BODY_BYTES), so a page is at
 * least that (a lone post is always read, whatever the budget); 32 MiB at an assumed slowest 20 MB/s from the database to this process (a 160 Mbit/s
 * link, about 25 times slower than the 490 MB/s measured on this PC's loopback) takes 1.7 s, which is a third of the 5 s with room for the database's own
 * work. A page is never over the budget unless it is one post.
 */
export const READ_BACK_PAGE_BYTES = 32 * 1024 * 1024;
export const READ_BACK_PAGE_POSTS = 200;

export interface HostedOptions {
  /** The database address. Never printed. */
  databaseUrl: string;
  /** 0 picks a free port. Default 8080 (Railway passes its own through main.ts). */
  port?: number;
  /** Default 0.0.0.0. Tests use 127.0.0.1. */
  host?: string;
  /** Default 16 MiB (HOSTED_MAX_BODY_BYTES). */
  maxBodyBytes?: number;
  /** Lookups in flight at once for a key whose fingerprint is in the live set (the main lane); above it the answer is 503 busy and nothing is queued. Default 4. */
  maxKeyLookups?: number;
  /** Lookups in flight at once for any other key-shaped key (the small lane), same answer above it. Default 2. */
  maxUnknownLookups?: number;
  /** How often the live fingerprints are read again from the database. Default 5000 ms. */
  liveEveryMs?: number;
  /** How often /healthz's picture of the database is refreshed. Default 3000 ms. */
  healthEveryMs?: number;
  /** The server's own timeouts, so that none is Node's default. Defaults: headers 10 s, request 60 s, keep-alive 5 s. */
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
  /** Default 30 seconds. */
  bodyTimeoutMs?: number;
  /** How often a server without the writer lock tries again. Default 2000 ms (DEFAULT_LOCK_RETRY_MS). */
  lockRetryMs?: number;
  /** The most bytes of posts in one page of the read-back at start (a page always holds at least one post). Default 32 MiB (READ_BACK_PAGE_BYTES). */
  readBackPageBytes?: number;
  /**
   * The deadlines: no wait on the database is without one. Defaults and the reasons are in sim/hub/README.md.
   * A whole post write, from BEGIN to COMMIT. Default 5000 ms (the bay program's shortest post limit is 10 s).
   */
  postDeadlineMs?: number;
  /** Every other statement of the writer: the lock, the schema, each page of the read-back, the session settings. Default 10 000 ms. */
  queryDeadlineMs?: number;
  /** How often the idle writer is pinged (default 3000 ms), and the ping's deadline (default: the post's, 5000 ms, so one number names the slow-but-healthy limit). */
  pingEveryMs?: number;
  pingDeadlineMs?: number;
  /** A key lookup's deadline and the health look's deadline. Default 3000 ms each. */
  lookupDeadlineMs?: number;
  healthDeadlineMs?: number;
  /** How long the schema lock is tried for. Default 15 000 ms. */
  schemaDeadlineMs?: number;
  /** What the writer's own session sets on itself (keepalives and timeouts). */
  session?: Partial<SessionLimits>;
  /** Where status lines go (counts, states, bay names and codes only). Default console.log. */
  log?: (line: string) => void;
  warn?: (line: string) => void;
  /** How the process ends when the server cannot stand behind its answers. Default process.exit. A test sees it called. */
  exit?: (code: number) => void;
  /** Test hooks, never set outside the tests. */
  hooks?: {
    /** Replaces the COMMIT of a post. A test makes it fail, or fail after the commit has been made. */
    commit?: (client: pg.Client) => Promise<void>;
    /** Replaces the look at the database that /healthz is answered from. A test counts it or makes it fail. */
    health?: () => Promise<void>;
    /** Runs inside every key lookup, before its query, told which lane the lookup took. A test holds lookups here to fill a cap. */
    keyLookup?: (lane: 'main' | 'small') => Promise<void>;
    /** Told of every page of the read-back at start, before it is read: how many posts and how many bytes of posts it asks for. A test checks the bound. */
    page?: (p: { posts: number; bytes: number }) => void;
  };
}

export interface Hosted {
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  address(): { host: string; port: number } | undefined;
  state(): HostedState;
  /** Resolves when the server holds the writer lock and has read its posts back. Rejects if it is closed or ends first. */
  whenReady(): Promise<void>;
  /** The caps of the two lookup lanes. */
  lanes(): { main: number; small: number };
  /** The fingerprints of the keys the server believes live: only fingerprints, never a key. For the tests. */
  liveFingerprints(): string[];
  /** How many posts are in flight now. For the tests. */
  activePosts(): number;
  /** The settings the writer's own session holds now, read from the database on that session. For the tests. */
  writerSettings(): Promise<Record<string, string>>;
  /** The session settings (name and value) this server asks the database for on its writer session: what it really uses, defaults included. */
  sessionAsked(): Array<[string, string]>;
  /** The numbers this server runs with, for the report and the tests. */
  limits(): { maxBodyBytes: number; maxKeyLookups: number; healthEveryMs: number; headersTimeoutMs: number; requestTimeoutMs: number; keepAliveTimeoutMs: number };
  /** The deadlines this server runs with, in ms. */
  deadlines(): { postDeadlineMs: number; queryDeadlineMs: number; pingEveryMs: number; pingDeadlineMs: number; lookupDeadlineMs: number; healthDeadlineMs: number; schemaDeadlineMs: number; lockRetryMs: number };
  /** The largest page of the read-back this server asks for: posts and bytes (a page of one post may be over the bytes). */
  readBackPage(): { posts: number; bytes: number };
}

class BodyTooLarge extends Error {}
class BodyTimeout extends Error {}
class ClientAborted extends Error {}

interface Bay {
  book: RoundBook;
  /** The current stream, the number of its last post, a hash of that post's records, and the counts it was answered with. */
  stream: string;
  last: number;
  lastHash: string;
  lastCounts: IngestCounts;
  /** Every stream this bay has ever taken a post from. */
  seen: Set<string>;
  /** The answer to a read: made after each commit, so it never shows a post that is not committed. */
  view: string;
}

const EMPTY_VIEW = JSON.stringify({ rounds: [], rangeShots: 0, issues: [] });
const STREAM_RE = /^[A-Za-z0-9_-]{8,64}$/;
const POST_RE = /^[1-9][0-9]{0,8}$/;
const TOKEN_RE = /^Bearer +([A-Za-z0-9_-]{16,128})$/i;
const ROUTE_RE = /^\/v1\/bays\/([^/]+)\/(shots|rounds)$/;

/** The four counts in one fixed order, so an answer is the same bytes whether it came from memory or from the database. */
function inOrder(c: IngestCounts): IngestCounts {
  return { added: c.added, revised: c.revised, unchanged: c.unchanged, conflicts: c.conflicts };
}

function hashRecords(records: unknown): string {
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

function viewOf(book: RoundBook): string {
  return JSON.stringify({ rounds: book.rounds(), rangeShots: book.rangeShots, issues: book.issues() });
}

function isJson(contentType: string | undefined): boolean {
  if (contentType === undefined) return false;
  return (contentType.split(';')[0] as string).trim().toLowerCase() === 'application/json';
}

/** Only a plain code ever reaches the console. */
function plainCode(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'error';
}

/** Builds the hosted server. Nothing runs, connects or listens until listen() is called. */
export function createHosted(options: HostedOptions): Hosted {
  const log = options.log ?? ((l: string) => console.log(l));
  const warn = options.warn ?? ((l: string) => console.warn(l));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const limit = options.maxBodyBytes ?? HOSTED_MAX_BODY_BYTES;
  const maxLookups = options.maxKeyLookups ?? MAX_KEY_LOOKUPS;
  const maxUnknown = options.maxUnknownLookups ?? MAX_UNKNOWN_LOOKUPS;
  const liveMs = options.liveEveryMs ?? 5000;
  const healthMs = options.healthEveryMs ?? 3000;
  const headersTimeoutMs = options.headersTimeoutMs ?? 10_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
  const keepAliveTimeoutMs = options.keepAliveTimeoutMs ?? 5000;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? 30_000;
  const retryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
  const pageBytes = options.readBackPageBytes ?? READ_BACK_PAGE_BYTES;
  const postMs = options.postDeadlineMs ?? 5000;
  const queryMs = options.queryDeadlineMs ?? 10_000;
  const pingMs = options.pingEveryMs ?? 3000;
  const pingDeadlineMs = options.pingDeadlineMs ?? postMs;
  const lookupMs = options.lookupDeadlineMs ?? 3000;
  const healthDeadlineMs = options.healthDeadlineMs ?? 3000;
  const schemaMs = options.schemaDeadlineMs ?? 15_000;
  const sessionLimits: SessionLimits = { ...DEFAULT_SESSION_LIMITS, ...options.session };
  let heldNoted = false;
  const wantedPort = options.port ?? 8080;
  const wantedHost = options.host ?? '0.0.0.0';

  let server: Server | undefined;
  let bound: { host: string; port: number } | undefined;
  let state: HostedState = 'waiting';
  let closing = false;
  let holding = false;
  let writer: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let exitTimer: NodeJS.Timeout | undefined;
  let activePosts = 0;
  let lookups = 0;
  let unknownLookups = 0;
  // The fingerprints of the keys that were live at the last look at the database, and of every key a lookup has found since.
  // It only chooses the lane of a request: every request is still looked up, so a withdrawn key is refused at once.
  let live = new Set<string>();
  let foundSinceLook = new Set<string>();
  let reading = false;
  let liveTimer: NodeJS.Timeout | undefined;
  // What /healthz answers from: whether the last look at the database worked. A timer refreshes it; no request makes a query.
  let dbOk = false;
  // Whether the writer session's settings have been taken once (the first connect that got through them). Until then /healthz is not 200: below the
  // Postgres floor the server ends 0.1 s after it starts, and a health check that passed in that window would let a deploy replace a working one.
  let settingsTaken = false;
  let looking = false;
  let healthTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;
  let pinging = false;
  let writing = false;
  const bays = new Map<string, Bay>();
  const waiters: Array<{ ok: () => void; fail: (e: Error) => void }> = [];
  // everything that changes the state runs one at a time, in the order the bodies finish arriving
  let chain: Promise<unknown> = Promise.resolve();

  /**
   * One statement on a pool connection, with a deadline for the whole of it (getting a connection, and the statement). A
   * connection that is past its deadline, or whose statement failed, is destroyed and removed from the pool: it is never
   * handed out again, so a connection that stopped answering cannot be met a second time.
   */
  async function poolQuery(text: string, values: unknown[], ms: number, what: string): Promise<pg.QueryResult> {
    const p = pool as pg.Pool;
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let held: pg.PoolClient | undefined;
    let released = false;
    const burn = (c: pg.PoolClient): void => {
      if (released) return;
      released = true;
      destroyConnection(c);
      try {
        c.release(true);
      } catch {
        // already removed
      }
    };
    const work = (async () => {
      const c = await p.connect();
      held = c;
      // The rule for every client checked out of a pool: it has an 'error' listener for the whole time it is out (the pool's own is off while a client is
      // out, and an 'error' event nobody listens for ends the process), and a client that errors is destroyed, never handed back for reuse. The
      // statement in flight fails by itself when the connection dies, so the caller is told 503 through the catch below.
      const onError = (): void => burn(c);
      c.on('error', onError);
      if (timedOut) {
        burn(c);
        throw new DeadlineError(`${what} did not answer in time`);
      }
      try {
        const r = await q(c, text, values, ms, what);
        c.removeListener('error', onError);
        released = true;
        c.release();
        return r;
      } catch (e) {
        burn(c);
        throw e;
      }
    })();
    work.catch(() => undefined);
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(() => setImmediate(() => {
        timedOut = true;
        if (held !== undefined) burn(held);
        reject(new DeadlineError(`${what} did not answer within ${Math.round(ms / 100) / 10} s`));
      }), ms + 200);
    });
    try {
      return await Promise.race([work, guard]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function lookAtDatabase(): Promise<void> {
    if (looking || closing || pool === undefined) return;
    looking = true;
    try {
      if (options.hooks?.health) await options.hooks.health();
      else await poolQuery('select 1', [], healthDeadlineMs, 'the health look');
      dbOk = true;
    } catch {
      dbOk = false;
    } finally {
      looking = false;
    }
  }

  /** Reads the fingerprints of the live keys. A failed read leaves the set as it is. */
  async function readLive(): Promise<void> {
    if (reading || closing || pool === undefined) return;
    reading = true;
    foundSinceLook = new Set();
    try {
      const r = await poolQuery('select fingerprint from sim_keys where withdrawn is null', [], lookupMs, 'reading the live keys');
      const next = new Set((r.rows as Array<{ fingerprint: string }>).map((x) => x.fingerprint));
      for (const f of foundSinceLook) next.add(f);
      live = next;
    } catch {
      // the set stays as it was; the next look tries again
    } finally {
      reading = false;
    }
  }

  function setState(s: HostedState): void {
    state = s;
    if (s === 'ready') for (const w of waiters.splice(0)) w.ok();
    if (s === 'ending') for (const w of waiters.splice(0)) w.fail(new Error('the server ended before it was ready'));
  }

  /** The server can no longer stand behind its answers. Every request is 503 from now on and the process is asked to end. */
  function fatal(why: string, code?: unknown): void {
    if (state === 'ending') return;
    setState('ending');
    warn(`hosted server is ending: ${why}${code === undefined ? '' : ` (${plainCode(code)})`}`);
    // The writer is retired: its outcome may be unknown, so it is never used again, and its socket is ended at once rather
    // than waited for. (The process ends next; the database lets go of the session and its lock by its own settings.)
    if (writer !== undefined) retire(writer);
    if (!closing) exitTimer = setTimeout(() => exit(1), 100);
  }

  function retire(w: pg.Client): void {
    w.removeAllListeners('error');
    w.on('error', () => undefined);
    destroyConnection(w);
    void w.end().catch(() => undefined);
  }

  function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...extra });
    res.end(text);
  }

  function refuseAndDrain(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    // A request sent with `Connection: close` is closed by Node as soon as its answer is written, and body bytes still
    // arriving then reset the socket, so the client may read ECONNRESET instead of the answer. For a request whose body is
    // not yet read, the socket is therefore kept until the body has ended (then closed here) or the 2 s are over.
    // The socket is the request's own (`req.socket`): by the time the body has ended the answer has finished and Node has
    // let go of it, so `res.socket` is null then. One timer covers the whole drain and the close: when its 2 s are over the
    // socket is destroyed, whatever state it is in, so a caller that stays silent cannot hold it.
    const socket = req.socket;
    const closeAsked = /(^|,)\s*close\s*(,|$)/i.test(String(req.headers.connection ?? ''));
    const keepForDrain = closeAsked && extra.Connection === undefined && !req.complete;
    if (keepForDrain) res.shouldKeepAlive = true;
    send(res, status, body, extra);
    req.resume();
    const timer = setTimeout(() => socket.destroy(), 2000);
    timer.unref();
    if (keepForDrain) {
      // the timer stays armed: a client that never ends its side is cut at the 2 s (destroying a socket that is already closed does nothing)
      const closeNow = (): void => {
        if (!socket.destroyed) socket.end();
      };
      req.once('end', () => (res.writableFinished ? closeNow() : res.once('finish', closeNow)));
    } else {
      // The body has ended, so the drain is over. A socket that stays open (keep-alive) is closed when it has been idle for the keep-alive
      // time: Node arms that timer when the answer finishes, which is before this request's body has been read, and it does not hold.
      req.once('end', () => {
        clearTimeout(timer);
        if (extra.Connection === undefined && !socket.destroyed) armIdle(socket);
      });
    }
  }

  // The idle close of a socket after an early refusal; a new request on the socket cancels it.
  const idleTimers = new WeakMap<Socket, NodeJS.Timeout>();
  function armIdle(socket: Socket): void {
    clearIdle(socket);
    const t = setTimeout(() => socket.destroy(), keepAliveTimeoutMs);
    t.unref();
    idleTimers.set(socket, t);
  }
  function clearIdle(socket: Socket): void {
    const t = idleTimers.get(socket);
    if (t !== undefined) clearTimeout(t);
    idleTimers.delete(socket);
  }

  function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > limit) {
        reject(new BodyTooLarge());
        return;
      }
      const parts: Buffer[] = [];
      let size = 0;
      let ended = false;
      const timer = setTimeout(() => {
        cleanup();
        reject(new BodyTimeout());
      }, bodyTimeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.off('close', onClose);
      };
      const onData = (c: Buffer): void => {
        size += c.length;
        if (size > limit) {
          cleanup();
          reject(new BodyTooLarge());
          return;
        }
        parts.push(c);
      };
      const onEnd = (): void => {
        ended = true;
        cleanup();
        resolve(Buffer.concat(parts));
      };
      const onError = (e: Error): void => {
        cleanup();
        reject((e as NodeJS.ErrnoException).code === 'ECONNRESET' ? new ClientAborted() : e);
      };
      const onClose = (): void => {
        if (ended) return;
        cleanup();
        reject(new ClientAborted());
      };
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('close', onClose);
    });
  }

  // ---- the writer: the lock, and reading the posts back ----

  function bayOf(name: string): Bay {
    let b = bays.get(name);
    if (b === undefined) {
      b = { book: new RoundBook(), stream: '', last: 0, lastHash: '', lastCounts: { added: 0, revised: 0, unchanged: 0, conflicts: 0 }, seen: new Set(), view: EMPTY_VIEW };
      bays.set(name, b);
    }
    return b;
  }

  async function load(w: pg.Client): Promise<void> {
    setState('loading');
    log('hosted: holding the writer lock, reading posts back');
    bays.clear();
    let after = '0';
    let posts = 0;
    for (;;) {
      // A page is bounded by its bytes as well as its posts. First the sizes alone (octet_length of a stored text is read from its header: the text itself is not
      // read), then the page's own statement, which reads only the posts that fit the budget: at least one, then as many as keep the sum within it.
      const sizes = await q(w, 'select seq, octet_length(records) as n from sim_posts where seq > $1::bigint order by seq limit $2', [after, READ_BACK_PAGE_POSTS], queryMs, 'measuring the next page of posts');
      if (sizes.rows.length === 0) break;
      let upTo = '';
      let count = 0;
      let bytes = 0;
      for (const s of sizes.rows as Array<{ seq: string; n: number }>) {
        if (count > 0 && bytes + s.n > pageBytes) break;
        bytes += s.n;
        count++;
        upTo = s.seq;
      }
      options.hooks?.page?.({ posts: count, bytes });
      const r = await q(w, 'select seq, bay, stream, records from sim_posts where seq > $1::bigint and seq <= $2::bigint order by seq', [after, upTo], queryMs, 'reading the posts back');
      if (r.rows.length !== count) throw new Error('the posts changed under the read-back');
      for (const row of r.rows as Array<{ seq: string; bay: string; stream: string; records: string }>) {
        const b = bayOf(row.bay);
        b.book.ingest(JSON.parse(row.records) as ShotRecord[]);
        b.seen.add(row.stream);
        after = row.seq;
        posts++;
      }
    }
    const st = await q(w, 'select bay, stream, last_post, last_hash, last_counts from sim_bays', undefined, queryMs, 'reading the bays back');
    for (const row of st.rows as Array<{ bay: string; stream: string; last_post: number; last_hash: string; last_counts: IngestCounts }>) {
      const b = bayOf(row.bay);
      b.stream = row.stream;
      b.last = row.last_post;
      b.lastHash = row.last_hash;
      b.lastCounts = inOrder(row.last_counts);
      b.seen.add(row.stream);
    }
    for (const b of bays.values()) b.view = viewOf(b.book);
    log(`hosted: ready, ${posts} posts read back for ${bays.size} bays`);
  }

  function dropWriter(): void {
    const w = writer;
    writer = undefined;
    holding = false;
    if (w !== undefined) {
      retire(w);
    }
  }

  function schedule(): void {
    if (closing || state === 'ending') return;
    retryTimer = setTimeout(() => void attempt(), retryMs);
  }

  /** Connects, makes the tables if they are missing, and tries for the writer lock; on success reads the posts back. */
  async function attempt(): Promise<void> {
    if (closing || state === 'ending') return;
    try {
      if (writer === undefined) {
        const w = new pg.Client({ connectionString: options.databaseUrl, keepAlive: true, connectionTimeoutMillis: 10_000 });
        w.on('error', (e) => {
          if (holding) fatal('the writer connection was lost', e);
          else if (writer === w) dropWriter();
        });
        w.on('end', () => {
          if (holding && !closing) fatal('the writer connection was lost');
        });
        await w.connect();
        writer = w;
        await applySessionLimits(w, sessionLimits, queryMs);
        settingsTaken = true;
        if (!heldNoted) {
          // Which of the two platform-bound limits this database really holds, read back from the database itself: the deploy log is where the owner sees it.
          heldNoted = true;
          const r = await q(w, "select name, setting from pg_settings where name in ('tcp_user_timeout', 'client_connection_check_interval')", undefined, queryMs, 'reading the session limits');
          const got = Object.fromEntries((r.rows as Array<{ name: string; setting: string }>).map((x) => [x.name, x.setting]));
          const holds = (name: string, asked: number): string => (asked > 0 && got[name] === String(asked) ? 'held' : 'NOT held');
          log(
            `hosted: session limits: tcp_user_timeout ${holds('tcp_user_timeout', sessionLimits.tcpUserTimeoutMs)}, client_connection_check_interval ${holds('client_connection_check_interval', sessionLimits.connectionCheckMs)} ` +
              '(a limit the database does not hold is not in force; the other limits are)',
          );
        }
        await ensureSchema(w, { deadlineMs: schemaMs, queryMs });
        log('hosted: connected to the database, waiting for the writer lock');
      }
      const got = (await q(writer, 'select pg_try_advisory_lock($1::bigint) as got', [WRITER_LOCK_KEY], queryMs, 'taking the writer lock')).rows[0] as { got: boolean };
      if (!got.got) {
        schedule();
        return;
      }
      holding = true;
      await load(writer);
      if (!closing && state === 'loading') setState('ready');
    } catch (e) {
      if (e instanceof SessionSettingError) {
        // Not a passing trouble: this database cannot run this server (the floor is Postgres 14, for idle_session_timeout). Trying again
        // would show a server that looks well and is never ready, so it says so once and ends. The platform's restart policy starts it
        // again, which shows the same line; a deploy that never turns healthy leaves the earlier one in place.
        warn(`hosted: the database refused the session setting ${e.setting}; this server needs Postgres 14 or later`);
        dropWriter();
        setState('ending');
        if (!closing) exitTimer = setTimeout(() => exit(1), 100);
        return;
      }
      if (holding) {
        fatal('could not read the posts back', e);
        return;
      }
      warn(`hosted: database not ready (${plainCode(e)}), trying again`);
      dropWriter();
      schedule();
    }
  }

  /** Writes one post and its bay's state in one transaction. Throws if the commit did not happen or is not known to have. */
  async function writePost(bay: string, stream: string, post: number, records: unknown, hash: string, counts: IngestCounts): Promise<void> {
    const w = writer as pg.Client;
    // One deadline for the whole write, from BEGIN to COMMIT, and pg's own per-statement deadline inside it.
    const t0 = Date.now();
    const left = (): number => Math.max(50, postMs - (Date.now() - t0));
    const body = (async () => {
      await q(w, 'BEGIN', undefined, left(), 'the post write');
      await q(w, 'insert into sim_posts (bay, stream, post, records) values ($1, $2, $3, $4)', [bay, stream, post, JSON.stringify(records)], left(), 'the post write');
      await q(
        w,
        `insert into sim_bays (bay, stream, last_post, last_hash, last_counts) values ($1, $2, $3, $4, $5)
       on conflict (bay) do update set stream = excluded.stream, last_post = excluded.last_post, last_hash = excluded.last_hash, last_counts = excluded.last_counts`,
        [bay, stream, post, hash, JSON.stringify(counts)],
        left(),
        'the post write',
      );
      if (options.hooks?.commit) await options.hooks.commit(w);
      else await q(w, 'COMMIT', undefined, left(), 'the commit');
    })();
    body.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(() => setImmediate(() => reject(new DeadlineError(`the post write did not finish within ${Math.round(postMs / 100) / 10} s`))), postMs);
    });
    try {
      await Promise.race([body, guard]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The idle writer is asked a question every few seconds, with a deadline; one that is not answered ends the server like a failed commit. */
  async function ping(): Promise<void> {
    const w = writer;
    if (w === undefined || !holding || state !== 'ready' || pinging || writing || closing) return;
    pinging = true;
    try {
      await q(w, 'select 1 as writer_ping', undefined, pingDeadlineMs, 'the writer ping');
    } catch (e) {
      fatal('the writer connection did not answer a ping', e);
    } finally {
      pinging = false;
    }
  }

  type Out = { status: number; body: unknown; extra?: Record<string, string>; exitAfter?: boolean };
  const busy = (): Out => ({ status: 503, body: { error: 'busy' }, extra: { 'Retry-After': '1' } });
  const unavailable = (): Out => ({ status: 503, body: { error: 'unavailable' } });
  const conflict = (word: string): Out => ({ status: 409, body: { error: word } });

  /** Runs in the queue, one post at a time. Decision 8: which numbers are taken. */
  async function accept(bayName: string, stream: string, post: number, records: unknown[], hash: string): Promise<Out> {
    if (state === 'ending') return unavailable();
    if (state !== 'ready') return busy();
    const b = bays.get(bayName);
    if (b === undefined || b.stream === '') {
      if (post !== 1) return conflict('bad_start');
    } else if (stream === b.stream) {
      if (post === b.last) return hash === b.lastHash ? { status: 200, body: b.lastCounts } : conflict('different_body');
      if (post < b.last) return conflict('old_post');
      if (post > b.last + 1) return conflict('gap');
    } else {
      if (b.seen.has(stream)) return conflict('old_stream');
      if (post !== 1) return conflict('bad_start');
    }
    if (records.length > MAX_RECORDS) return { status: 400, body: { error: 'unknown_layout' } };
    for (let i = 0; i < records.length; i++) {
      try {
        validateRecord(records[i], `record ${i}`);
      } catch (e) {
        if (e instanceof UnknownLayoutError) return { status: 400, body: { error: 'unknown_layout' } };
        throw e;
      }
    }
    const bay = bayOf(bayName);
    let counts: IngestCounts;
    try {
      counts = inOrder(bay.book.ingest(records as ShotRecord[]));
    } catch (e) {
      if (e instanceof UnknownLayoutError) return { status: 400, body: { error: 'unknown_layout' } };
      throw e;
    }
    try {
      writing = true;
      await writePost(bayName, stream, post, records, hash, counts);
    } catch (e) {
      // The book holds a post the database may not. Nothing more is answered from it: the process ends and reads the truth back.
      fatal('a commit failed or its outcome is not known', e);
      return { ...unavailable(), exitAfter: true };
    } finally {
      writing = false;
    }
    bay.stream = stream;
    bay.last = post;
    bay.lastHash = hash;
    bay.lastCounts = counts;
    bay.seen.add(stream);
    bay.view = viewOf(bay.book);
    return { status: 200, body: counts };
  }

  // ---- requests ----

  async function keyBay(req: IncomingMessage): Promise<{ bay: string } | { status: 401 | 503 }> {
    const m = TOKEN_RE.exec(req.headers.authorization ?? '');
    if (m === null) return { status: 401 };
    // Two lanes. A key whose fingerprint is in the live set takes a slot of the main cap; any other key-shaped key takes a
    // slot of the small cap. Above its cap a lookup is answered 503 busy at once and nothing waits for a connection, so
    // a flood of wrong keys fills the small lane and cannot hold up the bays' own lookups. Either way the lookup below is
    // made: the set never lets a request in.
    const fp = fingerprintOf(m[1] as string);
    const main = live.has(fp);
    if (main ? lookups >= maxLookups : unknownLookups >= maxUnknown) return { status: 503 };
    if (main) lookups++;
    else unknownLookups++;
    try {
      if (options.hooks?.keyLookup) await options.hooks.keyLookup(main ? 'main' : 'small');
      const r = await poolQuery('select bay from sim_keys where fingerprint = $1 and withdrawn is null limit 1', [fp], lookupMs, 'the key lookup');
      if (r.rows.length === 0) {
        live.delete(fp);
        foundSinceLook.delete(fp);
        return { status: 401 };
      }
      live.add(fp);
      foundSinceLook.add(fp);
      return { bay: (r.rows[0] as { bay: string }).bay };
    } catch {
      return { status: 503 };
    } finally {
      if (main) lookups--;
      else unknownLookups--;
    }
  }

  async function handlePost(req: IncomingMessage, res: ServerResponse, bay: string, stream: string, post: number): Promise<{ status: number; note: string }> {
    let body: Buffer;
    try {
      body = await readBody(req);
    } catch (e) {
      if (e instanceof BodyTooLarge) {
        refuseAndDrain(req, res, 413, { error: 'too_large' });
        return { status: 413, note: '' };
      }
      if (e instanceof BodyTimeout) {
        refuseAndDrain(req, res, 408, { error: 'body_timeout' }, { Connection: 'close' });
        return { status: 408, note: '' };
      }
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      send(res, 400, { error: 'bad_json' });
      return { status: 400, note: '' };
    }
    const records = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as { records?: unknown }).records : undefined;
    if (!Array.isArray(records)) {
      send(res, 400, { error: 'bad_shape' });
      return { status: 400, note: '' };
    }
    const hash = hashRecords(records);
    const run = chain.then(() => accept(bay, stream, post, records, hash));
    chain = run.catch(() => undefined);
    const out = await run;
    let note = '';
    if (out.status === 200) {
      const c = out.body as IngestCounts;
      note = ` added=${c.added} revised=${c.revised} unchanged=${c.unchanged} conflicts=${c.conflicts}`;
    } else if (out.status === 409) {
      note = ` ${(out.body as { error: string }).error}`;
    }
    send(res, out.status, out.body, out.extra);
    return { status: out.status, note };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    clearIdle(req.socket); // a new request on a socket that an early refusal had left idle
    const method = req.method ?? '';
    const path = (req.url ?? '').split('?')[0] ?? '';
    // Only fixed words reach the console, never the raw path.
    let tag = '-';
    let bayTag = '';
    let status: number | 'aborted' = 500;
    let note = '';
    try {
      if (path === '/healthz') {
        tag = '/healthz';
        if (method !== 'GET') {
          status = 405;
          refuseAndDrain(req, res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
          return;
        }
        // 200 only when the last look at the database worked, the writer session's settings have been taken once, and the server is not ending. A copy that
        // is waiting for the writer lock has taken its settings and is healthy (a rollout looks like that).
        if (dbOk && settingsTaken && state !== 'ending') {
          status = 200;
          send(res, 200, { ok: true });
        } else {
          status = 503;
          // the word says which: the database did not answer, the server is ending, or it has not yet taken its session settings
          send(res, 503, { error: !dbOk ? 'database_unreachable' : state === 'ending' ? 'ending' : 'starting' });
        }
        return;
      }
      // Everything else needs a key, decided before the body is read.
      const who = await keyBay(req);
      if ('status' in who) {
        status = who.status;
        if (who.status === 401) refuseAndDrain(req, res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
        else refuseAndDrain(req, res, 503, { error: 'busy' }, { 'Retry-After': '1' });
        return;
      }
      bayTag = ` bay=${who.bay}`;
      const m = ROUTE_RE.exec(path);
      if (m === null) {
        status = 404;
        refuseAndDrain(req, res, 404, { error: 'not_found' });
        return;
      }
      tag = m[2] as string;
      if (m[1] !== who.bay) {
        status = 403;
        refuseAndDrain(req, res, 403, { error: 'wrong_bay' });
        return;
      }
      const wanted = m[2] === 'shots' ? 'POST' : 'GET';
      if (method !== wanted) {
        status = 405;
        refuseAndDrain(req, res, 405, { error: 'method_not_allowed' }, { Allow: wanted });
        return;
      }
      if (state === 'ending') {
        status = 503;
        refuseAndDrain(req, res, 503, { error: 'unavailable' });
        return;
      }
      if (state !== 'ready') {
        status = 503;
        refuseAndDrain(req, res, 503, { error: 'busy' }, { 'Retry-After': '1' });
        return;
      }
      if (wanted === 'GET') {
        status = 200;
        send(res, 200, bays.get(who.bay)?.view ?? EMPTY_VIEW);
        return;
      }
      if (!isJson(req.headers['content-type'])) {
        status = 415;
        refuseAndDrain(req, res, 415, { error: 'unsupported_media_type' });
        return;
      }
      const stream = req.headers['sim-stream'];
      const postText = req.headers['sim-post'];
      if (typeof stream !== 'string' || !STREAM_RE.test(stream) || typeof postText !== 'string' || !POST_RE.test(postText)) {
        status = 400;
        refuseAndDrain(req, res, 400, { error: 'bad_post_headers' });
        return;
      }
      if (activePosts >= MAX_ACTIVE_POSTS) {
        status = 503;
        refuseAndDrain(req, res, 503, { error: 'busy' }, { 'Retry-After': '1' });
        return;
      }
      activePosts++;
      try {
        const out = await handlePost(req, res, who.bay, stream, Number(postText));
        status = out.status;
        note = out.note;
      } finally {
        activePosts--;
      }
    } catch (e) {
      if (e instanceof ClientAborted) {
        status = 'aborted';
        res.destroy();
      } else {
        status = 500;
        if (!res.headersSent) send(res, 500, { error: 'internal' });
        else res.destroy();
      }
    } finally {
      log(`${method === 'GET' || method === 'POST' ? method : 'other'} ${tag} ${status}${bayTag}${note}`);
    }
  }

  return {
    async listen() {
      if (server) throw new Error('already listening');
      closing = false;
      pool = new pg.Pool({ connectionString: options.databaseUrl, max: maxLookups + maxUnknown + 2, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30_000 });
      pool.on('error', () => undefined);
      // Every timeout is set here, none is left to Node's default. connectionsCheckingInterval is how often Node looks for
      // connections past their header and request timeouts: its default (30 s) would stretch a 10 s timeout to 40 s.
      const s = createServer(
        { headersTimeout: headersTimeoutMs, requestTimeout: requestTimeoutMs, keepAliveTimeout: keepAliveTimeoutMs, connectionsCheckingInterval: 1000 },
        (req, res) => void handle(req, res),
      );
      await new Promise<void>((resolve, reject) => {
        s.once('error', reject);
        s.listen(wantedPort, wantedHost, () => {
          s.off('error', reject);
          resolve();
        });
      });
      server = s;
      const a = s.address() as AddressInfo;
      bound = { host: a.address, port: a.port };
      log('hosted: listening, waiting for the writer lock');
      dbOk = false;
      // The first look is made before listen() returns, so /healthz knows something from the first request that is asked
      // after the port is open (at most the pool's connection timeout, 5 s, when the database cannot be reached).
      await Promise.all([lookAtDatabase(), readLive()]);
      liveTimer = setInterval(() => void readLive(), liveMs);
      liveTimer.unref();
      healthTimer = setInterval(() => void lookAtDatabase(), healthMs);
      healthTimer.unref();
      pingTimer = setInterval(() => void ping(), pingMs);
      pingTimer.unref();
      void attempt();
      return bound;
    },
    async close() {
      closing = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (healthTimer) clearInterval(healthTimer);
      if (liveTimer) clearInterval(liveTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (exitTimer) clearTimeout(exitTimer);
      const s = server;
      server = undefined;
      bound = undefined;
      if (s) {
        await new Promise<void>((resolve) => {
          s.close(() => resolve());
          s.closeAllConnections();
        });
      }
      await chain.catch(() => undefined);
      // ending the writer connection frees the lock (and rolls back anything it had begun)
      const w = writer;
      writer = undefined;
      holding = false;
      if (w) {
        w.removeAllListeners('error');
        w.on('error', () => undefined);
        // a clean end frees the lock at once; a connection that does not answer is destroyed after a second
        const cut = setTimeout(() => destroyConnection(w), 1000);
        await Promise.race([w.end().catch(() => undefined), new Promise((r) => setTimeout(r, 2000))]);
        clearTimeout(cut);
        destroyConnection(w);
      }
      await Promise.race([pool?.end().catch(() => undefined), new Promise((r) => setTimeout(r, 2000))]);
      pool = undefined;
      setState('ending');
    },
    address: () => bound,
    lanes: () => ({ main: maxLookups, small: maxUnknown }),
    liveFingerprints: () => [...live],
    limits: () => ({ maxBodyBytes: limit, maxKeyLookups: maxLookups, healthEveryMs: healthMs, headersTimeoutMs, requestTimeoutMs, keepAliveTimeoutMs }),
    deadlines: () => ({ postDeadlineMs: postMs, queryDeadlineMs: queryMs, pingEveryMs: pingMs, pingDeadlineMs, lookupDeadlineMs: lookupMs, healthDeadlineMs, schemaDeadlineMs: schemaMs, lockRetryMs: retryMs }),
    readBackPage: () => ({ posts: READ_BACK_PAGE_POSTS, bytes: pageBytes }),
    sessionAsked: () => sessionSettings(sessionLimits),
    state: () => state,
    activePosts: () => activePosts,
    async writerSettings() {
      const w = writer;
      if (w === undefined) throw new Error('no writer connection');
      const names = sessionSettings(sessionLimits).map(([n]) => n);
      const r = await q(w, 'select name, setting from pg_settings where name = any($1::text[])', [names], queryMs, 'reading the session settings');
      return Object.fromEntries((r.rows as Array<{ name: string; setting: string }>).map((x) => [x.name, x.setting]));
    },
    whenReady() {
      if (state === 'ready') return Promise.resolve();
      if (state === 'ending') return Promise.reject(new Error('the server ended before it was ready'));
      return new Promise<void>((ok, fail) => waiters.push({ ok, fail }));
    },
  };
}

export { BAY_RE };
