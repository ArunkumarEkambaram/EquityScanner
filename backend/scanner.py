"""Scan jobs: universe -> bulk quotes (price/volume prefilter) -> per-stock strategy on each TF -> filters."""
from __future__ import annotations

import asyncio
import csv
import io
import time
import uuid

import numpy as np

from . import strategy as S
from .config import settings
from .instruments import instruments, watchlists
from .timeframes import TF_ORDER, fmt_ts, get_tf
from .upstox_client import TokenError

DEFAULT_FILTERS = {
    "universe": "all",            # 'all' | list id | 'symbols'
    "symbols": "",
    "timeframes": ["15m"],         # first = primary
    "trend": "any",               # any | up | down | range
    "state": "any",               # any | long | short | flat
    "ema": "any",                 # any | bull | bear
    "signals": [],                # Entry/Exit/Close/LB/LS
    "signal_within": 3,
    "signal_scope": "primary",    # primary | any | all
    "include_forming": False,
    "mtf_align": "none",          # none | trend_up | trend_down | long | short
    "sma_dist_max": None,         # |% distance to SMA| <= x
    "price_min": None, "price_max": None,
    "chg_min": None, "chg_max": None,
    "vol_basis": "today",         # today | prev | avg20
    "vol_min": None,
    "bt_mode": "long",            # Calmar column: backtest 'long' | 'longshort' on the primary TF
    "calmar_min": None,           # Calmar ratio >= x
    "params": None,               # strategy param overrides
}

MIN_BT_YEARS = 0.25   # same rule as the chart's backtest: shorter periods get no CAGR/Calmar

TREND = {"up": 1, "down": -1, "range": 0}
STATE = {"long": 1, "short": -1, "flat": 0}


def _num(v):
    try:
        if v is None or v == "":
            return None
        return float(v)
    except Exception:
        return None


def normalize(f: dict) -> dict:
    out = dict(DEFAULT_FILTERS)
    out.update({k: v for k, v in (f or {}).items() if k in DEFAULT_FILTERS})
    tfs = [get_tf(t).code for t in (out["timeframes"] or ["15m"])]
    out["timeframes"] = list(dict.fromkeys(tfs))
    out["bt_mode"] = "longshort" if out["bt_mode"] == "longshort" else "long"
    for k in ("calmar_min", "sma_dist_max", "price_min", "price_max", "chg_min", "chg_max", "vol_min"):
        out[k] = _num(out[k])
    out["signal_within"] = int(_num(out["signal_within"]) or 0)
    return out


def backtest_summary(arr, tf, p: S.Params, htf_arr, mode: str) -> dict:
    """CAGR / Calmar of the chart's backtest (full history, signal-close fills, settings fee)."""
    out = {"tf": tf.code, "mode": mode, "calmar": None, "cagr": None, "max_dd": None, "trades": 0,
           "years": round((float(arr[-1, 0]) - float(arr[0, 0])) / (365.25 * 86400), 2)}
    if out["years"] < MIN_BT_YEARS:   # not enough history (e.g. intraday TFs): skip the work
        return out
    r, forming = S.run_on_tf(arr, tf, p, htf_arr)
    fee = float(settings.get("backtest", "fee_pct") or 0)
    st = S.backtest(r, mode, "close", fee, forming, curve=False)["stats"]
    out.update({k: st[k] for k in ("calmar", "cagr", "max_dd", "trades", "years", "total_ret")})
    return out


def build_row(md, key: str, arrays: dict, htf_arr, p: S.Params, max_bars: int,
              bt_mode: str | None = None, bt_tf: str | None = None) -> dict:
    """Per-TF summaries for one stock from already-built TF arrays (sync, CPU only).
    bt_mode: also backtest one TF for the Calmar column (bt_tf, default the first/primary TF);
    None skips it."""
    inst = instruments.get(key) or {"symbol": key, "name": ""}
    row = {"key": key, "symbol": inst["symbol"], "name": inst.get("name", ""), "tfs": {}}
    primary = bt_tf or next(iter(arrays), None)
    for code, arr in arrays.items():
        tf = get_tf(code)
        if arr is None or len(arr) == 0:
            row["tfs"][code] = {"tf": code, "empty": True}
            continue
        r, forming = S.run_on_tf(arr, tf, p, htf_arr, max_bars)
        row["tfs"][code] = S.summarize(r, tf, forming)
        if code == "1D":
            row["avg_vol20"] = row["tfs"][code]["avg_vol20"]
        if bt_mode and code == primary:
            row["bt"] = backtest_summary(arr, tf, p, htf_arr, bt_mode)
    q = md.quote_info(key)
    if q:
        row.update({"ltp": q["ltp"], "chg_pct": q["chg_pct"], "vol": q["vol"], "vol_prev": q["vol_prev"],
                    "prev_close": q["prev_close"]})
    else:
        first = next((s for s in row["tfs"].values() if not s.get("empty")), None)
        row.update({"ltp": first["close"] if first else None, "chg_pct": None, "vol": None, "vol_prev": None})
    if key in getattr(md, "live_keys", ()):
        td = md.today_arr(key)
        if len(td):
            row["ltp"] = float(td[-1, 4])
    row["updated"] = time.time()
    return row


