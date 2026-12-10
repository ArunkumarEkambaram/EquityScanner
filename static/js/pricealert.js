// Price alerts (like TradingView's): create / edit dialog shared by the chart and the Alerts page.
import { api, esc, fmtNum, toast, toastErr, debounce } from "./util.js";

export const CONDS = {
  cross: "Crossing", cross_up: "Crossing up", cross_down: "Crossing down", above: "Greater than", below: "Less than",
};
export const condText = (a) => `${CONDS[a.cond] || a.cond} ${fmtNum(a.price)}`;

let open = null;
export function closePriceAlert() { if (open) open.close(); }

/**
 * anchor: element to place the dialog against.
 * opts: {symbol, price, alert} — `alert` edits an existing one; without `symbol` the dialog asks for it.
 */
export function openPriceAlert(anchor, opts = {}) {
  closePriceAlert();
  const a = opts.alert || null;
  const symbol = a ? a.symbol : opts.symbol || "";
  const price = a ? a.price : opts.price;
  const el = document.createElement("div");
  el.className = "popover pa-pop";
  el.innerHTML = `<form>
    <div class="pa-hd">${a ? "Edit" : "Create"} price alert${symbol ? ` on <b>${esc(symbol)}</b>` : ""}</div>
    ${symbol ? "" : `<label class="fl">Symbol</label>
      <input type="text" name="symbol" list="pa-syms" placeholder="e.g. RELIANCE" autocomplete="off" required style="text-transform:uppercase">
      <datalist id="pa-syms"></datalist>`}
    <label class="fl">Condition</label>
    <select name="cond">${Object.entries(CONDS).map(([k, l]) => `<option value="${k}" ${k === (a ? a.cond : "cross") ? "selected" : ""}>${l}</option>`).join("")}</select>
    <label class="fl">Price</label>
    <input name="price" type="number" step="0.05" min="0" required value="${price ? Number(price).toFixed(2) : ""}">
    <label class="fl">Trigger</label>
    <select name="trigger">
      <option value="once" ${!a || a.trigger === "once" ? "selected" : ""}>Only once</option>
      <option value="every" ${a && a.trigger === "every" ? "selected" : ""}>Every time (≥/≤: at most once a minute)</option>
    </select>
    <label class="fl">Message <span class="muted small">(optional)</span></label>
    <input type="text" name="note" maxlength="200" placeholder="e.g. breakout above resistance" value="${esc(a ? a.note : "")}">
    <div class="pa-btns"><button type="button" class="btn sm" data-x>Cancel</button><button class="btn sm primary">${a ? "Save" : "Create"}</button></div>
  </form>`;
  document.body.appendChild(el);
  place(el, anchor);

  const onDoc = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  const close = () => {
    el.remove();
    document.removeEventListener("mousedown", onDoc, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", close);
    if (open && open.el === el) open = null;
  };
  setTimeout(() => {
    document.addEventListener("mousedown", onDoc, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
  });
  open = { el, close };

  const f = el.querySelector("form");
  el.querySelector("[data-x]").onclick = close;
  const symIn = f.elements.symbol;
  if (symIn) {
    symIn.focus();
    symIn.oninput = debounce(async () => {
      const q = symIn.value.trim();
      if (!q) return;
      const r = await api(`/api/search?q=${encodeURIComponent(q)}&limit=12`).catch(() => []);
      const dl = el.querySelector("#pa-syms");
      if (dl) dl.innerHTML = r.map((i) => `<option value="${esc(i.symbol)}">${esc(i.name)}</option>`).join("");
    }, 200);
  } else {
    f.elements.price.focus();
    f.elements.price.select();
  }
  f.onsubmit = async (e) => {
    e.preventDefault();
    const body = { cond: f.elements.cond.value, price: +f.elements.price.value, trigger: f.elements.trigger.value,
                   note: f.elements.note.value.trim() };
    try {
      if (a) {
        await api(`/api/price-alerts/${a.id}`, { method: "PUT", body: { ...body, status: "active" } });
        toast(`Alert saved: ${esc(a.symbol)} ${esc(condText(body))}`, "ok", 3000);
      } else {
        body.symbol = symbol || symIn.value.trim().toUpperCase();
        await api("/api/price-alerts", { method: "POST", body });
        toast(`🔔 Alert created: ${esc(body.symbol)} ${esc(condText(body))}`, "ok", 3000);
      }
      close();
      if (opts.onDone) opts.onDone();
    } catch (err) { toastErr(err); }
  };
}

function place(el, anchor) {
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth, h = el.offsetHeight;
  const left = Math.min(window.innerWidth - w - 8, Math.max(8, r.right - w));
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}
