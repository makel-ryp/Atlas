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
import { KEY_IN_ENVIRONMENT_LINE } from '../../cli/bay-key-read.js';
import ts from 'typescript';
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

// ---- the pins on every file the bay program and sim:scores load outside sim/collector/src, and on the one writer (review 6, F2-r6 and F3-r6) ----
//
// The cure for F2-r6 (the lead's ruling, item 3): the pin that guards what the bay program may send with (round3 A13) reads sim/collector/src and sim/core/src. The key reader
// lives outside them (sim/cli/bay-key-read.ts), as does sim:scores. So this test reads, with the compiler as A13 does and with A13's own list of what can send (http, https,
// http2, net, tls, dgram, child_process, worker_threads, and a way to run text: eval, new Function, import( ), every file those two programs can load outside the two
// folders A13 reads, and the files of the set-up command, each against its exact list of imports. A file the programs come to load that is on no list is a failure, so a
// new file cannot slip in under no pin. The reader may not re-export or import anything that sends, and sim:scores may use only the global fetch (its own pin, R12, reads it).
const SIM_DIR = join(HERE, '../..');
const SENDERS = /^(node:)?(http|https|http2|net|tls|dgram|child_process|worker_threads)$/;

interface FileFacts {
  /** Every module a file imports, re-exports or requires, as written; a computed one is `<computed>`. */
  specifiers: string[];
  wholeModule: boolean;
  /** Ways to run text as code. */
  runsText: string[];
}

function factsOfFile(src: string): FileFacts {
  const sf = ts.createSourceFile('file.ts', src, ts.ScriptTarget.Latest, true);
  const out: FileFacts = { specifiers: [], wholeModule: false, runsText: [] };
  const walk = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n)) {
      out.specifiers.push((n.moduleSpecifier as ts.StringLiteral).text);
      if (n.importClause?.namedBindings !== undefined && ts.isNamespaceImport(n.importClause.namedBindings)) out.wholeModule = true;
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier !== undefined) {
      out.specifiers.push((n.moduleSpecifier as ts.StringLiteral).text);
      if (n.exportClause === undefined || ts.isNamespaceExport(n.exportClause)) out.wholeModule = true;
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) {
      out.specifiers.push(ts.isStringLiteralLike(n.moduleReference.expression) ? n.moduleReference.expression.text : '<computed>');
      out.wholeModule = true;
    } else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) {
      const a = n.arguments[0];
      out.specifiers.push(a !== undefined && ts.isStringLiteralLike(a) ? a.text : '<computed>');
      out.runsText.push(n.expression.kind === ts.SyntaxKind.ImportKeyword ? 'import(' : 'require(');
    } else if (ts.isIdentifier(n) && n.text === 'eval' && !ts.isPropertyAccessExpression(n.parent)) {
      out.runsText.push('eval');
    } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'Function') {
      out.runsText.push('new Function');
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

/** What is wrong with one file against its exact list of imports (and, unless `mayStart`, a file that imports a sender or runs text). Empty when nothing. */
function importViolations(name: string, src: string, expected: readonly string[], mayStart: readonly string[] = []): string[] {
  const f = factsOfFile(src);
  const bad: string[] = [];
  if (JSON.stringify(f.specifiers) !== JSON.stringify(expected)) bad.push(`${name} has other imports than it had: ${f.specifiers.join(' | ') || 'none'}`);
  for (const x of f.specifiers) if (SENDERS.test(x) && !mayStart.includes(x)) bad.push(`${name} imports a module that can send: ${x}`);
  if (f.wholeModule) bad.push(`${name} takes a whole module (import * as, export *, require)`);
  for (const w of f.runsText) bad.push(`${name} uses a way to run text or load code: ${w}`);
  return bad;
}

const CLI = (n: string): string => readFileSync(join(SIM_DIR, 'cli', n), 'utf8');
const PINNED_FILES: Record<string, { imports: string[]; mayStart?: string[] }> = {
  // read by the bay program and by sim:scores
  'bay-key-read.ts': { imports: ['node:fs', 'node:path', '../collector/src/outbox.js'] },
  'scores.ts': { imports: ['node:fs', 'node:url', '../collector/src/collector.js', '../cli/bay-key-read.js', '../core/src/index.js'] },
  // the set-up command: loaded by neither program (the writer's second './bay-key-read.js' is its re-export line)
  'bay-key-file.ts': { imports: ['node:crypto', 'node:fs', 'node:path', 'node:child_process', './bay-key-read.js', './bay-key-read.js'], mayStart: ['node:child_process'] },
  'bay-key-run.ts': { imports: ['./bay-key-file.js'] },
  'bay-key.ts': { imports: ['./bay-key-run.js'] },
};

/** The files a program loads: its own, and every relative import, followed. Paths are relative to sim/ with /. */
function loadedBy(entry: string): string[] {
  const seen = new Set<string>();
  const visit = (rel: string): void => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const src = readFileSync(join(SIM_DIR, rel), 'utf8');
    for (const x of factsOfFile(src).specifiers) {
      if (!x.startsWith('.')) continue;
      const target = join(dirname(rel), x.replace(/\.js$/, '.ts')).split('\\').join('/');
      visit(target);
    }
  };
  visit(entry);
  return [...seen].sort();
}

