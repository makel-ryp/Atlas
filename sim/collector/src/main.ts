import { startProgram } from './program.js';

// Starts the collector from the environment (SIM_GSPRO_FILE, SIM_HUB_URL, SIM_COLLECTOR_DATA, and for a hosted server SIM_BAY, with the key
// read from the file that npm run sim:bay-key made). It reads GSPro's round file, never writes it, and sends to the one address it checks: a hub on this PC with no key,
// or the hosted server (https) with a bay and a key.
const collector = startProgram(process.env, {
  log: (l) => console.log(l),
  error: (l) => console.error(l),
  exit: (n) => process.exit(n),
});
if (collector) {
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => void collector.stop().then(() => process.exit(0)));
  }
}
