# sim collector

A small program that runs beside GSPro on the bay PC. It watches GSPro's round file
(`currentRound.dat`), finds shot records it has not sent yet and posts them, in order, to a server:
either the [sim hub](../hub/README.md) on the same PC, or the hosted server with a key for this bay
(see [RAILWAY.md](../hub/RAILWAY.md)). The server answers with each player's scores.

```bash
npm run sim:hub         # in one window: the hub on this PC
npm run sim:collector   # in another: this program
npm run sim:scores      # a third: reads the scores back (see "Reading the scores")
```

Run one copy of this program for a GSPro file. A second copy on the same data folder is refused
(see [One post at a time, and one copy of the program](#one-post-at-a-time-and-one-copy-of-the-program)).
If something goes wrong and a step is needed, there is one: [If something went wrong](#if-something-went-wrong).

At start it prints one line naming the round file it watches. Then it prints one line of counts and
states whenever one changes, for example
`copies=12 queued=9 sent=9 refused=0 pending=0 server=up file=ok`. It never prints a player name,
an id, a key or anything else from the file.

## The settings

Read from the environment:

- `SIM_GSPRO_FILE`: the round file. Default: `currentRound.dat` in the folder `GSPro` inside the
  folder `GSPro` under the signed-in Windows user's `AppData\LocalLow` (two `GSPro` folders, one in
  the other; built from the environment at run time). If the file has not been seen for 30 seconds
  the status says `file=not-found` and the line naming the file is printed again: check the path.
- `SIM_HUB_URL`: where the server is. Default `http://127.0.0.1:5077`, the hub on this PC. For the
  hosted server it is `https://<its address>` (no path, no user name). See "Where it sends" below.
- `SIM_BAY`: this bay's name, 1 to 32 lower-case letters, digits and hyphens. Needed with a key.
  **Setting it with no key file on this PC is refused at start**, so a bay name is never silently ignored
  and the shots sent to a hub on this PC by mistake.
- **The bay's key is not a setting. It is read from one file**, `AtlasSimBay\bay-key` under the signed-in Windows
  user's `%LOCALAPPDATA%` folder (inside that user's own profile, outside the data folder and the repository copy),
  made by `npm run sim:bay-key` on the bay PC ([RAILWAY.md](../hub/RAILWAY.md), step 7), which makes the 32 random bytes itself, never shows
  them and prints only the full fingerprint and its first 8 characters. With a bay (or an `https` address) the program reads the file at start and
  posts to `/v1/bays/<bay>/shots`, sending the key as `Authorization: Bearer`; without either it posts to `/v0/shots` as it always did.
  **`SIM_BAY_KEY` in the environment is refused at start**, by this program and by `sim:scores` alike (one plain line, the same for both; it is read by tests through an option of the program, never from the environment), and so is a missing, empty or misshapen file (a line that holds nothing of the file).
  The program never writes the key anywhere: the one file is written only by the set-up command, never by this program, and the key is never in the data folder, a log,
  the screen, `sent.json` or an error. A key that is not 16 to 128 of letters, digits, `-` and `_` is not one this program can send; `sim:scores` reads the same file and refuses `SIM_BAY_KEY` in its environment with the same line; the shared check says
  `the bay key is not one this program can send: a key is 16 to 128 characters, letters, digits, - and _ only.`
  On Windows `setx` is how the other settings are kept across a restart ([RAILWAY.md](../hub/RAILWAY.md), step 8); the key is not one of them. The file can be read by that user, the administrators and SYSTEM, and by any
  program that user runs: keep the PC's Windows user to those who may send for this bay. A key that may have been seen is withdrawn by the owner and a new one made on the bay PC.
- `SIM_COLLECTOR_DATA`: its own folder for the copy, the outbox, the record of what was sent, the
  refused file and the lock. Default `sim/collector/.data`, which git ignores.

  **A data folder belongs to one server address and one bay for good.** `sent.json` records the address
  it sends to (a hub on this PC at `localhost` is written as `127.0.0.1`) and, with a key, the bay;
  never the key. At start, before GSPro's file is read or anything is sent, a folder that has sent or
  queued shots is refused if the address or the bay set now is not the one it recorded (a key taken off,
  or put on, counts), and so is a folder that has sent or queued shots and recorded no address (one
  that a version from before this rule used) when the program has a key. A folder of that kind started
  with no key is adopted as before. A folder that has sent and queued nothing takes whatever is set. A
  hub on this PC at another port (`SIM_HUB_URL` changed) is another address, for a folder that has sent
  to it. The two refusals are worded under [If something went wrong](#if-something-went-wrong). So the
  first keyed start uses a new, empty folder (set `SIM_COLLECTOR_DATA` to a folder that does not exist
  yet); see [RAILWAY.md](../hub/RAILWAY.md), step 8.

  **Keep or move the data folder only as a whole.** Never put back `sent.json` or `outbox.jsonl` on
  its own from a copy or a backup, and never put back a whole folder from a copy. The program cannot
  tell an older `sent.json` from an honest earlier state: it takes the shots after the position in
  that file as not yet sent and sends them again, the older versions of a shot first. Against the
  hosted server the post numbers (below) turn that into a plain refusal (and a folder that recorded
  another address or bay, or none, is refused at start, before any post); against a hub on this PC
  nothing refuses it, and the hub shows an older score for that shot until the newer version arrives
  in a later post. When a file of the data folder was lost, was put back from a copy, or is in
  doubt, there is one thing to do: [If something went wrong](#if-something-went-wrong).

## What it never does to GSPro's file

It only reads it. It opens the file for reading, reads it to the end into memory, closes it at
once, and works on a copy in its own data folder. It never opens GSPro's file for writing, and never
renames, moves, truncates or deletes it. All file access is in one module (`src/files.ts`) that has
no call able to name GSPro's file for any of those.

Limits of that: reading this way did not make a writer that saves in place fail in the review's
test. A program that saves by replacing the file, or that allows no sharing at all, can fail
against any reader on Windows. The recorder used on 2026-11-23 read the file the same way through a
full round without trouble. A live check beside GSPro is the owner's, after the merge.

## Where it sends

Without a key: `SIM_HUB_URL` must be `http://127.0.0.1:<port>` or `http://localhost:<port>`. Any other
address, and `https`, is refused at start with a plain message.

With a key (`SIM_BAY` set, and the key file there): `SIM_HUB_URL` is `https://<address>`, or, for a test
on this PC, `http://127.0.0.1:<port>` or `http://localhost:<port>`. Plain `http` to any other address
is refused at start, key or no key: a key is never sent in the clear beyond this PC. A redirect from
the server is never followed (nothing, and no key, goes to the address it names). Only the server's
own answer counts as sent: a `200` whose body carries the four counts adding up to the batch, and
no more than 64 KiB of an answer is read.

A post holds at most 200 records and at most 1 MiB (1,048,576 bytes) of body, counted on the text as
it is sent, and always at least one record: a batch is cut before the record that would take it over
either limit. The hosted server takes a post of up to 16 MiB. One record that is by itself over the
server's limit is refused (`413`) and kept in `refused.jsonl`, as any refused batch is; one record
between 1 MiB and 16 MiB goes alone and is taken, if it can be sent in time (next paragraph).

**How long a post may take, and what a bay's uplink must be.** The program gives each post 10 seconds
plus 1 second for every whole 64 KiB of its body (a part of 64 KiB is not counted), and never more than 55
seconds, from the call that sends it to the end of the answer, so the time also covers making the
connection and, on `https`, the handshake. A post of exactly 1 MiB has 26 seconds, but one whose body is
a byte under that has 25 (every body from 960 KiB to a byte under 1 MiB does, and a post made at the cut
by shots of the recording's mean size is one of them). That is the worst case of any post up to the cut:
its body alone, 1,048,575 bytes in 25 seconds, needs 0.336 Mbit/s to get through. With a margin for the
headers, the connection and the answer, an uplink of about 0.36 Mbit/s meets every post the program
cuts. The recorded round's posts are at most about 62 KB, and a backlog
of 200 shots of the recording's mean size (20,064 bytes each, about 4 MB) goes out in posts of 52
records, each a little under 1 MiB. A post that cannot finish in its time is not marked and not lost:
the status says `server=down` (the program cannot tell a slow uplink from no connection), and the same
post is sent again under the same number after 1, 2, 4 ... at most 30 seconds. So on an uplink below
the figure, nothing after that post is sent until it gets through. The cut is why that is rare: the
body of a post that is not yet out is never above 1 MiB unless one record is. A record of more than 1
MiB goes alone, and the hosted server itself ends a body that is not complete 30 seconds after its
headers (`408`, which the program shows as `down` or `server=refusing-408`, whichever of the answer and the close reaches it first), so the 55 seconds are not reached
there: a record of 2 MiB needs an uplink of about 0.56 Mbit/s, and the largest record the server takes
(just under 16 MiB) needs about 4.5 Mbit/s. Such a record, which never gets through, holds back the
shots after it; nothing is lost, and it shows as `down` or `refusing-408` for as long as it lasts.

### What the post number does

Every post, keyed or not, carries two headers: `Sim-Stream`, a random id this data folder made once
(it is kept in `sent.json`), and `Sim-Post`, the post's number in that stream: 1, 2, 3. The number of
the post now being sent, and how many waiting records it covers, are written to `sent.json` **before**
the post is sent. So a post that reached the server but whose answer was never marked (a crash, a
power cut) is sent again as it was: the same records under the same number, and the server answers
it again and adds nothing, even if more shots have been queued since (they follow in the next post).
A post already out is sent again with exactly its own count of records, whatever the 1 MiB cut would
now say (so a post that went out under an older, larger cut is sent again as it was).

**Against the hosted server** the number is checked, per bay. It takes only the next number of the
stream it knows, the same number again with the same records, or post 1 of a stream it has never
seen (which then becomes the stream it knows). Everything else is a `409`, and nothing is written. That
is how a data folder put back from a copy, a `sent.json` put back alone, and a second copy with its
own data folder end in a plain refusal instead of an older score.

**Against a hub on this PC the number is not checked.** The hub ignores both headers, and the rule
for a person stays: never put back a file or a folder from a copy, and run one copy only. Numbering
there would reopen the journal file's rules, which took thirteen rounds to get right.

## What it does when things go wrong

The status word `server=` says why:

| Word | Meaning |
|---|---|
| `up` | answered well |
| `down` | no answer (a refused connection, or no answer in the post's time: 10 seconds plus 1 second for every 64 KiB of body, at most 55) |
| `answer-pending` | the program's own gate refused to send, because an earlier send was still unanswered; nothing left this PC |
| `redirect` | a 3xx; never followed |
| `unexpected` | a `200` that is not the server's answer, or an answer longer than the program reads |
| `busy` | a 503: the server is busy or starting; try again |
| `hub-needs-restart` | the hub on this PC answered `503 journal_unavailable`: it takes no more shots until it is restarted (see its console) |
| `key-refused` | `401`: the server does not accept this key (wrong, or withdrawn) |
| `wrong-bay` | `403`: the key is for another bay than `SIM_BAY` |
| `folder-refused` | `409`: the server does not expect this data folder; see below |
| `refusing-<status>` | any other answer |

In every case except `up` the batch stays and it tries again, the same records under the same number,
waiting longer each time, at most 30 seconds; a `Retry-After` in whole seconds is honoured up to 30
seconds. `key-refused` and `wrong-bay` wait the full 30 seconds each time: check the key file (a new one is made by `npm run sim:bay-key` and enrolled again) and
`SIM_BAY`, and ask for a new key if it was withdrawn. A 400 or 413 moves that batch to `refused.jsonl`
and it is not retried; the number is not used up. The refused file gets that batch's line once, even
if the write that follows it had to be tried again.

`folder-refused` is different: after a `409` the program sends nothing more until it is restarted,
and prints one line that points to [If something went wrong](#if-something-went-wrong).
(It keeps reading GSPro's file and queueing, so nothing is lost while you do the step.) A data folder
that cannot be used for the server set now is caught earlier still, at start: see the first case under
"If something went wrong".

- File missing (GSPro has not started a round): waits, no error.
- A copy cut off mid-write: tried again on the next look; the status says `broken` after ten seconds.
- A layout it does not know: sends nothing from that copy and says `layout_unknown`; what is already
  queued stays queued.
- GSPro empties its file at a new round: records of the earlier round still waiting are still sent.
- A shot is never twice in one post: if a record changes while its first version waits, the later
  version goes in the next post.
- Stopped and started again: it carries on from its data folder. A post that reached the server
  before a crash is sent once more as it was, and the server answers it again.
- A start that fails says what is wrong, and to stop the program and move the data folder aside (it
  may hold shots not yet sent). It never says to delete it.
- A write to the program's own files that returns having written only part of its text is an error,
  not a success.

## One post at a time, and one copy of the program

The program sends one post at a time. It waits for the server's answer, or gives up on it when the
post's time is over (10 seconds for a small one; see "How long a post may take" above), before it sends
the next one. This is the rule the hub's [API.md](../hub/API.md) sets for
every sender, and the reason is that the hub keeps, of two overlapping posts that hold the same shot,
the one whose body finished last: with two posts in flight an older copy of a shot could be put over
a newer one. The program's own sender refuses a second post while one is unanswered (the refused post
sends nothing and marks nothing, the status says `answer-pending`, and the program tries again after
a wait).

**Run one copy of the program for a GSPro file.** The data folder has a lock, the file
`collector.lock` in it, holding the process id of the copy that holds it:

- A second copy started on the same data folder (two windows, with the same `SIM_COLLECTOR_DATA` or
  both with none) **refuses to start and changes nothing**; its message names the other copy's process
  id and points here. Close the second window. The first copy is not touched.
- The lock is let go when the copy is stopped with Ctrl+C. A copy that was killed (or whose window was
  closed in a way that does not let it stop) leaves its lock behind; the next start sees that the
  process is gone, replaces the lock and prints one line saying so.
- After a restart of the PC, the process id in a leftover lock may belong to some other program. The
  start is then refused, and the message says so: stop nothing; make sure no copy of this program is
  running, move `collector.lock` out of the data folder and start again.
- A file `collector.lock.takeover` is there only while a start replaces a leftover lock. One left
  behind by a copy that was killed at that moment refuses the start with a line that begins
  `collector.lock.takeover is empty, cannot be read, or is not text this program wrote` (or
  `collector.lock.takeover was left by a copy that was killed while it replaced a lock`) and says: if no
  copy of the program is running, move that file out of the data folder and start again. A takeover
  file that is still empty is looked at for 2 seconds before it is called abandoned (a starter makes it
  and writes it at once, but on a slow disk, a network folder or one a scanner is reading that can take
  a few hundred milliseconds; a copy that was really killed at that moment leaves it empty for good, and
  costs the person who meets it the 2 seconds). An empty `collector.lock` is looked at the same way (a
  starter makes a new lock and writes it at once): only after 2 seconds is the start refused with
  `collector.lock is not a lock this program wrote`.
- Two copies started together on a data folder whose lock is a leftover: exactly one takes the folder.
  The other is told one of two lines: `Another copy of this program (process <n>) holds this data
  folder, so this one did not start and changed nothing` ... (the other has finished replacing the
  lock) or `Another copy of this program is starting on this data folder ... try again in a moment`
  (it is still at work). The same two lines meet a start made while another copy is letting go of its
  lock (stopped with Ctrl+C). On Windows any call on `collector.lock` or `collector.lock.takeover` (a
  read, the exclusive create, the rename, the removal) can fail with `EPERM` or `EBUSY` for a moment
  while the other starter holds that file or is removing it; the program takes that as the other
  starter at work, looks again a few times, and only then says to try again in a moment. It never
  sends such a start to check the folder set by `SIM_COLLECTOR_DATA`, which is right. Before it says
  to try again, it makes and removes a file of a name only it uses in the data folder: only when that
  fails too (the folder cannot be written; on Windows a folder this user may not write in answers
  `EPERM`) is the line `The data folder cannot be locked (<code>); check the folder set by
  SIM_COLLECTOR_DATA.` Any other error (not `EPERM`, `EBUSY` or `EEXIST`) in making the folder, in
  making the lock or the takeover file, or in reading the lock gets that line at once.
- **If `try again in a moment` comes back every time**, after three tries a minute apart, and no copy
  of this program is running (no other window of it is open, and Task Manager shows none), it is not
  another copy: something else is in the way, most often a `collector.lock` left read-only (Explorer's
  "Read-only" applied to the data folder and its files does this). Stop trying again. Move
  `collector.lock`, and `collector.lock.takeover` if it is there, out of the data folder, and start
  again. The program cannot tell this case from another copy still starting, so its line does not say this.
- **After the disk was full**, a refused start can leave an empty `collector.lock`. Once space is free,
  the next start waits 2 seconds and says `collector.lock is not a lock this program wrote`: do what
  that line says (if no copy of the program is running, move that file out of the data folder and start
  again). Nothing was lost.
- The lock covers a data folder, not the GSPro file. Two copies each with **its own** data folder are
  not stopped by it, and each posts every shot. Against the hosted server the second stream's first
  post replaces the first's as the one the server knows, and the first copy is refused with a `409` at
  its next post (`folder-refused`). Against a hub on this PC nothing refuses either, and the hub can
  be left on an older version of a shot. So run one copy per bay PC; if two ran, stop both, keep both data folders and
  choose exactly one: [Two copies ran on one GSPro file](#two-copies-ran-on-one-gspro-file).

## If something went wrong

There are two steps, and the cause says which. **If two copies of the program ever ran on one GSPro file (each with its own data folder), do not start with an empty data folder: do [Two copies ran on one GSPro file](#two-copies-ran-on-one-gspro-file).** For every other cause below (a folder or a file damaged, put back from a copy, or refused at start) the step is this one: **Stop the program, move the whole data folder aside (do not delete it, and do not
put any of it back), and start the program with an empty data folder.**

What that does: the program reads GSPro's file again and sends every shot still in it, at its latest
version (the server answers `unchanged` for a shot it already holds in the same version and `revised`
for one it holds in an older version). **Against the hosted server an empty folder is a takeover:** it is a new stream, which
the server takes at its post 1 and knows from then on, and the old folder's stream is refused from then on. It re-reads only what GSPro's file still holds.
Shots that were waiting in the old folder and that GSPro's file no longer holds (an earlier round, or
from before the file was emptied) are not sent: keep the folder you moved aside for that reason, but
**never start the program on it again**: its waiting shots are older copies, and the program cannot tell
which round they belong to.

The cases that lead here:

- **A second window.** On the same data folder the second copy refuses to start and changed nothing:
  close it and carry on, no step. If two copies ran with a data folder each, close both and do
  [Two copies ran on one GSPro file](#two-copies-ran-on-one-gspro-file), not the step above: an empty folder for each would be two takeovers.
- **A start that is refused because of where the folder sent to.** The program prints
  `sim collector did not start: ` and one of these two lines, before GSPro's file is read or anything
  is sent, and ends with exit code 1:
  - `This data folder has already sent shots to another server address or another bay than the ones set now (SIM_HUB_URL, SIM_BAY). A data folder belongs to one server and one bay for good. Stop the program and move the data folder aside (it may hold shots not yet sent), then start again.`
  - `This data folder has sent or queued shots, but it was used before it recorded where it sends to (for example by a hub on this PC), so it cannot be used for a server with a key: the shots it has already sent would never reach that server. Stop the program and move the data folder aside (it may hold shots not yet sent), then start again.`

  Either way: stop the program and keep the folder as it is, aside; start with an empty one (for the
  server, set `SIM_COLLECTOR_DATA` to a folder that does not exist yet). The new folder sends only the
  shots GSPro's file holds when it starts: a round that only the hub on this PC holds is not copied to
  the server, and stays on that hub. A folder that has sent to a hub on this PC at one port, and is
  started against a hub at another port, is refused the same way (the first line).
- **A start that is refused.** The message says what it found ("The record of what was sent is
  damaged", "The outbox file is damaged", "do not belong together", "shorter than the record of what
  was sent", "has no record of what was sent beside it") and to move the data folder aside. A
  folder the earlier version left with shots queued and nothing yet sent is one of these: it is now
  refused, because the outbox is never made before `sent.json`. The shots it held are sent again from
  GSPro's file, if GSPro's file still has them.
- **A folder or a file put back from a copy or a backup**, whole or in part: `sent.json` or
  `outbox.jsonl` alone, or a whole folder from an older day. It is an old folder, whatever it looks
  like.
- **Going back a version.** A program from before this change refuses a data folder that a later
  program has tidied ("The outbox file is damaged"), and it sends no post numbers. To go back to an
  older version, move the data folder aside.
- **The `folder-refused` state** (the server answered `409`, and the program printed one line pointing
  here): the server does not expect this data folder. It does not say why to the program; the reasons
  are the same number with other records, an older number, a number missing, a stream it has had
  before, or a first post that is not number 1.

### Two copies ran on one GSPro file

Two copies, each with its own data folder, are not stopped by the folder lock, and each posts every shot. Against the hosted server the stream of the **last post the server took** is the one it
still accepts; the other folder's next post is refused with a `409` (`folder-refused`). Do this, in this order, and nothing else:

1. **Stop both copies** (Ctrl+C in each window). **Keep both data folders exactly as they are**: delete nothing, move nothing, put nothing back.
2. **Choose exactly one copy**, and restart that one **on its own data folder, with no new stream** (the same `SIM_COLLECTOR_DATA` it had). Against the hosted server, which folder the server
   still accepts is found by trying: start the program on one of the two folders. If its lines show `server=up` and the counts move, it is the folder the server accepts: it is your one copy, leave it running. If it prints
   `the server does not expect this data folder` (`server=folder-refused`), it sent nothing and replaced nothing: stop it and start the **other** folder in the same way. Never start both at once. A folder with nothing to send (GSPro's file holds no shot it has not already sent) shows neither: a folder with nothing to send stays `unknown` until a shot is played, and a wrong choice is refused at its next post, with the line that sends you back here; nothing is lost either way.
3. **Set the other folder aside** (a folder with its own name, somewhere that is not `SIM_COLLECTOR_DATA`) and **never start the program on it again**: its waiting shots are older copies of shots GSPro's file holds or the server already has, and the
   program cannot tell which round they belong to.

Why nothing is lost: both copies read the same GSPro file, so the copy you keep sends every shot the file still holds from its own position, and a shot the server already took is answered `unchanged` or `revised`. The server's stream for the bay is
not replaced, so nothing the other copy posted is thrown away.

**Against the hub on this PC** nothing refuses either copy and either folder is accepted: stop both, keep both folders, choose either one, restart it on its own folder, set the other aside and never start it. The hub holds the latest version of each shot it was sent; a copy that is
behind sends the newer version again when GSPro's file next changes.

**A new, empty data folder is only for a folder the server refuses at start** (the two refusals below), or one put back from a copy. It re-reads only what GSPro's file still holds, and against the hosted server it is a takeover: the server takes its post 1 as the bay's new stream and refuses every other stream
from then on. Never use it to cure two copies: it throws away the position of both folders and puts a new stream over the one the server held.

## Reading the scores

`npm run sim:scores` (`sim/cli/scores.ts`; it is a separate command, not part of this program) asks for
this bay's rounds and prints the scorecard, in the text the other tools print one (`npm run sim:scorecard`,
`npm run sim:replay`). It reads `SIM_HUB_URL` and `SIM_BAY` from the environment and the key from the same key file, never from
its arguments (any argument is refused with one line that does not repeat it), and checks them with this
program's own checks: plain `http` only to this PC, a key needs a bay and an `https` address, a bay needs a
key. With a key it asks `GET /v1/bays/<bay>/rounds` of the server; with none it asks a hub on this PC
(`GET /v0/rounds`, default `http://127.0.0.1:5077`). A redirect is never followed. It reads at most 8 MiB of
an answer and waits at most 10 seconds. It writes nothing to disk and prints nothing of the key or the
address. On any answer but a good `200` it prints the status number and one plain line to stderr and exits
with 1, and never any of the answer's body; a `200` that is not the scores it knows is told the same way. A
setting that is refused ends with 1 and one line; an argument ends with 2.

## Limits

- Shots are captured only while the program runs. If it is down while GSPro starts a new round,
  shots of the earlier round it had not yet queued are gone.
- While the server cannot be reached, waiting shots are kept on disk and in memory (about 13 MB for an
  eight-player round).
- The outbox is tidied: when nothing is waiting and the file is over 1 MB it is rewritten to one
  short line per shot of the current round. Each append is forced onto the disk before it counts.
  A cut-short last line (a crash mid-write) is dropped at start, and one line says so.
  The tidy-up replaces the outbox first (it begins with a header line that numbers the tidy-up) and
  then writes the record of what was sent with the same number. If the program is stopped or crashes
  between the two, the next start sees that the outbox is one tidy-up ahead and finishes the job: shots
  already acknowledged are not sent again, except the one batch whose acknowledgement could not be saved,
  which is sent once more with the content the server already holds. If the second write failed and the program went on, the
  shots it queued after the tidy-up wait on the disk after the tidy-up's lines; the next start finds
  them there and sends them. Files that do not belong together (any
  other pair of numbers) stop the start with a message to move the data folder aside. An empty read of
  GSPro's file never starts a tidy-up. The header costs one short line, read once at start, in the
  same pass over the file as every other line.
- `sent.json` is written before the outbox is first made, and carries the stream, the last number
  acknowledged and how many records the post now being sent covers. A start that finds an outbox with
  shots in it and no `sent.json` is refused.
- When writing a shot to the outbox fails, the outbox is cut back to what the program had counted
  before anything else is written, so a shot is never in it twice. If that cut-back fails too, nothing
  is appended until one has worked, and it is tried again after 1 second, then 2, 4, ... at most 30
  seconds, not on every look at GSPro's file.
- If the program is stopped between a refusal's line in `refused.jsonl` and the write of `sent.json`
  that follows it, the next start refuses the batch again and the file holds its line twice. Within one
  run it holds it once.
- `refused.jsonl` is never cleared by the program.

Tests: `npm run test:sim`.
