// Card 13, fix round 2, sitting B2, item 8: the read command (sim/cli/scores.ts, run as a program) against the real hosted server on the embedded
// database (port 0, loopback). The recorded round goes in through the hosted server's own post address with a bay's key, and the command reads it
// back with the settings in its environment: the known scorecard. A wrong key is 401, another bay's key is 403, and neither prints anything of the
// answer. Keys made here are test values that live in this test's memory only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScorecard } from '../core/src/index.js';
import { nodeFiles } from '../cli/files.js';
import { admin, assertKnownAnswer, closeAll, copies, getRounds, newKey, postShots, RECORDING, startHosted, STREAM_A, withDatabase } from './hosted-helper.js';

const SIM = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCORES = join(SIM, 'cli', 'scores.ts');

// Round 6, sitting C: the command takes its key only from the bay key file (SIM_BAY_KEY in the environment is refused). Each run here says its key as
// SIM_BAY_KEY in the settings it hands in, and this turns it into a key file in a temporary folder of this file's own, named by SIM_BAY_KEY_FILE on the
// child process, so the real profile's file is never looked for. The folder is removed when the file's tests end.
const keyDir = mkdtempSync(join(tmpdir(), 'sim-scores-keys-'));
after(() => rmSync(keyDir, { recursive: true, force: true }));
let keyFileNumber = 0;
function viaKeyFile(env: Record<string, string>): Record<string, string> {
  const out = { ...env };
  const key = out.SIM_BAY_KEY;
  delete out.SIM_BAY_KEY;
  const file = join(keyDir, `key-${++keyFileNumber}`);
  if (key !== undefined && key.trim() !== '') writeFileSync(file, `${key}
`);
  out.SIM_BAY_KEY_FILE = file;
  return out;
}

function runCommand(env0: Record<string, string>, args: string[], cwd: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const base: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(base)) if (k.startsWith('SIM_')) delete base[k];
    const env = viaKeyFile(env0);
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

test('S1. the recorded round through the real hosted server: the command prints the known scorecard (the one the other tools print), and 401 and 403 print the status and one line only', { timeout: 300_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-scores-test-'));
  await withDatabase(async (db) => {
    const c = await admin(db);
    const run = await startHosted(db);
    try {
      const key4 = await newKey(c, 'bay-4');
      const key5 = await newKey(c, 'bay-5');
      let n = 0;
      for (const copy of copies) {
        n++;
        const res = await postShots(run.base, 'bay-4', key4, STREAM_A, n, copy.records);
        assert.equal(res.status, 200, `copy ${copy.number}`);
      }
      const known = runScorecard(undefined, nodeFiles, RECORDING);
      assert.equal(known.exitCode, 0);
      assertKnownAnswer((await getRounds(run.base, 'bay-4', key4)).body);

      let r = await runCommand({ SIM_HUB_URL: run.base, SIM_BAY: 'bay-4', SIM_BAY_KEY: key4 }, [], dir);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.err, '');
      assert.equal(r.out, known.stdout + '\n', 'the scorecard the other tools print for the recording, byte for byte');
      assert.match(r.out, /ZZTEST-A \| .*total 18/);
      assert.match(r.out, /ZZTEST-B \| .*total 20/);

      // a bay that has posted nothing has no rounds: a 200 with empty lists, printed as nothing
      r = await runCommand({ SIM_HUB_URL: run.base, SIM_BAY: 'bay-5', SIM_BAY_KEY: key5 }, [], dir);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out.trim(), '');

      // 401: a key of the right shape that the server does not know
      const wrong = 'WRONGKEYWRONGKEYWRONGKEYWRONGKEYWRONGKEY12';
      r = await runCommand({ SIM_HUB_URL: run.base, SIM_BAY: 'bay-4', SIM_BAY_KEY: wrong }, [], dir);
      assert.equal(r.code, 1);
      assert.equal(r.out, '');
      assert.ok(r.err.startsWith('401 '), r.err);
      assert.equal(r.err.split(/\r?\n/).filter((l) => l.length > 0).length, 1);
      assert.equal(r.err.includes(wrong) || /unauthorized|127\.0\.0\.1|Bearer/.test(r.err), false, r.err);

      // 403: bay 5's key on bay 4's address
      r = await runCommand({ SIM_HUB_URL: run.base, SIM_BAY: 'bay-4', SIM_BAY_KEY: key5 }, [], dir);
      assert.equal(r.code, 1);
      assert.equal(r.out, '');
      assert.ok(r.err.startsWith('403 '), r.err);
      assert.equal(r.err.includes(key5) || /wrong_bay|127\.0\.0\.1|Bearer/.test(r.err), false, r.err);

      // a withdrawn key is 401 from the next request on
      await c.query('update sim_keys set withdrawn = now() where bay = $1', ['bay-4']);
      r = await runCommand({ SIM_HUB_URL: run.base, SIM_BAY: 'bay-4', SIM_BAY_KEY: key4 }, [], dir);
      assert.equal(r.code, 1);
      assert.ok(r.err.startsWith('401 '), r.err);

      // the key is on none of the server's lines, and the command wrote nothing where it ran
      assert.equal(run.lines.all().some((l) => l.includes(key4) || l.includes(key5)), false);
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      await closeAll(run);
      await c.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
