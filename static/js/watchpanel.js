// Watchlist side panel on the chart page (TradingView-style): pick a watchlist (or the last scan's
// matches), see LTP / change % / the strategy's signal on the chart timeframe, click or ↑/↓ to switch charts.
import { api, $, esc, fmtNum, fmtPct, pctClass, store, toast, toastErr } from "./util.js";
import { bus, go, wsSend } from "./app.js";

const REFRESH_MS = 60000;
const SCAN_SRC = "__scan";
const btMode = () => (store("bt-mode") === "longshort" ? "longshort" : "long");   // the chart's backtest toggle
const btTf = (tf) => (["1D", "1W", "1M"].includes(tf) ? tf : "1D");             // Calmar needs >= 3 months

// Survives chart re-renders (each symbol change rebuilds the page).
const cache = {
  src: null, tf: null, pkey: null,      // what the rows were computed for
  symbols: [],                          // [{key, symbol, name}] in list order
  rows: new Map(),                      // key -> board row
  jobId: null, version: -1, loadedAt: 0, loading: false,
  scroll: 0,
};
let P = null; // mounted panel

export function panelPrefs() {
  return { side: "right", open: true, sort: "list", dir: 1, ...(store("wl-panel") || {}) };
}
function savePrefs(p) { store("wl-panel", p); }

export function unmountPanel() {
  if (!P) return;
  P.alive = false;
  P.cleanup.forEach((f) => f());
  const body = P.el.querySelector(".wl-body");
  if (body) cache.scroll = body.scrollTop;
  P = null;
}

/** Leaving the chart page entirely: stop streaming the panel's symbols. */
export function stopPanelStream() { wsSend({ action: "panel", symbols: [], tf: null, board: null }); }

/**
 * Mount the panel into `el`.
 * opts: {symbol, tf, params (strategy inputs or null), onToggle()}
 */
