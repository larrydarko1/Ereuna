![Ereuna Header](frontend/public/banner.png)

<div align="center">

### Portfolio Project — Proof of Work

**This repository is open-sourced as a portfolio demonstration only.**  
⚠️ **Non-commercial use only** — See [LICENSE.md](LICENSE.md) for terms.

</div>

![Ereuna Demo](frontend/public/heroAnimation.gif)

---

## Current status — read this first

**This repository is mid-rewrite and is not production-ready. Don't deploy it.**

Ereuna was my first project — I learned to code by building it. It ran in production
for a startup that didn't work out, and at its peak it was a real system: 60k+
instruments, ~450M documents, 10–20M websocket messages a day, 14 containers on a
single VPS behind Traefik.

It was also badly engineered, in the specific way a first project is badly engineered:
logic in the wrong layer, no consistent error contract, business rules computed in the
browser, a Python service doing a job that had no reason to be a separate language.
It worked, and I could no longer defend how it worked.

So I'm rewriting it, domain by domain, against a written standard I wrote first. That
rewrite is what you're looking at. As of **2026-09-13**, batches 1–8b are done —
foundation, auth and app shell, charts, screener, portfolio, frontend restructuring,
and the realtime services rebuilt in Node — and the charting layer, which was the last
thing in the tree living outside the rules, has been restructured, gated and tested
along with everything else.

### What that means for anyone reading the code

- **The app does not currently work end to end.** I know of open bugs and I'm working
  through them in order. Fixes land as batches, not as one big-bang restoration.
- **The live market-data path is proven at volume only on the simulator.** The
  ingestor holds one socket to the vendor's trade feed and the worker buckets that
  stream into candles. That path and the nightly batch have run against the real
  feed for one trading day on three symbols, and against the feed simulator (below)
  at about 10M trades over a full session on a copy of the whole database. A full
  universe on the real feed has not run yet.
- **There is no infrastructure in this repo.** No Dockerfiles, no compose, no Traefik,
  no Prometheus/Grafana/Loki. That was all deliberately dropped from scope. Infra isn't
  where my strength is, rebuilding it correctly would cost more time than the rewrite
  itself, and a portfolio repo doesn't need to be deployable to be readable. The
  production stack described in older versions of this file was real — it just isn't
  what this repository is anymore.
- **Test coverage is high, and you should discount it accordingly.** See the note below.
- **Nothing here is production-ready until I've read it myself.** That review is months
  of work and it hasn't happened yet. See the note below for why I'm not rushing it.

The banner and demo GIF above are from the pre-rewrite version, and show features that
have since been cut or are being rebuilt.

### What the market data covers

All market data comes from one vendor, Tiingo: daily and live prices for stocks, ETFs
and funds, and financial statements for US stocks. One vendor is not enough to keep a
market data app correct without someone looking after it, because part of what such an
app needs is not in Tiingo's catalogue:

- **Corporate actions arrive when they happen, not before.** There is no calendar of
  upcoming splits and dividends; each one reaches the app in the daily bar of the day it
  takes effect.
- **No reference data for listings.** New listings, delistings, ticker changes and
  exchange moves are not published as events. New listings don't enter the app on their
  own, and a symbol counts as delisted once it has gone 14 days without a daily bar, so a
  ticker change reads as the old symbol going quiet.
- **Fundamentals cover stocks only.** Funds, ETFs and crypto have no financial data to
  screen on.

Crypto prices are available, live and daily, and I left them out on purpose: a market
that never closes needs its own ingestor running around the clock, and with no
fundamentals behind them most of the app's columns would be empty for every coin.

A fully automated version would take more than one vendor (one for reference data and
corporate-action calendars, another for fund and crypto fundamentals) and manual review
for the cases no vendor covers cleanly. That is beyond the scope of this project rewrite,
so these are documented limits of this repository rather than open bugs.

## How this was built

This rewrite is AI-assisted, and I'd rather say so than let you guess from the commit
velocity.

I did not hand-type 65,000 lines in a week, and nobody should claim they did. What I
wrote is the layer above the code:

