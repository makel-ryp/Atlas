// Card 13, fix round 6 (the outside reviewer's second P2): the key never shows on the bay PC. The bay PC makes its own key with
// `npm run sim:bay-key`, in a file in this Windows user's own profile; the bay program reads that file and takes none from the environment.
// Every file these tests write is in a temporary folder (SIM_BAY_KEY_FILE names it, set only on the child process a test starts or in the
// environment object handed to a function): never the real profile.
import { test, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { startProgram } from '../src/program.js';
import { runBayKey } from '../../cli/bay-key-run.js';
import { runScores } from '../../cli/scores.js';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { closeAll, manualTimer, removeTemps, standIn, synth, tempDir } from './helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
afterEach(closeAll);
after(removeTemps);

const TSX = join(HERE, '../../node_modules/tsx/dist/cli.mjs');
const BAY_KEY_CLI = join(HERE, '../../cli/bay-key.ts');

/** Runs the real set-up command as a process, the key file's place named only in that process's environment. */
function setUp(file: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const env: Record<string, string | undefined> = { ...process.env, SIM_BAY_KEY_FILE: file };
  delete env.SIM_BAY_KEY;
  const r = spawnSync(process.execPath, [TSX, BAY_KEY_CLI, ...args], { env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function allText(dir: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else found.push([p, readFileSync(p, 'utf8')]);
    }
  };
  if (existsSync(dir)) walk(dir);
  return found;
}

test('K1. the set-up command makes a key in a file, prints the full fingerprint and the check value, and shows the key nowhere', () => {
  const dir = tempDir();
  const file = join(dir, 'profile', 'bay-key');
  const r = setUp(file);
  assert.equal(r.code, 0, r.err);
  assert.ok(existsSync(file), 'the file is where it was told to be');
  const key = readFileSync(file, 'utf8').trim();
  assert.match(key, /^[A-Za-z0-9][A-Za-z0-9_-]{42}$/, '32 random bytes as 43 characters of base64url');
  assert.equal(readFileSync(file, 'utf8'), `${key}\n`, 'the file holds the key and nothing else');
  const fp = /full fingerprint[^:]*: ([0-9a-f]{64})$/m.exec(r.out)?.[1];
  assert.equal(fp, sha256(key), 'the full fingerprint is the SHA-256 of the key text');
  const check = /check value[^:]*: ([0-9a-f]{8})$/m.exec(r.out)?.[1];
  assert.equal(check, (fp as string).slice(0, 8), 'the check value is the first 8 characters of the fingerprint');
  assert.ok(r.out.includes(file), 'it says where it wrote the file');
  for (const text of [r.out, r.err]) assert.ok(!text.includes(key), 'the key is in no output');
  // the key is in the one file only: nothing else in the folder holds it (a half-written temporary file is gone)
  const holders = allText(dir).filter(([, t]) => t.includes(key)).map(([p]) => p);
  assert.deepEqual(holders, [file]);
  assert.deepEqual(readdirSync(join(dir, 'profile')), ['bay-key']);
});

test('K2. on Windows the file is readable by that user, the administrators and SYSTEM only', { skip: process.platform !== 'win32' }, () => {
  const dir = tempDir();
  const file = join(dir, 'bay-key');
  assert.equal(setUp(file).code, 0);
  const acl = spawnSync(join(process.env.SystemRoot ?? process.env.windir ?? '', 'System32', 'icacls.exe'), [file], { encoding: 'utf8', windowsHide: true, timeout: 15_000 }).stdout;
  assert.ok(/SYSTEM/.test(acl) && /Administrators/.test(acl), `SYSTEM and the administrators are in the list:\n${acl}`);
  for (const wide of ['Everyone', 'BUILTIN\\Users', 'Authenticated Users', 'NT AUTHORITY\\INTERACTIVE']) assert.ok(!acl.includes(wide), `${wide} is not in the list`);
  const entries = acl.split(/\r?\n/).filter((l) => /\(\w[\w,]*\)/.test(l));
  assert.equal(entries.length, 3, `exactly three entries: ${acl}`);
});

test('K3. run again, it makes a new key, replaces the file, and says so plainly (the old key stays enrolled until withdrawn)', () => {
  const dir = tempDir();
  const file = join(dir, 'bay-key');
  const first = setUp(file);
  const old = readFileSync(file, 'utf8').trim();
  assert.ok(!/replaced/.test(first.out), 'the first run replaces nothing');
  const again = setUp(file);
  assert.equal(again.code, 0, again.err);
  const now = readFileSync(file, 'utf8').trim();
  assert.notEqual(now, old, 'a new key');
  assert.ok(/the key that was on this PC is replaced/.test(again.out), again.out);
  assert.ok(/stays enrolled on the server until the owner withdraws it/.test(again.out));
  for (const text of [again.out, again.err]) assert.ok(!text.includes(old) && !text.includes(now));
  assert.ok(!allText(dir).some(([, t]) => t.includes(old)), 'the old key is nowhere');
  assert.ok(again.out.includes(sha256(now)) && !again.out.includes(sha256(old)), 'the new fingerprint is shown, not the old one');
});

test('K4. remove takes the file away, with a plain line, also when there is none; anything else is refused', () => {
  const dir = tempDir();
  const file = join(dir, 'bay-key');
  setUp(file);
  const key = readFileSync(file, 'utf8').trim();
  const gone = setUp(file, 'remove');
  assert.equal(gone.code, 0, gone.err);
  assert.ok(!existsSync(file));
  assert.ok(/removed/.test(gone.out) && !gone.out.includes(key));
  const none = setUp(file, 'remove');
  assert.equal(none.code, 0);
  assert.ok(/there is no bay key file/.test(none.out));
  const odd = setUp(file, 'make', 'bay-1');
  assert.equal(odd.code, 2);
  assert.ok(!existsSync(file), 'a refused command makes nothing');
  assert.ok(/usage/.test(odd.err));
});

test('K5. no place to write is a plain refusal and makes nothing (in process, with an environment that names none)', () => {
  const out: string[] = [];
  const err: string[] = [];
  assert.equal(runBayKey([], {}, (l) => out.push(l), (l) => err.push(l)), 1);
  assert.deepEqual(out, []);
  assert.equal(err.length, 1);
});

// ---- the bay program ----

function io(): { lines: string[]; exits: number[]; io: { log(l: string): void; error(l: string): void; exit(n: number): void } } {
  const lines: string[] = [];
  const exits: number[] = [];
  return { lines, exits, io: { log: (l) => lines.push(l), error: (l) => lines.push(l), exit: (n) => void exits.push(n) } };
}

const hosted = (dir: string, file: string, extra: Record<string, string> = {}): Record<string, string> => ({
  SIM_GSPRO_FILE: join(dir, 'currentRound.dat'),
  SIM_COLLECTOR_DATA: join(dir, 'data'),
  SIM_HUB_URL: 'https://hub.example.test',
  SIM_BAY: 'bay-4',
  SIM_BAY_KEY_FILE: file,
  ...extra,
});

test('K6. the bay program refuses SIM_BAY_KEY in the environment, with a line that holds no key', () => {
  const dir = tempDir();
  const file = join(dir, 'bay-key');
  setUp(file);
  const key = readFileSync(file, 'utf8').trim();
  const ENV_KEY = 'ENVKEYENVKEYENVKEYENVKEYENVKEY0123456789';
  for (const withFile of [true, false]) {
    if (!withFile) setUp(file, 'remove');
    const t = io();
    const c = startProgram(hosted(dir, file, { SIM_BAY_KEY: ENV_KEY }), t.io, { timer: manualTimer() });
    assert.equal(c, undefined, `withFile=${withFile}`);
    assert.deepEqual(t.exits, [1]);
    assert.equal(t.lines.length, 1);
    assert.match(t.lines[0]!, /^sim collector did not start: SIM_BAY_KEY is set in the environment/);
    assert.ok(!t.lines[0]!.includes(ENV_KEY) && !t.lines[0]!.includes(key));
    assert.ok(!existsSync(join(dir, 'data')), 'nothing was made in the data folder');
  }
});

test('K7. a missing, empty or misshapen key file is a refused start whose line holds nothing of the file', () => {
  const dir = tempDir();
  const file = join(dir, 'bay-key');
  const cases: Array<[string, string | undefined, RegExp]> = [
    ['missing', undefined, /no bay key file/],
    ['empty', '', /is empty/],
    ['only white space', '  \r\n\t\n', /is empty/],
    ['too short', 'SHORT\n', /not a key this program can send/],
    ['a space inside', 'SECRETSECRETSECRETSECRET SECRETSECRETSECRET\n', /not a key this program can send/],
    ['two lines', 'LINEONELINEONELINEONE0123\nLINETWOLINETWOLINETWO0123\n', /not a key this program can send/],
    ['a character outside the set', 'SECRETSECRETSECRET!SECRETSECRET\n', /not a key this program can send/],
  ];
  for (const [what, content, want] of cases) {
    if (content !== undefined) writeFileSync(file, content);
    const t = io();
    const c = startProgram(hosted(dir, file), t.io, { timer: manualTimer() });
    assert.equal(c, undefined, what);
    assert.deepEqual(t.exits, [1], what);
    assert.equal(t.lines.length, 1, what);
    assert.match(t.lines[0]!, want, what);
    assert.ok(!/SECRET|LINEONE|LINETWO|SHORT/.test(t.lines[0]!), `${what}: nothing of the file is in the line`);
    assert.ok(!existsSync(join(dir, 'data')), `${what}: nothing was made in the data folder`);
  }
  // a folder where the file should be
  mkdirSync(join(dir, 'asfolder'));
  const t = io();
  assert.equal(startProgram(hosted(dir, join(dir, 'asfolder')), t.io, { timer: manualTimer() }), undefined);
  assert.deepEqual(t.exits, [1]);
});

test('K8. a key made by the set-up command is sent by the bay program, and shows nowhere: not in a line, a file of the data folder, or sent.json', async () => {
  const dir = tempDir();
  const file = join(dir, 'profile', 'bay-key');
  assert.equal(setUp(file).code, 0);
  const key = readFileSync(file, 'utf8').trim();
  const auth: string[] = [];
  const s = await standIn((req, res) => {
    auth.push(String(req.headers.authorization));
    const body = JSON.stringify({ added: 4, revised: 0, unchanged: 0, conflicts: 0 });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  writeFileSync(join(dir, 'currentRound.dat'), JSON.stringify(synth(4)));
  const t = io();
  const c = startProgram(hosted(dir, file, { SIM_HUB_URL: s.url }), t.io, { timer: manualTimer() });
  assert.ok(c, t.lines.join('\n'));
  await c!.tick();
  assert.equal(c!.status().sent, 4);
  assert.deepEqual(auth, [`Bearer ${key}`], 'the file\'s key is what is sent');
  await c!.stop();
  for (const l of t.lines) assert.ok(!l.includes(key), `printed: ${l}`);
  assert.ok(t.lines.some((l) => /as bay bay-4/.test(l)));
  const files = allText(join(dir, 'data'));
  assert.ok(files.some(([p]) => p.endsWith('sent.json')), 'the data folder has its sent.json');
  for (const [p, text] of files) assert.ok(!text.includes(key), `${p} holds the key`);
  const holders = allText(dir).filter(([, text]) => text.includes(key)).map(([p]) => p);
  assert.deepEqual(holders, [file], 'the key file is the only file anywhere that holds the key');
  assert.ok(statSync(file).isFile());
});

test('K9. no key file and no bay: the program on this PC starts as before and never looks for a file', () => {
  const dir = tempDir();
  const t = io();
  const c = startProgram({ SIM_GSPRO_FILE: join(dir, 'currentRound.dat'), SIM_COLLECTOR_DATA: join(dir, 'data'), SIM_HUB_URL: 'http://127.0.0.1:5077', SIM_BAY_KEY_FILE: join(dir, 'nothing-here') }, t.io, { timer: manualTimer() });
  assert.ok(c, t.lines.join('\n'));
  assert.ok(t.lines.some((l) => /sends to this PC only/.test(l)));
  void c!.stop();
});

test('K10. sim:scores reads the same file when no key is in the environment, and a bad file gives a plain line', async () => {
  const dir = tempDir();
  const file = join(dir, 'bay-key');
  setUp(file);
  const key = readFileSync(file, 'utf8').trim();
  const seen: string[] = [];
  const body = JSON.stringify({ rounds: [], rangeShots: 0, issues: [] });
  const s = await standIn((req, res) => {
    seen.push(String(req.headers.authorization));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  const ok = await runScores({ SIM_HUB_URL: s.url, SIM_BAY: 'bay-4', SIM_BAY_KEY_FILE: file }, []);
  assert.equal(ok.exitCode, 0, ok.stderr);
  assert.deepEqual(seen, [`Bearer ${key}`]);
  assert.ok(!ok.stdout.includes(key) && !ok.stderr.includes(key));
  writeFileSync(file, 'SECRETSECRET SECRETSECRET\n');
  const bad = await runScores({ SIM_HUB_URL: s.url, SIM_BAY: 'bay-4', SIM_BAY_KEY_FILE: file }, []);
  assert.equal(bad.exitCode, 1);
  assert.ok(!/SECRET/.test(bad.stderr + bad.stdout));
});

test('K11. the reader the bay program and sim:scores use only reads: it imports no writer, no program starter and no sender, and the writer is a separate file only the set-up command uses', () => {
  const reader = readFileSync(join(HERE, '../../cli/bay-key-read.ts'), 'utf8');
  const specs = [...reader.matchAll(/^\s*import\b[^'"]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  assert.deepEqual(specs, ['node:fs', 'node:path', '../collector/src/outbox.js']);
  assert.match(reader, /import \{ existsSync, readFileSync, statSync \} from 'node:fs';/);
  assert.equal(/\b(writeFile|appendFile|mkdir|rename|unlink|createWriteStream|openSync|child_process|node:net|node:http|fetch|\.write\()/.test(reader), false);
  for (const user of ['../../collector/src/program.ts', '../../cli/scores.ts']) {
    const src = readFileSync(join(HERE, user), 'utf8');
    assert.equal(/bay-key-file/.test(src), false, `${user} does not import the writer`);
  }
  assert.match(readFileSync(join(HERE, '../../cli/bay-key-run.ts'), 'utf8'), /bay-key-file/);
});
