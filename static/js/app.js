// App shell: router, global search, status pills, WebSocket, alert notifications.
import { api, $, $$, esc, toast, debounce, fmtTime } from "./util.js";
import * as scanner from "./scanner.js";
import * as chart from "./chart.js";
import * as lists from "./lists.js";
import * as alerts from "./alerts.js";
import * as settingsPage from "./settings.js";

export const bus = new EventTarget();
export const state = { status: null };
const pages = { scanner, chart, lists, alerts, settings: settingsPage };
let current = null;

// ------------------------------------------------------------------ router
export function go(hash) { location.hash = hash; }

function parseHash() {
  const h = location.hash.replace(/^#\/?/, "");
  const [path, qs] = h.split("?");
  const parts = path.split("/").filter(Boolean);
  const params = Object.fromEntries(new URLSearchParams(qs || ""));
  return { page: parts[0] || "scanner", arg: parts[1] ? decodeURIComponent(parts[1]) : null, params };
}

async function route() {
  const { page, arg, params } = parseHash();
  const mod = pages[page] || scanner;
  if (current && current.unmount) current.unmount();
  current = mod;
  $$("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.r === page));
  const view = $("#view");
  view.innerHTML = "";
  try {
    await mod.render(view, arg, params);
  } catch (e) {
    view.innerHTML = `<div class="card empty">${esc(e.message)}</div>`;
  }
}
window.addEventListener("hashchange", route);

// ------------------------------------------------------------------ websocket
let ws = null;
let wsBackoff = 1000;
const wsState = { watch: [], job: null, panel: null };
export function wsSend(msg) {
  if (msg.action === "watch") wsState.watch = msg.symbols;
  if (msg.action === "scan") wsState.job = msg.job;
  if (msg.action === "panel") wsState.panel = msg;
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}
function connectWs() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.onopen = () => {
    wsBackoff = 1000;
    ws.send(JSON.stringify({ action: "watch", symbols: wsState.watch }));
    if (wsState.job) ws.send(JSON.stringify({ action: "scan", job: wsState.job }));
    if (wsState.panel) ws.send(JSON.stringify(wsState.panel));
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === "alert") onAlert(m);
    bus.dispatchEvent(new CustomEvent(m.type, { detail: m }));
  };
  ws.onclose = () => { setTimeout(connectWs, wsBackoff); wsBackoff = Math.min(15000, wsBackoff * 2); };
}

// ------------------------------------------------------------------ alerts
let audioCtx = null;
function beep(up) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const tones = up ? [660, 880] : [660, 440];
    tones.forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = f;
      o.connect(g); g.connect(audioCtx.destination);
      const t = audioCtx.currentTime + i * 0.16;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
      o.start(t); o.stop(t + 0.15);
    });
  } catch { /* ignore */ }
}
function onAlert(m) {
  const a = m.alert;
  const price = a.kind === "price";
  const up = price ? a.up : a.type === "Entry" || a.type === "LB";
  const title = price ? `🔔 ${a.symbol} · ${a.desc}` : `${a.type.toUpperCase()}${a.test ? " (test)" : ""} · ${a.symbol} · ${a.tf}`;
  const body = price ? `Price ${a.price} · ${a.bar_time} IST${a.note ? " · " + a.note : ""}` : `Price ${a.price} · bar ${a.bar_time} IST`;
  const href = `#/chart/${encodeURIComponent(a.symbol)}${a.tf ? "?tf=" + a.tf : ""}`;
  toast(`<b>${esc(title)}</b>${esc(body)}`, "alert", price ? 30000 : 12000, () => a.symbol !== "TEST" && go(href));
  if (m.sound) beep(up);
  if (m.browser && "Notification" in window && Notification.permission === "granted") {
    const n = new Notification(title, { body, tag: `${a.symbol}-${a.tf}-${a.type}-${a.t}-${a.id || ""}` });
    n.onclick = () => { window.focus(); if (a.symbol !== "TEST") go(href); };
  }
}

