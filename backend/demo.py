"""Demo provider: deterministic synthetic NSE-like data so the app works without an Upstox token.

It mimics the subset of UpstoxClient used by the app and simulates an open market by
shifting the clock to the most recent weekday 13:00 IST when the real market is closed.
"""
from __future__ import annotations

import asyncio
import random
import zlib
from datetime import date as _date
from functools import lru_cache

import numpy as np

from . import timeframes as T
from .timeframes import SESSION_MINUTES, clock

START_DAY = T.date_to_day(_date(2014, 1, 1))


class _NoLimiter:
    def status(self):
        return {"demo": True}

    def set_limits(self, *a):
        pass


def _seed(key: str, extra: int = 0) -> int:
    return (zlib.crc32(key.encode()) * 1000003 + extra) % (2**32)


@lru_cache(maxsize=4096)
def _daily(key: str, last_day: int):
    """Daily OHLCV for all weekdays from START_DAY to last_day (inclusive)."""
    days = np.array([d for d in range(START_DAY, last_day + 1) if T.is_weekday(d)], dtype=np.int64)
    n = len(days)
    rng = np.random.default_rng(_seed(key))
    # regime-switching drift so the strategy has trends and ranges to find
    drift = np.empty(n)
    i = 0
    while i < n:
        span = int(rng.integers(25, 140))
        drift[i:i + span] = rng.choice([0.0022, 0.0012, 0.0, -0.0008, -0.0018])
        i += span
    vol = rng.uniform(0.011, 0.024)
    rets = drift + rng.normal(0, vol, n)
    end_price = float(np.exp(rng.uniform(np.log(40), np.log(4000))))
    c = np.exp(np.cumsum(rets))
    c = c / c[-1] * end_price
    gap = rng.normal(0, vol * 0.35, n)
    o = np.r_[c[0], c[:-1]] * np.exp(gap)
    wick_h = np.abs(rng.normal(0, vol * 0.55, n))
    wick_l = np.abs(rng.normal(0, vol * 0.55, n))
    h = np.maximum(o, c) * np.exp(wick_h)
    l = np.minimum(o, c) * np.exp(-wick_l)
    base_vol = float(np.exp(rng.uniform(np.log(5e4), np.log(8e6))))
    v = np.round(base_vol * np.exp(rng.normal(0, 0.45, n)) * (1 + 3 * np.abs(rets) / vol * 0.1))
    tick = 0.05
    r2 = lambda x: np.round(x / tick) * tick  # noqa: E731
    return days, r2(o), r2(h), r2(l), r2(c), v, vol


def _day_index(key: str, day: int):
    days, *_ = _daily(key, _last_day())
    i = int(np.searchsorted(days, day))
    return i if i < len(days) and days[i] == day else None


def _last_day():
    d = T.today_day()
    return T.last_weekday_on_or_before(d)


def _minutes_for_day(key: str, day: int) -> np.ndarray:
    """375 one-minute candles for a session day (bridge from day open to close)."""
    days, O, H, L, C, V, vol = _daily(key, _last_day())
    i = _day_index(key, day)
    if i is None:
        return np.empty((0, 6))
    o, h, l, c, v = O[i], H[i], L[i], C[i], V[i]
    rng = np.random.default_rng(_seed(key, day))
    n = SESSION_MINUTES
    steps = rng.normal(0, vol / np.sqrt(n) * 1.1, n)
    w = np.r_[0, np.cumsum(steps)]
    t = np.linspace(0, 1, n + 1)
    bridge = w - t * w[-1]
    path = np.exp(np.log(o) + t * (np.log(c) - np.log(o)) + bridge)
    path = np.clip(path, l, h)
    path[0], path[-1] = o, c
    mo, mc = path[:-1], path[1:]
    wig = np.abs(rng.normal(0, vol / np.sqrt(n) * 0.4, n))
    mh = np.minimum(np.maximum(mo, mc) * np.exp(wig), h)
    ml = np.maximum(np.minimum(mo, mc) * np.exp(-wig), l)
    x = np.linspace(-1, 1, n)
    prof = 0.6 + 1.8 * x ** 2
    mv = np.round(v * prof / prof.sum() * np.exp(rng.normal(0, 0.3, n)))
    ts = T.session_open(day) + np.arange(n) * 60
    tick = 0.05
    r2 = lambda a: np.round(a / tick) * tick  # noqa: E731
    return np.column_stack([ts, r2(mo), r2(mh), r2(ml), r2(mc), mv])


