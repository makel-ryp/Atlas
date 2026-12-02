import { parseRoundFile, UnknownLayoutError, type ShotRecord } from '../../core/src/index.js';
import { createFiles, type Files } from './files.js';
import { CollectorError, Outbox, DEFAULT_PIECE_BYTES } from './outbox.js';

export { CollectorError } from './outbox.js';

/** What the server answered. A network failure or a timeout is a thrown error, never a result. */
export interface PostResult {
  status: number;
  body?: unknown;
  /** The Retry-After header, when it is a whole number of seconds. */
  retryAfterSec?: number;
  /** True when the answer was longer than the sender reads (see MAX_ANSWER_BYTES): nothing of it was kept. */
  tooBig?: boolean;
}

/** The stream of the data folder and the number of this post in it: sent as the headers Sim-Stream and Sim-Post. */
export interface PostMeta {
  stream: string;
  number: number;
}

export type PostFn = (url: string, body: string, meta?: PostMeta) => Promise<PostResult>;

export interface Timer {
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

export interface CollectorOptions {
  /** GSPro's round file. Only ever read. */
  gsproFile: string;
  /** The collector's own folder: the copy, the outbox, the record of what was sent, the refused file. */
  dataDir: string;
  /** Without a key: http://127.0.0.1:<port> or http://localhost:<port>. With a key: https://<address> (or those two, for a test on this PC). */
  hubUrl: string;
  /** The bay's name. Needed with a key, refused without one. */
  bay?: string;
  /** The bay's key. Held by the program's own sender only: never printed, never written to the data folder, never sent to any address but the checked one. */
  bayKey?: string;
  /** For tests. Default: the real file module for the two paths above. */
  files?: Files;
  /** For tests. Default: fetch with a 10 second timeout, behind a gate that refuses a second post while one is unanswered. A post handed in is not gated and never sees the key; the program's own sender is gated and holds the key. */
  post?: PostFn;
  /** For tests. Default Date.now. */
  now?: () => number;
  /** For tests. Default the global timers. */
  timer?: Timer;
  /** How often start() looks at the file. Default 500. */
  pollMs?: number;
  /** Called with the counts and states whenever they change. Never carries anything from the file. */
  onStatus?: (status: Status) => void;
  /** Called when a timer pass hits a problem with the collector's own files (message is plain). */
  onError?: (error: CollectorError) => void;
  /** Called for the events worth a line of their own. Carries nothing from the file. A caller must not call `tick()` from it. */
  onEvent?: (event: CollectorEvent) => void;
  /** The outbox is tidied to short lines when nothing waits and it is larger than this. Default 1 MB. */
  tidyOverBytes?: number;
  /** The outbox is read at start in pieces of this many bytes. Default 64 KB. */
  pieceBytes?: number;
}

/** not-found: the round file has not been seen for 30 seconds. dropped-line: a cut-short last outbox line was dropped at start. folder-refused: the server answered 409, once: nothing more is sent until the program is restarted. */
export type CollectorEvent = 'not-found' | 'dropped-line' | 'folder-refused';

export type FileState = 'starting' | 'waiting' | 'not-found' | 'ok' | 'retrying' | 'broken' | 'layout_unknown';
/**
 * up: answered well. down: no answer. redirect: a 3xx (never followed). unexpected: a 200 that is not the hub's counts, or an answer longer than the
 * sender reads. busy: 503. key-refused: 401, the key is not accepted (the batch stays; it tries again at the longest wait). wrong-bay: 403, the key is
 * for another bay (the same). folder-refused: 409, the server does not expect this data folder: nothing more is sent until the program is restarted.
 * answer-pending: the program's own gate refused this send because an earlier one is still unanswered (nothing left this PC). hub-needs-restart: the PC hub answered
 * 503 journal_unavailable, which means it takes no more shots until it is restarted. refusing-N: any other answer.
 */
export type ServerState = 'unknown' | 'up' | 'down' | 'redirect' | 'unexpected' | 'busy' | 'key-refused' | 'wrong-bay' | 'folder-refused' | 'answer-pending' | 'hub-needs-restart' | `refusing-${number}`;

export interface Status {
  /** Copies of GSPro's file read and understood since start. */
  copiesRead: number;
  /** Records ever queued, including earlier runs. */
  queued: number;
  sent: number;
  refused: number;
  pending: number;
  server: ServerState;
  /** waiting: no file yet. not-found: none seen for 30 seconds. retrying: a copy could not be read, tried again each pass. broken: that has gone on 10 seconds. layout_unknown: read, but not a layout this program knows. */
  file: FileState;
  /** error when the last pass could not write one of the collector's own files. */
  store: 'ok' | 'error';
  /** The wait before the next try to reach the server, in ms; 0 when the last try worked, and after a 409 (no more tries). */
  retryDelayMs: number;
}

export interface Collector {
  start(): void;
  stop(): Promise<void>;
  /** One pass: look at the file, queue new records, try to send what is waiting. */
  tick(): Promise<void>;
  status(): Status;
}

export const BROKEN_AFTER_MS = 10_000;
export const MAX_RETRY_MS = 30_000;
const FIRST_RETRY_MS = 1_000;
const BATCH_RECORDS = 200;
/**
 * A post not yet out holds at most this many bytes of body, and always at least one record. The hosted server takes 16 MiB; a bay's uplink may be slow, and a
 * body that cannot be sent inside its time limit is tried again for ever, so the cut keeps a post to a size a slow uplink can finish (see postTimeoutMs).
 */
export const MAX_POST_BYTES = 1024 * 1024;
const POST_BASE_MS = 10_000;
const POST_PER_64KIB_MS = 1_000;
/** The hosted server ends a request at 60 seconds; a post is never given more than this. */
const POST_MOST_MS = 55_000;

/**
 * How long one post may take, from the call that sends it (so it also covers the connection and, on https, the handshake) to the last byte of the answer: 10
 * seconds plus 1 second for every whole 64 KiB of body (a part of 64 KiB is not counted), and never more than 55 seconds. A post of 1 MiB has 26 seconds, but one
 * just under it has 25, and that is the worst case of a post up to the cut: its body alone needs 0.336 Mbit/s, so the papers say about 0.36 Mbit/s, with a margin for
 * the headers, the connection and the answer. One record over 1 MiB goes alone with up to 55.
 */
export function postTimeoutMs(bodyBytes: number): number {
  return Math.min(POST_MOST_MS, POST_BASE_MS + Math.floor(bodyBytes / (64 * 1024)) * POST_PER_64KIB_MS);
}
/** The most of an answer the sender reads. The hub's own answer is about 60 bytes. */
export const MAX_ANSWER_BYTES = 64 * 1024;
const BAY_RE = /^[a-z0-9-]{1,32}$/;
const KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
/** What the program's own gate throws when it refuses a send: the one failure of a send that is not the network's (see `oneAtATime`). */
const GATE_MESSAGE = 'a post is already out; this one was not sent';
export const NOT_FOUND_AFTER_MS = 30_000;
const DEFAULT_TIDY_BYTES = 1_000_000;

const PC_MESSAGE = 'SIM_HUB_URL must be http://127.0.0.1:<port> or http://localhost:<port>. Without a bay key this program sends only to this PC; an https address needs SIM_BAY and the key file that npm run sim:bay-key makes.';
const KEYED_MESSAGE = 'SIM_HUB_URL must be https://<address> (or, for a test on this PC, http://127.0.0.1:<port> or http://localhost:<port>). A key is never sent over plain http beyond this PC.';

/** Checks the server address and returns it in one fixed form. With a key: https, or loopback http. Without one: loopback http only. */
export function checkHubUrl(raw: string, keyed = false): string {
  const refuse = (): never => {
    throw new CollectorError(keyed ? KEYED_MESSAGE : PC_MESSAGE);
  };
  let u: URL | undefined;
  try {
    u = new URL(raw);
  } catch {
    return refuse();
  }
  const loopback = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port !== '';
  const secure = keyed && u.protocol === 'https:' && u.hostname !== '';
  if (!(loopback || secure) || u.username !== '' || u.password !== '' || u.pathname !== '/' || u.search !== '' || u.hash !== '') {
    return refuse();
  }
  return `${u.protocol}//${u.host}`;
}

/** Checks the bay and the key together: with a key the bay's name is needed; a bay with no key is refused. Returns the key without the white space round it, or undefined for none. The messages never hold the key. */
export function checkBay(bay: string | undefined, rawKey: string | undefined): string | undefined {
  const key = rawKey === undefined || rawKey.trim() === '' ? undefined : rawKey.trim();
  if (key === undefined) {
    if (bay !== undefined && bay !== '') throw new CollectorError('SIM_BAY is set but there is no bay key. To send to a server, make the key file with npm run sim:bay-key; to send to a hub on this PC, leave SIM_BAY out.');
    return undefined;
  }
  if (bay === undefined || !BAY_RE.test(bay)) throw new CollectorError("SIM_BAY must be the bay's name when there is a bay key: 1 to 32 lower-case letters, digits and hyphens.");
  if (!KEY_RE.test(key)) throw new CollectorError('the bay key is not one this program can send: a key is 16 to 128 characters, letters, digits, - and _ only.');
  return key;
}

export async function defaultPost(url: string, body: string, meta?: PostMeta, key?: string): Promise<PostResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (meta !== undefined) {
    headers['Sim-Stream'] = meta.stream;
    headers['Sim-Post'] = `${meta.number}`;
  }
  if (key !== undefined) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body,
    // A redirect is never followed: the batch (and the key) go to the checked address and nowhere else.
    redirect: 'manual',
    signal: AbortSignal.timeout(postTimeoutMs(Buffer.byteLength(body))),
  });
  const ra = res.headers.get('retry-after');
  const read = await readLimited(res);
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    parsed = undefined;
  }
  return { status: res.status, body: parsed, retryAfterSec: ra !== null && /^\d+$/.test(ra) ? Number(ra) : undefined, tooBig: read.tooBig ? true : undefined };
}