// ------------------------------------------------------------------ status
async function refreshStatus() {
  try {
    const s = await api("/api/status");
    state.status = s;
    renderStatus(s);
    bus.dispatchEvent(new CustomEvent("appstatus", { detail: s }));
  } catch { /* server restarting */ }
}
function renderStatus(s) {
  const mode = $("#pill-mode");
  if (s.mode === "demo") {
    mode.className = "pill warn";
    mode.innerHTML = `<span class="dot"></span>DEMO data`;
  } else {
    const bad = s.token.ok === false;
    mode.className = "pill " + (bad ? "bad" : "ok");
    mode.innerHTML = `<span class="dot"></span>Upstox${bad ? " · token error" : ""}`;
  }
  const L = s.live;
  const live = $("#pill-live");
  if (!L.enabled) { live.className = "pill"; live.innerHTML = `<span class="dot"></span>Live off`; }
  else if (L.connected) { live.className = "pill ok"; live.innerHTML = `<span class="dot"></span>Live · ${L.ready}/${L.wanted} streaming`; }
  else { live.className = "pill " + (L.error ? "bad" : "warn"); live.innerHTML = `<span class="dot"></span>Live connecting…`; live.title = L.error || ""; }
  const mk = $("#pill-mkt");
  mk.className = "pill " + (s.market_open ? "ok" : "");
  mk.innerHTML = `<span class="dot"></span>${s.market_open ? "Market open" : "Market closed"} · ${s.clock_text.slice(11)}${s.simulated ? " (sim)" : ""}`;
  mk.title = s.simulated ? "Demo mode simulates an open market session" : "IST";

  const b = $("#banner");
  let html = "";
  if (s.mode === "demo") {
    html = `<div class="banner warn">You're viewing <b>synthetic demo data</b>. Add an Upstox token in <a href="#/settings">Settings</a> (the year-long analytics token is easiest) to scan real NSE data.</div>`;
  } else {
    const an = s.token.analytics || {};
    if (s.token.ok === false || s.token.likely_expired) {
      html = `<div class="banner err">Your Upstox ${an.set ? "tokens were" : "token"} ${s.token.ok === false ? "rejected" : "has probably expired (daily tokens expire ~3:30 AM IST)"}. <a href="#/settings">Paste a fresh token</a>, or use a year-long analytics token.</div>`;
    } else if (an.set && (an.rejected || an.expired)) {
      html = `<div class="banner warn">Your Upstox analytics token ${an.expired ? "has expired" : "was rejected"}, so the app is using your daily access token. <a href="#/settings">Generate a new analytics token</a>.</div>`;
    } else if (an.expiring) {
      html = `<div class="banner warn">Your Upstox analytics token expires on <b>${esc(an.expires_text)}</b> (${an.days_left} day${an.days_left === 1 ? "" : "s"} left). <a href="#/settings">Generate a new one</a> before then.</div>`;
    }
  }
  if (s.instruments.count === 0) html += `<div class="banner warn">Loading the NSE instrument list…</div>`;
  if (b.innerHTML !== html) b.innerHTML = html;
}

// ------------------------------------------------------------------ global search
function setupSearch() {
  const inp = $("#gsearch");
  const dd = $("#gsearch-dd");
  let items = [];
  let sel = 0;
  const draw = () => {
    dd.innerHTML = items.map((it, i) => `<div class="opt ${i === sel ? "sel" : ""}" data-i="${i}"><b>${esc(it.symbol)}</b><span class="muted small">${esc(it.name)}${it.series !== "EQ" ? " · " + esc(it.series) : ""}</span></div>`).join("")
      || `<div class="opt muted">No matches</div>`;
    dd.classList.remove("hidden");
  };
  const pick = (it) => {
    if (!it) return;
    inp.value = "";
    dd.classList.add("hidden");
    inp.blur();
    const { page, params } = parseHash();
    const tf = page === "chart" && params.tf ? params.tf : (localStorage.getItem("es-last-tf") || "15m");
    go(`#/chart/${encodeURIComponent(it.symbol)}?tf=${tf}`);
  };
  const search = debounce(async () => {
    const q = inp.value.trim();
    if (!q) { dd.classList.add("hidden"); return; }
    try { items = await api(`/api/search?q=${encodeURIComponent(q)}&limit=15`); sel = 0; draw(); } catch { /* */ }
  }, 120);
  inp.addEventListener("input", search);
  inp.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { sel = Math.min(items.length - 1, sel + 1); draw(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { sel = Math.max(0, sel - 1); draw(); e.preventDefault(); }
    else if (e.key === "Enter") pick(items[sel]);
    else if (e.key === "Escape") { dd.classList.add("hidden"); inp.blur(); }
  });
  dd.addEventListener("mousedown", (e) => { const o = e.target.closest(".opt[data-i]"); if (o) pick(items[+o.dataset.i]); });
  inp.addEventListener("blur", () => setTimeout(() => dd.classList.add("hidden"), 150));
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !/input|textarea|select/i.test(document.activeElement.tagName)) { e.preventDefault(); inp.focus(); }
  });
}

// ------------------------------------------------------------------ theme
function setupTheme() {
  $("#theme-btn").onclick = () => {
    const t = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = t;
    localStorage.setItem("es-theme", t);
    bus.dispatchEvent(new Event("theme"));
  };
}

setupSearch();
setupTheme();
connectWs();
refreshStatus();
setInterval(refreshStatus, 4000);
bus.addEventListener("refresh-status", refreshStatus);   // e.g. right after a token is saved
bus.addEventListener("status", (e) => { if (state.status) { state.status.live = e.detail.status; renderStatus(state.status); } });
route();

export { fmtTime };
