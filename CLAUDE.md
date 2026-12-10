# CLAUDE.md

Equity Scanner: a localhost web app (FastAPI + vanilla JS) that runs the owner's TradingView
**"Equity Scanner" Pine Script** on NSE stocks with **Upstox** data. It has five pages (Scanner,
Chart, Watchlists, Alerts, Settings). User-facing docs are in `README.md`; keep it in step with
every feature change.

## Working agreements

- **Push straight to `master`** (the owner asked for this; no feature branches or PRs unless asked).
- Every change is verified before pushing: run `python -m pytest -q tests` and drive the app with
  Playwright (demo mode, see below) for any UI change, checking for console errors.
- Update `README.md` (feature tables, "Folder layout", setup steps) in the same commit as the feature.
- The owner pulls and runs on **Windows**. After a pull they restart `python run.py`; if a
  dependency was added, tell them to run `pip install -r requirements.txt`.
- `data/` is git-ignored and holds the owner's Upstox tokens, Telegram bot token, watchlists,
  drawings and caches. Never commit it or print its secrets.

## Run & test

```bash
pip install -r requirements.txt
python run.py --port 8000 --no-browser        # http://localhost:8000
python -m pytest -q tests                       # strategy engine vs a bar-by-bar Pine translation
```

- With no Upstox token the app runs in **demo mode**: synthetic prices and a simulated clock pinned
  to 13:00 IST of the last trading day, so live ticks and alerts work at any time.
- `EQUITY_SCANNER_DATA=/some/dir` isolates settings, caches and lists for a test run. Use a fresh
  scratch directory per test server, and a non-default `--port`.
- `UPSTOX_API_BASE` points the Upstox client at a mock server (token/analytics tests).
  `ES_FORCE_SIM_CLOCK=1` keeps the simulated clock in Upstox mode.
- In a sandbox where `assets.upstox.com` is blocked, the instrument list falls back to ~97 built-in
  large caps. Demo instrument keys look like `NSE_EQ|DEMOTCS`.
- Playwright and Chromium are pre-installed in Claude cloud sessions (`require('playwright')`).
  Write test scripts to the scratchpad, not the repo.

## Layout

```
run.py                      entry point (--host, --port, --no-browser)
backend/
  main.py                   FastAPI app: REST API, /ws WebSocket, static files (sent with Cache-Control: no-cache)
  config.py                 settings (data/settings.json); DEFAULTS is the schema; public() masks tokens
  strategy.py               Pine port (compute), summarize, signal_history, backtest (incl. CAGR/Calmar)
  timeframes.py             NSE session, TF definitions, resampling anchored at 09:15 IST, IST clock
  market_data.py            candle cache + incremental history + today's candles + bulk quotes
  store.py                  SQLite candle cache (data/cache.sqlite)
  upstox_client.py          Upstox REST V3, rate limiter, analytics/access token fallback
  live.py                   Market Data Feed V3 WebSocket, tick → candles, Hub (browser clients), live row pushes, alerts
  scanner.py                ScanJob / ScanManager, filters, build_row (per-stock row incl. Calmar)
  fundamentals.py           Screener.in company pages → fundamentals (on demand, cached)
  alerts.py                 alert dispatcher (toast/browser/sound/Telegram); Alerts.fire() for signals and price alerts
  price_alerts.py           TradingView-style price alerts (data/price_alerts.json), checked on live ticks
  instruments.py, demo.py, proto/ (Upstox protobuf)
static/
  index.html, css/app.css, vendor/lightweight-charts (v4.2.3, vendored)
  js/app.js                 router, status pills/banners, WebSocket, `bus` (EventTarget) for app-wide events
  js/scanner.js chart.js lists.js alerts.js settings.js   one module per page: render(view, arg, params) / unmount()
  js/watchpanel.js          chart's watchlist side panel (board job, Customize columns, remove ×)
  js/drawings.js            TradingView-style drawing tools (series primitives)
  js/addtolist.js           "add to watchlist" popover; js/fundamentals.js shared fundamentals UI
  js/pricealert.js          create/edit price alert dialog (chart 🔔 button / Alt+A, Alerts page)
tests/test_strategy.py, tests/test_price_alerts.py
```

## Architecture notes

- **Strategy fidelity matters most.** `strategy.compute` must match the Pine script bar for bar,
  including `na` seeding of EMA/SMA/RMA and the no-lookahead `request.security` HTF SMA.
  `tests/test_strategy.py` compares it with a literal translation; keep it passing.
- **Confirmed vs forming:** each TF summary has `conf` (last closed bar) and `live` (forming bar).
  The scanner and alerts default to confirmed, so they never repaint.
- **Scan jobs:** `ScanManager.current` is the Scanner page's job. `start_board()` runs **board**
  jobs for the chart's watchlist panel (`keep_all=True`, `kind="board"`); these never replace
  `current`. Live recomputed rows go to the browser as `{"type": "rows"}` WebSocket messages, for
  clients whose `job` or `board` matches.
