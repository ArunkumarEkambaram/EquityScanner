// TradingView-style drawing tools for the chart: trend line, ray, horizontal line / ray, rectangle,
// price range, long / short position and Fib retracement. Drawn with a Lightweight Charts series
// primitive; saved per symbol on the server (data/drawings.json) and shared across timeframes.
import { api, esc, fmtNum, store, toastErr, IST } from "./util.js";

const COLORS = ["#2962ff", "#089981", "#f23645", "#ff9800", "#9c27b0", "#787b86"];
const FIB = [[0, "#787b86"], [0.236, "#f23645"], [0.382, "#ff9800"], [0.5, "#4caf50"], [0.618, "#089981"], [0.786, "#00bcd4"], [1, "#787b86"]];
const UP = "#089981", DN = "#f23645";
const HIT = 6; // px

const ic = (body) => `<svg viewBox="0 0 28 28" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.3">${body}</svg>`;
const dot = (x, y) => `<circle cx="${x}" cy="${y}" r="2.2" fill="var(--surface)"/>`;
export const TOOLS = [
  { id: "cursor", title: "Cursor (Esc)", icon: ic(`<path d="M9 5v16l4.2-4.2 2.6 6 2.2-1-2.6-5.8H21z" stroke-linejoin="round"/>`) },
  { id: "trend", title: "Trend line (Alt+T)", n: 2, icon: ic(`<path d="M7.5 20.5l13-13"/>${dot(6, 22)}${dot(22, 6)}`) },
  { id: "range", title: "Price range", n: 2, icon: ic(`<path d="M8 7h11M10 21h11M14 20V9M12 11l2-2.5 2 2.5"/>${dot(21, 7)}${dot(8, 21)}`) },
  { id: "hline", title: "Horizontal line (Alt+H)", n: 1, icon: ic(`<path d="M3 14h9.5M15.5 14H25"/>${dot(14, 14)}`) },
  { id: "rect", title: "Rectangle (Alt+Shift+R)", n: 2, icon: ic(`<path d="M8.5 7h11M8.5 21h11M7 8.5v11M21 8.5v11"/>${dot(7, 7)}${dot(21, 7)}${dot(7, 21)}${dot(21, 21)}`) },
  { id: "ray", title: "Ray", n: 2, icon: ic(`<path d="M7.5 20.5l3-3M13.5 14.5L24 4"/>${dot(6, 22)}${dot(12, 16)}`) },
  { id: "hray", title: "Horizontal ray (Alt+J)", n: 1, icon: ic(`<path d="M9.5 14H25"/>${dot(7, 14)}`) },
  { id: "long", title: "Long position", n: 1, icon: ic(`<path d="M9.5 7H23M9 18h14M9.5 22H23"/>${dot(7, 7)}${dot(7, 22)}<path d="M14 10v5.5h4" stroke-width="1.6"/>`) },
  { id: "short", title: "Short position", n: 1, icon: ic(`<path d="M9.5 7H23M9 11h14M9.5 22H23"/>${dot(7, 7)}${dot(7, 22)}<path d="M18 13.5h-3.5v2.7h3.5v2.8H14" stroke-width="1.6"/>`) },
  { id: "fib", title: "Fib retracement (Alt+F)", n: 2, icon: ic(`<path d="M5 6h18M5 11h15.5M5 16h18M9.5 21H23"/>${dot(23, 11)}${dot(7, 21)}`) },
];
const EXTRA = {
  magnet: ic(`<path d="M8 6v8a6 6 0 0012 0V6h-4v8a2 2 0 01-4 0V6z" stroke-linejoin="round"/><path d="M8 10h4M16 10h4"/>`),
  eye: ic(`<path d="M3.5 14s4-7 10.5-7 10.5 7 10.5 7-4 7-10.5 7S3.5 14 3.5 14z"/><circle cx="14" cy="14" r="3"/>`),
  eyeOff: ic(`<path d="M3.5 14s4-7 10.5-7 10.5 7 10.5 7-4 7-10.5 7S3.5 14 3.5 14z"/><circle cx="14" cy="14" r="3"/><path d="M5 23L23 5"/>`),
  trash: ic(`<path d="M7 9h14M11 9V6.5h6V9M9 9l1 13h8l1-13M12.5 12.5v6M15.5 12.5v6"/>`),
};