async def compute_row(md, key: str, tfs: list[str], p: S.Params, max_age: float, max_bars: int,
                      need_avg20: bool = False, bt_mode: str | None = None, bt_tf: str | None = None) -> dict:
    arrays = {code: await md.get_tf(key, code, max_age) for code in tfs}
    htf_arr = None if p.use_current_tf else await md.get_tf(key, p.htf, max_age)
    row = await asyncio.to_thread(build_row, md, key, arrays, htf_arr, p, max_bars, bt_mode, bt_tf)
    if need_avg20 and "avg_vol20" not in row:
        d = await md.get_tf(key, "1D", max_age)
        if len(d):
            row["avg_vol20"] = float(np.mean(d[-20:, 5]))
    return row


def compute_row_cached(md, key: str, tfs: list[str], p: S.Params, max_bars: int,
                       bt_mode: str | None = None, bt_tf: str | None = None) -> dict | None:
    arrays = {}
    for code in tfs:
        a = md.get_tf_cached(key, code)
        if a is None:
            return None
        arrays[code] = a
    htf_arr = None if p.use_current_tf else md.get_tf_cached(key, p.htf)
    return build_row(md, key, arrays, htf_arr, p, max_bars, bt_mode, bt_tf)


def prefilter(q: dict | None, f: dict) -> bool:
    if q is None:
        return True
    ltp = q.get("ltp")
    if ltp is not None:
        if f["price_min"] is not None and ltp < f["price_min"]:
            return False
        if f["price_max"] is not None and ltp > f["price_max"]:
            return False
    chg = q.get("chg_pct")
    if chg is not None:
        if f["chg_min"] is not None and chg < f["chg_min"]:
            return False
        if f["chg_max"] is not None and chg > f["chg_max"]:
            return False
    if f["vol_min"] is not None and f["vol_basis"] in ("today", "prev"):
        v = q.get("vol") if f["vol_basis"] == "today" else q.get("vol_prev")
        if v is not None and v < f["vol_min"]:
            return False
    return True


def _view(s: dict, f: dict) -> dict:
    return s["live"] if f["include_forming"] else s["conf"]


def _sig_ok(s: dict, f: dict) -> bool:
    v = _view(s, f)
    for name in f["signals"]:
        ago = v["sig"].get(name)
        if ago is not None and ago < max(1, f["signal_within"]):
            return True
    return False


def passes(row: dict, f: dict) -> bool:
    if not prefilter({"ltp": row.get("ltp"), "chg_pct": row.get("chg_pct"), "vol": row.get("vol"),
                      "vol_prev": row.get("vol_prev")}, f):
        return False
    if f["vol_min"] is not None and f["vol_basis"] == "avg20":
        if (row.get("avg_vol20") or 0) < f["vol_min"]:
            return False
    tfs = [row["tfs"].get(t) for t in f["timeframes"]]
    if any(s is None or s.get("empty") for s in tfs):
        return False
    p = tfs[0]
    pv = _view(p, f)
    if f["trend"] != "any" and pv["trend"] != TREND[f["trend"]]:
        return False
    if f["state"] != "any" and pv["state"] != STATE[f["state"]]:
        return False
    if f["ema"] != "any" and pv["ema_bull"] != (f["ema"] == "bull"):
        return False
    if f["sma_dist_max"] is not None:
        if p.get("dist_sma") is None or abs(p["dist_sma"]) > f["sma_dist_max"]:
            return False
    if f["calmar_min"] is not None:
        c = (row.get("bt") or {}).get("calmar")
        if c is None or c < f["calmar_min"]:
            return False
    if f["signals"]:
        if f["signal_scope"] == "primary":
            ok = _sig_ok(p, f)
        elif f["signal_scope"] == "any":
            ok = any(_sig_ok(s, f) for s in tfs)
        else:
            ok = all(_sig_ok(s, f) for s in tfs)
        if not ok:
            return False
    a = f["mtf_align"]
    if a != "none":
        for s in tfs:
            v = _view(s, f)
            if a == "trend_up" and v["trend"] != 1:
                return False
            if a == "trend_down" and v["trend"] != -1:
                return False
            if a == "long" and v["state"] != 1:
                return False
            if a == "short" and v["state"] != -1:
                return False
    return True


