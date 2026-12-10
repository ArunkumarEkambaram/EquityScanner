# Equity Scanner

A browser app (Python + FastAPI backend) that runs your **"Equity Scanner" Pine Script** on NSE stocks
using **Upstox** data. It scans the whole NSE (or your own lists) on any timeframe, shows a
TradingView-style chart with all the script's overlays, streams live prices, and alerts you when
signals fire.

![Timeframes](https://img.shields.io/badge/timeframes-1m%20to%201M-blue) ![Data](https://img.shields.io/badge/data-Upstox%20V3-purple)

## What it does

| Page | What you get |
|---|---|
| **Scanner** | Scan *All NSE equities*, an uploaded watchlist, or typed symbols on one or more timeframes (1m, 3m, 5m, 10m, 15m, 30m, 1h, 2h, 4h, 1D, 1W, 1M). Filter by trend (Up / Down / Range), position state (In Entry / In Exit / Flat), EMA 10 vs 20, distance from the SMA, **fresh signals** (Entry / Exit / Close / LB / LS within N bars), **multi-timeframe alignment**, price, day change % and volume. A **Calmar** column backtests the strategy (Long only or Long + Short) on the primary timeframe over its full history, exactly like the chart's backtest. It's sortable, can be filtered with *Min Calmar*, and is shown for 1D, 1W and 1M (intraday history is too short to annualise). Press **Fundamentals** to add market cap, P/E, ROCE, debt/equity and promoter holding from Screener.in (see below). Results are shown as a table or an **MTF matrix**, can be exported to CSV or saved as a watchlist, and matches **update live**. Auto-rescan every N minutes. **Pick stocks into your own watchlists** like songs into a playlist: tick rows (Shift-click for a range, or the header box for all), press **＋ Add to watchlist**, and tick one or more lists or create a new one. Each row also has its own **＋** button, and so does the chart page. |
| **Chart** | Search any stock and get candles coloured exactly like `barcolor()`, EMA 10/20 with the fill, the trend SMA, an extra **SMA 400** overlay (violet, 2 px, a colour the strategy never uses; turn it on/off and set its length in **Settings → Display & cache → Extra SMA on the chart**, or from the chart's *SMA 400* chip and **⚙ Inputs → Extra SMA**, which save to the same setting; it is drawn only and doesn't affect signals), the optional ATR channel, Entry/Exit/Close/LB/LS markers and a crosshair legend. Under the chart: a **multi-timeframe summary** (all 12 TFs), a **signal history** table with the % move to the next signal, and a **backtest** (Long only or Long + Short, fill at signal close or next open, fees) with an equity curve, trade list, CAGR and Calmar ratio (CAGR ÷ max drawdown, shown when the backtest covers at least 3 months). Prices tick live. A **watchlist panel** beside the chart (right or left, or hidden) lists any imported watchlist or the last scan's matches with live LTP, change %, the **Calmar ratio** (the chart's backtest on 1D, or 1W/1M when the chart is on those, following its Long only / Long + Short toggle) and the strategy's trend and last signal on the chart's timeframe. Click a stock or press ↑ / ↓ to flip through the list; hover a stock and press **×** to remove it from the watchlist (the message that appears undoes it). **⚙ Customize columns** (like TradingView) picks the columns: Last, Change, Change %, Volume, Calmar, trend & last signal, distance from SMA, and Screener.in's market cap, P/E, ROCE, debt/equity, ROCE prev yr, EPS, PEG ratio, profit growth and pledged %. The panel widens to fit, and every column sorts. **Drawing tools** on the left of the chart (see below). A **Fundamentals** card shows the company's figures from Screener.in. |
| **Watchlists** | Upload a CSV/TXT, paste symbols, or import NIFTY 50/100/200/500 and other indices. Your **TradingView watchlist export** (`NSE:RELIANCE,NSE:TCS,…`) works as-is. Switch any list to **Live** to stream it. **Chart** opens the list in the chart's side panel; a newly imported list is selected there automatically. |
| **Alerts** | Alerts for **confirmed** signals, sent the moment a candle of an alert timeframe closes: an in-app toast, an optional **browser notification + sound**, and optional **Telegram**. All are off by default except the in-app toast and sound. **Price alerts** (like TradingView): pick a stock, a condition (*Crossing*, *Crossing up*, *Crossing down*, *Greater than*, *Less than*) and a price, trigger *Only once* or *Every time*, and add an optional message. Create them with **🔔 Alert** on the chart (pre-filled with the last price), **Alt+A** on the chart (the price under the crosshair) or **＋ New price alert** on the Alerts page. Active alerts are drawn on the chart as dashed cyan lines. They're checked on every live tick and use the same toast / sound / browser / Telegram channels. On the Alerts page you can edit, pause, resume, re-arm or delete them. |
| **Settings** | Upstox token, strategy inputs, live feed, alerts, rate limits, colour-blind-safe chart palette, cache. |