def _today_partial(key: str, now: float) -> np.ndarray:
    day = T.ist_day(now)
    if not T.is_weekday(day) or now < T.session_open(day):
        return np.empty((0, 6))
    m = _minutes_for_day(key, day)
    if not len(m):
        return m
    cut = m[m[:, 0] <= now]
    if len(cut) and now < T.session_close(day):
        # last minute is still forming: shorten it proportionally
        frac = (now - cut[-1, 0]) / 60.0
        last = cut[-1].copy()
        last[4] = round((last[1] + (last[4] - last[1]) * frac) / 0.05) * 0.05
        last[2] = max(last[1], last[4], min(last[2], max(last[1], last[4]) * 1.0005))
        last[3] = min(last[1], last[4], max(last[3], min(last[1], last[4]) * 0.9995))
        last[5] = round(last[5] * frac)
        cut[-1] = last
    return cut


class DemoProvider:
    def __init__(self):
        self.limiter = _NoLimiter()
        self.token_ok = True
        self.last_error = None
        self.requests = 0

    async def close(self):
        pass

    async def profile(self):
        return {"user_name": "Demo user", "email": "", "broker": "DEMO"}

    async def historical(self, key, unit, interval, to_date, from_date):
        self.requests += 1
        await asyncio.sleep(0)
        d0 = T.date_to_day(_date.fromisoformat(from_date))
        d1 = T.date_to_day(_date.fromisoformat(to_date))
        d1 = min(d1, T.today_day() - 1)
        if unit == "days":
            days, o, h, l, c, v, _ = _daily(key, _last_day())
            m = (days >= d0) & (days <= d1)
            ts = days[m] * 86400 - T.IST_OFF
            return np.column_stack([ts, o[m], h[m], l[m], c[m], v[m]]).tolist()
        rows = []
        for d in range(max(d0, START_DAY), d1 + 1):
            if not T.is_weekday(d):
                continue
            m = _minutes_for_day(key, d)
            if interval > 1 and len(m):
                m = T.resample(m, T.TF("x", "x", "min", interval, "1m"))
            rows.append(m)
        if not rows:
            return []
        return np.vstack(rows).tolist()

    async def intraday(self, key, unit, interval):
        self.requests += 1
        await asyncio.sleep(0)
        m = _today_partial(key, clock.now())
        if interval > 1 and len(m):
            m = T.resample(m, T.TF("x", "x", "min", interval, "1m"))
        return m.tolist()

    async def ohlc_quotes(self, keys, interval="1d"):
        self.requests += max(1, len(keys) // 500)
        out = {}
        now = clock.now()
        today = T.ist_day(now)
        for k in keys:
            days, o, h, l, c, v, _ = _daily(k, _last_day())
            part = _today_partial(k, now)
            if len(part):
                live = {"ts": T.day_start(today), "open": float(part[0, 1]), "high": float(part[:, 2].max()),
                        "low": float(part[:, 3].min()), "close": float(part[-1, 4]), "volume": float(part[:, 5].sum())}
                j = len(days) - 2 if days[-1] == today else len(days) - 1
            else:
                j = len(days) - 1
                if days[j] == today:
                    j -= 1
                live = None
            prev = {"ts": int(days[j] * 86400 - T.IST_OFF), "open": float(o[j]), "high": float(h[j]),
                    "low": float(l[j]), "close": float(c[j]), "volume": float(v[j])}
            out[k] = {"ltp": live["close"] if live else prev["close"], "prev": prev, "live": live}
        return out

    async def feed_authorize(self):
        return "demo://feed"


def demo_clock_offset(real_now: float) -> float:
    """If the real market is closed, pretend it is 13:00 IST on the most recent weekday."""
    if T.is_market_open(real_now):
        return 0.0
    day = T.ist_day(real_now)
    if T.is_weekday(day) and real_now >= T.session_close(day):
        target_day = day
    else:
        target_day = T.prev_weekday(day)
    target = T.session_open(target_day) + (13 * 60 - T.SESSION_OPEN_MIN) * 60 + 5
    return target - real_now


def demo_tick(price: float) -> float:
    return max(0.05, round(price * (1 + random.gauss(0, 0.0007)) / 0.05) * 0.05)
