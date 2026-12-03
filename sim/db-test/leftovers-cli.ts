// By hand, from sim/:   npm run db-leftovers            lists the test-database folders left behind
//                       npm run db-leftovers -- remove <whole path of one folder>
// It always runs when it is started (nothing imports it). It removes nothing unless `remove` is given exactly one folder.
// The age it lists is the time since an entry was last made or removed at its top level (see Leftover.ageMs); nothing is removed by age.
import { formatAge, listLeftovers, removeLeftover } from './leftovers.js';

const [verb, ...rest] = process.argv.slice(2);

function usage(): never {
  console.error('usage: db-leftovers                      list the folders a stopped run left behind; the age of each is the time\n                                          since an entry was last made or removed at its top level\n       db-leftovers remove <path>         remove that one folder (refused while a process holds it)');
  process.exit(2);
}

if (verb === undefined || verb === 'list') {
  if (rest.length > 0) usage();
  const list = listLeftovers();
  if (list.length === 0) console.log('no test-database folders left behind');
  for (const l of list) console.log(`${l.path}  age ${formatAge(l.ageMs)}  held: ${l.held ? 'yes' : 'no'}`);
  console.log('nothing was removed (to remove one that is not held: remove <path>)');
} else if (verb === 'remove') {
  if (rest.length !== 1) usage();
  try {
    removeLeftover(rest[0]!);
    console.log('removed 1 folder');
  } catch (e) {
    console.error(`not removed: ${(e as Error).message}`);
    process.exit(1);
  }
} else {
  usage();
}
