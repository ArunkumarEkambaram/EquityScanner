"""Market data service: cached history + today's candles + quotes, built into any timeframe."""
from __future__ import annotations

import asyncio
import time
from collections import defaultdict

import numpy as np

from . import timeframes as T
from .config import settings
from .store import Store
from .timeframes import BASES, clock, get_tf, resample

EMPTY = np.empty((0, 6))
TF30 = T.TIMEFRAMES["30m"]
TFD = T.TIMEFRAMES["1D"]


def merge(a: np.ndarray | None, b: np.ndarray | None) -> np.ndarray:
    if a is None or len(a) == 0:
        return b if b is not None else EMPTY
    if b is None or len(b) == 0:
        return a
    c = np.vstack([a, b])[::-1]
    _, idx = np.unique(c[:, 0], return_index=True)  # first occurrence in reversed = last in original
    return c[idx]


def _date(day: int) -> str:
    return T.day_to_date(day).isoformat()


class MarketData:
    def __init__(self, store: Store):
        self.store = store
        self.provider = None
        self.mode = "demo"
        self.today: dict[str, dict] = {}
        self.quotes: dict[str, dict] = {}
        self._locks: dict = defaultdict(asyncio.Lock)
        self.live_keys: set[str] = set()   # keys whose today-candles are maintained by the live feed

    def set_provider(self, provider, mode: str):
        self.provider = provider
        self.mode = mode
        self.today.clear()
        self.quotes.clear()
        self.live_keys.clear()

    # ------------------------------------------------------------------ history
    def _lookback(self, base: str) -> int:
        h = settings.get("history") or {}
        return int({"1m": h.get("days_1m", 12), "30m": h.get("days_30m", 85),
                    "1d": h.get("days_1d", 3600)}[base])

    async def ensure_hist(self, key: str, base: str) -> np.ndarray:
        """Historical base candles up to yesterday (cached, fetched incrementally)."""
        cfg = BASES[base]
        today = T.today_day()
        yday = today - 1
        lookback = self._lookback(base)
        window_start = today - lookback
        arr, fu = self.store.get(self.mode, key, base)
        if arr is not None and fu is not None and fu >= yday:
            return arr
        async with self._locks[(key, base)]:
            arr, fu = self.store.get(self.mode, key, base)
            if arr is not None and fu is not None and fu >= yday:
                return arr
            start = window_start if (arr is None or fu is None) else max(fu + 1, window_start)
            rows = []
            d = start
            chunk = min(cfg["chunk"], lookback + 1)
            while d <= yday:
                end = min(d + chunk - 1, yday)
                rows.extend(await self.provider.historical(key, cfg["unit"], cfg["interval"], _date(end), _date(d)))
                d = end + 1
            new = np.asarray(rows, dtype=np.float64).reshape(-1, 6) if rows else EMPTY
            merged = merge(arr, new)
            if len(merged):
                merged = merged[merged[:, 0] >= T.day_start(window_start)]
            self.store.put(self.mode, key, base, merged, yday)
            return merged

    # ------------------------------------------------------------------ today
    def today_arr(self, key: str) -> np.ndarray:
        t = self.today.get(key)
        if t and t["day"] == T.today_day():
            return t["arr"]
        return EMPTY

    async def ensure_today(self, key: str, max_age: float = 60) -> np.ndarray:
        day = T.today_day()
        now = clock.now()
        t = self.today.get(key)
        if t and t["day"] == day and (key in self.live_keys or now - t["fetched"] < max_age):
            return t["arr"]
        if not T.is_weekday(day) or now < T.session_open(day):
            self.today[key] = {"day": day, "arr": EMPTY, "fetched": now}
            return EMPTY
        async with self._locks[(key, "today")]:
            t = self.today.get(key)
            if t and t["day"] == day and (key in self.live_keys or clock.now() - t["fetched"] < max_age):
                return t["arr"]
            rows = await self.provider.intraday(key, "minutes", 1)
            rest = np.asarray(rows, dtype=np.float64).reshape(-1, 6) if rows else EMPTY
            if len(rest):
                rest = rest[(rest[:, 0] >= T.day_start(day)) & (rest[:, 0] < T.day_start(day + 1))]
            t = self.today.get(key)
            if t and t["day"] == day and len(t["arr"]) and len(rest):
                # keep live-built candles newer than the REST data
                live_part = t["arr"][t["arr"][:, 0] > rest[-1, 0]]
                rest = np.vstack([rest, live_part]) if len(live_part) else rest
            elif t and t["day"] == day and len(t["arr"]) and not len(rest):
                rest = t["arr"]
            self.today[key] = {"day": day, "arr": rest, "fetched": clock.now()}
            if clock.now() >= T.session_close(day) + 60:
                self.persist_today(key)
            return rest

    def persist_today(self, key: str):
        """After the close, fold today's 1-minute candles into the cached 1m/30m/1d history so
        tomorrow needs no historical request for this stock."""
        day = T.today_day()
        t = self.today.get(key)
        if not t or t["day"] != day or not len(t["arr"]) or t.get("persisted"):
            return
        arr = t["arr"]
        if arr[-1, 0] < T.session_close(day) - 120 or clock.now() < T.session_close(day) + 60:
            return  # incomplete session data
        for base, data in (("1m", arr), ("30m", resample(arr, TF30)), ("1d", resample(arr, TFD))):
            hist, fu = self.store.get(self.mode, key, base)
            if hist is None or fu is None:
                continue
            new_fu = day if not any(T.is_weekday(x) for x in range(fu + 1, day)) else fu
            merged = merge(hist, data)
            merged = merged[merged[:, 0] >= T.day_start(day - self._lookback(base))]
            self.store.put(self.mode, key, base, merged, max(fu, new_fu))
        t["persisted"] = True

    def set_today(self, key: str, arr: np.ndarray):
        self.today[key] = {"day": T.today_day(), "arr": arr, "fetched": clock.now()}

    # ------------------------------------------------------------------ quotes
    async def bulk_quotes(self, keys: list[str], max_age: float = 30) -> dict:
        now = time.time()
        need = [k for k in keys if now - self.quotes.get(k, {}).get("t", 0) > max_age]
        if need:
            q = await self.provider.ohlc_quotes(need, "1d")
            for k, v in q.items():
                v["t"] = now
                self.quotes[k] = v
                try:
                    self._absorb_daily(k, v)
                except Exception:
                    pass
        return {k: self.quote_info(k) for k in keys if k in self.quotes}

    def _absorb_daily(self, key: str, q: dict):
        """Advance the cached daily history with quote bars, avoiding a per-stock request
        when the cache is only a session or two behind."""
        arr, fu = self.store.get(self.mode, key, "1d")
        if arr is None or fu is None:
            return
        today = T.today_day()
        yday = today - 1
        if fu >= yday:
            return
        rows = []
        for b in (q.get("prev"), q.get("live")):
            if not b or not b.get("ts") or b.get("open") is None:
                continue
            d = T.ist_day(b["ts"])
            if fu < d < today:
                if any(T.is_weekday(x) for x in range(fu + 1, d)):
                    return  # a gap we cannot verify: let ensure_hist fetch it
                rows.append([T.day_start(d), b["open"], b["high"], b["low"], b["close"], b["volume"] or 0])
                fu = d
        if any(T.is_weekday(x) for x in range(fu + 1, today)):
            if not rows:
                return
        else:
            fu = yday
        new = np.asarray(rows, dtype=np.float64).reshape(-1, 6) if rows else EMPTY
        self.store.put(self.mode, key, "1d", merge(arr, new), fu)

    def quote_info(self, key: str) -> dict | None:
        q = self.quotes.get(key)
        if not q:
            return None
        live, prev = q.get("live"), q.get("prev")
        ltp = q.get("ltp")
        t = self.today.get(key)
        if key in self.live_keys and t and len(t["arr"]):
            ltp = float(t["arr"][-1, 4])
        prev_close = None
        if prev and live and prev.get("ts") and live.get("ts") and T.ist_day(prev["ts"]) < T.ist_day(live["ts"]):
            prev_close = prev.get("close")
        elif prev and not live:
            prev_close = prev.get("close")
        if prev_close is None:
            arr, _ = self.store.get(self.mode, key, "1d")
            if arr is not None and len(arr):
                lday = T.ist_day(live["ts"]) if live and live.get("ts") else T.today_day()
                older = arr[arr[:, 0] < T.day_start(lday)]
                if len(older):
                    prev_close = float(older[-1, 4])
        if prev_close is None and q.get("cp"):
            prev_close = q["cp"]
        chg = ((ltp - prev_close) / prev_close * 100) if (ltp and prev_close) else None
        return {
            "ltp": ltp, "prev_close": prev_close, "chg_pct": round(chg, 2) if chg is not None else None,
            "vol": (live or {}).get("volume") or 0, "vol_prev": (prev or {}).get("volume") or 0,
        }

    async def daily_today(self, key: str, max_age: float = 60) -> np.ndarray:
        """Today's daily candle (1 x 6) or empty."""
        day = T.today_day()
        t = self.today.get(key)
        if t and t["day"] == day and len(t["arr"]) and (key in self.live_keys or clock.now() - t["fetched"] < max_age):
            return resample(t["arr"], TFD)
        if not T.is_weekday(day) or clock.now() < T.session_open(day):
            return EMPTY
        q = self.quotes.get(key)
        if not q or time.time() - q.get("t", 0) > max_age:
            await self.bulk_quotes([key], max_age)
            q = self.quotes.get(key)
        live = (q or {}).get("live")
        if live and live.get("ts") and T.ist_day(live["ts"]) == day and live.get("open"):
            return np.array([[T.day_start(day), live["open"], live["high"], live["low"], live["close"],
                              live.get("volume") or 0]], dtype=np.float64)
        return EMPTY

    # ------------------------------------------------------------------ TF arrays
    async def get_tf(self, key: str, tf_code: str, max_age: float = 60) -> np.ndarray:
        tf = get_tf(tf_code)
        hist = await self.ensure_hist(key, tf.base)
        t0 = T.day_start(T.today_day())
        hist = hist[hist[:, 0] < t0] if len(hist) else EMPTY
        if tf.kind == "min":
            td = await self.ensure_today(key, max_age)
            if tf.base == "30m" and len(td):
                td = resample(td, TF30)
            combined = np.vstack([hist, td]) if len(td) else hist
            return combined if tf.code == tf.base else resample(combined, tf)
        bar = await self.daily_today(key, max_age)
        combined = np.vstack([hist, bar]) if len(bar) else hist
        return combined if tf.kind == "D" else resample(combined, tf)

    def get_tf_cached(self, key: str, tf_code: str) -> np.ndarray | None:
        """Synchronous build from what is already cached (used by the live loop). None if missing."""
        tf = get_tf(tf_code)
        hist, _ = self.store.get(self.mode, key, tf.base)
        if hist is None:
            return None
        t0 = T.day_start(T.today_day())
        hist = hist[hist[:, 0] < t0] if len(hist) else EMPTY
        td = self.today_arr(key)
        if tf.kind == "min":
            if tf.base == "30m" and len(td):
                td = resample(td, TF30)
            combined = np.vstack([hist, td]) if len(td) else hist
            return combined if tf.code == tf.base else resample(combined, tf)
        bar = resample(td, TFD) if len(td) else EMPTY
        combined = np.vstack([hist, bar]) if len(bar) else hist
        return combined if tf.kind == "D" else resample(combined, tf)