- **The standard.** A written spec covering git, TypeScript, Vue, SCSS, HTML, i18n, API
  design, database, env, websockets, error handling, testing and refactoring — authored
  before the rewrite started, and held against a reference implementation so that
  "how should this look" always has an answer.
- **The architecture and its rationale.** Every non-obvious decision in this codebase is
  recorded with the reason it was made. Why the gateway has deliberately _no_ Redis
  adapter. Why the candle index is ascending when every read is newest-first. Why the
  ingestor and the aggregate role are singletons and cannot be `worker_threads` inside
  the API. Why migrations are forward-only and never touch indexes. Those are judgment
  calls, and they're mine.
- **The bar it has to clear.** Nothing lands here because it looks right. Eighteen custom
  gates in [`scripts/checks/`](scripts/checks/) run as `npm run ci:check` alongside ESLint,
  Prettier, stylelint, typecheck and the test suites, and each gate is there for a specific
  failure that's invisible in a diff — a locale missing a key renders its own dotted path;
  a theme missing a token is an invisible element in that theme only. What I own is the
  decision that all of them are green before a batch is called done, and the calls about
  which ones are inverted here on purpose — the gateway gate that _fails_ if a Redis
  adapter appears, the security gate that allows exactly two unauthenticated mounts.

That's the difference I'd point at. Vibe coding is accepting output with no spec and no
verification. Here the spec and the verification came first, and the generated code has
to survive them.

**On the test numbers:** unit coverage sits at 94% of lines and 83% of branches across
298 test files, plus 11 Playwright end-to-end specs. Treat that as evidence the suite
exists and passes, not as evidence the code is correct — tests generated alongside the
code, from the same spec, can encode the same misunderstanding the code does. The gates
catch structural drift. They don't catch a wrong idea, faithfully implemented and
faithfully tested.

So the review is the work that's left. Over the coming months I'll read this codebase
line by line — not skim it, read it — and when I've done that and I'm satisfied with
what I find, I'll give the go-ahead for production myself. I'm not doing it now. It's
months of careful work, I don't have the time for it this side of the rewrite, and I've
watched enough people burn themselves out sprinting at the end of a project to know that
forcing it would produce a worse review than doing it slowly. Until that review is
finished, the honest answer is that this repository is unproven, and I'd rather state it
than have you find it.

---

## What it does

A market research app: screener, charts, portfolio simulation, market data.

- **Dashboard** — market outlook overview
- **Screener** — 40+ filters, mini charts, customizable tables, multi-screener with
  overlap detection, per-user hidden list
- **Charts** — a forked and extended build of TradingView's Lightweight Charts (v4, when i started the original project),
  watchlists, fundamentals panels
- **Portfolio simulation** — up to 10 portfolios, benchmarks, cash deposits and
  withdrawals, long and short positions, fractional shares, leverage to 10x, full CRUD
  on every trade
- **Account** — CRUD, recovery codes, 2FA, 6 themes (3 dark, 3 light), 18 languages

The portfolio is **event-sourced**: the trade log is the only thing stored, and cash,
positions, value history and every statistic are replayed server-side after each write.
Nothing is incremented in place, which is what makes editing or deleting a trade safe.
No portfolio number is ever computed in the browser.

## Tech stack

**TypeScript end to end.** There is no Python in this repository — the two services that
used to be FastAPI are now Node workspaces.

- **Frontend** — Vue 3.5 (`<script setup>`), TypeScript, Vite, vue-i18n, SCSS. No Pinia;
  state lives in composables grouped by domain.
- **API** — Node.js, Express, Zod, MongoDB, Socket.IO
- **Worker** — Node.js; realtime candle aggregation and the nightly batch, split by role
- **Ingestor** — Node.js; a single socket to the vendor's trade feed
- **Shared** — `@ereuna/shared`, consumed as TypeScript source by every workspace
- **Data** — MongoDB (time series collections for candles), Redis (streams + pub/sub)
- **Market data** — Tiingo

