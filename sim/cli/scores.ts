import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkBay, checkHubUrl, CollectorError } from '../collector/src/collector.js';
import { keyFilePath, readKeyFile, refuseKeyInEnvironment } from '../cli/bay-key-read.js';
import { formatScorecard, issuesLine, type BookIssue, type RoundScore } from '../core/src/index.js';

// `npm run sim:scores`: asks the server for one bay's rounds and prints the scorecard the other tools print.
// It reads SIM_HUB_URL and SIM_BAY from the environment and never from its arguments, and the key only from the key file that npm run sim:bay-key
// made on this PC (a SIM_BAY_KEY in the environment is refused, with the bay program's own line, so a key is never in a shell's history or a process list),
// checks them with the bay program's own checks, sends the key only to the checked address, never follows a redirect, reads at most
// MAX_ANSWER_BYTES_SCORES of an answer, and prints nothing of the key, the address or the answer's body on any answer but a good 200.
// It writes nothing to disk. It is not one of the bay program's sources (sim/collector/src) and is not read by the pin on them.

export type Env = Record<string, string | undefined>;

export interface ScoresResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** The most of an answer this command reads: a bay's rounds are about 25 KB each, so this is a few hundred rounds. */
export const MAX_ANSWER_BYTES_SCORES = 8 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

const ARGUMENTS_LINE = 'sim:scores takes no arguments: it reads SIM_HUB_URL and SIM_BAY from the environment, and the key from the file that npm run sim:bay-key made on this PC (see sim/hub/RAILWAY.md).';

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** True when every field the scorecard prints (and the shape of what holds them) is what the server sends. Nothing is repaired. */
function isHole(h: unknown): boolean {
  return (
    isRecord(h) &&
    isInt(h.hole) &&
    (h.status === 'finished' || h.status === 'in_play') &&
    (h.strokes === null || isNum(h.strokes)) &&
    isNum(h.strokesSoFar) &&
    typeof h.needsReview === 'boolean'
  );
}

function isPlayer(p: unknown): boolean {
  return isRecord(p) && isInt(p.playerNumber) && typeof p.name === 'string' && isNum(p.total) && typeof p.needsReview === 'boolean' && Array.isArray(p.holes) && p.holes.every(isHole);
}

function isRound(r: unknown): boolean {
  return (
    isRecord(r) &&
    isInt(r.roundId) &&
    typeof r.needsReview === 'boolean' &&
    Array.isArray(r.courseKeys) &&
    r.courseKeys.every((k) => typeof k === 'string') &&
    Array.isArray(r.players) &&
    r.players.every(isPlayer)
  );
}

function isIssue(i: unknown): boolean {
  return isRecord(i) && (i.kind === 'shot_owner_changed' || i.kind === 'duplicate_shot_in_copy') && isInt(i.roundId) && typeof i.shotId === 'string';
}

/** The answer of `GET /v0/rounds` and `GET /v1/bays/<bay>/rounds`, or undefined when it is anything else. */
function asRounds(body: unknown): { rounds: RoundScore[]; rangeShots: number; issues: BookIssue[] } | undefined {
  if (!isRecord(body)) return undefined;
  const { rounds, rangeShots, issues } = body;
  if (!Array.isArray(rounds) || !rounds.every(isRound) || !isInt(rangeShots) || rangeShots < 0 || !Array.isArray(issues) || !issues.every(isIssue)) return undefined;
  return { rounds: rounds as RoundScore[], rangeShots, issues: issues as BookIssue[] };
}

/** Reads an answer, at most MAX_ANSWER_BYTES_SCORES of it. Over that, nothing is kept and the rest is not read. */
async function readLimited(res: Response, max: number): Promise<{ text: string; tooBig: boolean }> {
  const declared = res.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > max) {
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
    if (total > max) {
      void reader.cancel().catch(() => undefined);
      return { text: '', tooBig: true };
    }
    parts.push(Buffer.from(value));
  }
  return { text: Buffer.concat(parts).toString('utf8'), tooBig: false };
}