test('K11. every file the bay program and sim:scores load outside sim/collector/src and sim/core/src is pinned: the reader imports exactly what it did, no sender, no re-export of one, no way to run text; the set-up command\'s files are pinned too, and the writer is a separate file only the set-up command uses', () => {
  for (const [name, want] of Object.entries(PINNED_FILES)) {
    assert.deepEqual(importViolations(`cli/${name}`, CLI(name), want.imports, want.mayStart), [], `cli/${name}`);
  }
  // the files the two programs load: nothing outside the two pinned folders and the five files above
  for (const entry of ['collector/src/program.ts', 'cli/scores.ts']) {
    const loaded = loadedBy(entry);
    assert.ok(loaded.includes('cli/bay-key-read.ts'), `${entry} loads the reader`);
    for (const f of loaded) {
      const inFolder = f.startsWith('collector/src/') || f.startsWith('core/src/');
      const name = f.startsWith('cli/') ? f.slice(4) : '';
      assert.ok(inFolder || (name in PINNED_FILES), `${entry} loads ${f}, which is under no pin: add it to the pin on purpose, or take the import out`);
      assert.equal(f.startsWith('cli/') && ['bay-key-file.ts', 'bay-key-run.ts', 'bay-key.ts'].includes(name), false, `${entry} loads the writer ${f}`);
    }
  }
  // the reader only reads
  const reader = CLI('bay-key-read.ts');
  assert.match(reader, /import \{ existsSync, readFileSync, statSync \} from 'node:fs';/);
  assert.equal(/\b(writeFile|appendFile|mkdir|rename|unlink|createWriteStream|openSync|child_process|node:net|node:http|fetch|\.write\()/.test(reader), false);
  assert.match(CLI('bay-key-run.ts'), /bay-key-file/);

  // the guard bites: made-up edits (in memory) that each must be found. M11a is review 6's mutation of the reader.
  const fileOf = (n: string, edit: (t: string) => string, want?: readonly string[]): string[] => {
    const before = CLI(n);
    const after = edit(before);
    assert.notEqual(after, before, `the made-up edit of ${n} applies`);
    return importViolations(`cli/${n}`, after, want ?? PINNED_FILES[n]!.imports, PINNED_FILES[n]!.mayStart);
  };
  const isFound = (name: string, found: string[]): void => assert.notDeepEqual(found, [], `the pin does not see: ${name}`);
  isFound('M11a: the reader re-exports node:tls', fileOf('bay-key-read.ts', (t) => t + "\nexport { connect as rv6Connect } from 'node:tls';\n"));
  isFound('the reader imports node:net', fileOf('bay-key-read.ts', (t) => "import { connect } from 'node:net';\n" + t + '\nvoid connect;\n'));
  isFound('the reader imports node:https by a require', fileOf('bay-key-read.ts', (t) => t + "\nconst h = require('node:https');\nvoid h;\n"));
  isFound('the reader has a computed import()', fileOf('bay-key-read.ts', (t) => t + '\nconst m = process.env.X ?? "x";\nvoid import(m);\n'));
  isFound('the reader uses eval', fileOf('bay-key-read.ts', (t) => t + "\neval('1');\n"));
  isFound('the reader imports a new local module', fileOf('bay-key-read.ts', (t) => "import { x } from './other.js';\n" + t + '\nvoid x;\n'));
  isFound('sim:scores imports node:http', fileOf('scores.ts', (t) => "import { request } from 'node:http';\n" + t + '\nvoid request;\n'));
  isFound('sim:scores re-exports node:dgram', fileOf('scores.ts', (t) => t + "\nexport * from 'node:dgram';\n"));
  isFound('the writer imports node:net', fileOf('bay-key-file.ts', (t) => "import { connect } from 'node:net';\n" + t + '\nvoid connect;\n'));
  isFound('the runner imports node:fs', fileOf('bay-key-run.ts', (t) => "import { writeFileSync } from 'node:fs';\n" + t + '\nvoid writeFileSync;\n'));
  // and nothing is found in what stands
  assert.deepEqual(importViolations('cli/bay-key-read.ts', reader, PINNED_FILES['bay-key-read.ts']!.imports), []);
});

test('K15. the key is written into exactly one file: the set-up command writes only its temporary name and renames it to the key file\'s path, and the key goes nowhere else', () => {
  const src = CLI('bay-key-file.ts');
  const sf = ts.createSourceFile('bay-key-file.ts', src, ts.ScriptTarget.Latest, true);
  const problems = writePinProblems(src);
  assert.deepEqual(problems, [], problems.join('; '));
  // the set-up command's other two files do not touch the file system at all (K11 holds their imports), and no output line holds the key but through its fingerprint
  assert.equal(factsOfFile(CLI('bay-key-run.ts')).specifiers.includes('node:fs'), false);
  const run = ts.createSourceFile('bay-key-run.ts', CLI('bay-key-run.ts'), ts.ScriptTarget.Latest, true);
  const users: string[] = [];
  const walkRun = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === 'key' && !ts.isVariableDeclaration(n.parent)) {
      const call = n.parent;
      users.push(ts.isCallExpression(call) && ts.isIdentifier(call.expression) ? call.expression.text : `<${ts.SyntaxKind[call.kind]}>`);
    }
    ts.forEachChild(n, walkRun);
  };
  walkRun(run);
  assert.deepEqual(users.sort(), ['checkValueOf', 'fingerprintOfKey', 'writeKeyFile'], 'the key text goes to the file writer and to the two hashes, and nowhere else');
  void sf;

  // the guard bites. M2b is review 6's mutation: the key also written to a file in the working folder.
  const mutate = (name: string, from: string, to: string): void => {
    assert.ok(src.includes(from), `the made-up edit applies: ${name}`);
    assert.notDeepEqual(writePinProblems(src.replace(from, to)), [], `the pin does not see: ${name}`);
  };
  mutate('M2b: the key also written to a file in the working folder', 'renameSync(tmp, path);', "renameSync(tmp, path);\n    writeFileSync('rv6-leak.txt', key);");
  mutate('the key also written to a second file beside the first', 'renameSync(tmp, path);', 'renameSync(tmp, path);\n    writeFileSync(`${path}.copy`, key);');
  mutate('a second rename', 'renameSync(tmp, path);', 'renameSync(tmp, path);\n    renameSync(path, `${path}.old`);');
  mutate('the key appended to a log', "import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';", "import { appendFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';");
  mutate('the key handed to a child program', "[file, '/inheritance:r',", "[file, key, '/inheritance:r',");
  // a copy of the key file: with its own import the import list changes too, and the pin sees either alone
  const withCopy = src.replace('unlinkSync, writeFileSync }', 'unlinkSync, writeFileSync, copyFileSync }').replace('renameSync(tmp, path);', 'renameSync(tmp, path);\n    copyFileSync(path, `${path}.bak`);');
  assert.notEqual(withCopy, src);
  assert.notDeepEqual(writePinProblems(withCopy), [], 'the pin does not see: a copy of the key file');
  mutate('a copy of the key file whose import was left out', 'renameSync(tmp, path);', 'renameSync(tmp, path);\n    copyFileSync(path, `${path}.bak`);');
});

