"""Company fundamentals from Screener.in's public company pages (no login, no AI).

Fetched only on demand (the stock open on the chart, or scan results when you press
"Fundamentals"), one page at a time and at most one per second, and kept on your PC for
`fundamentals.cache_days` days. Screener.in allows personal, non-commercial viewing only.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from urllib.parse import quote

import httpx

try:
    from bs4 import BeautifulSoup
except ImportError:          # app still starts; fundamentals explain how to fix it
    BeautifulSoup = None

from .config import DATA_DIR, settings

log = logging.getLogger(__name__)

BASE = "https://www.screener.in"
FILE = os.path.join(DATA_DIR, "fundamentals.json")
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                  "Chrome/124.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml",
    "Accept-Language": "en-IN,en;q=0.9",
}
MIN_INTERVAL = 1.0        # seconds between page requests
NOT_FOUND_TTL = 86400     # retry symbols Screener doesn't know after a day
ERROR_TTL = 600           # retry other failures after 10 minutes
MAX_BATCH = 300
PARSE_VERSION = 2         # bump when parse() gains fields: older cached entries are refetched


class NotFound(Exception):
    pass


# --------------------------------------------------------------------------- parsing
def _txt(el) -> str:
    return re.sub(r"\s+", " ", el.get_text(" ") if el else "").strip()


def _num(s) -> float | None:
    if s is None:
        return None
    s = re.sub(r"[^0-9.\-]", "", str(s))
    if s in ("", "-", ".", "-."):
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _has_data(soup) -> bool:
    """A /consolidated/ page of a company without subsidiaries has the layout but no numbers."""
    top = soup.find(id="top-ratios")
    return bool(top and any(s.get_text(strip=True) for s in top.select("span.number")))


def _yearly_rows(soup, section_id: str, heads: list | None = None) -> dict[str, list[str]]:
    sec = soup.find(id=section_id)
    table = sec.find("table") if sec else None
    out = {}
    if table and heads is not None:
        heads.extend(_txt(th) for th in table.select("thead th")[1:])
    if table:
        for tr in table.select("tbody tr"):
            cells = [_txt(td) for td in tr.find_all("td")]
            if cells:
                out[re.sub(r"\s*\+$", "", cells[0]).lower()] = cells[1:]
    return out


def parse(html: str, symbol: str, consolidated: bool, url: str) -> dict:
    soup = BeautifulSoup(html, "html.parser")
    name_tag = soup.find("h1")
    d: dict = {"symbol": symbol, "name": _txt(name_tag), "consolidated": consolidated, "url": url}

    # top ratios
    ratios = {}
    top = soup.find(id="top-ratios")
    for li in (top.find_all("li") if top else []):
        key = _txt(li.find("span", class_="name"))
        nums = [_txt(n) for n in li.find_all("span", class_="number")]
        if key == "High / Low":
            d["high52"] = _num(nums[0]) if nums else None
            d["low52"] = _num(nums[1]) if len(nums) > 1 else None
        elif key:
            ratios[key] = _num(nums[0]) if nums else None
    d["price"] = ratios.get("Current Price")
    d["mcap"] = ratios.get("Market Cap")           # ₹ crore
    d["pe"] = ratios.get("Stock P/E")
    d["book_value"] = ratios.get("Book Value")
    d["div_yield"] = ratios.get("Dividend Yield")
    d["roce"] = ratios.get("ROCE")
    d["roe"] = ratios.get("ROE")
    d["face_value"] = ratios.get("Face Value")
    d["pb"] = round(d["price"] / d["book_value"], 2) if d["price"] and d["book_value"] and d["book_value"] > 0 else None

    # sector / industry (hierarchy links in the peers section)
    sectors = []
    for a in soup.select('a[href*="/market/"]'):
        t = _txt(a)
        if a.get("title") and t and t not in sectors:
            sectors.append(t)
    d["sectors"] = sectors

    # debt / equity from the latest balance-sheet column
    bs = _yearly_rows(soup, "balance-sheet")

    def last(label):
        v = bs.get(label) or []
        return _num(v[-1]) if v else None
    equity = (last("equity capital") or 0) + (last("reserves") or 0)
    borrow = last("borrowings")
    d["de"] = round(borrow / equity, 2) if borrow is not None and equity > 0 else None

    # compounded growth / ROE ranges: {"sales": {"10 Years": 9, "5 Years": 10, "3 Years": 6, "TTM": 10}, ...}
    names = {"compounded sales growth": "sales", "compounded profit growth": "profit",
             "stock price cagr": "price", "return on equity": "roe"}
    growth = {}
    for t in soup.select("table.ranges-table"):
        rows = [_txt(tr) for tr in t.select("tr")]
        if not rows:
            continue
        key = names.get(rows[0].lower())
        if key:
            growth[key] = {k.strip(): _num(v) for k, v in (r.split(":", 1) for r in rows[1:] if ":" in r)}
    d["growth"] = growth
    d["sales_g3"] = growth.get("sales", {}).get("3 Years")
    d["profit_g3"] = growth.get("profit", {}).get("3 Years")

    # profit & loss: EPS (TTM when Screener has a TTM column) and the latest year's profit growth
    pl_heads: list = []
    pl = _yearly_rows(soup, "profit-loss", pl_heads)
    ttm = bool(pl_heads) and pl_heads[-1].upper() == "TTM"
    eps = [_num(v) for v in pl.get("eps in rs", [])]
    d["eps"] = eps[-1] if eps else None
    d["eps_ttm"] = ttm
    profit = [_num(v) for v in pl.get("net profit", [])]
    annual = profit[:-1] if ttm else profit
    d["profit_year"] = (pl_heads[-2] if ttm else pl_heads[-1]) if len(pl_heads) >= 2 else None
    d["profit_yoy"] = (round((annual[-1] / annual[-2] - 1) * 100, 1)
                       if len(annual) >= 2 and annual[-1] is not None and annual[-2] and annual[-2] > 0 else None)
    d["profit_g_ttm"] = growth.get("profit", {}).get("TTM")

    # ratios: ROCE of the previous financial year (the top ratio is the latest year)
    r_heads: list = []
    rt = _yearly_rows(soup, "ratios", r_heads)
    roce = [_num(v) for v in rt.get("roce %", [])]
    d["roce_prev"] = roce[-2] if len(roce) >= 2 else None
    d["roce_prev_year"] = r_heads[-2] if len(roce) >= 2 and len(r_heads) >= 2 else None

    # PEG = P/E ÷ 3-year compounded profit growth (only meaningful when growth is positive)
    d["peg"] = round(d["pe"] / d["profit_g3"], 2) if d["pe"] and d["profit_g3"] and d["profit_g3"] > 0 else None

    # shareholding (quarterly): latest %, and change over the last 4 quarters
    sec = soup.find(id="quarterly-shp") or soup.find(id="shareholding")
    table = sec.find("table") if sec else None
    hold = {}
    if table:
        heads = [_txt(th) for th in table.select("thead th")][1:]
        d["shp_quarter"] = heads[-1] if heads else None
        for tr in table.select("tbody tr"):
            cells = [_txt(td) for td in tr.find_all("td")]
            if len(cells) < 2:
                continue
            label = re.sub(r"\s*\+$", "", cells[0]).lower()
            vals = [_num(v) for v in cells[1:]]
            key = next((k for k in ("promoters", "fiis", "diis", "government", "public") if label.startswith(k)), None)
            if key and vals and vals[-1] is not None:
                prev = vals[-5] if len(vals) >= 5 else vals[0]
                hold[key] = {"now": vals[-1], "chg_1y": round(vals[-1] - prev, 2) if prev is not None else None}
    d["holding"] = hold
    d["promoter"] = hold.get("promoters", {}).get("now")
    d["promoter_chg"] = hold.get("promoters", {}).get("chg_1y")

    # Screener's automated pros / cons, and promoter pledge (only stated in the cons list)
    def bullets(cls):
        box = soup.find("div", class_=cls)
        return [_txt(li) for li in box.find_all("li")] if box else []
    d["pros"], d["cons"] = bullets("pros"), bullets("cons")
    m = re.search(r"promoters? ha(?:ve|s) pledged ([\d.]+)\s*% of their holding", " ".join(d["cons"]), re.I)
    d["pledged"] = float(m.group(1)) if m else None
    d["v"] = PARSE_VERSION
    return d


# --------------------------------------------------------------------------- service
class Fundamentals:
    def __init__(self):
        self.cache: dict[str, dict] = {}
        self._load()
        self.client: httpx.AsyncClient | None = None
        self.next_at = 0.0
        self.pace = asyncio.Lock()
        self.inflight: dict[str, asyncio.Future] = {}
        self.queue: list[str] = []
        self.worker: asyncio.Task | None = None
        self.on_result = None          # async callback(symbol, entry) used to push to browsers
        self.dirty = False
        self.save_task: asyncio.Task | None = None

    # ---- settings
    @staticmethod
    def enabled() -> bool:
        return bool((settings.get("fundamentals") or {}).get("enabled", True))

    @staticmethod
    def ttl() -> float:
        return float((settings.get("fundamentals") or {}).get("cache_days", 7) or 7) * 86400

    # ---- cache
    def _load(self):
        try:
            with open(FILE, encoding="utf-8") as f:
                self.cache = json.load(f)
        except FileNotFoundError:
            self.cache = {}
        except Exception as e:
            log.warning("fundamentals cache unreadable (%s); starting empty", e)
            self.cache = {}

    def _save_now(self):
        tmp = FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.cache, f, separators=(",", ":"))
        os.replace(tmp, FILE)
        self.dirty = False

    def _schedule_save(self):
        self.dirty = True
        if self.save_task and not self.save_task.done():
            return

        async def later():
            await asyncio.sleep(2)
            try:
                self._save_now()
            except Exception as e:
                log.warning("could not save fundamentals: %s", e)
        self.save_task = asyncio.create_task(later())

    def clear(self):
        self.cache = {}
        self._save_now()

    def cached(self, sym: str) -> dict | None:
        """The stored entry if still fresh: {"t", "data"} or {"t", "error"}."""
        e = self.cache.get(sym.upper())
        if not e:
            return None
        age = time.time() - e["t"]
        if "data" in e:
            return e if age < self.ttl() and e["data"].get("v", 1) >= PARSE_VERSION else None
        return e if age < (NOT_FOUND_TTL if e.get("error") == "not_found" else ERROR_TTL) else None

    def stale(self, sym: str) -> dict | None:
        """Last good data even if expired (shown while a refresh runs)."""
        e = self.cache.get(sym.upper())
        return e if e and "data" in e else None

    # ---- fetching
    async def _get(self, path: str) -> str:
        if self.client is None:
            self.client = httpx.AsyncClient(headers=HEADERS, follow_redirects=True, timeout=20)
        for attempt in range(4):
            async with self.pace:     # one request at a time, MIN_INTERVAL apart
                wait = self.next_at - time.monotonic()
                if wait > 0:
                    await asyncio.sleep(wait)
                try:
                    r = await self.client.get(BASE + path)
                except (httpx.TimeoutException, httpx.TransportError):
                    self.next_at = time.monotonic() + 2 ** (attempt + 1)
                    if attempt == 3:
                        raise
                    continue
                self.next_at = time.monotonic() + MIN_INTERVAL
                if r.status_code in (429, 503):
                    ra = r.headers.get("Retry-After", "")
                    self.next_at = time.monotonic() + min(120, float(ra) if ra.isdigit() else 15 * (attempt + 1))
                    if attempt == 3:
                        r.raise_for_status()
                    continue
            if r.status_code == 404:
                raise NotFound(path)
            r.raise_for_status()
            if "/login/" in str(r.url) or "/register/" in str(r.url):
                raise RuntimeError("Screener.in asked for a login")
            return r.text
        raise RuntimeError("Screener.in is busy; try again later")

    async def _fetch(self, sym: str) -> dict:
        if BeautifulSoup is None:
            return {"t": 0, "error": "Missing package: run  pip install -r requirements.txt  and restart the app"}
        slug = quote(sym, safe="-_.")
        try:
            path = f"/company/{slug}/consolidated/"
            html = await self._get(path)
            soup_ok = _has_data(BeautifulSoup(html, "html.parser"))
            consolidated = True
            if not soup_ok:
                path = f"/company/{slug}/"
                html = await self._get(path)
                consolidated = False
            data = await asyncio.to_thread(parse, html, sym, consolidated, BASE + path)
            if data.get("price") is None and data.get("mcap") is None:
                raise NotFound(sym)
            entry = {"t": time.time(), "data": data}
        except NotFound:
            entry = {"t": time.time(), "error": "not_found"}
        except Exception as e:
            entry = {"t": time.time(), "error": f"{type(e).__name__}: {e}"[:200]}
        self.cache[sym] = entry
        self._schedule_save()
        return entry

    async def get(self, sym: str, refresh: bool = False) -> dict:
        sym = sym.upper()
        if not refresh:
            hit = self.cached(sym)
            if hit:
                return hit
        if sym in self.inflight:
            return await asyncio.shield(self.inflight[sym])
        fut = asyncio.get_running_loop().create_future()
        self.inflight[sym] = fut
        try:
            entry = await self._fetch(sym)
            fut.set_result(entry)
        except BaseException as e:
            if not fut.done():
                fut.set_exception(e)
                fut.exception()   # mark retrieved
            raise
        finally:
            self.inflight.pop(sym, None)
        if self.on_result:
            try:
                await self.on_result(sym, entry)
            except Exception:
                pass
        return entry

    # ---- batches (scan results): returns what is cached now, fetches the rest in the background
    def request(self, symbols: list[str]) -> dict:
        out, todo = {}, []
        for s in dict.fromkeys(x.upper() for x in symbols if x):
            hit = self.cached(s)
            if hit:
                out[s] = hit
            else:
                if self.stale(s):
                    out[s] = self.stale(s)
                todo.append(s)
        for s in todo[:MAX_BATCH]:
            if s not in self.queue and s not in self.inflight:
                self.queue.append(s)
        if self.queue and (self.worker is None or self.worker.done()):
            self.worker = asyncio.create_task(self._drain())
        return {"data": out, "pending": len(self.queue) + len(self.inflight)}

    async def _drain(self):
        while self.queue:
            s = self.queue.pop(0)
            try:
                await self.get(s)
            except Exception as e:
                log.warning("fundamentals %s: %s", s, e)

    def cancel_queue(self):
        self.queue.clear()

    def status(self) -> dict:
        return {"enabled": self.enabled(), "cached": sum(1 for e in self.cache.values() if "data" in e),
                "pending": len(self.queue) + len(self.inflight), "cache_days": self.ttl() / 86400}

    async def close(self):
        if self.dirty:
            self._save_now()
        if self.client:
            await self.client.aclose()


fundamentals = Fundamentals()
