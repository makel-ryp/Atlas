// Started by the database tests as a child: starts a database and keeps it until its input closes (it then ends it) or it is killed.
import { startTestDb } from './helper.js';

const db = await startTestDb();
console.log(`READY ${db.port} ${db.dir}`);
process.stdin.resume();
process.stdin.on('end', () => { void db.stop().finally(() => process.exit(0)); });
setTimeout(() => process.exit(0), 300_000);
