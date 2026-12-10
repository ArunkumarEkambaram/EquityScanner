// Alerts page: price alerts, recent alert log, quick toggles and test buttons.
import { api, $, esc, fmtNum, fmtTime, toast, toastErr } from "./util.js";
import { bus } from "./app.js";
import { openPriceAlert, closePriceAlert, condText } from "./pricealert.js";

let cleanup = [];
export function unmount() { cleanup.forEach((f) => f()); cleanup = []; closePriceAlert(); }

export async function render(view) {
  const s = await api("/api/settings");
  const a = s.alerts;
  const perm = "Notification" in window ? Notification.permission : "unsupported";
  view.innerHTML = `
  <div class="page-grid">
    <div class="card">
      <div class="hd"><h3>Alert settings</h3></div>
      <div class="bd">
        <p class="small muted" style="margin-top:0">Alerts fire for <b>confirmed</b> signals the moment a candle of an alert timeframe closes,
          for every stock being streamed live (watchlists switched to <i>Live</i>, the current scan's matches, and the open chart).</p>
        <p class="small muted"><b>Price alerts</b> fire on live ticks the moment the price meets your condition (like TradingView).
          Their stocks are streamed automatically. They use the same browser / sound / Telegram settings below.</p>
        <label class="check"><input type="checkbox" id="a-browser" ${a.browser ? "checked" : ""}> Browser notifications</label>
        <div class="hint">Permission: <b id="a-perm">${perm}</b> <button class="btn sm" id="a-perm-btn">Allow notifications</button></div>
        <label class="check"><input type="checkbox" id="a-sound" ${a.sound ? "checked" : ""}> Sound</label>
        <label class="check"><input type="checkbox" id="a-telegram" ${a.telegram ? "checked" : ""}> Telegram ${a.telegram_token_set ? "" : '<span class="muted small">(set the bot token in Settings)</span>'}</label>
        <div style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="a-test">Send test alert</button><button class="btn" id="a-tg">Test Telegram</button>
          <a class="btn" href="#/settings">More settings</a></div>
        <div class="hint" style="margin-top:12px">Timeframes: <b>${a.timeframes.join(", ") || "none"}</b> · Signals: <b>${a.types.join(", ") || "none"}</b></div>
      </div>
    </div>
    <div style="display:flex;flex-direction:column;gap:14px;min-width:0">
    <div class="card">
      <div class="hd"><h3>Price alerts</h3><span class="muted small" id="pa-sub"></span>
        <span style="margin-left:auto;display:flex;gap:6px"><button class="btn sm" id="pa-clear">Delete triggered</button>
        <button class="btn sm primary" id="pa-new">＋ New price alert</button></span></div>
      <div class="tbl-wrap" id="pa-list" style="max-height:45vh"></div>
    </div>
    <div class="card">
      <div class="hd"><h3>Recent alerts</h3><span class="muted small" id="a-tgerr"></span></div>
      <div class="tbl-wrap" id="a-log" style="max-height:calc(100vh - 160px)"></div>
    </div>
    </div>
  </div>`;

  const save = async (patch) => { try { await api("/api/settings", { method: "POST", body: { alerts: patch } }); } catch (e) { toastErr(e); } };
  $("#a-browser").onchange = async (e) => {
    if (e.target.checked && "Notification" in window && Notification.permission !== "granted") {
      const p = await Notification.requestPermission();
      $("#a-perm").textContent = p;
    }
    save({ browser: e.target.checked });
  };
  $("#a-sound").onchange = (e) => save({ sound: e.target.checked });
  $("#a-telegram").onchange = (e) => save({ telegram: e.target.checked });
  $("#a-perm-btn").onclick = async () => { if ("Notification" in window) $("#a-perm").textContent = await Notification.requestPermission(); };
  $("#a-test").onclick = () => api("/api/alerts/test", { method: "POST" }).catch(toastErr);
  $("#a-tg").onclick = async () => {
    const r = await api("/api/telegram/test", { method: "POST" }).catch(toastErr);
    if (r) toast(r.ok ? "Telegram message sent ✔" : esc(r.message), r.ok ? "ok" : "err");
  };
  $("#pa-new").onclick = (e) => openPriceAlert(e.currentTarget, {});
  $("#pa-clear").onclick = () => api("/api/price-alerts/triggered", { method: "DELETE" }).catch(toastErr);
  $("#pa-list").onclick = async (e) => {
    const b = e.target.closest("button[data-act]");
    const tr = e.target.closest("tr[data-id]");
    if (!tr) return;
    const a = paItems.find((x) => x.id === tr.dataset.id);
    if (!a) return;
    if (!b) { location.hash = `#/chart/${encodeURIComponent(a.symbol)}`; return; }
    e.stopPropagation();
    const act = b.dataset.act;
    try {
      if (act === "edit") openPriceAlert(b, { alert: a });
      else if (act === "del") await api(`/api/price-alerts/${a.id}`, { method: "DELETE" });
      else await api(`/api/price-alerts/${a.id}`, { method: "PUT", body: { status: act === "pause" ? "paused" : "active" } });
    } catch (err) { toastErr(err); }
  };
  await Promise.all([drawLog(), drawPriceAlerts()]);
  const onAlert = () => drawLog();
  const onPa = () => drawPriceAlerts();
  bus.addEventListener("alert", onAlert);
  bus.addEventListener("price_alerts", onPa);
  cleanup.push(() => bus.removeEventListener("alert", onAlert), () => bus.removeEventListener("price_alerts", onPa));
}

