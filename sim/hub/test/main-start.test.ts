// main.ts decides what to start from two variables. A hosted start whose database address is missing or empty must
// never fall through to the hub of one PC; a start with neither variable still starts that hub, as it always did.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIM = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MAIN = join(SIM, 'hub', 'src', 'main.ts');

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = net.createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => ok(port));
    });
  });
}

function envWith(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['SIM_HUB_DATABASE_URL', 'PORT', 'SIM_HUB_PORT', 'SIM_HUB_DATA']) delete env[k];
  return { ...env, ...extra };
}

/** Starts main.ts as one node process (no wrapper, so ending it ends it). Resolves with how it ended, or with what it had printed when `until` matched. */
function startMain(env: NodeJS.ProcessEnv, until?: RegExp): Promise<{ code: number | null; out: string; err: string; ended: boolean; stop: () => void }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', MAIN], { cwd: SIM, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let done = false;
    const finish = (ended: boolean, code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err, ended, stop: () => child.kill() });
    };
    const timer = setTimeout(() => finish(false, null), 60_000);
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      if (until?.test(out)) finish(false, null);
    });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('exit', (code) => finish(true, code));
  });
}

const lines = (text: string): string[] => text.split(/\r?\n/).filter((l) => l.length > 0);

test('M1. a database address that is set but empty stops the start with one plain line, and no hub listens', { timeout: 90_000 }, async () => {
  for (const value of ['', '   ']) {
    const port = await freePort();
    const r = await startMain(envWith({ SIM_HUB_DATABASE_URL: value, PORT: String(port), SIM_HUB_PORT: String(port) }), /listening/);
    if (!r.ended) r.stop();
    assert.equal(r.ended, true, `it ended (value ${JSON.stringify(value)}); it printed: ${r.out}`);
    assert.equal(r.code, 1);
    assert.equal(r.out, '');
    assert.equal(lines(r.err).length, 1, r.err);
    assert.match(r.err, /SIM_HUB_DATABASE_URL is set but empty/);
    assert.equal(/listening/.test(r.out + r.err), false);
  }
});

test('M2. PORT set and no database address (a hosted start with its one variable missing) stops the start with one plain line', { timeout: 90_000 }, async () => {
  const port = await freePort();
  const r = await startMain(envWith({ PORT: String(port) }), /listening/);
  if (!r.ended) r.stop();
  assert.equal(r.ended, true, `it ended; it printed: ${r.out}`);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.equal(lines(r.err).length, 1, r.err);
  assert.match(r.err, /PORT is set but SIM_HUB_DATABASE_URL is not/);
  // and nothing answered on that port
  await assert.rejects(() => new Promise((ok, fail) => { const c = net.connect({ host: '127.0.0.1', port }); c.once('connect', () => { c.destroy(); ok(true); }); c.once('error', fail); }));
});

test('M3. with neither variable the hub of one PC starts as it did when merged', { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-main-start-'));
  const port = await freePort();
  let r: Awaited<ReturnType<typeof startMain>> | undefined;
  try {
    r = await startMain(envWith({ SIM_HUB_PORT: String(port), SIM_HUB_DATA: dir }), /this PC only, no sign-in/);
    assert.equal(r.ended, false, `it kept running; it printed: ${r.out} ${r.err}`);
    assert.ok(r.out.includes(`sim hub listening on http://127.0.0.1:${port} (this PC only, no sign-in)`), r.out);
    assert.equal(r.err, '');
  } finally {
    r?.stop();
    await new Promise((ok) => setTimeout(ok, 1500));
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
