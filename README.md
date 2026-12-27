# mero-investment-api

Backend for a small NEPSE analysis and charting app: instrument search, daily OHLCV candles (with weekly and monthly aggregation), latest quotes with freshness metadata, and SMA/EMA/RSI/MACD indicators.

Stack: Node.js, Express 5, TypeScript (strict, ESM), MySQL, Prisma 6, Zod 4, Pino and Vitest.

> **Data source warning.** All market data comes from the **unofficial** web endpoints behind `nepalstock.com.np`. NEPSE does not document, version or support them, and access needs the same token transformation that the NEPSE website runs in the browser. These endpoints can change or be blocked without notice. Check NEPSE's terms of use before you deploy this publicly.

---

## Requirements

- **Node.js 20.19 or newer** (22 LTS or 24 recommended; tested on 24.16)
- **MySQL 8.0.19 or newer.** The bulk upsert uses the `INSERT … AS new ON DUPLICATE KEY UPDATE` row-alias syntax.

## Setup

For a step-by-step Windows walkthrough with troubleshooting, see [docs/RUNNING.md](docs/RUNNING.md).

```bash
npm install                       # also runs `prisma generate`
cp .env.example .env              # then edit DATABASE_URL and the other settings
```

Create the database and a user:

```sql
CREATE DATABASE nepse CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'nepse'@'%' IDENTIFIED BY 'change-me';
GRANT ALL PRIVILEGES ON nepse.* TO 'nepse'@'%';
```

Apply migrations and seed the instrument list:

```bash
npm run db:deploy                 # apply migrations (use `npm run db:migrate` while changing the schema)
npm run db:seed                   # upserts the 573-entry symbol → security-id map
```

### TLS

The original script disabled TLS certificate checks for the whole process (`NODE_TLS_REJECT_UNAUTHORIZED=0`). This version keeps verification on. If Node rejects NEPSE's certificate chain, trust the missing CA instead:

```bash
NODE_EXTRA_CA_CERTS=/path/to/nepse-chain.pem npm start
# or, on Node 22.15+/23.8+, trust the OS certificate store:
NODE_OPTIONS=--use-system-ca npm start
```

## Running

| Script | Purpose |
| --- | --- |
| `npm run dev` | Start with reload (tsx watch) |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled server |
| `npm run typecheck` | `tsc --noEmit` over the source and tests |
| `npm test` | Unit and HTTP tests (no DB or network needed) |
| `npm run test:integration` | MySQL repository tests (needs `TEST_DATABASE_URL`) |
| `npm run db:migrate` / `db:deploy` | Prisma migrations (dev / deploy) |
| `npm run db:seed` | Seed or refresh instruments from the symbol map |
| `npm run sync` | Fetch the latest snapshot for every active instrument |
| `npm run backfill -- --file x.csv` | Import historical daily candles from CSV |
| `npm run make-platform-admin -- --email x` | Give an existing account the platform admin role (`--revoke` to remove it) |

In production, the compiled jobs run as `node dist/jobs/sync-market-data.js` and `node dist/jobs/backfill-candles.js --file …`.

### Synchronization

```bash
npm run sync                              # every active instrument (or SYNC_SYMBOLS)
npm run sync -- --symbols NABIL,HRL       # a subset
npm run sync -- --force                   # also refetch instruments already final for the session
```

Each run fetches one snapshot per instrument and stores that session's daily candle, the latest quote, and the instrument's name, sector and type. Run it on a schedule: once after the market closes gives final candles, and every few minutes during trading keeps quotes and the provisional candle current. Use either:

- an external scheduler such as cron, systemd timers or Windows Task Scheduler, or
- the in-process **cron scheduler**: set `SYNC_CRON` on the API server (below), or
- the simpler fixed interval: set `SYNC_INTERVAL_MINUTES` > 0 (ignored when `SYNC_CRON` is set).

#### Cron scheduler

`SYNC_CRON` takes one or more cron expressions separated by `;`, read in `SYNC_CRON_TZ` (default `Asia/Kathmandu`). A sync runs whenever any expression matches. NEPSE trades Sunday to Thursday, 11:00–15:00 Nepal time, so a good default is:

```env
# every 5 min while trading, at the close, and a final pass for final candles
SYNC_CRON=*/5 11-14 * * 0-4;0 15 * * 0-4;20 15 * * 0-4
SYNC_CRON_TZ=Asia/Kathmandu
SYNC_ON_STARTUP=true   # sync once on `npm run dev`/`start`; seeds instruments first if the table is empty
```

Runs never overlap: a fire during a run is skipped, and the ingestion lock also stops overlap with a manual `npm run sync`. Shutdown stops the schedule and lets a running sync finish its current item. `GET /api/v1/health` reports `syncScheduler` with `nextRunAt`, `running` and the last run's outcome. This works for a single API instance. With several instances, set `SYNC_CRON` on only one of them, or use an external scheduler.

Exchange holidays aren't known to the schedule. On a holiday the runs still happen. Because the previous session is already final, the incremental sync should skip most instruments.

Exit codes: `0` succeeded, `1` failed, `2` partial, `3` another run holds the lock.

