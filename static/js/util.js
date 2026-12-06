// Shared helpers: API calls, formatting, toasts, small DOM utilities.
export const IST = 19800;

export async function api(path, opts = {}) {
  const o = { headers: {}, ...opts };
  if (o.body && typeof o.body !== "string" && !(o.body instanceof FormData)) {
    o.body = JSON.stringify(o.body);
    o.headers["content-type"] = "application/json";
  }
  const r = await fetch(path, o);
  let data = null;
  try { data = await r.json(); } catch { data = null; }
  if (!r.ok) {
    const msg = (data && (data.error || data.detail)) || `HTTP ${r.status}`;
    const err = new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
    err.status = r.status;
    err.tokenError = data && data.token_error;
    throw err;
  }
  return data;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function fmtNum(v, d = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return "–";
  return Number(v).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });
}
export function fmtVol(v) {
  if (v === null || v === undefined) return "–";
  v = Number(v);
  if (v >= 1e7) return (v / 1e7).toFixed(2) + " Cr";
  if (v >= 1e5) return (v / 1e5).toFixed(2) + " L";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + " K";
  return String(Math.round(v));
}
export function fmtPct(v, d = 2) {
  if (v === null || v === undefined) return "–";
  return (v > 0 ? "+" : "") + Number(v).toFixed(d) + "%";
}
export function pctClass(v) { return v > 0 ? "up-t" : v < 0 ? "down-t" : ""; }

export function fmtTime(ts, withTime = true) {
  if (!ts) return "–";
  const d = new Date((ts + IST) * 1000);
  const p = (n) => String(n).padStart(2, "0");
  const date = `${p(d.getUTCDate())}-${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getUTCMonth()]}-${String(d.getUTCFullYear()).slice(2)}`;
  return withTime ? `${date} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` : date;
}
export const isIntraday = (tf) => /m$|h$/.test(tf);

export const TREND = { 1: ["up", "▲ Up"], [-1]: ["down", "▼ Down"], 0: ["range", "◆ Range"] };
export const STATE = { 1: "In Entry", [-1]: "In Exit", 0: "Flat" };

export function trendPill(t) {
  if (t === null || t === undefined) return `<span class="tp na">–</span>`;
  const [c, l] = TREND[t];
  return `<span class="tp ${c}">${l}</span>`;
}
export function sigLabel(last, forming) {
  if (!last) return `<span class="muted small">–</span>`;
  return `<span class="sg ${last.type}">${last.type}</span> <span class="muted small">${last.ago === 0 ? "now" : last.ago + " ago"}</span>${forming && last.ago === 0 ? '<span class="forming" title="Signal on the still-forming candle; it can disappear before the candle closes">forming</span>' : ""}`;
}

export function toast(html, cls = "", ms = 4500, onclick = null) {
  const el = document.createElement("div");
  el.className = "toast " + cls;
  el.innerHTML = html;
  if (onclick) el.onclick = () => { onclick(); el.remove(); };
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), ms);
  return el;
}
export const toastErr = (e) => toast(`<b>Error</b>${esc(e.message || e)}`, "err", 7000);

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function store(key, val) {
  if (val === undefined) {
    try { return JSON.parse(localStorage.getItem("es-" + key)); } catch { return null; }
  }
  localStorage.setItem("es-" + key, JSON.stringify(val));
}

export function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// Chart colour palettes: index 0 range, 1 up, 2 up-light, 3 down, 4 down-light (Pine script order)
export function chartPalette() {
  const pal = document.documentElement.dataset.palette;
  const dark = document.documentElement.dataset.theme === "dark";
  if (pal === "cvd") {
    return dark ? ["#d28e05", "#338ced", "#2668b4", "#e24d8b", "#a83a68"]
                : ["#f2a600", "#257de0", "#7fb3ee", "#e24d8b", "#f0a3c3"];
  }
  return ["#f57f17", "#006400", "#388e3c", "#8B0000", "#b71c1c"];
}
export function hexA(hex, a) {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