Requires **Node >= 24**.

## Why I built it

To speed up my weekly screening routine.

My strategy is running several screeners with few filters each and looking for overlaps —
the more a symbol repeats, the stronger the signal. Running them one at a time and
comparing lists by hand was slow, error-prone, and full of results I didn't care about.

**Before:**

```
Screener 1 → Results A (200 stocks)
Screener 2 → Results B (180 stocks)  } Manual comparison
Screener 3 → Results C (150 stocks)  } Look for overlaps
Screener 4 → Results D (220 stocks)  } Human error prone
              ↓
      Final list (maybe 30-40 stocks)
      Time: hours
```

**After:**

```
Screener 1 + 2 + 3 + 4 → [Multi-Screener Engine]
                              ↓
                    Automatic overlap detection
                    Sort by duplicate count
                    Apply hidden list filter
                              ↓
                    Final list (30-40 stocks)
                    Strongest signals first
                    Time: minutes
```

Each user can hide assets they never want to see — meme coins, zombie penny stocks —
and they stop appearing in query results. They're still reachable in the Charts section,
which reminds you they're hidden.

## Running it locally

You need MongoDB and Redis running. The real market-data feed and the nightly batch
need a Tiingo API key; the live path can run without one, on the feed simulator.

```bash
npm install

# frontend (:3500) + api (:5500) + worker + ingestor, on the real feed
npm run dev

# the live path with no key: the stack plus the ingestor, on the feed simulator
npm run sim:reset   # once first: copies your database into EreunaSim
npm run dev:sim
```

