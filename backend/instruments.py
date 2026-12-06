"""NSE instrument master, search, watchlists and index presets."""
from __future__ import annotations

import csv
import gzip
import io
import json
import os
import re
import threading
import time
import uuid

import httpx

from .config import DATA_DIR, settings

INSTRUMENTS_URL = "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz"
INSTR_FILE = os.path.join(DATA_DIR, "instruments_nse.json.gz")
LISTS_FILE = os.path.join(DATA_DIR, "watchlists.json")

INDEX_PRESETS = {
    "NIFTY 50": "ind_nifty50list.csv",
    "NIFTY NEXT 50": "ind_niftynext50list.csv",
    "NIFTY 100": "ind_nifty100list.csv",
    "NIFTY 200": "ind_nifty200list.csv",
    "NIFTY 500": "ind_nifty500list.csv",
    "NIFTY MIDCAP 150": "ind_niftymidcap150list.csv",
    "NIFTY SMALLCAP 250": "ind_niftysmallcap250list.csv",
    "NIFTY BANK": "ind_niftybanklist.csv",
    "NIFTY IT": "ind_niftyitlist.csv",
}
INDEX_URLS = [
    "https://niftyindices.com/IndexConstituent/{f}",
    "https://www.niftyindices.com/IndexConstituent/{f}",
    "https://nsearchives.nseindia.com/content/indices/{f}",
]
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                    "Chrome/124.0 Safari/537.36", "Accept": "*/*"}

# Fallback universe used only when the instrument file cannot be downloaded (demo mode offline).
_FALLBACK = """RELIANCE,Reliance Industries|TCS,Tata Consultancy Services|HDFCBANK,HDFC Bank|ICICIBANK,ICICI Bank|
INFY,Infosys|BHARTIARTL,Bharti Airtel|ITC,ITC|SBIN,State Bank of India|LT,Larsen & Toubro|HINDUNILVR,Hindustan Unilever|
KOTAKBANK,Kotak Mahindra Bank|AXISBANK,Axis Bank|BAJFINANCE,Bajaj Finance|MARUTI,Maruti Suzuki|SUNPHARMA,Sun Pharma|
HCLTECH,HCL Technologies|M&M,Mahindra & Mahindra|TITAN,Titan Company|ASIANPAINT,Asian Paints|ULTRACEMCO,UltraTech Cement|
NTPC,NTPC|POWERGRID,Power Grid Corp|TATASTEEL,Tata Steel|WIPRO,Wipro|ONGC,ONGC|NESTLEIND,Nestle India|
JSWSTEEL,JSW Steel|ADANIENT,Adani Enterprises|ADANIPORTS,Adani Ports|COALINDIA,Coal India|BAJAJFINSV,Bajaj Finserv|
TECHM,Tech Mahindra|GRASIM,Grasim Industries|HINDALCO,Hindalco|DRREDDY,Dr Reddys Labs|CIPLA,Cipla|EICHERMOT,Eicher Motors|
BRITANNIA,Britannia|APOLLOHOSP,Apollo Hospitals|HEROMOTOCO,Hero MotoCorp|DIVISLAB,Divis Labs|BPCL,BPCL|
TATACONSUM,Tata Consumer|SBILIFE,SBI Life|HDFCLIFE,HDFC Life|INDUSINDBK,IndusInd Bank|BAJAJ-AUTO,Bajaj Auto|
SHRIRAMFIN,Shriram Finance|TRENT,Trent|BEL,Bharat Electronics|HAL,Hindustan Aeronautics|DLF,DLF|PIDILITIND,Pidilite|
SIEMENS,Siemens|GODREJCP,Godrej Consumer|DABUR,Dabur|HAVELLS,Havells|VEDL,Vedanta|IOC,Indian Oil|GAIL,GAIL|
TATAPOWER,Tata Power|BANKBARODA,Bank of Baroda|PNB,Punjab National Bank|CANBK,Canara Bank|IRCTC,IRCTC|
ZOMATO,Zomato|DMART,Avenue Supermarts|LUPIN,Lupin|AUROPHARMA,Aurobindo Pharma|TORNTPHARM,Torrent Pharma|
MUTHOOTFIN,Muthoot Finance|CHOLAFIN,Cholamandalam|POLYCAB,Polycab|PERSISTENT,Persistent Systems|COFORGE,Coforge|
MPHASIS,Mphasis|LTIM,LTIMindtree|TVSMOTOR,TVS Motor|ASHOKLEY,Ashok Leyland|BHEL,BHEL|SAIL,SAIL|NMDC,NMDC|
IDFCFIRSTB,IDFC First Bank|FEDERALBNK,Federal Bank|AUBANK,AU Small Finance Bank|INDIGO,InterGlobe Aviation|
JUBLFOOD,Jubilant Foodworks|VOLTAS,Voltas|PAGEIND,Page Industries|BERGEPAINT,Berger Paints|MARICO,Marico|
COLPAL,Colgate Palmolive|ABB,ABB India|CUMMINSIND,Cummins India|BOSCHLTD,Bosch|MRF,MRF|BALKRISIND,Balkrishna Industries"""


