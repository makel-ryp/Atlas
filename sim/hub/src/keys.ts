import { runKeys } from './keys-cli.js';

process.exitCode = await runKeys(process.argv.slice(2), process.env, (l) => console.log(l), (l) => console.error(l));
