// "Save to watchlist" popover, like adding songs to a playlist: tick a list to add the stocks,
// untick to remove them, or create a new list on the spot.
import { api, esc, toast, toastErr } from "./util.js";
import { bus } from "./app.js";

let open = null; // {el, close}

export function closeAddToList() { if (open) open.close(); }

/**
 * anchor: element to position the popover against.
 * items: [{key, symbol}] the stocks to add.
 */
export async function openAddToList(anchor, items) {
  closeAddToList();
  items = items.filter((i) => i && i.key);
  if (!items.length) return;
  const el = document.createElement("div");
  el.className = "popover atl";
  el.innerHTML = `<div class="atl-hd">Save ${items.length === 1 ? `<b>${esc(items[0].symbol)}</b>` : `<b>${items.length} stocks</b>`} to…</div>
    <div class="atl-lists"><div class="muted small" style="padding:8px">Loading…</div></div>
    <div class="atl-new">
      <button class="atl-newbtn" type="button">＋ New watchlist</button>
      <form class="atl-form hidden"><input placeholder="Watchlist name" maxlength="60" required><button class="btn sm primary">Create</button></form>
    </div>`;
  document.body.appendChild(el);
  place(el, anchor);

  const onDoc = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  // follow the anchor when the page scrolls (it may be re-rendered by live updates: then stay put)
  const onScroll = (e) => { if (!el.contains(e.target) && anchor.isConnected) place(el, anchor); };
  const close = () => {
    el.remove();
    document.removeEventListener("mousedown", onDoc, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", close);
    if (open && open.el === el) open = null;
  };
  setTimeout(() => {
    document.addEventListener("mousedown", onDoc, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
  });
  open = { el, close };

  const keys = items.map((i) => i.key);
  const what = items.length === 1 ? items[0].symbol : `${items.length} stocks`;
  let lists = [];

  const draw = () => {
    const box = el.querySelector(".atl-lists");
    if (!lists.length) { box.innerHTML = `<div class="muted small" style="padding:8px 10px">No watchlists yet. Create one below.</div>`; return; }
    box.innerHTML = lists.map((l) => {
      const have = new Set(l.keys);
      const n = keys.filter((k) => have.has(k)).length;
      const st = n === 0 ? "" : n === keys.length ? "all" : "some";
      return `<label class="atl-row" data-id="${esc(l.id)}">
        <input type="checkbox" ${st === "all" ? "checked" : ""}>
        <span class="nm">${esc(l.name)}</span>
        <span class="muted small">${st === "some" ? `${n}/${keys.length} in · ` : ""}${l.count}</span></label>`;
    }).join("");
    box.querySelectorAll(".atl-row").forEach((row) => {
      const l = lists.find((x) => x.id === row.dataset.id);
      const have = new Set(l.keys);
      const n = keys.filter((k) => have.has(k)).length;
      row.querySelector("input").indeterminate = n > 0 && n < keys.length;
    });
  };

  el.querySelector(".atl-lists").onchange = async (e) => {
    const row = e.target.closest(".atl-row");
    if (!row) return;
    const l = lists.find((x) => x.id === row.dataset.id);
    const add = e.target.checked;
    e.target.disabled = true;
    try {
      const r = await api(`/api/lists/${l.id}`, { method: "PUT", body: add ? { add: keys } : { remove: keys } });
      Object.assign(l, { count: r.list.count, keys: r.list.symbols.map((s) => s.key) });
      if (add) {
        const skipped = keys.length - r.added;
        toast(`<b>Added to ${esc(l.name)}</b>${r.added ? esc(r.added === 1 && items.length === 1 ? what : `${r.added} stock${r.added === 1 ? "" : "s"}`) : "Nothing new"}${skipped ? ` · ${skipped} already there` : ""}`, "ok", 3000);
      } else {
        toast(`<b>Removed from ${esc(l.name)}</b>${esc(r.removed === 1 && items.length === 1 ? what : `${r.removed} stock${r.removed === 1 ? "" : "s"}`)}`, "ok", 3000);
      }
      bus.dispatchEvent(new CustomEvent("lists-changed", { detail: { id: l.id } }));
    } catch (err) { toastErr(err); }
    if (open && open.el === el) draw();
  };

  const form = el.querySelector(".atl-form");
  el.querySelector(".atl-newbtn").onclick = (e) => {
    e.currentTarget.classList.add("hidden");
    form.classList.remove("hidden");
    form.querySelector("input").focus();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const name = form.querySelector("input").value.trim();
    if (!name) return;
    try {
      const r = await api("/api/lists", { method: "POST", body: { name, keys } });
      toast(`<b>Created ${esc(r.list.name)}</b>with ${esc(what)}`, "ok", 3000);
      bus.dispatchEvent(new CustomEvent("lists-changed", { detail: { id: r.list.id, created: true } }));
      close();
    } catch (err) { toastErr(err); }
  };

  try {
    lists = await api("/api/lists?keys=1");
    lists.sort((a, b) => (b.created || 0) - (a.created || 0));
  } catch (err) { toastErr(err); }
  if (open && open.el === el) { draw(); place(el, anchor); }
}

function place(el, anchor) {
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth, h = el.offsetHeight;
  let left = Math.min(window.innerWidth - w - 8, Math.max(8, r.left));
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}