- **Calmar/CAGR:** `backtest()` annualises only when the period is ≥ 0.25 years, so intraday TFs
  (12 days of 1m, 85 days of 30m history) give `None`. Scanner rows carry `row["bt"]` for the
  primary TF. Board jobs use 1D (`bt_tf`) when the chart TF is intraday, plus `row_tfs` for the extra TF.
- **Upstox tokens:** the year-long **analytics** token is preferred and the daily access token is
  the fallback. Rejections are tracked per request in `client.bad`. Analytics tokens can't call the
  user/profile API (it needs a static IP), so they're verified via market quote for
  `NSE_INDEX|Nifty 50`. Limits: 50 req/s, 500/min, 2000/30 min, 2 WebSocket connections per user.
- **Fundamentals (Screener.in):** the terms allow personal, non-commercial viewing only, so fetch
  **only on demand** (the open chart symbol, the scan results or the panel list when the user turns
  on those columns), at ≤ 1 page/second, cached 7 days in `data/fundamentals.json`. Never add
  whole-market crawling. Use consolidated figures, falling back to standalone. `parse()` also derives
  EPS (last P&L column, TTM when present), `profit_yoy` (latest FY net profit vs the year before), `roce_prev`
  (ratios table, second-last year; banks have none), `peg` (P/E ÷ 3Y compounded profit growth, only if > 0) and
  `pledged` (only from Screener's Cons text). Bump `PARSE_VERSION` when adding fields: older cache entries are
  then treated as stale and refetched. A new field is shown in up to three places: a tile on the chart's
  Fundamentals card (`fundamentals.js`), an optional `fund: true` column in the watchlist panel (`COLS` in
  `watchpanel.js`), and the Scanner's Fundamentals columns (EPS, PEG, ROCE prev yr, profit YoY and pledge are
  deliberately *not* in the Scanner, to keep it narrow). `bs4` is imported
  under a guard so the app still starts without it. Results are pushed as `{"type": "fund"}` WS messages.
- **Extra SMA overlay (chart only):** a violet (`#7b1fa2` light / `#b388ff` dark), 2 px SMA of the close on
  the chart TF, default length 400. It's computed client-side in `chart.js` (`smaOf`) and is **not** part of
  the strategy: signals, scans, alerts and backtests ignore it. Its on/off and length live in Settings
  (`DEFAULTS["chart"] = {"sma2", "sma2_len"}`, Settings → Display & cache), not `localStorage`. The chart's
  *SMA N* chip and ⚙ Inputs → Extra SMA write to that same setting via `POST /api/settings`. Keep its colour
  out of the strategy palettes (`chartPalette()`).
- **Price alerts:** `PriceAlerts.check()` runs in `LiveManager._tick` on the per-second tick buffer, before it's
  flushed to charts. Their keys go into `desired_keys()` right after open charts, so they're always streamed.
  Crossings compare the previous and current sampled price (in-memory `last`, reset on edit/re-arm).
  `trigger="once"` → status `triggered`; `"every"` → re-fires on each crossing, `above`/`below` at most every 60 s.
  Fired alerts go through `Alerts.fire()` with `kind="price"` (skips the signal-type filter); the UI renders
  them differently (app.js `onAlert`, Alerts log). Any change broadcasts `{"type": "price_alerts"}` so the Alerts
  page and the chart's dashed cyan alert lines refresh. API: `GET/POST /api/price-alerts`, `PUT/DELETE
  /api/price-alerts/{id}` (`DELETE …/triggered` clears triggered ones).
- **Persistence:** atomic JSON writes (`tmp` + `os.replace`) for settings, lists, drawings, fundamentals and price alerts.

## Frontend gotchas

- **ES-module import cycle:** `app.js` imports the page modules, which import `bus` from `app.js`.
  A module must **not** touch `bus` (or other `app.js` exports) at top level; register listeners
  lazily (see `listenFund()` in `fundamentals.js`).
- Live updates redraw tables every few seconds, which detaches elements mid-click.
  `scanner.js` defers redraws while the pointer is down (`S.pressed`); Playwright tests should use locators.
- Lightweight Charts v4 uses **mouse** events (not pointer events). Drawings intercept capture-phase
  `mousedown` on the chart container and only stop propagation when drawing or hitting a drawing.
- Chart drawing points are `{t: bar-start unix seconds, p: price}`, stored per symbol in `data/drawings.json`.
- UI preferences live in `localStorage` via `store()` (`util.js`), keys prefixed `es-`: for example
  `es-wl-panel` (panel side, sort, columns), `es-scan-filters`, `es-bt-mode`.
- Numeric table headers need `class="num"` to right-align with their values.
