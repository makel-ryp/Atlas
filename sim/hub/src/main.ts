import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub } from './server.js';

function portFrom(raw: string | undefined, name: string, fallback: number): number {
  const port = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`${name} must be a whole number from 1 to 65535`);
    process.exit(1);
  }
  return port;
}

const databaseUrl = process.env.SIM_HUB_DATABASE_URL;
// A hosted start whose one variable is missing or empty (a reference that resolved to nothing) must not fall through to
// the hub of one PC: it would start, listen where nothing can reach it, and the deploy log would send a reader nowhere.
if (databaseUrl !== undefined && databaseUrl.trim() === '') {
  console.error('SIM_HUB_DATABASE_URL is set but empty: set it to the database address, or remove it to start the hub of this PC');
  process.exit(1);
}
if (databaseUrl === undefined && process.env.PORT) {
  console.error('PORT is set but SIM_HUB_DATABASE_URL is not: a hosted start needs the database address (see sim/hub/RAILWAY.md); the hub of one PC does not use PORT');
  process.exit(1);
}

if (databaseUrl !== undefined) {
  // The hosted server: a database, a key per bay, open to the internet. The database modules load only here.
  const { createHosted } = await import('./hosted.js');
  const port = portFrom(process.env.PORT || process.env.SIM_HUB_PORT, 'PORT', 8080);
  const hosted = createHosted({ databaseUrl, port });
  try {
    const a = await hosted.listen();
    console.log(`sim hub (hosted) listening on port ${a.port}`);
  } catch (e) {
    console.error(`sim hub did not start: ${e instanceof Error ? e.message.slice(0, 80) : 'unknown error'}`);
    process.exit(1);
  }
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => void hosted.close().then(() => process.exit(0)));
  }
} else {
  // Starts the hub from the environment. It listens on 127.0.0.1 only, with no sign-in.
  const port = portFrom(process.env.SIM_HUB_PORT, 'SIM_HUB_PORT', 5077);
  const dataDir = process.env.SIM_HUB_DATA || join(dirname(fileURLToPath(import.meta.url)), '..', '.data');

  const hub = createHub({ dataDir, port });
  try {
    const a = await hub.listen();
    console.log(`sim hub listening on http://${a.host}:${a.port} (this PC only, no sign-in)`);
  } catch (e) {
    console.error(`sim hub did not start: ${e instanceof Error ? e.message : 'unknown error'}`);
    process.exit(1);
  }
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => void hub.close().then(() => process.exit(0)));
  }
}
