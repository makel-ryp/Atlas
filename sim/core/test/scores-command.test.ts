// Card 13, fix round 2, sitting B2, item 8: the read command (sim/cli/scores.ts, `npm run sim:scores`). It reads the address, the bay and the key
// from the environment, asks for that bay's rounds and prints the scorecard as the other tools print one; on any answer but 200 it prints the status
// and one plain line, never any of the answer's body. Stand-in servers on 127.0.0.1 here; the same command against the real hosted server is in
// sim/db-test/scores.test.ts. Every key here is a made-up test value that lives in this file only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoundBook, loadRecording, runScorecard } from '../src/index.js';
import { nodeFiles } from '../../cli/files.js';
import { runScores as runScoresWith, MAX_ANSWER_BYTES_SCORES } from '../../cli/scores.js';
import { createHub } from '../../hub/src/server.js';

const SIM = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RECORDING = join(SIM, 'fixtures', 'gspro-4.1.13', '2026-11-23');
const SCORES = join(SIM, 'cli', 'scores.ts');
const KEY = 'TESTKEYTESTKEYTESTKEYTESTKEYTESTKEYTESTKEY';
const MARKER = 'LEAK-MARKER-FROM-THE-ANSWER-BODY';

const servers: Server[] = [];
const temps: string[] = [];

// Round 6, sitting C: sim:scores takes the key only from the bay key file (a SIM_BAY_KEY in the environment is refused). These tests were written when the
// key came from the environment, so each still says its key as SIM_BAY_KEY in the settings it hands in, and this helper turns that into a key file in a
// temporary folder of its own (SIM_BAY_KEY_FILE names it, always, so the real profile's file is never looked for). Only how the key is handed changed.
const keyDir = mkdtempSync(join(tmpdir(), 'sim-scores-keys-'));
temps.push(keyDir);
let keyFileNumber = 0;
function viaKeyFile(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  const key = out.SIM_BAY_KEY;
  delete out.SIM_BAY_KEY;
  const file = join(keyDir, `key-${++keyFileNumber}`);
  if (key !== undefined && key.trim() !== '') writeFileSync(file, `${key}
`);
  out.SIM_BAY_KEY_FILE = file;
  return out;
}
const runScores = (env: Record<string, string | undefined>, args: readonly string[], options?: { timeoutMs?: number; maxAnswerBytes?: number }): ReturnType<typeof runScoresWith> => runScoresWith(viaKeyFile(env), args, options);
after(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); });
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
}

/** A stand-in on 127.0.0.1, port 0. `seen` holds every request it got. */
async function standIn(handler: (req: IncomingMessage, res: ServerResponse, seen: Seen[]) => void): Promise<{ base: string; seen: Seen[]; port: number }> {
  const seen: Seen[] = [];
  const s = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res, seen);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, seen, port };
}

/** What the library says for the whole recording, in the shape the servers answer, and the text the other tool prints for it. */
let recorded: { json: string; printed: string } | undefined;
function recordedView(): { json: string; printed: string } {
  if (recorded !== undefined) return recorded;
  const book = new RoundBook();
  for (const c of loadRecording(RECORDING)) book.ingest(c.records);
  const printed = runScorecard(undefined, nodeFiles, RECORDING);
  assert.equal(printed.exitCode, 0);
  recorded = { json: JSON.stringify({ rounds: book.rounds(), rangeShots: book.rangeShots, issues: book.issues() }), printed: printed.stdout };
  return recorded;
}

const json = (res: ServerResponse, status: number, text: string): void => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
};

const keyedEnv = (base: string, extra: Record<string, string> = {}): Record<string, string> => ({ SIM_HUB_URL: base, SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY, ...extra });

/** The whole output must hold nothing of the key, the address, the answer's body or the Location. */
function assertNothingLeaks(out: { stdout: string; stderr: string }, base: string, ...more: string[]): void {
  const all = out.stdout + '\n' + out.stderr;
  const port = new URL(base).port;
  for (const bad of [KEY, base, port, '127.0.0.1', 'localhost', MARKER, 'Bearer', ...more]) assert.equal(all.includes(bad), false, `the output holds ${JSON.stringify(bad)}: ${all}`);
}

const plainLines = (text: string): string[] => text.split(/\r?\n/).filter((l) => l.length > 0);

