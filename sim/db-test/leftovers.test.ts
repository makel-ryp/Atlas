// The command run by hand: it lists the test-database folders a run left behind (path, age, whether a process holds each), and
// removes nothing by default. Its one removal takes one folder the developer names, and refuses one a process holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PREFIX } from './helper.js';
import { listLeftovers, removeLeftover } from './leftovers.js';

const here = dirname(fileURLToPath(import.meta.url));
const tsx = join(here, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
const HOUR = 3_600_000;

/** A made-up leftover: a folder of the tool's kind with a stale postmaster.pid, last changed `hoursOld` hours ago. */
function madeUp(hoursOld: number): string {
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  mkdirSync(join(dir, 'data'));
  writeFileSync(join(dir, 'data', 'postmaster.pid'), ['999999', `${dir}/data`, '1', ''].join('\n'));
  const t = new Date(Date.now() - hoursOld * HOUR);
  utimesSync(dir, t, t);
  return dir;
}

/** A plain process whose command line names a folder, which is all a process "holding" a folder means to the command. */
async function holderOf(dir: string): Promise<ChildProcess> {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', join(dir, 'data')], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => setTimeout(r, 700));
  return c;
}

const cli = (...args: string[]): { status: number | null; out: string } => {
  const r = spawnSync(process.execPath, [tsx, join(here, 'leftovers-cli.ts'), ...args], { encoding: 'utf8', timeout: 120_000, windowsHide: true });
  return { status: r.status, out: String(r.stdout) + String(r.stderr) };
};

test('D1. the listing shows a made-up leftover with its path, its age and whether a process holds it, and removes nothing', { timeout: 120_000 }, async () => {
  const old = madeUp(3);
  const held = madeUp(0.5);
  const notOurs = mkdtempSync(join(tmpdir(), 'sim-not-a-test-db-'));
  const decoy = await holderOf(held);
  try {
    const list = listLeftovers();
    const a = list.find((l) => l.path === old);
    const b = list.find((l) => l.path === held);
    assert.ok(a && b, `both listed: ${JSON.stringify(list.map((l) => l.path))}`);
    assert.ok(Math.abs(a.ageMs - 3 * HOUR) < 5 * 60_000, `age about 3 h: ${a.ageMs}`);
    assert.ok(Math.abs(b.ageMs - 0.5 * HOUR) < 5 * 60_000, `age about 30 min: ${b.ageMs}`);
    assert.equal(a.held, false);
    assert.equal(b.held, true);
    assert.equal(list.some((l) => l.path === notOurs), false, 'a folder that is not of this tool is not listed');
    assert.equal(existsSync(old) && existsSync(held), true, 'listing removed nothing');
    assert.equal(decoy.exitCode, null, 'and ended nothing');
    // the same through the command, which says in its own words that it removed nothing
    const r = cli();
    assert.equal(r.status, 0, r.out);
    const lineOld = r.out.split('\n').find((l) => l.includes(old));
    const lineHeld = r.out.split('\n').find((l) => l.includes(held));
    assert.match(lineOld ?? '', /age 3 h/);
    assert.match(lineOld ?? '', /held: no/);
    assert.match(lineHeld ?? '', /held: yes/);
    assert.match(r.out, /nothing was removed/i);
    assert.equal(existsSync(old) && existsSync(held), true, 'the command removed nothing');
  } finally {
    decoy.kill();
    rmSync(old, { recursive: true, force: true });
    rmSync(held, { recursive: true, force: true });
    rmSync(notOurs, { recursive: true, force: true });
  }
});

test('D2. removing takes one named folder, refuses one a process holds, and removes nothing else', { timeout: 120_000 }, async () => {
  const a = madeUp(1);
  const b = madeUp(1);
  const held = madeUp(1);
  const decoy = await holderOf(held);
  try {
    assert.throws(() => removeLeftover(held), /held by a process/);
    assert.equal(existsSync(held), true, 'the held folder is still there');
    assert.equal(decoy.exitCode, null, 'and its process was not ended');
    removeLeftover(a);
    assert.equal(existsSync(a), false, 'the named folder is gone');
    assert.equal(existsSync(b), true, 'the other leftover is not');
    assert.equal(existsSync(held), true);
  } finally {
    decoy.kill();
    for (const d of [a, b, held]) rmSync(d, { recursive: true, force: true });
  }
});

test('D3. no pattern, no list, no age rule, nothing outside the temp folder, nothing without the tool\'s prefix, no link', { timeout: 120_000 }, () => {
  const a = madeUp(100);
  const b = madeUp(100);
  const outside = mkdtempSync(join(tmpdir(), 'sim-d3-outside-'));
  const nested = join(outside, PREFIX + 'nested');
  const wrongName = mkdtempSync(join(tmpdir(), 'sim-not-a-test-db-'));
  const target = mkdtempSync(join(tmpdir(), 'sim-d3-target-'));
  const link = join(tmpdir(), PREFIX + 'link-' + Math.random().toString(36).slice(2));
  try {
    mkdirSync(nested);
    writeFileSync(join(target, 'keep.txt'), 'x');
    symlinkSync(target, link, 'junction');
    for (const bad of [
      join(tmpdir(), PREFIX + '*'), join(tmpdir(), PREFIX + '?'), join(tmpdir(), PREFIX), tmpdir(), '', '*', '.', '..',
      nested, wrongName, join(tmpdir(), PREFIX + 'does-not-exist'), link,
      `${a},${b}`, `${a}\n${b}`,
    ]) {
      assert.throws(() => removeLeftover(bad), /./, `refused: ${JSON.stringify(bad)}`);
    }
    assert.equal(existsSync(a) && existsSync(b), true, 'no old leftover was removed by any of them');
    assert.equal(existsSync(nested) && existsSync(wrongName) && existsSync(join(target, 'keep.txt')), true, 'nor anything else');
    assert.equal(removeLeftover.length, 1, 'it takes one argument (the folder), and no age or pattern');
  } finally {
    rmSync(link, { force: true });
    for (const d of [a, b, outside, wrongName, target]) rmSync(d, { recursive: true, force: true });
  }
});

test('D4. through the command: remove needs exactly one folder, refuses a held one with a non-zero exit, removes a free one', { timeout: 240_000 }, async () => {
  const free = madeUp(2);
  const other = madeUp(2);
  const held = madeUp(2);
  const decoy = await holderOf(held);
  try {
    for (const args of [['remove'], ['remove', free, other], ['remove', '--all'], ['remove', join(tmpdir(), PREFIX + '*')], ['clean'], ['remove', held]]) {
      const r = cli(...args);
      assert.notEqual(r.status, 0, `${args.join(' ')}: ${r.out}`);
    }
    assert.equal(existsSync(free) && existsSync(other) && existsSync(held), true, 'every refusal left everything');
    assert.match(cli('remove', held).out, /held by a process/);
    const ok = cli('remove', free);
    assert.equal(ok.status, 0, ok.out);
    assert.equal(existsSync(free), false);
    assert.equal(existsSync(other), true, 'only the named folder went');
    assert.equal(decoy.exitCode, null);
  } finally {
    decoy.kill();
    for (const d of [free, other, held]) rmSync(d, { recursive: true, force: true });
  }
});

test('D5. the age the listing gives is the time since an entry was last made or removed at the folder\'s top level (not since the folder was made), and the papers say so', { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sim-leftovers-age-'));
  try {
    const dir = join(root, `${PREFIX}age`);
    mkdirSync(join(dir, 'data'), { recursive: true });
    const ageOf = (): number => {
      const l = listLeftovers({ tmp: root, processes: () => [] });
      assert.equal(l.length, 1);
      return l[0]!.ageMs;
    };
    await new Promise((r) => setTimeout(r, 1_600));
    assert.ok(ageOf() >= 1_400, `nothing changed: the age counts from the folder's making (${ageOf()} ms)`);
    writeFileSync(join(dir, 'pg.log'), ''); // an entry made at the top level moves it
    assert.ok(ageOf() < 1_000, `a new entry at the top level makes the age young again (${ageOf()} ms)`);
    await new Promise((r) => setTimeout(r, 1_600));
    writeFileSync(join(dir, 'data', 'postmaster.pid'), '1\n'); // an entry inside a subfolder does not
    writeFileSync(join(dir, 'pg.log'), 'more\n'); // nor does a write to a file that is there
    assert.ok(ageOf() >= 1_400, `changes below the top level leave the age (${ageOf()} ms)`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const flat = (s: string): string => s.replace(/\s+/g, ' ');
  const code = flat(readFileSync(join(here, 'leftovers.ts'), 'utf8'));
  const readme = flat(readFileSync(join(here, 'README.md'), 'utf8'));
  const cliText = flat(readFileSync(join(here, 'leftovers-cli.ts'), 'utf8'));
  for (const [name, text] of [['leftovers.ts', code], ['README.md', readme], ['leftovers-cli.ts', cliText]] as const) {
    assert.ok(text.includes('since an entry was last made or removed at its top level'), `${name} says what the age is`);
    assert.equal(/since the folder was made|the files inside it do not move it/.test(text), false, `${name} no longer says the age is since the folder was made`);
  }
});
