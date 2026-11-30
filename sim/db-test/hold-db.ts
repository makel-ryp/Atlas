// Started by sweep.test.ts as a child it then kills: starts a database and waits to be killed.
import { startTestDb } from './helper.js';

const db = await startTestDb();
console.log(`READY ${db.port} ${db.dir}`);
setTimeout(() => process.exit(0), 120_000);
