# sim hub

A small server that takes GSPro shot records and answers with each player's scores. It uses the
library in `sim/core` for the scores and keeps what it receives in a file, so it can be stopped and
started again without losing the round. The contract for callers is [API.md](API.md).

**It listens on this PC only (127.0.0.1) and has no sign-in. Do not expose it to a network.**

Two checks keep a web page open in a browser on this PC from using it: every request must carry a
`Host` of `127.0.0.1:<port>` or `localhost:<port>`, and a post must be `application/json`. What is
still open: any program on this PC can post. A key per bay comes with the hosted server (below).

## The hosted mode

The same program runs a second way. When `SIM_HUB_DATABASE_URL` is set, `npm start` (inside `sim/`) starts the
**hosted server** instead of the hub above: the same scoring library, its posts kept in a Postgres
database, open to the internet, with a key per bay. Without that variable nothing of it is loaded (the
database package is not even read), and the hub above runs exactly as before. The two are separate code:
`server.ts` and its journal and lock are not used in hosted mode. A hosted start whose one variable is
missing never falls through to the hub above: `SIM_HUB_DATABASE_URL` set but empty, or `PORT` set and
`SIM_HUB_DATABASE_URL` not, stops the start with one line on stderr and exit code 1, and nothing listens.
The lines are `SIM_HUB_DATABASE_URL is set but empty: set it to the database address, or remove it to start the hub of this PC` and
`PORT is set but SIM_HUB_DATABASE_URL is not: a hosted start needs the database address (see sim/hub/RAILWAY.md); the hub of one PC does not use PORT`.
With neither set, the hub above starts as it always did.

- **Keys.** Every address but `/healthz` needs `Authorization: Bearer <key>`; a key belongs to one bay and
  reads and writes that bay only. **A bay's key is made on the bay PC and never shown:** `npm run sim:bay-key` there makes 32
  random bytes, keeps them in one file in that Windows user's own profile and prints only the full SHA-256 fingerprint and its
  first 8 characters (the check value). The owner takes the full fingerprint to his own computer by a way he trusts, compares all of it, and enrols it with a command run where
  `SIM_HUB_DATABASE_URL` is set: `npm run keys -- add <bay> <fingerprint>` (only a full fingerprint of 64 hexadecimal characters; never one already enrolled, never the reserved bay `zz-check`;
  it prints the bay, the key number and the check value). `npm run keys -- withdraw <bay> [<number>]` (a bay may hold several live keys, so a key can
  be replaced before the old one is withdrawn, and a wrong enrolment is undone; with one live key the number can be left out), and
  `npm run keys -- list` (bay names, numbers, the check value of each key and dates; never a key and never a whole fingerprint). The check value is not a credential: it is 32 bits of a one-way hash of a 256-bit random key, so it neither opens the server nor helps guess the key. This command makes no key and prints none. The server stores only each key's
  SHA-256 fingerprint. A withdrawn key is refused from the next request on, without a restart. The steps are in [RAILWAY.md](RAILWAY.md), step 7.
- **Writer readiness is its own check, not `/healthz`.** `npm run check -- https://<domain>` (in the service's shell, from the owner's own computer) makes a temporary key for the reserved test bay `zz-check`,
  in memory and never printed, posts one made-up shot (plainly test data) as post 1 of a new stream for that bay, reads it back with the key and withdraws the key in every ending (and at its start, any key an earlier check that died left). **It passes only when its test key is confirmed withdrawn:** after the withdrawal it reads `sim_keys` and finds no live key for `zz-check`; a withdrawal that did not throw is not enough. It prints `writer ready: a test shot was committed and read back`, or the status and one plain line, and exits non-zero on a fail. If the withdrawal cannot be confirmed it prints `check failed (test key not withdrawn): the test shot was committed and read back, but the test key may still be live (it opens only the reserved test bay zz-check, nothing else): run npm run check again once the database answers; ...` and exits 1: run `npm run check` again, which withdraws any leftover test key when it starts and passes only when none is live (the reserved bay refuses a hand withdrawal, so the next check is the step). It never touches a real bay's stream, accepts `https` and loopback `http` only, never follows a redirect, and every wait has a deadline. One small post row per check stays under `zz-check` for ever. An enrol whose answer was lost (its deadline ran out, or the check was stopped while it was in flight) counts as enrolled: the check shuts the key's fingerprint in `sim_keys`, already withdrawn, before it withdraws and reads, so an enrol that reaches the table later is refused by the table and cannot leave a live key.
