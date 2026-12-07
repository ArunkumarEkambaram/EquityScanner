// Scanner page: filters, scan jobs with progress, table + MTF matrix, live row updates, auto-rescan.
import { api, $, $$, esc, fmtNum, fmtPct, fmtVol, pctClass, trendPill, sigLabel, STATE, TREND, toast, toastErr, store } from "./util.js";
import { bus, go, wsSend, state } from "./app.js";
import { openAddToList } from "./addtolist.js";
import { FUND, fmtCr, fundEnabled, listenFund, requestFund, stopFund } from "./fundamentals.js";

const TFS = ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "2h", "4h", "1D", "1W", "1M"];
const SIG = ["Entry", "Exit", "Close", "LB", "LS"];
const DEFAULTS = {
  universe: "all", symbols: "", timeframes: ["15m"], trend: "any", state: "any", ema: "any",
  signals: [], signal_within: 3, signal_scope: "primary", include_forming: false, mtf_align: "none",
  sma_dist_max: "", price_min: "", price_max: "", chg_min: "", chg_max: "", vol_basis: "today", vol_min: "",
  bt_mode: "long", calmar_min: "",
};

let S = null; // page state

export function unmount() {
  if (!S) return;
  S.alive = false;
  S.cleanup.forEach((f) => f());
  S = null;
}

function loadFilters() { return { ...DEFAULTS, ...(store("scan-filters") || {}) }; }

