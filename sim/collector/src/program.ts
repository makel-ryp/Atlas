import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CollectorError, createCollector, statusLine, type Collector, type CollectorOptions } from './collector.js';
import { takeFolderLock, type FolderLock } from './folder-lock.js';
import { keyFilePath, readKeyFile } from '../../cli/bay-key-file.js';

export interface Io {
  log(line: string): void;
  error(line: string): void;
  exit(code: number): void;
}

export type Env = Record<string, string | undefined>;

/** `currentRound.dat` in the folder GSPro inside the folder GSPro under the user's AppData\LocalLow. Built at run time. */
export function defaultGsproFile(env: Env): string {
  return join(env.USERPROFILE || homedir(), 'AppData', 'LocalLow', 'GSPro', 'GSPro', 'currentRound.dat');
}

function watchingLine(file: string): string {
  return `sim collector watching this round file: ${file}`;
}

/** The one line given when the server answers 409. It names the step the README gives; it holds nothing from the file and no key. */
const FOLDER_REFUSED_LINE =
  'sim collector: the server does not expect this data folder, so nothing more is sent. Stop the program. If two copies ran, keep both folders and choose one (do not start with an empty folder yet): see "If something went wrong" in the collector README.';

/**
 * Where the bay program gets its key: only from the file the set-up command (npm run sim:bay-key) made in this Windows user's own profile.
 * A key in the environment is refused (a test hands one in through the `bayKey` override, which never reads the file). A bay, or an https
 * address, with no file is refused with a line that holds nothing of the file. With neither there is no key (the hub on this PC).
 * Every refusal is a CollectorError, so it is printed by the start's own plain line.
 */
export function resolveBayKey(env: Env, overrides: Partial<CollectorOptions> = {}): string | undefined {
  if (overrides.bayKey !== undefined) return overrides.bayKey;
  if (env.SIM_BAY_KEY !== undefined && env.SIM_BAY_KEY !== '') {
    throw new CollectorError('SIM_BAY_KEY is set in the environment, and this program no longer takes a key from there. Remove SIM_BAY_KEY from the environment (a key left there should be withdrawn by the owner), then start again: the key is read from the file that npm run sim:bay-key made.');
  }
  const path = keyFilePath(env);
  const wantsServer = (env.SIM_BAY !== undefined && env.SIM_BAY !== '') || (env.SIM_HUB_URL ?? '').startsWith('https:');
  if (path === undefined || !wantsServer) return undefined;
  const key = readKeyFile(path);
  if (key === undefined) throw new CollectorError('there is no bay key file on this PC (SIM_BAY_KEY in the environment is no longer used): run npm run sim:bay-key first, then start again.');
  return key;
}

/**
 * Starts the collector from the environment and prints counts and states only, never a name, an id or anything else
 * from GSPro's file. Returns the collector, or undefined after printing why it did not start and asking to exit.
 */
export function startProgram(env: Env, io: Io, overrides: Partial<CollectorOptions> = {}): Collector | undefined {
  const gsproFile = env.SIM_GSPRO_FILE || defaultGsproFile(env);
  const hubUrl = env.SIM_HUB_URL || 'http://127.0.0.1:5077';
  const dataDir = env.SIM_COLLECTOR_DATA || join(dirname(fileURLToPath(import.meta.url)), '..', '.data');
  const bay = env.SIM_BAY;
  let bayKey: string | undefined;
  let announced = false;
  let lock: FolderLock | undefined;
  try {
    bayKey = resolveBayKey(env, overrides);
    const collector = createCollector({
      gsproFile,
      dataDir,
      hubUrl,
      bay,
      bayKey,
      onStatus: (s) => {
        if (announced) io.log(statusLine(s));
      },
      onEvent: (e) => {
        if (e === 'not-found') io.log(watchingLine(gsproFile));
        else if (e === 'folder-refused') io.log(FOLDER_REFUSED_LINE);
        else io.log('sim collector: one unfinished line at the end of the outbox was dropped');
      },
      onError: (e) => {
        lock?.release();
        io.error(`sim collector stopped: ${e.message}`);
        io.exit(1);
      },
      ...overrides,
    });
    // One copy per data folder: a second one is refused here, before the folder is read or changed.
    lock = takeFolderLock(overrides.dataDir ?? dataDir, (line) => io.log(line));
    collector.start();
    announced = true;
    // Only after createCollector has accepted them, so the bay's name is a plain name here; the key is never printed.
    io.log(bayKey?.trim() ? `sim collector started: reads the GSPro round file, never writes it, sends to the server as bay ${bay}` : 'sim collector started: reads the GSPro round file, never writes it, sends to this PC only');
    io.log(watchingLine(gsproFile));
    io.log(statusLine(collector.status()));
    return { ...collector, stop: async () => { await collector.stop(); lock?.release(); } };
  } catch (e) {
    lock?.release();
    if (e instanceof CollectorError) {
      io.error(`sim collector did not start: ${e.message}`);
    } else {
      // Only the error's name and code, never its content.
      const code = (e as { code?: unknown } | null)?.code;
      const name = e instanceof Error ? e.name : 'Error';
      io.error(`sim collector did not start: ${name}${typeof code === 'string' ? ` ${code}` : ''}`);
    }
    io.exit(1);
    return undefined;
  }
}