- **Numbered posts.** Each post carries `Sim-Stream` and `Sim-Post`; the server takes the next number of a
  bay's current stream, answers the same number with the same records again (with the first answer's text,
  byte for byte, also after a restart), or takes post 1 of a new stream, and refuses everything else with a
  `409`. See [API.md](API.md), version 1.
- **One writer.** The server holds a database lock for as long as it runs. A second copy (a redeploy) waits,
  answering `/healthz` with `200` and everything else with `503 busy`, and takes over when the first ends.
  A `200` to a post is sent only after its transaction is committed; if a commit fails, or its outcome is
  not known, or the connection that writes is lost, the server answers `503` and ends, and the platform
  starts it again (on Railway, with the restart policy that `RAILWAY.md` step 3 names) and it reads the truth back.
- **What grows, and what is limited.** Every post is kept for ever: the table of posts and the server's memory
  (one book per bay, read back in full at every start) grow with every post, and nothing trims them yet. A post
  may hold at most 16 MiB (the hub of one PC keeps its 32 MB): the bay program cuts a post at 200 records or 1 MiB
  of body, whichever comes first, and always sends at least one record, so a post is at most 1 MiB unless one
  record alone is larger (the largest record in the recording is 62,082 bytes). A single record between 1 MiB and
  16 MiB goes alone and is taken; one over the limit is refused with a `413` and the bay program keeps it in its
  refused file. What is stored is the post's `records` array and nothing beside it (a field a record carries
  beyond the ones the library names stays with that record: whoever holds a bay's key can store any JSON inside a
  record, up to the post limit, as often as it posts; it is kept, and it is never given to a reader). `/healthz` is
  answered from what the server last saw of its database (looked at every 3 seconds), never with a query per
  request. **Key checks run in two lanes**: every request's key is looked up in the database, whatever its lane, and
  a key the server knows as live (it reads their fingerprints from the database at start and every 5 seconds, and
  adds each one a lookup finds) takes one of 4 slots of the main lane; any other key-shaped key (a wrong one, a
  withdrawn one, or one made a moment ago and not yet known) takes one of 2 slots of a small lane of its own. A
  lane that is full answers `503 busy` at once and nothing waits, so a caller with no key can fill the small lane
  and cannot keep a real bay's lookups from being served. The cost: a key made a moment ago is unknown for up to 5
  seconds (until the next read of the fingerprints, or its first good lookup), so it goes through the small lane
  until then, and while a flood of wrong keys has that lane full it may be answered `503 busy` for those seconds
  (the bay program keeps its post and tries again). **Nothing limits the number of connections, or the requests of
  one address, but the platform** (behind its proxy every caller has the proxy's address). The server's own
  timeouts are 10 s for headers, 60 s for a whole request and 5 s for an idle connection.
- **No wait on the database is without a deadline** (the hosted server and the key command). A stalled database,
  one that stays connected but stops answering, must not strand the bays. Every number below is an option of
  `createHosted` with this default; the tests use small ones.
  - **A whole post write has one deadline, 5 seconds, from `BEGIN` to `COMMIT`**, with pg's own per-statement deadline
    inside it. Why 5 s: the bay program's shortest post limit is 10 s (the [collector README](../collector/README.md)), so
    the bay gets an answer before its own limit, and a healthy database commits one post (a few inserts) in a few
    milliseconds, so 5 s is more than a thousand times a healthy commit. **On a slow but healthy database** a commit that
    takes longer than 5 s is treated as a stalled one (see "Limits: a commit over the deadline" below).
  - **A deadline for anything on the writer connection means the outcome is unknown.** The server answers `503
    unavailable`, retires that connection (it is never used again; its socket is ended at once, not waited for), and
    asks the process to end (exit code 1): the same path as a failed commit. The platform starts it again and it reads
    back what was committed. A post that was committed is answered from what was committed when the bay program sends
    the same number with the same body again (`200`, the first answer's counts); one that was not is taken as new.
  - **While idle, the writer is pinged every 3 seconds** (`select 1`, 5 seconds to answer, only when no post is in
    flight, and never while another ping is still out). A ping past its deadline ends the server the same way. So a hang with no post in flight is caught within
    8 seconds (3 + 5). The ping's deadline is the post's, so one number, 5 seconds, is the slow-but-healthy limit.
  - **A key lookup, the read of the live keys and the health look have a deadline of 3 seconds each.** A lookup past it
    is answered `503` and the pool connection it used is destroyed and removed from the pool, never handed out again; a
    health look past it makes `/healthz` answer `503` (within 3 s + 3 s: a look, then its deadline).
  - **The other writer statements** (the writer lock, the tables, each page of the read-back at start, the session
    settings) have a client deadline of 10 seconds each, and the database cuts any of them at 5 seconds (`statement_timeout`, below). **The schema lock is a try-loop**: it is asked for every 50 ms for up to 15 seconds,
    then the start gives up with a plain line and tries again; it is never waited for without end.
  - **The database's own limits on the writer's session**, set by the writer on its own session when it connects. Rule: every way a writer's session can outlive its process is ended by the database, not by us, and each has a number:
    `tcp_keepalives_idle` 10 s, `tcp_keepalives_interval` 5 s, `tcp_keepalives_count` 3 (by the keepalives alone a dead peer is dropped after
    10 + 3 x 5 = 25 s: that is the case of a peer that stops answering altogether on a database where `tcp_user_timeout` does not act; for an idle session it is not a case outside the 20 seconds below, because an idle session is ended at 12 s by `idle_session_timeout` anyway, but a session that is receiving a statement is not idle, and there it is 27 s, see below),
    `idle_in_transaction_session_timeout` 10 s, `idle_session_timeout` 12 s, `tcp_user_timeout` 12 s, `statement_timeout` 5 s, `lock_timeout` 3 s and `client_connection_check_interval` 2 s.
    Why each: the keepalives cannot act while the other end still answers them (a proxy that keeps the socket open), but a writer that no longer pings is idle, and the database ends an idle session of 12 s (it is pinged every 3 s, so a healthy one is never idle that long);
    a writer that died while the database was SENDING it a large answer (a read-back page that does not fit the socket buffers) is not idle but active, blocked in its send, and only `tcp_user_timeout` ends it: the session is closed when what it sent is not acknowledged for 12 s (counted from the first unacknowledged byte, which comes after the statement that made the answer);
    and **a statement still running or waiting inside the database** after our side has given up (a write waiting on a lock, a slow statement, a session whose client is gone but whose statement has not yet tried to answer) is neither idle nor sending: `statement_timeout` 5 s (the post's and the ping's own deadline, so one number) cancels it, and `lock_timeout` 3 s cancels a wait on a lock sooner (a healthy writer is the only writer and waits for no lock, so any lock wait is a fault).
    A statement cancelled inside a post's transaction leaves the session idle in an aborted transaction, which `idle_in_transaction_session_timeout` then ends: that tail is counted. `client_connection_check_interval` (Postgres 14 or later; **a Linux setting**: a Windows database refuses any value but 0, and then the server runs without it, prints that in the deploy log, and never claims it acts) makes the database look every 2 s whether a running statement's client has closed its socket, and end it at once: it ends a writer whose process is gone within 2 s, and it cannot see a network that silently stops carrying packets, for which the other limits are.
    **So a dead writer's session, and the advisory lock with it, is let go, and a second copy takes the lock at its next try (every 2 s), within 20 seconds in every case below, each on a database that holds the limit that case rests on (the longest is 19)**. **Each case is counted from where its count starts:** idle and idle in a transaction from the session's last answer; a statement running, waiting or sending its answer from the start of the statement it is stuck in (it may run up to 5 s before its first byte, and `tcp_user_timeout`'s own clock starts only at the first unacknowledged byte, so the statement's own time before its first byte is part of that row's sum); a statement being received from the last byte the database received of it:
    idle 12 + 2 = 14 s; idle inside a transaction 10 + 2 = 12 s; sending an answer nobody acknowledges (an active session; only a page of the read-back is large enough) 5 + 12 + 2 = 19 s; a statement still running or waiting inside the database, inside a transaction (a post write), 5 + 10 (the aborted transaction) + 2 = 17 s; outside a transaction (the ping, a page of the read-back) 5 + 12 + 2 = 19 s; and a statement being received from a writer that vanished mid-send (the keepalive look at 10 s and every 5 s after it: 10 + 5 = 15 s) 15 + 2 = 17 s.
    The same holds for an idle, an idle-in-transaction and an active session, and for a statement still running or waiting. Which limit each case rests on: the idle, the idle-in-transaction and the two statement cases rest on `idle_session_timeout`, `idle_in_transaction_session_timeout` and `statement_timeout` (which every Postgres 14 or later holds); **the case of an answer nobody acknowledges (19 s) rests on `tcp_user_timeout`, which a Linux database holds and a Windows one does not**, so on a database that does not hold it that case has no bound of its own (the keepalives alone take 25 s): the deploy log's line `hosted: session limits: tcp_user_timeout held|NOT held` says which. **The case of a statement being received from a writer that vanished mid-send** (the database is reading a large post's later messages after the first arrived, and the writer's host is gone) is not idle, so neither idle limit ends it, and Postgres holds a query cancel while it reads a message, so `statement_timeout` does not end it either: it rests on the keepalives together with `tcp_user_timeout`. Where the database holds `tcp_user_timeout`, Linux closes the connection at the first keepalive look at which the user timeout has run out (the looks are at 10 s, then every 5 s), so 10 + 5 = 15 s after the last byte received, and 15 + 2 = 17 s with the second copy's try. **Where it is not held**, the keepalives alone take 10 + 3 x 5 = 25 s, and 25 + 2 = 27 s, outside the 20 seconds: **the claim does not cover that case on a database that does not hold `tcp_user_timeout`**. This row is reasoned from how Postgres and Linux behave, not from a run: nothing was run on Linux, and this PC's Windows database cannot show it.
    `statement_timeout` also cuts a statement that is merely slow. **Every statement of the writer reads or writes a bounded amount, set so that at a stated slowest rate it ends well inside the 5 s:** a page of the read-back at start is at most 200 posts and at most 32 MiB of posts (`READ_BACK_PAGE_BYTES`; a lone post is always read, and the largest post the server takes is 16 MiB, so a page is over the 32 MiB only when it is one post), and at an assumed slowest 20 MB/s from the database to the server (a 160 Mbit/s link, about 25 times slower than the 490 MB/s measured on this PC's loopback) 32 MiB takes 1.7 s, a third of the 5 s (tests PG1 to PG3). The page's own statement reads only the posts that fit that budget: the sizes are read first, without the posts' text. The other writer statements: a post's write is one post of at most 16 MiB (0.8 s at that rate) and the bay's one small row in one transaction; the bays' state is read back in one statement, one row of about 250 bytes for each bay that has an enrolled key (10,000 bays would be 2.5 MB); the writer lock, the tables, the session settings and the ping carry a few bytes. If a page still cannot be read in 5 s (a database that sends this server less than about 6 MB/s, or one that is overloaded), **every start ends with the deploy log line `hosted server is ending: could not read the posts back (57014)`, and the same line follows every restart**, because each start reads the same first page: it does not clear by itself unless the database speeds up. What the owner does: look at the database service's load, memory and disk in Railway first; if the database is healthy and the line still repeats, the page budget is too large for that link, which is a change to the code (`READ_BACK_PAGE_BYTES` in `sim/hub/src/hosted.ts`) and not a setting: tell whoever works next, with that line.
    Not covered: a `COMMIT` that waits for a synchronous standby (this card assumes a database without one; not checked on Railway).
    **What was shown, and where.** On this PC's Windows database (the embedded Postgres 18.7 the tests start), with the numbers scaled down so the tests are quick, and the real defaults asserted by test H10 and the sums computed by test D4: a second copy took the lock from a writer behind a silent network (tests H1 to H3: idle in a transaction, idle, the idle ping) and from a writer whose statement was held inside the database by a lock or a sleep, behind a silent network and with its socket closed (tests H11 to H13, H15 and H16: H15 shows `lock_timeout` ending a lock wait alone, with the database's own lock-timeout error, long before `statement_timeout`; H16 shows the longest case, a statement held outside a transaction, then idle). `tcp_user_timeout` needs Postgres 12 or later and is a Linux setting: a Windows database takes it and reads it back as 0, so the active case's release (test H7) and `client_connection_check_interval`'s (test H14) were skipped there, and the case of a statement being received is shown by no test, with their reason, and **was not run on Linux or on Railway**. The deploy log's line `hosted: session limits: tcp_user_timeout held|NOT held, client_connection_check_interval held|NOT held` shows, on the first deploy, which of the two the database holds; the first-deploy handoff check in `RAILWAY.md` (step 7) says what the owner does and what it proves.
    **Postgres 14 or later is
    needed:** an older one has no `idle_session_timeout`, and a database that refuses a session setting is not a passing trouble. The server prints one plain line,
    `hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later` (the setting's name and the floor; nothing of the database address), and ends (exit code 1) instead of trying again for ever: a server that listened, answered `/healthz` and
    never became ready would look well. `/healthz` answers `503` until the writer session's settings have been taken once (and while the server is ending), which below the floor is never, so the deploy never turns healthy and an earlier deploy keeps running, and the platform's restart policy (`RAILWAY.md` step 3) starts it again, which prints the same line each time.
  - **The key command** (`npm run keys`) has 15 s to connect, 10 s for each statement and 60 s in all; past one it
    prints one line (`the database did not answer ...`) and exits 1. It never prints the address.
  - **Limits: a commit over the deadline.** On a database that is slow but healthy, a commit that takes more than
    5 seconds, or an idle ping that takes more than 5 seconds to answer, ends the server and the bay program sends the post again, so repeated slow commits look, to the operator,
    like a service that restarts in a loop: the deploy log shows `hosted server is ending: a commit failed or its outcome
    is not known (DEADLINE)` (or `the writer connection did not answer a ping (DEADLINE)`), then the start lines again
    and `hosted: ready, <n> posts read back for <m> bays`, with each start reading every post back, so each start takes longer as
    the posts grow. What the operator does: check the database service's load and size in Railway, give it more
    resources or fewer concurrent writers. The deadline is `postDeadlineMs` in `createHosted`. A page of the read-back that cannot be read in time is not this case: it has its own line and its own loop, in the paragraph on the writer's session limits above (`could not read the posts back (57014)`).
- **Two copies of the bay program on one GSPro file.** The hosted server's current stream for a bay is the stream of the last post it took. After two copies ran, each with its own data folder, the folder the server
  still accepts is the one that sent the last post it took; the other folder's next post is a `409` (`old_stream`). Against the hub on this PC nothing refuses either. The step is in the
  [collector README](../collector/README.md), "If something went wrong": stop both, keep both data folders, choose exactly one, restart that one on its own folder with no new stream, and set the other aside and never start it.
  A new, empty data folder is only for a folder the server refuses at start, or one put back from a copy; it re-reads only what GSPro's file still holds and, against the hosted server, is a takeover of the bay's stream.
- **Port.** It listens on `PORT` (default 8080) on all IPv4 interfaces (`0.0.0.0`). It does not listen on
  IPv6. If a platform's private network reaches services over IPv6 only, that needs a change here.
- **Console.** Methods, fixed address words, status codes, bay names and counts. Never a key, a
  fingerprint, the database address, a name or an id.
- **Setting it up on Railway:** [RAILWAY.md](RAILWAY.md), one page.
- **Tests.** The hosted server's tests run against a Postgres that the test starts on this PC (loopback,
  a temporary folder, stopped again) from `sim/db-test`, which has its own `npm ci`. They never touch a
  real database. They run one file at a time: see "Tests" below.

## The two commands

```bash
npm run sim:hub      # starts it; prints one line saying where it listens
npm run sim:replay   # posts the 38 recorded copies to it, then prints the scorecard
npm run sim:scores   # reads a bay's rounds back and prints the scorecard (the hosted server, or this hub)
npm run sim:bay-key  # on a bay PC: makes the bay's key in a file there, prints its fingerprint (never the key)
```

`sim:hub` reads `SIM_HUB_PORT` (default 5077) and `SIM_HUB_DATA` (default `sim/hub/.data`, which
git ignores). `sim:replay` takes `--url` (default `http://127.0.0.1:5077`):
`npm run sim:replay -- --url http://127.0.0.1:5078`. `sim:scores` takes no argument: it reads `SIM_HUB_URL` and
`SIM_BAY` from the environment and the key from the bay PC's key file, with a key from the hosted server and with none from a hub
on this PC; see "Reading the scores" in the [collector README](../collector/README.md).

## Where the data is

`journal.jsonl` in the data folder: one line per accepted batch that changed something, only ever
appended to and `fsync`ed. A record the hub already holds exactly is left out, so posting a whole
copy twice adds nothing. To start empty, stop the hub first, then delete the folder. If the folder, its journal or the hub's lock is removed or replaced while the hub is running, the hub notices before the next shot is written, prints one line, and answers every later post 503 until it is restarted. After that, `GET /v0/rounds` shows what the journal's path holds, not what the hub had (and answers 503 if that journal cannot be read back at all; `/healthz` still answers 200). Tests use temporary folders outside the
repository.

Why leaving a record out is safe: the hub keeps a table of the records it knows the scores hold. A
record is left out only when its `ShotID` appears once in the post and the table holds exactly that
record, so the library would count it `unchanged` and change nothing, and a replay cannot differ
without it. When a post has any conflict, the hub forgets every `ShotID` of that post and writes
them in full next time. The replay test in `sim/hub/test` checks 250 seeded sequences of posts: a
restart must answer what the live hub answered.

## One hub per data folder

The hub takes a lock, a numbered file `hub.lock.<n>` in the data folder, before it opens the journal. A second hub on
the same folder refuses to start and changes nothing; give it its own folder with `SIM_HUB_DATA`. If a
hub was killed, its lock is stale: the next start sees the process is gone, replaces the lock and says so
in one line. A start that fails on the lock or on a busy port changes nothing in the folder (the folder itself may be created, for the lock), and the journal is read only after the port is bound; a request that arrives while it is being read gets 503 busy. The refusal names the lock file and the process id in it, and says that the process may be another program: a lock only holds an id, and after a restart of the PC that id can belong to anything. Stop nothing; delete the named lock file and start again. (A lock that names the starting process itself, with a token no hub here holds, is a leftover and is replaced with one line.) If a start ever refuses wrongly (for example the lock names a process id that now belongs to
some other program), make sure no hub is running (how to be sure: a hub's console window begins with the line `sim hub listening on http://127.0.0.1:<port>`, and the bay program's window never prints that line; `http://127.0.0.1:<port>/healthz` answers 200 only while a hub is running on that port, 5077 unless `SIM_HUB_PORT` is set, and 503 busy for the moment while a hub is still reading its journal at the start; if neither shows a hub, none is running) and delete the `hub.lock.<n>` file the message names from the data folder (any `hub.lock.tmp-*` leftover of a crash is removed by the next start; a plain `hub.lock` or `hub.lock.takeover` from an older build is ignored and may be deleted). The lock needs a file system that supports hard links (NTFS and ordinary Linux or macOS folders do; some network or removable drives do not): on one that does not, the hub refuses to start and says so, and `SIM_HUB_DATA` must point somewhere else.

## When the folder or the lock is removed under a running hub

A lock the hub cannot read is not a lost lock. If the lock file (or the journal) cannot be read or looked at for any reason other than "it is not there" or "it holds something else" (for example a backup or sync program is holding it open for a moment), the hub does not stop: that post is answered 503 busy (or 500 if its line was already written, in which case the line stays and sending the same post again adds and revises nothing: its records come back unchanged, and any conflicts the post itself holds are counted again), it prints one line saying it could not read the file, with the reason as far as the error tells it, and it looks again at the next post. The cost: posts are refused as busy while the other program holds the file; nothing is lost. The line is printed at the first look that cannot tell, and again each minute while it goes on (only when a post arrives; there is no timer and no line when it ends: the request log's 200 shows that). If busy lasts, look for the program that is holding the file (a backup, sync or scanner program) and check that the hub may still read its data folder; do not restart the hub while the console's last warning says the hub looks again at the next post, or takes posts again by itself (a start is refused while the lock cannot be read) and do not delete anything while a hub may be running. When the last warning says the hub takes no more shots (the "removed or replaced ... restart it" line, the "could not undo a failed write" line, or the "could not read its journal ... back" line), stop the hub and start it again. The bay program shows both as busy, so the hub's console is where to look. The reason the line gives depends on the error: EBUSY says another program may be holding the file; any other code says the hub cannot tell why (the file may be held, be part-way through being removed, or the hub may no longer have the right to read its data folder).

The look at the lock is made next to the write, not before the post's work: the hub does all of a post's work first (checks,
fingerprints, the library, the bytes of the line), then checks that the journal is still the file at its path and the lock is
still its own, then writes. The journal itself also refuses to write if its file is not the length it remembers (another writer
has added to it or cut it): it writes nothing, does not cut the file back (those bytes may be another hub's answered lines),
and the hub takes no more posts until restarted. A post that wrote nothing is answered 503; a post whose line was written and
then found lost is answered 500. The last look is made after the table is updated, just before the answer.

What can still be lost, measured on the development PC in two series (seven posts in all, two of them of 16.7 MB): from the look to
the first write call 3.5 to 15 microseconds; from the last look to the start of the answer 7.5 to 17 microseconds, and handing the
answer to the socket took 0.11 to 1.6 milliseconds. If the lock is removed inside the first gap, the line can still go in over the bytes of a second
hub that answered 200 in that gap, and the size check cannot see it if that hub's line had not yet reached the file; if it is
removed between the last look and the answer, one answered post is in a file that has lost its name. Both need another program to act
inside those gaps. The hub notices at the next post.

## Tests

`npm run test:sim` runs the library's tests, the hub's (`sim/hub/test`), the bay program's, and the database tests of the hosted server (`sim/db-test`, one file at a time). It needs `npm ci` in `sim/` and in `sim/db-test`; it fails with a plain message, not a skip, when one is missing.

A database test run ends and removes only the database it started itself. A run that is stopped from outside leaves its folder; `npm --prefix sim run db-leftovers` lists such folders (path, age, whether a process holds each) and removes nothing, and `npm --prefix sim run db-leftovers -- remove <path>` removes the one folder you name if no process holds it. See `sim/db-test/README.md`.
