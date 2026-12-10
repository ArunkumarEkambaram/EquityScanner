// Single-stock page: TradingView-style chart with all Pine overlays, MTF grid, signal history, backtest.
import { api, $, $$, esc, fmtNum, fmtPct, fmtTime, fmtVol, pctClass, trendPill, sigLabel, STATE, IST,
  toast, toastErr, store, chartPalette, hexA, cssVar, isIntraday } from "./util.js";
import { bus, go, wsSend, state } from "./app.js";
import { mountFundCard, fundEnabled } from "./fundamentals.js";
import { BandSeries } from "./bands.js";
import { openAddToList } from "./addtolist.js";
import { openPriceAlert, closePriceAlert, condText } from "./pricealert.js";
import { createDrawings } from "./drawings.js";
import { mountPanel, unmountPanel, stopPanelStream, panelPrefs } from "./watchpanel.js";

const LW = window.LightweightCharts;
const TFS = ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "2h", "4h", "1D", "1W", "1M"];
const SIG_TYPES = ["Entry", "Exit", "Close", "LB", "LS"];

let ctx = null; // page context

function opts() {
  return { barColor: true, emaFill: true, channel: false, signals: true, volume: true, ...(store("chart-opts") || {}),
           sma2: sma2Cfg.sma2 !== false, sma2Len: sma2Cfg.sma2_len || 400 };
}
// The extra SMA lives in Settings (data/settings.json → "chart"), so every browser shares it.
let sma2Cfg = { sma2: true, sma2_len: 400 };
async function loadSma2Cfg() {
  try {
    const s = await api("/api/settings");
    if (s.chart) sma2Cfg = { ...sma2Cfg, ...s.chart };
  } catch (e) { /* keep defaults */ }
}
async function saveSma2Cfg(patch) {
  sma2Cfg = { ...sma2Cfg, ...patch };
  syncSma2Chip();
  draw(true);
  try { await api("/api/settings", { method: "POST", body: { chart: sma2Cfg } }); } catch (e) { toastErr(e); }
}
function syncSma2Chip() {
  const chip = $("#c-sma2-chip");
  if (!chip) return;
  chip.textContent = `SMA ${opts().sma2Len}`;
  chip.classList.toggle("on", opts().sma2);
}
// Extra long SMA overlay: violet, a colour the strategy palettes (orange/green/red, blue/pink) never use.
function sma2Color() { return document.documentElement.dataset.theme === "dark" ? "#b388ff" : "#7b1fa2"; }
function smaOf(arr, len) {
  const out = new Array(arr.length).fill(null);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    sum += arr[i];
    if (i >= len) sum -= arr[i - len];
    if (i >= len - 1) out[i] = sum / len;
  }
  return out;
}
function chartParams() { return store("chart-params") || null; }

// ------------------------------------------------------------------ layout with the watchlist panel
let panelMounted = false;
function withPanel(inner) {
  const pr = panelPrefs();
  return `<div class="chart-layout side-${pr.side}${pr.open ? "" : " wl-off"}" id="c-layout">
    <div class="chart-main">${inner}</div>
    <aside class="wl-panel card" id="wl-panel"></aside>
  </div>`;
}
function setupPanel(symbol, tf) {
  const el = $("#wl-panel");
  const apply = () => {
    const pr = panelPrefs();
    const lay = $("#c-layout");
    if (!lay) return;
    lay.className = `chart-layout side-${pr.side}${pr.open ? "" : " wl-off"}`;
    const ob = $("#wl-open");
    if (ob) ob.classList.toggle("hidden", pr.open);
    if (pr.open && !panelMounted) start();
    if (!pr.open && panelMounted) { unmountPanel(); stopPanelStream(); panelMounted = false; }
    if (pr.open) $("#wl-side", el) && ($("#wl-side", el).title = `Move panel to the ${pr.side === "right" ? "left" : "right"}`);
  };
  const start = () => {
    panelMounted = true;
    mountPanel(el, { symbol, tf, params: chartParams(), onToggle: apply });
  };
  const ob = $("#wl-open");
  if (ob) ob.onclick = () => { const p = panelPrefs(); p.open = true; store("wl-panel", p); apply(); };
  panelMounted = false;
  apply();
}
function refreshPanel() {
  if (!panelMounted || !ctx) return;
  unmountPanel();
  panelMounted = false;
  setupPanel(ctx.symbol, ctx.tf);
}
function leavePanel() {
  unmountPanel();
  panelMounted = false;
  // chart → chart navigation remounts the panel right away; only stop streaming if it didn't
  setTimeout(() => { if (!panelMounted) stopPanelStream(); }, 0);
}

export function unmount() {
  leavePanel();
  closePriceAlert();
  if (!ctx) return;
  ctx.alive = false;
  ctx.cleanup.forEach((f) => f());
  ctx.draw && ctx.draw.destroy();
  ctx.chart && ctx.chart.remove();
  ctx.eq && ctx.eq.remove();
  ctx = null;
  wsSend({ action: "watch", symbols: [] });
}