/** Reads an answer, at most MAX_ANSWER_BYTES of it. Over that, nothing is kept and the rest is not read. */
async function readLimited(res: Response): Promise<{ text: string; tooBig: boolean }> {
  const declared = res.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_ANSWER_BYTES) {
    void res.body?.cancel().catch(() => undefined);
    return { text: '', tooBig: true };
  }
  if (res.body === null) return { text: '', tooBig: false };
  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_ANSWER_BYTES) {
      void reader.cancel().catch(() => undefined);
      return { text: '', tooBig: true };
    }
    parts.push(Buffer.from(value));
  }
  return { text: Buffer.concat(parts).toString('utf8'), tooBig: false };
}

/**
 * The program's own sender, behind a gate: one post at a time. A call made while one is unanswered is refused at once
 * (it rejects, holding nothing from GSPro's file, and the wrapped post is not called); an answer, a rejection or a throw
 * releases the gate.
 */
export function oneAtATime(send: PostFn): PostFn {
  let busy = false;
  return async (url, body, meta) => {
    if (busy) throw new Error('a post is already out; this one was not sent');
    busy = true;
    try {
      return await send(url, body, meta);
    } finally {
      busy = false;
    }
  };
}

/** True for the PC hub's own 503 that says its journal cannot be used until it is restarted. Any other 503 is the hub (or the server) being busy for a moment. */
function isJournalUnavailable(body: unknown): boolean {
  return body !== null && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).error === 'journal_unavailable';
}