export async function render(view, arg, params) {
  S = { alive: true, cleanup: [], job: null, results: new Map(), sort: store("scan-sort") || { k: "sig", dir: 1 },
        mode: store("scan-view") || "table", limit: 300, flash: new Set(), polling: false,
        sel: new Set(), lastSel: null, shownKeys: [], fund: !!store("scan-fund"), fundReq: new Set() };
  const f = loadFilters();
  if (params.list) { f.universe = params.list; }
  let lists = [];
  try { lists = await api("/api/lists"); } catch { /* */ }
  const uni = state.status ? state.status.instruments.universe : "";

  view.innerHTML = `
  <div class="scanner">
    <aside class="card filters" id="filters">
      <div class="sect"><div class="st">Universe</div>
        <select id="f-universe" style="margin-top:8px">
          <option value="all">All NSE equities${uni ? ` (${uni})` : ""}</option>
          ${lists.map((l) => `<option value="${l.id}">${esc(l.name)} (${l.count})</option>`).join("")}
          <option value="symbols">Type / paste symbols…</option>
        </select>
        <textarea id="f-symbols" rows="3" placeholder="RELIANCE, TCS, NSE:INFY …" class="${f.universe === "symbols" ? "" : "hidden"}" style="margin-top:6px"></textarea>
        <div class="hint"><a href="#/lists">Upload or manage watchlists →</a></div>
      </div>

      <div class="sect"><div class="st">Timeframes</div>
        <div class="chips" id="f-tfs" style="margin-top:8px">${TFS.map((t) => `<span class="chip" data-tf="${t}">${t}</span>`).join("")}</div>
        <label class="fl">Primary timeframe <span class="muted">(trend/state/signal filters)</span></label>
        <select id="f-primary"></select>
        <div class="hint">Select several timeframes for the multi-timeframe matrix and alignment filter.</div>
      </div>

      <details class="sect" open><summary>Strategy conditions</summary>
        <label class="fl">Trend (price vs SMA channel)</label>
        <div class="seg full" data-f="trend"><button data-v="any">Any</button><button data-v="up">▲ Up</button><button data-v="down">▼ Down</button><button data-v="range">◆ Range</button></div>
        <label class="fl">Position state</label>
        <div class="seg full" data-f="state"><button data-v="any">Any</button><button data-v="long">In Entry</button><button data-v="short">In Exit</button><button data-v="flat">Flat</button></div>
        <label class="fl">EMA 10 vs EMA 20</label>
        <div class="seg full" data-f="ema"><button data-v="any">Any</button><button data-v="bull">10 &gt; 20</button><button data-v="bear">10 &lt; 20</button></div>
        <label class="fl">Max distance from SMA (±%)</label>
        <input type="number" id="f-sma_dist_max" step="0.1" placeholder="e.g. 2  (near the SMA)">
      </details>

      <details class="sect" open><summary>Fresh signals</summary>
        <div class="chips" id="f-signals" style="margin-top:8px">${SIG.map((s) => `<span class="chip" data-s="${s}">${s}</span>`).join("")}</div>
        <div class="row2">
          <div><label class="fl">Within last N bars</label><input type="number" id="f-signal_within" min="1"></div>
          <div><label class="fl">On</label><select id="f-signal_scope"><option value="primary">Primary TF</option><option value="any">Any selected TF</option><option value="all">All selected TFs</option></select></div>
        </div>
        <label class="check" style="margin-top:10px"><input type="checkbox" id="f-include_forming"> Include the still-forming candle</label>
        <div class="hint">Off = confirmed signals on closed candles only (no repainting).</div>
      </details>

      <details class="sect" open><summary>Multi-timeframe alignment</summary>
        <select id="f-mtf_align" style="margin-top:8px">
          <option value="none">No alignment required</option>
          <option value="trend_up">Trend ▲ Up on all selected TFs</option>
          <option value="trend_down">Trend ▼ Down on all selected TFs</option>
          <option value="long">In Entry on all selected TFs</option>
          <option value="short">In Exit on all selected TFs</option>
        </select>
      </details>

      <details class="sect" open><summary>Price &amp; volume</summary>
        <div class="row2">
          <div><label class="fl">Price min ₹</label><input type="number" id="f-price_min"></div>
          <div><label class="fl">Price max ₹</label><input type="number" id="f-price_max"></div>
          <div><label class="fl">Day change min %</label><input type="number" id="f-chg_min" step="0.1"></div>
          <div><label class="fl">Day change max %</label><input type="number" id="f-chg_max" step="0.1"></div>
        </div>
        <div class="row2">
          <div><label class="fl">Volume basis</label><select id="f-vol_basis"><option value="today">Today</option><option value="prev">Previous session</option><option value="avg20">20-day average</option></select></div>
          <div><label class="fl">Min volume</label><input type="number" id="f-vol_min" placeholder="e.g. 100000"></div>
        </div>
        <div class="hint">Price, change and today/previous volume are checked first from bulk quotes (500 stocks per request), so they make full-market scans much faster.</div>
      </details>

      <details class="sect" open><summary>Backtest (Calmar ratio)</summary>
        <div class="row2">
          <div><label class="fl">Strategy</label><select id="f-bt_mode"><option value="long">Long only</option><option value="longshort">Long + Short</option></select></div>
          <div><label class="fl">Min Calmar</label><input type="number" id="f-calmar_min" step="0.1" placeholder="e.g. 0.5"></div>
        </div>
        <div class="hint">The <b>Calmar</b> column runs the chart's backtest on the primary timeframe (CAGR ÷ max drawdown, fill at signal close, fee from Settings).
          It needs at least 3 months of history, so it's shown for <b>1D, 1W and 1M</b>. Intraday timeframes show –.</div>
      </details>

      <div class="actions">
        <button class="btn primary" id="scan-btn" style="flex:1">Scan</button>
        <button class="btn" id="reset-btn" title="Reset filters">Reset</button>
      </div>
    </aside>

    <section class="card">
      <div class="toolbar">
        <div class="seg" id="view-mode"><button data-v="table">Table</button><button data-v="matrix">MTF matrix</button></div>
        <div class="progress hidden" id="prog"><div></div></div>
        <span class="stat-line grow" id="stat">Set your filters and press <b>Scan</b>.</span>
        <label class="small muted">Auto-rescan
          <select id="auto" style="width:auto;padding:3px 6px">
            ${[0, 1, 3, 5, 10, 15, 30, 60].map((m) => `<option value="${m}">${m ? m + " min" : "Off"}</option>`).join("")}
          </select></label>
        <button class="btn sm hidden" id="stop-btn">Stop</button>
        <span class="small muted hidden" id="fund-stat"></span>
        <button class="btn sm toggle${fundEnabled(state.status) ? "" : " hidden"}" id="fund-btn" title="Add P/E, ROCE, debt/equity, market cap and promoter holding from Screener.in (fetched for the results only, 1 per second, kept for 7 days)">Fundamentals</button>
        <button class="btn sm" id="csv-btn" disabled>Export CSV</button>
        <button class="btn sm" id="save-btn" disabled>Save as watchlist</button>
      </div>
      <div class="sel-bar hidden" id="sel-bar">
        <span><b id="sel-n">0</b> selected</span>
        <button class="btn sm primary" id="sel-add">＋ Add to watchlist</button>
        <button class="btn sm" id="sel-clear">Clear</button>
        <span class="muted small grow">Tip: Shift-click a box to select a range.</span>
      </div>
      <div class="tbl-wrap" id="results" style="max-height:calc(100vh - 150px)"><div class="empty">No scan yet.</div></div>
    </section>
  </div>`;

  applyFilters(f);
  wireFilters();
  setupFund();
  $$("#view-mode button").forEach((b) => b.classList.toggle("on", b.dataset.v === S.mode));
  $("#view-mode").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    S.mode = b.dataset.v; store("scan-view", S.mode);
    $$("#view-mode button").forEach((x) => x.classList.toggle("on", x === b));
    drawResults();
  };
  $("#scan-btn").onclick = () => startScan();
  $("#reset-btn").onclick = () => { store("scan-filters", DEFAULTS); applyFilters({ ...DEFAULTS }); };
  $("#stop-btn").onclick = async () => { if (S.job) await api(`/api/scan/${S.job.id}/cancel`, { method: "POST" }); };
  $("#csv-btn").onclick = () => { if (S.job) location.href = `/api/scan/${S.job.id}/csv`; };
  $("#save-btn").onclick = async () => {
    const name = prompt("Watchlist name", `Scan ${new Date().toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}`);
    if (!name) return;
    try { await api(`/api/scan/${S.job.id}/save-list`, { method: "POST", body: { name } }); toast(`<b>Saved</b>${esc(name)} (${S.results.size} stocks)`, "ok"); }
    catch (e) { toastErr(e); }
  };
  $("#sel-clear").onclick = () => { S.sel.clear(); drawResults(); };
  $("#sel-add").onclick = (e) => openAddToList(e.currentTarget, selItems([...S.sel]));
  $("#results").addEventListener("pointerdown", () => { S.pressed = true; });
  const up = () => setTimeout(() => { if (S) S.pressed = false; }, 0);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
  S.cleanup.push(() => { window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); });
  $("#results").onclick = (e) => {
    if (handleSelect(e)) return;
    const th = e.target.closest("th.sortable");
    if (th) {
      const k = th.dataset.k;
      S.sort = { k, dir: S.sort.k === k ? -S.sort.dir : (DESC_FIRST.has(k) ? -1 : 1) };
      store("scan-sort", S.sort);
      drawResults();
      return;
    }
    const tr = e.target.closest("tr[data-sym]");
    if (tr) {
      const tf = e.target.closest("td[data-tf]");
      go(`#/chart/${encodeURIComponent(tr.dataset.sym)}?tf=${tf ? tf.dataset.tf : S.job.filters.timeframes[0]}`);
    }
    const more = e.target.closest("#more-btn");
    if (more) { S.limit += 500; drawResults(); }
  };

  // auto rescan
  const auto = $("#auto");
  auto.value = String(store("scan-auto") || 0);
  auto.onchange = () => { store("scan-auto", +auto.value); armAuto(); };
  armAuto();

  // live row updates
  const onRows = (e) => {
    if (!S.job || e.detail.job !== S.job.id) return;
    for (const r of e.detail.rows) { S.results.set(r.key, r); S.flash.add(r.key); }
    scheduleDraw();
  };
  bus.addEventListener("rows", onRows);
  S.cleanup.push(() => bus.removeEventListener("rows", onRows));

  // resume the current/last scan
  try {
    const cur = await api("/api/scan/current");
    if (cur && cur.id) attach(cur);
  } catch { /* */ }
  if (params.run) startScan();
}

