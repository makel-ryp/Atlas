import { createHash, randomBytes } from 'node:crypto';
import type { ShotRecord } from '../../core/src/index.js';
import type { Files } from './files.js';

export const OUTBOX_NAME = 'outbox.jsonl';
export const SENT_NAME = 'sent.json';
export const REFUSED_NAME = 'refused.jsonl';

export const DEFAULT_PIECE_BYTES = 64 * 1024;

/** After a cut-back of the outbox fails, the next try waits 1 s, then 2 s, 4 s ... at most 30 s (as the sender does between posts). */
const CUT_WAIT_FIRST_MS = 1_000;
const CUT_WAIT_MAX_MS = 30_000;

/** A problem with the collector's own files or settings. The message is plain and never holds anything from GSPro's file. */
export class CollectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CollectorError';
  }
}

const ASIDE = 'Stop the program and move the data folder aside (it may hold shots not yet sent), then start again.';

interface SentRecord {
  /** How many outbox lines are done with (sent or refused). The header line of a cleaned outbox is not a line of this count. */
  cursor: number;
  sent: number;
  refused: number;
  /** Which cleanup of the outbox this record goes with: 0 for a folder never cleaned (and for a record written without the field). */
  gen: number;
  /** This data folder's stream, made once, before the first post (a record from the merged version has none until then). The server numbers each bay's posts per stream. */
  stream?: string;
  /** The last post number the server acknowledged in this stream: 0 for none. The next post is ack + 1. */
  ack: number;
  /** How many records the post now being sent covers, written before it is sent; 0 when none is out. A start that finds more than 0 sends exactly those records again under the number ack + 1. */
  covers: number;
  /** The server address this data folder sends to (the checked address, never a key); absent in a record from before this was recorded. */
  to?: string;
  /** The bay this data folder sends to, when it sends with a key; absent for a hub on this PC. */
  bay?: string;
}

/** Where a data folder sends to: the checked server address and, with a key, the bay. Both are recorded in `sent.json` (never the key). */
export interface Target {
  to: string;
  bay?: string;
}

/** What the server accepts as a stream (Sim-Stream). */
const STREAM_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** The server's own limit on a post number (Sim-Post). */
const MAX_POST_NUMBER = 999_999_999;

const BELONG = `The outbox file and the record of what was sent do not belong together. ${ASIDE}`;
const OTHER_SERVER = `This data folder has already sent shots to another server address or another bay than the ones set now (SIM_HUB_URL, SIM_BAY). A data folder belongs to one server and one bay for good. ${ASIDE}`;
const NOT_TIED = `This data folder has sent or queued shots, but it was used before it recorded where it sends to (for example by a hub on this PC), so it cannot be used for a server with a key: the shots it has already sent would never reach that server. ${ASIDE}`;
const MAX_TO_LENGTH = 300;
const BAY_NAME_RE = /^[a-z0-9-]{1,32}$/;
/** The bytes of a post body with no record in it, `{"records":[]}`: the frame round the records. */
const BODY_FRAME_BYTES = Buffer.byteLength(JSON.stringify({ records: [] }));

/** The text of `sent.json`. The generation is written only from generation 1 on: a folder never cleaned has the file it always had. */
function sentJson(s: SentRecord): string {
  const base = s.gen === 0 ? { cursor: s.cursor, sent: s.sent, refused: s.refused } : { cursor: s.cursor, sent: s.sent, refused: s.refused, gen: s.gen };
  const old = s.to === undefined ? base : s.bay === undefined ? { ...base, to: s.to } : { ...base, to: s.to, bay: s.bay };
  // A record with no stream is the one the merged version wrote, field for field; the stream, the number and the count come with the first post.
  return JSON.stringify(s.stream === undefined ? old : { ...old, stream: s.stream, ack: s.ack, covers: s.covers });
}