## Setup (Windows / macOS / Linux)

1. Install **Python 3.10 or newer** from python.org. On Windows, tick *"Add python to PATH"*.
2. Unzip this folder, open a terminal inside it and install the requirements once:
   ```bash
   pip install -r requirements.txt
   ```
3. Start the app:
   ```bash
   python run.py
   ```
   Your browser opens **http://localhost:8000**. On Windows you can double-click `start_windows.bat`;
   on macOS/Linux run `./start.sh`.

The app starts in **Demo mode** with synthetic prices, so you can explore every screen right away.

### Connect Upstox

**Recommended: analytics token (valid for 1 year, no daily login).** It's a read-only token for market
data (candles, quotes and the live feed), which is all this app needs.

1. Open <https://account.upstox.com/developer/apps#analytics> (the **Analytics** tab).
2. Click **Generate Token**, then **Confirm**, and copy the token.
3. In **Settings → Upstox connection → Analytics token**, paste it and press **Save & verify**.

The app shows the expiry date and a reminder banner two weeks before it expires. Upstox allows only
**one analytics token per account**, and generating a new one cancels the old one. If another project
uses it too, paste the same token into both.

**Alternative: daily access token.** Create an app at <https://account.upstox.com/developer/apps>
(redirect URL can be `http://localhost:8000`), generate an access token each morning and paste it under
**Daily access token**. These expire every day at about **3:30 AM IST**.

You can save both. The app uses the analytics token and falls back to the daily token if Upstox ever
rejects the analytics token. Tokens are saved only on your PC, in `data/settings.json`.

## How the strategy is reproduced

`backend/strategy.py` is a line-by-line port of the Pine script:

* `ta.ema`, `ta.sma`, and `ta.atr` (an RMA of true range) are seeded the same way as in Pine.
* The range channel is `SMA ± ATR(40) × 0.618`, and `f_range` works out the trend direction:
  **Range** (orange), **Up** (green) or **Down** (red).
* The `f_condition` state machine produces **Entry** (`f_buy`), **Exit** (`f_sell`) and **Close** (`f_close`).
* **LB** and **LS** are `ta.crossover` and `ta.crossunder` of EMA 20 against the SMA.
* *Use Current Time? = off* reproduces `request.security(…, i_tf, ta.sma(...))` with no lookahead.
  Historical bars use the last completed higher-timeframe bar; the forming bar uses the developing value.

`tests/test_strategy.py` checks the vectorised engine against a literal bar-by-bar translation of
the script, with Pine's `na` rules, on every bar (`python -m pytest tests`).

**Confirmed vs forming.** The scanner uses closed candles by default, so it never repaints. Tick
*Include the still-forming candle* to see what TradingView shows live. Signals on a forming candle
carry a dashed **forming** badge, and alerts only fire on confirmed bars.

## Data, speed and Upstox limits

Upstox allows **50 requests/s, 500/min and 2,000 per 30 min**. The app stays just under these limits
(you can change them in Settings) and caches candles in `data/cache.sqlite`.

