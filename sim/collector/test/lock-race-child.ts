// A helper of round18.test.ts (not a test): one real starter of the bay program's data-folder lock, run as its own process.
// Arguments: the data folder, the moment (ms since 1970) at which to start, and how long to hold the lock if it is taken.
// It waits for that moment, so that two of these start together, prints one line (TOOK, or REFUSED and the message) and ends by itself.
import { takeFolderLock } from '../src/folder-lock.js';

const [dir, startAt, holdMs] = process.argv.slice(2);
if (dir === undefined || startAt === undefined || holdMs === undefined) process.exit(2);
while (Date.now() < Number(startAt)) {
  // spin to the shared start moment
}
try {
  const lock = takeFolderLock(dir, () => undefined);
  console.log('TOOK');
  setTimeout(() => {
    lock.release();
    process.exit(0);
  }, Number(holdMs));
} catch (e) {
  console.log(`REFUSED ${(e as Error).message}`);
  process.exit(0);
}
