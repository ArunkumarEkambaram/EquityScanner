// Watchlists: upload CSV/TXT (incl. TradingView export), paste symbols, NIFTY index presets, live streaming toggle.
import { api, $, $$, esc, toast, toastErr, store } from "./util.js";
import { go } from "./app.js";

let alive = false;
export function unmount() { alive = false; }

export async function render(view, arg) {
  alive = true;
  const indices = await api("/api/indices").catch(() => []);
  view.innerHTML = `
  <div class="page-grid">
    <div class="card">
      <div class="hd"><h3>New watchlist</h3></div>
      <div class="bd">
        <label class="fl">Name</label><input type="text" id="l-name" placeholder="e.g. My swing list">
        <label class="fl">Upload a file (.csv / .txt)</label>
        <input type="file" id="l-file" accept=".csv,.txt,text/plain,text/csv">
        <label class="fl">…or paste symbols</label>
        <textarea id="l-text" rows="7" placeholder="RELIANCE&#10;TCS, INFY&#10;NSE:HDFCBANK&#10;INE002A01018"></textarea>
        <div class="hint">Accepted: one symbol per line or comma-separated, NSE:SYMBOL (TradingView watchlist export), SYMBOL.NS, SYMBOL-EQ, ISIN codes, or a CSV with a <b>Symbol</b> / <b>ISIN</b> column.</div>
        <button class="btn primary" id="l-create" style="margin-top:12px">Create watchlist</button>
        <div id="l-msg" class="small" style="margin-top:8px"></div>
      </div>
      <div class="hd" style="border-top:1px solid var(--border)"><h3>Import an index</h3></div>
      <div class="bd">
        <div style="display:flex;gap:8px"><select id="l-index">${indices.map((i) => `<option>${esc(i)}</option>`).join("")}</select>
        <button class="btn" id="l-import">Import</button></div>
        <div class="hint">Downloads the current constituents from niftyindices.com. If that site blocks the download, save the CSV from niftyindices.com and upload it above.</div>
      </div>
    </div>
    <div>
      <div class="lists" id="l-lists"></div>
      <div class="card hidden" id="l-detail" style="margin-top:14px"></div>
    </div>
  </div>`;

  $("#l-create").onclick = create;
  $("#l-import").onclick = async () => {
    const btn = $("#l-import");
    btn.disabled = true; btn.textContent = "Importing…";
    try {
      const r = await api("/api/lists/import-index", { method: "POST", body: { index: $("#l-index").value } });
      store("wl-src", r.list.id);
      toast(`<b>Imported ${esc(r.list.name)}</b>${r.matched} symbols${r.missing.length ? `, ${r.missing.length} not matched` : ""}`, "ok");
      drawLists();
    } catch (e) { toastErr(e); }
    btn.disabled = false; btn.textContent = "Import";
  };
  await drawLists();
  if (arg) showDetail(arg);
}

async function create() {
  const name = $("#l-name").value.trim() || "My list";
  const file = $("#l-file").files[0];
  const msg = $("#l-msg");
  try {
    let r;
    if (file) {
      const fd = new FormData();
      fd.append("name", name);
      fd.append("file", file);
      r = await api("/api/lists/upload", { method: "POST", body: fd });
    } else {
      r = await api("/api/lists", { method: "POST", body: { name, text: $("#l-text").value } });
    }
    msg.innerHTML = `<span class="up-t">Created <b>${esc(r.list.name)}</b> with ${r.matched} symbols.</span>` +
      (r.missing.length ? ` <span class="down-t">Not found on NSE: ${esc(r.missing.slice(0, 30).join(", "))}${r.missing.length > 30 ? "…" : ""}</span>` : "");
    $("#l-text").value = ""; $("#l-file").value = ""; $("#l-name").value = "";
    store("wl-src", r.list.id);   // the chart's watchlist panel shows the newest import
    drawLists();
  } catch (e) { msg.innerHTML = `<span class="down-t">${esc(e.message)}</span>`; }
}

