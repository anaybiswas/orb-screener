# ORB Screener

An opening-range-breakout screener for NSE F&O stocks, built on the public NSE MCP
servers. It ranks F&O-enabled stocks in Nifty 50 / 100 / 200 and Bank Nifty into
**call-side** (broke above the opening range) and **put-side** (broke below) candidates,
scores them, and suggests an at-the-money strike.

## What this is — and what it is not

The NSE MCP servers provide **cash-market** data: prices, volume, history, indices.
They have **no option chain** — no strikes, premiums, IV, open interest, lot sizes or
expiry dates. Verified against both servers and by probing the host for a derivatives
endpoint.

So this tool produces a **directional bias on the underlying plus an approximate strike**.
It does not pick a real contract, and it cannot tell you what that contract costs.
Confirm every strike, expiry, premium and OI with your broker before trading.

There is also **no backtest**. The feeds expose daily bars and a live snapshot, not
intraday candles, so ORB can only be forward-tested. Simulated runs (`npm run replay`)
are demonstrations of the signal path, not performance results.

## Quick start

```bash
npm install
npm run refresh:universe    # pulls the F&O list + index constituents from NSE
npm run build
npm start                   # http://localhost:4318
```

Leave it running from 09:10 IST. It captures the opening range at 09:15 + `rangeMinutes`
and streams candidates to the dashboard.

```bash
npm run dev        # rebuild + watch
npm test           # 56 tests, including a simulated full session
npm run replay     # print a scripted call/put table without waiting for the market
```

## How a signal is produced

1. **Capture** — at the end of the range window, one snapshot of the day's `high`/`low`
   *is* the opening range, because the feed reports cumulative day extremes.
2. **Breakout** — `LTP > OR high × (1 + buffer)` → call side; `LTP < OR low × (1 − buffer)`
   → put side. Falling back inside the range marks a **failed breakout** and drops the signal.
3. **Gates** — price band, turnover floor scaled to time of day, minimum range width,
   and a relative-volume minimum.
4. **Fakeout filters** — close above VWAP (call) / below VWAP (put), high above previous
   close (call) / low below previous close (put), and a minimum conditions-passed count.
   These reject breakouts that lack supporting volume or structure.
5. **Score (0–100)** — weighted blend of breakout distance, RVOL, ATR fit, gap alignment,
   index alignment (Nifty 50 / Nifty Bank vs their open) and liquidity. Profiles:
   `balanced` (default), `momentum`, `reliability`.
6. **Suggestion** — ATM strike on the NSE strike grid for the stock's price band, plus
   a computed nearest monthly expiry. 1R = the opening range height; stop at the opposite edge.

Signals are suppressed entirely if the feed timestamp lags more than 15 minutes during
market hours, so a holiday or a stalled feed cannot produce stale entries.

## Running it every day

The screener only helps if it is alive at 09:15. Register it as a Windows scheduled
task (no admin needed) and it starts at logon, again at 08:40 each day, and restarts
the server if it crashes:

```powershell
npm run service:install
```

That creates a task called **ORB Screener** running `scripts/run.ps1`, which supervises
`node dist/server.js`, appends to `data/logs/server-YYYY-MM-DD.log`, and relaunches
the server ten seconds after any crash. Verify with:

```powershell
Get-ScheduledTask -TaskName "ORB Screener"
Get-Content data\logs\server-$(Get-Date -Format yyyy-MM-dd).log -Tail 20
```

Remove it with `npm run service:remove`. The task runs as **you**, in your logged-in
session:

- The PC must be **awake and logged in**. Enable *Start when available* is already set,
  so a missed 08:40 start runs as soon as the machine wakes, but a sleeping PC gets no
  quotes. To stop it sleeping while plugged in:
  `powercfg /change standby-timeout-ac 0`
- Closing the dashboard tab is fine; the server keeps running.
- `npm start` in a terminal would collide with the task on port 4318. Stop the task
  first (`Stop-ScheduledTask -TaskName "ORB Screener"`) if you want to run it in the
  foreground.

For independence from this PC, the same build runs unchanged on any small Linux VPS
(Node 20+, `npm ci && npm run build && node dist/server.js`, behind Caddy/nginx). The
NSE MCP endpoints need no credentials, so nothing is tied to this machine except the
`.env` file.

## Free cloud hosting (monitor from your phone)

Render.com has a free tier that works well with this app. Your laptop can stay off;
the screener runs in the cloud and you open `https://<your-app>.onrender.com` on
your phone.

### 1. Push to GitHub

```bash
git init
git add .
git commit -m "initial"
# create a repo on GitHub, then:
git remote add origin https://github.com/<you>/orb-screener.git
git push -u origin main
```

### 2. Create the Render service

Or use the Render dashboard:

1. Go to https://render.com and create a **Web Service**.
2. Connect your GitHub repo.
3. Build command: `npm ci && npm run build`
4. Start command: `node dist/server.js`
5. Runtime: Node, Region: Frankfurt (closest to IST)
6. Add two environment variables (under **Environment**):
   - `TELEGRAM_BOT_TOKEN` — from @BotFather
   - `TELEGRAM_CHAT_ID` — from `npm run telegram:whoami`

Render will give you a URL like `https://orb-screener-xyz.onrender.com`.

### 3. Keep it awake during market hours

Render's free tier spins down after 15 minutes of inactivity. Set a free keep-alive
ping so it's live when the Indian market opens (09:15 IST / 03:45 UTC):

- **cron-job.org** (free): create a job hitting `https://<your-app>.onrender.com/api/state` every 10 minutes.
- **UptimeRobot** (free): monitor the same URL every 5 minutes.

With the ping running, the app stays awake all day. The dashboard SSE stream and
Telegram alerts will work from your phone.

### 4. What resets on Render

