// Card 13, fix round 2, sitting B2, item 14: the papers (sim/hub/RAILWAY.md, sim/hub/README.md, sim/hub/API.md, sim/collector/README.md) say what the code
// says. Every message the owner will see is taken from the code (by running it, or from the one line that holds it) and must stand word for word in the
// paper that quotes it; every number the papers give is read from the code. The papers are read as text only. Stand-in posts and loopback addresses only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCollector, CollectorError, checkBay, MAX_POST_BYTES, postTimeoutMs, type PostFn } from '../src/collector.js';
import { takeFolderLock } from '../src/folder-lock.js';
import { createHosted, HOSTED_MAX_BODY_BYTES, READ_BACK_PAGE_BYTES, READ_BACK_PAGE_POSTS } from '../../hub/src/hosted.js';
import { DEFAULT_SESSION_LIMITS } from '../../hub/src/hosted-db.js';
import { MAX_BODY_BYTES } from '../../hub/src/server.js';
import { copies, removeTemps, tempDir } from './helpers.js';

after(removeTemps);

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const COLLECTOR = read('../README.md');
const RAILWAY = read('../../hub/RAILWAY.md');
const HUB = read('../../hub/README.md');
const API = read('../../hub/API.md');
const MAIN = read('../../hub/src/main.ts');
const KEY = 'TESTKEYTESTKEYTESTKEYTESTKEYTESTKEYTESTKEY';
const A = 'http://127.0.0.1:5101';
const B = 'http://127.0.0.1:5102';
const okPost: PostFn = async (_u, body) => ({ status: 200, body: { added: (JSON.parse(body) as { records: unknown[] }).records.length, revised: 0, unchanged: 0, conflicts: 0 } });
/** The text of a paper with its line breaks made spaces and its runs of spaces made one, so a message that a paper wraps over two lines still matches. */
const flat = (s: string): string => s.replace(/\s+/g, ' ');

/** The message a start is refused with for a folder written by hand, found by running the start. */
function startRefusal(sent: Record<string, unknown>, to: string, keyed: boolean): string {
  const dir = tempDir();
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const rec = copies[2]!.records[0]!;
  writeFileSync(join(data, 'outbox.jsonl'), JSON.stringify({ record: rec }) + '\n');
  writeFileSync(join(data, 'sent.json'), JSON.stringify(sent));
  const c = createCollector({ gsproFile: join(dir, 'currentRound.dat'), dataDir: data, hubUrl: to, ...(keyed ? { bay: 'bay-4', bayKey: KEY } : {}), post: okPost, timer: { setInterval: () => ({}) as ReturnType<typeof setInterval>, clearInterval: () => undefined } });
  try {
    c.start();
  } catch (e) {
    assert.ok(e instanceof CollectorError, 'papers.test.ts line 42');
    return e.message;
  }
  throw new Error('the start was not refused');
}

test('P1. both start refusals of a data folder stand word for word in the collector README and in RAILWAY.md, as the code prints them', () => {
  const other = startRefusal({ cursor: 1, sent: 1, refused: 0, stream: 'abcdefgh12345678', ack: 1, covers: 0, to: A, bay: 'bay-4' }, B, true);
  const notTied = startRefusal({ cursor: 1, sent: 1, refused: 0 }, A, true);
  assert.match(other, /already sent shots to another server address or another bay/);
  assert.match(notTied, /before it recorded where it sends to/);
  for (const [name, paper] of [['collector README', flat(COLLECTOR)], ['RAILWAY.md', flat(RAILWAY)]] as const) {
    assert.ok(paper.includes(other), `${name} holds the first refusal word for word`);
    assert.ok(paper.includes(notTied), `${name} holds the second refusal word for word`);
  }
  // and it is what the program prints after its own prefix
  assert.ok(flat(RAILWAY).includes('`sim collector did not start: `'), 'papers.test.ts line 58');
});

test('P2. the key message, the takeover messages and the status words the papers name are the code\'s', () => {
  let keyMessage = '';
  try {
    checkBay('bay-4', 'SHORT');
  } catch (e) {
    keyMessage = (e as Error).message;
  }
  assert.ok(keyMessage.includes('16 to 128 characters'), 'papers.test.ts line 68');
  assert.ok(flat(COLLECTOR).includes(keyMessage), 'the README holds the key message word for word');
  // the takeover file: an empty one beside a lock of a process that is gone
  const dir = tempDir();
  mkdirSync(dir, { recursive: true });
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  assert.ok(dead !== undefined && dead > 0, 'a process that has ended');
  writeFileSync(join(dir, 'collector.lock'), `${dead} ${'a'.repeat(24)}\n`);
  writeFileSync(join(dir, 'collector.lock.takeover'), '');
  let said = '';
  try {
    takeFolderLock(dir, () => undefined);
  } catch (e) {
    said = (e as Error).message;
  }
  for (const part of ['collector.lock.takeover is empty, cannot be read, or is not text this program wrote', 'move that file out of the data folder and start again']) {
    assert.ok(said.includes(part), `the code says: ${part}`);
    assert.ok(flat(COLLECTOR).includes(part), `the README says: ${part}`);
  }
  assert.ok(flat(COLLECTOR).includes('collector.lock.takeover was left by a copy that was killed while it replaced a lock'), 'papers.test.ts line 87');
  for (const word of ['key-refused', 'wrong-bay', 'folder-refused']) {
    assert.ok(RAILWAY.includes(`- \`${word}\`:`), `RAILWAY.md explains ${word}`);
    assert.ok(COLLECTOR.includes(`| \`${word}\` |`), `the README table has ${word}`);
  }
});

