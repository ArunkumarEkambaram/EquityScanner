// Fundamentals from Screener.in (fetched by the server on demand, cached on the PC).
// Used by the chart page (card) and the scanner (columns).
import { api, $, esc, fmtNum, fmtPct, fmtTime, pctClass, toastErr } from "./util.js";
import { bus } from "./app.js";

// symbol -> {t, data} | {t, error}; shared across pages for this browser session
export const FUND = new Map();
// Registered on first use: app.js imports the pages that import this module, so `bus`
// does not exist yet while this module is first evaluated.
let listening = false;
export function listenFund() {
  if (listening) return;
  listening = true;
  bus.addEventListener("fund", (e) => FUND.set(e.detail.symbol, e.detail.entry));
}

export function fundEnabled(status) {
  return !(status && status.fundamentals && status.fundamentals.enabled === false);
}

// ₹ crore in Indian style: 9,64,076 Cr -> "₹9.64 L Cr", 5,230 -> "₹5,230 Cr"
export function fmtCr(v) {
  if (v === null || v === undefined) return "–";
  if (v >= 100000) return `₹${(v / 100000).toFixed(2)} L Cr`;
  return `₹${Math.round(v).toLocaleString("en-IN")} Cr`;
}

const val = (v, d = 1, suf = "") => (v === null || v === undefined ? "–" : fmtNum(v, d) + suf);
const good = (v, ok, bad, higherBetter = true) => {
  if (v === null || v === undefined) return "";
  if (higherBetter) return v >= ok ? "up-t" : v < bad ? "down-t" : "";
  return v <= ok ? "up-t" : v > bad ? "down-t" : "";
};

// --------------------------------------------------------------------------- chart card
export function mountFundCard(card, symbol, isAlive) {
  listenFund();
  const body = $("#fund", card), sub = $("#f-sub", card), link = $("#f-link", card);
  const show = (e, note) => {
    if (!isAlive()) return;
    if (!e || e.error) {
      const nf = e && e.error === "not_found";
      body.innerHTML = `<div class="empty">${nf ? `${esc(symbol)} isn't on Screener.in (some new listings, SME and ETF symbols aren't).` : `Couldn't load fundamentals: ${esc(e ? e.error : "unknown error")}`}</div>`;
      sub.textContent = "";
      return;
    }
    const d = e.data;
    link.href = d.url;
    link.classList.remove("hidden");
    sub.textContent = `${d.consolidated ? "Consolidated" : "Standalone"} · fetched ${fmtTime(e.t)}${note ? " · " + note : ""}`;
    body.innerHTML = fundHtml(d);
  };
  const load = async (refresh) => {
    body.classList.add("loading");
    try {
      const e = await api(`/api/fundamentals/${encodeURIComponent(symbol)}${refresh ? "?refresh=1" : ""}`);
      FUND.set(symbol.toUpperCase(), e);
      show(e, e.refresh_error ? "refresh failed, showing the last copy" : "");
    } catch (err) {
      if (!isAlive()) return;
      if (err.status === 403) { card.classList.add("hidden"); return; }
      show({ error: err.message });
    } finally {
      body.classList.remove("loading");
    }
  };
  $("#f-refresh", card).onclick = () => load(true).catch(toastErr);
  const cached = FUND.get(symbol.toUpperCase());
  if (cached && cached.data) show(cached);
  load(false);
}

