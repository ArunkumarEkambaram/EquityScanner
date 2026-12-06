"""Cross-check the vectorised strategy against a literal bar-by-bar translation of the Pine code."""
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from backend import strategy as S  # noqa: E402
from backend import timeframes as T  # noqa: E402


def make_data(n=900, seed=1):
    rng = np.random.default_rng(seed)
    c = 100 * np.exp(np.cumsum(rng.normal(0.0005, 0.015, n) + np.sin(np.arange(n) / 40) * 0.004))
    o = np.r_[c[0], c[:-1]] * (1 + rng.normal(0, 0.003, n))
    h = np.maximum(o, c) * (1 + np.abs(rng.normal(0, 0.006, n)))
    l = np.minimum(o, c) * (1 - np.abs(rng.normal(0, 0.006, n)))
    v = rng.integers(1000, 10000, n).astype(float)
    ts = T.session_open(20000) + np.arange(n) * 60  # dummy minute stamps
    return np.column_stack([ts, o, h, l, c, v])


def pine_reference(arr, p):
    """Literal translation, one bar at a time, with Pine na semantics."""
    o, h, l, c = arr[:, 1], arr[:, 2], arr[:, 3], arr[:, 4]
    n = len(c)
    nan = float("nan")

    def isna(x):
        return x is None or (isinstance(x, float) and math.isnan(x))

    ema1 = [nan] * n
    ema2 = [nan] * n
    atr = [nan] * n
    out = []
    cond_prev = None
    f2_prev = trend_prev = nan
    for i in range(n):
        for arrv, ln in ((ema1, p.ema_fast1), (ema2, p.ema_fast2)):
            a = 2 / (ln + 1)
            if i >= ln - 1:
                arrv[i] = sum(c[i - ln + 1:i + 1]) / ln if isna(arrv[i - 1] if i else nan) else a * c[i] + (1 - a) * arrv[i - 1]
        tr = h[i] - l[i] if i == 0 else max(h[i] - l[i], abs(h[i] - c[i - 1]), abs(l[i] - c[i - 1]))
        L = p.sma_len
        if i >= L - 1:
            if isna(atr[i - 1] if i else nan):
                trs = []
                for k in range(i - L + 1, i + 1):
                    trs.append(h[k] - l[k] if k == 0 else max(h[k] - l[k], abs(h[k] - c[k - 1]), abs(l[k] - c[k - 1])))
                atr[i] = sum(trs) / L
            else:
                atr[i] = (tr + (L - 1) * atr[i - 1]) / L
        trend = sum(c[i - L + 1:i + 1]) / L if i >= L - 1 else nan
        basis = atr[i] * p.range_len
        top, bot = trend + basis, trend - basis

        def ge(a, b):
            return not (isna(a) or isna(b)) and a >= b

        def le(a, b):
            return not (isna(a) or isna(b)) and a <= b

        def gt(a, b):
            return not (isna(a) or isna(b)) and a > b

        def lt(a, b):
            return not (isna(a) or isna(b)) and a < b

        rng = (le(o[i], top) or le(c[i], top)) and (ge(o[i], bot) or ge(c[i], bot))
        d = 0 if rng else (1 if ge(c[i], trend) else -1)
        f1, f2 = ema1[i], ema2[i]
        buyC = d == 1 and gt(f1, f2)
        sellC = d == -1 and lt(f1, f2)
        closeC = (d == 1 and lt(f1, f2)) or (d == -1 and gt(f1, f2))
        prev = 0 if cond_prev is None else cond_prev
        if prev != 1 and buyC:
            cond = 1
        elif prev != -1 and sellC:
            cond = -1
        elif prev != 0 and closeC:
            cond = 0
        else:
            cond = prev
        buy = cond == 1 and prev != 1
        sell = cond == -1 and prev != -1
        close = prev != 0 and closeC
        gx = gt(f2, trend) and le(f2_prev, trend_prev)
        dx = lt(f2, trend) and ge(f2_prev, trend_prev)
        out.append((d, cond, buy, sell, close, gx, dx))
        cond_prev = cond
        f2_prev, trend_prev = f2, trend
    return out


def test_matches_reference():
    arr = make_data()
    p = S.Params()
    r = S.compute(arr, p)
    ref = pine_reference(arr, p)
    for i, (d, cond, buy, sell, close, gx, dx) in enumerate(ref):
        assert r["dir"][i] == d, i
        assert r["cond"][i] == cond, i
        assert bool(r["buy"][i]) == buy, i
        assert bool(r["sell"][i]) == sell, i
        assert bool(r["close"][i]) == close, i
        assert bool(r["gx"][i]) == gx, i
        assert bool(r["dx"][i]) == dx, i
    assert r["buy"].sum() > 0 and r["sell"].sum() > 0 and r["close"].sum() > 0


def test_resample_session_anchor():
    day = T.date_to_day(__import__("datetime").date(2025, 1, 6))  # Monday
    ts = T.session_open(day) + np.arange(375) * 60
    arr = np.column_stack([ts, np.ones(375), np.ones(375) * 2, np.zeros(375), np.ones(375), np.ones(375)])
    h4 = T.resample(arr, T.get_tf("4h"))
    assert len(h4) == 2 and h4[0, 5] == 240 and h4[1, 5] == 135
    h1 = T.resample(arr, T.get_tf("1h"))
    assert len(h1) == 7 and T.fmt_ts(h1[-1, 0]) == "2025-01-06 15:15"
    m30 = T.resample(arr, T.get_tf("30m"))
    assert len(m30) == 13
    assert T.bar_end(h4[1, 0], T.get_tf("4h")) == T.session_close(day)


def test_backtest_runs():
    arr = make_data()
    r = S.compute(arr, S.Params())
    for mode in ("long", "longshort"):
        for fill in ("close", "next_open"):
            bt = S.backtest(r, mode, fill)
            assert bt["stats"]["trades"] > 0
            assert len(bt["equity"]) == len(arr)
