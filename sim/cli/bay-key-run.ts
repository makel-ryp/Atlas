// The set-up command for the bay PC: `npm run sim:bay-key`. It makes the bay's key, stores it in one file in this Windows user's own profile
// and prints the full fingerprint and the short check value. It never prints the key. Run again, it replaces the key. `remove` removes the file.
import { checkValueOf, fingerprintOfKey, KeyFileError, keyFilePath, makeKeyText, removeKeyFile, writeKeyFile, type Env } from './bay-key-file.js';

const USAGE = 'usage: npm run sim:bay-key            makes this bay\'s key\n       npm run sim:bay-key -- remove   removes this PC\'s key file';

/** Returns the exit code. `out` and `err` receive whole lines. */
export function runBayKey(argv: readonly string[], env: Env, out: (line: string) => void, err: (line: string) => void): number {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== 'remove')) {
    err(USAGE);
    return 2;
  }
  const path = keyFilePath(env);
  if (path === undefined) {
    err('sim:bay-key: cannot tell where this Windows user\'s own folder is, so no key was made');
    return 1;
  }
  try {
    if (argv[0] === 'remove') {
      if (removeKeyFile(path)) out(`the bay key file is removed (${path}). This PC has no key now; the key stays enrolled on the server until the owner withdraws it.`);
      else out(`there is no bay key file at ${path}; nothing was removed.`);
      return 0;
    }
    const key = makeKeyText();
    const { replaced } = writeKeyFile(path, key);
    out(`a new bay key was made and stored in ${path}. It is never shown.`);
    out(`full fingerprint (SHA-256, 64 characters): ${fingerprintOfKey(key)}`);
    out(`check value (its first 8 characters): ${checkValueOf(key)}`);
    if (replaced) out('the key that was on this PC is replaced. The old key stays enrolled on the server until the owner withdraws it.');
    out('next: the owner takes the FULL fingerprint from this screen to his own computer and enrols it there (npm run keys -- add <bay> <fingerprint>); see sim/hub/RAILWAY.md.');
    return 0;
  } catch (e) {
    err(e instanceof KeyFileError ? `sim:bay-key: ${e.message}` : 'sim:bay-key: the command failed');
    return 1;
  }
}