test('R1. with a key: one GET of that bay\'s rounds with the key in the Authorization header and nothing else; the output is the scorecard the other tools print, byte for byte', async () => {
  const { json: view, printed } = recordedView();
  const s = await standIn((_req, res) => json(res, 200, view));
  const out = await runScores(keyedEnv(s.base), []);
  assert.equal(out.exitCode, 0);
  assert.equal(out.stderr, '');
  assert.equal(out.stdout, printed);
  assert.match(out.stdout, /ZZTEST-A/);
  assert.equal(s.seen.length, 1);
  assert.equal(s.seen[0]!.method, 'GET');
  assert.equal(s.seen[0]!.url, '/v1/bays/bay-4/rounds');
  assert.equal(s.seen[0]!.headers.authorization, `Bearer ${KEY}`);
  assert.equal(s.seen[0]!.headers['content-length'], undefined, 'no body was sent');
});

test('R2. with no key it reads a hub on this PC: GET /v0/rounds with no Authorization header, and the same scorecard from a real hub', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-scores-test-'));
  temps.push(dir);
  const hub = createHub({ dataDir: join(dir, 'hub'), port: 0, log: () => undefined, warn: () => undefined });
  const a = await hub.listen();
  try {
    const base = `http://${a.host}:${a.port}`;
    for (const c of loadRecording(RECORDING)) {
      const res = await fetch(`${base}/v0/shots`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ records: c.records }) });
      await res.arrayBuffer();
      assert.equal(res.status, 200);
    }
    const out = await runScores({ SIM_HUB_URL: base }, []);
    assert.equal(out.exitCode, 0, out.stderr);
    assert.equal(out.stdout, recordedView().printed);
    // the default address (no setting at all) is the hub on this PC at its own port: asked of nothing here, shown by a stand-in at that rule below
  } finally {
    await hub.close();
  }
  const s = await standIn((_req, res) => json(res, 200, recordedView().json));
  const out = await runScores({ SIM_HUB_URL: s.base }, []);
  assert.equal(out.exitCode, 0);
  assert.equal(s.seen[0]!.url, '/v0/rounds');
  assert.equal(s.seen[0]!.headers.authorization, undefined);
});

test('R3. 401 and 403: the status and one plain line; nothing of the key, the address or the answer\'s body', async () => {
  for (const [status, words] of [[401, /key/i], [403, /bay/i]] as const) {
    const s = await standIn((_req, res) => json(res, status, JSON.stringify({ error: MARKER, key: KEY })));
    const out = await runScores(keyedEnv(s.base), []);
    assert.equal(out.exitCode, 1);
    assert.equal(out.stdout, '');
    assert.equal(plainLines(out.stderr).length, 1, out.stderr);
    assert.ok(out.stderr.startsWith(`${status} `), out.stderr);
    assert.match(out.stderr, words);
    assertNothingLeaks(out, s.base);
  }
});

test('R4. any other answer (404, 500, 503, 418) is its status and one plain line, never its body', async () => {
  for (const status of [404, 500, 503, 418, 204]) {
    const s = await standIn((_req, res) => json(res, status, status === 204 ? '' : MARKER + ' ' + KEY));
    const out = await runScores(keyedEnv(s.base), []);
    assert.equal(out.exitCode, 1, `${status}`);
    assert.equal(out.stdout, '');
    assert.equal(plainLines(out.stderr).length, 1, out.stderr);
    assert.ok(out.stderr.startsWith(`${status} `), out.stderr);
    assertNothingLeaks(out, s.base);
  }
});

test('R5. a redirect is never followed: the status, one plain line, nothing of the Location, and the other address sees no request (with and without a key)', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    for (const keyed of [true, false]) {
      const target = await standIn((_req, res) => json(res, 200, recordedView().json));
      const s = await standIn((_req, res) => {
        res.writeHead(status, { Location: `${target.base}/v1/bays/bay-4/rounds` });
        res.end(MARKER);
      });
      const out = await runScores(keyed ? keyedEnv(s.base) : { SIM_HUB_URL: s.base }, []);
      assert.equal(out.exitCode, 1, `${status}`);
      assert.equal(out.stdout, '');
      assert.equal(plainLines(out.stderr).length, 1, out.stderr);
      assert.ok(out.stderr.startsWith(`${status} `), out.stderr);
      assert.match(out.stderr, /redirect/i);
      assert.equal(target.seen.length, 0, `${status}: the address in Location was not asked`);
      assertNothingLeaks(out, s.base, target.base, String(target.port));
    }
  }
});