const cache = new Map(); // SYMBOL -> drawings[]
const uid = () => Math.random().toString(36).slice(2, 10);
const clone = (x) => JSON.parse(JSON.stringify(x));
const hexA = (hex, a) => {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

/**
 * chart, series: Lightweight Charts objects (series = candles); box: element wrapping the chart
 * container; el: the chart container; bar: element for the vertical toolbar; symbol; getData() -> chart data.
 */
export function createDrawings({ chart, series, box, el, bar, selBar, symbol, getData }) {
  const SYM = symbol.toUpperCase();
  const st = {
    tool: "cursor", list: cache.get(SYM) || [], sel: null, hover: null, draft: null, drag: null,
    hidden: !!store("draw-hidden"), magnet: store("draw-magnet") !== false, undo: [], alive: true, loaded: cache.has(SYM),
  };
  let requestUpdate = () => {};
  let saveTimer = null, pending = false;

  // ---------------------------------------------------------------- time <-> logical index
  function meta() {
    const d = getData();
    if (!d || d.empty || !d.t || !d.t.length) return null;
    const t = d.t, n = t.length;
    let stp = 60;
    if (n > 1) {
      const diffs = [];
      for (let i = Math.max(1, n - 40); i < n; i++) diffs.push(t[i] - t[i - 1]);
      diffs.sort((a, b) => a - b);
      stp = diffs[diffs.length >> 1] || 60;
    }
    return { d, t, n, stp };
  }
  function toL(ts, m) {
    const { t, n, stp } = m;
    if (ts >= t[n - 1]) return n - 1 + Math.round((ts - t[n - 1]) / stp);
    if (ts < t[0]) return Math.round((ts - t[0]) / stp);
    let lo = 0, hi = n - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (t[mid] <= ts) lo = mid; else hi = mid - 1; }
    return lo;
  }
  function toT(L, m) {
    const { t, n, stp } = m;
    L = Math.round(L);
    if (L >= n - 1) return t[n - 1] + (L - (n - 1)) * stp;
    if (L < 0) return t[0] + L * stp;
    return t[L];
  }
  const X = (L) => chart.timeScale().logicalToCoordinate(L);
  const Y = (p) => series.priceToCoordinate(p);
  const px = (pt, m) => ({ x: X(toL(pt.t, m)), y: Y(pt.p) });

  function pane() {
    const r = el.getBoundingClientRect();
    return { r, w: chart.timeScale().width(), h: r.height - chart.timeScale().height() };
  }
  /** mouse event -> {x, y, L, t, p} snapped to bars (and to OHLC with the magnet) */
  function at(e, m) {
    const { r } = pane();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    let L = chart.timeScale().coordinateToLogical(x);
    let p = series.coordinateToPrice(y);
    if (L === null || p === null) return null;
    L = Math.round(L);
    if (st.magnet && L >= 0 && L < m.n && !e.shiftKey) {
      const d = m.d;
      let best = null;
      for (const v of [d.o[L], d.h[L], d.l[L], d.c[L]]) {
        const dy = Math.abs(Y(v) - y);
        if (dy < 14 && (!best || dy < best.dy)) best = { v, dy };
      }
      if (best) p = best.v;
    }
    return { x, y, L, t: toT(L, m), p };
  }

  // ---------------------------------------------------------------- geometry per drawing
  function geom(dw, m) {
    const P = dw.pts.map((pt) => px(pt, m));
    if (P.some((q) => q.x === null || q.y === null)) return null;
    const g = { P };
    if (dw.type === "long" || dw.type === "short") {
      g.x0 = Math.min(P[0].x, P[1].x); g.x1 = Math.max(P[0].x, P[1].x);
      g.ye = P[0].y; g.yt = Y(dw.target); g.ys = Y(dw.stop);
    }
    return g;
  }
  function handles(dw, g, m) {
    const P = g.P;
    const setPt = (i) => (q) => { dw.pts[i] = { t: q.t, p: q.p }; };
    switch (dw.type) {
      case "hline": return [{ x: Math.min(Math.max(P[0].x, 12), pane().w - 12), y: P[0].y, set: (q) => { dw.pts[0] = { t: q.t, p: q.p }; } }];
      case "hray": return [{ ...P[0], set: setPt(0) }];
      case "rect": return [
        { ...P[0], set: setPt(0) }, { ...P[1], set: setPt(1) },
        { x: P[0].x, y: P[1].y, set: (q) => { dw.pts[0].t = q.t; dw.pts[1].p = q.p; } },
        { x: P[1].x, y: P[0].y, set: (q) => { dw.pts[1].t = q.t; dw.pts[0].p = q.p; } }];
      case "long": case "short": return [
        { x: P[0].x, y: g.ye, set: (q) => { dw.pts[0] = { t: q.t, p: q.p }; fixPos(dw); } },
        { x: P[0].x, y: g.yt, set: (q) => { dw.target = q.p; fixPos(dw); } },
        { x: P[0].x, y: g.ys, set: (q) => { dw.stop = q.p; fixPos(dw); } },
        { x: P[1].x, y: g.ye, set: (q) => { dw.pts[1] = { t: q.t, p: dw.pts[0].p }; } }];
      default: return P.map((q, i) => ({ ...q, set: setPt(i) }));
    }
  }
  function fixPos(dw) {
    // keep target on the profit side and stop on the loss side
    const e = dw.pts[0].p, long = dw.type === "long";
    if (long ? dw.target <= e : dw.target >= e) dw.target = e + (long ? 1 : -1) * Math.abs(e) * 0.001;
    if (long ? dw.stop >= e : dw.stop <= e) dw.stop = e - (long ? 1 : -1) * Math.abs(e) * 0.001;
  }
  const distSeg = (x, y, a, b, ray) => {
    const dx = b.x - a.x, dy = b.y - a.y, len = dx * dx + dy * dy;
    let u = len ? ((x - a.x) * dx + (y - a.y) * dy) / len : 0;
    u = ray ? Math.max(0, u) : Math.max(0, Math.min(1, u));
    return Math.hypot(x - (a.x + u * dx), y - (a.y + u * dy));
  };
  function hitBody(dw, g, x, y) {
    const P = g.P;
    const inBox = (x0, x1, y0, y1) => x >= Math.min(x0, x1) - 3 && x <= Math.max(x0, x1) + 3 && y >= Math.min(y0, y1) - 3 && y <= Math.max(y0, y1) + 3;
    switch (dw.type) {
      case "trend": return distSeg(x, y, P[0], P[1]) < HIT;
      case "ray": return distSeg(x, y, P[0], P[1], true) < HIT;
      case "hline": return Math.abs(y - P[0].y) < HIT;
      case "hray": return Math.abs(y - P[0].y) < HIT && x >= P[0].x - HIT;
      case "rect": case "range": return inBox(P[0].x, P[1].x, P[0].y, P[1].y);
      case "long": case "short": return inBox(g.x0, g.x1, Math.min(g.yt, g.ys), Math.max(g.yt, g.ys));
      case "fib": {
        if (x < Math.min(P[0].x, P[1].x) - HIT || x > Math.max(P[0].x, P[1].x) + HIT) return false;
        if (distSeg(x, y, P[0], P[1]) < HIT) return true;
        return FIB.some(([lv]) => Math.abs(y - Y(fibPrice(dw, lv))) < HIT);
      }
    }
    return false;
  }
  const fibPrice = (dw, lv) => dw.pts[1].p + (dw.pts[0].p - dw.pts[1].p) * lv;

  function hitTest(x, y) {
    const m = meta();
    if (!m || st.hidden) return null;
    if (st.sel) {
      const g = geom(st.sel, m);
      if (g) {
        const hs = handles(st.sel, g, m);
        const i = hs.findIndex((h) => Math.hypot(h.x - x, h.y - y) < HIT + 2);
        if (i >= 0) return { dw: st.sel, handle: i };
      }
    }
    for (let k = st.list.length - 1; k >= 0; k--) {
      const dw = st.list[k];
      const g = geom(dw, m);
      if (g && hitBody(dw, g, x, y)) return { dw, handle: null };
    }
    return null;
  }

  // ---------------------------------------------------------------- rendering
  const textBox = (c, txt, x, y, bg, fg = "#fff", align = "center") => {
    c.font = "12px system-ui, -apple-system, Segoe UI, sans-serif";
    const w = c.measureText(txt).width + 12, h = 20;
    const left = align === "center" ? x - w / 2 : align === "right" ? x - w : x;
    c.fillStyle = bg;
    c.beginPath();
    if (c.roundRect) c.roundRect(left, y - h / 2, w, h, 4); else c.rect(left, y - h / 2, w, h);
    c.fill();
    c.fillStyle = fg;
    c.textBaseline = "middle";
    c.textAlign = "left";
    c.fillText(txt, left + 6, y + 0.5);
  };
  const pct = (a, b) => (b ? ((a - b) / b) * 100 : 0);
  const sgn = (v, d = 2) => `${v >= 0 ? "+" : ""}${fmtNum(v, d)}`;

  function drawOne(c, dw, g, W, H, m, state) {
    const col = dw.color || COLORS[0];
    const lw = (dw.width || 1) + (state === "hover" ? 0.5 : 0);
    const P = g.P;
    c.lineWidth = lw;
    c.strokeStyle = col;
    c.setLineDash([]);
    const line = (a, b) => { c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke(); };
    switch (dw.type) {
      case "trend": line(P[0], P[1]); break;
      case "ray": {
        const dx = P[1].x - P[0].x, dy = P[1].y - P[0].y, k = 20000 / (Math.hypot(dx, dy) || 1);
        line(P[0], { x: P[0].x + dx * k, y: P[0].y + dy * k });
        break;
      }
      case "hline": line({ x: 0, y: P[0].y }, { x: W, y: P[0].y }); break;
      case "hray": line(P[0], { x: W, y: P[0].y }); break;
      case "rect": {
        const x = Math.min(P[0].x, P[1].x), y = Math.min(P[0].y, P[1].y), w = Math.abs(P[1].x - P[0].x), h = Math.abs(P[1].y - P[0].y);
        c.fillStyle = hexA(col, 0.14);
        c.fillRect(x, y, w, h);
        c.strokeRect(x, y, w, h);
        break;
      }
      case "range": {
        const x0 = Math.min(P[0].x, P[1].x), x1 = Math.max(P[0].x, P[1].x), xm = (x0 + x1) / 2;
        const up = dw.pts[1].p >= dw.pts[0].p, cc = up ? col : DN;
        c.fillStyle = hexA(cc, 0.14);
        c.fillRect(x0, Math.min(P[0].y, P[1].y), x1 - x0, Math.abs(P[1].y - P[0].y));
        c.strokeStyle = cc;
        line({ x: x0, y: P[0].y }, { x: x1, y: P[0].y });
        line({ x: x0, y: P[1].y }, { x: x1, y: P[1].y });
        line({ x: xm, y: P[0].y }, { x: xm, y: P[1].y });
        const a = up ? -1 : 1;
        c.beginPath(); c.moveTo(xm - 5, P[1].y - a * 7); c.lineTo(xm, P[1].y); c.lineTo(xm + 5, P[1].y - a * 7); c.stroke();
        const diff = dw.pts[1].p - dw.pts[0].p;
        const bars = toL(dw.pts[1].t, m) - toL(dw.pts[0].t, m);
        textBox(c, `${sgn(diff)} (${sgn(pct(dw.pts[1].p, dw.pts[0].p))}%) · ${Math.abs(bars)} bars`, xm, P[1].y + (up ? -16 : 16), cc);
        break;
      }
      case "long": case "short": {
        const { x0, x1, ye, yt, ys } = g;
        const w = Math.max(x1 - x0, 1);
        c.fillStyle = hexA(UP, 0.18); c.fillRect(x0, Math.min(ye, yt), w, Math.abs(yt - ye));
        c.fillStyle = hexA(DN, 0.18); c.fillRect(x0, Math.min(ye, ys), w, Math.abs(ys - ye));
        c.strokeStyle = "#787b86"; c.lineWidth = 1;
        line({ x: x0, y: ye }, { x: x1, y: ye });
        const e = dw.pts[0].p, long = dw.type === "long";
        const rr = Math.abs(dw.target - e) / (Math.abs(e - dw.stop) || 1);
        const out = outcome(dw, m);
        // simulated trade path: entry → exit point
        if (out.exitL !== null) {
          const xe = X(out.exitL), yx = Y(out.exitP);
          if (xe !== null && yx !== null) {
            c.setLineDash([4, 3]); c.strokeStyle = out.pnl >= 0 ? UP : DN;
            line({ x: P[0].x, y: ye }, { x: xe, y: yx }); c.setLineDash([]);
          }
        }
        const xm = x0 + w / 2;
        textBox(c, `Target ${fmtNum(dw.target)} (${sgn(pct(dw.target, e))}%)`, xm, yt + (yt < ye ? -14 : 14), UP);
        textBox(c, `Stop ${fmtNum(dw.stop)} (${sgn(pct(dw.stop, e))}%)`, xm, ys + (ys > ye ? 14 : -14), DN);
        textBox(c, `${long ? "Long" : "Short"} ${fmtNum(e)} · R:R ${fmtNum(rr, 2)} · ${out.label}`, xm, ye, out.pnl >= 0 ? UP : DN);
        break;
      }
      case "fib": {
        const x0 = Math.min(P[0].x, P[1].x), x1 = Math.max(P[0].x, P[1].x);
        let prevY = null, prevC = null;
        for (const [lv, lc] of FIB) {
          const y = Y(fibPrice(dw, lv));
          if (y === null) continue;
          if (prevY !== null) { c.fillStyle = hexA(lc, 0.1); c.fillRect(x0, Math.min(prevY, y), x1 - x0, Math.abs(y - prevY)); }
          c.strokeStyle = lc; c.lineWidth = dw.width || 1;
          line({ x: x0, y }, { x: x1, y });
          c.font = "11px system-ui, -apple-system, Segoe UI, sans-serif";
          c.fillStyle = lc; c.textAlign = "right"; c.textBaseline = "middle";
          c.fillText(`${lv} (${fmtNum(fibPrice(dw, lv))})`, x0 - 5, y);
          prevY = y; prevC = lc;
        }
        c.setLineDash([4, 4]); c.strokeStyle = hexA(col, 0.8); c.lineWidth = 1;
        line(P[0], P[1]); c.setLineDash([]);
        break;
      }
    }
    if (state === "sel" || state === "draft") {
      for (const h of handles(dw, g, m)) {
        c.beginPath(); c.arc(h.x, h.y, 4.5, 0, Math.PI * 2);
        c.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--surface") || "#fff";
        c.fill(); c.lineWidth = 1.5; c.strokeStyle = col; c.stroke();
      }
    }
  }

  /** Long/short position: walk the bars after entry until target or stop is hit. */
  function outcome(dw, m) {
    const d = m.d, long = dw.type === "long";
    const a = Math.max(0, toL(dw.pts[0].t, m) + 1), b = Math.min(m.n - 1, toL(dw.pts[1].t, m));
    const e = dw.pts[0].p;
    for (let i = a; i <= b; i++) {
      const hitT = long ? d.h[i] >= dw.target : d.l[i] <= dw.target;
      const hitS = long ? d.l[i] <= dw.stop : d.h[i] >= dw.stop;
      if (hitS) return { exitL: i, exitP: dw.stop, pnl: -1, label: `Stop hit ${sgn(pct(dw.stop, e) * (long ? 1 : -1))}%` };
      if (hitT) return { exitL: i, exitP: dw.target, pnl: 1, label: `Target hit ${sgn(pct(dw.target, e) * (long ? 1 : -1))}%` };
    }
    if (a > m.n - 1 || b < a) return { exitL: null, pnl: 0, label: "not started" };
    const last = d.c[b];
    const r = pct(last, e) * (long ? 1 : -1);
    return { exitL: b, exitP: last, pnl: r, label: `Open ${sgn(r)}%` };
  }

  function render(c, W, H) {
    const m = meta();
    if (!m) return;
    if (!st.hidden) {
      for (const dw of st.list) {
        const g = geom(dw, m);
        if (g) drawOne(c, dw, g, W, H, m, dw === st.sel ? "sel" : dw === st.hover ? "hover" : "");
      }
    }
    if (st.draft) { const g = geom(st.draft, m); if (g) drawOne(c, st.draft, g, W, H, m, "draft"); }
  }

  const primitive = {
    attached(p) { requestUpdate = p.requestUpdate; },
    detached() { requestUpdate = () => {}; },
    updateAllViews() {},
    paneViews() {
      return [{
        zOrder: () => "top",
        renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace(({ context, mediaSize }) => render(context, mediaSize.width, mediaSize.height)) }),
      }];
    },
    priceAxisViews() {
      const m = meta();
      if (!m || st.hidden) return [];
      const out = [];
      const lab = (p, col) => {
        const y = Y(p);
        if (y !== null) out.push({ coordinate: () => y, text: () => fmtNum(p), textColor: () => "#fff", backColor: () => col, visible: () => true, tickVisible: () => true });
      };
      for (const dw of st.list) if (dw.type === "hline" || dw.type === "hray") lab(dw.pts[0].p, dw.color || COLORS[0]);
      const s = st.draft || st.sel;
      if (s && s.type !== "hline" && s.type !== "hray") {
        if (s.type === "long" || s.type === "short") { lab(s.pts[0].p, "#787b86"); lab(s.target, UP); lab(s.stop, DN); }
        else s.pts.forEach((pt) => lab(pt.p, s.color || COLORS[0]));
      }
      return out;
    },
    timeAxisViews() {
      const m = meta();
      const s = st.draft || st.sel;
      if (!m || !s || st.hidden || s.type === "hline") return [];
      return s.pts.map((pt) => {
        const x = X(toL(pt.t, m));
        return { coordinate: () => x ?? -100, text: () => fmtT(pt.t, m.d.intraday), textColor: () => "#fff", backColor: () => s.color || COLORS[0], visible: () => x !== null, tickVisible: () => true };
      });
    },
  };
  const fmtT = (t, intraday) => {
    const d = new Date((t + IST) * 1000);
    const mo = d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
    const base = `${String(d.getUTCDate()).padStart(2, "0")} ${mo} '${String(d.getUTCFullYear()).slice(2)}`;
    return intraday ? `${base} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}` : base;
  };
  series.attachPrimitive(primitive);

  // ---------------------------------------------------------------- persistence + undo
  function changed(skipUndo) {
    cache.set(SYM, st.list);
    requestUpdate();
    drawSelBar();
    clearTimeout(saveTimer);
    pending = true;
    saveTimer = setTimeout(save, 400);
  }
  function save() {
    pending = false;
    api("/api/drawings", { method: "PUT", body: { symbol: SYM, drawings: st.list } }).catch(toastErr);
  }
  const snapshot = () => { st.undo.push(clone(st.list)); if (st.undo.length > 60) st.undo.shift(); };
  function undo() {
    if (!st.undo.length) return;
    const selId = st.sel && st.sel.id;
    st.list = st.undo.pop();
    st.sel = st.list.find((x) => x.id === selId) || null;
    changed();
  }

  // ---------------------------------------------------------------- toolbar
  function drawBar() {
    bar.innerHTML = TOOLS.map((t) => `<button class="dt ${st.tool === t.id ? "on" : ""}" data-tool="${t.id}" title="${t.title}">${t.icon}</button>`).join("") +
      `<span class="dt-sep"></span>
      <button class="dt ${st.magnet ? "on" : ""}" data-act="magnet" title="Magnet: snap to open/high/low/close (hold Shift to place freely)">${EXTRA.magnet}</button>
      <button class="dt ${st.hidden ? "on" : ""}" data-act="hide" title="${st.hidden ? "Show" : "Hide"} drawings">${st.hidden ? EXTRA.eyeOff : EXTRA.eye}</button>
      <button class="dt" data-act="clear" title="Remove all drawings on ${esc(SYM)}">${EXTRA.trash}</button>`;
  }
  bar.onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.tool) { setTool(b.dataset.tool); return; }
    const a = b.dataset.act;
    if (a === "magnet") { st.magnet = !st.magnet; store("draw-magnet", st.magnet); }
    if (a === "hide") { st.hidden = !st.hidden; store("draw-hidden", st.hidden); st.sel = null; requestUpdate(); drawSelBar(); }
    if (a === "clear" && st.list.length && confirm(`Remove all ${st.list.length} drawing(s) on ${SYM}?`)) { snapshot(); st.list = []; st.sel = null; changed(); }
    drawBar();
  };
  function setTool(id) {
    st.tool = id;
    st.draft = null;
    if (id !== "cursor") { st.sel = null; drawSelBar(); }
    box.classList.toggle("drawing", id !== "cursor");
    drawBar();
    requestUpdate();
  }

  // floating bar for the selected drawing: colour, width, delete
  function drawSelBar() {
    if (!selBar) return;
    const s = st.sel;
    selBar.classList.toggle("hidden", !s);
    if (!s) return;
    const name = (TOOLS.find((t) => t.id === s.type) || {}).title || s.type;
    selBar.innerHTML = `<span class="muted small">${esc(name.replace(/ \(.*\)/, ""))}</span>
      ${s.type === "long" || s.type === "short" || s.type === "fib" ? "" : COLORS.map((c) => `<button class="sw-c ${c === (s.color || COLORS[0]) ? "on" : ""}" data-color="${c}" style="background:${c}" title="Colour"></button>`).join("")}
      ${s.type === "long" || s.type === "short" ? "" : [1, 2, 3].map((w) => `<button class="sw-w ${w === (s.width || 1) ? "on" : ""}" data-width="${w}" title="${w}px"><span style="height:${w}px"></span></button>`).join("")}
      <button class="sw-del" data-del="1" title="Delete (Del)">${EXTRA.trash}</button>`;
  }
  if (selBar) {
    selBar.onmousedown = (e) => e.stopPropagation();
    selBar.onclick = (e) => {
      const b = e.target.closest("button");
      if (!b || !st.sel) return;
      snapshot();
      if (b.dataset.color) st.sel.color = b.dataset.color;
      if (b.dataset.width) st.sel.width = +b.dataset.width;
      if (b.dataset.del) { st.list = st.list.filter((x) => x !== st.sel); st.sel = null; }
      changed();
    };
  }

  // ---------------------------------------------------------------- mouse
  function newDrawing(type, q, m) {
    const dw = { id: uid(), type, color: COLORS[0], width: 1, pts: [{ t: q.t, p: q.p }] };
    if (type === "long" || type === "short") {
      const top = series.coordinateToPrice(0), bot = series.coordinateToPrice(pane().h);
      const span = Math.abs((top ?? q.p * 1.05) - (bot ?? q.p * 0.95)) || q.p * 0.05;
      const vis = chart.timeScale().getVisibleLogicalRange();
      const wBars = vis ? Math.max(5, Math.round((vis.to - vis.from) / 5)) : 20;
      const s = type === "long" ? 1 : -1;
      dw.target = q.p + s * span * 0.16;
      dw.stop = q.p - s * span * 0.08;
      dw.pts.push({ t: toT(q.L + wBars, m), p: q.p });
    } else if (TOOLS.find((t) => t.id === type).n === 2) {
      dw.pts.push({ t: q.t, p: q.p });
    }
    return dw;
  }

  function onDown(e) {
    if (e.button !== 0) return;
    const m = meta();
    if (!m) return;
    const { r, w, h } = pane();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    if (x < 0 || y < 0 || x > w || y > h) return;   // axes: let the chart handle it
    const q = at(e, m);
    if (!q) return;

    if (st.tool !== "cursor") {
      e.stopPropagation(); e.preventDefault();
      const def = TOOLS.find((t) => t.id === st.tool);
      if (st.draft) { finishDraft(); return; }       // second click of a 2-point tool
      const dw = newDrawing(st.tool, q, m);
      if (def.n === 1) {
        snapshot();
        st.list.push(dw); st.sel = dw;
        setTool("cursor");
        changed();
        return;
      }
      st.draft = dw;
      st.draftStart = { x, y };
      requestUpdate();
      const up = (ev) => {
        window.removeEventListener("mouseup", up);
        // click-drag-release also finishes the drawing
        if (st.draft && Math.hypot(ev.clientX - r.left - x, ev.clientY - r.top - y) > 8) finishDraft();
      };
      window.addEventListener("mouseup", up);
      return;
    }

    const hit = hitTest(x, y);
    if (!hit) {
      if (st.sel) { st.sel = null; requestUpdate(); drawSelBar(); }
      return;   // chart pans as usual
    }
    e.stopPropagation(); e.preventDefault();
    st.sel = hit.dw;
    drawSelBar();
    const orig = clone(hit.dw);
    const L0 = q.L, p0 = series.coordinateToPrice(y);
    let moved = false;
    const mv = (ev) => {
      const q2 = at(ev, m);
      if (!q2) return;
      if (!moved) { snapshot(); moved = true; }
      if (hit.handle !== null) {
        const g = geom(hit.dw, m);
        if (g) handles(hit.dw, g, m)[hit.handle].set(q2);
      } else {
        const raw = series.coordinateToPrice(ev.clientY - r.top);
        if (raw === null || p0 === null) return;
        const dL = q2.L - L0, dp = raw - p0;
        hit.dw.pts = orig.pts.map((pt) => ({ t: toT(toL(pt.t, m) + dL, m), p: pt.p + dp }));
        if (orig.target !== undefined) { hit.dw.target = orig.target + dp; hit.dw.stop = orig.stop + dp; }
      }
      requestUpdate();
    };
    const up = () => {
      window.removeEventListener("mousemove", mv);
      window.removeEventListener("mouseup", up);
      box.classList.remove("dragging");
      if (moved) changed(); else requestUpdate();
    };
    box.classList.add("dragging");
    window.addEventListener("mousemove", mv);
    window.addEventListener("mouseup", up);
    requestUpdate();
  }
  function finishDraft() {
    const dw = st.draft;
    st.draft = null;
    const m = meta();
    if (!dw || !m) return;
    const a = px(dw.pts[0], m), b = px(dw.pts[1], m);
    if (a.x !== null && b.x !== null && Math.hypot(a.x - b.x, a.y - b.y) < 3) { requestUpdate(); return; } // zero-length: ignore
    snapshot();
    st.list.push(dw); st.sel = dw;
    setTool("cursor");
    changed();
  }
  function onMove(e) {
    const m = meta();
    if (!m) return;
    if (st.draft) {
      const q = at(e, m);
      if (q) { st.draft.pts[1] = { t: q.t, p: q.p }; requestUpdate(); }
      return;
    }
    if (st.tool !== "cursor" || box.classList.contains("dragging")) return;
    const { r } = pane();
    const hit = hitTest(e.clientX - r.left, e.clientY - r.top);
    const hv = hit ? hit.dw : null;
    box.classList.toggle("over-drawing", !!hit);
    box.classList.toggle("over-handle", !!(hit && hit.handle !== null));
    if (hv !== st.hover) { st.hover = hv; requestUpdate(); }
  }
  function onKey(e) {
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (e.key === "Escape") {
      if (st.draft || st.tool !== "cursor") setTool("cursor");
      else if (st.sel) { st.sel = null; requestUpdate(); drawSelBar(); }
      return;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && st.sel) {
      e.preventDefault();
      snapshot();
      st.list = st.list.filter((x) => x !== st.sel); st.sel = null;
      changed();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); return; }
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const k = e.code;
      const map = { KeyT: "trend", KeyH: "hline", KeyJ: "hray", KeyF: "fib" };
      const tool = e.shiftKey ? (k === "KeyR" ? "rect" : null) : map[k];
      if (tool) { e.preventDefault(); setTool(tool); }
    }
  }
  el.addEventListener("mousedown", onDown, true);
  el.addEventListener("mousemove", onMove);
  document.addEventListener("keydown", onKey);

  drawBar();
  drawSelBar();
  if (!st.loaded) {
    api(`/api/drawings?symbol=${encodeURIComponent(SYM)}`).then((r) => {
      if (!st.alive) return;
      st.list = r.drawings || [];
      cache.set(SYM, st.list);
      requestUpdate();
    }).catch(() => {});
  }

  return {
    refresh: () => requestUpdate(),
    destroy() {
      st.alive = false;
      clearTimeout(saveTimer);
      if (pending) save();
      el.removeEventListener("mousedown", onDown, true);
      el.removeEventListener("mousemove", onMove);
      document.removeEventListener("keydown", onKey);
      try { series.detachPrimitive(primitive); } catch { /* chart already removed */ }
    },
  };
}