// ------------------------------------------------------------------ fundamentals (Screener.in)
const FCOLS = [["f_mcap", "Mkt cap", "mcap"], ["f_pe", "P/E", "pe"], ["f_roce", "ROCE", "roce"], ["f_de", "D/E", "de"], ["f_prom", "Promoter", "promoter"]];
const DESC_FIRST = new Set(["calmar", "f_mcap", "f_roce", "f_prom"]);   // first click = highest first

function setupFund() {
  listenFund();
  const btn = $("#fund-btn");
  btn.classList.toggle("on", S.fund);
  btn.onclick = () => {
    S.fund = !S.fund;
    S.fundStopped = false;
    store("scan-fund", S.fund);
    btn.classList.toggle("on", S.fund);
    if (!S.fund) { S.fundReq.clear(); stopFund().catch(() => {}); fundStat(); }
    drawResults();
  };
  const onFund = () => { if (S && S.fund) { fundStat(); scheduleDraw(); } };
  bus.addEventListener("fund", onFund);
  S.cleanup.push(() => bus.removeEventListener("fund", onFund));
}

// ask for fundamentals of every result we don't have yet (the server queues and paces them)
let fundTimer = null;
function queueFund(rows) {
  if (!S.fund || S.fundStopped || fundTimer) return;
  fundTimer = setTimeout(async () => {
    fundTimer = null;
    if (!S || !S.fund) return;
    const fresh = (sy) => { const e = FUND.get(sy); return e && e.data && Date.now() / 1000 - e.t < 6 * 86400; };
    const want = rows.map((r) => r.symbol).filter((sy) => !S.fundReq.has(sy) && !fresh(sy)).slice(0, 300);
    if (!want.length) return;
    want.forEach((sy) => S.fundReq.add(sy));
    try { await requestFund(want); } catch (e) { toastErr(e); }
    fundStat();
    scheduleDraw();
  }, 400);
}
function fundStat() {
  const el = $("#fund-stat");
  if (!el || !S) return;
  const wait = S.fundStopped ? 0 : [...S.fundReq].filter((sy) => !FUND.has(sy)).length;
  el.classList.toggle("hidden", !S.fund || !wait);
  el.innerHTML = wait ? `Fundamentals: ${wait} to fetch (~${Math.ceil(wait * 1.5)} s) · <a href="#" id="fund-stop">stop</a>` : "";
  const st = $("#fund-stop");
  if (st) st.onclick = (e) => { e.preventDefault(); stopFund().catch(() => {}); S.fundStopped = true; fundStat(); drawResults(); };
}
function fundTd(r, field) {
  const e = FUND.get(r.symbol);
  if (!e) {
    const busy = S.fundReq.has(r.symbol) && !S.fundStopped;
    return `<td class="num fpend"${busy ? ' title="Fetching from Screener.in…"' : ""}>${busy ? "…" : "–"}</td>`;
  }
  if (!e.data) return `<td class="num muted" title="${esc(e.error === "not_found" ? "Not on Screener.in" : e.error)}">–</td>`;
  const d = e.data, v = d[field];
  if (v === null || v === undefined) return `<td class="num muted">–</td>`;
  switch (field) {
    case "mcap": return `<td class="num">${fmtCr(v)}</td>`;
    case "roce": return `<td class="num ${v >= 15 ? "up-t" : v < 10 ? "down-t" : ""}">${fmtNum(v, 1)}%</td>`;
    case "de": return `<td class="num ${v <= 0.5 ? "up-t" : v > 1 ? "down-t" : ""}">${fmtNum(v, 2)}</td>`;
    case "promoter": return `<td class="num" title="Change over 1 year: ${fmtNum(d.promoter_chg, 2)}${d.pledged ? ` · ${fmtNum(d.pledged, 2)}% pledged` : ""}">${fmtNum(v, 1)}%${d.pledged ? ' <span class="down-t">P</span>' : ""}</td>`;
    default: return `<td class="num">${fmtNum(v, 1)}</td>`;
  }
}

