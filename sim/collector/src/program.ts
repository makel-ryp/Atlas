import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CollectorError, createCollector, statusLine, type Collector, type CollectorOptions } from './collector.js';
import { takeFolderLock, type FolderLock } from './folder-lock.js';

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
  'sim collector: the server does not expect this data folder, so nothing more is sent. Stop the program, move the whole data folder aside and start again with an empty one (see "If something went wrong" in the collector README).';

/**
 * Starts the collector from the environment and prints counts and states only, never a name, an id or anything else
 * from GSPro's file. Returns the collector, or undefined after printing why it did not start and asking to exit.
 */
export function startProgram(env: Env, io: Io, overrides: Partial<CollectorOptions> = {}): Collector | undefined {
  const gsproFile = env.SIM_GSPRO_FILE || defaultGsproFile(env);
  const hubUrl = env.SIM_HUB_URL || 'http://127.0.0.1:5077';
  const dataDir = env.SIM_COLLECTOR_DATA || join(dirname(fileURLToPath(import.meta.url)), '..', '.data');
  const bay = env.SIM_BAY;
  const bayKey = env.SIM_BAY_KEY;
  let announced = false;
  let lock: FolderLock | undefined;
  try {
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