test('R6. an answer larger than the command reads: nothing of it is printed and reading stops (declared size, and a stream that never ends); the real limit is set and a smaller one is used here to keep the run light', async () => {
  assert.ok(MAX_ANSWER_BYTES_SCORES >= 1_000_000 && MAX_ANSWER_BYTES_SCORES <= 64 * 1024 * 1024, 'a set size');
  const LIMIT = 300_000;
  // declared, at the real limit: only the header is looked at
  const declared = await standIn((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(MAX_ANSWER_BYTES_SCORES + 1) });
    res.write(MARKER);
    setTimeout(() => res.destroy(), 100);
  });
  let out = await runScores(keyedEnv(declared.base), []);
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, '');
  assert.equal(plainLines(out.stderr).length, 1, out.stderr);
  assert.ok(out.stderr.startsWith('200 '), out.stderr);
  assert.match(out.stderr, /larger|too long|too large/i);
  assertNothingLeaks(out, declared.base);
  // chunked, never ends: the command ends, and stops reading
  let closed = false;
  let sent = 0;
  const endless = await standIn((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const chunk = Buffer.alloc(64 * 1024, 0x20);
    const pump = (): void => {
      while (!closed && sent < LIMIT * 40) {
        sent += chunk.length;
        if (!res.write(chunk)) {
          res.once('drain', pump);
          return;
        }
      }
    };
    res.on('close', () => { closed = true; });
    pump();
  });
  out = await runScores(keyedEnv(endless.base), [], { maxAnswerBytes: LIMIT });
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, '');
  assert.ok(out.stderr.startsWith('200 '), out.stderr);
  assert.match(out.stderr, /larger|too long|too large/i);
  assert.ok(sent < LIMIT * 40, `the command stopped reading (the server had written ${sent} bytes)`);
  // exactly at the limit is read: a valid answer padded with white space to the limit
  const view = recordedView();
  const pad = ' '.repeat(LIMIT - Buffer.byteLength(view.json));
  assert.ok(pad.length > 0, 'the recorded answer is smaller than the test limit');
  const edge = await standIn((_req, res) => json(res, 200, view.json + pad));
  out = await runScores(keyedEnv(edge.base), [], { maxAnswerBytes: LIMIT });
  assert.equal(out.exitCode, 0, out.stderr);
  assert.equal(out.stdout, view.printed);
  // one byte over is not
  const over = await standIn((_req, res) => json(res, 200, view.json + pad + ' '));
  out = await runScores(keyedEnv(over.base), [], { maxAnswerBytes: LIMIT });
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, '');
});

test('R7. a 200 whose body is not the server\'s (not JSON, wrong shape, wrong types, text meant for a reader) is the status and one plain line; none of it is printed', async () => {
  const good = JSON.parse(recordedView().json) as { rounds: Array<Record<string, unknown>>; rangeShots: number; issues: unknown[] };
  const clone = (): typeof good => JSON.parse(JSON.stringify(good)) as typeof good;
  const bodies: string[] = [
    MARKER,
    '',
    `<html>${MARKER}</html>`,
    JSON.stringify(MARKER),
    JSON.stringify([MARKER]),
    JSON.stringify({ rounds: MARKER, rangeShots: 0, issues: [] }),
    JSON.stringify({ rounds: [MARKER], rangeShots: 0, issues: [] }),
    JSON.stringify({ rounds: [], issues: [] }),
    JSON.stringify({ rounds: [], rangeShots: MARKER, issues: [] }),
    JSON.stringify({ rounds: [], rangeShots: 0, issues: MARKER }),
    JSON.stringify({ rounds: [], rangeShots: 0, issues: [{ kind: MARKER, roundId: 1, shotId: 'x' }] }),
    JSON.stringify({ error: MARKER }),
  ];
  const a = clone();
  (a.rounds[0] as { players: Array<Record<string, unknown>> }).players[0]!.name = 12345;
  bodies.push(JSON.stringify(a));
  const b = clone();
  delete (b.rounds[0] as Record<string, unknown>).courseKeys;
  bodies.push(JSON.stringify(b));
  const c = clone();
  (c.rounds[0] as { players: Array<{ holes: Array<Record<string, unknown>> }> }).players[0]!.holes[0]!.status = MARKER;
  bodies.push(JSON.stringify(c));
  const d = clone();
  (d.rounds[0] as { players: Array<Record<string, unknown>> }).players[0]!.total = MARKER;
  bodies.push(JSON.stringify(d));
  const e = clone();
  e.rounds[0]!.roundId = MARKER;
  bodies.push(JSON.stringify(e));
  for (const body of bodies) {
    const s = await standIn((_req, res) => json(res, 200, body));
    const out = await runScores(keyedEnv(s.base), []);
    assert.equal(out.exitCode, 1, body.slice(0, 80));
    assert.equal(out.stdout, '', body.slice(0, 80));
    assert.equal(plainLines(out.stderr).length, 1, out.stderr);
    assert.ok(out.stderr.startsWith('200 '), out.stderr);
    assertNothingLeaks(out, s.base);
  }
  // a name that holds a forged line is cleaned the way every tool cleans it (the formatter's rule), and prints
  const f = clone();
  (f.rounds[0] as { players: Array<Record<string, unknown>> }).players[0]!.name = 'ZZ\nFORGED LINE | total 0';
  const s = await standIn((_req, res) => json(res, 200, JSON.stringify(f)));
  const out = await runScores(keyedEnv(s.base), []);
  assert.equal(out.exitCode, 0);
  assert.equal(out.stdout.split('\n').some((l) => l.startsWith('FORGED')), false);
});