function fingerprint(record: ShotRecord): string {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

/**
 * Three files in the data folder:
 * - `outbox.jsonl`: one line per shot dealt with. A line is either `{"record": ...}` (a full record, waiting or
 *   done) or `{"short": {"id", "fp"}}` (only remembers a shot that is already dealt with). It is appended to, and
 *   rewritten to short lines only by `tidy`. An outbox written by `tidy` begins with one header line, `{"gen":n}`,
 *   the number of that cleanup; an outbox with no header is generation 0. The header is not a shot and is not counted.
 * - `sent.json`: how far into the outbox the work has got (`cursor`, the counts) and the generation (`gen`) of the
 *   outbox that position belongs to, written to a temporary file and renamed. It also holds the data folder's `stream`, the
 *   last post number the server acknowledged (`ack`) and how many records the post now being sent covers (`covers`).
 * - `refused.jsonl`: batches the server refused for good. The program never clears it.
 * A record is in the outbox once. It is marked done only after the server has answered for it.
 *
 * The two files must belong together: the position means something only for the outbox of its own generation. A
 * cleanup changes both, so it is one step in two writes that a start can always finish (see `tidy` and `load`). If the
 * second write fails and the program goes on (the collector catches a failed cleanup and keeps running), records queued
 * after that are appended to the new outbox after its short lines; a start that finds the outbox one generation ahead
 * takes those records as waiting.
 */
export class Outbox {
  private seen = new Map<string, string>();
  private waiting: ShotRecord[] = [];
  private bytes = 0;
  private state: SentRecord = { cursor: 0, sent: 0, refused: 0, gen: 0, ack: 0, covers: 0 };
  /** The generation `sent.json` is known to hold on the disk (set by `load`, and by each write of `sent.json` that succeeds). */
  private savedGen = 0;
  /** True when a failed append could not be cut back: the outbox on the disk may be longer than `bytes`. `queue` appends nothing until a cut-back has succeeded; `load` clears it. */
  private maybeLonger = false;
  /** How many cut-backs in a row have failed, and the time before which none is tried again. */
  private cutFailures = 0;
  private cutNotBefore = 0;
  /** True when `sent.json` is known to be on the disk: the outbox is never made before it. */
  private sentOnDisk = false;
  /** The refused file's line for the batch whose `sent.json` write failed, so a second refusal of the same batch does not add it again. */
  private refusalWritten: string | undefined;
  /** False when the folder was empty and `sent.json` is on the disk without this address (or with another one): the next `queue` writes it. */
  private identityOnDisk = true;

  /**
   * `target` is where this program sends to. With it, `load` refuses a folder that has sent or queued anything and belongs to another address or bay
   * (or records none, when the program has a key), and every write of `sent.json` records it. Without it (a test of the outbox alone) nothing is
   * checked and whatever `sent.json` holds is kept.
   */
  constructor(
    private readonly files: Files,
    private readonly pieceBytes: number = DEFAULT_PIECE_BYTES,
    private readonly now: () => number = Date.now,
    private readonly target?: Target,
  ) {}

  /**
   * Reads the files and compares their generations. Equal: as always. The outbox one ahead of `sent.json`: a cleanup
   * replaced the outbox and its second write, the one of `sent.json`, did not happen (the process ended, or the write
   * failed and the program went on). The outbox is then the header, the cleanup's short lines, and zero or more full
   * records queued after them (a short line after a full record is a damaged folder). The position becomes the number of
   * short lines, the counts are kept, the full records after them wait, in order, and `sent.json` is written with the
   * outbox's generation before `load` returns; nothing is printed.
   *
   * Why that is right: every `markSent` or `markRefused` that succeeds writes `sent.json` with the generation the object
   * holds, and from then on the two files are equal again. So while the outbox is one ahead, no record after the short
   * lines has been saved as dealt with. At most one batch can have been acknowledged by the hub while the write that
   * would have said so failed; it is sent once more, with the content the hub already holds, as after any other cut.
   * Any other pair of generations is a damaged folder.
   * Returns true when a cut-short last line was found and dropped.
   */
  load(): { droppedLine: boolean } {
    this.files.ensureDataDir();
    this.seen = new Map();
    this.waiting = [];
    this.bytes = 0;
    this.state = { cursor: 0, sent: 0, refused: 0, gen: 0, ack: 0, covers: 0 };
    this.maybeLonger = false; // the file is read as it is
    this.cutFailures = 0;
    this.cutNotBefore = 0;
    this.refusalWritten = undefined;
    this.identityOnDisk = true;

    const sentText = this.files.readData(SENT_NAME);
    this.sentOnDisk = sentText !== undefined;
    if (sentText !== undefined) {
      const damaged = (): never => {
        throw new CollectorError(`The record of what was sent is damaged. ${ASIDE}`);
      };
      let parsed: unknown;
      try {
        parsed = JSON.parse(sentText);
      } catch {
        return damaged();
      }
      const p = parsed as Partial<SentRecord> | null;
      if (!p || !Number.isSafeInteger(p.cursor) || !Number.isSafeInteger(p.sent) || !Number.isSafeInteger(p.refused) || p.cursor! < 0) return damaged();
      const gen = p.gen === undefined ? 0 : p.gen; // a record written without the field is generation 0
      if (!Number.isSafeInteger(gen) || gen < 0) return damaged();
      let stream: string | undefined;
      let ack = 0;
      let covers = 0;
      if (p.stream !== undefined || p.ack !== undefined || p.covers !== undefined) {
        // the three come together
        if (typeof p.stream !== 'string' || !STREAM_RE.test(p.stream) || !Number.isSafeInteger(p.ack) || p.ack! < 0 || p.ack! >= MAX_POST_NUMBER || !Number.isSafeInteger(p.covers) || p.covers! < 0) return damaged();
        stream = p.stream;
        ack = p.ack!;
        covers = p.covers!;
      }
      let to: string | undefined;
      let bay: string | undefined;
      if (p.to !== undefined || p.bay !== undefined) {
        // the address comes first; a bay is only ever recorded beside it
        if (typeof p.to !== 'string' || p.to === '' || p.to.length > MAX_TO_LENGTH) return damaged();
        if (p.bay !== undefined && (typeof p.bay !== 'string' || !BAY_NAME_RE.test(p.bay))) return damaged();
        to = p.to;
        bay = p.bay;
      }
      this.state = { cursor: p.cursor!, sent: p.sent!, refused: p.refused!, gen, stream, ack, covers, to, bay };
    }

    let index = 0; // the lines that count: every line but the header
    let lineNo = 0;
    let outboxGen = 0;
    let shortCount = 0;
    let shortAfterRecord = false;
    const afterShorts: ShotRecord[] = []; // the full records, in order: what waits when the outbox is one ahead
    const res = this.files.readLines(OUTBOX_NAME, this.pieceBytes, (line) => {
      lineNo++;
      let parsed: { record?: ShotRecord; short?: { id: string; fp: string }; gen?: unknown };
      try {
        parsed = JSON.parse(line) as typeof parsed;
        if (parsed === null || typeof parsed !== 'object') throw new Error('shape');
        if (parsed.gen !== undefined) {
          // the header: only on the first line, and a whole number of 0 or more
          if (lineNo !== 1 || parsed.record !== undefined || parsed.short !== undefined || typeof parsed.gen !== 'number' || !Number.isSafeInteger(parsed.gen) || parsed.gen < 0) throw new Error('shape');
        } else if (parsed.record !== undefined) {
          if (parsed.record === null || typeof parsed.record !== 'object' || typeof parsed.record.ShotID !== 'string') throw new Error('shape');
        } else if (parsed.short === undefined || typeof parsed.short.id !== 'string' || typeof parsed.short.fp !== 'string') {
          throw new Error('shape');
        }
      } catch {
        throw new CollectorError(`The outbox file is damaged. ${ASIDE}`);
      }
      if (parsed.gen !== undefined) {
        outboxGen = parsed.gen as number;
        return;
      }
      if (parsed.record !== undefined) {
        afterShorts.push(parsed.record);
        this.seen.set(parsed.record.ShotID, fingerprint(parsed.record));
        if (index >= this.state.cursor) this.waiting.push(parsed.record);
      } else {
        if (afterShorts.length > 0) shortAfterRecord = true;
        shortCount++;
        this.seen.set(parsed.short!.id, parsed.short!.fp);
      }
      index++;
    });
    this.bytes = res.validBytes;
    if (sentText === undefined && res.validBytes + res.tornBytes > 0) {
      // An outbox with no record of what was sent: the outbox is never made before `sent.json` (see `queue`), so this folder is one the merged
      // version left (shots queued, nothing sent yet) or one that lost its `sent.json`. The program cannot tell which, so it takes neither on trust.
      throw new CollectorError(`The outbox file has no record of what was sent beside it. ${ASIDE}`);
    }
    if (this.target !== undefined) this.takeTarget(res.validBytes > 0);
    if (outboxGen === this.state.gen + 1) {
      // A cleanup replaced the outbox and the write of `sent.json` did not follow (see the comment above). The position is the short lines;
      // the full records after them were queued since the cleanup and are not done.
      if (shortAfterRecord) throw new CollectorError(`The outbox file is damaged. ${ASIDE}`);
      this.state = { ...this.state, cursor: shortCount, gen: outboxGen };
      this.waiting = afterShorts;
      this.files.writeData(SENT_NAME, sentJson(this.state));
    } else if (outboxGen !== this.state.gen) {
      throw new CollectorError(BELONG);
    }
    this.savedGen = this.state.gen;
    if (this.state.cursor > index || this.state.covers > this.waiting.length) {
      throw new CollectorError(`The outbox file is shorter than the record of what was sent. ${ASIDE}`);
    }
    // Every refusal above leaves the folder as it was, a torn last line included: the cut comes last. A crash cut the last line short; it was never
    // counted, so it is dropped now, and the next append starts on a new line.
    let dropped = false;
    if (res.tornBytes > 0) {
      this.files.keepPrefix(OUTBOX_NAME, res.validBytes);
      dropped = true;
    }
    return { droppedLine: dropped };
  }

  /**
   * A data folder belongs to one server address and one bay for life. Called by `load`, before anything is read or sent and before any write.
   * - A folder that has sent or queued anything and records another address or bay: refused.
   * - A folder that has sent or queued anything and records nothing (the merged version's, or the first keyed version's, which had a stream but no
   *   address): refused when the program has a key (the shots it already sent, to a hub on this PC or elsewhere, would never reach the server);
   *   with no key it is adopted as before, and the address is recorded by the next write.
   * - A folder that has sent and queued nothing takes what is configured.
   */
  private takeTarget(hasOutbox: boolean): void {
    const target = this.target!;
    const s = this.state;
    const used = hasOutbox || s.cursor > 0 || s.sent > 0 || s.refused > 0 || s.ack > 0 || s.covers > 0 || this.waiting.length > 0;
    if (used) {
      if (s.to === undefined) {
        if (target.bay !== undefined) throw new CollectorError(NOT_TIED);
      } else if (s.to !== target.to || s.bay !== target.bay) {
        throw new CollectorError(OTHER_SERVER);
      }
    } else if (this.sentOnDisk && (s.to !== target.to || s.bay !== target.bay)) {
      this.identityOnDisk = false;
    }
    this.state = { ...s, to: target.to, bay: target.bay };
  }

  /**
   * Appends the records not already queued with this exact content, in the order given. Returns how many.
   *
   * If the append throws, the outbox on the disk is cut back to the length this object knows (`bytes`) before the error
   * leaves, whatever of the text landed (all, part, or none). Why that loses nothing: the bytes of a failed append were never
   * counted and never sent, and the same records are queued again from the next read of the copy; left in the file, they
   * would be there twice while this object counts them once, and the position on the disk would fall behind the file by a
   * line for every such failure, so that after a restart older revisions that were acknowledged would wait again.
   * If the cut-back fails too, the file may be longer than this object knows: nothing is appended until a cut-back has
   * succeeded (the next call that has something to append tries first, and throws, appending nothing, if it fails again).
   * A file that is not there is not an error of the cut-back only when nothing was counted in it (`bytes` is 0: the first append
   * failed before the file was made). When `bytes` is more than 0 the outbox is there, so a "not there" from the cut-back (its
   * temporary file gone before the rename, the folder not reachable for a moment) is a cut-back that failed, like any other.
   */
  queue(records: ShotRecord[]): number {
    const fresh: Array<[ShotRecord, string]> = [];
    const local = new Map<string, string>();
    for (const rec of records) {
      const fp = fingerprint(rec);
      const known = local.get(rec.ShotID) ?? this.seen.get(rec.ShotID);
      if (known === fp) continue;
      local.set(rec.ShotID, fp);
      fresh.push([rec, fp]);
    }
    if (fresh.length === 0) return 0;
    if (this.maybeLonger) {
      // A cut-back that keeps failing copies the whole outbox each time: it waits between tries, as the sender does.
      if (this.now() < this.cutNotBefore) throw new Error('the outbox is waiting before it is cut back again');
      const failed = this.cutBack();
      if (failed !== undefined) throw failed;
    }
    if (!this.sentOnDisk || !this.identityOnDisk) {
      // `sent.json` is on the disk before the outbox is first made (and carries this folder's stream and the address it sends to from then on).
      const next = { ...this.state, stream: this.state.stream ?? randomBytes(16).toString('hex') };
      this.files.writeData(SENT_NAME, sentJson(next));
      this.state = next;
      this.sentOnDisk = true;
      this.identityOnDisk = true;
    }
    const text = fresh.map(([rec]) => JSON.stringify({ record: rec }) + '\n').join('');
    // On the disk before the records count as queued.
    try {
      this.files.appendDurable(OUTBOX_NAME, text);
    } catch (e) {
      this.cutBack();
      throw e;
    }
    for (const [rec, fp] of fresh) {
      this.seen.set(rec.ShotID, fp);
      this.waiting.push(rec);
    }
    this.bytes += Buffer.byteLength(text);
    return fresh.length;
  }

  /** Cuts the outbox on the disk back to `bytes`. Returns the error when that fails (and remembers it), undefined when it worked or when nothing was counted and the file is not there. */
  private cutBack(): unknown {
    try {
      this.files.keepPrefix(OUTBOX_NAME, this.bytes);
    } catch (e) {
      if (this.bytes === 0 && (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        this.maybeLonger = false;
        this.cutFailures = 0;
        return undefined;
      }
      this.maybeLonger = true;
      this.cutFailures++;
      this.cutNotBefore = this.now() + Math.min(CUT_WAIT_MAX_MS, CUT_WAIT_FIRST_MS * 2 ** (this.cutFailures - 1));
      return e;
    }
    this.maybeLonger = false;
    this.cutFailures = 0;
    return undefined;
  }

  /**
   * The next records to send, in order, up to `max`. It stops just before a record whose ShotID is already in
   * the batch: the hub would refuse the second version as a duplicate, so the later version goes in the next post.
   * When a post is out (its count is on the disk), the batch is exactly the records that count covers, however many more wait: the same
   * body again under the same number, which is what the server answers again instead of refusing, whatever the byte limit would now say.
   * Otherwise it also stops before the record that would take the body (`{"records":[...]}` as it will be sent, in bytes) past `maxBytes`, and it always
   * holds at least one record: a record that is over the limit by itself goes alone.
   */
  batch(max: number, maxBytes: number = Number.POSITIVE_INFINITY): ShotRecord[] {
    if (this.state.covers > 0) return this.waiting.slice(0, this.state.covers);
    const out: ShotRecord[] = [];
    const ids = new Set<string>();
    let size = BODY_FRAME_BYTES;
    for (const rec of this.waiting) {
      if (out.length >= max || ids.has(rec.ShotID)) break;
      if (maxBytes !== Number.POSITIVE_INFINITY) {
        const add = Buffer.byteLength(JSON.stringify(rec)) + (out.length > 0 ? 1 : 0); // and the comma between two records
        if (out.length > 0 && size + add > maxBytes) break;
        size += add;
      }
      ids.add(rec.ShotID);
      out.push(rec);
    }
    return out;
  }

  /**
   * The post that is to carry the first `n` waiting records (the batch just given by `batch`): returns its stream and its number, ack + 1.
   * The count is on the disk when this returns, so a post that reaches the server and whose answer is never marked is sent again as it was.
   * A record from the merged version, with no stream, is given one here, before anything is sent. When a count is already there (the post is
   * being tried again) nothing is written.
   */
  prepare(n: number): { stream: string; number: number } {
    const stream = this.state.stream ?? randomBytes(16).toString('hex');
    if (this.state.stream === undefined || this.state.covers === 0) {
      const next = { ...this.state, stream, covers: n };
      this.files.writeData(SENT_NAME, sentJson(next));
      this.savedGen = next.gen;
      this.state = next;
    }
    return { stream, number: this.state.ack + 1 };
  }

  /** The server accepted the first `n` waiting records. When a count was on the disk, the number moves on and the count is cleared, in this one write. */
  markSent(n: number): void {
    const next = { ...this.state, cursor: this.state.cursor + n, sent: this.state.sent + n, ack: this.state.ack + (this.state.covers > 0 ? 1 : 0), covers: 0 };
    this.files.writeData(SENT_NAME, sentJson(next));
    this.savedGen = next.gen;
    this.state = next;
    this.refusalWritten = undefined;
    this.waiting.splice(0, n);
  }

  /** The server refused the first `n` waiting records for good: keep them in the refused file and move on. */
  markRefused(n: number, status: number, at: number): void {
    const batch = this.waiting.slice(0, n);
    // The line goes in once: when the write of `sent.json` below fails, the batch is refused again on the next try and must not be added again.
    const same = JSON.stringify({ status, records: batch });
    if (this.refusalWritten !== same) {
      this.files.appendData(REFUSED_NAME, JSON.stringify({ at, status, records: batch }) + '\n');
      this.refusalWritten = same;
    }
    const next = { ...this.state, cursor: this.state.cursor + n, refused: this.state.refused + n, covers: 0 };
    this.files.writeData(SENT_NAME, sentJson(next));
    this.savedGen = next.gen;
    this.state = next;
    this.refusalWritten = undefined;
    this.waiting.splice(0, n);
  }

  /** True when the outbox file is larger than `limit` bytes and nothing is waiting: time to tidy. */
  needsTidy(limit: number): boolean {
    return this.waiting.length === 0 && this.bytes > limit;
  }

  /**
   * Rewrites the outbox to one short line for each shot of `records` (the last complete copy), nothing else, and begins it
   * with a header line `{"gen":n}`, the number of this cleanup. Only when nothing is waiting, and never for no records: an
   * empty copy (GSPro's file read as empty at that moment) would forget every shot and have the whole round sent again.
   *
   * Two writes, **the outbox first, then `sent.json`** (position set to the number of short lines, the counts kept, the new
   * generation). The position of `sent.json` means something only for the outbox of its own generation, so the order is what
   * makes a cut harmless at every point:
   * - before the outbox is replaced (or inside its write: a leftover temporary file is ignored): nothing changed; the old
   *   outbox and the old `sent.json` still belong together;
   * - after the outbox is replaced and before `sent.json`: the outbox is one generation ahead. If the process ended there it holds
   *   the short lines only and the next `load` finishes the cleanup (writes `sent.json`) and sends nothing. If the write failed and
   *   the program went on, records queued since are after the short lines; the next `load` takes the short lines as the position
   *   and those records as waiting (none of them was saved as done: a write of `sent.json` that succeeds carries the new generation);
   * - inside the write of `sent.json`: the old `sent.json` is still whole (temporary file and rename), the same as the case before;
   * - after both: done.
   * (The other order, `sent.json` first, left the new small position beside the old long outbox, and every record past that
   * position, all of them already acknowledged, waited to be sent again, older revisions of a shot among them.)
   * A resend after a cut is only ever of the one batch whose acknowledgement was being written, the same content the hub already holds.
   * The new generation is counted from the generation `sent.json` is known to hold on the disk, so a cleanup that follows one whose second write failed is again exactly one ahead.
   */
  tidy(records: ShotRecord[]): void {
    if (this.waiting.length > 0 || records.length === 0) return;
    const latest = new Map<string, string>();
    for (const rec of records) latest.set(rec.ShotID, fingerprint(rec));
    const lines = [...latest].map(([id, fp]) => JSON.stringify({ short: { id, fp } }) + '\n');
    const gen = this.savedGen + 1; // from the generation on the disk, so that a cleanup after one whose second write failed is again exactly one ahead
    const text = JSON.stringify({ gen }) + '\n' + lines.join('');
    this.files.writeData(OUTBOX_NAME, text);
    // The outbox is replaced: what this object holds follows it, so that a failed write of `sent.json` below cannot leave the two out of step in memory.
    this.seen = latest;
    this.bytes = Buffer.byteLength(text);
    this.state = { cursor: lines.length, sent: this.state.sent, refused: this.state.refused, gen, stream: this.state.stream, ack: this.state.ack, covers: 0, to: this.state.to, bay: this.state.bay };
    this.files.writeData(SENT_NAME, sentJson(this.state));
    this.savedGen = gen;
  }

  /** Records ever queued (sent, refused and waiting), counted across runs. */
  get queued(): number {
    return this.state.sent + this.state.refused + this.waiting.length;
  }
  get sent(): number {
    return this.state.sent;
  }
  get refused(): number {
    return this.state.refused;
  }
  get pending(): number {
    return this.waiting.length;
  }
}