class Instruments:
    def __init__(self):
        self.lock = threading.Lock()
        self.items: list[dict] = []
        self.by_key: dict[str, dict] = {}
        self.by_symbol: dict[str, dict] = {}
        self.by_isin: dict[str, dict] = {}
        self.source = "none"
        self.loaded_at = 0.0
        self.error: str | None = None

    # ------------------------------------------------------------------ loading
    def load(self, force: bool = False):
        raw = None
        fresh = os.path.exists(INSTR_FILE) and time.time() - os.path.getmtime(INSTR_FILE) < 20 * 3600
        if force or not fresh:
            try:
                r = httpx.get(INSTRUMENTS_URL, timeout=60, headers=UA, follow_redirects=True)
                r.raise_for_status()
                with open(INSTR_FILE, "wb") as fh:
                    fh.write(r.content)
                self.error = None
            except Exception as e:  # keep the old file if any
                self.error = f"Could not download instrument list: {e}"
        if os.path.exists(INSTR_FILE):
            try:
                with gzip.open(INSTR_FILE, "rt", encoding="utf-8") as fh:
                    raw = json.load(fh)
                self.source = "upstox"
            except Exception as e:
                self.error = f"Instrument file unreadable: {e}"
        items = []
        if raw:
            for it in raw:
                if it.get("segment") != "NSE_EQ":
                    continue
                items.append({
                    "key": it.get("instrument_key"),
                    "symbol": it.get("trading_symbol") or it.get("tradingsymbol") or "",
                    "name": it.get("name") or it.get("short_name") or "",
                    "isin": it.get("isin") or "",
                    "series": it.get("instrument_type") or "",
                })
        else:
            self.source = "fallback"
            for part in _FALLBACK.replace("\n", "").split("|"):
                if "," in part:
                    s, n = part.split(",", 1)
                    items.append({"key": f"NSE_EQ|DEMO{s.strip()}", "symbol": s.strip(), "name": n.strip(),
                                  "isin": "", "series": "EQ"})
        items = [i for i in items if i["key"] and i["symbol"]]
        items.sort(key=lambda x: x["symbol"])
        with self.lock:
            self.items = items
            self.by_key = {i["key"]: i for i in items}
            # prefer EQ when a symbol exists in multiple series
            self.by_symbol = {}
            for i in items:
                cur = self.by_symbol.get(i["symbol"].upper())
                if cur is None or (i["series"] == "EQ" and cur["series"] != "EQ"):
                    self.by_symbol[i["symbol"].upper()] = i
            self.by_isin = {i["isin"]: i for i in items if i["isin"] and i["series"] == "EQ"}
            for i in items:
                if i["isin"] and i["isin"] not in self.by_isin:
                    self.by_isin[i["isin"]] = i
            self.loaded_at = time.time()

    # ------------------------------------------------------------------ queries
    def universe(self) -> list[str]:
        series = set(settings.get("universe_series") or ["EQ"])
        keys = [i["key"] for i in self.items if i["series"] in series]
        return keys or [i["key"] for i in self.items]  # unexpected series labels: use all NSE cash stocks

    def get(self, key_or_symbol: str) -> dict | None:
        if not key_or_symbol:
            return None
        s = key_or_symbol.strip()
        if s in self.by_key:
            return self.by_key[s]
        return self.resolve_token(s)

    def resolve_token(self, tok: str) -> dict | None:
        t = tok.strip().strip('"').strip("'").upper()
        if not t:
            return None
        if t in self.by_key:
            return self.by_key[t]
        if "|" in t:
            k = "NSE_EQ|" + t.split("|", 1)[1]
            return self.by_key.get(k)
        if ":" in t:
            exch, t = t.split(":", 1)
            if exch not in ("NSE", "NSE_EQ"):
                return None
        for suf in (".NS", "-EQ", "-BE", "-SM", "-ST"):
            if t.endswith(suf):
                t = t[: -len(suf)]
        if re.fullmatch(r"IN[A-Z0-9]{10}", t):
            return self.by_isin.get(t)
        return self.by_symbol.get(t)

    def search(self, q: str, limit: int = 20) -> list[dict]:
        q = (q or "").strip().upper()
        if not q:
            return []
        starts, contains = [], []
        for i in self.items:
            s = i["symbol"].upper()
            if s == q:
                starts.insert(0, i)
            elif s.startswith(q):
                starts.append(i)
            elif q in s or q in i["name"].upper():
                contains.append(i)
            if len(starts) >= limit:
                break
        starts.sort(key=lambda x: (x["symbol"].upper() != q, x["series"] != "EQ", len(x["symbol"])))
        return (starts + contains)[:limit]


