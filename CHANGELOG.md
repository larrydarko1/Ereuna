# Changelog

All notable changes to Ereuna are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
versions follow [calendar versioning](https://calver.org/) as `YYYY.M.PATCH`: the year
and month a release ships, then how many releases came before it that month
(`2026.11.0`, then `2026.11.1`). Ereuna is a web app, so nobody stays on an old
version. The number says how recent a release is; a release that needs something
done to upgrade opens with `### Upgrading`.

**The rewrite has never been deployed and is not production-ready** (see the README's
[current status](README.md#current-status--read-this-first)). Until it is, a version
here marks a point in development, and its date is the day the number was set.

## [Unreleased]

### Added

- `TIINGO_FUNDAMENTALS=false` in the worker's env skips the nightly statements step, for a
  Tiingo key without the Fundamentals add-on. Without it every stock's request was refused
  and still counted against the hourly allowance.

### Changed

- The screener's MACD signals use the same exponential moving average as the chart's
  EMA overlay, started from the average of the first period. The screener used to start
  it from the first close, so the two could disagree on the same symbol; on a long price
  history the readings barely move.
- The API, the worker and the ingestor no longer read a `.env` file themselves. In
  development their npm scripts hand it to Node; in a deployment their settings come only
  from the environment it sets, so a stray `.env` beside the build can't fill in a setting
  the deployment forgot.

### Fixed

- Search puts a stock ahead of an equally good ETF, fund or crypto match, as it was
  meant to. The boost checked for an asset type the data never stores.
- The screener no longer lists delisted assets, and its filter ranges and options come
  from listed assets only.
- A wrong current password or two-factor code in the account settings shows its error
  and nothing else. The app used to take the refusal for an expired session: it renewed
  the session and sent the attempt a second time, and signed the user out when the
  renewal failed.
- When the MongoDB primary goes down, the API and the worker wait up to 15 seconds for
  the replica set to elect a new one, instead of failing every database call after 5.
  An election typically takes up to 12 seconds.

### Security

- The MongoDB driver is 7.10.1. Older versions could follow a forged DNS answer to a
  database outside the expected domain, and after a timed-out query could hand one
  request another's reply.
- vue-i18n is 11.5.2. Older versions could let HTML through their sanitizer and build
  an unbounded locale fallback chain. Ereuna renders no translated HTML, so the first
  never reached it.

## [2026.12.0] - 2026-12-02

### Upgrading

1. Set `METRICS_TOKEN` to a random value of at least 32 characters in the production
   env of the API, the worker and the ingestor. Each one refuses to start without it.
2. Run MongoDB as a single-node replica set (README, "MongoDB setup"). The API, the
   worker and the ingestor refuse to start on a standalone server.
3. Take a new backup with `npm run backup`. The restore refuses one taken before this
   release, which has no oplog to replay.

### Added

- The API serves `/metrics` for Prometheus: the rate, errors and latency of every route, beside the process metrics the worker and the ingestor already report.
- A crash in the browser (a component that threw, an error outside Vue, a promise nobody awaited) is now sent to the API and logged beside the server's errors, and counted in `client_errors_total` by where it was caught. The note carries the page's path, never its query string or anything the user typed, and goes to no third party.

### Changed

- MongoDB must run as a replica set, a single-node one being enough: the API, the worker and the ingestor refuse to start on a standalone server, which keeps no oplog for the backup to use.
- Supported browsers are now Safari and iOS 26, Chrome and Edge 136, Firefox 134 and newer, the first of each that runs all of ES2025. They were Safari and iOS 14 and up.

### Fixed

- On the exchange's early-close days the session ends at 13:00 New York: the day after Thanksgiving, and 3 July and 24 December when they fall Monday to Thursday. It used to run to 16:00, so after-hours trades went into that day's candles, the closing bar was stamped 15:59, and the chart said the market was open.
- Friday 31 December 2027 is a trading day. The holiday calendar took it as the observed New Year's Day, which the exchange never does when 1 January falls on a Saturday.
- The API reports itself not ready when the database takes more than 5 seconds to answer, instead of waiting until the readiness probe times out.
- The worker and the ingestor answer their liveness probe while they connect to the database and build its indexes, so Kubernetes no longer restarts one that is only slow to start.
- The nightly no longer marks symbols delisted on a night its price update failed, and it refuses a delisting scan that would retire more than 5% of active symbols at once. Weeks of failed price updates used to delist the whole market.
- A chart screenshot that cannot be made says so in a notice, instead of the Download button doing nothing.
- Drawing on a chart whose saved drawings failed to load no longer erases them. The chart says they didn't load and saves nothing there until they do.
- A chart says so when its drawings could not be saved or cleared, and the notice stays until a later save gets through. Both failures used to be silent.
- A copy button the browser refuses (the recovery codes, a summary value) says so, instead of leaving whatever was copied before on the clipboard.
- Deleting a screener that the server refuses says why in the delete dialog. The dialog used to stay open with no message.
- The screener's columns and reset dialogs stay open with the reason when the save fails, and a refused filter says so on its own card. Each failure used to appear in a line of text somewhere on the page.
- A portfolio dialog's failure shows in that dialog only. It used to show again on the page behind, stay there after Cancel, and reappear in the next dialog opened.
- The portfolio says so when its trades or the monthly breakdown cannot be loaded. The trade list used to stay empty and the breakdown button did nothing.
- A chart opened while the market is open shows the candle still being built straight away. It used to appear only with the next trade, so a quiet symbol could show a gap for most of a minute, and changing the moving averages hid it again.
- An intraday chart opened during the session no longer misses the bar that closed in the last minute. The newest page of bars was cached for 60 seconds, so the chart could show a gap before the live candle until the page was reloaded after the cache expired.
- A quiet symbol's last trade reaches the chart and the watchlist within about a second. A trade less than half a second after the previous one used to wait until the bar closed, so both could show an older price for up to a minute.
- A chart whose live connection dropped fills in the bars that closed while it was away once it reconnects. They used to stay missing until the page was reloaded.
- Two saves to one portfolio at the same moment, from two tabs say, can no longer both spend the same cash. The second is checked against the portfolio the first left, and refused if it no longer fits. Both used to be accepted, leaving a trade log that later edits could not replay. A save that waits more than about 5 seconds for another keeps its dialog open, says the portfolio is busy, and can be saved again.
- An import or a portfolio deletion that fails partway leaves the portfolio as it was. An import could remove the old trades without storing the new ones, and a deleted portfolio's trades could come back the next time its slot was used.
- A restored backup is one moment: every collection but the candles is brought to the moment the dump finished, by replaying the writes the server took while it ran. Each collection used to come back as it was when it was copied, so two collections written during the backup could disagree.
- Deleting a watchlist that fails keeps the dialog open with the reason, instead of closing as if it had worked. A row that cannot be moved or removed says so in a notice, and a refused name shows only in its dialog, not again on the panel behind it.

### Removed

- The chart screenshot no longer offers "Include watermark". Ticked or not, it never drew one.

### Security

- In production, `/metrics` answers only with a bearer token: the API, the worker and the ingestor refuse to start without `METRICS_TOKEN`. It used to be optional, and unset left the endpoint open.
- Anyone could exhaust the API's memory by flooding its live-feed socket with pings, before signing in (GHSA-37g9-w4hg-h9qr). The socket server now runs the fixed `ws` 8.23.1.
- `npm audit` still reports the same advisory against `ws` 8.21, which the Socket.IO browser client lists; no release of the client has moved past it yet. It does not reach Ereuna: the browser connects with its own WebSocket and never loads `ws`.

## [2026.11.0] - 2026-11-21

### Upgrading

1. Install Node 26. `engines` asks for `>=26`.
2. Delete `ORGANIZE_ON_START` from `worker/.env`; nothing reads it. To run the nightly
   batch now, use `npm run nightly`.
3. After restoring a backup older than two weeks, run `npm run backfill` before the
   nightly. The nightly only fills gaps from the last 14 days.

### Added

- `npm run nightly` runs the nightly batch once and exits, and `npm run backfill`
  catches daily bars up after an old restore. Only one runs at a time.
- The nightly fills any trading day it missed in the last 14 days, instead of
  leaving a hole.
- The screener shows each symbol's latest price and today's change, live during the
  session.
- An open position's value updates on the server as the session trades.
- `npm run dev:sim` runs the whole live path against a simulated Tiingo feed, on its
  own copy of the database, so no Tiingo key is needed.
- `npm run dev` starts the worker and the ingestor alongside the frontend and API.

### Changed

- The live feed is Tiingo's 24x5 consolidated websocket.
- A watchlist and a portfolio each hold at most 100 symbols.
- Stored daily bars are traded prices restated for splits only. Dividends are kept
  separately.
- Every worker process shares one Tiingo request budget,
  `TIINGO_REQUESTS_PER_HOUR` (9,500 by default). After a 429 they all stop for an
  hour.
- A restore checks the backup against its manifest before it drops anything.
- The nightly leaves crypto out and fetches financial statements for stocks only.

### Fixed

- Watchlist rows, screener prices and every chart on a page follow the live feed,
  and a quote keeps its last price after the closing bell.
- Candles are written again. The rewrite had them upserted, which MongoDB refuses on
  a time series collection.
- The synthetic closing bar is stamped at 15:59 New York all year, instead of an
  hour early from November to March.
- The nightly keeps its hour across a daylight-saving change.
- Trades outside an open session no longer reach a candle.
- A crash in the aggregator no longer loses the batch it was writing.
- Stopping the ingestor unsubscribes from Tiingo before it exits.
- A heartbeat before Tiingo's acknowledgement is no longer logged as a rejected
  subscription.
- Screener figures are read in the unit the nightly stores them in, and an account
  that never picked columns gets the default ones.
- The arrow keys focus the selected watchlist row, after switching lists too.

### Security

- Dependencies updated, and their install scripts no longer run.

## [2026.10.2] - 2026-10-08

The first entry in this file. Everything before it is folded in here, because no
release was ever written down one by one, and the version numbers changed scheme
three times:

- **2024-11 to 2025-10, `v3.8.2` to `3.9.2`.** The original app, while it ran in
  production. Numbers were written into commit subjects, not tagged, and several
  commits often shared one.
- **2025-12 to 2026-03, `2025.248` to `2026.7`.** A switch to year-based numbers for
  a rolling release. The second number counted releases; it was not the month.
- **2026-08 onward, `2026.8.0` and this release.** The rewrite, domain by domain,
  against written standards. Here the second number became the month, and the patch
  digit was added because npm needs three numbers. None of the rewrite has been
  deployed.

The README describes what the rewrite covers.
