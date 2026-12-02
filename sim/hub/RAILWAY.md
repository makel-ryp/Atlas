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
otherwise, use its name in step 4). **Never add Public Access (a public address) to it**, and check that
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
  not; it makes no database query for a request. It answers `200` even while a second copy waits for the first
  to end, which is what a redeploy needs.
- **The config file path:** leave it empty. The repository's root has a settings file for another
  service (see step 9).
- **Automatic deployments: off** on the connected branch, so a merge into `forge-port` is not a release
  by itself. A deploy is then started by hand: on the service, **Deploy Latest Commit**.
- **Restart policy: Always.** The server ends itself (exit code 1) when a write to its database fails or
  its outcome is not known, and relies on Railway to start it again, which then reads the truth back.
  This is also what brings the server back from a database that stops answering without disconnecting:
  every wait on the database has a deadline (a post's write 5 s, the idle writer's ping 2 s, a key lookup 3 s;
  the full list is in the hub README), and a writer past its deadline ends the process, so without the restart
  nothing would start it again. **The time within which a dead writer's database lock is let go is 20
  seconds**: the server sets `tcp_keepalives_idle` 10, `tcp_keepalives_interval` 5, `tcp_keepalives_count` 3,
  `idle_in_transaction_session_timeout` 10 s and `idle_session_timeout` 15 s on its own session (needs Postgres 14
  or later), so a new copy waits for at most that long, answering `503 busy`, and then takes over.
  **A slow but healthy database is a named limit:** a commit that takes more than 5 seconds ends the server and
  the bay program sends the post again. Repeated slow commits look like a service that restarts in a loop:
  the deploy log shows `hosted server is ending: a commit failed or its outcome is not known (DEADLINE)`, then the
  start lines of step 5 again, each start reading every post back. If you see that loop, look at the database
  service's load, memory and disk in Railway first; the bay programs keep their posts and send them again once the
  server stays up.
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
   for 0 bays` (the number of posts is 0 only on the very first deploy). A line `hosted: database not ready (<code>), trying again` means the variable in step 4
   does not reach the database: check the reference and the service name. One of the lines of step 4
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
browser: `{"ok":true}`. Any other address, with no key, answers `401`: that is right, and shows the server
(not Railway's own error page) is answering. If instead Railway's own error page shows (it says the
application did not respond) while the health check in step 5 passed, the most likely cause is a wrong
port on the domain: the health check reaches the server on `PORT`, the public address on the port you
typed. Change the domain's port, in the service's networking settings, to the number from the
`listening on port <n>` line, and open the address again. Only if the port is right is IPv6 the next
thing to look at (step 5, check 3).

## 7. The first key

A key is made by a command that reads `SIM_HUB_DATABASE_URL`. Run it inside the running service, where
that variable is set and the database is private (once the check in step 1 is done): open a shell in
the service (Railway's command-line tool has `railway ssh` for that; again from its docs, not seen), then, in the folder that holds
the service's `package.json`. **The simplest way for the key to reach the bay PC is to open that shell
from the bay PC itself** (install Railway's command-line tool on the bay PC and sign in there): the key
is then shown on that PC, copied there and pasted into the `setx` line of step 8, and typed nowhere.
If the shell is opened on another PC, carry the key by a way that keeps no copy of it, and never by chat,
email or a ticket.

**Sign the bay PC out again; never leave it signed in.** While the bay PC is signed in to Railway's
tool, anyone at that PC can open the service's shell, read the service's variables (the database address
with its password among them) and reach your other Railway projects. So:

- do the tool's sign-in (it opens a browser) in a **private window**, and close that window once the
  tool says you are signed in;
- as soon as the key is in the `setx SIM_BAY_KEY` line of step 8, **sign the tool out** (`railway logout`)
  and check that it says so (`railway whoami` should then say you are not signed in); both command names
  are from Railway's docs, not seen;
- never leave the bay PC signed in to Railway, or to GitHub (step 8).

The other way is to make the key on your own computer and carry it to the bay PC by a way that keeps no
copy (typed by hand from your screen, for example). **Recommended: the bay PC, with the sign-out**,
because the key then never leaves the PC that uses it and is never retyped; the sign-out is the one step
not to skip.


```
npm run keys -- make <bay>
npm run keys -- list
npm run keys -- withdraw <bay> [<number>]
```

`<bay>` is 1 to 32 lower-case letters, digits and hyphens. `make` prints the key **once**; select and
copy it at once, and paste it into the `setx SIM_BAY_KEY` line of step 8 on the bay PC (not into a
chat, an email, a ticket or a Railway variable). A key is 43 characters of letters, digits, `-` and `_`,
and **the key command makes keys that begin with a letter or a digit, so they are plain to type**. A key
made before that may begin with `-` or `_`; the server takes it all the same. The server keeps only a
fingerprint, so a lost key is withdrawn and a new one made. `list` shows bay names, key
numbers and dates, never a key. A bay can hold two live keys, so a new key can be in use before the old
one is withdrawn; with two, `withdraw` needs the number from `list`. A withdrawn key is refused from the
next request on, with no restart.

## 8. The bay PC

Everything here is typed on the bay PC, in a **Command Prompt** (not PowerShell), as the Windows user
who runs GSPro. Nothing here has been run on a bay PC; the first time is yours.

**What must be on the PC.** Node 22.12 or later (`node -v` in a Command Prompt shows the version; it must
say `v22.12` or a later number), and a copy of this repository in a folder of your choice (this page
calls it `<the copy>`; `cd /d <the copy>` takes a Command Prompt there). The repository is private, so the
copy comes either from `git clone` signed in as yourself, or from the repository's page, signed in, as a
downloaded zip that you unpack. Either way, sign in to GitHub in a **private window** and close it
afterwards. `git clone` on Windows usually keeps your GitHub sign-in in the Windows Credential Manager:
after the clone (and after each update), remove it there (Control Panel, Credential Manager, Windows
Credentials, the entry whose name begins `git:` and names github.com), so the bay PC is not left signed
in to GitHub. The zip download keeps nothing. In `<the copy>`, once, and again after the copy is updated:

```
npm ci
```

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
name for the new folder):

```
setx SIM_HUB_URL https://<the generated domain>
setx SIM_BAY <bay>
setx SIM_BAY_KEY <the key>
setx SIM_COLLECTOR_DATA "%USERPROFILE%\sim-bay-data"
```

`setx` stores each value for that Windows user, so every window opened afterwards has it, and it
survives a restart of the PC. A window that is already open does not: **open a new Command Prompt
after the four lines.** `setx` must say that it saved the value; an error, or its help text, means it
did not. To check, in the new window: `echo %SIM_HUB_URL%`, `echo %SIM_BAY%` and
`echo %SIM_COLLECTOR_DATA%` show the three that are not secret. The settings are described in the
[collector README](../collector/README.md).

**The cost of that, plainly.** The key then sits in that Windows user's own settings, where any
program that user runs can read it, and anyone who can use this PC as that user can read it. It is not
in a file of the repository. A key that may have been seen by anyone else is withdrawn (step 7) and a
new one made; then the `setx SIM_BAY_KEY` line is typed again, with the new key.

**Start it.** In a new Command Prompt, in `<the copy>`:

```
npm run sim:collector
```

It prints `sim collector started: reads the GSPro round file, never writes it, sends to the server as bay <bay>`,
the name of the round file it watches, and then one line of counts and states whenever one changes, for
example `copies=12 queued=9 sent=9 refused=0 pending=0 server=up file=ok`. Leave that window open while
GSPro runs; Ctrl+C stops it. Play a hole: the counts move and `server=up` stays.

**After the PC restarts, start the program again by hand** (the same line, in a new Command Prompt, in
`<the copy>`): the four settings survive a restart, the program does not start itself. Ctrl+C lets go of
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
comes first). Two of the reasons are about the data folder (the line also says to stop the program and move the data
folder aside; here that means: choose another new folder name in the last `setx` line, open a new window
and start again):

- `This data folder has already sent shots to another server address or another bay than the ones set now (SIM_HUB_URL, SIM_BAY). A data folder belongs to one server and one bay for good. Stop the program and move the data folder aside (it may hold shots not yet sent), then start again.`
- `This data folder has sent or queued shots, but it was used before it recorded where it sends to (for example by a hub on this PC), so it cannot be used for a server with a key: the shots it has already sent would never reach that server. Stop the program and move the data folder aside (it may hold shots not yet sent), then start again.`

**Read the scores.** In another new Command Prompt, in `<the copy>`:

```
npm run sim:scores
```

It reads the same three settings (never from what you type after the command: it refuses any
argument, so the key is never in the window's history), asks the server for this bay's rounds and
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

- `key-refused`: the server answered `401`: it does not accept this key (wrong, or withdrawn). Check
  `SIM_BAY_KEY`, or make a new key (step 7).
- `wrong-bay`: the server answered `403`: the key is for another bay than `SIM_BAY`. Check `SIM_BAY`.
- `folder-refused`: the server answered `409`: it does not expect this data folder. Nothing more is
  sent until the program is restarted; it keeps reading GSPro's file. Stop it, choose another new
  folder name in the last `setx` line, open a new window and start again (see "If something went
  wrong" in the collector README).

## 9. A note on Railway's settings files

Railway's "config as code" files (`railway.json`, `railway.toml`) are deprecated: from its docs, a new
service cannot use them and they stop being read on 2027-01-01. So **nothing here uses one**, and the
settings above are typed into Railway. The repository's root has a `railway.json` for another service:
this service does not rely on it; if the first build log shows that service's start command or health
check path being applied to this one, stop and ask. Railway's replacement, `.railway/railway.ts`, is
applied with its command-line tool and not read on deploy; whether to use it is your call, and nothing
here is built on it.