// ------------------------------------------------------------------ filters <-> UI
function applyFilters(f) {
  $("#f-universe").value = [...$("#f-universe").options].some((o) => o.value === f.universe) ? f.universe : "all";
  $("#f-symbols").value = f.symbols || "";
  $("#f-symbols").classList.toggle("hidden", $("#f-universe").value !== "symbols");
  S.tfs = [...(f.timeframes || ["15m"])];
  drawTfs();
  $$(".seg[data-f]").forEach((seg) => $$("button", seg).forEach((b) => b.classList.toggle("on", b.dataset.v === f[seg.dataset.f])));
  $$("#f-signals .chip").forEach((c) => c.classList.toggle("on", (f.signals || []).includes(c.dataset.s)));
  for (const k of ["sma_dist_max", "signal_within", "signal_scope", "mtf_align", "price_min", "price_max", "chg_min", "chg_max", "vol_basis", "vol_min", "bt_mode", "calmar_min"]) {
    const el = $("#f-" + k);
    if (el) el.value = f[k] ?? "";
  }
  $("#f-include_forming").checked = !!f.include_forming;
}
function drawTfs() {
  $$("#f-tfs .chip").forEach((c) => {
    c.classList.toggle("on", S.tfs.includes(c.dataset.tf));
    c.classList.toggle("primary-tf", S.tfs[0] === c.dataset.tf);
    c.textContent = c.dataset.tf + (S.tfs[0] === c.dataset.tf && S.tfs.length > 1 ? " ★" : "");
  });
  const sel = $("#f-primary");
  sel.innerHTML = S.tfs.map((t) => `<option>${t}</option>`).join("");
  sel.value = S.tfs[0];
}
function readFilters() {
  const f = { timeframes: [...S.tfs] };
  f.universe = $("#f-universe").value;
  f.symbols = $("#f-symbols").value;
  $$(".seg[data-f]").forEach((seg) => { const on = $("button.on", seg); f[seg.dataset.f] = on ? on.dataset.v : "any"; });
  f.signals = $$("#f-signals .chip.on").map((c) => c.dataset.s);
  for (const k of ["sma_dist_max", "signal_within", "signal_scope", "mtf_align", "price_min", "price_max", "chg_min", "chg_max", "vol_basis", "vol_min", "bt_mode", "calmar_min"]) {
    f[k] = $("#f-" + k).value;
  }
  f.include_forming = $("#f-include_forming").checked;
  return f;
}
function wireFilters() {
  const save = () => store("scan-filters", readFilters());
  $("#filters").addEventListener("change", save);
  $("#filters").addEventListener("input", save);
  $("#f-universe").onchange = () => { $("#f-symbols").classList.toggle("hidden", $("#f-universe").value !== "symbols"); save(); };
  $("#f-tfs").onclick = (e) => {
    const c = e.target.closest(".chip"); if (!c) return;
    const t = c.dataset.tf;
    if (S.tfs.includes(t)) { if (S.tfs.length > 1) S.tfs = S.tfs.filter((x) => x !== t); }
    else { S.tfs.push(t); S.tfs.sort((a, b) => TFS.indexOf(a) - TFS.indexOf(b)); }
    // keep primary first
    const prim = $("#f-primary").value;
    if (S.tfs.includes(prim)) S.tfs = [prim, ...S.tfs.filter((x) => x !== prim)];
    drawTfs(); save();
  };
  $("#f-primary").onchange = () => {
    const p = $("#f-primary").value;
    S.tfs = [p, ...S.tfs.filter((x) => x !== p)];
    drawTfs(); save();
  };
  $$(".seg[data-f]").forEach((seg) => (seg.onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    $$("button", seg).forEach((x) => x.classList.toggle("on", x === b)); save();
  }));
  $("#f-signals").onclick = (e) => { const c = e.target.closest(".chip"); if (c) { c.classList.toggle("on"); save(); } };
}