- `data/cache/history.json` is ephemeral — RVOL/ATR start neutral after each restart
  and rebuild in the background from the history MCP.
- `data/sessions/` CSV logs are ephemeral.
- `config.json` and `data/universe.json` are committed to git and persist.

## Telegram alerts


Alerts are opt-in through a bot token, kept out of `config.json`:

```bash
copy .env.example .env      # then edit it
npm run telegram:whoami     # prints the chat id to put in .env
npm start
```

Message **@BotFather** on Telegram, send `/newbot`, and paste the token into
`.env`. Then send your new bot any message and run `npm run telegram:whoami`; it prints
`TELEGRAM_CHAT_ID=...` lines for every chat that has messaged it. Put the right one in
`.env` and restart.

Policy (in `config.json` under `alerts.telegram`):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | true | Master switch; a missing token still disables it safely |
| `minScore` | 0 | Only alert at or above this score |
| `maxPerDay` | 40 | Hard daily cap |
| `cooldownSeconds` | 300 | Minimum gap between alerts for the same symbol+side |
| `onlyDuringSession` | true | Never alert pre-open or after close |
| `heartbeat` | true | Send an `armed` notice at 09:15, a warning if the feed goes stale, and a summary at 15:30 |

An alert is sent when a signal is **first created**, not on every poll. Each message
carries the direction, range, RVOL, score, conditions passed (e.g. `3/4`), suggested
strike, stop and targets, plus the same "derived from price only, verify with your broker"
caveat as the dashboard. The
header shows `alerts on · N`; if something is wrong it turns `alerts off` with the
reason, and you can send a test from **Settings → Test alert**.

Alerts are off unless both variables are present, so a fresh clone never fails to start.

## Configuration

`config.json` is validated and hot-reloadable via the dashboard (saved back to disk):

| Key | Default | Meaning |
|---|---|---|
| `session.rangeMinutes` | 15 | Opening range window |
| `session.entryCutoff` | 14:30 | No new signals after this |
| `session.pollSeconds` | 60 | Poll interval during market hours |
| `filters.breakoutBufferPct` | 0.1 | Buffer beyond the range edge |
| `filters.minRangePct` | 0.35 | Reject ranges narrower than this |
| `filters.minRvol` | 1.0 | Minimum relative volume |
| `filters.minTurnoverCr` | 5 | Liquidity floor (scaled by elapsed session) |
| `filters.atrPctBand` | [1.2, 5.0] | Preferred daily volatility band |
| `filters.requireCloseAboveVWAP` | true | LTP must be above VWAP (call) / below VWAP (put) |
| `filters.requireHighAbovePrevClose` | true | High above prev close (call) / low below prev close (put) |
| `filters.minConditionsPassed` | 3 | Minimum conditions that must pass (max 5) |
| `score.profile` | balanced | Weighting preset |
| `strikes.bands` | see file | Price → strike interval mapping |

## Universe

`npm run refresh:universe` reads NSE's public archives:

- `fo_mktlots.csv` → F&O-enabled underlyings **and contract lot sizes**
- `ind_nifty50list.csv`, `ind_nifty100list.csv`, `ind_nifty200list.csv`,
  `ind_niftybanklist.csv` → constituents

The screened set is the intersection: F&O-enabled **and** in one of those indices.
Index members without F&O contracts are listed in `data/universe.json` under
`inIndicesButNotFno` rather than silently dropped. Refresh every few months, or after an
index rebalance.

### Using your own list

```bash
node scripts/import-universe.mjs my-symbols.csv
node scripts/import-universe.mjs broker-export.csv --column tradingsymbol
```

Accepts CSV/TSV or one-symbol-per-line. Symbols are normalised (`NSE:` prefix, `-EQ`
suffix stripped) and intersected with the F&O list; anything without an F&O contract is
reported, not screened. Writes `data/universe.custom.json`, which becomes authoritative.
Delete that file to go back to the index-derived universe.

## Layout

```
src/
  mcp/client.ts        dependency-free MCP JSON-RPC client (JSON + SSE, retries)
  data/market.ts       paged live quotes (prefix bucketing + per-symbol fallback)
  data/history.ts      RVOL / volatility, cached on disk
  data/universe.ts     F&O + index membership, custom list override
  strategy/orb.ts      range capture, breakout state machine, targets
  strategy/score.ts    weighted scoring
  strategy/strikes.ts  strike grid + expiry hint
  engine.ts            polling loop, phases, gates, signals, SSE snapshots
  server/index.ts      REST + SSE + static dashboard
web/                   dashboard (TypeScript, bundled by esbuild)
data/sessions/         per-day CSV log of every signal fired
```

The engine takes an injectable clock and tool client, which is how the end-to-end test
simulates a full session (range capture → breakouts → failed breakout → stale-feed
suppression) without touching the network.

## Known limitations

- **No options data** — see above. Strikes are approximations from price.
- **No intraday history** — so no backtest, and the range must be captured live.
  Starting mid-session falls back to the day's range so far, clearly labelled
  *approximate* in the UI.
- **Static universe** — refreshed on demand, not automatically.
- **Holiday calendar is empty by default** (`data/holidays.json`); the staleness gate
  covers non-trading days, but you can add dates to skip polling entirely.
- **Public read-only endpoints** — be considerate; the defaults are ~20 requests per
  minute once the history cache is warm.
- **Equities only** — the MCP servers expose NSE cash-market data. Commodity contracts
  (GOLDM, SILVERM, CRUDEOIL, NATURALGAS) live on MCX and are not served here; NSE's own
  F&O/derivatives segment is a separate feed too. A commodity edition needs a broker API.

## Disclaimer

For educational and research purposes only. Not investment advice. Options trading
carries substantial risk of loss. Consult a SEBI-registered investment adviser.