let paItems = [];
async function drawPriceAlerts() {
  const d = await api("/api/price-alerts").catch(() => null);
  const el = $("#pa-list");
  if (!d || !el) return;
  const order = { active: 0, paused: 1, triggered: 2 };
  paItems = d.alerts.sort((x, y) => (order[x.status] - order[y.status]) || x.symbol.localeCompare(y.symbol) || x.price - y.price);
  const nAct = paItems.filter((a) => a.status === "active").length;
  $("#pa-sub").textContent = `${nAct} active${d.live ? "" : " · live feed is off, so alerts can't trigger"}`;
  el.innerHTML = paItems.length ? `<table class="tbl"><thead><tr><th>Symbol</th><th>Condition</th><th>Trigger</th><th>Status</th>
      <th>Message</th><th>Last triggered</th><th></th></tr></thead><tbody>
    ${paItems.map((a) => `<tr class="click" data-id="${esc(a.id)}">
      <td class="sym">${esc(a.symbol)}</td><td class="mono">${esc(condText(a))}</td>
      <td class="small">${a.trigger === "every" ? "Every time" : "Once"}</td>
      <td><span class="pa-st ${esc(a.status)}">${{ active: "● Active", paused: "Paused", triggered: "✔ Triggered" }[a.status] || esc(a.status)}</span></td>
      <td class="small">${esc(a.note || "")}</td>
      <td class="mono small">${a.fired_at ? `${fmtTime(a.fired_at)} @ ${fmtNum(a.fired_price)}${a.fired_count > 1 ? ` (×${a.fired_count})` : ""}` : "–"}</td>
      <td class="pa-acts"><button class="btn sm" data-act="edit" title="Edit">✎</button>
        ${a.status === "active" ? '<button class="btn sm" data-act="pause" title="Pause">❚❚</button>'
          : `<button class="btn sm" data-act="arm" title="${a.status === "triggered" ? "Re-arm" : "Resume"}">▶</button>`}
        <button class="btn sm" data-act="del" title="Delete">✕</button></td></tr>`).join("")}</tbody></table>`
    : `<div class="empty">No price alerts yet. Press <b>＋ New price alert</b>, or <b>🔔 Alert</b> on a chart.</div>`;
}

async function drawLog() {
  const d = await api("/api/alerts");
  const el = $("#a-log");
  if (!el) return;
  $("#a-tgerr").textContent = d.telegram_error || "";
  el.innerHTML = d.alerts.length ? `<table class="tbl"><thead><tr><th>Received</th><th>Symbol</th><th>TF</th><th>Signal</th><th class="num">Price</th><th>Bar (IST)</th></tr></thead><tbody>
    ${d.alerts.map((a) => `<tr class="click" onclick="${a.symbol === "TEST" ? "" : `location.hash='#/chart/${encodeURIComponent(a.symbol)}${a.tf ? "?tf=" + a.tf : ""}'`}">
      <td class="mono small">${fmtTime(a.at)}</td><td class="sym">${esc(a.symbol)}</td><td>${esc(a.tf || "–")}</td>
      <td>${a.kind === "price" ? `<span class="sg">🔔 ${esc(a.desc)}</span>${a.note ? ` <span class="muted small">${esc(a.note)}</span>` : ""}`
        : `<span class="sg ${esc(a.type)}">${esc(a.type)}</span>`}${a.test ? ' <span class="muted small">test</span>' : ""}</td>
      <td class="num mono">${a.price}</td><td class="mono small">${esc(a.bar_time || "")}</td></tr>`).join("")}</tbody></table>`
    : `<div class="empty">No alerts yet.</div>`;
}