### Backfill

The existing code only uses a **current-day snapshot** endpoint, and no historical endpoint was verified. History therefore builds up from daily syncs, and older history is imported from CSV:

```bash
npm run backfill -- --file data/history.csv --dry-run
npm run backfill -- --file data/history.csv --symbols NABIL --from 2023-01-01 --to 2023-12-31
npm run backfill -- --file data/history.csv --overwrite
```

```csv
symbol,date,open,high,low,close,volume,trades
NABIL,2024-06-10,520.00,531.00,515.10,528.00,"104,233",812
```

- Required columns: `symbol`, `date` (`YYYY-MM-DD` or `YYYY/MM/DD`), `open`, `high`, `low`, `close`, `volume`. `trades` is optional. Headers are case-insensitive, and a few aliases are accepted (`ticker`, `trade_date`, `ltp`, `qty`).
- Every rejected row is reported with its line number and reason: `INVALID_DATE`, `UNKNOWN_SYMBOL`, `DUPLICATE_IN_INPUT`, `INVALID_PRICES`, `OHLC_INCONSISTENT`, `INVALID_VOLUME` or `FUTURE_DATE`.
- By default a stored candle with **different** values is left alone and reported as `CONFLICT_NOT_OVERWRITTEN`. Pass `--overwrite` to replace it.
- Only import data you are allowed to use, and **do not import adjusted prices**. All stored prices are treated as unadjusted.

---

## API