export async function mountPanel(el, opts) {
  unmountPanel();
  P = { el, ...opts, alive: true, cleanup: [], filter: store("wl-filter") || "" };
  const pr = panelPrefs();
  el.innerHTML = `
    <div class="wl-hd">
      <select id="wl-src" title="Watchlist"></select>
      <button class="icon-btn" id="wl-refresh" title="Refresh now">⟳</button>
      <button class="icon-btn" id="wl-side" title="Move panel to the ${pr.side === "right" ? "left" : "right"}">⇆</button>
      <button class="icon-btn" id="wl-close" title="Hide watchlist">✕</button>
    </div>
    <div class="wl-sub">
      <input id="wl-filter" placeholder="Filter…" value="${esc(P.filter)}" spellcheck="false" autocomplete="off">
      <span class="muted small" id="wl-meta"></span>
    </div>
    <div class="wl-cols">
      <span data-s="symbol">Symbol</span><span data-s="ltp" class="num">LTP</span>
      <span data-s="chg" class="num">Chg%</span>
      <span data-s="calmar" class="num" title="Calmar ratio (CAGR ÷ max drawdown) of the ${btMode() === "longshort" ? "Long + Short" : "Long only"} backtest on ${btTf(P.tf)}, as in the chart's Backtest. Higher is better.">Calmar</span>
      <span data-s="sig" title="Strategy on the chart timeframe">${esc(P.tf || "")}</span>
    </div>
    <div class="wl-body" id="wl-body"><div class="empty small">Loading…</div></div>`;

  $("#wl-close", el).onclick = () => { const p = panelPrefs(); p.open = false; savePrefs(p); P.onToggle && P.onToggle(); };
  $("#wl-side", el).onclick = () => { const p = panelPrefs(); p.side = p.side === "right" ? "left" : "right"; savePrefs(p); P.onToggle && P.onToggle(); };
  $("#wl-refresh", el).onclick = () => loadBoard(true);
  $("#wl-filter", el).oninput = (e) => { P.filter = e.target.value; store("wl-filter", P.filter); drawRows(); };
  $(".wl-cols", el).onclick = (e) => {
    const s = e.target.closest("[data-s]");
    if (!s) return;
    const p = panelPrefs();
    if (p.sort === s.dataset.s) {
      if (p.dir === 1) p.dir = -1; else { p.sort = "list"; p.dir = 1; }   // asc → desc → list order
    } else { p.sort = s.dataset.s; p.dir = s.dataset.s === "symbol" ? 1 : -1; }   // numbers: highest first
    savePrefs(p);
    drawRows();
  };
  $("#wl-src", el).onchange = (e) => {
    store("wl-src", e.target.value);
    cache.src = null; cache.rows.clear(); cache.symbols = []; cache.scroll = 0;
    loadBoard(true);
  };
  $("#wl-body", el).onclick = (e) => {
    const x = e.target.closest(".wl-x");
    if (x) { e.stopPropagation(); removeSymbol(x.closest(".wl-row").dataset.key); return; }
    const r = e.target.closest(".wl-row");
    if (r) openSymbol(r.dataset.sym);
  };

  // live updates
  const onTicks = (e) => onTick(e.detail.data);
  const onRows = (e) => {
    if (e.detail.job !== cache.jobId) return;
    for (const r of e.detail.rows) cache.rows.set(r.key, r);
    drawRows();
  };
  const onKey = (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    const list = visibleRows();
    if (!list.length) return;
    const cur = (P.symbol || "").toUpperCase();
    let i = list.findIndex((r) => r.symbol === cur);
    i = i < 0 ? 0 : Math.max(0, Math.min(list.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
    e.preventDefault();
    if (list[i].symbol !== cur) openSymbol(list[i].symbol);
  };
  const onLists = async (e) => {
    const cur = currentSrc();
    await fillSources();
    if (!P || !P.alive) return;
    if (e.detail && e.detail.id === cur && !e.detail.panel) loadBoard(false);   // the list on screen changed elsewhere
  };
  bus.addEventListener("ticks", onTicks);
  bus.addEventListener("rows", onRows);
  bus.addEventListener("lists-changed", onLists);
  document.addEventListener("keydown", onKey);
  const timer = setInterval(() => { if (Date.now() - cache.loadedAt > REFRESH_MS && !cache.loading) loadBoard(false); }, 5000);
  P.cleanup.push(() => bus.removeEventListener("ticks", onTicks), () => bus.removeEventListener("rows", onRows),
    () => bus.removeEventListener("lists-changed", onLists),
    () => document.removeEventListener("keydown", onKey), () => clearInterval(timer));

  await fillSources();
  if (!P || !P.alive) return;
  const pkey = JSON.stringify([P.params || null, btMode()]);
  const same = cache.src === currentSrc() && cache.tf === P.tf && cache.pkey === pkey;
  if (same && cache.symbols.length) {
    drawRows(true);
    subscribe();
    if (Date.now() - cache.loadedAt > REFRESH_MS) loadBoard(false);
  } else {
    if (cache.src !== currentSrc()) { cache.rows.clear(); cache.symbols = []; cache.scroll = 0; }
    loadBoard(true);
  }
}

function currentSrc() { const s = $("#wl-src", P.el); return s ? s.value : ""; }

function openSymbol(sym) {
  go(`#/chart/${encodeURIComponent(sym)}?tf=${encodeURIComponent(P.tf || "15m")}`);
}

async function fillSources() {
  let lists = [];
  try { lists = await api("/api/lists"); } catch (e) { /* server restarting */ }
  if (!P || !P.alive) return;
  P.lists = lists;
  const sel = $("#wl-src", P.el);
  let want = store("wl-src");
  const ids = new Set(lists.map((l) => l.id));
  if (!want || (want !== SCAN_SRC && !ids.has(want))) {
    // newest imported list first
    const newest = [...lists].sort((a, b) => (b.created || 0) - (a.created || 0))[0];
    want = newest ? newest.id : SCAN_SRC;
  }
  sel.innerHTML = lists.map((l) => `<option value="${esc(l.id)}">${esc(l.name)} (${l.count})</option>`).join("") +
    `<option value="${SCAN_SRC}">Last scan matches</option>`;
  sel.value = want;
}

async function loadBoard(showSpinner) {
  if (!P || !P.alive) return;
  const src = currentSrc();
  if (!src) return;
  const tf = P.tf || "15m";
  const pkey = JSON.stringify([P.params || null, btMode()]);
  if (src !== SCAN_SRC && !(P.lists || []).length) { drawEmpty(); return; }
  cache.loading = true;
  if (showSpinner && !cache.symbols.length) $("#wl-body", P.el).innerHTML = `<div class="empty small">Loading…</div>`;
  try {
    const r = await api("/api/board", { method: "POST", body: { source: src, tf, params: P.params || null, bt_mode: btMode() } });
    if (src !== cache.src || tf !== cache.tf || pkey !== cache.pkey) {
      // different list / timeframe / inputs: keep only quotes, drop signal states
      const old = cache.rows;
      cache.rows = new Map();
      for (const s of r.symbols) {
        const o = old.get(s.key);
        if (o) cache.rows.set(s.key, { key: o.key, symbol: o.symbol, name: o.name, ltp: o.ltp, chg_pct: o.chg_pct, prev_close: o.prev_close, tfs: {},
                                       bt: o.bt && o.bt.mode === btMode() && o.bt.tf === btTf(tf) ? o.bt : undefined });
      }
    }
    Object.assign(cache, { src, tf, pkey, symbols: r.symbols, jobId: r.id, version: -1, loadedAt: Date.now() });
    if (!P || !P.alive) return;
    drawRows(true);
    subscribe();
    await poll(r.id);
  } catch (e) {
    if (P && P.alive) {
      if (src === SCAN_SRC || /not found/i.test(e.message || "")) { cache.symbols = []; drawRows(); }
      else toastErr(e);
    }
  } finally {
    cache.loading = false;
  }
}

async function poll(jid) {
  for (let i = 0; i < 900; i++) {
    if (!P || !P.alive || cache.jobId !== jid) return;
    let s;
    try { s = await api(`/api/scan/${jid}?since=${cache.version}`); } catch { return; }
    if (cache.jobId !== jid) return;
    if (s.results) { for (const r of s.results) cache.rows.set(r.key, r); cache.version = s.version; }
    if (P && P.alive) { drawRows(); meta(s); }
    if (s.status !== "running" && s.status !== "queued") return;
    await new Promise((res) => setTimeout(res, i < 5 ? 600 : 1500));
  }
}

function subscribe() {
  wsSend({ action: "panel", symbols: cache.symbols.map((s) => s.key), tf: cache.tf, board: cache.jobId });
}

function meta(s) {
  const m = $("#wl-meta", P.el);
  if (!m) return;
  const n = cache.symbols.length;
  if (s && (s.status === "running" || s.status === "queued")) m.textContent = `updating ${s.done}/${s.total}…`;
  else m.textContent = `${n} stock${n === 1 ? "" : "s"}`;
}

function drawEmpty() {
  $("#wl-body", P.el).innerHTML = `<div class="empty small">No watchlists yet.<br>
    <a href="#/lists">Import a watchlist</a> (CSV, TradingView export, NIFTY indices) and it appears here.</div>`;
  meta(null);
}

function sigCell(r) {
  const s = r.tfs && r.tfs[cache.tf];
  if (!s) return `<span class="muted">·</span>`;
  if (s.empty) return `<span class="muted small">no data</span>`;
  const v = s.conf || {};
  const t = v.trend;
  const arrow = t === 1 ? `<span class="tr up" title="Trend up">▲</span>` : t === -1 ? `<span class="tr down" title="Trend down">▼</span>`
    : t === 0 ? `<span class="tr range" title="Range">◆</span>` : `<span class="tr">–</span>`;
  const last = v.last;
  const sig = last ? `<span class="sg ${last.type}">${last.type}</span><span class="ago">${last.ago}</span>` : "";
  const stTitle = v.state === 1 ? "In Entry" : v.state === -1 ? "In Exit" : "Flat";
  return `<span title="${stTitle}${last ? ` · last ${last.type} ${last.ago} bars ago` : ""}">${arrow}${sig}</span>`;
}

function calmarCell(r) {
  const b = r.bt;
  if (!b) return `<span class="num muted">·</span>`;
  if (b.calmar === null || b.calmar === undefined) {
    const why = b.cagr === null || b.cagr === undefined ? `Not enough ${b.tf} history for a Calmar ratio` : "No drawdown, so the ratio is undefined";
    return `<span class="num muted" title="${esc(why)}">–</span>`;
  }
  const tip = `${b.tf} · ${b.mode === "longshort" ? "Long + Short" : "Long only"} · ${fmtNum(b.years, 1)} years: CAGR ${fmtPct(b.cagr)} ÷ max drawdown ${fmtNum(Math.abs(b.max_dd))}% · net ${fmtPct(b.total_ret)} · ${b.trades} trades`;
  return `<span class="num mono ${pctClass(b.calmar)}" title="${esc(tip)}">${fmtNum(b.calmar, 2)}</span>`;
}

// Remove a stock from the watchlist on screen (Undo puts it back where it was).
async function removeSymbol(key) {
  const lid = currentSrc();
  if (!key || !lid || lid === SCAN_SRC) return;
  const before = cache.symbols.map((s) => s.key);
  const item = cache.symbols.find((s) => s.key === key);
  try {
    await api(`/api/lists/${encodeURIComponent(lid)}`, { method: "PUT", body: { remove: [key] } });
  } catch (e) { toastErr(e); return; }
  cache.symbols = cache.symbols.filter((s) => s.key !== key);
  subscribe();
  drawRows();
  bus.dispatchEvent(new CustomEvent("lists-changed", { detail: { id: lid, panel: true } }));
  const name = (P.lists || []).find((l) => l.id === lid)?.name || "the watchlist";
  toast(`<b>Removed ${esc(item ? item.symbol : key)}</b>from ${esc(name)} · click here to undo`, "ok", 6000, async () => {
    try {
      await api(`/api/lists/${encodeURIComponent(lid)}`, { method: "PUT", body: { keys: before } });
      if (P && P.alive && currentSrc() === lid && item) {
        const order = new Map(before.map((k, i) => [k, i]));
        cache.symbols = [...cache.symbols.filter((s) => s.key !== key), item].sort((a, b) => (order.get(a.key) ?? 1e9) - (order.get(b.key) ?? 1e9));
        subscribe();
        drawRows();
      }
      bus.dispatchEvent(new CustomEvent("lists-changed", { detail: { id: lid, panel: true } }));
    } catch (e) { toastErr(e); }
  });
}

function sortKey(r, k) {
  if (k === "symbol") return r.symbol;
  if (k === "ltp") return r.ltp ?? -Infinity;
  if (k === "chg") return r.chg_pct ?? -Infinity;
  if (k === "calmar") return r.bt && r.bt.calmar != null ? r.bt.calmar : -Infinity;
  if (k === "sig") {
    const v = (r.tfs && r.tfs[cache.tf] && r.tfs[cache.tf].conf) || {};
    // trend first, then freshest signal
    return (v.trend ?? -2) * 1000 - Math.min(999, v.last ? v.last.ago : 999);
  }
  return 0;
}

function visibleRows() {
  const f = (P.filter || "").trim().toUpperCase();
  let list = cache.symbols.map((s, i) => ({ ...s, ...(cache.rows.get(s.key) || {}), _i: i }));
  if (f) list = list.filter((r) => r.symbol.includes(f) || (r.name || "").toUpperCase().includes(f));
  const p = panelPrefs();
  if (p.sort !== "list") {
    list.sort((a, b) => {
      const x = sortKey(a, p.sort), y = sortKey(b, p.sort);
      return (x < y ? -1 : x > y ? 1 : a._i - b._i) * (x === y ? 1 : p.dir);
    });
  }
  return list;
}

function drawRows(restoreScroll) {
  if (!P || !P.alive) return;
  const body = $("#wl-body", P.el);
  if (!body) return;
  const p = panelPrefs();
  P.el.querySelectorAll(".wl-cols [data-s]").forEach((h) => {
    h.classList.toggle("on", h.dataset.s === p.sort);
    h.dataset.arr = h.dataset.s === p.sort ? (p.dir === 1 ? "▲" : "▼") : "";
  });
  if (!cache.symbols.length) {
    if (currentSrc() === SCAN_SRC) {
      body.innerHTML = `<div class="empty small">No scan results yet.<br><a href="#/scanner">Run a scan</a> and its matches appear here.</div>`;
      meta(null);
    } else if (!(P.lists || []).length) drawEmpty();
    else body.innerHTML = `<div class="empty small">This watchlist is empty.</div>`;
    return;
  }
  const cur = (P.symbol || "").toUpperCase();
  const list = visibleRows();
  const prevTop = body.scrollTop;
  const canRemove = currentSrc() !== SCAN_SRC;
  body.innerHTML = list.length ? list.map((r) => `
    <div class="wl-row${r.symbol === cur ? " cur" : ""}" data-sym="${esc(r.symbol)}" data-key="${esc(r.key)}" title="${esc(r.name || "")}">
      <span class="s">${esc(r.symbol)}</span>
      <span class="num mono" data-f="ltp">${r.ltp != null ? fmtNum(r.ltp) : "–"}</span>
      <span class="num mono ${pctClass(r.chg_pct)}" data-f="chg">${r.chg_pct != null ? fmtPct(r.chg_pct) : "–"}</span>
      ${calmarCell(r)}
      <span class="g">${sigCell(r)}</span>
      ${canRemove ? `<button class="wl-x" title="Remove ${esc(r.symbol)} from this watchlist">×</button>` : ""}
    </div>`).join("") : `<div class="empty small">No match for “${esc(P.filter)}”.</div>`;
  if (restoreScroll) {
    body.scrollTop = cache.scroll;
    const c = body.querySelector(".wl-row.cur");
    if (c && (c.offsetTop < body.scrollTop || c.offsetTop + c.offsetHeight > body.scrollTop + body.clientHeight)) {
      body.scrollTop = c.offsetTop - body.clientHeight / 2;
    }
  } else body.scrollTop = prevTop;
  if (!cache.loading) meta(null);
}

function onTick(data) {
  if (!P || !P.alive || !cache.symbols.length) return;
  const body = $("#wl-body", P.el);
  for (const [key, tk] of Object.entries(data)) {
    const r = cache.rows.get(key);
    if (!r) continue;
    const old = r.ltp;
    r.ltp = tk.ltp;
    if (r.prev_close) r.chg_pct = Math.round((tk.ltp - r.prev_close) / r.prev_close * 10000) / 100;
    const el = body && body.querySelector(`.wl-row[data-key="${CSS.escape(key)}"]`);
    if (!el) continue;
    el.querySelector('[data-f="ltp"]').textContent = fmtNum(r.ltp);
    const c = el.querySelector('[data-f="chg"]');
    c.textContent = r.chg_pct != null ? fmtPct(r.chg_pct) : "–";
    c.className = `num mono ${pctClass(r.chg_pct)}`;
    if (old != null && old !== tk.ltp) {
      el.classList.remove("tick-up", "tick-dn");
      void el.offsetWidth;
      el.classList.add(tk.ltp > old ? "tick-up" : "tick-dn");
    }
  }
}