function fundHtml(d) {
  const tile = (l, v, cls = "", tip = "") => `<div class="tile"${tip ? ` title="${esc(tip)}"` : ""}><div class="l">${l}</div><div class="v ${cls}">${v}</div></div>`;
  const g = d.growth || {};
  const fromHigh = d.price && d.high52 ? (d.price / d.high52 - 1) * 100 : null;
  const h = d.holding || {};
  const shp = ["promoters", "fiis", "diis", "government", "public"].filter((k) => h[k] && (h[k].now || h[k].chg_1y));
  const names = { promoters: "Promoters", fiis: "FIIs", diis: "DIIs", government: "Government", public: "Public" };
  const chg = (v) => (v === null || v === undefined ? "" : `<span class="${v > 0 ? "up-t" : v < 0 ? "down-t" : "muted"} small"> ${v > 0 ? "+" : ""}${fmtNum(v, 2)}</span>`);
  return `
    <div class="muted small" style="margin-bottom:8px">${esc(d.name)}${d.sectors && d.sectors.length ? " · " + d.sectors.map(esc).join(" › ") : ""}</div>
    <div class="tiles">
      ${tile("Market cap", fmtCr(d.mcap))}
      ${tile("P/E", val(d.pe), "", "Price ÷ earnings per share (trailing 12 months)")}
      ${tile("EPS", d.eps === null || d.eps === undefined ? "–" : "₹" + fmtNum(d.eps, 2), d.eps < 0 ? "down-t" : "", `Earnings per share, ${d.eps_ttm ? "trailing 12 months" : "latest financial year"}`)}
      ${tile("PEG ratio", val(d.peg, 2), good(d.peg, 1, 2, false), "P/E ÷ 3-year compounded profit growth. Below 1 is usually considered cheap for the growth; not shown when growth is zero or negative.")}
      ${tile("P/B", val(d.pb, 2), "", `Price ÷ book value (₹${val(d.book_value, 0)})`)}
      ${tile("ROCE", val(d.roce, 1, "%"), good(d.roce, 15, 10), "Return on capital employed. Above 15% is usually good.")}
      ${tile("ROCE prev yr", val(d.roce_prev, 1, "%"), good(d.roce_prev, 15, 10), d.roce_prev_year ? `ROCE in ${d.roce_prev_year}` : "Previous financial year's ROCE (Screener doesn't show ROCE for banks)")}
      ${tile("ROE", val(d.roe, 1, "%"), good(d.roe, 15, 10), "Return on equity. Above 15% is usually good.")}
      ${tile("Debt / equity", val(d.de, 2), good(d.de, 0.5, 1, false), "Borrowings ÷ (equity capital + reserves), latest balance sheet. Not meaningful for banks.")}
      ${tile("Dividend yield", val(d.div_yield, 2, "%"))}
      ${tile("Sales growth 3Y", g.sales ? fmtPct(g.sales["3 Years"], 0) : "–", g.sales ? good(g.sales["3 Years"], 12, 5) : "", g.sales ? `Compounded: 10Y ${val(g.sales["10 Years"], 0, "%")} · 5Y ${val(g.sales["5 Years"], 0, "%")} · TTM ${val(g.sales.TTM, 0, "%")}` : "")}
      ${tile("Profit growth", d.profit_yoy === null || d.profit_yoy === undefined ? "–" : fmtPct(d.profit_yoy, 1), pctClass(d.profit_yoy), `Net profit, ${d.profit_year || "latest year"} vs the year before${d.profit_g_ttm !== null && d.profit_g_ttm !== undefined ? ` · TTM ${val(d.profit_g_ttm, 0, "%")}` : ""}`)}
      ${tile("Profit growth 3Y", g.profit ? fmtPct(g.profit["3 Years"], 0) : "–", g.profit ? good(g.profit["3 Years"], 12, 5) : "", g.profit ? `Compounded: 10Y ${val(g.profit["10 Years"], 0, "%")} · 5Y ${val(g.profit["5 Years"], 0, "%")} · TTM ${val(g.profit.TTM, 0, "%")}` : "")}
      ${tile("Promoter holding", d.promoter === null || d.promoter === undefined ? "–" : val(d.promoter, 2, "%") + chg(d.promoter_chg), "", "Latest quarter; small number = change over the last 4 quarters")}
      ${tile("Pledged %", d.pledged ? val(d.pledged, 2, "%") : '<span class="muted small">None reported</span>', d.pledged > 10 ? "down-t" : "", "Share of promoter holding pledged. Screener.in's public pages only report it (in Cons) when promoters have pledged shares.")}
      ${tile("52W high / low", d.high52 ? `${fmtNum(d.high52, 0)} / ${fmtNum(d.low52, 0)}` : "–", "sm", fromHigh !== null ? `Screener price ₹${fmtNum(d.price, 0)} is ${fmtNum(Math.abs(fromHigh), 1)}% below the 52-week high` : "")}
    </div>
    <div class="fund-cols">
      ${shp.length ? `<div><div class="fl">Shareholding · ${esc(d.shp_quarter || "")} <span class="muted">(change over 1 year)</span></div>
        <table class="tbl compact"><tbody>${shp.map((k) => `<tr><td>${names[k]}</td><td class="num mono">${fmtNum(h[k].now, 2)}%</td><td class="num">${chg(h[k].chg_1y)}</td></tr>`).join("")}</tbody></table></div>` : ""}
      ${d.pros && d.pros.length ? `<div><div class="fl up-t">Pros</div><ul class="fund-list">${d.pros.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
      ${d.cons && d.cons.length ? `<div><div class="fl down-t">Cons</div><ul class="fund-list">${d.cons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : ""}
    </div>
    <div class="hint" style="margin-top:8px">Pros and cons are Screener.in's automated checks. Price in Screener's figures is from their last update, not live.</div>`;
}

// --------------------------------------------------------------------------- scanner
// Ask the server for these symbols: cached ones come back now, the rest are pushed over the
// WebSocket as they are fetched (one per second). Returns how many are still pending.
export async function requestFund(symbols) {
  listenFund();
  if (!symbols.length) return 0;
  const r = await api("/api/fundamentals", { method: "POST", body: { symbols } });
  for (const [s, e] of Object.entries(r.data || {})) FUND.set(s, e);
  return r.pending || 0;
}
export async function cachedFund(symbols) {
  if (!symbols.length) return;
  const r = await api("/api/fundamentals", { method: "POST", body: { symbols, cached_only: true } });
  for (const [s, e] of Object.entries(r.data || {})) FUND.set(s, e);
}
export const stopFund = () => api("/api/fundamentals/stop", { method: "POST" });