/** True only for the hub's own answer: its four counts, whole numbers of zero or more, adding up to the batch. */
export function countsAddUp(body: unknown, batchSize: number): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  let sum = 0;
  for (const key of ['added', 'revised', 'unchanged', 'conflicts']) {
    const v = b[key];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return false;
    sum += v;
  }
  return sum === batchSize;
}

/** One line of counts and states. Nothing from the file. */
export function statusLine(s: Status): string {
  return `copies=${s.copiesRead} queued=${s.queued} sent=${s.sent} refused=${s.refused} pending=${s.pending} server=${s.server} file=${s.file}${s.store === 'error' ? ' disk=error' : ''}`;
}

/** Builds the collector. It refuses a bad server address here, before any file is touched. */
export function createCollector(options: CollectorOptions): Collector {
  const key = checkBay(options.bay, options.bayKey);
  const base = checkHubUrl(options.hubUrl, key !== undefined);
  const shotsPath = key === undefined ? '/v0/shots' : `/v1/bays/${options.bay}/shots`;
  const files = options.files ?? createFiles(options.dataDir, options.gsproFile);
  const post = options.post ?? oneAtATime((u, b, m) => defaultPost(u, b, m, key));
  const now = options.now ?? Date.now;
  const timer: Timer = options.timer ?? { setInterval: (f, ms) => setInterval(f, ms), clearInterval: (h) => clearInterval(h) };
  const pollMs = options.pollMs ?? 500;
  // The data folder belongs to this address and, with a key, this bay (the loopback name `localhost` and the address 127.0.0.1 are one address).
  const outbox = new Outbox(files, options.pieceBytes ?? DEFAULT_PIECE_BYTES, now, { to: base.replace('//localhost:', '//127.0.0.1:'), bay: key === undefined ? undefined : options.bay });
  const tidyOver = options.tidyOverBytes ?? DEFAULT_TIDY_BYTES;

  let halted = false;
  let loaded = false;
  let handle: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;

  let copiesRead = 0;
  let fileState: FileState = 'starting';
  let server: ServerState = 'unknown';
  let store: 'ok' | 'error' = 'ok';
  let lastStat: { size: number; mtimeMs: number } | undefined;
  let failureSince: number | undefined;
  let lastSeenAt: number | undefined;
  let lastCopy: ShotRecord[] | undefined;
  let failures = 0;
  let retryDelayMs = 0;
  let nextAttemptAt = 0;
  let lastEmitted = '';

  function status(): Status {
    return { copiesRead, queued: outbox.queued, sent: outbox.sent, refused: outbox.refused, pending: outbox.pending, server, file: fileState, store, retryDelayMs };
  }

  function emit(): void {
    if (!options.onStatus) return;
    const s = status();
    const key = JSON.stringify(s);
    if (key === lastEmitted) return;
    lastEmitted = key;
    options.onStatus(s);
  }

  function ensureLoaded(): void {
    if (loaded) return;
    const { droppedLine } = outbox.load();
    loaded = true;
    if (droppedLine) options.onEvent?.('dropped-line');
  }

  function backoff(retryAfterSec?: number, atLongest = false): void {
    failures++;
    const own = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1));
    // The server's own Retry-After is honoured, never beyond the ceiling. A refused key waits the longest.
    retryDelayMs = atLongest ? MAX_RETRY_MS : Math.min(MAX_RETRY_MS, Math.max(own, (retryAfterSec ?? 0) * 1000));
    nextAttemptAt = now() + retryDelayMs;
  }

  function copyProblem(): void {
    failureSince ??= now();
    fileState = now() - failureSince >= BROKEN_AFTER_MS ? 'broken' : 'retrying';
  }

  /** Looks at GSPro's file. Returns false when the collector's own files could not be written. */
  function readStage(): boolean {
    let st: { size: number; mtimeMs: number } | undefined;
    try {
      st = files.statSource();
    } catch {
      copyProblem();
      return true;
    }
    lastSeenAt ??= now();
    if (st === undefined) {
      lastStat = undefined;
      failureSince = undefined;
      if (now() - lastSeenAt >= NOT_FOUND_AFTER_MS) {
        if (fileState !== 'not-found') {
          fileState = 'not-found';
          options.onEvent?.('not-found');
        }
      } else {
        fileState = 'waiting';
      }
      return true;
    }
    lastSeenAt = now();
    if (lastStat !== undefined && lastStat.size === st.size && lastStat.mtimeMs === st.mtimeMs) return true;

    let text: string;
    try {
      files.copySource();
      text = files.readCopy();
    } catch {
      copyProblem();
      return true;
    }

    let records: ShotRecord[] = [];
    const body = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).trim();
    if (body !== '') {
      try {
        JSON.parse(body);
      } catch {
        // Not complete JSON: GSPro was in the middle of writing. Try again on the next pass.
        copyProblem();
        return true;
      }
      try {
        records = parseRoundFile(text);
      } catch (e) {
        if (!(e instanceof UnknownLayoutError)) throw e;
        // A layout this program does not know. Send nothing from this copy, keep what is queued, never guess.
        fileState = 'layout_unknown';
        failureSince = undefined;
        lastStat = st;
        return true;
      }
    }

    try {
      outbox.queue(records);
    } catch {
      // Could not write the outbox. Nothing was counted; the same copy is read again on the next pass.
      return false;
    }
    copiesRead++;
    lastCopy = records;
    fileState = 'ok';
    failureSince = undefined;
    lastStat = st;
    return true;
  }

  /** Sends what is waiting, in order. Returns false when the collector's own files could not be written. */
  async function flushStage(): Promise<boolean> {
    while (outbox.pending > 0) {
      if (halted) return true;
      if (now() < nextAttemptAt) return true;
      const batch = outbox.batch(BATCH_RECORDS, MAX_POST_BYTES);
      let meta: PostMeta;
      try {
        // The stream, the number and how many records this post covers are on the disk before the post is sent.
        meta = outbox.prepare(batch.length);
      } catch {
        backoff();
        return false;
      }
      let res: PostResult;
      try {
        res = await post(`${base}${shotsPath}`, JSON.stringify({ records: batch }), meta);
      } catch (e) {
        server = e instanceof Error && e.message === GATE_MESSAGE ? 'answer-pending' : 'down';
        backoff();
        return true;
      }
      if (res.status === 200 && res.tooBig !== true && countsAddUp(res.body, batch.length)) {
        server = 'up';
        try {
          outbox.markSent(batch.length);
        } catch {
          backoff();
          return false;
        }
        failures = 0;
        retryDelayMs = 0;
        nextAttemptAt = 0;
      } else if ((res.status === 400 || res.status === 413) && res.tooBig !== true) {
        // The server will never take this batch. Keep it in the refused file and move on. The number is not used up.
        server = 'up';
        try {
          outbox.markRefused(batch.length, res.status, now());
        } catch {
          backoff();
          return false;
        }
        failures = 0;
        retryDelayMs = 0;
        nextAttemptAt = 0;
      } else {
        // Nothing is marked: a redirect (never followed), a 200 that is not the hub's own answer, an answer too long to read, or any other answer.
        server =
          res.tooBig === true || res.status === 200
            ? 'unexpected'
            : res.status >= 300 && res.status < 400
              ? 'redirect'
              : res.status === 401
                ? 'key-refused'
                : res.status === 403
                  ? 'wrong-bay'
                  : res.status === 409
                    ? 'folder-refused'
                    : res.status === 503
                      ? isJournalUnavailable(res.body)
                        ? 'hub-needs-restart'
                        : 'busy'
                      : `refusing-${res.status}`;
        if (server === 'folder-refused') {
          // This data folder is not the one the server expects. Nothing more is sent until the program is restarted.
          halted = true;
          retryDelayMs = 0;
          options.onEvent?.('folder-refused');
          return true;
        }
        backoff(res.retryAfterSec, server === 'key-refused' || server === 'wrong-bay');
        return true;
      }
    }
    return true;
  }

  async function pass(): Promise<void> {
    try {
      ensureLoaded();
      lastCopy = undefined;
      const readOk = readStage();
      const sendOk = await flushStage();
      let tidyOk = true;
      if (lastCopy !== undefined && outbox.needsTidy(tidyOver)) {
        try {
          outbox.tidy(lastCopy);
        } catch {
          tidyOk = false;
        }
      }
      store = readOk && sendOk && tidyOk ? 'ok' : 'error';
    } finally {
      emit();
    }
  }

  function tick(): Promise<void> {
    if (running) return running;
    running = pass().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    start() {
      if (handle !== undefined) return;
      ensureLoaded();
      emit();
      handle = timer.setInterval(() => {
        tick().catch((e: unknown) => {
          if (e instanceof CollectorError) options.onError?.(e);
        });
      }, pollMs);
    },
    async stop() {
      if (handle !== undefined) {
        timer.clearInterval(handle);
        handle = undefined;
      }
      if (running) await running.catch(() => undefined);
    },
    tick,
    status,
  };
}
