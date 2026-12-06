// Alerts page: recent alert log, quick toggles and test buttons.
import { api, $, esc, fmtTime, toast, toastErr } from "./util.js";
import { bus } from "./app.js";

let cleanup = [];
export function unmount() { cleanup.forEach((f) => f()); cleanup = []; }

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
        <label class="check"><input type="checkbox" id="a-browser" ${a.browser ? "checked" : ""}> Browser notifications</label>
        <div class="hint">Permission: <b id="a-perm">${perm}</b> <button class="btn sm" id="a-perm-btn">Allow notifications</button></div>
        <label class="check"><input type="checkbox" id="a-sound" ${a.sound ? "checked" : ""}> Sound</label>
        <label class="check"><input type="checkbox" id="a-telegram" ${a.telegram ? "checked" : ""}> Telegram ${a.telegram_token_set ? "" : '<span class="muted small">(set the bot token in Settings)</span>'}</label>
        <div style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="a-test">Send test alert</button><button class="btn" id="a-tg">Test Telegram</button>
          <a class="btn" href="#/settings">More settings</a></div>
        <div class="hint" style="margin-top:12px">Timeframes: <b>${a.timeframes.join(", ") || "none"}</b> · Signals: <b>${a.types.join(", ") || "none"}</b></div>
      </div>
    </div>
    <div class="card">
      <div class="hd"><h3>Recent alerts</h3><span class="muted small" id="a-tgerr"></span></div>
      <div class="tbl-wrap" id="a-log" style="max-height:calc(100vh - 160px)"></div>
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
  await drawLog();
  const onAlert = () => drawLog();
  bus.addEventListener("alert", onAlert);
  cleanup.push(() => bus.removeEventListener("alert", onAlert));
}

async function drawLog() {
  const d = await api("/api/alerts");
  const el = $("#a-log");
  if (!el) return;
  $("#a-tgerr").textContent = d.telegram_error || "";
  el.innerHTML = d.alerts.length ? `<table class="tbl"><thead><tr><th>Received</th><th>Symbol</th><th>TF</th><th>Signal</th><th class="num">Price</th><th>Bar (IST)</th></tr></thead><tbody>
    ${d.alerts.map((a) => `<tr class="click" onclick="${a.symbol === "TEST" ? "" : `location.hash='#/chart/${encodeURIComponent(a.symbol)}?tf=${a.tf}'`}">
      <td class="mono small">${fmtTime(a.at)}</td><td class="sym">${esc(a.symbol)}</td><td>${esc(a.tf)}</td>
      <td><span class="sg ${esc(a.type)}">${esc(a.type)}</span>${a.test ? ' <span class="muted small">test</span>' : ""}</td>
      <td class="num mono">${a.price}</td><td class="mono small">${esc(a.bar_time || "")}</td></tr>`).join("")}</tbody></table>`
    : `<div class="empty">No alerts yet.</div>`;
}