| Scan | First time | Later |
|---|---|---|
| All NSE (~2,000 stocks), **1D / 1W / 1M** | ~1 request per stock (10 years of daily history) → ~30 min | seconds: today's and yesterday's bars come from bulk quotes (500 stocks per request) |
| All NSE, **intraday** (1m–4h) | ~2 requests per stock → about an hour | ~1 request per stock per rescan (today's candles) → ~30 min for the whole market |
| A watchlist of 50–200 stocks | seconds to a minute | seconds |

Tips for fast intraday scanning:

* **Use the price / change / volume filters.** They run first, on bulk quotes, so stocks that fail
  them cost no candle requests at all.
* **Hybrid live mode** (the default): stocks being streamed (Live watchlists, the current scan's
  matches, the open chart) build today's candles from WebSocket ticks. Re-scanning them costs no
  requests, and their rows update every few seconds.
* **Power user:** make a watchlist of the stocks you care about, switch it to **Live**, and set
  *Feed mode = LTPC* (up to 5,000 stocks). Intraday scans of that list then use streamed candles.
  In LTPC mode live candles carry no volume; *Full* mode (up to 2,000 stocks) gives exact 1-minute
  OHLC and volume.
* After the close, today's candles are saved into history, so the next morning needs no history
  requests for stocks you scanned today.

How timeframes are built: **1m, 3m, 5m, 10m and 15m** come from 1-minute candles (12 days by default).
**30m, 1h, 2h and 4h** come from 30-minute candles (85 days). **1D, 1W and 1M** come from daily candles
(10 years). Intraday bars are anchored at 09:15 IST, like TradingView's NSE session; for example, 4h
bars are 09:15–13:15 and 13:15–15:30.

## Drawing tools

The toolbar on the left of the chart has TradingView-style tools:

| Tool | How to draw |
|---|---|
| Trend line (Alt+T), Ray, Rectangle (Alt+Shift+R), Price range, Fib retracement (Alt+F) | Click the start point, then the end point (or click-drag-release). |
| Horizontal line (Alt+H), Horizontal ray (Alt+J) | One click. Its price is labelled on the price axis. |
| Long position, Short position | One click at the entry. Drag the target, stop and right-edge handles. The label shows R:R and whether the target or stop was hit later on the chart (or the open P&L). |

* Click a drawing to select it: drag it to move it, drag a handle to reshape it, and use the bar at the top to change
  its colour or line width or to delete it. **Delete** removes it, **Ctrl+Z** undoes, **Esc** cancels.
* **Magnet** (on by default) snaps points to the bar's open/high/low/close. Hold **Shift** to place a point freely.
* Drawings are saved per stock in `data/drawings.json` and show on every timeframe. The eye button hides them,
  and the bin removes all drawings for that stock.

## Fundamentals (Screener.in)

No login and no AI: the app reads Screener.in's public company page and shows:

* market cap, P/E, **EPS** (trailing 12 months), **PEG ratio** (P/E ÷ 3-year compounded profit growth;
  blank when growth is zero or negative), P/B, ROCE, **ROCE of the previous financial year**, ROE,
  debt/equity (from the latest balance sheet) and dividend yield
* **profit growth** (latest financial year vs the year before; TTM on hover), 3-year sales and profit
  growth (10Y/5Y/TTM on hover) and the 52-week high/low
* shareholding (promoters, FIIs, DIIs, public) with the change over the last year, and **pledged %**
  (Screener's public page only states it, in Cons, when promoters have pledged shares, so otherwise
  the card says *None reported*)
* Screener's automated pros and cons, and the sector/industry

**Where:** the **Fundamentals** card on the chart page (for the stock you open), and the scanner's
**Fundamentals** button, which adds *Mkt cap, P/E, ROCE, D/E* and *Promoter* columns to the results
(sortable, and included in the CSV export).

**How it fetches:** only those stocks, one page per second, and each company is kept for 7 days in
`data/fundamentals.json` (Settings → Fundamentals; ↻ Refresh on the card fetches it again). Consolidated
figures are used when the company publishes them, otherwise standalone. Screener.in allows personal,
non-commercial use only, so the app deliberately never crawls the whole market. Switch it off in Settings.

## Alerts

*Settings → Alerts* (or the Alerts page):

* **Timeframes**: which bar closes trigger checks (default 5m, 15m, 1h, 1D).
* **Signals**: Entry, Exit, Close, LB, LS.
* **Browser notifications**: allow the permission prompt. Notifications appear while the app tab is open.
* **Telegram**: create a bot with @BotFather, send it any message, get your chat id (for example from
  @userinfobot), enter both, then press *Test Telegram*.

Alerts cover every stock being streamed: Live watchlists, the current scan's matches and the open chart.

**Price alerts** are separate: each one streams its own stock automatically, and is checked against the
live price about once a second. *Crossing* needs the price to move through the level; *Greater / Less than*
fire whenever the price is beyond it. *Only once* alerts become *Triggered* after firing (▶ re-arms them);
*Every time* alerts fire on each crossing, and *Greater / Less than* ones at most once a minute. They need
the live feed (Settings → Live feed) and only fire during market hours, when there are ticks. They're
saved in `data/price_alerts.json`.

## Folder layout

```
run.py                 start the server (python run.py --port 8000 --no-browser)
backend/
  strategy.py          Pine Script port, summaries, signal history, backtest
  timeframes.py        NSE session, resampling, bar-close logic
  upstox_client.py     Upstox REST V3 + rate limiter
  live.py              Market Data Feed V3 (protobuf WebSocket), tick → candle builder, alert checks
  alerts.py            alert dispatcher: toast / browser / sound / Telegram
  price_alerts.py      price alerts (crossing / greater / less than a price), checked on live ticks
  market_data.py       cache + incremental history + today's candles
  scanner.py           scan jobs and filters
  fundamentals.py      Screener.in company pages → fundamentals (on demand, cached)
  demo.py              synthetic demo data / simulated market clock
  proto/               Upstox MarketDataFeedV3 protobuf definitions (from the official SDK)
static/                browser UI (vanilla JS + TradingView Lightweight Charts)
data/                  created at runtime: settings, cache, watchlists, chart drawings, fundamentals, alert log, price alerts
tests/                 strategy and price-alert tests
```

## Notes and limitations

* NSE holidays aren't modelled. A holiday simply has no candles, and on that day only a few
  extra history requests are made.
* Demo mode uses made-up prices. Its "market" is pinned to 13:00 IST of the last trading day, so
  live ticks and alerts can be tried at any time.
* The backtest uses the history available for that timeframe (for example, 12 days of 1-minute
  data). It's a quick sanity check, not a full backtesting engine.
* This is a personal analysis tool, not investment advice.
