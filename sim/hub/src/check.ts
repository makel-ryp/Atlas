import { runCheck } from './check-cli.js';

const stop = new AbortController();
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => stop.abort());
process.exitCode = await runCheck(process.argv.slice(2), process.env, (l) => console.log(l), (l) => console.error(l), { signal: stop.signal });