async function drawLists() {
  const lists = await api("/api/lists");
  if (!alive) return;
  const el = $("#l-lists");
  el.innerHTML = lists.length ? lists.map((l) => `
    <div class="card list-card" data-id="${l.id}">
      <div class="nm">${esc(l.name)} <span class="muted small">· ${l.count} stocks</span></div>
      <label class="small muted" title="Stream this list live (ticks, live rows, alerts)">Live
        <span class="switch"><input type="checkbox" data-act="live" ${l.live ? "checked" : ""}><span></span></span></label>
      <button class="btn sm primary" data-act="chart" title="Open the chart with this list in the side panel">Chart</button>
      <button class="btn sm" data-act="scan">Scan</button>
      <button class="btn sm" data-act="view">View / edit</button>
      <button class="btn sm danger" data-act="del">Delete</button>
    </div>`).join("") : `<div class="card empty">No watchlists yet. Create one on the left, or scan <b>All NSE equities</b> from the Scanner.</div>`;
  el.onclick = async (e) => {
    const card = e.target.closest(".list-card");
    const act = e.target.dataset.act;
    if (!card || !act || act === "live") return;
    const id = card.dataset.id;
    if (act === "scan") {
      const f = JSON.parse(localStorage.getItem("es-scan-filters") || "{}");
      f.universe = id;
      localStorage.setItem("es-scan-filters", JSON.stringify(f));
      go("#/scanner?run=1");
    } else if (act === "chart") {
      try {
        const l = await api(`/api/lists/${id}`);
        store("wl-src", id);
        store("wl-panel", { ...(store("wl-panel") || {}), open: true });
        const first = l.symbols[0];
        go(first ? `#/chart/${encodeURIComponent(first.symbol)}` : "#/chart");
      } catch (err) { toastErr(err); }
    } else if (act === "view") showDetail(id);
    else if (act === "del" && confirm("Delete this watchlist?")) { await api(`/api/lists/${id}`, { method: "DELETE" }); drawLists(); $("#l-detail").classList.add("hidden"); }
  };
  el.onchange = async (e) => {
    if (e.target.dataset.act !== "live") return;
    const id = e.target.closest(".list-card").dataset.id;
    try {
      await api(`/api/lists/${id}`, { method: "PUT", body: { live: e.target.checked } });
      toast(e.target.checked ? "List will stream live" : "Live streaming off for this list", "ok", 2500);
    } catch (err) { toastErr(err); }
  };
}

async function showDetail(id) {
  const box = $("#l-detail");
  const l = await api(`/api/lists/${id}`);
  box.classList.remove("hidden");
  box.innerHTML = `<div class="hd"><h3>${esc(l.name)}</h3><span class="muted small">${l.count} stocks</span>
      <div style="margin-left:auto;display:flex;gap:6px"><input type="text" id="d-add" placeholder="Add symbols: SBIN, ITC…" style="width:220px">
      <button class="btn sm" id="d-add-btn">Add</button><button class="btn sm" id="d-rename">Rename</button></div></div>
    <div class="tbl-wrap" style="max-height:480px"><table class="tbl"><thead><tr><th>Symbol</th><th>Name</th><th></th></tr></thead><tbody>
    ${l.symbols.map((s) => `<tr><td class="sym"><a href="#/chart/${encodeURIComponent(s.symbol)}">${esc(s.symbol)}</a></td><td class="muted">${esc(s.name)}</td>
      <td class="num"><button class="btn sm" data-rm="${esc(s.key)}">Remove</button></td></tr>`).join("")}</tbody></table></div>`;
  $("#d-add-btn").onclick = async () => {
    const r = await api(`/api/lists/${id}`, { method: "PUT", body: { add: $("#d-add").value } }).catch(toastErr);
    if (r && r.missing.length) toast(`Not found: ${esc(r.missing.join(", "))}`, "err");
    showDetail(id); drawLists();
  };
  $("#d-rename").onclick = async () => {
    const n = prompt("New name", l.name);
    if (n) { await api(`/api/lists/${id}`, { method: "PUT", body: { name: n } }); showDetail(id); drawLists(); }
  };
  box.onclick = async (e) => {
    const k = e.target.dataset.rm;
    if (k) { await api(`/api/lists/${id}`, { method: "PUT", body: { remove: [k] } }); showDetail(id); drawLists(); }
  };
}