`dev:sim` never touches your real data. Its trades become real candles, on every
timeframe up to weekly, so it runs on a copy: the `EreunaSim` database and Redis
database 1 (the names are in the root `package.json`'s `config`). `npm run sim:reset`
makes that copy from the database `db/.env` names and empties the sim's Redis keys;
run it again whenever the copy should start over from real data. You log in to the
sim stack with your usual account, since the copy has it. Don't run `dev` and
`dev:sim` at the same time: Redis delivers published messages to every database.

Each process also runs on its own:

```bash
npm run dev:ingestor          # vendor trade feed → Redis stream
npm run feed:sim              # a local stand-in for the vendor feed, on the sim copy
npm run dev:ingestor:sim      # the ingestor, pointed at the simulator and the sim copy
npm run dev:worker            # both roles (default for local work)
npm run dev:worker:aggregate  # realtime bucketing only
npm run dev:worker:organize   # nightly batch only
npm run nightly               # the nightly batch once, now, then exit
npm run backfill              # fill the daily bars a restore from an old backup lacks; run before nightly
```

Database:

```bash
npm run db:migrate         # forward-only migrations
npm run db:migrate:status
npm run backup             # the whole server, and the writes it takes meanwhile → backups/<timestamp>
npm run restore -- backups/<timestamp>
```

### MongoDB setup (one-time)

MongoDB runs as a **single-node replica set**, locally as in production. It is still one
server holding one copy of the data, but a replica set keeps an oplog, the list of every
write it takes, and `npm run backup` needs it to make the backup one moment rather than
each collection at a slightly different one. The API, the worker and the ingestor refuse
to start on a standalone server.

1. Add these two lines to the end of your `mongod` config file:

    ```yaml
    replication:
        replSetName: rs0
    ```

    Where the file is depends on how MongoDB was installed:

    | Installed with           | Config file                                                | Restart                                           |
    | ------------------------ | ---------------------------------------------------------- | ------------------------------------------------- |
    | Homebrew, Apple silicon  | `/opt/homebrew/etc/mongod.conf`                            | `brew services restart mongodb-community`         |
    | Homebrew, Intel          | `/usr/local/etc/mongod.conf`                               | `brew services restart mongodb-community`         |
    | Linux package (apt, dnf) | `/etc/mongod.conf`                                         | `sudo systemctl restart mongod`                   |
    | Windows installer        | `C:\Program Files\MongoDB\Server\<version>\bin\mongod.cfg` | `Restart-Service MongoDB`, in an admin PowerShell |

2. Restart MongoDB with the command in the same row, then initiate the set once:

    ```bash
    mongosh --eval 'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "localhost:27017" }] })'
    ```

3. Check it. This prints `rs0`:

    ```bash
    mongosh --quiet --eval 'db.hello().setName'
    ```

The connection strings don't change, and the set is stored with the data, so this is
never run again. A server started by hand rather than from a config file takes
`--replSet rs0` instead, which is how production starts it, initiated the same way, once.

`npm run backup` dumps the **whole server**, because `--oplog` refuses `--db`, and the
restore takes only Ereuna's database out of it. A production server holds only that
database, beside MongoDB's own small `admin`, `config` and `local`. A development one
also holds `EreunaSim`, about as big as the real database, and `mongodump` has no way to
leave one database out. Drop it first if the time or the disk matters;
`npm run sim:reset` makes it again. The candles are the one exception to the single
moment: they come back as the dump read them, so stop the worker first if the bars it
writes during the run matter.

### Environment

Most infra values have working local defaults, so a fresh clone starts with very little.
Three secrets have no default and will kill the process at boot if missing:

```bash
JWT_SECRET=            # 32+ characters
TOTP_ENCRYPTION_KEY=   # 64 hex characters (AES-256-GCM key for TOTP secrets at rest)
TIINGO_KEY=            # required by the ingestor, and by the worker unless WORKER_ROLE=aggregate
```

Optional overrides: `MONGO_URI`, `MONGO_DB`, `REDIS_HOST`, `REDIS_PORT`, `REDIS_DB`, `TIINGO_URL`,
`TIINGO_REQUESTS_PER_HOUR`, `TIINGO_FUNDAMENTALS`, `PORT`, `CORS_ORIGIN`, `LOG_LEVEL`, `WORKER_ROLE`. In production the
schema rejects any value that's still a recognisable dev placeholder, rather than quietly booting
with it.

`TIINGO_REQUESTS_PER_HOUR` (9,500 by default, of the Power plan's 10,000) is one allowance every
worker process shares, counted in Redis, so a nightly and a backfill running together can't
overspend it. After a 429 none of them sends anything for an hour, and the backfill stops where
it is; running it again picks up from there.

`TIINGO_FUNDAMENTALS=false` is for a key without Tiingo's Fundamentals add-on. The nightly then
skips the statements step and keeps the ones already stored, which the valuations go on reading.
Left `true` without the add-on, every stock's request is refused and still counted, about two
hours of the allowance a night.

## Architecture

```
Ereuna/                              # npm workspaces monorepo
├── packages/shared/                 # @ereuna/shared — cross-workspace contracts
│   └── src/
│       ├── config/env.ts            # shared Zod env fragments
│       ├── db/indexes.ts            # the ONE place a collection or index is declared
│       └── market/realtime.ts       # every Redis key and channel name
│
├── frontend/                        # Vue 3 SPA
│   └── src/
│       ├── api/                     # typed HTTP clients
│       ├── components/              # auth, charts, dashboard, portfolio,
│       │                            #   screener, ui, user, viz
│       ├── composables/             # domain state (no Pinia)
│       ├── constants/               # enums, icon path registry
│       ├── lib/charting/            # the charting layer: engine/ (forked
│       │                            #   renderer), drawings/, patterns/, shared/
│       ├── locales/                 # 18 locales, every key in every file
│       ├── router/  styles/  types/  utils/  views/
│
├── api/                             # Express REST + Socket.IO
│   └── src/
│       ├── routes/                  # validate and delegate
│       ├── services/                # business logic
│       ├── gateway/                 # Socket.IO, on the API's own HTTP server
│       ├── lib/                     # one external concern each
│       ├── middleware/              # auth, error handler
│       └── utils/                   # pure
│
├── worker/                          # realtime aggregation + nightly batch
│   └── src/
│       ├── aggregate/               # XREADGROUP → 7 timeframes → MongoDB
│       ├── organize/                # the 19:00 ET dependency line
│       ├── lib/tiingo.ts            # the only module that talks to the vendor
│       └── utils/                   # pure indicator maths
│
├── ingestor/                        # ONE socket to the vendor trade feed
├── db/                              # forward-only migrations + schema docs
├── e2e/                             # Playwright specs
└── larry.config.ts                  # the 18 gates, configured for this repo
```

### The realtime path

Three processes, joined only by Redis. Each is a separate workspace because none of them
can be collapsed into another.

```
ingestor → holds ONE socket to the vendor's trade feed, XADDs `tiingo:stream`
   │
   ▼
worker   → aggregate: XREADGROUP over that stream, buckets into 7 timeframes,
   │                  writes each closed candle to MongoDB, publishes `aggr:{tf}`
   │       organize:  the nightly batch, 19:00 ET
   ▼
api      → one `psubscribe aggr:*` per process, fans out to Socket.IO rooms
```

**The feed simulator** stands in for the vendor, not for the ingestor: a local websocket
that speaks Tiingo's protocol, so the real ingestor, aggregator, API and chart all run
against it. It prices the symbols the ingestor subscribes to from their last daily bar,
trades each in proportion to its last volume, and runs the tape busiest at the open and
the close. `--rate` sets the average trades per second (`npm run feed:sim -- --rate 430`
is about 10M over a session). The trades become real candles in the database the
aggregator writes to, which under `dev:sim` is the `EreunaSim` copy. The ingestor
reaches it through `TIINGO_URL`, which production refuses unless it is `wss://`.

The ingestor and the aggregate role are **singletons**. Two ingestors double-subscribe
upstream and write every trade twice; two aggregators split the consumer group and each
build half a candle out of half the trades. That's what `WORKER_ROLE` buys — one image,
one entry point, and the ability to pin `replicas: 1` on the aggregate deployment. The
nightly run takes a Redis lock instead, so a second organize replica skips a night another
one is already running rather than writing the same bars twice.

Websockets are Socket.IO on the API's own HTTP server, one port, authenticated with the
access token on the handshake. There is deliberately **no Redis adapter**: the adapter
exists to route an emit raised on one pod to a socket on another, and here every pod
already holds every bucket its own sockets need.

The nightly run is a straight dependency line, not a scheduler: prices → splits →
dividends → weekly → delist → fundamentals → metrics → valuations → market stats →
holidays → prune. Each step is isolated, so one vendor outage costs one step and not
the run. The delisting scan is skipped on a night the price step failed, and refuses to
retire more than 5% of the universe at once, since only a price outage silences that many
symbols. Statements are fetched for stocks only, since nothing else files them (and not at all
with `TIINGO_FUNDAMENTALS=false`), and
crypto is left out on purpose (see [What the market data covers](#what-the-market-data-covers)).

### Database notes

`packages/shared/src/db/indexes.ts` is the single place a collection name or an index is
declared. The API applies its manifest at boot; the worker applies the candle and
reference manifests.

The seven candle collections are MongoDB **time series** collections, keyed on
`(tickerID, timestamp)` ascending — `tickerID` is an equality match, so the server walks
the ascending index backwards for a newest-first sort at the same cost, and a descending
copy would have cost hours of index build for nothing.

Migrations are **forward-only** and never touch indexes. There's no `down()` — a
reversal that loses data is a second, unreviewed migration that runs during an incident.
Adding an index is a manifest entry applied at the next boot; _dropping_ one is a
migration, because a drop applied at boot would rebuild the index on every restart of
every replica.

## Quality gates

```bash
npm run ci:check    # everything below, in order
```

Eighteen gates in [`larry.config.ts`](larry.config.ts), run by `npm run check`. Each is a
gate from [@larrydarko/lint-config](https://www.npmjs.com/package/@larrydarko/lint-config), the
package my projects share, and the config holds only this repo's answers — its paths, its
thresholds, and the reason next to each one. Alongside them: ESLint (the same package's
base and standards, wired to Ereuna's folders in `eslint.config.js`), `prettier --check`,
stylelint, typecheck, the unit suite with coverage, and Playwright.

Two gates are inverted from the written standard on purpose and say so in their comments:
`ws-standards` _fails_ if a Redis adapter appears on the gateway, and `security-drift`
allows exactly two unauthenticated mounts and fails on a third.

Nothing is excluded from them. The charting layer used to be — 208 files of vendored
upstream code, skipped by every gate, with typecheck errors written off as out of scope.
It isn't vendored any more: it's 214 first-party files under
[`frontend/src/lib/charting/`](frontend/src/lib/charting/), it typechecks clean, it lints
under the full rule set, every custom gate reaches it, and it's in coverage scope with
the rest of the repo. The eleven files in it that couldn't get under the 400-line cap are
recorded in a baseline with the reason each one stayed long, and that baseline is a
ratchet — a file may shrink but never grow.

## Dependencies

Runtime dependencies only, per workspace — everything else in the tree is build or test
tooling, listed at the end.

**Shared** (`@ereuna/shared`) — Zod, Pino, prom-client. Every other workspace depends on
it and it is consumed as TypeScript source, so its three are effectively the floor
everywhere: the logger, the env schema fragments, and the `/livez` + `/metrics` probe
listener the headless processes run.

**Frontend** — Vue 3, Vue Router, Vue I18n, axios, socket.io-client, QRCode.vue,
fancy-canvas. Vite, TypeScript and SCSS are build tooling, not runtime dependencies.
The charting layer is **not** a dependency: the fork of Lightweight Charts lives in the
tree as first-party code under `lib/charting/`, held to the same gates as everything
else — `fancy-canvas`, upstream's canvas-sizing package, is the one thing it still
imports from outside. Charts outside it are hand-written SVG in `components/viz/`,
scaled by `viewBox`.

**API** — Express, Zod, MongoDB driver, Socket.IO, IORedis, Argon2, jsonwebtoken,
otpauth (TOTP), Helmet, cors, cookie-parser, Pino, prom-client, dotenv. Rate limiting is not a
library: `lib/rate-limiters.ts` is a Redis-backed token bucket, so the tiers hold across
replicas rather than per process.

**Worker / Ingestor** — MongoDB driver, IORedis, Zod, prom-client, dotenv. Logging is
the shared Pino instance, not a direct dependency of either. The ingestor's vendor socket
uses Node's native `WebSocket`, so there's no client library.

**DB** — migrate-mongo, the CLI that runs the forward-only migrations, and the MongoDB
driver.

**Tooling** — Vite, vue-tsc, TypeScript, sass-embedded, tsx, tsc-alias, Vitest, MSW,
Playwright, concurrently, and [@larrydarko/lint-config](https://www.npmjs.com/package/@larrydarko/lint-config),
which brings ESLint, Prettier, stylelint, knip and jscpd.

**External** — Tiingo (market data).

## Versioning

Versions are calendar-based, `YYYY.M.PATCH`: the year and month a release ships, then
how many releases came before it that month. Ereuna is a web app, so there's no old
version to stay on, and the number says how recent a release is. What changed, and what
an upgrade asks you to do, is in [CHANGELOG.md](CHANGELOG.md), which also explains the
older numbers in the history.

## Acknowledgments

- **TradingView** — for Lightweight Charts, forked and extended here
- **Tiingo** — for the market data APIs
- The Vue, Node and MongoDB communities, and the maintainers of everything above

## Contact

- **Email:** [hello@larrydarko.dev](mailto:hello@larrydarko.dev)
- **GitHub:** [@larrydarko1](https://github.com/larrydarko1)

## License

⚠️ **CC BY-NC-SA 4.0 — non-commercial use only.**

You may **NOT** use this code for commercial products or services, SaaS platforms,
revenue-generating applications, or reselling / repackaging / sublicensing.

You **MAY** use it for learning, portfolio review and technical interviews, personal
non-commercial projects.

See [LICENSE.md](LICENSE.md) for complete terms. For commercial licensing, email hello@larrydarko.dev.
