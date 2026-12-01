// A helper of round19.test.ts (not a test): the real takeFolderLock of the bay program, started again and again in its own process
// for a set time while another process plays the other starter's step on the same folder.
// Arguments: the data folder, how long to go on (ms; longer while the window below was met fewer than 5 times, up to three times as
// long), and the case: `takeover` (the folder's lock names a process that is gone, and
// after each start that takes the folder that lock is put back) or `lock` (the folder starts with no lock, and a start that takes it
// lets it go at once).
// It only watches the file calls (it changes none): it counts every EPERM or EBUSY an exclusive create of the lock or the takeover
// file met, so the test can see the window was really met. It prints one JSON line and ends by itself.
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';

const [dir, forMs, which] = process.argv.slice(2);
if (dir === undefined || forMs === undefined || (which !== 'takeover' && which !== 'lock')) process.exit(2);

const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
const met: Record<string, number> = {};
const openSync = fs.openSync;
(fs as { openSync: typeof fs.openSync }).openSync = function (...args: Parameters<typeof fs.openSync>) {
  try {
    return openSync.apply(fs, args);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (args[1] === 'wx' && (code === 'EPERM' || code === 'EBUSY')) {
      const k = `${basename(String(args[0]))} ${code}`;
      met[k] = (met[k] ?? 0) + 1;
    }
    throw e;
  }
} as typeof fs.openSync;
syncBuiltinESMExports();

// loaded only now, after the watch above is in place
const { takeFolderLock } = await import('../src/folder-lock.js');

const lockPath = join(dir, 'collector.lock');
const deadLock = which === 'takeover' ? fs.readFileSync(lockPath, 'utf8') : '';
const told: Record<string, number> = {};
const metAll = (): number => Object.values(met).reduce((s, n) => s + n, 0);
// at least `forMs`; then on until the window was met a few times, or three times `forMs` at most
const t0 = Date.now();
let starts = 0;
while (Date.now() - t0 < Number(forMs) || (metAll() < 5 && Date.now() - t0 < 3 * Number(forMs))) {
  let line: string;
  try {
    const lock = takeFolderLock(dir, () => undefined);
    line = 'TOOK';
    lock.release();
    if (which === 'takeover') fs.writeFileSync(lockPath, deadLock);
  } catch (e) {
    line = (e as Error).message.replace(/process \d+/g, 'process N');
  }
  starts++;
  told[line] = (told[line] ?? 0) + 1;
}
console.log(JSON.stringify({ starts, told, met }));
process.exit(0);
