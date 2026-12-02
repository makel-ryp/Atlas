# Setting up the hosted sim server on Railway

One page, in the order you do it. It holds no secret, no address and no project or environment name:
you type those in yourself.

**Read this first.** Every setting name below ("Root Directory", "Custom Start Command", "Healthcheck
Path", "Generate Domain", "Deploy Latest Commit", "Public Access", the config file path) is from Railway's docs as read on
2026-11-30, **not seen on screen**. If a name on your screen differs, trust the screen and tell whoever
reads this next. Nothing here has been run on Railway or on Linux: the first deploy is the first run
there. What the code does is in [README.md](README.md) and [API.md](API.md) (version 1).

## 1. The database

In the project, have one Postgres database service (this note calls it `Postgres`; if yours is named
otherwise, use its name in step 4). **It must be Postgres 14 or later:** the server sets `idle_session_timeout` on its writer session (so a dead writer's lock is let go, step 3), and that setting does not exist before 14. A database that is older refuses it. The server then prints one plain line and ends (exit code 1), and the restart policy of step 3 ("Restart policy: Always") starts it again, so **the deploy log shows the same line at every start**, in a loop (the order of the second and third lines can differ):

```
hosted: listening, waiting for the writer lock
sim hub (hosted) listening on port <n>
hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later
hosted: listening, waiting for the writer lock
sim hub (hosted) listening on port <n>
hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later
```

The health check never passes (`/healthz` answers `503` until the writer session's settings have been taken once, and below the floor they never are), so the deploy never goes live and an earlier deploy, if there is one, keeps running. **The cure is a database of Postgres 14 or later, not a redeploy**: deploying again, or restarting, only prints the same lines again, and nothing is wrong with this service's own settings.

**Never add Public Access (a public address) to it**, and check that
it has none: a new Railway Postgres may come with a public address (a TCP proxy) already switched on.
Open the database service's settings, find its networking section, and if a public address or a TCP
proxy is listed there, remove it. Only then go on. (Those names are from Railway's docs as recalled, not
seen on screen.) Once that check is done, the database is private: the server reaches it over the
project's private network, and so does the key command (step 7). The server makes its own tables when
they are missing.

## 2. The service

New service, from the GitHub repo, on the branch **`forge-port`** (after the card is merged there).

## 3. Its settings

- **Root Directory:** `/sim`. Railway then builds only that folder: it has its own `package.json` and
  lock file. The running server needs only `pg` and `tsx` (a test fails if any source it runs imports
  another package). A plain `npm ci` in that folder also installs `typescript` and two type packages,
  which the server never loads; `npm ci --omit=dev` does not. Which of the two Railway runs was not
  seen. The test database is never installed here (it has its own package, `sim/db-test`).
- **Start command:** `npm start`. Type it in; do not rely on Railway to guess it.
- **Health check path:** `/healthz`. It answers `200` when the server's last look at its database
  worked (it looks every 3 seconds, and once before it prints `sim hub (hosted) listening on port <n>` (its first line, `hosted: listening, waiting for the writer lock`, comes before that look; the port is open
  during that first look, and the check answers `503` until a look has worked) and `503` when it did
  not; it makes no database query for a request. **It also answers `503` while the server is ending, and until the writer session's settings have been taken once**
  (below the Postgres floor of step 1 they never are: the server ends 0.1 s after it starts, and no check passes in that window, so a deploy on an older database never goes live). It answers `200` even while a second copy waits for the first
  to end, which is what a redeploy needs: a copy that waits for the writer lock has taken its settings and is healthy.
- **The config file path:** leave it empty. The repository's root has a settings file for another
  service (see step 9).
- **Automatic deployments: off** on the connected branch, so a merge into `forge-port` is not a release
  by itself. A deploy is then started by hand: on the service, **Deploy Latest Commit**.
- **Restart policy: Always.** The server ends itself (exit code 1) when a write to its database fails or
  its outcome is not known, and relies on Railway to start it again, which then reads the truth back.
  This is also what brings the server back from a database that stops answering without disconnecting:
  every wait on the database has a deadline (a post's write 5 s, the idle writer's ping 5 s, a key lookup 3 s;
  the full list is in the hub README), and a writer past its deadline ends the process, so without the restart
  nothing would start it again. **A dead writer's database lock is let go, and a new copy takes it, within 20 seconds in every case below, each on a database that holds the limit that case rests on (the longest is 19)**: for an idle, an idle-in-transaction and an active session (an active one is a writer that died while the database was sending it a large answer), for a statement still running or waiting inside the database (a write waiting on a lock, a slow statement), and for a statement being received from a writer that vanished mid-send. Every way a writer's session can outlive its process is ended by the database, not by us, and each has a number. The server sets `tcp_keepalives_idle` 10, `tcp_keepalives_interval` 5, `tcp_keepalives_count` 3,
  `idle_in_transaction_session_timeout` 10 s, `idle_session_timeout` 12 s, `tcp_user_timeout` 12 s, `statement_timeout` 5 s, `lock_timeout` 3 s and `client_connection_check_interval` 2 s on its own session (`idle_session_timeout` needs Postgres 14 or later and is what sets the floor; `statement_timeout` and `lock_timeout` are older (every Postgres since 9.3); `tcp_user_timeout` needs 12 or later and acts only on a Linux database, and a Windows one reads it back as 0; `client_connection_check_interval` needs 14 or later and is a Linux setting: a Windows database refuses any value but 0, and then the server runs without it and says so in the deploy log, and it is never claimed to act there).
  The sums, with a second copy's next try every 2 s. **Each case is counted from where its count starts:** idle and idle in a transaction from the session's last answer; a statement running, waiting or sending its answer from the start of the statement it is stuck in (it may run up to 5 s before its first byte, and `tcp_user_timeout`'s own clock starts only at the first unacknowledged byte, so the statement's own time before its first byte is part of that row's sum); a statement being received from the last byte the database received of it. Idle 12 + 2 = 14 s; idle in a transaction 10 + 2 = 12 s; an active session (an answer nobody acknowledges, `tcp_user_timeout`; only a page of the read-back is large enough) 5 + 12 + 2 = 19 s; a statement running or waiting inside a transaction (a post write) 5 + 10 (the aborted transaction it leaves) + 2 = 17 s; outside a transaction (the ping, a read-back page) 5 + 12 + 2 = 19 s; a statement being received from a writer that vanished mid-send (the keepalive look at 10 s and every 5 s after it: 10 + 5 = 15 s) 15 + 2 = 17 s.
  Which limit each case rests on: the idle, the idle-in-transaction and the two statement cases rest on `idle_session_timeout`, `idle_in_transaction_session_timeout` and `statement_timeout` (which every Postgres 14 or later holds); **the case of an answer nobody acknowledges (19 s) rests on `tcp_user_timeout`, which a Linux database holds and a Windows one does not**, so on a database that does not hold it that case has no bound of its own (the keepalives alone take 25 s): the deploy log's line `hosted: session limits: tcp_user_timeout held|NOT held` says which. **The case of a statement being received from a writer that vanished mid-send** (the database is reading a large post's later messages after the first arrived, and the writer's host is gone) is not idle, so neither idle limit ends it, and Postgres holds a query cancel while it reads a message, so `statement_timeout` does not end it either: it rests on the keepalives together with `tcp_user_timeout`. Where the database holds `tcp_user_timeout`, Linux closes the connection at the first keepalive look at which the user timeout has run out (the looks are at 10 s, then every 5 s), so 10 + 5 = 15 s after the last byte received, and 15 + 2 = 17 s with the second copy's try. **Where it is not held**, the keepalives alone take 10 + 3 x 5 = 25 s, and 25 + 2 = 27 s, outside the 20 seconds: **the claim does not cover that case on a database that does not hold `tcp_user_timeout`**. This row is reasoned from how Postgres and Linux behave, not from a run: nothing was run on Linux, and this PC's Windows database cannot show it. A new copy waits for at most that long, answering `503 busy`, and then takes over. **What was shown, and where:** on this PC's Windows database, with scaled-down numbers (tests H1 to H3, and tests H11 to H13, H15 and H16: a second copy took the lock from a writer behind a silent network, and from a writer whose statement a lock or a sleep held inside the database; H15 shows `lock_timeout` ending a lock wait alone, with the database's own lock-timeout error; H16 shows the longest case, a statement held outside a transaction, then idle); the sums are arithmetic of the defaults (tests D4 and H10); the case of a statement being received is shown by no test, on any database.
  The release of `tcp_user_timeout` and of `client_connection_check_interval` was not run on Linux or on Railway: **a Windows database cannot hold them, and nothing was run on Railway's database.** The first deploy's handoff check (step 7) is the owner's part of that, and says what it proves and what it does not. `statement_timeout` also cuts a statement that is merely slow. **Every statement of the writer reads or writes a bounded amount, set so that at a stated slowest rate it ends well inside the 5 s:** a page of the read-back at start is at most 200 posts and at most 32 MiB of posts (`READ_BACK_PAGE_BYTES`; a lone post is always read, and the largest post the server takes is 16 MiB, so a page is over the 32 MiB only when it is one post), and at an assumed slowest 20 MB/s from the database to the server (a 160 Mbit/s link, about 25 times slower than the 490 MB/s measured on this PC's loopback) 32 MiB takes 1.7 s, a third of the 5 s (tests PG1 to PG3). The page's own statement reads only the posts that fit that budget: the sizes are read first, without the posts' text. The other writer statements: a post's write is one post of at most 16 MiB (0.8 s at that rate) and the bay's one small row in one transaction; the bays' state is read back in one statement, one row of about 250 bytes for each bay that has an enrolled key (10,000 bays would be 2.5 MB); the writer lock, the tables, the session settings and the ping carry a few bytes. If a page still cannot be read in 5 s (a database that sends this server less than about 6 MB/s, or one that is overloaded), **every start ends with the deploy log line `hosted server is ending: could not read the posts back (57014)`, and the same line follows every restart**, because each start reads the same first page: it does not clear by itself unless the database speeds up. What the owner does: look at the database service's load, memory and disk in Railway first; if the database is healthy and the line still repeats, the page budget is too large for that link, which is a change to the code (`READ_BACK_PAGE_BYTES` in `sim/hub/src/hosted.ts`) and not a setting: tell whoever works next, with that line.
  **A slow but healthy database is a named limit, 5 seconds:** a post that takes more than 5 seconds to commit, or an idle ping that takes more than 5 seconds to answer, ends the server and
  the bay program sends the post again. Repeated slow commits look like a service that restarts in a loop:
  the deploy log shows `hosted server is ending: a commit failed or its outcome is not known (DEADLINE)` (or `hosted server is ending: the writer connection did not answer a ping (DEADLINE)`), then the
  start lines of step 5 again, each start reading every post back. If you see that loop, look at the database
  service's load, memory and disk in Railway first; the bay programs keep their posts and send them again once the
  server stays up. A page of the read-back that cannot be read in time is not this case: it has its own line, `hosted server is ending: could not read the posts back (57014)`, and its own loop, which does not clear by itself (the paragraph above on the page bound says what the owner does).
  With **On Failure** and a cap on retries, a database outage longer than those retries leaves the service
  stopped until someone presses **Deploy Latest Commit**. If your plan does not offer Always, choose On
  Failure with the highest number of retries it allows, and after any database outage check that the
  service is running again. These names were not read in Railway's docs for this card and are not seen on
  screen: trust the screen.

## 4. The one variable

On the service, one variable: `SIM_HUB_DATABASE_URL`, as a **reference** to the database service's
`DATABASE_URL`, written `${{Postgres.DATABASE_URL}}` when that service is named `Postgres`. Do not paste
the address itself. With this variable set, `npm start` runs the hosted server. Without it, or with it
empty (a reference that resolved to nothing), the start is refused and nothing listens, with one line in
the deploy log (Railway sets `PORT` itself; the lines are word for word):

- the variable missing: `PORT is set but SIM_HUB_DATABASE_URL is not: a hosted start needs the database address (see sim/hub/RAILWAY.md); the hub of one PC does not use PORT`
- the variable empty: `SIM_HUB_DATABASE_URL is set but empty: set it to the database address, or remove it to start the hub of this PC`

The hub that listens on one PC only starts only when neither `SIM_HUB_DATABASE_URL` nor `PORT` is set.
It listens on `127.0.0.1:5077`, so on Railway its health check could never pass; if a deploy log ever
shows `sim hub listening on http://127.0.0.1:5077 (this PC only, no sign-in)`, the hosted server is
not what is running: check this step.

## 5. The first deploy

Deploy it (**Deploy Latest Commit**). Then look at, in this order:

1. **The build log:** the Node version it picked (the package asks for 22.12 or later), and that it
   installed with `npm ci` inside `sim/` and found no error.
2. **The deploy log:** these lines: `hosted: listening, waiting for the writer lock`,
   `sim hub (hosted) listening on port <n>`, `hosted: connected to the database, waiting for the writer
   lock`, `hosted: holding the writer lock, reading posts back`, then `hosted: ready, 0 posts read back
   for 0 bays` (the number of posts is 0 only on the very first deploy). Also, once after each start, `hosted: session limits: tcp_user_timeout held, client_connection_check_interval held (a limit the database does not hold is not in force; the other limits are)`:
   on Railway's Postgres (Linux) both should say `held`; a `NOT held` means that database cannot hold that limit, so that limit is not in force, and nothing ends the server for it (see step 3 and the handoff check in step 7). What that costs differs: a `tcp_user_timeout` that is NOT held leaves the case of an answer nobody acknowledges without a bound of its own (and a statement being received at 27 s, outside the 20 seconds); a `client_connection_check_interval` that is NOT held only loses the early notice: `statement_timeout` still ends the statement. A line `hosted: database not ready (<code>), trying again` means the variable in step 4
   does not reach the database: check the reference and the service name. The line `hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later` means the database is older than 14 (step 1). One of the lines of step 4
   instead means the variable is missing or empty.
3. **The health check passes** and the deploy goes live. If it never passes although the log says
   "listening": the server listens on all IPv4 addresses (`0.0.0.0`) only, not on IPv6, and this was not
   tested on Railway. If Railway's check or its private network needs IPv6, say so; the fix is one line
   in the server, not a setting.

The service has no public address yet: that is the next step.

## 6. A public address

Only now, after the first deploy: **Generate Domain** on the service. If Railway asks which port, type
the number `<n>` from the deploy log's line `sim hub (hosted) listening on port <n>` (step 5). Railway
sets `PORT` itself and the server reads it; nothing else is needed from you.

Then check that **a request over `https` is answered.** Open `https://<the generated domain>/healthz` in a
browser: `{"ok":true}`. (That shows the server is up, not that it is ready to write: the readiness check of step 7 does that.) Any other address, with no key, answers `401`: that is right, and shows the server
(not Railway's own error page) is answering. If instead Railway's own error page shows (it says the
application did not respond) while the health check in step 5 passed, the most likely cause is a wrong
port on the domain: the health check reaches the server on `PORT`, the public address on the port you
typed. Change the domain's port, in the service's networking settings, to the number from the
`listening on port <n>` line, and open the address again. Only if the port is right is IPv6 the next
thing to look at (step 5, check 3).

## 7. The bay's key

**The rule: a key is never shown, typed, carried or put in a command.** The bay PC makes its own key and keeps
it in one file; you enrol only the key's fingerprint, from your own computer, so enrolment stays under your control.
**The bay PC is never signed in to Railway or to GitHub**, and the key is never made in the service's shell.

**a. Get the bay PC ready.** It needs Node 22.12 or later (`node -v` in a Command Prompt shows the version; it must
say `v22.12` or a later number) and a copy of this repository in a folder of your choice (this page calls it
`<the copy>`; `cd /d <the copy>` takes a Command Prompt there). **The copy comes by zip download only:** on your own computer, signed in to GitHub as
yourself, open the repository's page and **switch the page to the branch `forge-port`** (the branch list at the top left of the file list) **before** you choose Code and Download ZIP: the default branch has no `sim` folder, and `npm run sim:bay-key` would then answer that the script is missing. Carry the file to the bay PC (a memory stick, for example) and unpack it there. **To tell the copy is the right one:** the unpacked folder has a `sim` folder, and the root `package.json` names `sim:bay-key`.
Do not use `git clone` on the bay PC and do not sign in to GitHub there: a clone keeps a sign-in in the Windows
Credential Manager, and a sign-in on the bay PC is exactly what this route avoids. The zip keeps nothing. In
`<the copy>`, once, and again after the copy is updated:

```
npm ci
```

**b. Make the key, on the bay PC.** In a Command Prompt, in `<the copy>`, as the Windows user who runs GSPro:

```
npm run sim:bay-key
```

The command makes 32 random bytes itself and stores them as the key in one file, `AtlasSimBay\bay-key` under that user's
`%LOCALAPPDATA%` folder: inside that Windows user's own profile, outside the data folder and outside `<the copy>`, readable
only by that user, the administrators and SYSTEM. It **never shows the key**. It prints where it wrote the file, the **full fingerprint**
(SHA-256 of the key, 64 hexadecimal characters) and the **check value** (the first 8 characters of the fingerprint). Run again, it
makes a new key, replaces the file and says so (the old key stays enrolled on the server until you withdraw it, see "Replacing a key" below).
`npm run sim:bay-key -- remove` removes the file, with one plain line. The key is never an argument, a setting or a
line in the window: there is nothing to type and nothing to clear from the window's history.

**c. Carry the FULL fingerprint to your own computer by a way you trust for that bay.** Read it off that bay PC's screen
yourself, or take a photo of the screen yourself. A line of chat or an email is acceptable for a fingerprint only if you are sure it came from that PC, because
**a swapped fingerprint would enrol someone else's key for that bay.** The fingerprint is not a secret (it opens nothing), but it
must be the right one. **Compare all 64 characters** with what the bay PC shows before you enrol it: not the first few.

**d. Enrol it, on your own computer.** Open a shell in the service (Railway's command-line tool has `railway ssh` for that; from its
docs, not seen), **from your own computer, where you are signed in as yourself: never from the bay PC.** In the folder that holds the
service's `package.json`:

```
npm run keys -- add <bay> <fingerprint>
npm run keys -- list
npm run keys -- withdraw <bay> [<number>]
```

`<bay>` is 1 to 32 lower-case letters, digits and hyphens. `add` takes only a full fingerprint (exactly 64 hexadecimal characters); it refuses one that is
too short, too long or not hexadecimal, one that is already enrolled (for any bay), and the bay name `zz-check`, which only the readiness check may hold a key for. It prints the bay, the key
number and the check value, never more: `key <n> enrolled for bay <bay>, check value <8 characters>.` The server keeps only fingerprints, so a lost key is withdrawn and a new one made on the bay PC.
**A fingerprint is enrolled once, for good:** a withdrawn key counts too, so if you `add` a fingerprint for the wrong bay and withdraw it, `add <the right bay> <the same fingerprint>` is refused as well (the line says so, and never shows the fingerprint). The next step is to make a new key on the bay PC with `npm run sim:bay-key`, carry and compare its full fingerprint, and `add` that one.
A bay can hold two live keys, so a new key can be in use before the old one is withdrawn; with two, `withdraw` needs the number from `list`. A withdrawn key is refused from the
next request on, with no restart. (`npm run keys -- make` was removed: the key command makes no key and prints none; the set-up command makes keys that begin with a letter or a digit, so they are plain to type, and a server takes a key that begins with `-` or `_` all the same.)

**e. Check the check value.** `list` shows, beside each key, its number, its check value and its dates, never a key and never a whole
fingerprint. Compare the check value on the line you just enrolled with the one the bay PC printed. (The check value is not a credential:
it is 32 bits of a one-way hash of a 256-bit random key, so it neither opens the server nor helps guess the key.)

**f. Start the bay program (step 8), then run the readiness check (below).**

**A wrong enrolment is undone by `withdraw`.** If the fingerprint you enrolled was not that bay's (a wrong bay name, a swapped fingerprint), find the key in `npm run keys -- list`
by its bay and its check value, and run `npm run keys -- withdraw <bay> <number>` with that number. A key that is withdrawn is refused from its next request.
A `401` from the readiness check or from the bay program only shows that the real bay's key was refused; it does not undo the enrolment of a wrong key, so compare before you enrol.
**A fingerprint is enrolled once, for good, and a withdrawn key counts too:** `add <the right bay> <the same fingerprint>` is refused after the withdrawal. The next step is to make a new key on the bay PC with `npm run sim:bay-key`, carry and compare its full fingerprint, and `add` that one.

**Replacing a key** (a key that may have been seen, or a new bay PC): on the bay PC run `npm run sim:bay-key` again (it replaces the file; the running program
keeps the old key in memory until it is restarted); carry the new fingerprint and `add` it as above (the bay then has two live keys, both work); stop and start the
bay program and see the new key accepted by **a keyed read on that bay PC**: run `npm run sim:scores` there (it reads the same key file, and a scorecard, not a `401`, shows the server accepts the new key). Not by the readiness check (the readiness check uses its own test key and says nothing about the bay's new one), and not by `server=up` (`server=up` needs a shot to be played); **only then** `withdraw <bay> <the old number>`. Until you do, the old key stays live on the server; on the bay PC the old key is gone from the disk
once the file is replaced, and the old key then lives only in the running program's memory until that program is restarted.

**The readiness check.** `/healthz` is not writer readiness: a server that is still waiting for the writer lock (a rollout) answers it `200`. After the first key, and after every redeploy,
in the service's shell on your own computer:

```
npm run check -- https://<the generated domain>
```

It makes a temporary key for the test bay `zz-check`, in memory, never printed; posts one made-up shot (the player `ZZTEST-CHECK-<8 characters>`) as post 1 of a new stream for that bay; reads it back with the key; and withdraws the key,
also when a step fails or you press Ctrl+C. It also withdraws a key an earlier check that died left behind. It accepts `https` and `http` on this computer only, never follows a redirect, and every wait has a deadline. It never prints a key or a
fingerprint, and it never touches a real bay's stream or view. **It passes only when its test key is confirmed withdrawn:** after the withdrawal it reads `sim_keys` (the table of keys) and finds no live key for `zz-check`; a withdrawal statement that did not throw is not enough.

- **A pass** is one line, exit code 0: `writer ready: a test shot was committed and read back`. It also means no key for `zz-check` is live.
- **A fail** is one line with the status, exit code 1 (for example `check failed (503): the server is not ready to take a post ...`). A `503` after a redeploy usually means the new copy is
  still waiting for the writer lock or reading its posts back: wait a minute and run it again; if it stays, read the deploy log (step 5). `401` means the address is not served from this database. `no answer` means nothing answered in time.
- **A fail that is about the key** is exit code 1 and one line: `check failed (test key not withdrawn): the test shot was committed and read back, but the test key may still be live (it opens only the reserved test bay zz-check, nothing else): run npm run check again once the database answers; it withdraws any leftover test key when it starts, and it passes only when none is live`.
  The shot was committed and read back, but the check could not confirm the withdrawal (the database stopped answering just then, or the withdrawal did not take). The key opens only the reserved test bay `zz-check` and nothing a bay uses. **What you do:** run `npm run check` again once the database answers: the next check withdraws it at its start, and its own pass proves none is live. (The reserved bay refuses a hand withdrawal, `npm run keys -- withdraw zz-check`, so the next check is the step.) If the check fails for another reason and the withdrawal cannot be confirmed, a second line says the same about the key. An enrol whose answer was lost (its deadline ran out, or the check was stopped while it was in flight) counts as enrolled: the check shuts the key's fingerprint in `sim_keys`, already withdrawn, before it withdraws and reads, so an enrol that reaches the table later is refused by the table and cannot leave a live key.
- **The cost:** one small row per check (the post) stays for ever under the bay name `zz-check`, with its stream; nothing else does (the key is withdrawn).

**The handoff check (once, on the first deploy, after the first readiness check has passed).** It tests the one thing the owner can test on the hosting service's own database: that a second copy takes the writer lock from the first on it. It takes about five minutes.

1. In the running deployment's deploy log, find the line `hosted: session limits: ...` (step 5). Write down what it says for `tcp_user_timeout` and for `client_connection_check_interval`.
2. Press **Deploy Latest Commit** again (the same commit). Railway starts a new copy; it answers `/healthz` `200` and everything else `503 busy` while it waits (step 3), and when it is healthy Railway stops the old one.
3. Open the new deployment's log and the old deployment's log. **Time two things in seconds:** from the moment the old deployment's status changed to stopped (take the time from its status; **the server itself prints no line when it is stopped**, so its last log line may be minutes old and is not the moment it stopped; a stop line of the hosting service's own was not seen for this card, so do not look for one) to the new log's line `hosted: holding the writer lock, reading posts back`; and from that line to `hosted: ready, <n> posts read back for <m> bays`.
4. As soon as the old deployment has stopped, run `npm run check -- https://<the generated domain>` every few seconds and time the first pass, from the same moment, the old deployment's status change.

- **A pass is:** the new copy holds the writer lock within 20 seconds of the old deployment's status change to stopped (a clean handoff is usually within 2 seconds, the new copy's next try, plus the read-back), the first check pass comes within a few seconds after `ready`, the new log shows no `hosted server is ending` line, and the two session-limit lines you wrote down say `held` for Railway's Linux database.
- **A fail is:** the new copy still answers `503 busy` (and `npm run check` still says `check failed (503)`) after 20 seconds, or the new log shows `hosted server is ending`, or the service restarts in a loop (step 3). Do not point a bay at it. Look at the deploy log (step 5) and at the database service first; if the writer lock seems stuck, restarting the database service in Railway ends the dead session and frees the lock; tell whoever works on this next.
- **What it proves:** that on Railway's database a second copy takes the writer lock from a copy that ended, within the time above, and (from the log line) which of the two Linux-only limits that database holds.
- **What it does not prove:** a redeploy ends the old copy cleanly, which is not a dead writer: a copy that ends closes its connection, so the database lets go of the lock at once and the settings that give the 20 seconds are not what freed it. **Nothing on Railway can make a dead writer.** Stopping or crashing the service ends its process, and the operating system then closes its connections, which the database sees at once; a dead writer is a network that stops carrying packets, or a host that disappears, and neither can be made from Railway's screens. So the 20 seconds for a dead writer is shown only by the tests on a Windows database (tests H1 to H3, and tests H11, H12 and H13, with scaled-down numbers) and by the arithmetic of the settings (tests D4 and H10); it was not run on Linux or on Railway, and this check does not change that. What this check does show is that the limits which produce those seconds are in force on the hosting service's database, as far as the log line says, and that a handoff works there.

## 8. The bay PC

Everything here is typed on the bay PC, in a **Command Prompt** (not PowerShell), as the Windows user
who runs GSPro, after step 7 (its parts a to e). Nothing here has been run on a bay PC; the first time is yours.
After the copy is updated, run `npm ci` again in `<the copy>`.

**A new, empty data folder, for the first start with a key.** The bay program keeps its own data
folder, and a data folder belongs to one server address and one bay for good. If it has already sent
shots to a hub on this PC (the folder the program uses when you set nothing is the one such a run uses), or
was used before it recorded where it sends to, it is refused at start when you point it at this server, because the shots it has
already sent would never reach the server. So give it a folder that does not exist yet (the program
makes it); the old one is left as it is, not deleted. The new folder sends only the shots that GSPro's
round file holds when the program starts: a round that only the hub on this PC holds (one GSPro's file no
longer has) is **not copied to the server** and stays on that hub. A later change of server address or
bay needs another new folder again.

**The settings, once.** In the Command Prompt, one line each (the last one has its quotes, because a
folder name may hold a space; `%USERPROFILE%` is the signed-in user's own folder, and `sim-bay-data` a
name for the new folder). **There is no line for the key:** the program reads it from its file (step 7, b).

```
setx SIM_HUB_URL https://<the generated domain>
setx SIM_BAY <bay>
setx SIM_COLLECTOR_DATA "%USERPROFILE%\sim-bay-data"
```

`setx` stores each value for that Windows user, so every window opened afterwards has it, and it
survives a restart of the PC. A window that is already open does not: **open a new Command Prompt
after the three lines.** `setx` must say that it saved the value; an error, or its help text, means it
did not. To check, in the new window: `echo %SIM_HUB_URL%`, `echo %SIM_BAY%` and
`echo %SIM_COLLECTOR_DATA%`. The settings are described in the [collector README](../collector/README.md).
**A `SIM_BAY_KEY` setting left from an older version of this page** makes the program refuse to start (with one line that says
so): clear it with `setx SIM_BAY_KEY ""` in a Command Prompt, open a new window, and ask for that key to be withdrawn (step 7), because it sat in that user's settings.

**The cost of that, plainly.** The key sits in a file in that Windows user's own folder, readable only by that user, the administrators and SYSTEM, and any
program that user runs can read it, and anyone who can use this PC as that user can read it. It is not
in a file of the repository, not in the data folder, not in a setting and not in a window. A key that may have been seen by anyone else is withdrawn (step 7) and a
new one made on the bay PC.

**Start it.** In a new Command Prompt, in `<the copy>`:

```
npm run sim:collector
```

It prints `sim collector started: reads the GSPro round file, never writes it, sends to the server as bay <bay>`,
the name of the round file it watches, and then one line of counts and states whenever one changes, for
example `copies=12 queued=9 sent=9 refused=0 pending=0 server=up file=ok`. Leave that window open while
GSPro runs; Ctrl+C stops it. Play a hole: the counts move and `server=up` stays. The program reads the key file when it starts. A missing, empty or
misshapen file, or `SIM_BAY_KEY` set as well, is a refused start with one plain line that holds nothing of the file.

**After the PC restarts, start the program again by hand** (the same line, in a new Command Prompt, in
`<the copy>`): the three settings survive a restart, the program does not start itself. Ctrl+C lets go of
its data folder's lock; a program that was ended in any other way (a closed window, a restart) leaves the
lock, and the next start replaces it and prints one line first, `sim collector: the copy that held this
data folder (process <n>) is gone; its lock was replaced`.

**The uplink a bay needs.** Most posts are small (the recorded round's are at most about 62 KB). The program
gives each post 10 seconds plus 1 second for every whole 64 KiB of its body (a part of 64 KiB is not counted),
at most 55 seconds, from the call that sends it to the end of the answer, so the time also covers making the
connection and, on `https`, the handshake. It cuts a post that is not yet out at 1 MiB (or 200 records): a
post of exactly 1 MiB has 26 seconds, one a byte under has 25, and that is the worst case, its body alone
needing 0.336 Mbit/s, so about 0.36 Mbit/s is enough for it, with a margin for the headers, the connection
and the answer.
A post that cannot finish in its time is not lost: the status says `server=down` although the server is
up (the program cannot tell a slow uplink from no connection), and the same post is tried again after
1, 2, 4 ... at most 30 seconds, so nothing after it is sent until it gets through. One record larger than
1 MiB goes alone, and the server ends a body that is not complete 30 seconds after its headers (the program
shows `down` or `server=refusing-408`, whichever of the answer and the close reaches it first): a 2 MiB record needs about 0.56 Mbit/s, and the largest record the server
takes (just under 16 MiB) about 4.5 Mbit/s. A record that never gets through holds back the shots after
it, and the program shows `down` or `refusing-408` for as long as that lasts; the collector README has
the details.

If it does not start, it prints a line, `sim collector did not start: ` and the reason, and ends (that
can be the second line: after a program that was ended by force, the line about its lock being replaced
comes first). Four of the reasons are about the key: `SIM_BAY_KEY` is set in the environment, there is no key file, the key file is empty, or it is not a key the program can send (the line holds nothing of the file; make the key again with `npm run sim:bay-key` and enrol it, step 7). Two of the reasons are about the data folder (the line also says to stop the program and move the data
folder aside; here that means: choose another new folder name in the last `setx` line, open a new window
and start again. A new folder is a new stream, which the hosted server takes as a takeover, and it re-reads only what GSPro's file still holds):

- `This data folder has already sent shots to another server address or another bay than the ones set now (SIM_HUB_URL, SIM_BAY). A data folder belongs to one server and one bay for good. Stop the program and move the data folder aside (it may hold shots not yet sent), then start again.`
- `This data folder has sent or queued shots, but it was used before it recorded where it sends to (for example by a hub on this PC), so it cannot be used for a server with a key: the shots it has already sent would never reach that server. Stop the program and move the data folder aside (it may hold shots not yet sent), then start again.`

**Read the scores.** In another new Command Prompt, in `<the copy>`:

```
npm run sim:scores
```

It reads the same settings and the same key file (never from what you type after the command: it refuses any
argument, so nothing secret is ever in the window's history), asks the server for this bay's rounds and
prints the scorecard, one line per player per round, as the other tools print one. On any answer but
a good one it prints the status number and one plain line, nothing of the answer and never the key
or the address: `401` is the key not accepted, `403` the key is for another bay, `503` the server is
busy or not ready, a `3xx` a redirect (never followed), and a line that says no answer came when
nothing was reachable.

**A new key may be answered `busy` for a few seconds.** The server tells a key it already knows from any
other: a key made a moment ago is unknown to it for up to 5 seconds, and unknown keys share a small lane of
2 lookups. If the server is at that moment under a flood of wrong keys, the new key's first requests may be
answered `503 busy` (the program shows `server=busy` and tries again by itself); it clears in seconds.

**What the three status words in the program's lines mean** (the others are in the collector README):

- `key-refused`: the server answered `401`: it does not accept this key (wrong, or withdrawn). The key
  file on this PC is not what was enrolled: make a new key with `npm run sim:bay-key` and enrol it (step 7), then restart the program.
- `wrong-bay`: the server answered `403`: the key is for another bay than `SIM_BAY`. Check `SIM_BAY`.
- `folder-refused`: the server answered `409`: it does not expect this data folder. Nothing more is
  sent until the program is restarted; it keeps reading GSPro's file. **Stop it, and do not start with an empty folder yet.** If two copies of the program ever ran on this
  GSPro file, follow "If something went wrong" in the collector README: stop both, keep both data folders, choose exactly one copy, and reconcile before any stream is replaced.
  A new, empty folder is only for a folder the server refuses at start, or one put back from a copy. To tell which folder the server accepts: a folder with nothing to send stays `unknown` until a shot is played (it shows neither `server=up` nor `folder-refused`), and a wrong choice is refused at its next post, with the line that sends you back here; nothing is lost either way.

## 9. A note on Railway's settings files

Railway's "config as code" files (`railway.json`, `railway.toml`) are deprecated: from its docs, a new
service cannot use them and they stop being read on 2027-01-01. So **nothing here uses one**, and the
settings above are typed into Railway. The repository's root has a `railway.json` for another service:
this service does not rely on it; if the first build log shows that service's start command or health
check path being applied to this one, stop and ask. Railway's replacement, `.railway/railway.ts`, is
applied with its command-line tool and not read on deploy; whether to use it is your call, and nothing
here is built on it.

## 10. After every redeploy

`/healthz` answers `200` even while a new copy is only waiting for the writer lock, so it is not writer readiness. After every redeploy, and after the first key, run the check from step 7, in the service's shell on your own computer:

```
npm run check -- https://<the generated domain>
```

- **A pass** is one line: `writer ready: a test shot was committed and read back` (exit code 0). The new copy holds the writer lock, a post was committed and read back with a key, and the check's test key is confirmed withdrawn (no key for `zz-check` is live).
- **A fail** is one line with the status, for example `check failed (503): ...` (exit code 1). Wait a minute and run it again; if it stays, read the deploy log (step 5) for the lines of a server that is not ready, and do not point the bay programs at it.
- `check failed (test key not withdrawn): the test shot was committed and read back, but the test key may still be live ...` (exit code 1) is not a pass: run `npm run check` again once the database answers (step 7).
- One small row per check stays for ever under the test bay `zz-check`; the key the check makes is withdrawn every time, and the check confirms it by reading `sim_keys`.

Also verify a keyed read for a real bay with `npm run sim:scores` on its PC (the bay program's lines show `server=up`).