// ------------------------------------------------------------------ scanning
async function startScan() {
  if (!S) return;
  const f = readFilters();
  store("scan-filters", f);
  if (f.universe === "symbols" && !f.symbols.trim()) { toast("Type some symbols first", "err"); return; }
  try {
    const job = await api("/api/scan", { method: "POST", body: f });
    S.results = new Map();
    S.fundStopped = false;
    S.limit = 300;
    S.sel.clear(); S.lastSel = null;
    attach(job);
  } catch (e) { toastErr(e); }
}

function attach(job) {
  S.job = job;
  S.version = -1;
  wsSend({ action: "scan", job: job.id });
  if (job.results) { S.results = new Map(job.results.map((r) => [r.key, r])); S.version = job.version; }
  progress(job);
  drawResults();
  if (job.status === "running" || job.status === "queued") poll();
}

async function poll() {
  if (!S || S.polling) return;
  S.polling = true;
  const c = S;
  try {
    while (c.alive && c.job) {
      const j = await api(`/api/scan/${c.job.id}?since=${c.version}`);
      if (!c.alive || j.id !== c.job.id) break;
      c.job = { ...c.job, ...j };
      if (j.results) {
        const prev = new Map(c.results);
        c.results = new Map(j.results.map((r) => [r.key, prev.get(r.key) && prev.get(r.key).updated > r.updated ? prev.get(r.key) : r]));
        c.version = j.version;
        scheduleDraw();
      }
      progress(j);
      if (j.status !== "running" && j.status !== "queued") break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (e) { toastErr(e); }
  c.polling = false;
}

function progress(j) {
  const running = j.status === "running" || j.status === "queued";
  $("#prog").classList.toggle("hidden", !running);
  $("#stop-btn").classList.toggle("hidden", !running);
  $("#scan-btn").textContent = running ? "Restart scan" : "Scan";
  $("#csv-btn").disabled = !j.matches && !S.results.size;
  $("#save-btn").disabled = !j.matches && !S.results.size;
  const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
  $("#prog > div").style.width = pct + "%";
  const eta = j.eta ? ` · ~${j.eta > 90 ? Math.round(j.eta / 60) + " min" : Math.round(j.eta) + " s"} left` : "";
  const pre = j.prefiltered_out ? ` · ${j.prefiltered_out} skipped by price/volume` : "";
  const err = j.errors ? ` · <span class="down-t" title="${esc(j.last_error || "")}">${j.errors} errors</span>` : "";
  const tfs = (j.filters && j.filters.timeframes || []).join(", ");
  let txt;
  if (running) txt = `<b>${j.phase === "quotes" ? "Fetching quotes" : "Scanning"}</b> ${j.done}/${j.total} (${pct}%) · <b>${j.matches}</b> matches${pre}${eta}${err}`;
  else if (j.status === "error") txt = `<span class="down-t"><b>Scan failed:</b> ${esc(j.last_error || "")}</span>`;
  else txt = `<b>${j.matches}</b> matches of ${j.total} · ${tfs} · ${j.status === "cancelled" ? "stopped" : "done"} in ${j.elapsed}s${pre}${err}`;
  if (!running && S.results.size && state.status && state.status.live.enabled) txt += ` · <span class="muted">matches stream live</span>`;
  $("#stat").innerHTML = txt;
}

function armAuto() {
  if (S.autoTimer) clearInterval(S.autoTimer);
  const m = +($("#auto").value || 0);
  if (!m) return;
  S.autoTimer = setInterval(() => {
    if (!S || !S.alive) return;
    if (S.job && (S.job.status === "running" || S.job.status === "queued")) return;
    startScan();
  }, m * 60000);
  S.cleanup.push(() => clearInterval(S.autoTimer));
}

// ------------------------------------------------------------------ results
let drawPending = false;
function scheduleDraw() {
  if (drawPending) return;
  drawPending = true;
  const run = () => {
    // never swap the table out from under a click in progress
    if (S && S.alive && S.pressed) { setTimeout(run, 150); return; }
    drawPending = false;
    if (S && S.alive) { drawResults(); if (S.job) progress(S.job); }
  };
  setTimeout(run, 600);
}

function view(s, f) { return f.include_forming ? s.live : s.conf; }

function sortVal(r, k, f) {
  const p = r.tfs[f.timeframes[0]];
  switch (k) {
    case "symbol": return r.symbol;
    case "ltp": return r.ltp ?? -1;
    case "chg": return r.chg_pct ?? -999;
    case "vol": return r.vol ?? -1;
    case "calmar": return r.bt && r.bt.calmar !== null && r.bt.calmar !== undefined ? r.bt.calmar : null;
    case "f_mcap": case "f_pe": case "f_roce": case "f_de": case "f_prom": {
      const e = FUND.get(r.symbol), fld = FCOLS.find((c) => c[0] === k)[2];
      const v = e && e.data ? e.data[fld] : null;
      return v === null || v === undefined ? null : v;
    }
    case "dist": return p && p.dist_sma !== undefined && p.dist_sma !== null ? Math.abs(p.dist_sma) : 1e9;
    default: {
      if (k.startsWith("sig")) {
        const tf = k.slice(4) || f.timeframes[0];
        const s = r.tfs[tf];
        const last = s && !s.empty ? view(s, f).last : null;
        return last ? last.ago : 1e9;
      }
      return 0;
    }
  }
}

function drawResults() {
  if (!S) return;
  const el = $("#results");
  if (!S.job) return;
  const f = S.job.filters;
  const rows = [...S.results.values()];
  if (!rows.length) {
    el.innerHTML = `<div class="empty">${S.job.status === "running" ? "Scanning… matches will appear here as they are found." : "No stocks match these filters."}</div>`;
    drawSelBar();
    return;
  }
  queueFund(rows);
  const { k, dir } = S.sort;
  rows.sort((a, b) => {
    const va = sortVal(a, k, f), vb = sortVal(b, k, f);
    if (va === null || vb === null) return (va === null) - (vb === null) || a.symbol.localeCompare(b.symbol);   // blanks last
    return (va < vb ? -1 : va > vb ? 1 : 0) * dir || a.symbol.localeCompare(b.symbol);
  });
  const shown = rows.slice(0, S.limit);
  const th = (key, label, cls = "", tip = "") => `<th class="sortable ${cls}" data-k="${key}"${tip ? ` title="${esc(tip)}"` : ""}>${label}${k === key ? `<span class="arr"> ${dir > 0 ? "▲" : "▼"}</span>` : ""}</th>`;
  const calmarTh = (f) => th("calmar", `Calmar (${f.timeframes[0]})`, "num",
    `Backtest of the ${f.bt_mode === "longshort" ? "Long + Short" : "Long only"} strategy on ${f.timeframes[0]}: CAGR ÷ max drawdown. Higher is better.`);
  const live = state.status && state.status.live;
  const flash = S.flash; S.flash = new Set();
  S.shownKeys = shown.map((r) => r.key);
  const nSel = S.shownKeys.filter((k) => S.sel.has(k)).length;
  const selTh = `<th class="selc"><input type="checkbox" id="sel-all" title="Select all shown" ${nSel && nSel === shown.length ? "checked" : ""}></th>`;
  let html;
  if (S.mode === "matrix") {
    html = `<table class="tbl matrix"><thead><tr>${selTh}${th("symbol", "Symbol")}${th("ltp", "LTP", "num")}${th("chg", "Chg%", "num")}${calmarTh(f)}
      ${f.timeframes.map((t) => th("sig_" + t, t)).join("")}</tr></thead><tbody>
      ${shown.map((r) => `<tr class="click ${r.match === false ? "stale" : ""} ${flash.has(r.key) ? "flash" : ""}${S.sel.has(r.key) ? " sel" : ""}" data-sym="${esc(r.symbol)}" data-key="${esc(r.key)}">
        ${selTd(r)}<td class="sym">${esc(r.symbol)}${addBtn(r)}</td><td class="num mono">${fmtNum(r.ltp)}</td><td class="num ${pctClass(r.chg_pct)}">${fmtPct(r.chg_pct)}</td>${calmarTd(r)}
        ${f.timeframes.map((t) => {
          const s = r.tfs[t];
          if (!s || s.empty) return `<td class="cell" data-tf="${t}">–</td>`;
          const v = view(s, f);
          const [c, l] = TREND[v.trend];
          const last = v.last ? `${v.last.type} ${v.last.ago}` : "";
          return `<td class="cell ${c}" data-tf="${t}" title="${t}: ${l}, ${STATE[v.state]}${v.last ? ", last " + v.last.type + " " + v.last.ago + " bars ago" : ""}">${l}<span class="s">${STATE[v.state]}${last ? " · " + last : ""}</span></td>`;
        }).join("")}</tr>`).join("")}</tbody></table>`;
  } else {
    const p = f.timeframes[0];
    html = `<table class="tbl"><thead><tr>${selTh}${th("symbol", "Symbol")}${th("ltp", "LTP", "num")}${th("chg", "Chg%", "num")}${th("vol", "Volume", "num")}
      ${f.timeframes.map((t) => th("sig_" + t, `${t}${t === p && f.timeframes.length > 1 ? " ★" : ""}`)).join("")}
      ${th("dist", `vs SMA (${p})`, "num")}${calmarTh(f)}${S.fund ? FCOLS.map(([key, label]) => th(key, label, "num", "From Screener.in")).join("") : ""}</tr></thead><tbody>
      ${shown.map((r) => {
        const ps = r.tfs[p];
        const isLive = live && live.connected && r.match !== undefined;
        return `<tr class="click ${r.match === false ? "stale" : ""} ${flash.has(r.key) ? "flash" : ""}${S.sel.has(r.key) ? " sel" : ""}" data-sym="${esc(r.symbol)}" data-key="${esc(r.key)}" title="${r.match === false ? "No longer matches the filters (live update)" : ""}">
          ${selTd(r)}<td class="sym">${esc(r.symbol)}${isLive ? '<span class="live-dot" title="Live"></span>' : ""}${addBtn(r)}<small>${esc(r.name || "")}</small></td>
          <td class="num mono">${fmtNum(r.ltp)}</td><td class="num ${pctClass(r.chg_pct)}">${fmtPct(r.chg_pct)}</td><td class="num">${fmtVol(r.vol)}</td>
          ${f.timeframes.map((t) => {
            const s = r.tfs[t];
            if (!s || s.empty) return `<td data-tf="${t}" class="muted">–</td>`;
            const v = view(s, f);
            const fl = !f.include_forming && s.forming && s.live.last && s.live.last.ago === 0 && (!v.last || v.last.ago !== 0 || v.last.type !== s.live.last.type)
              ? ` <span class="forming" title="${s.live.last.type} on the forming candle">${s.live.last.type}?</span>` : "";
            return `<td data-tf="${t}">${trendPill(v.trend)} <span class="small">${STATE[v.state]}</span><br>${sigLabel(v.last, f.include_forming && s.forming)}${fl}</td>`;
          }).join("")}
          <td class="num ${pctClass(ps && ps.dist_sma)}">${ps && !ps.empty ? fmtPct(ps.dist_sma) : "–"}</td>${calmarTd(r)}${S.fund ? FCOLS.map((c) => fundTd(r, c[2])).join("") : ""}</tr>`;
      }).join("")}</tbody></table>`;
  }
  if (rows.length > shown.length) html += `<div class="empty"><button class="btn" id="more-btn">Show more (${rows.length - shown.length} hidden)</button></div>`;
  el.innerHTML = html;
  const all = $("#sel-all");
  if (all) all.indeterminate = nSel > 0 && nSel < shown.length;
  drawSelBar();
}

function calmarTd(r) {
  const b = r.bt;
  if (!b) return `<td class="num muted">–</td>`;
  if (b.calmar === null || b.calmar === undefined) {
    const why = b.cagr === null || b.cagr === undefined
      ? `Only ${fmtNum(b.years * 12, 1)} months of ${b.tf} history; Calmar needs at least 3 months (use 1D, 1W or 1M).`
      : "No drawdown in this period, so the ratio is undefined.";
    return `<td class="num muted" title="${esc(why)}">–</td>`;
  }
  const tip = `${b.tf} · ${b.mode === "longshort" ? "Long + Short" : "Long only"} · ${fmtNum(b.years, 1)} years\n`
    + `CAGR ${fmtPct(b.cagr)} ÷ max drawdown ${fmtNum(Math.abs(b.max_dd))}%\nNet return ${fmtPct(b.total_ret)} · ${b.trades} trades`;
  return `<td class="num mono ${pctClass(b.calmar)}" title="${esc(tip)}">${fmtNum(b.calmar, 2)}</td>`;
}

// ------------------------------------------------------------------ selection → watchlists
const selTd = (r) => `<td class="selc"><input type="checkbox" data-sel="${esc(r.key)}" ${S.sel.has(r.key) ? "checked" : ""}></td>`;
const addBtn = (r) => `<button class="addbtn" data-add="${esc(r.key)}" title="Add ${esc(r.symbol)} to a watchlist">＋</button>`;

function selItems(keys) {
  return keys.map((k) => ({ key: k, symbol: (S.results.get(k) || {}).symbol || k }));
}

function drawSelBar() {
  // drop selections that are no longer in the results
  for (const k of S.sel) if (!S.results.has(k)) S.sel.delete(k);
  const bar = $("#sel-bar");
  if (!bar) return;
  bar.classList.toggle("hidden", S.sel.size === 0);
  $("#sel-n").textContent = S.sel.size;
}

function handleSelect(e) {
  const add = e.target.closest("button[data-add]");
  if (add) {
    // a selected row's ＋ acts on the whole selection, like a music player
    const k = add.dataset.add;
    openAddToList(add, selItems(S.sel.has(k) && S.sel.size > 1 ? [...S.sel] : [k]));
    return true;
  }
  if (e.target.id === "sel-all") {
    const on = e.target.checked;
    S.shownKeys.forEach((k) => (on ? S.sel.add(k) : S.sel.delete(k)));
    drawResults();
    return true;
  }
  const td = e.target.closest("td.selc, th.selc");
  if (!td) return false;
  const box = td.querySelector("input");
  if (!box || box.id === "sel-all") { if (box && e.target !== box) box.click(); return true; }
  const k = box.dataset.sel;
  const on = e.target === box ? box.checked : !S.sel.has(k);
  if (e.shiftKey && S.lastSel && S.lastSel !== k) {
    const a = S.shownKeys.indexOf(S.lastSel), b = S.shownKeys.indexOf(k);
    if (a >= 0 && b >= 0) S.shownKeys.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((x) => (on ? S.sel.add(x) : S.sel.delete(x)));
  }
  on ? S.sel.add(k) : S.sel.delete(k);
  S.lastSel = k;
  drawResults();
  return true;
}