class ScanJob:
    def __init__(self, filters: dict, keys: list[str] | None = None, keep_all: bool = False,
                 max_age: float | None = None, kind: str = "scan"):
        """keys: explicit universe (overrides filters['universe']); keep_all: return every row
        (used by the chart's watchlist panel); max_age: intraday refresh age override."""
        self.id = uuid.uuid4().hex[:10]
        self.explicit_keys = keys
        self.keep_all = keep_all
        self.max_age = max_age
        self.kind = kind
        self.f = normalize(filters)
        self.params = S.Params.from_dict({**(settings.get("strategy") or {}), **(self.f.get("params") or {})})
        self.status = "queued"
        self.phase = ""
        self.total = 0
        self.done = 0
        self.prefiltered_out = 0
        self.errors = 0
        self.last_error = None
        self.results: dict[str, dict] = {}
        self.started = time.time()
        self.finished = None
        self.cancelled = False
        self.version = 0
        self.task: asyncio.Task | None = None
        self.bt_mode = self.f["bt_mode"]
        # Calmar needs >= 3 months of history: the chart's watchlist panel (board job) backtests
        # 1D when the chart is on an intraday timeframe. The Scanner uses its primary TF.
        tfs = self.f["timeframes"]
        self.bt_tf = tfs[0] if kind != "board" or tfs[0] in ("1D", "1W", "1M") else "1D"
        self.row_tfs = tfs + ([self.bt_tf] if self.bt_tf not in tfs else [])

    def keys_for_universe(self) -> list[str]:
        if self.explicit_keys is not None:
            return list(dict.fromkeys(self.explicit_keys))
        u = self.f["universe"]
        if u == "all":
            return instruments.universe()
        if u == "symbols":
            from .instruments import parse_symbols
            keys, _ = parse_symbols(self.f.get("symbols") or "")
            return keys
        lst = watchlists.get(u)
        return list(lst["keys"]) if lst else []

    async def run(self, md):
        self.status = "running"
        try:
            keys = self.keys_for_universe()
            self.total = len(keys)
            f = self.f
            # 1) quotes for price/volume/change prefilter (500 symbols per request)
            self.phase = "quotes"
            quotes = {}
            for i in range(0, len(keys), 500):
                if self.cancelled:
                    break
                try:
                    quotes.update(await md.bulk_quotes(keys[i:i + 500]))
                except TokenError:
                    raise
                except Exception as e:
                    self.errors += 1
                    self.last_error = str(e)
            todo = keys if self.keep_all else [k for k in keys if prefilter(quotes.get(k), f)]
            self.prefiltered_out = len(keys) - len(todo)
            self.done = self.prefiltered_out
            # 2) strategy per stock
            self.phase = "scanning"
            sem = asyncio.Semaphore(max(1, int(settings.get("concurrency") or 8)))
            max_age = self.max_age or float(settings.get("scanner", "intraday_max_age") or 60)
            max_bars = int(settings.get("scanner", "max_bars") or 600)
            need_avg20 = f["vol_min"] is not None and f["vol_basis"] == "avg20"

            async def one(k):
                async with sem:
                    if self.cancelled:
                        return
                    try:
                        row = await compute_row(md, k, self.row_tfs, self.params, max_age, max_bars, need_avg20,
                                                self.bt_mode, self.bt_tf)
                        if self.keep_all or passes(row, f):
                            self.results[k] = row
                            self.version += 1
                    except TokenError:
                        self.cancelled = True
                        raise
                    except Exception as e:
                        self.errors += 1
                        self.last_error = f"{k}: {e}"
                    finally:
                        self.done += 1

            results = await asyncio.gather(*(one(k) for k in todo), return_exceptions=True)
            for r in results:
                if isinstance(r, TokenError):
                    raise r
            self.status = "cancelled" if self.cancelled else "done"
        except TokenError as e:
            self.status = "error"
            self.last_error = str(e)
        except Exception as e:
            self.status = "error"
            self.last_error = str(e)
        finally:
            self.phase = ""
            self.finished = time.time()
            self.version += 1

    def snapshot(self, since: int = -1, include_results: bool = True) -> dict:
        el = (self.finished or time.time()) - self.started
        rate = (self.done - self.prefiltered_out) / el if el > 0 else 0
        remaining = self.total - self.done
        out = {
            "id": self.id, "status": self.status, "phase": self.phase, "total": self.total, "done": self.done,
            "prefiltered_out": self.prefiltered_out, "matches": len(self.results), "errors": self.errors,
            "last_error": self.last_error, "elapsed": round(el, 1),
            "eta": round(remaining / rate, 0) if rate > 0 and self.status == "running" else None,
            "filters": self.f, "params": self.params.to_dict(), "version": self.version,
        }
        if include_results and since < self.version:
            out["results"] = list(self.results.values())
        return out

    def to_csv(self) -> str:
        buf = io.StringIO()
        w = csv.writer(buf)
        tfs = self.f["timeframes"]
        from .fundamentals import fundamentals
        fund = {r["symbol"]: (fundamentals.stale(r["symbol"]) or {}).get("data") for r in self.results.values()}
        with_fund = any(fund.values())
        head = ["Symbol", "Name", "LTP", "Chg%", "Volume", f"Calmar ({tfs[0]})", f"CAGR% ({tfs[0]})",
                f"Max DD% ({tfs[0]})"]
        if with_fund:   # only what was already fetched on screen; exporting never fetches
            head += ["Mkt cap (Cr)", "P/E", "ROCE%", "ROE%", "D/E", "Promoter%"]
        for t in tfs:
            head += [f"{t} Trend", f"{t} State", f"{t} Last signal", f"{t} Bars ago", f"{t} Dist SMA%"]
        w.writerow(head)
        names = {1: "Up", -1: "Down", 0: "Range"}
        states = {1: "Entry", -1: "Exit", 0: "Flat"}
        for r in sorted(self.results.values(), key=lambda x: x["symbol"]):
            bt = r.get("bt") or {}
            line = [r["symbol"], r.get("name"), r.get("ltp"), r.get("chg_pct"), r.get("vol"),
                    bt.get("calmar"), bt.get("cagr"), bt.get("max_dd")]
            if with_fund:
                fd = fund.get(r["symbol"]) or {}
                line += [fd.get(k) for k in ("mcap", "pe", "roce", "roe", "de", "promoter")]
            for t in tfs:
                s = r["tfs"].get(t) or {}
                v = (s.get("live") if self.f["include_forming"] else s.get("conf")) or {}
                last = v.get("last") or {}
                line += [names.get(v.get("trend"), ""), states.get(v.get("state"), ""), last.get("type", ""),
                         last.get("ago", ""), s.get("dist_sma")]
            w.writerow(line)
        return buf.getvalue()


