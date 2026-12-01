// Started by own-only.test.ts: starts a database and ends the run without stopping it, by exit or by an uncaught throw.
import { startTestDb } from './helper.js';

const db = await startTestDb();
console.log(`READY ${db.port} ${db.dir}`);
if (process.argv[2] === 'throw') throw new Error('this run fails on purpose');
process.exit(0);