test('R8. no connection and no answer: one plain line with no address, no key and no error text; a stand-in that never answers ends at the command\'s own time limit', async () => {
  const closedPort = await standIn((_req, res) => res.end()).then(async (s) => {
    const port = s.port;
    const srv = servers.pop()!;
    await new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); });
    return port;
  });
  let out = await runScores(keyedEnv(`http://127.0.0.1:${closedPort}`), []);
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, '');
  assert.equal(plainLines(out.stderr).length, 1, out.stderr);
  assertNothingLeaks(out, `http://127.0.0.1:${closedPort}`, 'ECONNREFUSED', 'fetch failed');
  const silent = await standIn(() => undefined);
  const t0 = Date.now();
  out = await runScores(keyedEnv(silent.base), [], { timeoutMs: 300 });
  assert.ok(Date.now() - t0 < 5000, 'ended at its own limit');
  assert.equal(out.exitCode, 1);
  assert.equal(out.stdout, '');
  assert.equal(plainLines(out.stderr).length, 1, out.stderr);
  assertNothingLeaks(out, silent.base);
});

test('R9. the address, the bay and the key are checked by the bay program\'s own checks: each refusal is one plain line, exit 1, no request made, nothing of the key', async () => {
  const s = await standIn((_req, res) => json(res, 200, recordedView().json));
  const cases: Array<[string, Record<string, string>]> = [
    ['a bay with no key', { SIM_HUB_URL: s.base, SIM_BAY: 'bay-4' }],
    ['a short key', { SIM_HUB_URL: s.base, SIM_BAY: 'bay-4', SIM_BAY_KEY: 'SHORTKEY' }],
    ['a key with a space', { SIM_HUB_URL: s.base, SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY.slice(0, 20) + ' ' + KEY.slice(21) }],
    ['a bad bay name', { SIM_HUB_URL: s.base, SIM_BAY: 'BAY 4', SIM_BAY_KEY: KEY }],
    ['a key and plain http beyond this PC', { SIM_HUB_URL: 'http://127.0.0.2:5101', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }],
    ['a key and no port on http', { SIM_HUB_URL: 'http://127.0.0.1/', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }],
    ['a user name in the address', { SIM_HUB_URL: `http://user:pw@127.0.0.1:${s.port}`, SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }],
    ['a path in the address', { SIM_HUB_URL: `${s.base}/x`, SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }],
    ['not an address', { SIM_HUB_URL: 'not an address', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }],
    ['a scheme that is not http or https', { SIM_HUB_URL: 'ftp://127.0.0.1:21', SIM_BAY: 'bay-4', SIM_BAY_KEY: KEY }],
    ['no key and an https address', { SIM_HUB_URL: 'https://127.0.0.1:5101' }],
    ['no key and plain http beyond this PC', { SIM_HUB_URL: 'http://127.0.0.2:5101' }],
  ];
  for (const [why, env] of cases) {
    const out = await runScores(env, []);
    assert.equal(out.exitCode, 1, why);
    assert.equal(out.stdout, '', why);
    assert.equal(plainLines(out.stderr).length, 1, `${why}: ${out.stderr}`);
    assert.equal(out.stderr.includes(KEY), false, why);
    assert.equal(out.stderr.includes('SHORTKEY'), false, why);
    // the line may name the form an address must have (that is the program's instruction), but never the address that was given
    assert.equal(out.stderr.includes(env.SIM_HUB_URL!) || /pw@|not an address|ftp|127\.0\.0\.2|:5101|:21/.test(out.stderr) || out.stderr.includes(String(s.port)), false, `${why}: the given address is not in the line: ${out.stderr}`);
  }
  assert.equal(s.seen.length, 0, 'no request was made by any refused setting');
  // the key is trimmed as the bay program trims it, and a blank key is no key
  const ok = await runScores(keyedEnv(s.base, { SIM_BAY_KEY: `  ${KEY}  ` }), []);
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.equal(s.seen[0]!.headers.authorization, `Bearer ${KEY}`);
  const blank = await runScores({ SIM_HUB_URL: s.base }, []);
  assert.equal(blank.exitCode, 0, blank.stderr);
  assert.equal(s.seen[1]!.url, '/v0/rounds');
  assert.equal(s.seen[1]!.headers.authorization, undefined);
});

