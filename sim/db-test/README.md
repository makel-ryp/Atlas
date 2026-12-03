# sim/db-test: the test database

A real Postgres on loopback for the database tests. It has its own `npm ci` and is never installed for the server.

## What a run does with its database

A run starts its own database in a folder named `sim-pg-test-...` in the OS temp folder, and ends it and removes the folder when
its tests are done, also when they fail or throw, and when the run exits or is interrupted by a signal the platform lets it catch.

**Nothing ever ends or removes a database that the current run did not start.** There is no automatic clean-up of other runs'
databases (there used to be one; it ended another checkout's live database, and it is gone). So a run that is stopped from outside
(a closed window, a crash, a forced end of its process) leaves its folder, and its database if that was running, exactly where
they are.

## Seeing and removing what was left behind (by hand)

From `sim/`:

```
npm run db-leftovers
```

lists every `sim-pg-test-...` folder in the temp folder: its whole path, its age, and `held: yes` when a process still names the
folder (a database that is running, for instance) or `held: no`. It removes nothing. The age is the time since an entry was last
made or removed at its top level (the folder's own last change): for a run that was stopped from outside, that is about when it
started its database, or later if it was stopped while it removed the folder. It is there to help you choose; nothing is ever
removed by age.

```
npm run db-leftovers -- remove <whole path of one folder, as the list prints it>
```

removes that one folder, and only when `held: no`. It takes exactly one folder: no pattern, no list, no "all", no age rule. It
ends no process: to get rid of a held one, stop its database yourself first (its `pg_ctl stop -D <folder>/data`, or end the
program that runs it), then remove the folder.