class ScanManager:
    def __init__(self, md):
        self.md = md
        self.jobs: dict[str, ScanJob] = {}
        self.current: ScanJob | None = None

        self.board: ScanJob | None = None

    def start(self, filters: dict) -> ScanJob:
        if self.current and self.current.status == "running":
            self.current.cancelled = True
        job = ScanJob(filters)
        self.current = job
        return self._launch(job)

    def start_board(self, keys: list[str], tf: str, params: dict | None, max_age: float,
                    bt_mode: str = "long") -> ScanJob:
        """Background job for the chart's watchlist panel: every stock, one timeframe, no filters.
        It never replaces the Scanner page's current scan."""
        if self.board and self.board.status in ("running", "queued"):
            self.board.cancelled = True
        job = ScanJob({"timeframes": [tf], "params": params, "bt_mode": bt_mode}, keys=keys, keep_all=True,
                      max_age=max_age, kind="board")
        self.board = job
        return self._launch(job)

    def _launch(self, job: ScanJob) -> ScanJob:
        self.jobs[job.id] = job
        job.task = asyncio.create_task(job.run(self.md))
        # keep only the last 12 jobs (never drop the active scan or board)
        keep = {j.id for j in (self.current, self.board) if j}
        for jid in list(self.jobs)[:-12]:
            if jid not in keep:
                self.jobs.pop(jid, None)
        return job

    def get(self, jid: str) -> ScanJob | None:
        return self.jobs.get(jid)

    def live_targets(self) -> list[str]:
        j = self.current
        return list(j.results.keys()) if j else []


def tf_list():
    return [{"code": c, "label": get_tf(c).label} for c in TF_ORDER]


__all__ = ["ScanManager", "compute_row", "normalize", "passes", "tf_list", "fmt_ts"]