test('R10. arguments are never read: any argument is refused with one plain line that does not repeat it, and nothing is asked', async () => {
  const s = await standIn((_req, res) => json(res, 200, recordedView().json));
  for (const args of [[KEY], ['--key', KEY], ['bay-4'], ['--url', s.base]]) {
    const out = await runScores(keyedEnv(s.base), args);
    assert.equal(out.exitCode, 2);
    assert.equal(out.stdout, '');
    assert.equal(plainLines(out.stderr).length, 1, out.stderr);
    assert.match(out.stderr, /SIM_HUB_URL/);
    for (const a of args) assert.equal(out.stderr.includes(a), false, 'the argument is not repeated');
  }
  assert.equal(s.seen.length, 0);
});

/** Runs the command as the program `npm run sim:scores` runs: one node process with tsx, in an empty folder, with only the env given. */
function runAsProgram(env0: Record<string, string>, args: string[], cwd: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const base: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(base)) if (k.startsWith('SIM_')) delete base[k];
    const env = viaKeyFile(env0) as Record<string, string>;
    const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), SCORES, ...args], { cwd, env: { ...base, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

test('R11. as a program: exit 0 and the scorecard on stdout for a 200; exit 1 and one line on stderr for a 401; nothing is written to the folder it runs in; the key is on no line', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-scores-test-'));
  temps.push(dir);
  const view = recordedView();
  const good = await standIn((_req, res) => json(res, 200, view.json));
  let r = await runAsProgram(keyedEnv(good.base), [], dir);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.equal(r.out, view.printed + '\n');
  const bad = await standIn((_req, res) => json(res, 401, JSON.stringify({ error: MARKER })));
  r = await runAsProgram(keyedEnv(bad.base), [], dir);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.equal(plainLines(r.err).length, 1, r.err);
  assertNothingLeaks({ stdout: r.out, stderr: r.err }, bad.base);
  assert.deepEqual(readdirSync(dir), [], 'nothing was written to the folder it ran in');
});

test('R12. the file is not part of the bay program\'s sources and the pin does not see it: it is outside sim/collector/src and sim/core/src, it holds a sender (a fetch) that the pin would refuse inside them, imports nothing that writes, and the root script is the one added line', () => {
  const src = readFileSync(SCORES, 'utf8');
  assert.equal(SCORES.includes(join('collector', 'src')) || SCORES.includes(join('core', 'src')), false);
  for (const dir of [join(SIM, 'collector', 'src'), join(SIM, 'core', 'src')]) assert.equal(readdirSync(dir).includes('scores.ts'), false, `not in ${dir}`);
  assert.match(src, /\bfetch\(/, 'it sends a request: that is why it must stay outside the folders the pin reads');
  const specs = [...src.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+'([^']+)'/gm)].map((m) => m[1]!);
  assert.ok(specs.length >= 2, 'its imports were found');
  for (const spec of specs) assert.ok(spec.startsWith('../') || spec === 'node:fs' || spec === 'node:path' || spec === 'node:url', `an import it may have: ${spec}`);
  const fsImport = /import\s*\{([^}]*)\}\s*from\s*'node:fs'/.exec(src);
  assert.ok(fsImport === null || fsImport[1]!.trim() === 'realpathSync', 'the only file-system function it imports is realpathSync (to know it was started as the command)');
  assert.equal(/\b(writeFile|appendFile|mkdir|rename|unlink|createWriteStream|openSync|child_process|node:net|node:http|\.write\()/.test(src), false, 'nothing that writes or starts another program');
  const root = JSON.parse(readFileSync(join(SIM, '..', 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(root.scripts['sim:scores'], 'tsx sim/cli/scores.ts');
  assert.equal(root.scripts['sim:collector'], 'tsx sim/collector/src/main.ts');
});
