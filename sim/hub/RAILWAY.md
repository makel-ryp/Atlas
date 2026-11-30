# Setting up the hosted sim server on Railway

One page, in the order you do it. It holds no secret, no address and no project or environment name:
you type those in yourself.

**Read this first.** Every setting name below ("Root Directory", "Custom Start Command", "Healthcheck
Path", "Generate Domain", "Deploy Latest Commit", "Public Access") is from Railway's docs as read on
2026-11-30, **not seen on screen**. If a name on your screen differs, trust the screen and tell whoever
reads this next. Nothing here has been run on Railway or on Linux: the first deploy is the first run
there. What the code does is in [README.md](README.md) and [API.md](API.md) (version 1).

## 1. The database

In the project, have one Postgres database service (this note calls it `Postgres`; if yours is named
otherwise, use its name in step 5). **Never add Public Access (a public address) to it.** The server
reaches it over the project's private network, and so does the key command (step 8). The server makes
its own tables when they are missing.

## 2. The service

New service, from the GitHub repo, on the branch **`forge-port`** (after the card is merged there).

## 3. Its settings

- **Root Directory:** `/sim`. Railway then builds only that folder: it has its own `package.json` and
  lock file (`pg` and `tsx` are all it installs; the test database is never installed here).
- **Start command:** `npm start`. Type it in; do not rely on Railway to guess it.
- **Health check path:** `/healthz`. It answers `200` as soon as the database can be reached, even
  while a second copy waits for the first to end, which is what a redeploy needs.
- **Automatic deployments: off** on the connected branch, so a merge into `forge-port` is not a release
  by itself. A deploy is then started by hand: on the service, **Deploy Latest Commit**.

## 4. A public address

**Generate Domain** on the service. If Railway asks which port, it is the value of `PORT` that Railway
sets itself; the server reads `PORT` and needs nothing from you.

## 5. The one variable

On the service, one variable: `SIM_HUB_DATABASE_URL`, as a **reference** to the database service's
`DATABASE_URL`, written `${{Postgres.DATABASE_URL}}` when that service is named `Postgres`. Do not paste
the address itself. With this variable set, `npm start` runs the hosted server; without it, it runs the
hub that listens on one PC only, and the health check would answer for the wrong thing.

## 6. The first deploy

Deploy it (**Deploy Latest Commit**). Then look at, in this order:

1. **The build log:** the Node version it picked (the package asks for 22.12 or later), and that it
   installed with `npm ci` inside `sim/` and found no error.
2. **The deploy log:** these lines: `hosted: listening, waiting for the writer lock`,
   `sim hub (hosted) listening on port <n>`, `hosted: connected to the database, waiting for the writer
   lock`, `hosted: holding the writer lock, reading posts back`, then `hosted: ready, 0 posts read back
   for 0 bays` (the number of posts is 0 only on the very first deploy). A line `hosted: database not ready (<code>), trying again` means the variable in step 5
   does not reach the database: check the reference and the service name.
3. **The health check passes** and the deploy goes live. If it never passes although the log says
   "listening": the server listens on all IPv4 addresses (`0.0.0.0`) only, not on IPv6, and this was not
   tested on Railway. If Railway's check or its private network needs IPv6, say so; the fix is one line
   in the server, not a setting.
4. **A request over `https` is answered.** Open `https://<the generated domain>/healthz` in a browser:
   `{"ok":true}`. Any other address, with no key, answers `401`: that is right, and shows the server (not
   Railway's own error page) is answering.

## 7. The first key

A key is made by a command that reads `SIM_HUB_DATABASE_URL`. Run it inside the running service, where
that variable is set and the database is private: open a shell in the service (Railway's command-line
tool has `railway ssh` for that; again from its docs, not seen), then, in the folder that holds
the service's `package.json`:

```
npm run keys -- make <bay>
npm run keys -- list
npm run keys -- withdraw <bay> [<number>]
```

`<bay>` is 1 to 32 lower-case letters, digits and hyphens. `make` prints the key **once**; copy it at
once to where the bay PC will read it, and not into a chat, a ticket or a Railway variable. The server
keeps only a fingerprint, so a lost key is withdrawn and a new one made. `list` shows bay names, key
numbers and dates, never a key. A bay can hold two live keys, so a new key can be in use before the old
one is withdrawn; with two, `withdraw` needs the number from `list`. A withdrawn key is refused from the
next request on, with no restart.

## 8. The bay PC

Three settings in the environment of the bay program (see the [collector README](../collector/README.md)):

- `SIM_HUB_URL`: `https://<the generated domain>` (no path).
- `SIM_BAY`: the bay's name, as in `make`.
- `SIM_BAY_KEY`: the key.

Start it, play a hole, and read the scores with that key:
`GET /v1/bays/<bay>/rounds` with `Authorization: Bearer <key>`. The status line shows `server=up`; a
`key-refused`, `wrong-bay` or `folder-refused` word is explained in the collector README.

## 9. A note on Railway's settings files

Railway's "config as code" files (`railway.json`, `railway.toml`) are deprecated: from its docs, a new
service cannot use them and they stop being read on 2027-01-01. So **nothing here uses one**, and the
settings above are typed into Railway. The repository's root has a `railway.json` for another service:
this service does not rely on it; if the first build log shows that service's start command or health
check path being applied to this one, stop and ask. Railway's replacement, `.railway/railway.ts`, is
applied with its command-line tool and not read on deploy; whether to use it is your call, and nothing
here is built on it.