test('P3. the two refused starts of main.ts stand word for word in RAILWAY.md, the hub README, and are the lines main.ts prints', () => {
  const lines = [...MAIN.matchAll(/console\.error\('([^']*)'\)/g)].map((m) => m[1]!);
  const empty = lines.find((l) => l.startsWith('SIM_HUB_DATABASE_URL is set but empty'));
  const noVar = lines.find((l) => l.startsWith('PORT is set but SIM_HUB_DATABASE_URL is not'));
  assert.ok(empty !== undefined && noVar !== undefined, 'both lines are in main.ts');
  for (const [name, paper] of [['RAILWAY.md', flat(RAILWAY)], ['the hub README', flat(HUB)]] as const) {
    assert.ok(paper.includes(empty), `${name} holds the empty-variable line`);
    assert.ok(paper.includes(noVar), `${name} holds the missing-variable line`);
  }
  assert.ok(flat(RAILWAY).includes('sim hub listening on http://127.0.0.1:5077 (this PC only, no sign-in)'), 'papers.test.ts line 103');
  assert.ok(MAIN.includes('`sim hub listening on http://${a.host}:${a.port} (this PC only, no sign-in)`'), 'main.ts prints that line for the hub of one PC');
});

test('P4. the numbers in the papers are the code\'s: the 1 MiB cut, the 200 records, the hosted limit, the hub limit, the health look and the timeouts', () => {
  assert.equal(MAX_POST_BYTES, 1048576);
  assert.ok(flat(COLLECTOR).includes('at most 200 records and at most 1 MiB (1,048,576 bytes) of body'), 'papers.test.ts line 109');
  assert.match(readFileSync(new URL('../src/collector.ts', import.meta.url), 'utf8'), /const BATCH_RECORDS = 200;/);
  assert.equal(HOSTED_MAX_BODY_BYTES, 16777216);
  assert.ok(flat(API).includes('16 MiB (16,777,216 bytes)'), 'papers.test.ts line 112');
  assert.ok(flat(HUB).includes('at most 16 MiB'), 'papers.test.ts line 113');
  assert.equal(MAX_BODY_BYTES, 32 * 1024 * 1024, 'the hub of one PC keeps its 32 MB');
  const hosted = createHosted({ databaseUrl: 'postgres://u:p@127.0.0.1:1/x', port: 0 });
  const l = hosted.limits();
  assert.equal(l.healthEveryMs, 3000);
  assert.equal(l.maxKeyLookups, 4);
  assert.equal(l.headersTimeoutMs, 10_000);
  assert.equal(l.requestTimeoutMs, 60_000);
  assert.equal(l.keepAliveTimeoutMs, 5000);
  assert.ok(flat(API).includes('10 seconds for a request\'s headers, 60 seconds for a whole request, 5 seconds for an idle connection'), 'papers.test.ts line 122');
  assert.ok(flat(HUB).includes('10 s for headers, 60 s for a whole request and 5 s for an idle connection'), 'papers.test.ts line 123');
  assert.deepEqual(hosted.lanes(), { main: 4, small: 2 });
  assert.ok(flat(HUB).includes('takes one of 4 slots of the main lane') && flat(HUB).includes('one of 2 slots of a small lane'), 'papers.test.ts line 124');
  assert.ok(flat(API).includes('every 3 seconds'), 'papers.test.ts line 125');
  assert.ok(flat(RAILWAY).includes('every 3 seconds'), 'papers.test.ts line 126');
});

test('P5. RAILWAY.md: the four sentences of finding 14 are right, every "step N" names a step that is there, and step 8 holds what the owner needs', () => {
  assert.equal(RAILWAY.includes('and so does the key command (step 8)'), false, 'the key command is not step 8');
  assert.ok(RAILWAY.includes('and so does the key command (step 7)'), 'the key command is step 7');
  assert.equal(RAILWAY.includes('`pg` and `tsx` are all it installs'), false, 'not "all it installs"');
  assert.ok(flat(RAILWAY).includes('plain `npm ci` in that folder also installs `typescript`'), 'a plain npm ci also installs typescript');
  assert.equal(RAILWAY.includes('would answer for the wrong thing'), false, 'the health check sentence');
  assert.equal(RAILWAY.includes('to where the bay PC will read it'), false, 'a place for the key is named');
  assert.ok(flat(RAILWAY).includes('The bay PC makes its own key and keeps it in one file'), 'the place for the key (round 6: the bay PC makes it and keeps it in one file)');
  const headings = new Set([...RAILWAY.matchAll(/^## (\d+)\./gm)].map((m) => m[1]!));
  for (const m of RAILWAY.matchAll(/\bsteps? (\d+)/g)) assert.ok(headings.has(m[1]!), `step ${m[1]} exists`);
  assert.ok(flat(RAILWAY).includes('leave it empty. The repository\'s root has a settings file for another service'), 'papers.test.ts line 139');
  const step8 = RAILWAY.slice(RAILWAY.indexOf('## 8.'), RAILWAY.indexOf('## 9.'));
  for (const need of ['npm ci', 'A new, empty data folder', 'setx SIM_HUB_URL', 'setx SIM_BAY ', 'setx SIM_COLLECTOR_DATA', 'open a new Command Prompt', 'npm run sim:collector', 'npm run sim:scores', 'The cost of that, plainly', 'any\nprogram that user runs can read it', 'is **not copied to the server** and stays on that hub', 'withdrawn (step 7)']) {
    assert.ok(step8.includes(need) || flat(step8).includes(flat(need)), `step 8 says: ${need}`);
  }
  // the root scripts the page names exist
  const scripts = (JSON.parse(read('../../../package.json')) as { scripts: Record<string, string> }).scripts;
  for (const name of ['sim:collector', 'sim:scores']) assert.ok(scripts[name], `${name} is a root script`);
  assert.ok(flat(COLLECTOR).includes('npm run sim:scores'), 'papers.test.ts line 147');
  assert.ok(COLLECTOR.includes('## Reading the scores'), 'papers.test.ts line 148');
});

test('P6. the papers name no real address and no machine path: only placeholders, this PC\'s own addresses and the settings', () => {
  for (const [name, paper] of [['collector README', COLLECTOR], ['RAILWAY.md', RAILWAY], ['hub README', HUB], ['API.md', API]] as const) {
    for (const m of paper.matchAll(/https?:\/\/([^\s`)<>/:"']*)/g)) {
      const host = m[1]!;
      assert.ok(host === '127.0.0.1' || host === 'localhost' || host === '' || host === '\\', `${name}: an address that is not this PC's: ${m[0]}`);
    }
    assert.equal(/[A-Za-z]:\\/.test(paper), false, `${name}: no drive-letter path`);
    assert.equal(/\bTESTKEY|(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{40,}/.test(paper), false, `${name}: no key-like text`);
  }
});

test('P7. round 3: the post time limit, the two lanes, the sentence on extra fields, the health check first look, the key that begins with a letter or a digit, and the bay PC steps are in the papers as the code has them', () => {
  // the post's time limit, as the code computes it
  assert.equal(postTimeoutMs(MAX_POST_BYTES), 26_000);
  assert.equal(postTimeoutMs(1_000), 10_000);
  assert.equal(postTimeoutMs(1_000_000_000), 55_000);
  for (const [name, paper] of [['collector README', flat(COLLECTOR)], ['RAILWAY.md', flat(RAILWAY)]] as const) {
    assert.ok(paper.includes('10 seconds plus 1 second for every'), `${name}: the time limit's rule`);
    assert.ok(paper.includes('55 seconds'), `${name}: the ceiling`);
    assert.ok(paper.includes('26 seconds'), `${name}: a post of 1 MiB`);
    assert.ok(paper.includes('server=down'), `${name}: what the program shows`);
    assert.ok(paper.includes('refusing-408'), `${name}: and when the server ends a slow body`);
  }
  // the lanes, A6's sentence, and that nothing limits connections but the platform
  const extra = "whoever holds a bay's key can store any JSON inside a record, up to the post limit, as often as it posts; it is kept, and it is never given to a reader";
  for (const [name, paper] of [['API.md', flat(API)], ['hub README', flat(HUB)]] as const) {
    assert.ok(paper.toLowerCase().includes(extra.toLowerCase()), `${name}: the sentence on extra fields`);
    assert.ok(paper.includes('Nothing limits the number of connections, or the requests of one address, but the platform'), `${name}: no limit on connections`);
    assert.ok(paper.includes('made a moment ago') && paper.includes('up to 5 seconds'), `${name}: the new key's first seconds`);
  }
  assert.ok(flat(RAILWAY).includes('A new key may be answered `busy` for a few seconds'), 'RAILWAY.md: the new key may be busy');
  // B8 and B6
  assert.ok(flat(RAILWAY).includes('from your own computer, where you are signed in as yourself: never from the bay PC'));
  assert.ok(flat(RAILWAY).includes('`node -v`'));
  assert.ok(flat(RAILWAY).includes('git clone'));
  assert.ok(flat(RAILWAY).includes('After the PC restarts, start the program again by hand'));
  assert.ok(flat(RAILWAY).includes('sim collector: the copy that held this data folder (process <n>) is gone; its lock was replaced'));
  // the line the paper quotes is the one the code prints
  const lock = readFileSync(new URL('../src/folder-lock.ts', import.meta.url), 'utf8');
  assert.ok(lock.includes('sim collector: the copy that held this data folder (process ${holder}) is gone; its lock was replaced'));
  // the race of two starters, as the README says it
  assert.ok(flat(COLLECTOR).includes('exactly one takes the folder'));
  assert.ok(flat(COLLECTOR).includes('looked at for 2 seconds before it is called abandoned'));
  // no paper still says the old cut or the old limit
  for (const [name, paper] of [['collector README', flat(COLLECTOR)], ['RAILWAY.md', flat(RAILWAY)], ['hub README', flat(HUB)], ['API.md', flat(API)]] as const) {
    assert.equal(paper.includes('8 MiB (8,388,608') || paper.includes('between 8 and 16 MiB') || paper.includes('past 8 MiB'), false, `${name}: no old 8 MiB cut`);
    assert.equal(paper.includes('gives up on it after 10 seconds'), false, `${name}: no old 10-second limit for every post`);
  }
});

// ---- the third review's papers (B1-r3, B3-r3, B5-r3, A3-r3): each in a test of its own ----

test('P8. B1-r3: the uplink a post up to the cut needs is worked out from the code (every body size from 1 byte to the cut) and the papers give it with a margin', () => {
  assert.equal(postTimeoutMs(MAX_POST_BYTES), 26_000);
  assert.equal(postTimeoutMs(MAX_POST_BYTES - 1), 25_000, 'a body just under the cut has 25 seconds, the whole 64 KiB counted');
  let worstBitsPerSecond = 0;
  let worstBytes = 0;
  for (let b = 1; b <= MAX_POST_BYTES; b++) {
    const need = (b * 8) / (postTimeoutMs(b) / 1000);
    if (need > worstBitsPerSecond) {
      worstBitsPerSecond = need;
      worstBytes = b;
    }
  }
  assert.ok(worstBitsPerSecond > 335_000 && worstBitsPerSecond < 336_000, `the worst body up to the cut (${worstBytes} bytes) needs ${worstBitsPerSecond} bit/s for the body alone`);
  const given = 360_000;
  assert.ok(given >= worstBitsPerSecond * 1.05 && given <= worstBitsPerSecond * 1.15, 'the figure in the papers is the worst need with a margin of 5 to 15 percent for headers, the connection and the answer');
  for (const [name, paper] of [['collector README', flat(COLLECTOR)], ['RAILWAY.md', flat(RAILWAY)]] as const) {
    assert.ok(paper.includes('about 0.36 Mbit/s'), `${name}: the figure with its margin`);
    assert.equal(/about 0\.3[0-5] Mbit\/s/.test(paper), false, `${name}: not the old figure, which was below what a post just under the cut needs`);
    assert.ok(paper.includes('0.336 Mbit/s'), `${name}: the worst need of the body alone`);
  }
});

test('P9. B3-r3: the papers say only that the set-up command makes keys that begin with a letter or a digit, so they are plain to type; no reason about setx and no instruction to withdraw a key', () => {
  assert.ok(flat(RAILWAY).includes('the set-up command makes keys that begin with a letter or a digit, so they are plain to type'));
  assert.ok(flat(API).includes('begins with a letter or a digit'));
  for (const [name, paper] of [['RAILWAY.md', flat(RAILWAY)], ['API.md', flat(API)], ['hub README', flat(HUB)], ['collector README', flat(COLLECTOR)]] as const) {
    assert.equal(/take a word that begins with/i.test(paper), false, `${name}: no reason about Windows commands taking a word that begins with a dash`);
    assert.equal(paper.includes('withdraw it and make another'), false, `${name}: no instruction to withdraw a key that begins with - or _`);
    assert.equal(/never begins with `-`/.test(paper), false, `${name}: no claim that a key never begins with - or _`);
  }
});

test('P10. B5-r3: the program may show down or refusing-408; the time limit runs from the call; the server prints its first line before its first look at the database', () => {
  const HOSTED = read('../../hub/src/hosted.ts');
  // the order in the code
  const firstLine = HOSTED.indexOf("log('hosted: listening, waiting for the writer lock')");
  const firstLook = HOSTED.indexOf('await Promise.all([lookAtDatabase(), readLive()])');
  assert.ok(firstLine > 0 && firstLook > firstLine, "the server's first line is printed before its first look at the database");
  assert.ok(MAIN.includes('sim hub (hosted) listening on port ${a.port}'), 'the line the papers name after the first look');
  for (const [name, paper] of [['RAILWAY.md', flat(RAILWAY)], ['API.md', flat(API)]] as const) {
    assert.ok(paper.includes('once before it prints `sim hub (hosted) listening on port <n>` (its first line, `hosted: listening, waiting for the writer lock`, comes before that look'), `${name}: the first look, as the code orders it`);
    assert.equal(paper.includes('once before the server reports that it listens'), false, `${name}: the old sentence`);
    assert.equal(paper.includes('once before it starts to listen'), false, `${name}: and the older one`);
  }
  for (const [name, paper] of [['collector README', flat(COLLECTOR)], ['RAILWAY.md', flat(RAILWAY)]] as const) {
    assert.equal(paper.includes('(the program shows `server=refusing-408`)'), false, `${name}: not always refusing-408`);
    assert.equal(paper.includes('which the program shows as `server=refusing-408`'), false, `${name}: not always refusing-408`);
    assert.ok(/shows(?: as)? `down` or `(?:server=)?refusing-408`/.test(paper), `${name}: down or refusing-408`);
  }
  // the time limit runs from the call of fetch
  const fromTheCall = 'from the call that sends it to the end of the answer, so the time also covers making the connection and, on `https`, the handshake';
  assert.equal(flat(COLLECTOR).includes('from the first byte sent'), false, 'collector README: the limit does not run from the first byte');
  assert.ok(flat(COLLECTOR).includes(fromTheCall), 'collector README: from the call');
  assert.ok(flat(RAILWAY).includes(fromTheCall), 'RAILWAY.md: from the call');
  assert.equal(read('../src/collector.ts').includes('from the first byte sent'), false, 'collector.ts: the comment on the limit');
  assert.ok(read('../src/collector.ts').includes('signal: AbortSignal.timeout(postTimeoutMs(Buffer.byteLength(body)))'), 'the limit is set in the call of fetch');
});

test('P11. A3-r3: the paper says a refused request that asked Connection: close is closed by the server when its body has ended or when the 2 seconds are over, and the code has the 2 seconds', () => {
  assert.ok(flat(API).includes('A request that asked `Connection: close` is closed by the server when its body has ended, or when the 2 seconds are over'));
  assert.ok(read('../../hub/src/hosted.ts').includes('setTimeout(() => socket.destroy(), 2000)'));
});

test('P12. round 6: the papers give the new key route, the readiness check, the Postgres floor and the two-copies step, and the old advice is gone', () => {
  const R = flat(RAILWAY);
  // the old route is gone
  assert.equal(/setx SIM_BAY_KEY (?!"")/.test(RAILWAY), false, 'no setx line that sets a key');
  for (const old of ['The simplest way for the key to reach the bay PC', 'railway logout', 'railway whoami', 'sign the tool out', 'private window']) assert.equal(R.includes(old), false, `RAILWAY.md no longer says: ${old}`);
  // the new route, in the order the owner follows it
  const order = ['npm run sim:bay-key', 'Carry the FULL fingerprint', 'Compare all 64 characters', 'npm run keys -- add <bay> <fingerprint>', 'Check the check value', 'Start the bay program (step 8), then run the readiness check'];
  let at = -1;
  for (const part of order) {
    const i = R.indexOf(part, at + 1);
    assert.ok(i > at, `RAILWAY.md step 7 says, in order: ${part}`);
    at = i;
  }
  for (const need of ['by zip download only', 'never from the bay PC', 'A wrong enrolment is undone by `withdraw`', 'Replacing a key', 'only then', 'npm run check -- https://', 'writer ready: a test shot was committed and read back', 'zz-check', 'one small row per check', 'is not a credential', '32 bits of a one-way hash of a 256-bit random key']) {
    assert.ok(R.includes(need) || R.toLowerCase().includes(need.toLowerCase()), `RAILWAY.md says: ${need}`);
  }
  assert.ok(RAILWAY.includes('## 10. After every redeploy'));
  assert.ok(flat(HUB).includes('is not a credential'));
  // the Postgres floor: in step 1 and in the hub README, and the line is the code's
  const step1 = flat(RAILWAY.slice(RAILWAY.indexOf('## 1.'), RAILWAY.indexOf('## 2.')));
  const line = 'hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later';
  assert.ok(step1.includes('Postgres 14 or later') && step1.includes(line), 'step 1 names the floor and the line the deploy log shows');
  assert.ok(flat(HUB).includes('Postgres 14 or later') && flat(HUB).includes(line));
  assert.ok(flat(API).includes(line));
  assert.ok(read('../../hub/src/hosted.ts').includes('hosted: the database refused the session setting ${e.setting}; this server needs Postgres 14 or later'));
  // the scripts the papers name exist
  const root = (JSON.parse(read('../../../package.json')) as { scripts: Record<string, string> }).scripts;
  const sim = (JSON.parse(read('../../package.json')) as { scripts: Record<string, string> }).scripts;
  assert.ok(root['sim:bay-key'], 'sim:bay-key is a root script');
  assert.ok(sim.keys && sim.check, 'keys and check are scripts of sim/');
  // two copies: one step, in the collector README, the hub README and RAILWAY.md; the old advice is gone
  const C = flat(COLLECTOR);
  assert.ok(C.includes('### Two copies ran on one GSPro file'));
  assert.ok(C.includes('Stop both copies') && C.includes('Keep both data folders') && C.includes('Choose exactly one copy') && C.includes('with no new stream'));
  assert.ok(C.includes('A new, empty data folder is only for a folder the server refuses at start') && C.includes('is a takeover'));
  assert.equal(C.includes('and do the step for each folder'), false, 'the old advice for two copies is gone');
  assert.equal(C.includes('do the step in [If something went wrong](#if-something-went-wrong) for both data folders'), false);
  assert.ok(flat(HUB).includes('stop both, keep both data folders, choose exactly one') && flat(HUB).includes('is a takeover'));
  assert.ok(R.includes('choose exactly one copy') && R.includes('do not start with an empty folder yet'));
  // the line the program prints when the server refuses a folder no longer says to start with an empty one
  const program = read('../src/program.ts');
  assert.equal(/start again with an empty one/.test(program), false);
  assert.ok(program.includes('keep both folders and choose one'));
});

test('P13. round 6, sitting C: the papers say the let-go time for an idle, an idle-in-transaction and an active session, the ping\'s 5 s, what /healthz shows, the refused-floor loop and its cure, what a folder with nothing to send shows, and how a replaced key is seen accepted', () => {
  const d = createHosted({ databaseUrl: 'postgres://unused' }).deadlines();
  const HUBF = flat(HUB);
  const APIF = flat(API);
  const RF = flat(RAILWAY);
  // F7: one number names the slow-but-healthy limit: the ping's deadline is the post's
  assert.equal(d.pingDeadlineMs, d.postDeadlineMs, 'the code: the ping is not shorter than the post');
  assert.equal(d.postDeadlineMs, 5000);
  assert.ok(APIF.includes("| the idle writer's ping (every 3 s) | 5 s |"), 'API.md: the ping row says 5 s');
  assert.ok(HUBF.includes('(`select 1`, 5 seconds to answer, only when no post is in flight'), 'the hub README: the ping has 5 seconds');
  assert.ok(RF.includes("the idle writer's ping 5 s"), 'RAILWAY.md: the ping has 5 s');
  assert.equal(/ping 2 s|2 seconds to answer/.test(RF + HUBF + APIF), false, 'no paper still says the ping has 2 s');
  for (const [name, paper] of [['RAILWAY.md', RF], ['the hub README', HUBF]] as const) {
    assert.ok(paper.includes('a post that takes more than 5 seconds') || paper.includes('a commit that takes more than 5 seconds'), `${name}: the named limit is one number`);
    assert.ok(paper.includes('or an idle ping'), `${name}: the same 5 seconds is the ping's`);
  }
  // F1: the let-go time holds for idle, idle-in-transaction and active sessions, with the settings that give it
  for (const [name, paper] of [['RAILWAY.md', RF], ['the hub README', HUBF], ['API.md', APIF]] as const) {
    assert.ok(paper.includes('tcp_user_timeout'), `${name} names tcp_user_timeout`);
    assert.ok(paper.includes('an idle, an idle-in-transaction and an active session'), `${name}: the time holds for all three`);
    assert.ok(/within\s(\*\*)?20 seconds/.test(paper), `${name} says 20 seconds`);
  }
  assert.ok(HUBF.includes('`tcp_user_timeout` 12 s'), 'the hub README gives the value (round 7 C: 12 s, moved from 15 s)');
  assert.ok(APIF.includes('`tcp_user_timeout` 12000 (ms)'), 'API.md gives the value (round 7 C: 12000, moved from 15000)');
  assert.ok(RF.includes('`tcp_user_timeout` 12 s'), 'RAILWAY.md gives the value (round 7 C: 12 s, moved from 15 s)');
  assert.ok(HUBF.includes('Linux') && HUBF.includes('reads it back as 0'), 'the hub README says what a Windows database does with it');
  // F4: /healthz, as the code answers
  assert.ok(APIF.includes('`503 { "error": "ending" }`') && APIF.includes('`503 { "error": "starting" }`'));
  assert.ok(APIF.includes("until the writer session's settings have been taken once"));
  assert.ok(RF.includes("until the writer session's settings have been taken once") && RF.includes('while the server is ending'));
  assert.ok(HUBF.includes("until the writer session's settings have been taken once"));
  const hosted = read('../../hub/src/hosted.ts');
  assert.ok(hosted.includes("'ending'") && hosted.includes("'starting'") && hosted.includes('settingsTaken'));
  // the refused-floor loop, as the deploy log shows it, and its cure
  const step1 = RAILWAY.slice(RAILWAY.indexOf('## 1.'), RAILWAY.indexOf('## 2.'));
  const refusal = 'hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later';
  const block = /```\n([^`]*)```/.exec(step1)?.[1] ?? '';
  assert.equal(block.split('\n').filter((l) => l === refusal).length, 2, 'step 1 shows the log block with the refusal line at two starts in a row');
  assert.ok(block.includes('hosted: listening, waiting for the writer lock') && block.includes('sim hub (hosted) listening on port <n>'), 'the block has the lines the log shows at each start');
  assert.ok(flat(step1).includes('Restart policy: Always') && flat(step1).includes('not a redeploy'), 'step 1 says why it repeats and that a redeploy is not the cure');
  assert.ok(flat(step1).includes('a database of Postgres 14 or later'));
  // F8: a folder with nothing to send
  const C = flat(COLLECTOR);
  for (const [name, paper] of [['the collector README', C], ['RAILWAY.md', RF]] as const) {
    assert.ok(paper.includes('a folder with nothing to send stays `unknown` until a shot is played'), `${name}: what a folder with nothing to send shows`);
    assert.ok(paper.includes('a wrong choice is refused at its next post'), `${name}: a wrong choice is refused at its next post`);
  }
  // F9: a replaced key is seen accepted by a keyed read on the bay PC
  const replacing = RF.slice(RF.indexOf('**Replacing a key**'), RF.indexOf('**The readiness check.**'));
  assert.ok(replacing.length > 200, 'the paragraph was found');
  assert.ok(replacing.includes('keyed read') && replacing.includes('`npm run sim:scores`') && replacing.includes('on that bay PC'));
  assert.ok(replacing.includes("the readiness check uses its own test key") && replacing.includes('`server=up` needs a shot'));
  assert.equal(replacing.includes('so the bay is never without one'), false, 'the untrue claim is gone');
  assert.ok(replacing.includes('the old key then lives only in the running program'), 'what is true once the file is replaced');
});

test('P14. round 6, sitting D: the zip comes from the branch forge-port (and how to tell the copy is right); a fingerprint is enrolled once for good, and the next step is a new key; "25 s by keepalives alone" says which case it is', () => {
  const RF = flat(RAILWAY);
  const HUBF = flat(HUB);
  const APIF = flat(API);
  // item 2: the zip is of the branch that has sim/
  const a = RF.slice(RF.indexOf('**a. Get the bay PC ready.**'), RF.indexOf('**b. Make the key, on the bay PC.**'));
  assert.ok(a.length > 300, 'step 7a was found');
  const sw = a.indexOf('switch the page to the branch `forge-port`');
  assert.ok(sw >= 0, '7a says to switch the page to the branch forge-port');
  assert.ok(a.indexOf('Download ZIP') > sw, 'and does so before Download ZIP');
  assert.ok(a.includes('the default branch has no `sim` folder'), '7a says why');
  assert.ok(a.includes('the unpacked folder has a `sim` folder') && a.includes('the root `package.json` names `sim:bay-key`'), '7a says how to tell the copy is the right one');
  // item 3: a fingerprint is enrolled once for good, in 7d and in the wrong-enrolment paragraph, with the next step
  const d = RF.slice(RF.indexOf('**d. Enrol it, on your own computer.**'), RF.indexOf('**e. Check the check value.**'));
  const wrong = RF.slice(RF.indexOf('**A wrong enrolment is undone by `withdraw`.**'), RF.indexOf('**Replacing a key**'));
  for (const [name, text] of [['step 7d', d], ['the wrong-enrolment paragraph', wrong]] as const) {
    assert.ok(text.length > 200, `${name} was found`);
    assert.ok(text.includes('a fingerprint is enrolled once, for good') || text.includes('A fingerprint is enrolled once, for good'), `${name}: enrolled once for good`);
    assert.ok(text.includes('a withdrawn key counts too'), `${name}: a withdrawn key counts too`);
    assert.ok(text.includes('make a new key on the bay PC with `npm run sim:bay-key`'), `${name}: the next step starts with a new key`);
    assert.ok(text.includes('compare its full fingerprint') && text.includes('`add` that one'), `${name}: compare it, then add it`);
  }
  // the code's own line says the same words (no fingerprint in it)
  const db = read('../../hub/src/hosted-db.ts');
  assert.ok(db.includes('a withdrawn key counts too') && db.includes('make a new key on the bay PC with npm run sim:bay-key'), 'the refusal line in the code');
  // item 7: the keepalives-alone figure says which case it is, in API.md and the hub README
  for (const [name, paper] of [['API.md', APIF], ['the hub README', HUBF]] as const) {
    assert.ok(paper.includes('25 s') || paper.includes('25 seconds'), `${name} still gives the figure`);
    assert.ok(paper.includes('a peer that stops answering altogether on a database where `tcp_user_timeout` does not act'), `${name}: which case the 25 seconds is`);
    // round 7 C (a pin moved to the corrected sentence): for an IDLE session it is not outside the 20 seconds; for a session RECEIVING a statement it is (27 s)
    assert.ok(paper.includes('for an idle session it is not a case outside the 20 seconds'), `${name}: for an idle session it is not outside the 20 seconds`);
    assert.equal(paper.includes('and not a case outside the 20 seconds, because an idle session is ended at 12 s'), false, `${name}: the old sentence, untrue of a session that is receiving, is gone`);
  }
});

test('P15. round 7: the papers give the database\'s own deadline for a running or waiting writer statement, the bound of every case, what was shown where (and what was not), the first-deploy handoff check, and the check that passes only when its key is confirmed withdrawn', () => {
  const RF = flat(RAILWAY);
  const HUBF = flat(HUB);
  const APIF = flat(API);
  const L = DEFAULT_SESSION_LIMITS;
  const sec = (ms: number): number => ms / 1000;
  const code = flat(read('../../hub/src/check-cli.ts'));
  const hosted = flat(read('../../hub/src/hosted.ts'));
  const retry = createHosted({ databaseUrl: 'postgres://unused' }).deadlines().lockRetryMs; // the interval the server really uses (m4 of review 7: it is read, not copied)
  assert.equal(retry, 2000);

  // item 1: the settings, with the values the server really runs with (read from the code's defaults)
  assert.deepEqual([L.statementMs, L.lockMs, L.connectionCheckMs, L.idleSessionMs], [5000, 3000, 2000, 12_000], 'the defaults the papers describe');
  for (const [name, paper] of [['RAILWAY.md', RF], ['the hub README', HUBF]] as const) {
    assert.ok(paper.includes(`\`statement_timeout\` ${sec(L.statementMs)} s`), `${name}: statement_timeout`);
    assert.ok(paper.includes(`\`lock_timeout\` ${sec(L.lockMs)} s`), `${name}: lock_timeout`);
    assert.ok(paper.includes(`\`client_connection_check_interval\` ${sec(L.connectionCheckMs)} s`), `${name}: client_connection_check_interval`);
    assert.ok(paper.includes(`\`idle_session_timeout\` ${sec(L.idleSessionMs)} s`), `${name}: idle_session_timeout is the number the code has`);
  }
  assert.ok(APIF.includes(`\`statement_timeout\` ${L.statementMs} (ms)`) && APIF.includes(`\`lock_timeout\` ${L.lockMs} (ms)`) && APIF.includes(`\`client_connection_check_interval\` ${L.connectionCheckMs} (ms)`) && APIF.includes(`\`idle_session_timeout\` ${L.idleSessionMs} (ms)`), 'API.md gives the values in ms');
  for (const [name, paper] of [['RAILWAY.md', RF], ['the hub README', HUBF], ['API.md', APIF]] as const) {
    assert.equal(/idle_session_timeout` 15(000)?( s| \(ms\))/.test(paper), false, `${name}: no paper still gives idle_session_timeout as 15 s`);
    assert.ok(paper.includes('a statement still running or waiting inside the database'), `${name}: the case the reviewer named`);
    assert.ok(paper.includes('within 20 seconds in every case below, each on a database that holds the limit that case rests on (the longest is 19)'), `${name}: the claim, conditional on the limit each case rests on, with the longest`);
    assert.equal(paper.includes('within 20 seconds in every case below (the longest is 19)'), false, `${name}: the unconditional claim is gone`);
    assert.ok(paper.includes('the case of an answer nobody acknowledges (19 s) rests on `tcp_user_timeout`, which a Linux database holds and a Windows one does not') && paper.includes('has no bound of its own'), `${name}: the 19 s case (round 7 C: was 17 s) is conditional on tcp_user_timeout`);
    // item 2: what was shown where, and what was not
    assert.ok(paper.includes('a Windows database') && paper.includes('tests H11 to H13, H15 and H16'), `${name}: what was shown on this PC's Windows database, and by which tests (H15: lock_timeout alone; H16: the longest case, outside a transaction)`);
    // item 1 (review 7): every writer statement reads or writes a bounded amount; the page bound, its sum, and what the deploy log shows if a page still cannot be read
    assert.equal(READ_BACK_PAGE_POSTS, 200);
    assert.equal(READ_BACK_PAGE_BYTES, 32 * 1024 * 1024);
    assert.ok(paper.includes('Every statement of the writer reads or writes a bounded amount'), `${name}: the rule for the whole family`);
    assert.ok(paper.includes(`at most ${READ_BACK_PAGE_POSTS} posts and at most ${READ_BACK_PAGE_BYTES / 1048576} MiB of posts`) && paper.includes('READ_BACK_PAGE_BYTES'), `${name}: the page bound, in posts and in bytes`);
    assert.ok(paper.includes(`the largest post the server takes is ${HOSTED_MAX_BODY_BYTES / 1048576} MiB`) && paper.includes('a lone post is always read'), `${name}: the lone post`);
    assert.ok(paper.includes('assumed slowest 20 MB/s') && paper.includes('1.7 s'), `${name}: the assumed rate and the time it gives`);
    assert.ok(paper.includes('hosted server is ending: could not read the posts back (57014)') && paper.includes('the same line follows every restart'), `${name}: what the deploy log shows if a page still cannot be read, and that it repeats`);
    assert.ok(paper.includes('What the owner does: look at the database service'), `${name}: what the owner does`);
    assert.equal(paper.includes('as a slow commit does'), false, `${name}: the read-back loop is not likened to a slow commit, which recovers`);
    assert.ok(paper.includes(`every ${sec(retry)} s`) || paper.includes(`every ${sec(retry)} seconds`), `${name}: the second copy's try interval, the one the server runs with`);
    assert.ok(paper.includes('was not run on Linux or on Railway'), `${name}: what was not shown`);
  }
  // the sums, each the settings' arithmetic with the second copy's next try (every 2 s), each counted from where its count starts (round 7 C): 14, 12, 19, 17, 19 and 17 seconds.
  // The keepalive look at which Linux closes a silent, receiving connection under a user timeout: idle 10 s, then every 5 s: 15 s (12 s user timeout falls between the 10 and the 15 look).
  const receivingMs = L.keepaliveIdleS * 1000 + L.keepaliveIntervalS * 1000;
  assert.ok(L.tcpUserTimeoutMs > L.keepaliveIdleS * 1000 && L.tcpUserTimeoutMs <= receivingMs, 'the user timeout falls before the second keepalive look, so the receiving row is idle + interval');
  const sums = [L.idleSessionMs, L.idleInTransactionMs, L.statementMs + L.tcpUserTimeoutMs, L.statementMs + L.idleInTransactionMs, L.statementMs + L.idleSessionMs, receivingMs].map((ms) => sec(ms + retry));
  assert.deepEqual(sums, [14, 12, 19, 17, 19, 17]);
  for (const v of new Set(sums)) assert.ok(APIF.includes(`| ${v} s |`), `API.md's table gives ${v} s`);
  const notHeldMs = (L.keepaliveIdleS + L.keepaliveCount * L.keepaliveIntervalS) * 1000;
  assert.equal(sec(notHeldMs + retry), 27);
  for (const [name, paper] of [['RAILWAY.md', RF], ['the hub README', HUBF], ['API.md', APIF]] as const) {
    // item 1 (round 7 C): the answer nobody acknowledges counts the statement's own time before its first byte; tcp_user_timeout's clock starts only at the first unacknowledged byte
    assert.ok(paper.includes(`${sec(L.statementMs)} + ${sec(L.tcpUserTimeoutMs)} + ${sec(retry)} = ${sec(L.statementMs + L.tcpUserTimeoutMs + retry)} s`), `${name}: the answer row is the statement's time + tcp_user_timeout + the retry`);
    assert.ok(paper.includes("the statement's own time before its first byte"), `${name}: why the statement's time is counted`);
    assert.ok(paper.includes('Each case is counted from where its count starts'), `${name}: the rule for the family`);
    // item 2: the state the database RECEIVING a statement from a writer that vanished mid-send, its bound and where it rests; said to be reasoned, not run
    assert.ok(paper.includes('a statement being received from a writer that vanished mid-send'), `${name}: the receiving state is a row`);
    assert.ok(paper.includes(`${L.keepaliveIdleS} + ${L.keepaliveIntervalS} = ${sec(receivingMs)} s`) && paper.includes(`${sec(receivingMs)} + ${sec(retry)} = ${sec(receivingMs + retry)} s`), `${name}: its sum`);
    assert.ok(paper.includes(`${L.keepaliveIdleS} + ${L.keepaliveCount} x ${L.keepaliveIntervalS} = ${sec(notHeldMs - 0)} s`) && paper.includes(`${sec(notHeldMs)} + ${sec(retry)} = 27 s`), `${name}: where tcp_user_timeout is not held`);
    assert.ok(paper.includes('the claim does not cover that case on a database that does not hold `tcp_user_timeout`'), `${name}: the claim does not cover the not-held case`);
    assert.ok(paper.includes('not idle') && paper.includes('holds a query cancel while it reads a message'), `${name}: why no idle limit and no statement_timeout ends it`);
    assert.ok(paper.includes('reasoned from how Postgres and Linux behave, not from a run'), `${name}: reasoned, not run`);
    assert.equal(paper.includes('and not a case outside the 20 seconds, because an idle session is ended at 12 s'), false, `${name}: the sentence untrue of a receiving session is gone`);
    // item 5: small text
    assert.equal(/\bThe other writer statements\b[^.]*have 10 seconds each/.test(paper) || paper.includes('settings) have 10 seconds each'), false, `${name}: the other writer statements do not "have 10 seconds each" beside the database's 5 s`);
    assert.equal(paper.includes('`idle_session_timeout`, `statement_timeout` and `lock_timeout` need Postgres 14'), false, `${name}: statement_timeout and lock_timeout are older than Postgres 14`);
  }
  assert.ok(HUBF.includes('client deadline of 10 seconds each, and the database cuts any of them at 5 seconds'), 'the hub README: the 10 s is our own client deadline, the database cuts at 5 s');
  assert.ok(RF.includes('`idle_session_timeout` needs Postgres 14 or later and is what sets the floor; `statement_timeout` and `lock_timeout` are older'), 'RAILWAY.md: the floor is idle_session_timeout');
  assert.ok(RF.includes('`client_connection_check_interval` that is NOT held only loses the early notice: `statement_timeout` still ends the statement') && RF.includes('`tcp_user_timeout` that is NOT held leaves the case of an answer nobody acknowledges without a bound of its own'), 'RAILWAY.md step 5: which NOT held leaves a case unbounded, and which does not');
  assert.equal(RF.includes('the case it covers has no bound from the database'), false, 'RAILWAY.md step 5: the untrue "no bound" for either limit is gone');
  // item 3 (round 7 C): the handoff check times from the status change: the server itself prints nothing when it is stopped
  const hh = RF.slice(RF.indexOf('**The handoff check'), RF.indexOf('## 8.'));
  assert.ok(hh.includes('the server itself prints no line when it is stopped'), 'the server prints nothing when stopped');
  assert.ok(hh.includes("the old deployment's status changed to stopped") && hh.includes('its last log line may be minutes old'), 'the anchor is the status change, and why not the last line');
  assert.ok(hh.includes('a stop line of the hosting service\'s own was not seen'), 'a stop line of the host is not claimed');
  assert.equal(hh.includes('(its last log line, or when its status changed)'), false, 'the last log line is no longer an anchor');
  assert.ok(APIF.includes('the aborted transaction') && HUBF.includes('the aborted transaction') && RF.includes('the aborted transaction'), 'the aborted-transaction tail is counted in the sum');
  // the optional setting: never a floor, never claimed to act where the database cannot hold it
  for (const [name, paper] of [['RAILWAY.md', RF], ['the hub README', HUBF], ['API.md', APIF]] as const) {
    assert.ok(paper.includes('refuses any value but 0') || paper.includes('refuses every value but 0'), `${name}: what a Windows database does with client_connection_check_interval`);
    assert.ok(paper.includes('runs without it'), `${name}: the server runs without it, and says so`);
  }
  assert.ok(hosted.includes('hosted: session limits: tcp_user_timeout') && RF.includes('hosted: session limits: tcp_user_timeout'), 'the deploy log line the owner reads is the code\'s own');

  // item 2: the owner's first-deploy handoff check, in plain steps, with what it proves and what it does not
  const h = RF.slice(RF.indexOf('**The handoff check'), RF.indexOf('## 8.'));
  assert.ok(h.length > 1500, 'the handoff check was found');
  assert.ok(h.includes('Deploy Latest Commit') && h.includes('`npm run check -- https://<the generated domain>`'), 'what the owner does');
  assert.ok(h.includes('time') && h.includes('seconds'), 'what he times');
  assert.ok(/A pass is/.test(h) && /A fail is/.test(h), 'a pass and a fail');
  assert.ok(h.includes('What it proves') && h.includes('What it does not prove'), 'what it proves and what it does not');
  assert.ok(h.includes('a redeploy ends the old copy cleanly, which is not a dead writer'), 'a redeploy is not a dead writer');
  assert.ok(h.toLowerCase().includes('nothing on railway can make a dead writer'), 'and no step there can make one');
  assert.ok(RF.includes('the handoff check in step 7'), 'step 5 points to it');

  // item 4 (P3): a pass means the key is confirmed withdrawn; otherwise exit 1 with the line and the step
  assert.ok(code.includes('the test key may still be live (it opens only the reserved test bay ${CHECK_BAY}, nothing else): run npm run check again once the database answers'), 'the code\'s line');
  assert.ok(code.includes('check failed (test key not withdrawn)'));
  for (const [name, paper] of [['RAILWAY.md', RF], ['the hub README', HUBF], ['API.md', APIF]] as const) {
    assert.ok(paper.includes('passes only when its test key is confirmed withdrawn'), `${name}: the pass means the key is confirmed withdrawn`);
    assert.ok(paper.includes('check failed (test key not withdrawn)'), `${name}: the line's status`);
    assert.ok(paper.includes('the test key may still be live') && paper.includes('run `npm run check` again'), `${name}: the line and the step`);
    assert.ok(paper.includes('reads `sim_keys`'), `${name}: confirmed by reading the table, not by a statement that did not throw`);
  }
  assert.ok(RF.includes('the next check withdraws it at its start'), 'RAILWAY.md: the step is the next check');
  // sitting B, after the master's check: no slow-commit or slow-database sentence names the read-back page; a page has its own line (57014) and its own loop
  const slowCommit: Array<[string, string]> = [
    ['the hub README', HUBF.slice(HUBF.indexOf('**Limits: a commit over the deadline.**'), HUBF.indexOf('Two copies of the bay program on one GSPro file'))],
    ['RAILWAY.md', RF.slice(RF.indexOf('A slow but healthy database is a named limit'), RF.indexOf('With **On Failure**'))],
  ];
  const POINTER = 'A page of the read-back that cannot be read in time is not this case: it has its own line';
  for (const [name, text] of slowCommit) {
    assert.ok(text.length > 300, `${name}: the slow-commit paragraph was found`);
    assert.ok(text.includes(POINTER) && text.includes('could not read the posts back (57014)'), `${name}: it points to the read-back's own line`);
    const at = text.indexOf(POINTER);
    const without = text.slice(0, at) + text.slice(text.indexOf('.', text.indexOf('(57014)', at)) + 1); // the pointer sentence itself is allowed to name it
    assert.equal(/read-back|page of the/.test(without), false, `${name}: no slow-commit sentence names the read-back page`);
  }
  assert.equal(/slow[^.]*read-back page|read-back page[^.]*slow commit/.test(APIF), false, 'API.md: no grouping either');
  // review 7, finding 5: an enrol whose answer was lost counts as enrolled, and cannot outrun the confirmation
  for (const [name, paper] of [['RAILWAY.md', RF], ['the hub README', HUBF], ['API.md', APIF]] as const) {
    assert.ok(paper.includes('An enrol whose answer was lost') && paper.includes('counts as enrolled') && paper.includes('is refused by the table and cannot leave a live key'), `${name}: the lost enrol`);
  }
  assert.ok(code.includes('shutCheckKey(w, checkFingerprint, queryMs)') && code.includes('enrolled = true; const send'), 'the code: the fingerprint is shut before the withdrawal, and the enrol counts from the moment it is attempted');
});
