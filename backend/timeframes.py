"""Timeframes, NSE session handling, resampling and bar-close logic.

All timestamps are epoch seconds (UTC). NSE session: 09:15 - 15:30 IST, Mon-Fri.
Exchange holidays are not modelled: a holiday simply has no candles.
"""
from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import datetime, timezone, timedelta

import numpy as np

IST_OFF = 19800                 # +05:30 in seconds
SESSION_OPEN_MIN = 9 * 60 + 15  # 555
SESSION_CLOSE_MIN = 15 * 60 + 30  # 930
SESSION_MINUTES = SESSION_CLOSE_MIN - SESSION_OPEN_MIN  # 375
IST = timezone(timedelta(seconds=IST_OFF))


class Clock:
    """Wall clock with an optional offset (used by demo mode to simulate an open market)."""

    def __init__(self):
        self.offset = 0.0

    def now(self) -> float:
        return time.time() + self.offset


clock = Clock()


# --------------------------------------------------------------------------- days
def ist_day(ts: float) -> int:
    """Days since epoch, counted in IST."""
    return int((ts + IST_OFF) // 86400)


def day_start(day: int) -> int:
    return day * 86400 - IST_OFF


def session_open(day: int) -> int:
    return day_start(day) + SESSION_OPEN_MIN * 60


def session_close(day: int) -> int:
    return day_start(day) + SESSION_CLOSE_MIN * 60


def weekday(day: int) -> int:
    """Monday=0 ... Sunday=6 (1970-01-01 was a Thursday)."""
    return (day + 3) % 7


def is_weekday(day: int) -> bool:
    return weekday(day) < 5


def prev_weekday(day: int) -> int:
    d = day - 1
    while not is_weekday(d):
        d -= 1
    return d


def last_weekday_on_or_before(day: int) -> int:
    d = day
    while not is_weekday(d):
        d -= 1
    return d


def day_to_date(day: int):
    return (datetime(1970, 1, 1) + timedelta(days=day)).date()


def date_to_day(d) -> int:
    return (datetime(d.year, d.month, d.day) - datetime(1970, 1, 1)).days


def today_day(now: float | None = None) -> int:
    return ist_day(clock.now() if now is None else now)


def is_market_open(now: float | None = None) -> bool:
    now = clock.now() if now is None else now
    d = ist_day(now)
    return is_weekday(d) and session_open(d) <= now < session_close(d)


def fmt_ts(ts: float, with_time: bool = True) -> str:
    dt = datetime.fromtimestamp(ts, IST)
    return dt.strftime("%Y-%m-%d %H:%M") if with_time else dt.strftime("%Y-%m-%d")


def parse_ts(s: str) -> int:
    """Parse Upstox ISO timestamp like 2025-01-02T09:15:00+05:30."""
    return int(datetime.fromisoformat(s).timestamp())


# --------------------------------------------------------------------------- TFs
@dataclass(frozen=True)
class TF:
    code: str
    label: str
    kind: str      # 'min' | 'D' | 'W' | 'M'
    minutes: int   # bar length for intraday
    base: str      # '1m' | '30m' | '1d' : stored base series it is built from


TIMEFRAMES: dict[str, TF] = {
    "1m": TF("1m", "1 min", "min", 1, "1m"),
    "3m": TF("3m", "3 min", "min", 3, "1m"),
    "5m": TF("5m", "5 min", "min", 5, "1m"),
    "10m": TF("10m", "10 min", "min", 10, "1m"),
    "15m": TF("15m", "15 min", "min", 15, "1m"),
    "30m": TF("30m", "30 min", "min", 30, "30m"),
    "1h": TF("1h", "1 hour", "min", 60, "30m"),
    "2h": TF("2h", "2 hours", "min", 120, "30m"),
    "4h": TF("4h", "4 hours", "min", 240, "30m"),
    "1D": TF("1D", "1 day", "D", 0, "1d"),
    "1W": TF("1W", "1 week", "W", 0, "1d"),
    "1M": TF("1M", "1 month", "M", 0, "1d"),
}
TF_ORDER = list(TIMEFRAMES.keys())

_ALIASES = {
    "1": "1m", "3": "3m", "5": "5m", "10": "10m", "15": "15m", "30": "30m",
    "60": "1h", "120": "2h", "240": "4h", "D": "1D", "1d": "1D", "W": "1W",
    "1w": "1W", "M": "1M", "1mo": "1M",
}

# Base series definitions: Upstox unit/interval, default lookback (calendar days)
# and the max span of one historical request (Upstox V3 limits).
BASES = {
    "1m": {"unit": "minutes", "interval": 1, "lookback": 12, "chunk": 28},
    "30m": {"unit": "minutes", "interval": 30, "lookback": 85, "chunk": 85},
    "1d": {"unit": "days", "interval": 1, "lookback": 3650, "chunk": 3600},
}


def get_tf(code: str) -> TF:
    code = _ALIASES.get(code, code)
    if code not in TIMEFRAMES:
        raise ValueError(f"Unknown timeframe {code}")
    return TIMEFRAMES[code]


# --------------------------------------------------------------------------- resample
def bucket_start(ts: np.ndarray, tf: TF) -> np.ndarray:
    ts = ts.astype(np.int64)
    t = ts + IST_OFF
    day = t // 86400
    if tf.kind == "min":
        mins = (t % 86400) // 60 - SESSION_OPEN_MIN
        mins = np.maximum(mins, 0)
        b = (mins // tf.minutes) * tf.minutes
        return day * 86400 + (SESSION_OPEN_MIN + b) * 60 - IST_OFF
    if tf.kind == "D":
        return day * 86400 - IST_OFF
    if tf.kind == "W":
        monday = day - (day + 3) % 7
        return monday * 86400 - IST_OFF
    # month
    m = day.astype("datetime64[D]").astype("datetime64[M]").astype("datetime64[D]").astype(np.int64)
    return m * 86400 - IST_OFF


def resample(arr: np.ndarray, tf: TF) -> np.ndarray:
    """arr: N x 6 [ts, o, h, l, c, v] sorted by ts."""
    if arr is None or len(arr) == 0:
        return np.empty((0, 6))
    keys = bucket_start(arr[:, 0], tf)
    idx = np.flatnonzero(np.r_[True, keys[1:] != keys[:-1]])
    last = np.r_[idx[1:] - 1, len(arr) - 1]
    out = np.empty((len(idx), 6))
    out[:, 0] = keys[idx]
    out[:, 1] = arr[idx, 1]
    out[:, 2] = np.maximum.reduceat(arr[:, 2], idx)
    out[:, 3] = np.minimum.reduceat(arr[:, 3], idx)
    out[:, 4] = arr[last, 4]
    out[:, 5] = np.add.reduceat(arr[:, 5], idx)
    return out


def bar_end(start: float, tf: TF) -> int:
    """Epoch second at which the bar that started at `start` closes."""
    start = int(start)
    day = ist_day(start)
    if tf.kind == "min":
        return min(start + tf.minutes * 60, session_close(day))
    if tf.kind == "D":
        return session_close(day)
    if tf.kind == "W":
        monday = day - weekday(day)
        return session_close(monday + 4)
    d = day_to_date(day)
    nxt = datetime(d.year + (d.month == 12), d.month % 12 + 1, 1)
    last = date_to_day(nxt.date()) - 1
    return session_close(last_weekday_on_or_before(last))


def is_bar_closed(start: float, tf: TF, now: float | None = None) -> bool:
    now = clock.now() if now is None else now
    return now >= bar_end(start, tf)


def last_closed_end(tf: TF, now: float | None = None) -> int:
    """End time of the most recent bar boundary that has already passed (for alerts)."""
    now = clock.now() if now is None else now
    day = ist_day(now)
    if tf.kind == "min":
        if is_weekday(day) and session_open(day) < now < session_close(day):
            mins = int((now - session_open(day)) // 60)
            return session_open(day) + (mins // tf.minutes) * tf.minutes * 60
        if is_weekday(day) and now >= session_close(day):
            return session_close(day)
        return session_close(prev_weekday(day))
    if tf.kind == "D":
        if is_weekday(day) and now >= session_close(day):
            return session_close(day)
        return session_close(prev_weekday(day))
    if tf.kind == "W":
        friday = day - weekday(day) + 4
        if friday > day or (friday == day and now < session_close(day)):
            friday -= 7
        return session_close(friday)
    # month: walk back month ends
    d = day_to_date(day)
    for k in range(0, 3):
        y, m = d.year, d.month - k
        while m <= 0:
            m += 12
            y -= 1
        nxt = datetime(y + (m == 12), m % 12 + 1, 1)
        end = session_close(last_weekday_on_or_before(date_to_day(nxt.date()) - 1))
        if end <= now:
            return end
    return 0