export async function render(view, symbol, params) {
  const tf = TFS.includes(params.tf) ? params.tf : (localStorage.getItem("es-last-tf") || "15m");
  if (!symbol) return landing(view, tf);
  localStorage.setItem("es-last-tf", tf);
  const recent = (store("recent") || []).filter((s) => s !== symbol.toUpperCase());
  store("recent", [symbol.toUpperCase(), ...recent].slice(0, 12));
  await loadSma2Cfg();

  ctx = { symbol, tf, alive: true, cleanup: [], data: null, idx: new Map(), btMode: store("bt-mode") || "long",
          btFill: store("bt-fill") || "close", histFilter: new Set(SIG_TYPES) };
  const o = opts();
  view.innerHTML = withPanel(`
  <div class="card chart-head">
    <button class="icon-btn hidden" id="wl-open" title="Show watchlist">☰ Watchlist</button>
    <div><h2 id="c-sym">${esc(symbol.toUpperCase())}</h2><div class="muted small" id="c-name">&nbsp;</div></div>
    <div><div class="px mono" id="c-px">–</div><div class="small" id="c-chg">&nbsp;</div></div>
    <div id="c-state" class="small"></div>
    <div class="tfbar" id="c-tfs">${TFS.map((t) => `<button data-tf="${t}" class="${t === tf ? "on" : ""}">${t}</button>`).join("")}</div>
    <div style="margin-left:auto;display:flex;gap:6px;align-items:center;position:relative">
      <div class="chips" id="c-opts">
        ${[["barColor", "Bar colours"], ["emaFill", "EMA fill"], ["channel", "Channel"], ["signals", "Signals"], ["volume", "Volume"], ["sma2", `SMA ${o.sma2Len}`]]
          .map(([k, l]) => `<span class="chip ${o[k] ? "on" : ""}" data-k="${k}"${k === "sma2" ? ' id="c-sma2-chip"' : ""}>${l}</span>`).join("")}
      </div>
      <button class="btn sm" id="c-add" title="Add ${esc(symbol.toUpperCase())} to a watchlist">＋ Watchlist</button>
      <button class="btn sm" id="c-alert" title="Create a price alert (Alt+A: at the crosshair price)">🔔 Alert</button>
      <button class="btn sm" id="c-params-btn" title="Strategy inputs">⚙ Inputs</button>
      <div class="popover hidden" id="c-params" style="right:0;top:34px"></div>
    </div>
  </div>
  <div class="card" style="margin-top:14px"><div class="chart-box"><div class="draw-bar" id="draw-bar"></div><div id="chart"></div><div class="legend" id="legend"></div><div class="draw-sel hidden" id="draw-sel"></div></div></div>
  <div class="grid2">
    <div class="card"><div class="hd"><h3>Multi-timeframe summary</h3><span class="muted small">trend · state · last signal on every timeframe</span></div>
      <div class="tbl-wrap" id="mtf"><div class="empty">Loading…</div></div></div>
    <div class="card"><div class="hd"><h3>Signal history</h3><span class="muted small" id="h-tf"></span>
      <div class="chips" id="h-filter" style="margin-left:auto">${SIG_TYPES.map((t) => `<span class="chip on" data-t="${t}">${t}</span>`).join("")}</div></div>
      <div class="tbl-wrap" style="max-height:420px" id="hist"></div></div>
  </div>
  <div class="card${fundEnabled(state.status) ? "" : " hidden"}" style="margin-top:14px" id="fund-card">
    <div class="hd"><h3>Fundamentals</h3><span class="muted small" id="f-sub"></span>
      <div style="margin-left:auto;display:flex;gap:8px;align-items:center">
        <a class="btn sm hidden" id="f-link" target="_blank" rel="noopener" title="Open this company on Screener.in">Screener.in ↗</a>
        <button class="btn sm" id="f-refresh" title="Fetch the latest figures from Screener.in">↻ Refresh</button>
      </div></div>
    <div class="bd" id="fund"><div class="empty">Loading fundamentals from Screener.in…</div></div>
  </div>
  <div class="card" style="margin-top:14px">
    <div class="hd"><h3>Backtest</h3><span class="muted small" id="bt-sub"></span>
      <div style="margin-left:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <div class="seg" id="bt-mode"><button data-v="long">Long only</button><button data-v="longshort">Long + Short</button></div>
        <div class="seg" id="bt-fill"><button data-v="close">Fill: signal close</button><button data-v="next_open">Fill: next open</button></div>
        <label class="small muted">Fee %/side <input type="number" id="bt-fee" step="0.01" min="0" style="width:70px"></label>
      </div></div>
    <div class="bd" id="bt"><div class="empty">Loading…</div></div>
  </div>`);
  setupPanel(symbol, tf);

  // TF buttons
  $("#c-tfs").onclick = (e) => {
    const b = e.target.closest("button[data-tf]");
    if (b) go(`#/chart/${encodeURIComponent(symbol)}?tf=${b.dataset.tf}`);
  };
  // overlay toggles
  $("#c-opts").onclick = (e) => {
    const c = e.target.closest(".chip");
    if (!c) return;
    const cur = opts();
    if (c.dataset.k === "sma2") { saveSma2Cfg({ sma2: !cur.sma2 }); return; }
    cur[c.dataset.k] = !cur[c.dataset.k];
    delete cur.sma2; delete cur.sma2Len;
    store("chart-opts", cur);
    c.classList.toggle("on", cur[c.dataset.k]);
    draw(false);
  };
  setupParams();
  // price alerts: button (last price) or Alt+A (price under the crosshair)
  const newAlert = (anchor, price) => openPriceAlert(anchor, { symbol: symbol.toUpperCase(), price });
  $("#c-alert").onclick = (e) => newAlert(e.currentTarget, lastPrice());
  const onAltA = (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.code !== "KeyA") return;
    if (e.target.closest && e.target.closest("input, textarea, select")) return;
    e.preventDefault();
    newAlert(ctx.hoverPrice ? $("#chart") : $("#c-alert"), ctx.hoverPrice || lastPrice());
  };
  document.addEventListener("keydown", onAltA);
  const onPa = () => loadPriceAlerts();
  bus.addEventListener("price_alerts", onPa);
  ctx.cleanup.push(() => document.removeEventListener("keydown", onAltA), () => bus.removeEventListener("price_alerts", onPa));
  $("#c-add").onclick = (e) => {
    if (!ctx.data || !ctx.data.key) return;
    openAddToList(e.currentTarget, [{ key: ctx.data.key, symbol: ctx.symbol.toUpperCase() }]);
  };
  $("#h-filter").onclick = (e) => {
    const c = e.target.closest(".chip");
    if (!c) return;
    const t = c.dataset.t;
    ctx.histFilter.has(t) ? ctx.histFilter.delete(t) : ctx.histFilter.add(t);
    c.classList.toggle("on");
    drawHistory();
  };
  setupBacktestControls();

  createChart();
  wsSend({ action: "watch", symbols: [symbol] });
  const onTicks = (e) => onTick(e.detail.data);
  bus.addEventListener("ticks", onTicks);
  const onTheme = () => { applyTheme(); draw(false); loadBacktest(); };
  bus.addEventListener("theme", onTheme);
  ctx.cleanup.push(() => bus.removeEventListener("ticks", onTicks), () => bus.removeEventListener("theme", onTheme));
  const timer = setInterval(() => { if (ctx && ctx.dirty) { ctx.dirty = false; load(true); } }, 8000);
  ctx.cleanup.push(() => clearInterval(timer));

  await load(false);
  loadPriceAlerts();
  loadMtf();
  loadBacktest();
  if (fundEnabled(state.status)) { const c = ctx; mountFundCard($("#fund-card"), symbol.toUpperCase(), () => c.alive && ctx === c); }
}