Base path: `/api/v1`. The market-data routes below are read-only `GET`s with no authentication. Ingestion is only available through the CLI jobs (or the platform admin sync), not over HTTP. Accounts and portfolios use a login cookie; see [Accounts and portfolios](#accounts-and-portfolios).

### Conventions

| Topic | Rule |
| --- | --- |
| Success shape | `{ "data": …, "meta": { … } }` |
| Error shape | `{ "error": { "code", "message", "details"?, "requestId" } }` |
| Candle `time` | A trading date string `YYYY-MM-DD` on the Asia/Kathmandu exchange calendar. It is a date, not an instant. For `1w` it is the Sunday that starts the week; for `1mo` it is the 1st of the month. |
| Instants | ISO-8601 UTC strings, e.g. `fetchedAt`, `sourceUpdatedAt`, `lastSuccessfulSyncAt` |
| Prices | JSON numbers, stored as `DECIMAL(14,4)`, unadjusted for corporate actions (`meta.adjusted: false`) |
| Volume | JSON number of shares, stored as `BIGINT UNSIGNED`. Values above 2^53 are rejected rather than rounded. |
| Order | Candles are always in ascending chronological order |
| Request id | `X-Request-Id` is accepted if well formed (else generated), echoed in responses and included in every log line |

### `GET /health`

```json
{ "data": { "status": "ok", "database": "up", "uptimeSeconds": 42, "lastSuccessfulSyncAt": "2024-06-12T09:20:11.000Z" } }
```

Returns `503` with `"status": "degraded", "database": "down"` when MySQL is unreachable.

### `GET /instruments?search=nab&limit=20`

```json
{ "data": [ { "symbol": "NABIL", "name": "Nabil Bank Limited", "sector": "Commercial Banks", "instrumentType": "Equity" } ],
  "meta": { "count": 1 } }
```

`search` matches a symbol prefix or a substring of the name, case-insensitively. An exact symbol match is ranked first. `name`, `sector` and `instrumentType` stay `null` until the first sync fills them in.

### `GET /instruments/:symbol`

Symbols containing `/` must be URL-encoded, e.g. `NICD83%2F84`.

```json
{ "data": { "symbol": "NABIL", "name": "Nabil Bank Limited", "sector": "Commercial Banks", "instrumentType": "Equity",
            "isActive": true, "lastSyncedAt": "2024-06-12T09:20:03.120Z",
            "dailyCandles": { "count": 245, "firstDate": "2023-06-11", "lastDate": "2024-06-12" },
            "supportedIntervals": ["1d", "1w", "1mo"] } }
```

### `GET /market-data/:symbol/candles`

| Param | Default | Meaning |
| --- | --- | --- |
| `interval` | `1d` | `1d`, `1w` or `1mo`. `1w` and `1mo` are aggregated from daily candles. |
| `from` | — | Inclusive start date. For `1w`/`1mo` it is aligned down to the bucket start, so the first bucket is complete. |
| `to` | today (Kathmandu) | Inclusive end date |
| `before` | — | Exclusive upper bound for paging backwards. Pass the previous response's `meta.nextBefore`. |
| `limit` | `300` | 1–1000 candles per page |
| `format` | `ohlcv` | `ohlcv`, or `line` for `{ time, value }` points built from close prices |

A page holds the **newest** `limit` candles in the range, in ascending order. To load older data when the user scrolls back, request again with `before=meta.nextBefore` until `hasMore` is `false`. Pages never overlap or leave gaps, and a weekly or monthly bucket is never split across pages. The test suite checks this for several page sizes.

```json
{
  "data": [
    { "time": "2024-06-11", "open": 520, "high": 531, "low": 515.1, "close": 528, "volume": 104233, "provisional": false },
    { "time": "2024-06-12", "open": 528, "high": 534, "low": 522, "close": 530.5, "volume": 90120, "provisional": true }
  ],
  "meta": {
    "symbol": "NABIL", "interval": "1d", "format": "ohlcv",
    "source": "nepalstock.com.np", "adjusted": false,
    "timezone": "Asia/Kathmandu", "timeFormat": "YYYY-MM-DD trading date",
    "count": 2, "hasMore": true, "nextBefore": "2024-06-11",
    "dataStatus": "OK", "latestCandleProvisional": true,
    "instrumentLastSyncedAt": "2024-06-12T06:05:00.000Z",
    "lastSuccessfulSyncAt": "2024-06-12T06:05:09.000Z"
  }
}
```

`dataStatus` is `OK`, `NO_DATA_IN_RANGE` (the instrument has data, but not in this range) or `NO_DATA` (nothing stored yet). `provisional: true` means the session was still open when the candle was captured.

### `GET /market-data/:symbol/quote`

```json
{
  "data": { "symbol": "NABIL", "businessDate": "2024-06-12", "lastTradedPrice": 530.5, "previousClose": 528,
            "change": 2.5, "changePercent": 0.47, "totalTradedQuantity": 90120, "totalTrades": 701,
            "fiftyTwoWeekHigh": 640, "fiftyTwoWeekLow": 480,
            "sourceUpdatedAt": "2024-06-12T06:04:58.000Z", "fetchedAt": "2024-06-12T06:05:00.000Z" },
  "meta": {
    "source": "nepalstock.com.np",
    "freshness": { "fetchedAt": "2024-06-12T06:05:00.000Z", "ageSeconds": 75, "maxAgeSeconds": 300, "isStale": false, "marketOpenAtFetch": true },
    "refresh": { "attempted": false }
  }
}
```

By default the endpoint serves the quote stored by the last sync. With `QUOTE_ON_DEMAND_REFRESH=true`, a stale quote triggers one upstream fetch first (concurrent requests share it):

| Situation | Response |
| --- | --- |
| Refresh succeeds | `200`, fresh data, `refresh: { attempted: true, succeeded: true }` |
| Refresh fails, stored quote exists | `200`, stored data with `isStale: true` and `refresh: { attempted: true, succeeded: false, errorCode: "UPSTREAM_UNAVAILABLE" }` |
| Refresh fails, nothing stored | `503 UPSTREAM_UNAVAILABLE`, `504 UPSTREAM_TIMEOUT` or `502 REFRESH_FAILED` (upstream answered with unusable data) |
| Nothing stored, refresh disabled | `404 QUOTE_NOT_AVAILABLE` |

### `GET /indicators/:symbol`

Takes the same `interval`, `from`, `to`, `before` and `limit` parameters as `/candles`, and returns values for exactly the same page of candles. Points still inside the warm-up period are left out.

| `type` | Params (defaults) | Point shape |
| --- | --- | --- |
| `sma` | `period` (20) | `{ time, value }` |
| `ema` | `period` (20) | `{ time, value }` |
| `rsi` | `period` (14) | `{ time, value }` |
| `macd` | `fast` (12), `slow` (26), `signal` (9) | `{ time, macd, signal, histogram }` |

```
GET /api/v1/indicators/NABIL?type=rsi&period=14&interval=1d&limit=300
```

```json
{ "data": [ { "time": "2024-06-12", "value": 61.2381 } ],
  "meta": { "symbol": "NABIL", "interval": "1d", "indicator": "rsi", "params": { "period": 14 },
            "warmupBars": 14, "historyBars": 245, "insufficientHistory": false, "precision": 4,
            "hasMore": true, "nextBefore": "2023-08-01", "dataStatus": "OK" } }
```

**Methods**

- **SMA**: the mean of the last `period` closes. The first value appears at bar `period-1`.
- **EMA**: `k = 2/(period+1)`, seeded with the SMA of the first `period` closes. The first value appears at bar `period-1`.
- **RSI**: Wilder's smoothing. The first average gain and loss is the simple mean of changes 1…`period`; after that, `avg = (prev*(period-1) + current)/period`. If the average loss is 0, RSI is 100; if prices are completely flat, RSI is 50. The first value appears at bar `period`.
- **MACD**: `EMA(fast) − EMA(slow)`. The signal line is an EMA of the MACD line, seeded with the SMA of its first `signal` values. The histogram is MACD minus signal. The first full point appears at bar `slow + signal − 2`.
- **Warm-up**: values are computed over the instrument's **whole stored history** up to the end of the requested page, so a given date gets the same value whichever page it appears on. If the history is shorter than the warm-up, `insufficientHistory` is `true`.
- **Precision**: calculations use float64 and responses are rounded to 4 decimals.
- These are descriptive statistics only. The API does not produce buy or sell signals.

### WebSocket (Socket.IO)

The API server also accepts [Socket.IO](https://socket.io) v4 connections on the same host and port (path `/socket.io`, same `CORS_ORIGINS`). It serves both live and historical data.

```js
import { io } from 'socket.io-client';
const socket = io('http://localhost:3000', { transports: ['websocket'] });

// Historical: same parameters as the REST endpoints, plus `symbol`.
const candles = await socket.emitWithAck('candles:get', { symbol: 'NABIL', interval: '1d', limit: 300 });
const rsi = await socket.emitWithAck('indicators:get', { symbol: 'NABIL', type: 'rsi', period: 14 });
const quote = await socket.emitWithAck('quote:get', { symbol: 'NABIL' });

// Live: current snapshot in the ack, then pushes whenever the data changes.
const sub = await socket.emitWithAck('subscribe', { symbols: ['NABIL', 'ADBL'] });
socket.on('snapshot', ({ symbol, quote, candle }) => { /* update chart and quote card */ });
socket.on('market', ({ isOpen, rawStatus, asOf }) => { /* market open/closed banner */ });
await socket.emitWithAck('unsubscribe', { symbols: ['ADBL'] }); // omit symbols to drop all
```

Every client event needs an acknowledgement callback. Acks are `{ ok: true, data, meta? }` or `{ ok: false, error: { code, message, details? } }`, with the same `data`/`meta` as REST and the codes listed under [Error codes](#error-codes).

| Client event | Payload | Ack `data` |
| --- | --- | --- |
| `candles:get` | `{ symbol, interval?, from?, to?, before?, limit?, format? }` | As `GET /market-data/:symbol/candles` |
| `indicators:get` | `{ symbol, type, period?, … }` | As `GET /indicators/:symbol` |
| `quote:get` | `{ symbol }` | As `GET /market-data/:symbol/quote` |
| `subscribe` | `{ symbols: string[] }` | `{ subscribed, snapshots, market }` |
| `unsubscribe` | `{ symbols?: string[] }` | `{ subscribed }` |
| `index:subscribe` | none | `{ snapshot, points }`: the NEPSE Index and today's intraday points so far (`snapshot` is `null` until the first poll) |
| `index:unsubscribe` | none | `{ subscribed: false }` |

| Server event | Payload |
| --- | --- |
| `snapshot` | `{ symbol, quote, candle }`: the stored quote (same shape as the quote endpoint's `data`) and the newest daily candle, which has `provisional: true` while the session is open |
| `market` | `{ isOpen, rawStatus, asOf, asOfDate }`, sent to every connection when it changes |
| `index` | `{ snapshot, point }`: the NEPSE Index (`value`, `change`, `changePercent`, `high`, `low`, `previousClose`, 52-week range, `asOf`, `marketOpen`) and the intraday point this poll added (`{ time: unixSeconds, value }`, or `null` while closed) |

The NEPSE Index is polled from `GET /api/nots/nepse-index` every `LIVE_POLL_OPEN_SECONDS` (default 10) while anyone is subscribed and the market is open. The server keeps the current session's intraday series in memory and adds one point per poll. When it starts or a new session begins, it also tries `POST /api/nots/graph/index/58` to fill in the session so far. That endpoint's salted payload id follows the NepseUnofficialApi port and is unverified. If it fails, the series is built from polls alone, and the server retries at most every 5 minutes. After a restart during trading hours without the graph endpoint, the chart starts from the restart.

How live data works: NEPSE offers no push feed, so the server polls `/api/nots/security/{id}` for **subscribed symbols only**, every `LIVE_POLL_OPEN_SECONDS` while the market is open and every `LIVE_POLL_CLOSED_SECONDS` otherwise. A newly subscribed symbol with a stale quote is refreshed immediately. Each refresh is stored like a sync, so REST reads see the same data, and a `snapshot` is pushed only when prices, volume or the candle actually changed. "Live" therefore means as fresh as the poll interval and NEPSE's own update delay, not tick by tick.

Limits: `LIVE_MAX_SYMBOLS_PER_CLIENT` symbols per connection and `LIVE_MAX_SYMBOLS` distinct symbols per process (`SUBSCRIPTION_LIMIT` when exceeded); socket events share the `API_RATE_LIMIT_MAX` per-window budget per connection; messages over 64 KB are dropped.

### Error codes

| HTTP | `code` | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Bad path or query parameters (`details.issues` lists them) |
| 400 | `INVALID_JSON` | A request body that is not valid JSON |
| 413 | `PAYLOAD_TOO_LARGE` | Body over `JSON_BODY_LIMIT` |
| 404 | `ROUTE_NOT_FOUND` | Unknown route |
| 404 | `INSTRUMENT_NOT_FOUND` | Unknown symbol |
| 404 | `QUOTE_NOT_AVAILABLE` | Known symbol with no stored quote |
| 429 | `RATE_LIMITED` | Over `API_RATE_LIMIT_MAX` requests per window (standard `RateLimit` headers) |
| 429 | `SUBSCRIPTION_LIMIT` | Socket subscription over `LIVE_MAX_SYMBOLS_PER_CLIENT` or `LIVE_MAX_SYMBOLS` |
| 502 | `REFRESH_FAILED` | Upstream responded, but with unusable data |
| 503 | `UPSTREAM_UNAVAILABLE` | Upstream unreachable, refusing or rate limiting us |
| 504 | `UPSTREAM_TIMEOUT` | Upstream timed out |
| 503 / 500 | `DATABASE_ERROR` | Database unreachable (503) or a query failed (500) |
| 500 | `INTERNAL_ERROR` | Anything unexpected |

Stack traces are only included when `NODE_ENV=development`. Database messages, provider responses and tokens never reach clients, and logs redact `Authorization` headers and tokens.

---

## Accounts and portfolios

Group investment portfolios: members pay a monthly contribution, the admin invests it, and everyone owns **units** of the pool. Two web apps use these routes: the member area and platform admin in `mero-investment-frontend`, and the portfolio admin portal in `mero-investment-admin`.

### Setup

Set the super admin in `.env`. When the API starts, it creates this account (active, admin role, platform admin) if the email has no account yet. It never changes an existing account, so a password changed in the app stays changed.

```env
SEED_ADMIN_EMAIL=admin@example.com
SEED_ADMIN_PASSWORD=at-least-8-chars
SEED_ADMIN_NAME=Admin
```

```bash
npm run db:deploy                                  # adds the account and portfolio tables
npm run dev                                        # creates the super admin from .env
npm run db:seed:admin                              # or create/repair it without starting the API
npm run db:seed:admin -- --reset-password          # set its password back to SEED_ADMIN_PASSWORD
npm run make-platform-admin -- --email you@example.com   # promote another existing account
```

Or list platform admins in `PLATFORM_ADMIN_EMAILS`, and they are promoted when they sign up or log in. Uploaded files go to `UPLOAD_DIR` (default `./uploads`, git-ignored).

### How the money works

- **Units, like a mutual fund.** NAV per unit = (cash + market value of holdings) ÷ total units. Before any units exist it is the portfolio's starting unit price (default Rs 10). An approved deposit buys units at the NAV *just before* it, so it neither dilutes nor benefits existing members. Units are rounded down to 6 decimals.
- **Cash and holdings are never stored as balances.** They are recomputed by replaying the portfolio's active transactions in date order (`src/modules/portfolios/ledger.ts`, unit-tested). So editing or reversing a transaction always leaves consistent numbers, and a change that would make a later sale exceed the holding is refused.
- **Total invested** = approved deposits − exit payouts. **Profit** = current value − invested.
- **Exits.** Approving fixes the payout at that day's NAV. Marking it paid records the cash out, redeems the units and closes the membership.
- **Contributions.** A month is owed from the member's join month (or the earliest month they paid for). It is *late* after the due day + grace days. The late fee is added unless the full amount had been submitted by then. For a manual cash deposit, `receivedOn` sets the date that counts.
- **Prices.** Holdings priced from `NEPSE` take the stored quote (kept fresh by `npm run sync` or the live feed) whenever it is newer. *Sync prices* can also refetch the portfolio's symbols first. `MANUAL` prices are set by an admin or leader.
- A NAV snapshot is upserted once a day whenever a portfolio is viewed or changed. These drive the growth chart and month-end statement values.
- Every write that depends on NAV takes a `SELECT … FOR UPDATE` lock on the portfolio row, so concurrent approvals can't price units off the same NAV.

### Roles

| | Admin | Leader | Member |
| --- | --- | --- | --- |
| Member area (dashboard, deposits, statements, exit…) | ✓ | ✓ | ✓ |
| Admin portal: view dashboard, members, deposits, tracker, holdings, transactions, reports, settings | ✓ | ✓ | |
| Approve or reject deposits, record cash deposits, send reminders, update prices | ✓ | ✓ | |
| Invite, remove, change roles; transactions; cash; exits; settings; audit log | ✓ | | |

A portfolio always keeps at least one admin. A member holding units can't be removed. They leave through an exit, which pays them out.

**Platform admins** use `/platform/*`. This needs the role *and* a recent **Sign in as admin** (password re-entered, which sets `sessions.admin_until` for `ADMIN_SESSION_MINUTES`). With that active they can also read any portfolio's admin routes, but never write to them (support "view as admin" mode, error `READ_ONLY`). A suspended portfolio is read-only for everyone (`PORTFOLIO_SUSPENDED`). Suspending a user signs them out everywhere.

### Security

- Passwords: scrypt (N=16384, r=8, p=1, 16-byte salt). Unknown emails take the same time to reject.
- Sessions: a random 256-bit token in an `httpOnly`, `SameSite=Lax` cookie (`Secure` in production). Only its SHA-256 is stored. Changing your password signs out your other sessions.
- Separate logins: the member site calls `/api/v1` (cookie `nepse_sid`) and the admin portal calls `/api/admin/v1` (cookie `nepse_admin_sid`). Both paths serve the same routes and permission checks, but logging in or out of one app leaves the other alone.
- CSRF: on top of SameSite, writes from a browser must come from an origin in `CORS_ORIGINS` (any `localhost` port in development).
- Rate limits: `AUTH_RATE_LIMIT_MAX` login, register and password attempts per IP per 15 minutes, on top of the global API limit.
- Uploads: PNG, JPEG or WebP screenshots, and PDF, image, DOCX or XLSX documents, up to `UPLOAD_MAX_MB`. The file's leading bytes must match its declared type. Files are stored under random names outside any static folder and only served through routes that check access. Non-images download as attachments.
- Audit log: append-only. A MySQL trigger rejects every `UPDATE` and `DELETE` on `audit_logs`, even from the app's own database user. It has no foreign keys, so entries outlive deleted users and portfolios.
- Notifications are in-app only. No email or SMS is sent, so there is no password reset by email yet.

### Routes

All under `/api/v1`, and under `/api/admin/v1` for the admin portal. Writes take JSON, except the two uploads (multipart). Same success and error shapes as above.

| Route | What it does |
| --- | --- |
| `POST /auth/register`, `POST /auth/login`, `POST /auth/logout` | Sign up, sign in (sets the cookie), sign out |
| `GET /auth/session` | Current user, or `null` when signed out (no 401) |
| `GET /auth/me`, `PATCH /auth/me` | Profile, language (`en`/`ne`), theme, notification preferences |
| `POST /auth/me/password` | Change password |
| `POST /auth/admin-session`, `DELETE /auth/admin-session` | Sign in as admin (password) / leave admin mode |
| `GET /me/home` | Portfolio cards, net worth, payments due, notifications, invitations |
| `GET /me/notifications`, `POST /me/notifications/read` | Alerts |
| `POST /me/invitations/:id/accept` \| `decline` | Join a portfolio |
| `POST /me/portfolios` | Create a portfolio (you become its admin) |
| `POST /me/reports` | Report abuse to the platform team |
| **Member** `…/portfolios/:id` | `GET /` summary · `/growth` · `/breakdown` · `/deposit-info` · `GET/POST /deposits` (POST: multipart `screenshot`) · `/deposits/:d/screenshot` · `/deposits/:d/receipt` (PDF) · `/contributions` · `/contributions/group` · `/holdings` · `/holdings/:h` · `/holdings/:h/documents/:doc` · `/activity` · `/statements` · `/statements/:YYYY-MM` (PDF) · `GET/POST /exit` · `POST /exit/:e/cancel` · `/members` |
| **Admin** `…/portfolios/:id/admin` | `/dashboard` · `/members`, `/members/:m` (PATCH role, DELETE) · `POST /invitations`, `DELETE /invitations/:i` · `/deposits?status=` · `POST /deposits/:d/approve` \| `reject` · `POST /deposits/manual` · `/tracker` · `POST /reminders` · `/holdings` (POST, PATCH `/:h`) · `POST /holdings/:h/price` · `POST /holdings/sync-prices` · `POST /holdings/:h/documents` (multipart `file`), `DELETE …/:doc` · `/transactions` (POST, PATCH `/:t`, `POST /:t/reverse`; a `note` is always required) · `/cash` · `/cash/accounts` (POST, PATCH, DELETE) · `POST /cash/reconcile` · `/exits` · `POST /exits/:e/approve` \| `reject` \| `paid` · `/reports/statement?month=&membershipId=&format=pdf\|xlsx` · `GET/PATCH /settings` · `/audit` |
| **Platform** `/platform` | `/stats` · `/users` (PATCH status/role, DELETE) · `/portfolios` (PATCH status, DELETE with `confirmName`) · `GET/POST /sync` · `/prices/:symbol` · `PATCH /prices/:symbol/candles/:date` · `PATCH /prices/:symbol/quote` · `/reports` (PATCH) · `/audit` |

New error codes: `UNAUTHENTICATED` 401, `INVALID_CREDENTIALS` 401, `ACCOUNT_SUSPENDED` 403, `EMAIL_TAKEN` 409, `FORBIDDEN` 403, `ADMIN_SESSION_REQUIRED` 403, `READ_ONLY` 403, `PORTFOLIO_SUSPENDED` 403, `NOT_FOUND` 404, `INVALID_STATE` 409 (wrong status for the action, e.g. approving an already approved deposit), `FILE_REJECTED` 400.

---

## Design

### Folder structure

```
src/
  app.ts                      Express app factory (no listen)
  server.ts                   listen, optional scheduler, graceful shutdown
  config/                     env (Zod), logger (Pino), prisma client
  common/
    errors/app-error.ts       AppError + stable error codes
    uploads.ts                multer storage, content sniffing, authorized file serving
    middleware/               request-id, not-found, error-handler
    utils/                    time (Kathmandu calendar), serialization, concurrency
  modules/
    instruments/              search + details
    market-data/              candles (paging, aggregation), quotes
    realtime/                 Socket.IO server + live feed poller
    indicators/               SMA/EMA/RSI/MACD (pure functions in calculations/)
    auth/                     scrypt passwords, cookie sessions, "sign in as admin"
    portfolios/               ledger (pure accounting), member + admin routes, statements (PDF/XLSX)
    platform/                 platform admin routes
    audit/, notifications/    append-only audit log, in-app alerts
    ingestion/
      ingestion.service.ts    sync, CSV backfill, on-demand refresh
      ingestion.repository.ts bulk writes, runs, lock
      ingestion.rules.ts      candle invariants + diffing (pure)
      csv.ts                  CSV parsing
      providers/              NEPSE client, token algorithm, schemas, mapper, symbol map
  jobs/                       CLI entry points: sync, backfill, seed
  routes/index.ts             /api/v1 router + health
prisma/                       schema + migrations
tests/unit, tests/integration
```

There is no `async-handler` utility, because Express 5 already forwards rejected promises from handlers to the error middleware.

### Database

- `instruments`: symbol (unique), NEPSE security id (unique), name, sector, type, `last_synced_at`.
- `daily_candles`: `UNIQUE (instrument_id, trade_date)` prevents duplicates and also serves chronological range scans. Prices are `DECIMAL(14,4)`, volume is `BIGINT UNSIGNED`, plus `is_provisional` and `source` (`NEPSE` or `CSV_IMPORT`). There is no interval column, because only daily data exists; weekly and monthly candles are computed at read time.
- `quotes`: the latest snapshot per instrument.
- `ingestion_runs`: type, status (`RUNNING`, `SUCCEEDED`, `PARTIAL`, `FAILED`, `ABANDONED`), counts, timestamps, error message, and capped JSON details of skipped records and failures.
- `ingestion_locks`: a lease-style mutex row.

Indicators are not stored; they are cheap to compute on read.

### Ingestion

- **Provider** (`nepse.provider.ts`): one authenticated session (Salter token plus payload id) is reused for `PROVIDER_SESSION_TTL_MS`, and concurrent callers share one in-flight authentication. A `401`/`403` triggers a single re-authentication. Every request has a timeout. Transient failures (network, timeout, 5xx, 429) are retried up to `PROVIDER_MAX_RETRIES` times with exponential backoff and jitter. `Retry-After` is honoured; if it asks for more than `PROVIDER_MAX_RETRY_DELAY_MS`, the request fails instead of waiting. All workers share one throttle that keeps request starts at least `PROVIDER_MIN_INTERVAL_MS` apart.
- **Validation** (`nepse.types.ts`, `nepse.mapper.ts`): responses are checked with Zod. Candles must satisfy `low ≤ min(open, close)`, `high ≥ max(open, close)`, all prices positive, integer volume ≥ 0, and a real date no later than today. A bad record is skipped with a reason and never partially stored. Missing optional fields never overwrite stored values: quote and instrument fields use non-null updates, and `trades` uses `COALESCE`.
- **Provisional candles**: a candle is provisional when the market reported itself open and the record belongs to the current session. While provisional, the last traded price is its close. A later sync after the close turns it final, and a provisional candle never replaces a final one.
- **Idempotency and corrections**: incoming candles are compared with stored rows. Identical data counts as `unchanged` and writes nothing; different values count as `updated`. Each batch of candles, quotes and instrument updates is written in **one transaction** after the network calls finish, so no transaction is ever open during a request.
- **Concurrency**: `SYNC_CONCURRENCY` workers (default 3), flushing in batches of `SYNC_BATCH_SIZE`. The run aborts after `SYNC_MAX_CONSECUTIVE_FAILURES` consecutive upstream failures so it doesn't hammer a struggling server.
- **No overlapping runs**: a DB lease lock (`ingestion_locks`) with a TTL, extended after every batch. A second run exits with code 3.
- **Recovery**: a crashed run leaves a `RUNNING` row and an expiring lock. The next run takes over the expired lock and marks the orphan `ABANDONED`. Sync is incremental: once a session has closed, instruments that already have a final candle for it are skipped, so a rerun only fetches what is missing. Use `--force` to refetch everything. SIGINT and SIGTERM stop new work, wait for in-flight work, and record the run as `PARTIAL`.

### Running more than one instance

The database lock already prevents overlapping ingestion across processes. Before scaling out, though:

1. Set `SYNC_INTERVAL_MINUTES=0` and leave `SYNC_CRON` empty on all API instances but one (or on all of them, and run `sync` from a single external scheduler).
2. The API rate limiter keeps counts in memory per process. Use a shared store if limits must be global.
3. The on-demand quote refresh only de-duplicates within a process, and each process runs its own provider throttle. Total upstream request rates grow with the number of instances, so keep `QUOTE_ON_DEMAND_REFRESH=false` or lower the provider rate.
4. Set `TRUST_PROXY` to match your load balancer so rate limiting sees client IPs.
5. Each process polls NEPSE for its own socket subscribers and pushes only to its own connections. Behind a load balancer, enable sticky sessions (or use `transports: ['websocket']` on clients), and expect upstream polling to multiply with instances. Sharing one feed across instances would need a Socket.IO adapter such as Redis.

### Frontend responsibilities

The API supplies the data. The chart UI (for example TradingView Lightweight Charts, which accepts `time: 'YYYY-MM-DD'` directly) owns:

- rendering candles, lines and volume
- crosshair, zoom, pan and drawing tools
- styling
- calling `before=nextBefore` when the user scrolls to the left edge
- polling `/quote` during market hours

WebSockets are not used. The source has no push feed, and its data only changes as often as you poll it, so client-side polling of `/quote` is the right fit.

---

## Original implementation: analysis

The original project (`nepse.js`, `algorithms.js`, `all.js`) was a script that printed one security's details to the console.

**Flow**

1. `GET https://nepalstock.com.np/api/authenticate/prove` returns `accessToken`, `refreshToken` and `salt1`–`salt5`.
2. `cdx`, `rdx`, `bdx`, `ndx` and `mdx` (decompiled WebAssembly) compute five positions. The characters at those positions are removed from the 250-character `accessToken`, leaving the 245-character key sent as `Authorization: Salter <key>`. In practice **only `salt2`** matters: each function reads its units, tens and hundreds digits and indexes a lookup table.
3. `GET https://www.nepalstock.com/api/nots/nepse-data/market-open` (with that header) returns `{ isOpen, asOf, id }`.
4. The payload id is `dummyData[id] + id + 2 × dayOfMonth`.
5. `POST https://nepalstock.com.np/api/nots/security/{securityId}` with body `{ "id": payloadId }` returns the security's details and the current day's trade snapshot.
6. `all.js` maps 573 symbols to security ids.

**What it provided**: one snapshot per call, covering the current or last session's OHLC, LTP, previous close, quantity and 52-week range. There was no history, no storage, no intraday data and no indicators.

**Problems found**

| Issue | Fix |
| --- | --- |
| `NODE_TLS_REJECT_UNAUTHORIZED = "0"` disabled TLS verification for the whole process | Removed; supply CA certificates instead (see *TLS*) |
| `dummyId` was an implicit global | Scoped |
| No `res.ok` checks; error pages were parsed as JSON | Status handling with typed `ProviderError`s |
| No timeouts, retries or rate limiting | Added |
| Re-authenticated on every call (3 requests per symbol) | Session reuse; 1 request per symbol |
| Mixed hosts (`www.nepalstock.com` and `nepalstock.com.np`) plus a hand-set `Host` header | A single `NEPSE_BASE_URL` |
| Hand-computed `Content-Length` | Left to `fetch` |
| `new Date().getDate()` used the host machine's timezone | Uses the Kathmandu day (see below) |
| `marketStatus.id ≥ 100` gave `NaN` | Validated |
| No validation of response shapes | Zod schemas and candle invariants |
| `console.log` output only | Structured storage, run records and logs |

### Preserved, changed, verified

**Preserved**

- The token algorithm, ported to readable code in `nepse.auth.ts`. The original `algorithms.js` is kept as a test oracle in `tests/fixtures/`, and the port matches it for every `salt2` from 0 to 99,999.
- The payload id formula, checked for every market id and several days of the month.
- The three endpoints and request methods, the `Salter` scheme, the request body, and the symbol map (copied unchanged).

**Intentionally changed**

- The payload day of month uses **Asia/Kathmandu**, not the server's local time. On a UTC server, the original computed the wrong day between 18:15 and 24:00 UTC. A browser in Nepal computes the Kathmandu day, so this matches what NEPSE presumably expects.
- One base URL instead of mixed hosts.
- TLS verification stays on.

**Verified**

- `npm run typecheck` and `npm run build` pass.
- `npm test` runs 135 tests: the algorithm port, provider retry, backoff and session behaviour against a fake `fetch`, the mapper with malformed records, candle rules, duplicate and corrected ingestion, incremental resume, locking and abort, CSV import, pagination round-trips, Kathmandu date handling, indicators against hand-computed values, and HTTP validation and error shapes.
- The compiled server was booted without a database. It returned `404 ROUTE_NOT_FOUND`, `503` on health, `503 DATABASE_ERROR` and `400 VALIDATION_ERROR` as designed.

**Not verified**

- The MySQL integration tests (`tests/integration/repository.mysql.test.ts`) and the migration against a live MySQL server. No MySQL was available while this was built. Run `npm run test:integration` with a `*_test` database.
- Live NEPSE responses. `nepalstock.com.np` closed connections from the build environment, so the `/api/nots/security/{id}` field names (`securityDailyTradeDto.openPrice`, `businessDate`, `lastUpdatedDateTime`, `security.securityName`, …) come from the existing code's target endpoint and commonly observed payloads, not from a captured response. If a field differs, records are skipped with `INVALID_RECORD` and appear in the run details, so check the first sync's output.

### Data-source limitations

- **Daily granularity only.** No intraday candles are offered, and none are synthesized from daily data. `1w` and `1mo` are true aggregates of stored days.
- **No historical endpoint is used.** History accumulates from syncs and CSV imports. A day missed by sync cannot be recovered from this source later.
- **Unadjusted prices.** There is no corporate-action data, so bonus and right-share adjustments are not applied (`adjusted: false`).
- **Holidays.** Missing calendar days are not errors; candles exist only for sessions that had trades. A stock that didn't trade in a session has no candle (`NO_TRADES` in the run details).
- **Snapshot timing.** A candle captured during trading is provisional. The final close may differ until a post-close sync runs.
- **The symbol map is static** (last updated 2024-06-12). Newly listed securities need to be added to `nepse.securities.ts` and seeded again. A symbol returned for the wrong id is reported as `SYMBOL_MISMATCH`.
- **The endpoints are unofficial** and can change or be blocked at any time.
