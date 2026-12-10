// Settings: Upstox token, strategy defaults, data/rate limits, live feed, alerts, display, cache.
import { api, $, $$, esc, fmtNum, toast, toastErr } from "./util.js";
import { bus } from "./app.js";

const TFS = ["1m", "3m", "5m", "10m", "15m", "30m", "1h", "2h", "4h", "1D", "1W", "1M"];
const SIG = ["Entry", "Exit", "Close", "LB", "LS"];
export function unmount() {}

export async function render(view) {
  const s = await api("/api/settings");
  const st = await api("/api/status");
  const cache = await api("/api/cache").catch(() => ({ size_mb: 0, series: [] }));
  const fst = await api("/api/fundamentals/status").catch(() => ({}));
  const lists = await api("/api/lists").catch(() => []);
  const CH = s.chart || { sma2: true, sma2_len: 400 };
  const P = s.strategy, R = s.rate_limits, L = s.live, A = s.alerts, H = s.history, FU = s.fundamentals || {};
  const chipset = (id, all, on) => `<div class="chips" id="${id}">${all.map((x) => `<span class="chip ${on.includes(x) ? "on" : ""}" data-v="${x}">${x}</span>`).join("")}</div>`;

  view.innerHTML = `
  <div class="settings">
    <div class="card">
      <div class="hd"><h3>Upstox connection</h3><span class="pill" id="s-conn-pill"></span></div>
      <div class="bd">
        <label class="fl">Data source</label>
        <div class="seg" id="s-mode"><button data-v="demo" class="${s.mode === "demo" ? "on" : ""}">Demo (synthetic)</button><button data-v="upstox" class="${s.mode === "upstox" ? "on" : ""}">Upstox (real NSE data)</button></div>
        <div id="s-tok-inuse" class="small" style="margin-top:8px"></div>

        <h4 class="tok-h">Analytics token <span class="tok-tag">recommended · valid 1 year</span></h4>
        <div id="s-an-status" class="small"></div>
        <textarea id="s-an" rows="2" placeholder="Paste your Upstox analytics token (eyJ…)"></textarea>
        <div style="display:flex;gap:8px;margin-top:8px">
          <button class="btn primary" id="s-an-save">Save &amp; verify</button>
          <button class="btn danger ${s.analytics_set ? "" : "hidden"}" id="s-an-clear">Remove</button></div>
        <div id="s-an-msg" class="small" style="margin-top:6px"></div>
        <div class="note" style="margin-top:10px"><b>No daily login.</b> A read-only token for market data (candles, quotes, live feed), which is all this app uses.
          <ol><li>Open <a href="https://account.upstox.com/developer/apps#analytics" target="_blank" rel="noopener">account.upstox.com/developer/apps → Analytics</a>.</li>
          <li>Click <b>Generate Token</b>, then <b>Confirm</b>, and copy the whole token.</li>
          <li>Paste it above. It lasts a year; the app reminds you two weeks before it expires.</li></ol>
          Upstox allows <b>one analytics token per account</b>: generating a new one cancels the old one. If another project also uses it,
          paste the <b>same token</b> in both instead of generating a second one.</div>

        <h4 class="tok-h">Daily access token <span class="muted small">(optional fallback)</span></h4>
        <div class="small muted" style="margin-bottom:6px">${s.token_set ? `Saved: <span class="mono">${esc(s.token_hint)}</span>. ` : ""}Used when there's no analytics token, or if Upstox rejects it.</div>
        <textarea id="s-token" rows="2" placeholder="Paste today's Upstox access token (eyJ…)"></textarea>
        <div style="display:flex;gap:8px;margin-top:8px"><button class="btn" id="s-token-save">Save &amp; verify</button>
          <button class="btn danger ${s.token_set ? "" : "hidden"}" id="s-token-clear">Remove</button></div>
        <div id="s-token-msg" class="small" style="margin-top:6px"></div>
        <div class="note" style="margin-top:10px">Generate it for your app at <a href="https://account.upstox.com/developer/apps" target="_blank" rel="noopener">account.upstox.com/developer/apps</a>. It expires every day around 3:30 AM IST.</div>

        <div style="display:flex;gap:8px;margin-top:14px;align-items:center"><button class="btn" id="s-token-test" ${s.token_set || s.analytics_set ? "" : "disabled"}>Test connection</button>
          <span id="s-test-msg" class="small"></span></div>
        <div class="note" style="margin-top:10px">Tokens are stored only on this PC, in <span class="mono">data/settings.json</span>.
          Upstox allows 50 requests/s, 500/min and 2,000 per 30 min. A first full-NSE intraday scan therefore takes a while; history is cached, so later scans are much faster.</div>
      </div>
    </div>

    <div class="card">
      <div class="hd"><h3>Strategy defaults</h3><span class="muted small">used by the scanner, alerts and charts</span></div>
      <div class="bd">
        <div class="row3">
          <div><label class="fl">EMA Fast 1</label><input type="number" id="p-ema_fast1" value="${P.ema_fast1}"></div>
          <div><label class="fl">EMA Fast 2</label><input type="number" id="p-ema_fast2" value="${P.ema_fast2}"></div>
          <div><label class="fl">SMA Length</label><input type="number" id="p-sma_len" value="${P.sma_len}"></div>
          <div><label class="fl">Range Length</label><input type="number" step="0.001" id="p-range_len" value="${P.range_len}"></div>
          <div><label class="fl">EMA Source</label><select id="p-src">${["close", "open", "high", "low", "hl2", "hlc3", "ohlc4"].map((x) => `<option ${x === P.src ? "selected" : ""}>${x}</option>`).join("")}</select></div>
          <div><label class="fl">SMA timeframe</label><select id="p-htf">${TFS.map((x) => `<option ${x === P.htf ? "selected" : ""}>${x}</option>`).join("")}</select></div>
        </div>
        <label class="check" style="margin-top:10px"><input type="checkbox" id="p-use_current_tf" ${P.use_current_tf ? "checked" : ""}> Use current time (compute the SMA on each scanned timeframe; otherwise use the SMA timeframe above)</label>
        <button class="btn primary" id="p-save" style="margin-top:10px">Save strategy</button>
      </div>
    </div>

    <div class="card">
      <div class="hd"><h3>Live feed</h3></div>
      <div class="bd">
        <label class="check"><input type="checkbox" id="l-enabled" ${L.enabled ? "checked" : ""}> Enable live streaming (WebSocket)</label>
        <div class="row2">
          <div><label class="fl">Feed mode</label><select id="l-mode"><option value="full" ${L.mode === "full" ? "selected" : ""}>Full: exact 1-min OHLC + volume (max 2,000)</option><option value="ltpc" ${L.mode === "ltpc" ? "selected" : ""}>LTPC: last price only (max 5,000)</option></select></div>
          <div><label class="fl">Max streamed stocks</label><input type="number" id="l-max" value="${L.max_instruments}"></div>
        </div>
        <label class="check" style="margin-top:10px"><input type="checkbox" id="l-hits" ${L.include_scan_hits ? "checked" : ""}> Stream the current scan's matches</label>
        <label class="fl">Watchlists streamed live</label>
        ${lists.length ? `<div class="chips" id="l-lists">${lists.map((l) => `<span class="chip ${L.stream_lists.includes(l.id) ? "on" : ""}" data-v="${l.id}">${esc(l.name)} (${l.count})</span>`).join("")}</div>`
          : '<div class="muted small">No watchlists yet.</div>'}
        <div class="row2"><div><label class="fl">Refresh live scan rows every (s)</label><input type="number" id="l-refresh" value="${L.row_refresh_sec}"></div></div>
        <div class="hint">Hybrid mode: streamed stocks update tick by tick. The rest of the market is refreshed by re-scanning (use Auto-rescan on the Scanner page).</div>
        <button class="btn primary" id="l-save" style="margin-top:10px">Save live settings</button>
      </div>
    </div>

    <div class="card">
      <div class="hd"><h3>Alerts</h3></div>
      <div class="bd">
        <label class="check"><input type="checkbox" id="a-browser" ${A.browser ? "checked" : ""}> Browser notifications</label>
        <label class="check"><input type="checkbox" id="a-sound" ${A.sound ? "checked" : ""}> Sound</label>
        <label class="check"><input type="checkbox" id="a-telegram" ${A.telegram ? "checked" : ""}> Telegram</label>
        <div class="row2">
          <div><label class="fl">Bot token ${A.telegram_token_set ? '<span class="muted">(saved)</span>' : ""}</label><input type="password" id="a-tg-token" placeholder="${A.telegram_token_set ? "••••••• (unchanged)" : "123456:ABC…"}"></div>
          <div><label class="fl">Chat ID</label><input type="text" id="a-tg-chat" value="${esc(A.telegram_chat_id || "")}" placeholder="e.g. 123456789"></div>
        </div>
        <div class="hint">Create a bot with @BotFather, send it a message, then get your chat id from @userinfobot.</div>
        <label class="fl">Alert timeframes</label>${chipset("a-tfs", TFS, A.timeframes)}
        <label class="fl">Signals</label>${chipset("a-types", SIG, A.types)}
        <div style="display:flex;gap:8px;margin-top:12px"><button class="btn primary" id="a-save">Save alerts</button><button class="btn" id="a-test">Test alert</button><button class="btn" id="a-tg">Test Telegram</button></div>
      </div>
    </div>

    <div class="card">
      <div class="hd"><h3>Data &amp; rate limits</h3></div>
      <div class="bd">
        <div class="row3">
          <div><label class="fl">Requests / second</label><input type="number" id="r-sec" value="${R.per_sec}"></div>
          <div><label class="fl">Requests / minute</label><input type="number" id="r-min" value="${R.per_min}"></div>
          <div><label class="fl">Requests / 30 min</label><input type="number" id="r-30" value="${R.per_30min}"></div>
          <div><label class="fl">Parallel requests</label><input type="number" id="r-conc" value="${s.concurrency}"></div>
          <div><label class="fl">1-min history (days)</label><input type="number" id="h-1m" value="${H.days_1m}" max="28"></div>
          <div><label class="fl">30-min history (days)</label><input type="number" id="h-30m" value="${H.days_30m}" max="85"></div>
        </div>
        <label class="fl">Series included in "All NSE equities"</label>${chipset("u-series", ["EQ", "BE", "BZ", "SM", "ST"], s.universe_series)}
        <div class="hint">EQ = regular equity. BE/BZ = trade-for-trade. SM/ST = SME platform. Keep the limits slightly below Upstox's (50/s, 500/min, 2,000/30 min).</div>
        <button class="btn primary" id="r-save" style="margin-top:10px">Save</button>
      </div>
    </div>

    <div class="card">
      <div class="hd"><h3>Fundamentals (Screener.in)</h3><span class="muted small">no login, no AI</span></div>
      <div class="bd">
        <label class="check"><input type="checkbox" id="fu-on" ${FU.enabled !== false ? "checked" : ""}> Show fundamentals (chart card and the scanner's <b>Fundamentals</b> button)</label>
        <div class="row3" style="margin-top:8px">
          <div><label class="fl">Keep fetched data for (days)</label><input type="number" id="fu-days" min="1" max="90" value="${FU.cache_days ?? 7}"></div>
        </div>
        <div class="hint">P/E, ROCE, ROE, debt/equity, market cap, growth and shareholding are read from Screener.in's public company pages:
          only for the stock you open on the chart or the scan results you ask for, one page per second, and kept on your PC in
          <code>data/fundamentals.json</code>. Screener.in allows personal, non-commercial use only.</div>
        <div class="kv" style="margin-top:10px"><div class="k">Stored</div><div id="fu-stat">${fst.cached ?? 0} companies${fst.pending ? ` · ${fst.pending} being fetched` : ""}</div></div>
        <div style="display:flex;gap:8px;margin-top:12px"><button class="btn primary" id="fu-save">Save</button><button class="btn danger" id="fu-clear">Clear fundamentals</button></div>
      </div>
    </div>

    <div class="card">
      <div class="hd"><h3>Display &amp; cache</h3></div>
      <div class="bd">
        <label class="fl">Chart colours</label>
        <div class="seg" id="d-pal"><button data-v="script">Script colours (TradingView)</button><button data-v="cvd">Colour-blind safe</button></div>
        <div class="hint">The script's dark green/dark red are hard to tell apart with red-green colour blindness; the alternative uses blue/magenta/amber.</div>
        <label class="fl" style="margin-top:14px">Extra SMA on the chart</label>
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <label class="check"><input type="checkbox" id="ch-sma2" ${CH.sma2 !== false ? "checked" : ""}> Show</label>
          <label class="small muted">Length <input type="number" min="1" id="ch-sma2-len" value="${CH.sma2_len || 400}" style="width:80px"></label>
          <button class="btn sm" id="ch-save">Save</button>
        </div>
        <div class="hint">A violet 2 px simple moving average of the close on the chart's timeframe. Drawn only: signals, scans, alerts and backtests don't use it.</div>
        <div class="kv" style="margin-top:14px">
          <div class="k">Cache size</div><div>${cache.size_mb} MB · ${cache.series.map((x) => `${x.mode}/${x.base}: ${x.count}`).join(", ") || "empty"}</div>
          <div class="k">Instruments</div><div>${st.instruments.count} NSE (${st.instruments.universe} in universe) · source ${esc(st.instruments.source)}${st.instruments.error ? ` · <span class="down-t">${esc(st.instruments.error)}</span>` : ""}</div>
          <div class="k">API requests</div><div>${st.requests}</div>
        </div>
        <div style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="c-reload">Reload instrument list</button><button class="btn danger" id="c-clear">Clear candle cache</button></div>
      </div>
    </div>
  </div>`;

  const post = async (patch, msg = "Saved") => {
    try { await api("/api/settings", { method: "POST", body: patch }); toast(msg, "ok", 2500); } catch (e) { toastErr(e); }
  };
  const chips = (id) => $$(`#${id} .chip.on`).map((c) => c.dataset.v);
  $$(".chips").forEach((c) => c.addEventListener("click", (e) => { const ch = e.target.closest(".chip"); if (ch) ch.classList.toggle("on"); }));

  $("#s-mode").onclick = async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    try {
      await api("/api/mode", { method: "POST", body: { mode: b.dataset.v } });
      $$("#s-mode button").forEach((x) => x.classList.toggle("on", x === b));
      toast(`Switched to ${b.dataset.v === "demo" ? "demo data" : "Upstox"}`, "ok");
      st.mode = b.dataset.v;
      tokenInfo((await api("/api/status")).token);
      bus.dispatchEvent(new Event("refresh-status"));
    } catch (err) { toastErr(err); }
  };
  // ---- tokens
  const tokenInfo = (t) => {
    if (!t) return;
    const pill = $("#s-conn-pill");
    pill.className = "pill " + (st.mode === "upstox" ? (t.ok === false ? "bad" : "ok") : "warn");
    pill.innerHTML = `<span class="dot"></span>${st.mode === "upstox" ? "Upstox" : "Demo"}`;
    const an = t.analytics || {};
    let h = "";
    if (an.set) {
      const when = `${an.approx ? "about " : ""}${esc(an.expires_text)}`;
      h = an.rejected ? `<span class="down-t">Saved, but Upstox rejected it. Generate a new one.</span>`
        : an.expired ? `<span class="down-t">Expired on ${when}. Generate a new one.</span>`
        : an.expiring ? `<span class="range-t">Saved · expires ${when} (${an.days_left} day${an.days_left === 1 ? "" : "s"} left). Generate a new one soon.</span>`
        : `<span class="up-t">Saved · valid until ${when} (${an.days_left} days left)</span>`;
    } else h = `<span class="muted">Not set</span>`;
    $("#s-an-status").innerHTML = h;
    const use = t.active === "analytics" ? "the analytics token" : t.active === "access" ? "the daily access token" : null;
    $("#s-tok-inuse").innerHTML = st.mode === "upstox" && use ? `Token in use: <b>${use}</b>` : "";
  };
  const okText = (r) => r.kind === "analytics"
    ? `✔ Analytics token works${r.nifty ? ` (NIFTY 50 at ${fmtNum(r.nifty)})` : ""}.`
    : `✔ Connected as <b>${esc((r.profile && (r.profile.user_name || r.profile.user_id)) || "")}</b>.`;
  const saveTok = async (kind, inputSel, msgSel) => {
    const token = $(inputSel).value.trim();
    if (!token) return toast("Paste the token first", "err");
    const m = $(msgSel);
    m.textContent = "Verifying…";
    try {
      const r = await api("/api/token", { method: "POST", body: { token, kind } });
      m.innerHTML = "";
      const out = r.kind === "analytics" ? $("#s-an-msg") : $("#s-token-msg");
      out.innerHTML = (r.ok ? `<span class="up-t">${okText(r)} Switched to Upstox data.</span>` : `<span class="down-t">${esc(r.error)}</span>`) +
        (r.note ? ` <span class="muted">${esc(r.note)}</span>` : "");
      $(inputSel).value = "";
      $$("#s-mode button").forEach((x) => x.classList.toggle("on", x.dataset.v === "upstox"));
      $(r.kind === "analytics" ? "#s-an-clear" : "#s-token-clear").classList.remove("hidden");
      $("#s-token-test").disabled = false;
      st.mode = "upstox";
      tokenInfo(r.token);
      bus.dispatchEvent(new Event("refresh-status"));
    } catch (e) { m.innerHTML = `<span class="down-t">${esc(e.message)}</span>`; }
  };
  $("#s-an-save").onclick = () => saveTok("analytics", "#s-an", "#s-an-msg");
  $("#s-token-save").onclick = () => saveTok("access", "#s-token", "#s-token-msg");
  const clearTok = async (kind) => {
    if (!confirm(`Remove the saved ${kind === "analytics" ? "analytics" : "daily access"} token from this PC?`)) return;
    const r = await api("/api/token/clear", { method: "POST", body: { kind } }).catch(toastErr);
    if (!r) return;
    $(kind === "analytics" ? "#s-an-clear" : "#s-token-clear").classList.add("hidden");
    $$("#s-mode button").forEach((x) => x.classList.toggle("on", x.dataset.v === r.mode));
    st.mode = r.mode;
    toast(r.mode === "demo" ? "Token removed. No token left, so the app is back on demo data." : "Token removed", "ok");
    tokenInfo(r.token);
    bus.dispatchEvent(new Event("refresh-status"));
  };
  $("#s-an-clear").onclick = () => clearTok("analytics");
  $("#s-token-clear").onclick = () => clearTok("access");
  $("#s-token-test").onclick = async () => {
    const m = $("#s-test-msg");
    m.textContent = "Testing…";
    const r = await api("/api/token/test", { method: "POST" }).catch(toastErr);
    if (r) { m.innerHTML = r.ok ? `<span class="up-t">${okText(r)}</span>` : `<span class="down-t">${esc(r.error)}</span>`; if (r.token) tokenInfo(r.token); }
    bus.dispatchEvent(new Event("refresh-status"));
  };
  tokenInfo(st.token);
  $("#p-save").onclick = () => post({ strategy: {
    ema_fast1: +$("#p-ema_fast1").value, ema_fast2: +$("#p-ema_fast2").value, sma_len: +$("#p-sma_len").value,
    range_len: +$("#p-range_len").value, src: $("#p-src").value, htf: $("#p-htf").value, use_current_tf: $("#p-use_current_tf").checked } }, "Strategy saved");
  $("#ch-save").onclick = () => post({ chart: {
    sma2: $("#ch-sma2").checked, sma2_len: Math.max(1, Math.round(+$("#ch-sma2-len").value) || 400) } }, "Chart overlay saved");
  $("#l-save").onclick = () => post({ live: {
    enabled: $("#l-enabled").checked, mode: $("#l-mode").value, max_instruments: +$("#l-max").value,
    include_scan_hits: $("#l-hits").checked, row_refresh_sec: +$("#l-refresh").value,
    stream_lists: $("#l-lists") ? chips("l-lists") : [] } }, "Live settings saved");
  $("#a-save").onclick = async () => {
    if ($("#a-browser").checked && "Notification" in window && Notification.permission !== "granted") await Notification.requestPermission();
    post({ alerts: { browser: $("#a-browser").checked, sound: $("#a-sound").checked, telegram: $("#a-telegram").checked,
      telegram_bot_token: $("#a-tg-token").value.trim(), telegram_chat_id: $("#a-tg-chat").value.trim(),
      timeframes: chips("a-tfs"), types: chips("a-types") } }, "Alert settings saved");
  };
  $("#a-test").onclick = () => api("/api/alerts/test", { method: "POST" }).catch(toastErr);
  $("#a-tg").onclick = async () => {
    const r = await api("/api/telegram/test", { method: "POST" }).catch(toastErr);
    if (r) toast(r.ok ? "Telegram message sent ✔" : esc(r.message), r.ok ? "ok" : "err");
  };
  $("#r-save").onclick = () => post({
    rate_limits: { per_sec: +$("#r-sec").value, per_min: +$("#r-min").value, per_30min: +$("#r-30").value },
    concurrency: +$("#r-conc").value, universe_series: chips("u-series"),
    history: { days_1m: Math.min(28, +$("#h-1m").value), days_30m: Math.min(85, +$("#h-30m").value) } });

  const pal = document.documentElement.dataset.palette;
  $$("#d-pal button").forEach((b) => b.classList.toggle("on", b.dataset.v === pal));
  $("#d-pal").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    document.documentElement.dataset.palette = b.dataset.v;
    localStorage.setItem("es-palette", b.dataset.v);
    $$("#d-pal button").forEach((x) => x.classList.toggle("on", x === b));
    bus.dispatchEvent(new Event("theme"));
  };
  $("#c-reload").onclick = async () => {
    const r = await api("/api/instruments/reload", { method: "POST" }).catch(toastErr);
    if (r) toast(`${r.count} instruments (${esc(r.source)})${r.error ? " · " + esc(r.error) : ""}`, r.error ? "err" : "ok");
  };
  $("#fu-save").onclick = () => post({ fundamentals: { enabled: $("#fu-on").checked, cache_days: Math.max(1, Math.min(90, +$("#fu-days").value || 7)) } });
  $("#fu-clear").onclick = async () => {
    if (!confirm("Delete all stored fundamentals? They will be fetched again from Screener.in when needed.")) return;
    const r = await api("/api/fundamentals/clear", { method: "POST" }).catch(toastErr);
    if (r) { $("#fu-stat").textContent = "0 companies"; toast("Fundamentals cleared", "ok"); }
  };
  $("#c-clear").onclick = async () => {
    if (!confirm("Delete all cached candles? They will be downloaded again.")) return;
    await api("/api/cache/clear", { method: "POST" }).catch(toastErr);
    toast("Cache cleared", "ok");
  };
}