// ------------------------------------------------------------------ landing
function landing(view, tf) {
  const recent = store("recent") || [];
  view.innerHTML = withPanel(`<div style="margin-bottom:10px"><button class="icon-btn hidden" id="wl-open" title="Show watchlist">☰ Watchlist</button></div>
  <div class="card empty" style="max-width:640px;margin:40px auto;text-align:left">
    <h2 style="margin-bottom:8px">Open a chart</h2>
    <p class="muted">Search any NSE stock in the box at the top (press <b>/</b>), pick one from the watchlist panel, or click a row in the scanner.</p>
    ${recent.length ? `<h4 style="margin:18px 0 8px">Recently viewed</h4><div class="chips">${recent.map((s) =>
      `<a class="chip" href="#/chart/${encodeURIComponent(s)}">${esc(s)}</a>`).join("")}</div>` : ""}
    <p class="muted small" style="margin-top:18px">Your imported watchlists are in the panel beside the chart. Click a stock, or use ↑ / ↓ to step through the list.</p>
  </div>`);
  setupPanel(null, tf);
}

// ------------------------------------------------------------------ params popover
function setupParams() {
  const pop = $("#c-params");
  const fill = () => {
    const p = { ...(ctx.data ? ctx.data.params : {}), ...(chartParams() || {}) };
    pop.innerHTML = `
      <div style="font-weight:600;margin-bottom:6px">Strategy inputs <span class="muted small">(this chart)</span></div>
      <div class="row2">
        <div><label class="fl">EMA Fast 1</label><input type="number" id="p-ema_fast1" value="${p.ema_fast1 ?? 10}"></div>
        <div><label class="fl">EMA Fast 2</label><input type="number" id="p-ema_fast2" value="${p.ema_fast2 ?? 20}"></div>
        <div><label class="fl">SMA Length</label><input type="number" id="p-sma_len" value="${p.sma_len ?? 40}"></div>
        <div><label class="fl">Range Length</label><input type="number" step="0.001" id="p-range_len" value="${p.range_len ?? 0.618}"></div>
      </div>
      <label class="fl">EMA Source</label>
      <select id="p-src">${["close", "open", "high", "low", "hl2", "hlc3", "ohlc4"].map((x) => `<option ${x === (p.src || "close") ? "selected" : ""}>${x}</option>`).join("")}</select>
      <label class="check" style="margin-top:10px"><input type="checkbox" id="p-use_current_tf" ${p.use_current_tf !== false ? "checked" : ""}> Use current time (SMA on chart timeframe)</label>
      <label class="fl">…otherwise SMA timeframe</label>
      <select id="p-htf">${TFS.map((x) => `<option ${x === (p.htf || "1D") ? "selected" : ""}>${x}</option>`).join("")}</select>
      <div style="font-weight:600;margin:12px 0 6px">Extra SMA <span class="muted small">(overlay only; saved to Settings)</span></div>
      <div class="row2"><div><label class="fl">Length</label><input type="number" min="1" id="p-sma2_len" value="${opts().sma2Len}"></div></div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="btn primary sm" id="p-apply">Apply</button>
        <button class="btn sm" id="p-reset">Reset to Settings defaults</button>
      </div>`;
    $("#p-apply").onclick = () => {
      const np = {
        ema_fast1: +$("#p-ema_fast1").value, ema_fast2: +$("#p-ema_fast2").value, sma_len: +$("#p-sma_len").value,
        range_len: +$("#p-range_len").value, src: $("#p-src").value, use_current_tf: $("#p-use_current_tf").checked, htf: $("#p-htf").value,
      };
      store("chart-params", np);
      saveSma2Len();
      pop.classList.add("hidden");
      load(false); loadMtf(); loadBacktest(); refreshPanel();
    };
    $("#p-reset").onclick = () => {
      localStorage.removeItem("es-chart-params");
      pop.classList.add("hidden");
      load(false); loadMtf(); loadBacktest(); refreshPanel();
    };
  };
  const saveSma2Len = () => {
    const len = Math.max(1, Math.round(+$("#p-sma2_len").value) || 400);
    if (len !== opts().sma2Len) saveSma2Cfg({ sma2_len: len });
  };
  $("#c-params-btn").onclick = () => { fill(); pop.classList.toggle("hidden"); };
}
function pq() {
  const p = chartParams();
  return p ? `&params=${encodeURIComponent(JSON.stringify(p))}` : "";
}