/** One plain line for a status that is not a good answer. Fixed words only: nothing of the answer, the address or the key. */
function lineFor(status: number): string {
  if (status === 401) return "401 the server does not accept this PC's key: ask the owner to check that its check value is enrolled for this bay, or make a new key with npm run sim:bay-key.";
  if (status === 403) return '403 the key is for another bay than SIM_BAY: check SIM_BAY.';
  if (status === 404) return '404 the server does not know this address: check SIM_HUB_URL and SIM_BAY.';
  if (status === 503) return '503 the server is busy or not ready: try again in a moment.';
  if (status >= 300 && status < 400) return `${status} the server answered with a redirect, which this command never follows: check SIM_HUB_URL.`;
  return `${status} the server did not give the scores.`;
}

/**
 * Asks for the rounds and returns what to print. Prints and writes nothing itself. `env` is the whole environment it may read; `args` are the
 * command's arguments, which it refuses (it never reads a setting from them).
 */
export async function runScores(env: Env, args: readonly string[], options: { timeoutMs?: number; maxAnswerBytes?: number } = {}): Promise<ScoresResult> {
  const fail = (line: string, exitCode = 1): ScoresResult => ({ stdout: '', stderr: line, exitCode });
  if (args.length > 0) return fail(ARGUMENTS_LINE, 2);
  let url: string;
  let key: string | undefined;
  try {
    // The key is the one in the file the set-up command made (npm run sim:bay-key), and nowhere else: a SIM_BAY_KEY in the environment is refused, as the bay program refuses it.
    refuseKeyInEnvironment(env);
    let rawKey: string | undefined;
    const keyFile = keyFilePath(env);
    if (env.SIM_BAY !== undefined && env.SIM_BAY !== '' && keyFile !== undefined) rawKey = readKeyFile(keyFile);
    key = checkBay(env.SIM_BAY, rawKey);
    const base = checkHubUrl(env.SIM_HUB_URL || 'http://127.0.0.1:5077', key !== undefined);
    url = key === undefined ? `${base}/v0/rounds` : `${base}/v1/bays/${env.SIM_BAY}/rounds`;
  } catch (e) {
    if (e instanceof CollectorError) return fail(`sim:scores: ${e.message}`);
    return fail('sim:scores: the settings could not be checked.');
  }
  let status: number;
  let text: string;
  let tooBig: boolean;
  try {
    const headers: Record<string, string> = {};
    if (key !== undefined) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(url, {
      method: 'GET',
      headers,
      // A redirect is never followed: the key goes to the checked address and nowhere else.
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    status = res.status;
    if (status === 200) {
      const read = await readLimited(res, options.maxAnswerBytes ?? MAX_ANSWER_BYTES_SCORES);
      text = read.text;
      tooBig = read.tooBig;
    } else {
      // the body of any other answer is never read
      void res.body?.cancel().catch(() => undefined);
      text = '';
      tooBig = false;
    }
  } catch {
    // Neither the error's text nor its cause is printed: they can hold the address.
    return fail('no answer from the server: no connection, or no answer in time. Check SIM_HUB_URL and that the server is running.');
  }
  if (status !== 200) return fail(lineFor(status));
  if (tooBig) return fail(`200 the answer is larger than the ${options.maxAnswerBytes ?? MAX_ANSWER_BYTES_SCORES} bytes this command reads, so nothing was printed.`);
  let data: ReturnType<typeof asRounds>;
  try {
    data = asRounds(JSON.parse(text));
  } catch {
    data = undefined;
  }
  if (data === undefined) return fail('200 the answer is not the scores this server sends, so nothing was printed.');
  const lines = [formatScorecard(data.rounds)];
  if (data.rangeShots > 0) lines.push(`Practice range shots (in no round): ${data.rangeShots}`);
  const extra = issuesLine(data.issues);
  if (extra !== undefined) lines.push(extra);
  return { stdout: lines.join('\n'), stderr: '', exitCode: 0 };
}

/** True when this file is the one node was started with: real paths on both sides, so a link to its folder does not hide it. */
function isTheCommand(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    const norm = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
    return norm(realpathSync(fileURLToPath(import.meta.url))) === norm(realpathSync(process.argv[1]));
  } catch {
    return false;
  }
}

// It runs only as the command, never when another file imports it.
if (isTheCommand()) {
  const res = await runScores(process.env, process.argv.slice(2));
  if (res.stdout !== '') console.log(res.stdout);
  if (res.stderr !== '') console.error(res.stderr);
  process.exitCode = res.exitCode;
}
