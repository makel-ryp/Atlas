import { runBayKey } from './bay-key-run.js';

process.exitCode = runBayKey(process.argv.slice(2), process.env, (l) => console.log(l), (l) => console.error(l));