/** What is wrong with the set-up command's writer file against the one-file rule. Empty when nothing. */
function writePinProblems(src: string): string[] {
  const sf = ts.createSourceFile('bay-key-file.ts', src, ts.ScriptTarget.Latest, true);
  const bad: string[] = [];
  const fsImport = sf.statements.find((st): st is ts.ImportDeclaration => ts.isImportDeclaration(st) && (st.moduleSpecifier as ts.StringLiteral).text === 'node:fs');
  const names = fsImport?.importClause?.namedBindings !== undefined && ts.isNamedImports(fsImport.importClause.namedBindings) ? fsImport.importClause.namedBindings.elements.map((e) => e.name.text).sort() : [];
  if (JSON.stringify(names) !== JSON.stringify(['existsSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'writeFileSync'])) bad.push(`it imports other file functions than it had: ${names.join(', ')}`);
  const calls = (name: string): ts.CallExpression[] => {
    const found: ts.CallExpression[] = [];
    const walk = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name) found.push(n);
      ts.forEachChild(n, walk);
    };
    walk(sf);
    return found;
  };
  // no other way to put bytes in a file, named by any spelling of the call (also one whose import was left out)
  const otherWrite = /^(copyFile|copyFileSync|cp|cpSync|appendFile|appendFileSync|writeFile|write|writeSync|writev|writevSync|createWriteStream|open|openSync|symlink|symlinkSync|link|linkSync|truncate|truncateSync|rename|ftruncate|ftruncateSync|fsync|fdatasync)$/;
  const walkCalls = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = ts.isIdentifier(n.expression) ? n.expression.text : ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : '';
      if (otherWrite.test(callee)) bad.push(`a call of ${callee}`);
    }
    ts.forEachChild(n, walkCalls);
  };
  walkCalls(sf);
  const writes = calls('writeFileSync');
  if (writes.length !== 2) bad.push(`writeFileSync is called ${writes.length} times, not 2 (the empty file, then the key)`);
  for (const w of writes) if (w.arguments[0]?.getText(sf) !== 'tmp') bad.push(`a write whose file is ${w.arguments[0]?.getText(sf)}, not tmp`);
  const keyWrites = writes.filter((w) => w.arguments.slice(1).some((a) => /\bkey\b/.test(a.getText(sf))));
  if (keyWrites.length !== 1) bad.push(`${keyWrites.length} writes hold the key, not 1`);
  const renames = calls('renameSync');
  if (renames.length !== 1 || renames[0]!.arguments.map((a) => a.getText(sf)).join(',') !== 'tmp,path') bad.push('the one rename is not (tmp, path)');
  // the key text is used in writeKeyFile only in that one write; no other call takes it
  let keyUses = 0;
  const walkKey = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === 'writeKeyFile') {
      const inner = (m: ts.Node): void => {
        if (ts.isIdentifier(m) && m.text === 'key') keyUses++;
        ts.forEachChild(m, inner);
      };
      inner(n);
    }
    ts.forEachChild(n, walkKey);
  };
  walkKey(sf);
  if (keyUses !== 2) bad.push(`the name key is used ${keyUses} times in writeKeyFile, not 2 (its parameter and the one write)`);
  const spawns = calls('spawnSync');
  for (const c of spawns) if (!/^systemTool\('(whoami|icacls)\.exe'\)$/.test(c.arguments[0]?.getText(sf) ?? '')) bad.push('a child program other than whoami or icacls');
  if (/\bkey\b/.test(spawns.map((c) => c.getText(sf)).join('\n'))) bad.push('a child program is handed the key');
  return bad;
}