instruments = Instruments()


# ---------------------------------------------------------------------- watchlists
class Watchlists:
    def __init__(self):
        self.lock = threading.Lock()
        self.lists: list[dict] = []
        if os.path.exists(LISTS_FILE):
            try:
                with open(LISTS_FILE, "r", encoding="utf-8") as fh:
                    self.lists = json.load(fh)
            except Exception:
                self.lists = []

    def save(self):
        tmp = LISTS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self.lists, fh, indent=1)
        os.replace(tmp, LISTS_FILE)

    def all(self):
        return [{**l, "count": len(l["keys"])} for l in self.lists]

    def get(self, lid: str):
        return next((l for l in self.lists if l["id"] == lid), None)

    def create(self, name: str, keys: list[str]):
        with self.lock:
            lst = {"id": uuid.uuid4().hex[:8], "name": name or "My list", "keys": list(dict.fromkeys(keys)),
                   "created": time.time()}
            self.lists.append(lst)
            self.save()
            return lst

    def update(self, lid: str, name: str | None = None, keys: list[str] | None = None):
        with self.lock:
            l = self.get(lid)
            if not l:
                return None
            if name:
                l["name"] = name
            if keys is not None:
                l["keys"] = list(dict.fromkeys(keys))
            self.save()
            return l

    def delete(self, lid: str):
        with self.lock:
            self.lists = [l for l in self.lists if l["id"] != lid]
            self.save()


watchlists = Watchlists()


def parse_symbols(text: str) -> tuple[list[str], list[str]]:
    """Parse pasted/uploaded symbols. Supports one-per-line, comma separated, CSV with a
    'Symbol' column, ISINs, NSE:XYZ (TradingView export), XYZ.NS and XYZ-EQ."""
    text = (text or "").lstrip("﻿")
    tokens: list[str] = []
    first = text.splitlines()[0] if text.strip() else ""
    if "," in first and re.search(r"symbol|isin", first, re.I):
        rdr = csv.DictReader(io.StringIO(text))
        cols = {c.lower().strip(): c for c in (rdr.fieldnames or [])}
        col = cols.get("symbol") or cols.get("trading symbol") or cols.get("tradingsymbol") or cols.get("isin") \
            or cols.get("isin code")
        for row in rdr:
            v = (row.get(col) or "").strip() if col else ""
            if v:
                tokens.append(v)
    else:
        for t in re.split(r"[,\n\r\t; ]+", text):
            t = t.strip()
            if not t or t.startswith("###"):
                continue
            tokens.append(t)
    keys, missing = [], []
    for t in tokens:
        it = instruments.resolve_token(t)
        if it:
            keys.append(it["key"])
        else:
            missing.append(t)
    return list(dict.fromkeys(keys)), missing


def fetch_index(name: str) -> tuple[list[str], list[str]]:
    f = INDEX_PRESETS.get(name)
    if not f:
        raise ValueError("Unknown index")
    last_err = None
    for u in INDEX_URLS:
        try:
            r = httpx.get(u.format(f=f), headers=UA, timeout=20, follow_redirects=True)
            if r.status_code == 200 and "Symbol" in r.text[:500]:
                return parse_symbols(r.text)
            last_err = f"HTTP {r.status_code}"
        except Exception as e:
            last_err = str(e)
    raise RuntimeError(f"Could not download {name} constituents ({last_err}). "
                       f"Download the CSV from niftyindices.com and upload it instead.")