// ------------------------------------------------------------------ chart
function themeOpts() {
  const dark = document.documentElement.dataset.theme === "dark";
  return {
    layout: { background: { type: "solid", color: dark ? "#131722" : "#ffffff" }, textColor: dark ? "#b2b5be" : "#4a4f57", fontSize: 12 },
    grid: { vertLines: { color: dark ? "rgba(42,46,57,.6)" : "rgba(0,0,0,.05)" }, horzLines: { color: dark ? "rgba(42,46,57,.6)" : "rgba(0,0,0,.05)" } },
    rightPriceScale: { borderColor: dark ? "#2a2e39" : "#e0e3eb" },
    timeScale: { borderColor: dark ? "#2a2e39" : "#e0e3eb" },
  };
}
function applyTheme() { if (ctx && ctx.chart) ctx.chart.applyOptions(themeOpts()); }

function createChart() {
  const el = $("#chart");
  const chart = LW.createChart(el, {
    autoSize: true, ...themeOpts(),
    crosshair: { mode: LW.CrosshairMode.Normal },
    timeScale: { ...themeOpts().timeScale, timeVisible: isIntraday(ctx.tf), secondsVisible: false, rightOffset: 6 },
    localization: { priceFormatter: (p) => fmtNum(p, 2) },
  });
  ctx.chart = chart;
  ctx.s = {};
  ctx.s.chBand = chart.addCustomSeries(new BandSeries(), { priceScaleId: "right" });
  ctx.s.emaBand = chart.addCustomSeries(new BandSeries(), { priceScaleId: "right" });
  ctx.s.vol = chart.addHistogramSeries({ priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
  chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
  ctx.s.candle = chart.addCandlestickSeries({ upColor: "#26a69a", downColor: "#ef5350", wickUpColor: "#26a69a", wickDownColor: "#ef5350", borderVisible: false });
  const line = (w, title) => chart.addLineSeries({ lineWidth: w, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, title });
  ctx.s.top = line(1);
  ctx.s.bot = line(1);
  ctx.s.f1 = line(1);
  ctx.s.f2 = line(2);
  ctx.s.sma = line(3);
  ctx.s.sma2 = line(2);
  chart.subscribeCrosshairMove((p) => {
    legend(p && p.time !== undefined ? ctx.idx.get(p.time) : null);
    const y = p && p.point ? ctx.s.candle.coordinateToPrice(p.point.y) : null;
    ctx.hoverPrice = y !== null && y > 0 ? Math.round(y * 20) / 20 : null;   // NSE tick 0.05
  });
  const c = ctx;
  ctx.draw = createDrawings({ chart, series: ctx.s.candle, box: $(".chart-box"), el, bar: $("#draw-bar"), selBar: $("#draw-sel"),
    symbol: ctx.symbol, getData: () => c.data });
}

function lastPrice() {
  const d = ctx && ctx.data;
  if (!d || d.empty) return null;
  return (d.quote && d.quote.ltp) || d.c[d.c.length - 1];
}

// Active price alerts of this stock drawn as dashed lines, like TradingView.
async function loadPriceAlerts() {
  const c = ctx;
  if (!c || !c.s) return;
  const r = await api(`/api/price-alerts?symbol=${encodeURIComponent(c.symbol)}`).catch(() => null);
  if (!r || !c.alive) return;
  (c.alertLines || []).forEach((l) => c.s.candle.removePriceLine(l));
  c.alertLines = r.alerts.filter((a) => a.status === "active").map((a) => c.s.candle.createPriceLine({
    price: a.price, color: "#00acc1", lineWidth: 1, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: true,
    title: `🔔 ${condText(a).replace(/ [\d,.]+$/, "")}`,
  }));
}

async function load(keepRange) {
  if (!ctx) return;
  const c = ctx;
  try {
    const d = await api(`/api/chart?symbol=${encodeURIComponent(c.symbol)}&tf=${c.tf}${pq()}`);
    if (!c.alive) return;
    c.data = d;
    header();
    if (d.empty) {
      $("#legend").textContent = "No data for this timeframe yet (market may not have traded today).";
      return;
    }
    draw(keepRange);
    drawHistory();
  } catch (e) {
    if (c.alive) { $("#legend").textContent = e.message; toastErr(e); }
  }
}

function header() {
  const d = ctx.data;
  $("#c-sym").textContent = d.symbol;
  $("#c-name").textContent = d.name || "";
  const q = d.quote || {};
  const ltp = q.ltp ?? (d.c ? d.c[d.c.length - 1] : null);
  $("#c-px").textContent = fmtNum(ltp);
  $("#c-chg").innerHTML = q.chg_pct !== null && q.chg_pct !== undefined
    ? `<span class="${pctClass(q.chg_pct)}">${fmtPct(q.chg_pct)}</span> <span class="muted">· vol ${fmtVol(q.vol)}</span>` : "&nbsp;";
  if (d.summary) {
    const v = d.summary.live;
    $("#c-state").innerHTML = `${trendPill(v.trend)} <span class="muted">·</span> <b>${STATE[v.state]}</b>
      <div class="muted">${sigLabel(v.last, d.summary.forming)}</div>`;
  }
}

function draw(keepRange) {
  const d = ctx && ctx.data;
  if (!d || d.empty) return;
  const o = opts();
  const pal = chartPalette();
  const n = d.t.length;
  const T = d.t.map((t) => t + IST);
  ctx.idx = new Map(T.map((t, i) => [t, i]));
  const ts = ctx.chart.timeScale();
  const lr = keepRange ? ts.getVisibleLogicalRange() : null;
  const atEdge = keepRange ? ts.scrollPosition() > -2 : true;
  ctx.chart.applyOptions({ timeScale: { timeVisible: d.intraday } });

  const candles = new Array(n);
  for (let i = 0; i < n; i++) {
    const b = { time: T[i], open: d.o[i], high: d.h[i], low: d.l[i], close: d.c[i] };
    if (o.barColor) { const col = pal[d.bc[i]]; b.color = col; b.wickColor = col; b.borderColor = col; }
    candles[i] = b;
  }
  ctx.s.candle.setData(candles);
  ctx.s.vol.setData(o.volume ? T.map((t, i) => ({ time: t, value: d.v[i], color: hexA(pal[d.bc[i]], 0.28) })) : []);
  const lineData = (arr, colIdx) => T.map((t, i) => (arr[i] === null ? { time: t } : { time: t, value: arr[i], color: pal[colIdx[i]] }));
  ctx.s.f1.setData(lineData(d.f1, d.fc));
  ctx.s.f2.setData(lineData(d.f2, d.fc));
  ctx.s.sma.setData(lineData(d.tr, d.tc));
  ctx.sma2 = o.sma2 ? smaOf(d.c, o.sma2Len) : null;
  ctx.s.sma2.applyOptions({ color: sma2Color() });
  ctx.s.sma2.setData(ctx.sma2 ? T.map((t, i) => (ctx.sma2[i] === null ? { time: t } : { time: t, value: ctx.sma2[i] })) : []);
  ctx.s.top.setData(o.channel ? lineData(d.top, d.tc) : []);
  ctx.s.bot.setData(o.channel ? lineData(d.bot, d.tc) : []);
  ctx.s.emaBand.setData(o.emaFill ? T.map((t, i) => (d.f1[i] === null || d.f2[i] === null ? { time: t }
    : { time: t, upper: Math.max(d.f1[i], d.f2[i]), lower: Math.min(d.f1[i], d.f2[i]), fill: hexA(pal[d.fc[i]], 0.2) })) : []);
  ctx.s.chBand.setData(o.channel ? T.map((t, i) => (d.top[i] === null ? { time: t }
    : { time: t, upper: d.top[i], lower: d.bot[i], fill: hexA(pal[d.tc[i]], 0.1) })) : []);

  // markers (Pine labels)
  const spec = {
    Entry: { position: "belowBar", shape: "arrowUp", color: pal[1], text: "Entry" },
    Exit: { position: "aboveBar", shape: "arrowDown", color: pal[3], text: "Exit" },
    Close: { position: "aboveBar", shape: "circle", color: pal[0], text: "Close" },
    LB: { position: "belowBar", shape: "square", color: pal[1], text: "LB" },
    LS: { position: "aboveBar", shape: "square", color: pal[0], text: "LS" },
  };
  const markers = o.signals ? d.sig.map(([i, type]) => {
    const s = spec[type];
    const forming = d.forming && i === n - 1;
    return { time: T[i], position: s.position, shape: s.shape, color: forming ? hexA(s.color, 0.5) : s.color,
             text: forming ? s.text + "?" : s.text, size: type === "LB" || type === "LS" ? 0.6 : 1 };
  }) : [];
  ctx.s.candle.setMarkers(markers);

  if (lr && !atEdge) ts.setVisibleLogicalRange(lr);
  else if (!keepRange) {
    const show = d.intraday ? 160 : 140;
    ts.setVisibleLogicalRange({ from: n - show, to: n + 5 });
  } else ts.scrollToRealTime();
  legend(null);
}

function legend(i) {
  const d = ctx && ctx.data;
  if (!d || d.empty) return;
  const n = d.t.length;
  if (i === null || i === undefined) i = n - 1;
  const pal = chartPalette();
  const p = d.params;
  const chg = i > 0 ? (d.c[i] - d.c[i - 1]) / d.c[i - 1] * 100 : null;
  const dir = { 1: "▲ Up", [-1]: "▼ Down", 0: "◆ Range" }[d.dir[i]];
  $("#legend").innerHTML = `
    <div><b>${esc(d.symbol)}</b> · ${d.tf} · ${fmtTime(d.t[i], d.intraday)}${d.forming && i === n - 1 ? ' <span class="forming">forming</span>' : ""}</div>
    <div class="mono"><span><span class="k">O</span>${fmtNum(d.o[i])}</span><span><span class="k">H</span>${fmtNum(d.h[i])}</span>
      <span><span class="k">L</span>${fmtNum(d.l[i])}</span><span><span class="k">C</span>${fmtNum(d.c[i])}</span>
      <span class="${pctClass(chg)}">${chg === null ? "" : fmtPct(chg)}</span><span><span class="k">Vol</span>${fmtVol(d.v[i])}</span></div>
    <div class="mono"><span><i class="sw" style="background:${pal[d.fc[i]]}"></i>EMA ${p.ema_fast1} ${fmtNum(d.f1[i])}</span>
      <span><i class="sw" style="background:${pal[d.fc[i]]};height:4px"></i>EMA ${p.ema_fast2} ${fmtNum(d.f2[i])}</span>
      <span><i class="sw" style="background:${pal[d.tc[i]]};height:5px"></i>SMA ${p.sma_len}${p.use_current_tf ? "" : " (" + p.htf + ")"} ${fmtNum(d.tr[i])}</span>
      ${ctx.sma2 ? `<span><i class="sw" style="background:${sma2Color()};height:4px"></i>SMA ${opts().sma2Len} ${ctx.sma2[i] === null ? "–" : fmtNum(ctx.sma2[i])}</span>` : ""}
      <span>${dir} · ${STATE[d.cond[i]]}</span></div>`;
}

// live ticks: move the last candle, then reload indicators every few seconds
function onTick(data) {
  if (!ctx || !ctx.data || ctx.data.empty) return;
  const tk = data[ctx.data.key];
  if (!tk) return;
  const d = ctx.data;
  const n = d.t.length - 1;
  $("#c-px").textContent = fmtNum(tk.ltp);
  if (tk.t >= d.bar_end) { ctx.dirty = true; return; }
  d.c[n] = tk.ltp;
  d.h[n] = Math.max(d.h[n], tk.ltp);
  d.l[n] = Math.min(d.l[n], tk.ltp);
  const pal = chartPalette();
  const b = { time: d.t[n] + IST, open: d.o[n], high: d.h[n], low: d.l[n], close: d.c[n] };
  if (opts().barColor) { const col = pal[d.bc[n]]; b.color = col; b.wickColor = col; b.borderColor = col; }
  ctx.s.candle.update(b);
  legend(null);
  ctx.dirty = true;
}

// ------------------------------------------------------------------ MTF
async function loadMtf() {
  const c = ctx;
  try {
    const d = await api(`/api/mtf?symbol=${encodeURIComponent(c.symbol)}${pq()}`);
    if (!c.alive) return;
    $("#mtf").innerHTML = `<table class="tbl"><thead><tr><th>TF</th><th>Trend</th><th>State</th><th>EMA 10/20</th>
      <th>Last signal</th><th class="num">vs SMA</th><th class="num">Close</th></tr></thead><tbody>
      ${d.rows.map((r) => {
        if (r.empty || r.error) return `<tr><td><b>${r.tf}</b></td><td colspan="6" class="muted small">${esc(r.error || "no data")}</td></tr>`;
        const v = r.live;
        return `<tr class="click ${r.tf === c.tf ? "flash" : ""}" data-tf="${r.tf}" style="${r.tf === c.tf ? "background:var(--accent-soft)" : ""}">
          <td><b>${r.tf}</b></td><td>${trendPill(v.trend)}</td><td>${STATE[v.state]}</td>
          <td class="small">${v.ema_bull === null ? "–" : v.ema_bull ? '<span class="up-t">▲ 10 &gt; 20</span>' : '<span class="down-t">▼ 10 &lt; 20</span>'}</td>
          <td>${sigLabel(v.last, r.forming)}</td>
          <td class="num ${pctClass(r.dist_sma)}">${fmtPct(r.dist_sma)}</td><td class="num mono">${fmtNum(r.close)}</td></tr>`;
      }).join("")}</tbody></table>`;
    $("#mtf").onclick = (e) => {
      const tr = e.target.closest("tr[data-tf]");
      if (tr) go(`#/chart/${encodeURIComponent(c.symbol)}?tf=${tr.dataset.tf}`);
    };
  } catch (e) {
    if (c.alive) $("#mtf").innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

// ------------------------------------------------------------------ history
function drawHistory() {
  const d = ctx.data;
  $("#h-tf").textContent = d ? `${d.tf} · last ${d.history ? d.history.length : 0}` : "";
  if (!d || !d.history) return;
  const rows = d.history.filter((h) => ctx.histFilter.has(h.type)).slice(0, 150);
  $("#hist").innerHTML = rows.length ? `<table class="tbl"><thead><tr><th>Time (IST)</th><th>Signal</th><th class="num">Price</th>
    <th class="num" title="% move from this signal to the next Entry/Exit/Close (or to now)">Move → next</th>
    <th class="num" title="Best % move up before the next signal">Max ↑</th><th class="num" title="Worst % move down before the next signal">Max ↓</th><th class="num">Bars</th></tr></thead><tbody>
    ${rows.map((h) => `<tr><td class="mono small">${fmtTime(h.t, d.intraday)}</td>
      <td><span class="sg ${h.type}">${h.type}</span>${h.forming ? '<span class="forming">forming</span>' : ""}</td>
      <td class="num mono">${fmtNum(h.price)}</td>
      <td class="num ${pctClass(h.move_pct)}">${h.move_pct === null ? "–" : fmtPct(h.move_pct)}${h.to_next === "now" && h.move_pct !== null ? ' <span class="muted small">(open)</span>' : ""}</td>
      <td class="num up-t">${h.max_up === null ? "–" : fmtPct(h.max_up)}</td><td class="num down-t">${h.max_dn === null ? "–" : fmtPct(h.max_dn)}</td>
      <td class="num">${h.bars}</td></tr>`).join("")}</tbody></table>` : `<div class="empty">No signals in the loaded history.</div>`;
}

// ------------------------------------------------------------------ backtest
function setupBacktestControls() {
  const seg = (id, key, prop) => {
    const el = $(id);
    $$("button", el).forEach((b) => b.classList.toggle("on", b.dataset.v === ctx[prop]));
    el.onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      ctx[prop] = b.dataset.v;
      store(key, b.dataset.v);
      $$("button", el).forEach((x) => x.classList.toggle("on", x === b));
      loadBacktest();
      if (key === "bt-mode") refreshPanel();   // the watchlist panel's Calmar follows this toggle
    };
  };
  seg("#bt-mode", "bt-mode", "btMode");
  seg("#bt-fill", "bt-fill", "btFill");
  const fee = $("#bt-fee");
  fee.value = store("bt-fee") ?? 0.05;
  fee.onchange = () => { store("bt-fee", +fee.value); loadBacktest(); };
}

async function loadBacktest() {
  const c = ctx;
  if (!c) return;
  try {
    const fee = store("bt-fee") ?? 0.05;
    const d = await api(`/api/backtest?symbol=${encodeURIComponent(c.symbol)}&tf=${c.tf}&mode=${c.btMode}&fill=${c.btFill}&fee=${fee}${pq()}`);
    if (!c.alive) return;
    if (d.empty) { $("#bt").innerHTML = `<div class="empty">No data</div>`; return; }
    const s = d.stats;
    const intr = isIntraday(d.tf);
    $("#bt-sub").textContent = `${d.tf} · ${d.bars} bars · ${fmtTime(d.from, intr)} → ${fmtTime(d.to, intr)}`;
    const tile = (l, v, cls = "", tip = "") => `<div class="tile"${tip ? ` title="${esc(tip)}"` : ""}><div class="l">${l}</div><div class="v ${cls}">${v}</div></div>`;
    const span = `${fmtNum(s.years, 1)} years`;
    const shortTip = `Needs at least 3 months of data to annualise; this backtest covers ${fmtNum(s.years * 365.25, 0)} days.`;
    const cagrTip = s.cagr === null ? shortTip : `Compound annual growth rate of the strategy over ${span}.`;
    const calTip = s.cagr === null ? shortTip
      : s.calmar === null ? "No drawdown in this period, so the ratio is undefined."
      : `CAGR ${fmtPct(s.cagr)} ÷ max drawdown ${fmtNum(Math.abs(s.max_dd))}% over ${span}. Higher is better; above 1 means the yearly return beat the worst drawdown.`;
    $("#bt").innerHTML = `
      <div class="tiles">
        ${tile("Net return", fmtPct(s.total_ret), pctClass(s.total_ret))}
        ${tile("Buy & hold", fmtPct(s.buy_hold), pctClass(s.buy_hold))}
        ${tile("Trades", s.trades)}
        ${tile("Win rate", s.win_rate === null ? "–" : s.win_rate + "%")}
        ${tile("Avg trade", fmtPct(s.avg_ret), pctClass(s.avg_ret))}
        ${tile("Avg win / loss", `${s.avg_win === null ? "–" : fmtPct(s.avg_win, 1)} / ${s.avg_loss === null ? "–" : fmtPct(s.avg_loss, 1)}`)}
        ${tile("Profit factor", s.profit_factor ?? "–")}
        ${tile("Max drawdown", fmtPct(s.max_dd), "down-t")}
        ${tile("CAGR", s.cagr === null ? "–" : fmtPct(s.cagr), s.cagr === null ? "" : pctClass(s.cagr), cagrTip)}
        ${tile("Calmar ratio", s.calmar === null ? "–" : fmtNum(s.calmar, 2), s.calmar === null ? "" : pctClass(s.calmar), calTip)}
        ${tile("Avg bars held", s.avg_bars ?? "–")}
        ${tile("Open position", s.open_trade ? `${s.open_trade.side} ${fmtPct(s.open_trade.ret_pct, 1)}` : "None")}
      </div>
      <div class="small muted" style="margin-top:10px">Strategy equity, % return (closed trades + open position marked to market)</div>
      <div class="eq-box" id="eq"></div>
      <div class="tbl-wrap" style="max-height:320px"><table class="tbl"><thead><tr><th>#</th><th>Side</th><th>Entry (IST)</th><th class="num">Entry</th>
        <th>Exit (IST)</th><th class="num">Exit</th><th class="num">Return</th><th class="num">Bars</th><th>Exit reason</th></tr></thead><tbody>
        ${d.trades.map((t, i) => `<tr><td class="muted">${d.trades.length - i}</td><td>${t.side === "Long" ? '<span class="up-t">▲ Long</span>' : '<span class="down-t">▼ Short</span>'}</td>
          <td class="mono small">${fmtTime(t.entry_t, intr)}</td><td class="num mono">${fmtNum(t.entry)}</td>
          <td class="mono small">${t.open ? "—" : fmtTime(t.exit_t, intr)}</td><td class="num mono">${fmtNum(t.exit)}</td>
          <td class="num ${pctClass(t.ret_pct)}">${fmtPct(t.ret_pct)}</td><td class="num">${t.bars}</td><td class="small">${t.open ? "<b>Open</b>" : esc(t.reason)}</td></tr>`).join("")
          || `<tr><td colspan="9" class="empty">No trades</td></tr>`}
      </tbody></table></div>
      <div class="hint">Signals are evaluated on closed candles. Fees of ${fee}% are charged on each side. Past results on limited history are not a guarantee of future returns.</div>`;
    if (c.eq) { c.eq.remove(); c.eq = null; }
    const eq = LW.createChart($("#eq"), { autoSize: true, ...themeOpts(), handleScroll: false, handleScale: false,
      timeScale: { ...themeOpts().timeScale, timeVisible: intr }, localization: { priceFormatter: (p) => p.toFixed(1) + "%" } });
    const up = cssVar("--up"), dn = cssVar("--down");
    const ser = eq.addBaselineSeries({ baseValue: { type: "price", price: 0 }, lineWidth: 2, priceLineVisible: false,
      topLineColor: up, topFillColor1: hexA(up, 0.18), topFillColor2: hexA(up, 0.02),
      bottomLineColor: dn, bottomFillColor1: hexA(dn, 0.02), bottomFillColor2: hexA(dn, 0.18) });
    ser.setData(d.equity.map((p) => ({ time: p.t + IST, value: p.v })));
    eq.timeScale().fitContent();
    c.eq = eq;
  } catch (e) {
    if (c.alive) $("#bt").innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}