// ---- round 6, sitting C: every program on the bay PC reads the key only from the key file, and each refuses SIM_BAY_KEY with the same line ----

test('K12. sim:scores refuses SIM_BAY_KEY in the environment with the same line as the bay program, whether or not a key file is there, and sends nothing', async () => {
  const dir = tempDir();
  const file = join(dir, 'bay-key');
  setUp(file);
  const key = readFileSync(file, 'utf8').trim();
  const ENV_KEY = 'ENVKEYENVKEYENVKEYENVKEYENVKEY0123456789';
  const seen: string[] = [];
  const s = await standIn((req, res) => {
    seen.push(String(req.headers.authorization));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ rounds: [], rangeShots: 0, issues: [] }));
  });
  // the bay program's line, and the text both programs share
  const t = io();
  assert.equal(startProgram(hosted(dir, file, { SIM_BAY_KEY: ENV_KEY }), t.io, { timer: manualTimer() }), undefined);
  assert.equal(t.lines.length, 1);
  const bayLine = t.lines[0]!.replace(/^sim collector did not start: /, '');
  assert.equal(bayLine, KEY_IN_ENVIRONMENT_LINE, 'the bay program says the shared line');
  for (const [what, value] of [['a key', ENV_KEY], ['white space only', '   ']] as const) {
    for (const withFile of [true, false]) {
      const out = await runScores({ SIM_HUB_URL: s.url, SIM_BAY: 'bay-4', SIM_BAY_KEY: value, SIM_BAY_KEY_FILE: withFile ? file : join(dir, 'no-such-file') }, []);
      const why = `${what}, file ${withFile}`;
      assert.equal(out.exitCode, 1, why);
      assert.equal(out.stdout, '', why);
      assert.equal(out.stderr, `sim:scores: ${bayLine}`, `${why}: the same line as the bay program`);
      assert.ok(!out.stderr.includes(ENV_KEY) && !out.stderr.includes(key), why);
    }
  }
  assert.deepEqual(seen, [], 'nothing was sent');
  // an empty SIM_BAY_KEY is no setting
  const empty = await runScores({ SIM_HUB_URL: s.url, SIM_BAY: 'bay-4', SIM_BAY_KEY: '', SIM_BAY_KEY_FILE: file }, []);
  assert.equal(empty.exitCode, 0, empty.stderr);
  assert.deepEqual(seen, [`Bearer ${key}`], 'the file\'s key is what sim:scores sends');
  // the bay program's own source carries the same text (it may not import the shared constant: its imports are pinned)
  assert.ok(readFileSync(join(HERE, '../src/program.ts'), 'utf8').includes(KEY_IN_ENVIRONMENT_LINE), 'program.ts says the shared line, word for word');
});

