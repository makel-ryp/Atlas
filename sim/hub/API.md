# sim hub API, versions 0 and 1

This file is the contract. The bay program is built against it. There are two servers that take GSPro
shot records and answer with each player's scores, using the library in `sim/core`:

- **Version 0, the hub on this PC** (`/v0/...`, below): this PC only, no sign-in, its data in a file.
- **Version 1, the hosted server** (`/v1/...`, [further down](#version-1-the-hosted-server)): open to the
  internet, a key per bay, its data in a database, every post numbered. It is what `npm start` runs when
  `SIM_HUB_DATABASE_URL` is set (see [RAILWAY.md](RAILWAY.md)).

The two are separate: nothing in version 1 changes a line of version 0.

# Version 0: the hub on this PC

**Where it listens:** `http://127.0.0.1:5077` by default (`SIM_HUB_PORT` changes the port). The
address is always `127.0.0.1`: this PC only. There is no sign-in, no key and no cross-origin
support (no `Access-Control-*` header is ever sent).

**Who may ask.** Two checks, on top of listening on this PC only:

- Every request, on every address, must carry a `Host` header that is exactly
  `127.0.0.1:<the port>` or `localhost:<the port>` (letter case ignored). Anything else, or none,
  answers `403 { "error": "bad_host" }` before anything else is looked at; its body is thrown away, never read as a request.
- `POST /v0/shots` must carry `Content-Type: application/json` (a `charset` parameter is fine).
  Anything else, or none, answers `415 { "error": "unsupported_media_type" }`; the body is thrown
  away and nothing changes.

Why: a web page open in a browser on this PC can reach `127.0.0.1` too. It can send a `text/plain`
post without asking first, and a page that tricks the browser's name lookup can read answers under
another `Host`. These two checks shut both. What is still open: **any program on this PC can post.**
A key per bay comes with the hosted server (version 1, below).

**Every answer the hub writes** is JSON with `Content-Type: application/json`. An error answer is
`{ "error": "<word>" }` with a fixed word; it never carries anything from the request. A request
that Node itself refuses before the hub sees it (a malformed request line or header, a header block
that is too large) gets Node's own plain answer, which is not JSON.

## `POST /v0/shots`

Sends a batch of shot records, exactly as GSPro writes them in `currentRound.dat`. A sender may post
whole copies of the file or only the new records: records already held come back as `unchanged`, and
the journal grows only by what changed. Send copies in the order they were taken: for one shot, the
last version received wins. "Received" means the order the bodies finish arriving, so keep one post in flight for one round file (see the limits below).

Request: `Content-Type: application/json`, body `{ "records": [ ... ] }`, at most 32 MB.

| Status | Body | When |
|---|---|---|
| 200 | `{ "added", "revised", "unchanged", "conflicts" }` (whole numbers) | The batch was accepted. What had to be written was written to the journal and `fsync`ed (on the disk, not only in the operating system's cache) before this answer was sent |
| 400 | `{ "error": "bad_json" }` | The body is not valid JSON |
| 400 | `{ "error": "bad_shape" }` | The body is not an object with a `records` array |
| 400 | `{ "error": "unknown_layout" }` | The library refused a record (a missing or wrong field, a value out of range, text too long, nesting too deep). The whole batch is refused and nothing changes |
| 403 | `{ "error": "bad_host" }` | The `Host` header is not `127.0.0.1:<port>` or `localhost:<port>` |
| 405 | `{ "error": "method_not_allowed" }` | Any method but `POST` |
| 408 | `{ "error": "body_timeout" }` | The body was not complete 30 seconds after the headers. The connection is closed and the slot is free again. Nothing changes |
| 413 | `{ "error": "too_large" }` | The body is over 32 MB, or the record would be too long to keep: the journal line this post would write (numbers such as `1e20` are longer written out than sent) is over 64 MB, the longest line the hub will read back at the next start. Nothing changes |
| 415 | `{ "error": "unsupported_media_type" }` | The `Content-Type` is not `application/json` |
| 500 | `{ "error": "internal" }` | Anything unexpected, including a journal write that failed (the file is cut back to its last good length and the scores are as before the post; the hub carries on if it can read the journal back, and if it cannot it prints one line and takes no more posts until it is restarted), or a line that was written and then could not be confirmed because the hub could not read its own lock or look at its journal (the line stays in the journal, the scores are rebuilt from it, the hub is not lost, and the same post sent again adds and revises nothing: its records come back `unchanged`, and any `conflicts` the post itself holds are counted again). The cause is not given |
| 503 | `{ "error": "busy" }` with `Retry-After: 1` | Four posts are already being read or waiting for their turn, or the hub has only just started and is still reading its journal (every request, on every address, gets this until it is done), or the hub could not read its own lock file or look at its journal just now (another program may be holding the file for a moment): nothing was written, the hub is not lost, and it looks again at the next post. Send it again after a second |
| 503 | `{ "error": "journal_unavailable" }` | A journal write failed and the file could not be cut back (the hub prints one line saying so; a restart is needed), or a journal write failed and the hub then could not read the journal back (it prints one line saying so; a restart is needed), or the hub found its folder, journal or lock gone (removed, or replaced by another file or another hub's lock). The hub takes no more posts until it is restarted. `GET /v0/rounds` shows what the journal's path holds; if the hub could not read that journal back at all, `GET /v0/rounds` answers this too, and `/healthz` still answers 200 |

`added` counts new shots, `revised` shots re-sent with different content, `unchanged` exact
repeats, `conflicts` records the library refused to apply (a shot that would change owner or
round, or a `ShotID` given twice in one batch with different content). A 400, 403, 413, 415 or 503
changes nothing: the scores and the journal are as before (a 503 means this post wrote nothing; a 500 may mean its line was written).

Example:

```
POST /v0/shots
{ "records": [ { "ShotID": "...", "RoundID": 19, "UserGuid": "...", "PlayerName": "...", "Hole": 2, "HoleShot": 1, "HoleResult": 0, "...": "..." } ] }

200 { "added": 1, "revised": 0, "unchanged": 0, "conflicts": 0 }
```

## `GET /v0/rounds`

The current rounds, straight from the library. Status 200 and
`{ "rounds": [...], "rangeShots": n, "issues": [...] }`. After the hub has found its folder, journal or lock gone, this shows what the journal's path holds, not what the hub had. If the hub could not read that journal back at all it answers 503 `{ "error": "journal_unavailable" }` here until it is restarted.

- `rounds`: one entry per round: `roundId`, `courseKey`, `courseKeys`, `needsReview`, and
  `players` (each with `playerNumber`, `userGuid`, `name`, `total`, `needsReview` and `holes`; each
  hole has `hole`, `par`, `status` of `finished` or `in_play`, `strokes`, `strokesSoFar`,
  `needsReview`). The rule behind the numbers is in `sim/README.md`.
- `rangeShots`: practice-range shots, which belong to no round.
- `issues`: what the library refused, as `{ kind, roundId, shotId }`.

Any method but `GET`: 405. A foreign `Host`: 403.

Example: `GET /v0/rounds` gives `200 { "rounds": [ { "roundId": 19, "courseKey": "bluejack_gsp", "players": [ ... ] } ], "rangeShots": 0, "issues": [] }`.

## `GET /healthz`

`200 { "ok": true }`. Any method but `GET`: 405. A foreign `Host`: 403.

## Any other address

`404 { "error": "not_found" }`.

## Limits and behaviour

- Body: 32 MB at most (an eight-player round's whole file is about 13 MB). Over it, the hub answers
  413 at once, then goes on reading and throwing away what still arrives for up to two seconds and
  cuts the connection if the body has not ended by then. Every answer given before the body is read (403, 404, 405, 413, 415 and the two 503s) is handled the same way.
- At most four posts are read or waiting at once; a fifth gets `503 busy`.
- The library's own limits apply to every record (text length, integer range, nesting depth).
- Anything that changes the scores is handled one request at a time, in the order the bodies finish arriving: a post takes its place when its whole body has been received, not when it begins, so that one slow or stalled sender (a body may take up to 30 seconds) never holds up another sender's post. A sender must keep one post in flight for one round file: wait for the answer, or for the failure, of one post before sending the next. Two overlapping posts that hold the same shot are applied in the order they finished arriving, and the one that finished last is the one kept, whichever began first. A caller that breaks this rule gets the following: if two posts for one round file overlap and a shot's record differs between them, the copy whose post finished last is kept even when it is the older one; the hub cannot tell which is newer, because a GSPro shot record carries no version, revision or save time; and the score stays as that copy says until the shot is sent again.
- What it keeps: a journal file (`journal.jsonl`) in the data folder, one line per accepted batch.
  A record is left out of the line only when its `ShotID` appears once in the batch and the hub
  knows the scores already hold exactly that record (the library would count it `unchanged`). If
  nothing is left, nothing is written. So a whole copy posted twice adds nothing the second time.
  On start the hub reads the journal in pieces (never the whole file at once) and replays it, so
  stopping and starting ends on the same answer. A half-written last line is skipped with a
  warning; a damaged line anywhere else, or a line over 64 MB, stops the start.
- One hub per data folder: the hub takes a lock in the data folder before it does anything else: a numbered file `hub.lock.<n>` (the highest number is the current lock) holding its process id and a token only it knows, made whole with a hard link so it is never seen half-written. It removes its own file when it stops, but only if it still holds its own id and token. A second hub on the same folder refuses to start and touches nothing; the refusal names the lock file and the process id in it and says that the process may be another program (a lock holds only an id), so nothing should be stopped on that account: delete the named file if no hub is running. A lock number above a billion is refused too. Before every post is written, and again once it is on the disk, the hub checks that its journal file is still the file at the journal's path (same device and file number) and that its own lock file still holds its id and token; if not, the post is answered 503 `journal_unavailable` (or 500 if it was already written), one plain line is printed once, and every later post is 503 until the hub is restarted. A look that cannot tell (the lock file or the journal cannot be read or looked at for a reason other than "not there", for example because another program holds it for a moment) is not a lost lock: that post is answered 503 busy (or 500 if its line was already written), one plain line is printed at the first such look of a stretch, and again at a later look that cannot tell once a minute has passed since it was last printed (it then says about how many minutes the stretch has lasted, that nothing is lost, that the hub takes posts again by itself once it can read the file, and what to check), and the hub looks again at the next post. A starter that finds the current lock unreadable is refused with "cannot be read" and the words that a hub may be running under that lock, that another program may be holding the file, to try again in a moment, and to delete the file only when no hub is running. When the last lock's process is gone, the next starter takes the next number; of two starters at once only one can create a given number. The winner removes locks older than the one before its own and the temporary files of starters that are gone. The data folder's file system must support hard links, or the hub refuses to start. Start order: the lock, then the port, then the journal is read (503 busy meanwhile). A start that fails on the lock or the port leaves the folder as it was, except that the folder itself may have been made for the lock.
- The hub's console shows only methods, fixed address words, status codes and counts (a post the client dropped before its body ended is logged as `aborted`). It never
  prints a name, an id or anything else from a request.


# Version 1: the hosted server

Selected when `SIM_HUB_DATABASE_URL` is set; otherwise `npm start` runs the hub of version 0. It
listens on all IPv4 interfaces on `PORT` (default 8080; `SIM_HUB_PORT` if `PORT` is not set). There is
no `Host` check and no cross-origin support (no `Access-Control-*` header is sent): the key is the check.

**Every answer** is JSON with `Content-Type: application/json`, and an error is `{ "error": "<word>" }`
with a fixed word that never carries anything from the request.

**The key.** Every address except `/healthz` needs `Authorization: Bearer <key>`. A key belongs to one
bay. It is made on the bay PC (`npm run sim:bay-key`, which never shows it) and only its SHA-256 fingerprint is enrolled, by the owner, with `npm run keys -- add <bay> <fingerprint>`
(`list` shows the first 8 characters of each fingerprint, the check value, which is not a credential; the bay name `zz-check` is reserved for the readiness check, `npm run check -- https://<domain>`).
The readiness check passes only when its test key is confirmed withdrawn: after it withdraws the key it reads `sim_keys` and finds no live key for `zz-check` (a withdrawal that did not throw proves nothing). If that cannot be confirmed it exits 1 with `check failed (test key not withdrawn): the test shot was committed and read back, but the test key may still be live (it opens only the reserved test bay zz-check, nothing else)` and the step: run `npm run check` again once the database answers; its start withdraws any leftover test key, and its pass proves none is live. An enrol whose answer was lost (its deadline ran out, or the check was stopped while it was in flight) counts as enrolled: the check shuts the key's fingerprint in `sim_keys`, already withdrawn, before it withdraws and reads, so an enrol that reaches the table later is refused by the table and cannot leave a live key.
The server keeps only the key's SHA-256 fingerprint. The check is made on every request, before the body is read, so a key that has
been withdrawn is refused from the next request on, with no restart. A fingerprint sent as a key is a
wrong key. A key made by the set-up command or the key command begins with a letter or a digit (a key made before that may begin with `-` or `_`; it is taken all the same). A bay's name is 1 to 32 lower-case letters, digits and hyphens; the bay is in the address.

**The two lanes.** Every request with a key-shaped bearer is looked up in the database, whatever its lane: the
lane only decides which cap the lookup counts against, and never lets a request in. The server keeps in memory the
fingerprints (never a key) of the keys that are live: read from the database at start, again every 5 seconds, added
to by every lookup that succeeds and taken out by a lookup that finds none. A key whose fingerprint is in that set
has 4 lookups at once (the main lane); any other key-shaped key (wrong, withdrawn, or made a moment ago and not
yet known) has 2 (the small lane). A request whose lane is full is answered `503 { "error": "busy" }` with
`Retry-After: 1` at once. So a caller with no key can only fill the small lane, and a real bay's requests are
still served; a withdrawn key is refused (`401`) from its next request on, though its fingerprint is in the set
until that lookup. The cost: a key made a moment ago is unknown for up to 5 seconds (until the next read, or its
first good lookup), so it goes through the small lane until then, and while a flood of wrong keys has that lane
full it may be answered `503 busy` for those seconds; send it again. **Nothing limits the number of connections,
or the requests of one address, but the platform** (behind its proxy every caller has the proxy's address).

## The table

| Request | Answer |
|---|---|
| `GET /healthz` (no key) | `200 { "ok": true }` when the server's last look at its database worked, even while this server waits for the writer lock; `503 { "error": "database_unreachable" }` when it did not, `503 { "error": "ending" }` while the server is ending, and `503 { "error": "starting" }` until the writer session's settings have been taken once (a copy that waits for the writer lock has taken them and answers `200`). The server looks every 3 seconds, and once before it prints `sim hub (hosted) listening on port <n>` (its first line, `hosted: listening, waiting for the writer lock`, comes before that look; the port is open during that first look, and `/healthz` answers `503` until a look has worked); a request makes no query. Any method but `GET`: `405` |
| Any other address with no key, a wrong key, a withdrawn key, or a stored fingerprint sent as a key | `401 { "error": "unauthorized" }` with `WWW-Authenticate: Bearer`, decided before the body is read; nothing is written and nothing about the key is printed. This includes addresses that do not exist |
| A good key, an address that is not one of the two below | `404 { "error": "not_found" }` |
| A good key on another bay's address | `403 { "error": "wrong_bay" }`; nothing is written |
| A good key, the right bay, the wrong method | `405 { "error": "method_not_allowed" }` with `Allow` |
| `POST /v1/bays/<bay>/shots` with a good key, `Content-Type: application/json`, a body `{ "records": [ ... ] }`, and the headers `Sim-Stream` and `Sim-Post` | `200 { "added", "revised", "unchanged", "conflicts" }`, the same four counts the hub of version 0 answers, sent only after the post's transaction is committed |
| The same number of the current stream again, with the same records | `200` with the text of the first answer, byte for byte (the four counts in the same order), also after a restart; nothing is written |
| Any other number or stream that the rules below do not allow | `409 { "error": "<word>" }`; nothing is written |
| A record the library refuses | `400 { "error": "unknown_layout" }`; the whole batch is refused and nothing is written. Also `400 bad_json` (the body is not JSON), `400 bad_shape` (not an object with a `records` array) and `400 bad_post_headers` (see below) |
| A body over 16 MiB (16,777,216 bytes) | `413 { "error": "too_large" }`; nothing is written. A body not complete 30 seconds after the headers: `408 { "error": "body_timeout" }` |
| A post that is not `application/json` | `415 { "error": "unsupported_media_type" }` |
| `GET /v1/bays/<bay>/rounds` with that bay's key | `200` with that bay's rounds, in the shape `GET /v0/rounds` has: `{ "rounds": [...], "rangeShots": n, "issues": [...] }` (empty lists for a bay with no posts) |
| A post or a read while the server waits for the writer lock or is reading its posts back; a key check the server could not make; the key's lane already full (see "The two lanes" below; nothing waits: the next is answered at once); four posts already being read | `503 { "error": "busy" }` with `Retry-After: 1`; nothing is written. Send it again after a second |
| The server cannot stand behind its answers (a commit failed or its outcome is not known, or the writer connection was lost) | `503 { "error": "unavailable" }` to everything but `/healthz`, and the process ends about 100 ms later; the platform starts it again and it reads the truth back from the database. No read ever shows a post that is not committed |
| Anything unexpected | `500 { "error": "internal" }`; the cause is not given |

## `POST /v1/bays/<bay>/shots`

Request: `Content-Type: application/json`, body `{ "records": [ ... ] }` (records exactly as GSPro writes them),
at most 16 MiB (the hub of version 0 keeps its 32 MB), and two headers:

- `Sim-Stream`: 8 to 64 characters of letters, digits, `-` and `_`. A bay program makes one for its data
  folder, once, for life.
- `Sim-Post`: the post's number in that stream, a whole number from 1 to 999999999 without leading zeros.

Anything else in either header is `400 bad_post_headers`, answered before the body is read.

**Which posts the server takes** (per bay). Its "current stream" is the stream of the last post it took.

1. The next number (the last taken plus one) of the current stream: taken.
2. The last number taken again, of the current stream, with the same records (the same after parsing:
   white space in the body does not matter): answered again with the text it answered the first time, byte
   for byte, also after the server was restarted in between, and nothing is written. This is what makes a post whose answer was lost safe to send again.
3. Post 1 of a stream the bay has never had: taken, and that stream becomes the current one. (A bay's first
   post must be post 1 of some stream.)
4. Everything else is `409`, and nothing is written, with one of these words:
   - `different_body`: the last number again, with other records.
   - `old_post`: a lower number than the last, of the current stream.
   - `gap`: a number above the next one.
   - `old_stream`: a stream the bay has had before and that is not the current one.
   - `bad_start`: a bay's first post, or a new stream's first post, that is not number 1.

What that is for: a data folder put back from a copy, a `sent.json` put back alone, an out-of-order post and
a second copy of the bay program with its own data folder each end in a plain refusal instead of an older
score. The sender's side of this is in the [collector README](../collector/README.md).

A `400` or `413` does not use up a number. A `200` is sent only after the post and the bay's state are
committed in one transaction. What is stored is the post's `records` array as text, and nothing else of the
body (a field beside `records` is not kept; a field inside a record that the library does not name is kept
with the record: whoever holds a bay's key can store any JSON inside a record, up to the post limit, as often as it
posts; it is kept, and it is never given to a reader). A restart reads back exactly what was ingested: the scores after a restart are the scores
before it, byte for byte. Every post is kept for ever and the server reads all of them back at every start:
the table and the server's memory grow with every post, and nothing trims them yet.

## `GET /v1/bays/<bay>/rounds`

That bay's rounds: `200 { "rounds": [...], "rangeShots": n, "issues": [...] }`, as described for `GET /v0/rounds`.
A key reads its own bay's scores and nothing else; two bays that both have a round 19 have two different
rounds 19. There is no way yet to read all bays at once.

## Deadlines, and what a caller sees

No wait on the database is without a deadline. What a sender sees:

| What stalls | Deadline | The caller sees |
| --- | --- | --- |
| a post's whole write, `BEGIN` to `COMMIT` | 5 s | `503 { "error": "unavailable" }`, never `200`; the server then ends and is started again |
| the idle writer's ping (every 3 s) | 5 s | nothing yet; the next post, or the one in flight, gets `503 unavailable` while the server ends |
| a writer statement still running or waiting inside the database after our side has given up | `statement_timeout` 5 s, `lock_timeout` 3 s, kept by the database | nothing: our own deadline above has already answered; the database ends the statement and the session, and the lock goes with it (below) |
| a key lookup | 3 s | `503 { "error": "busy" }` with `Retry-After: 1` |
| the health look (every 3 s) | 3 s | `/healthz` answers `503 { "error": "database_unreachable" }` |

A sender that gets `503` sends the same post again with the same number and body. After the restart the server answers
it from what was committed: `200` with the first answer's counts when the commit had happened, or as a new post when it
had not. A post is never answered `200` before its commit is known.

**When a dead writer's lock is let go.** Every way a writer's session can outlive its process is ended by the database, not by us, and each has a number. The writer sets, on its own database session:
`tcp_keepalives_idle` 10, `tcp_keepalives_interval` 5, `tcp_keepalives_count` 3, `idle_in_transaction_session_timeout` 10000 (ms), `idle_session_timeout` 12000 (ms), `tcp_user_timeout` 12000 (ms) (Postgres 12 or later; a Linux setting: a Windows database reads it back as 0),
`statement_timeout` 5000 (ms), `lock_timeout` 3000 (ms) and `client_connection_check_interval` 2000 (ms) (Postgres 14 or later; a Linux setting: a Windows database refuses any value but 0, and then the server runs without it and says so in the deploy log).
**A dead writer's lock is let go within 20 seconds in every case below, each on a database that holds the limit that case rests on (the longest is 19)**: an idle, an idle-in-transaction and an active session, a statement still running or waiting inside the database, and a statement being received from a writer that vanished mid-send. A second copy takes the lock at its next try, every 2 seconds. **Each case is counted from where its count starts:** idle and idle in a transaction from the session's last answer; a statement running, waiting or sending its answer from the start of the statement it is stuck in (it may run up to 5 s before its first byte, and `tcp_user_timeout`'s own clock starts only at the first unacknowledged byte, so the statement's own time before its first byte is part of that row's sum); a statement being received from the last byte the database received of it:

| The writer's session was | Ended by | Session let go within | A second copy holds the lock within |
| --- | --- | --- | --- |
| idle | `idle_session_timeout` 12 s | 12 s | 14 s |
| idle inside a transaction | `idle_in_transaction_session_timeout` 10 s | 10 s | 12 s |
| sending an answer nobody acknowledges (active, blocked in its send; only a page of the read-back is large enough) | the statement runs up to `statement_timeout` 5 s before its first byte, then `tcp_user_timeout` 12 s from the first unacknowledged byte: 5 + 12 + 2 = 19 s with the retry | 17 s | 19 s |
| a statement still running or waiting inside the database, inside a transaction (a post write: a slow statement, or a wait on a lock) | `statement_timeout` 5 s (a lock wait: `lock_timeout` 3 s), then the aborted transaction, idle in a transaction, 10 s | 15 s | 17 s |
| a statement still running or waiting inside the database, outside a transaction (the ping, a page of the read-back) | `statement_timeout` 5 s, then idle 12 s | 17 s | 19 s |
| a statement being received from a writer that vanished mid-send (a large post's later messages after its first arrived; not idle, not running) | the keepalives together with `tcp_user_timeout`: Linux's first keepalive look after the 12 s, 10 + 5 = 15 s after the last byte received | 15 s | 17 s |

Which limit each case rests on: the idle, the idle-in-transaction and the two statement cases rest on `idle_session_timeout`, `idle_in_transaction_session_timeout` and `statement_timeout` (which every Postgres 14 or later holds); **the case of an answer nobody acknowledges (19 s) rests on `tcp_user_timeout`, which a Linux database holds and a Windows one does not**, so on a database that does not hold it that case has no bound of its own (the keepalives alone take 25 s): the deploy log's line `hosted: session limits: tcp_user_timeout held|NOT held` says which. **The case of a statement being received from a writer that vanished mid-send** (the database is reading a large post's later messages after the first arrived, and the writer's host is gone) is not idle, so neither idle limit ends it, and Postgres holds a query cancel while it reads a message, so `statement_timeout` does not end it either: it rests on the keepalives together with `tcp_user_timeout`. Where the database holds `tcp_user_timeout`, Linux closes the connection at the first keepalive look at which the user timeout has run out (the looks are at 10 s, then every 5 s), so 10 + 5 = 15 s after the last byte received, and 15 + 2 = 17 s with the second copy's try. **Where it is not held**, the keepalives alone take 10 + 3 x 5 = 25 s, and 25 + 2 = 27 s, outside the 20 seconds: **the claim does not cover that case on a database that does not hold `tcp_user_timeout`**. This row is reasoned from how Postgres and Linux behave, not from a run: nothing was run on Linux, and this PC's Windows database cannot show it.

The keepalives alone would take 25 seconds, which is the case of a peer that stops answering altogether on a database where `tcp_user_timeout` does not act; for an idle session it is not a case outside the 20 seconds, because an idle session is ended at 12 seconds by `idle_session_timeout` anyway, but a session that is receiving a statement is not idle (above), and there it is 27 s. `statement_timeout` also cuts a statement of the writer's session that is merely slow. **Every statement of the writer reads or writes a bounded amount, set so that at a stated slowest rate it ends well inside the 5 s:** a page of the read-back at start is at most 200 posts and at most 32 MiB of posts (`READ_BACK_PAGE_BYTES`; a lone post is always read, and the largest post the server takes is 16 MiB, so a page is over the 32 MiB only when it is one post), and at an assumed slowest 20 MB/s from the database to the server (a 160 Mbit/s link, about 25 times slower than the 490 MB/s measured on this PC's loopback) 32 MiB takes 1.7 s, a third of the 5 s (tests PG1 to PG3). The page's own statement reads only the posts that fit that budget: the sizes are read first, without the posts' text. The other writer statements: a post's write is one post of at most 16 MiB (0.8 s at that rate) and the bay's one small row in one transaction; the bays' state is read back in one statement, one row of about 250 bytes for each bay that has an enrolled key (10,000 bays would be 2.5 MB); the writer lock, the tables, the session settings and the ping carry a few bytes. If a page still cannot be read in 5 s (a database that sends this server less than about 6 MB/s, or one that is overloaded), **every start ends with the deploy log line `hosted server is ending: could not read the posts back (57014)`, and the same line follows every restart**, because each start reads the same first page: it does not clear by itself unless the database speeds up. What the owner does: look at the database service's load, memory and disk in Railway first; if the database is healthy and the line still repeats, the page budget is too large for that link, which is a change to the code (`READ_BACK_PAGE_BYTES` in `sim/hub/src/hosted.ts`) and not a setting: tell whoever works next, with that line. Where the database holds `client_connection_check_interval`, a writer whose process is gone (its socket closed) and whose statement is running or waiting is noticed within 2 seconds and ended, much earlier than the table says; it cannot see a network that simply stops carrying packets, for which the rows above are.
Not covered: a `COMMIT` that waits for a synchronous standby is not counted on to be ended by `statement_timeout` (this card assumes a database without one; that was not checked on Railway), and a session blocked in sending its answer is the case of `tcp_user_timeout`, not of `statement_timeout` (the database cannot report an error to a client it cannot send to).

**What was shown, and where.** The sums above are arithmetic of the settings (the library test D4 computes them from the defaults the server runs with; the database test H10 asserts that the server asks for exactly these nine). What a database showed was seen on a Windows database (the embedded Postgres 18.7 the tests start on a PC), with numbers scaled down so the tests are quick: a second copy took the lock from a writer behind a network that stopped carrying packets in the idle, the idle-in-transaction and the idle-writer's-ping cases (tests H1 to H3), and from a writer whose statement was held inside the database by a lock or by a sleep, behind a silent network and with its socket closed (tests H11 to H13, H15 and H16; H15 shows `lock_timeout` ending a lock wait alone, with the database's own lock-timeout error, and H16 the longest case, a statement held outside a transaction, then idle). The rows of an answer nobody acknowledges and of a statement being received are not shown by a database on this PC: the first because its release (test H7) is skipped here, the second by no test, on any database. The release of `tcp_user_timeout` (test H7) and of `client_connection_check_interval` (test H14) was not run on Linux or on Railway: a Windows database reads the first back as 0 and refuses the second, so those two tests skip there, with their reason. Nothing was run on Railway's database. The first deploy's handoff check (`RAILWAY.md`, step 7) is what the owner can do there, and it says what it proves and what it does not.

**Postgres 14 or later.** The writer sets `idle_session_timeout`, which older versions do not have. A database that refuses a session setting is not a passing trouble: the server prints `hosted: the database refused the session setting idle_session_timeout; this server needs Postgres 14 or later` (the setting and the floor, never the address) and ends with exit code 1. The deploy never turns healthy; a platform restart policy starts it again and the same line shows again.

## One writer, and what the status codes mean for a sender

- One server at a time holds the database's writer lock, on the one connection all writes go through, for as
  long as it runs. A second copy (a redeploy, for a moment) answers `/healthz` with `200` and everything else
  with `503 busy`, and takes over when the first ends. If the writer connection is lost, the server ends.
- A sender keeps one post in flight per bay, as for version 0.
- `401` and `403` mean the key or the bay is wrong: sending the same post again does not help. `409` means the
  server does not expect this stream and number: nothing sent again will help until the sender starts a new
  stream. `503` means try again.
- Time limits, set by the server itself: 10 seconds for a request's headers, 60 seconds for a whole request,
  5 seconds for an idle connection; a post's body must be complete 30 seconds after its headers (`408`), so a
  sender needs an uplink that delivers its body in 30 seconds (the bay program also gives a post 10 seconds plus 1
  second per 64 KiB of body, at most 55: see the [collector README](../collector/README.md)).
- A request refused before its body is read (no key, a wrong bay, too large) is answered at once, and its body is read
  and thrown away for at most 2 seconds. A request that asked `Connection: close` is closed by the server when its
  body has ended, or when the 2 seconds are over; a caller that sends none of its body is cut at the 2 seconds, and
  a keep-alive connection is closed after 5 idle seconds.
- The console shows only methods, fixed address words, status codes, bay names and counts. It never prints a
  key, a fingerprint, the database address, or anything from a record.
- Which server starts: `npm start` runs this one only when `SIM_HUB_DATABASE_URL` is set and not empty. It
  refuses to start (one line, nothing listens, exit code 1) when `SIM_HUB_DATABASE_URL` is set but empty,
  and when `PORT` is set and `SIM_HUB_DATABASE_URL` is not, so a hosted start whose one variable is missing
  never becomes the hub of one PC.