test('K13. no message of either program tells the user to set SIM_BAY_KEY: the only line that names it is the refusal that says to remove it', async () => {
  const dir = tempDir();
  const file = join(dir, 'bay-key');
  const named = (text: string): boolean => /SIM_BAY_KEY(?!_FILE)/.test(text);
  // every refusal and every status line of sim:scores, and the checks both programs share
  const bodyOk = JSON.stringify({ rounds: [], rangeShots: 0, issues: [] });
  const lines: string[] = [];
  for (const status of [401, 403, 404, 503, 302, 418]) {
    const s = await standIn((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 302 ? '' : bodyOk);
    });
    setUp(file);
    lines.push((await runScores({ SIM_HUB_URL: s.url, SIM_BAY: 'bay-4', SIM_BAY_KEY_FILE: file }, [])).stderr);
  }
  lines.push((await runScores({ SIM_HUB_URL: 'http://127.0.0.1:1', SIM_BAY_KEY_FILE: file }, ['bay-4'])).stderr);
  lines.push((await runScores({ SIM_HUB_URL: 'http://127.0.0.1:1', SIM_BAY: 'bay-4', SIM_BAY_KEY_FILE: join(dir, 'none') }, [])).stderr);
  lines.push((await runScores({ SIM_HUB_URL: 'https://hub.example.test' }, [])).stderr);
  lines.push((await runScores({ SIM_HUB_URL: 'http://127.0.0.1:1', SIM_BAY: 'BAY 4', SIM_BAY_KEY_FILE: file }, [])).stderr);
  writeFileSync(file, 'SHORT\n');
  lines.push((await runScores({ SIM_HUB_URL: 'http://127.0.0.1:1', SIM_BAY: 'bay-4', SIM_BAY_KEY_FILE: file }, [])).stderr);
  // the bay program's refusals
  for (const env of [
    { SIM_HUB_URL: 'https://hub.example.test' },
    { SIM_HUB_URL: 'http://127.0.0.1:5077', SIM_BAY: 'bay-4', SIM_BAY_KEY_FILE: join(dir, 'none') },
    { SIM_HUB_URL: 'http://hub.example.test:5077', SIM_BAY: 'bay-4', SIM_BAY_KEY_FILE: file },
    { SIM_HUB_URL: 'http://127.0.0.1:5077', SIM_BAY: 'BAY 4', SIM_BAY_KEY_FILE: file },
  ]) {
    const t = io();
    startProgram({ SIM_GSPRO_FILE: join(dir, 'x.dat'), SIM_COLLECTOR_DATA: join(dir, 'd'), ...env }, t.io, { timer: manualTimer() });
    lines.push(...t.lines);
  }
  for (const l of lines) assert.ok(l.length > 0, 'a refusal is a line');
  for (const l of lines) assert.equal(named(l), false, `a line names SIM_BAY_KEY as a setting: ${l}`);
  // the same in the sources of both programs: the only text that names it is the shared refusal line (and the comments that say it is refused)
  for (const f of ['../src/collector.ts', '../src/program.ts', '../src/main.ts', '../../cli/scores.ts']) {
    const sf = ts.createSourceFile(f, readFileSync(join(HERE, f), 'utf8'), ts.ScriptTarget.Latest, true);
    const walk = (n: ts.Node): void => {
      if (ts.isStringLiteralLike(n) && named(n.text) && n.text !== KEY_IN_ENVIRONMENT_LINE) assert.fail(`${f} holds a text that names SIM_BAY_KEY: ${n.text.slice(0, 90)}`);
      if (ts.isTemplateExpression(n) && named(n.getText(sf))) assert.fail(`${f} holds a template that names SIM_BAY_KEY`);
      ts.forEachChild(n, walk);
    };
    walk(sf);
  }
});
