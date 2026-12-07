"""Exact Python port of the 'Equity Scanner' Pine Script v5 indicator, plus summaries and backtest.

Pine semantics reproduced:
  * ta.ema / ta.rma are seeded with the SMA of the first `length` values (na before).
  * ta.atr = ta.rma(true range), first bar TR = high - low.
  * Comparisons with na are false (numpy NaN comparisons are False as well).
  * f_condition is a state carried bar to bar (f_condition[1] = previous bar's final value).
  * ta.crossover(a, b): a > b and a[1] <= b[1].
"""
from __future__ import annotations

from dataclasses import dataclass, asdict, field

import numpy as np

from .timeframes import TF, bar_end, clock, get_tf, resample

SIGNAL_TYPES = ["Entry", "Exit", "Close", "LB", "LS"]

# Colours from the Pine script
C_ORANGE = "#f57f17"
C_GREEN = "#006400"
C_GREEN_LIGHT = "#388e3c"
C_RED = "#8B0000"
C_RED_LIGHT = "#b71c1c"


@dataclass
class Params:
    src: str = "close"            # close | open | high | low | hl2 | hlc3 | ohlc4
    ema_fast1: int = 10
    ema_fast2: int = 20
    sma_len: int = 40
    range_len: float = 0.618
    use_current_tf: bool = True   # i_currentT
    htf: str = "1D"               # i_tf (used when use_current_tf is False)

    @classmethod
    def from_dict(cls, d: dict | None) -> "Params":
        p = cls()
        if not d:
            return p
        for k in asdict(p):
            if k in d and d[k] is not None and d[k] != "":
                cur = getattr(p, k)
                v = d[k]
                if isinstance(cur, bool):
                    v = v if isinstance(v, bool) else str(v).lower() in ("1", "true", "yes", "on")
                elif isinstance(cur, int):
                    v = int(float(v))
                elif isinstance(cur, float):
                    v = float(v)
                else:
                    v = str(v)
                setattr(p, k, v)
        p.ema_fast1 = max(1, p.ema_fast1)
        p.ema_fast2 = max(1, p.ema_fast2)
        p.sma_len = max(1, p.sma_len)
        return p

    def to_dict(self):
        return asdict(self)


# --------------------------------------------------------------------------- indicators
def sma(x: np.ndarray, n: int) -> np.ndarray:
    out = np.full(len(x), np.nan)
    if len(x) < n:
        return out
    c = np.cumsum(np.insert(x, 0, 0.0))
    out[n - 1:] = (c[n:] - c[:-n]) / n
    return out


def _seeded_recursive(x: np.ndarray, n: int, alpha: float) -> np.ndarray:
    """Pine ema/rma: na until bar n-1, seeded with SMA(n), then alpha*x + (1-alpha)*prev."""
    out = np.full(len(x), np.nan)
    if len(x) < n:
        return out
    prev = float(np.mean(x[:n]))
    out[n - 1] = prev
    a, b = alpha, 1.0 - alpha
    xs = x.tolist()
    res = out.tolist()
    for i in range(n, len(xs)):
        prev = a * xs[i] + b * prev
        res[i] = prev
    return np.asarray(res)


def ema(x, n):
    return _seeded_recursive(x, n, 2.0 / (n + 1))


def rma(x, n):
    return _seeded_recursive(x, n, 1.0 / n)


def true_range(h, l, c):
    pc = np.r_[np.nan, c[:-1]]
    tr = np.fmax(np.fmax(h - l, np.abs(h - pc)), np.abs(l - pc))
    tr[0] = h[0] - l[0]
    return tr


def source(o, h, l, c, kind):
    return {
        "open": o, "high": h, "low": l, "close": c,
        "hl2": (h + l) / 2, "hlc3": (h + l + c) / 3, "ohlc4": (o + h + l + c) / 4,
    }.get(kind, c)


def crossover(a, b):
    a1 = np.r_[np.nan, a[:-1]]
    b1 = np.r_[np.nan, b[:-1]]
    return (a > b) & (a1 <= b1)


def crossunder(a, b):
    a1 = np.r_[np.nan, a[:-1]]
    b1 = np.r_[np.nan, b[:-1]]
    return (a < b) & (a1 >= b1)


# --------------------------------------------------------------------------- core
def compute(arr: np.ndarray, p: Params, htf_arr: np.ndarray | None = None,
            htf_tf: TF | None = None, chart_tf: TF | None = None, last_forming: bool = False) -> dict:
    """arr: N x 6 [ts, o, h, l, c, v]. Returns dict of numpy arrays."""
    ts, o, h, l, c, v = (arr[:, i] for i in range(6))
    src = source(o, h, l, c, p.src)
    f1 = ema(src, p.ema_fast1)
    f2 = ema(src, p.ema_fast2)

    if p.use_current_tf or htf_arr is None or len(htf_arr) == 0:
        trend = sma(src, p.sma_len)
    else:
        trend = _htf_sma(arr, htf_arr, p, htf_tf, chart_tf, last_forming)

    basis = rma(true_range(h, l, c), p.sma_len) * p.range_len
    top = trend + basis
    bot = trend - basis
    with np.errstate(invalid="ignore"):
        rng = ((o <= top) | (c <= top)) & ((o >= bot) | (c >= bot))
        up = src >= trend
        dir_ = np.where(rng, 0, np.where(up, 1, -1))
        f1_gt = f1 > f2
        f1_lt = f1 < f2
    buy_cond = (dir_ == 1) & f1_gt
    sell_cond = (dir_ == -1) & f1_lt
    buy_close = (dir_ == 1) & f1_lt
    sell_close = (dir_ == -1) & f1_gt
    close_cond = buy_close | sell_close

    n = len(arr)
    cond = np.zeros(n, dtype=np.int8)
    prev = 0
    bc, sc, cc = buy_cond.tolist(), sell_cond.tolist(), close_cond.tolist()
    cl = [0] * n
    for i in range(n):
        if prev != 1 and bc[i]:
            cur = 1
        elif prev != -1 and sc[i]:
            cur = -1
        elif prev != 0 and cc[i]:
            cur = 0
        else:
            cur = prev
        cl[i] = cur
        prev = cur
    cond = np.asarray(cl, dtype=np.int8)
    prev_cond = np.r_[0, cond[:-1]]

    buy = (cond == 1) & (prev_cond != 1)
    sell = (cond == -1) & (prev_cond != -1)
    close_sig = (prev_cond != 0) & close_cond
    with np.errstate(invalid="ignore"):
        gx = crossover(f2, trend)
        dx = crossunder(f2, trend)

    return {
        "ts": ts, "o": o, "h": h, "l": l, "c": c, "v": v,
        "f1": f1, "f2": f2, "trend": trend, "top": top, "bot": bot,
        "dir": dir_, "cond": cond, "buy_close": buy_close, "sell_close": sell_close,
        "buy": buy, "sell": sell, "close": close_sig, "gx": gx, "dx": dx,
    }


def _htf_sma(arr, htf_arr, p: Params, htf_tf: TF, chart_tf: TF, last_forming: bool):
    """request.security(tickerid, i_tf, ta.sma(src, len)) with lookahead off.

    Historical bars receive the value of the last HTF bar that had closed by the end of
    the chart bar; the forming (realtime) chart bar receives the developing HTF value.
    """
    ho, hh, hl, hc = (htf_arr[:, i] for i in range(1, 5))
    hsrc = source(ho, hh, hl, hc, p.src)
    hval = sma(hsrc, p.sma_len)
    hend = np.array([bar_end(t, htf_tf) for t in htf_arr[:, 0]], dtype=np.int64)
    cend = np.array([bar_end(t, chart_tf) for t in arr[:, 0]], dtype=np.int64)
    idx = np.searchsorted(hend, cend, side="right") - 1
    out = np.where(idx >= 0, hval[np.clip(idx, 0, None)], np.nan)
    if last_forming and len(out):
        # realtime: developing value of the HTF bar containing the last chart bar
        j = np.searchsorted(htf_arr[:, 0], arr[-1, 0], side="right") - 1
        if j >= 0:
            out[-1] = hval[j]
    return out


def colors(r: dict) -> dict:
    """Per-bar colours exactly as in the Pine script."""
    d = r["dir"]
    o, c = r["o"], r["c"]
    bar = np.where(d == 0, C_ORANGE,
          np.where((d == 1) & (o <= c), C_GREEN,
          np.where(d == 1, C_GREEN_LIGHT,
          np.where((d == -1) & (o >= c), C_RED, C_RED_LIGHT))))
    ma_fast = np.where((d == 0) | r["buy_close"] | r["sell_close"], C_ORANGE,
              np.where(d == 1, C_GREEN, C_RED))
    ma_trend = np.where(d == 0, C_ORANGE, np.where(d == 1, C_GREEN, C_RED))
    return {"bar": bar, "ma_fast": ma_fast, "ma_trend": ma_trend}


def signal_arrays(r: dict) -> dict:
    return {"Entry": r["buy"], "Exit": r["sell"], "Close": r["close"], "LB": r["gx"], "LS": r["dx"]}


def last_is_forming(arr: np.ndarray, tf: TF, now: float | None = None) -> bool:
    if len(arr) == 0:
        return False
    now = clock.now() if now is None else now
    return now < bar_end(arr[-1, 0], tf)


# --------------------------------------------------------------------------- summary
def _f(x, nd=2):
    if x is None:
        return None
    x = float(x)
    if np.isnan(x):
        return None
    return round(x, nd)


def _view(r: dict, upto: int, lookback: int = 500) -> dict:
    """State as of bar index `upto` (inclusive)."""
    if upto < 0:
        return {"trend": None, "state": 0, "ema_bull": None, "sig": {}, "last": None}
    sigs = signal_arrays(r)
    lo = max(0, upto - lookback)
    sig_ago = {}
    last = None
    for name, a in sigs.items():
        w = np.flatnonzero(a[lo:upto + 1])
        if len(w):
            i = lo + int(w[-1])
            sig_ago[name] = upto - i
            if name in ("Entry", "Exit", "Close") and (last is None or upto - i < last["ago"]):
                last = {"type": name, "ago": upto - i, "t": int(r["ts"][i]), "price": _f(r["c"][i])}
        else:
            sig_ago[name] = None
    f1, f2 = r["f1"][upto], r["f2"][upto]
    return {
        "trend": int(r["dir"][upto]),
        "state": int(r["cond"][upto]),
        "ema_bull": None if np.isnan(f1) or np.isnan(f2) else bool(f1 > f2),
        "sig": sig_ago,
        "last": last,
    }


def summarize(r: dict, tf: TF, forming: bool) -> dict:
    n = len(r["ts"])
    if n == 0:
        return {"tf": tf.code, "empty": True}
    i = n - 1
    trend_v = r["trend"][i]
    close = r["c"][i]
    dist = None if np.isnan(trend_v) or trend_v == 0 else (close - trend_v) / trend_v * 100
    vols = r["v"][max(0, n - 20):n]
    return {
        "tf": tf.code,
        "t": int(r["ts"][i]),
        "close": _f(close),
        "forming": bool(forming),
        "sma": _f(trend_v),
        "ema1": _f(r["f1"][i]),
        "ema2": _f(r["f2"][i]),
        "dist_sma": _f(dist),
        "vol": _f(r["v"][i], 0),
        "avg_vol20": _f(np.mean(vols), 0) if len(vols) else None,
        "live": _view(r, i),
        "conf": _view(r, i - 1 if forming else i),
    }


# --------------------------------------------------------------------------- history
def signal_history(r: dict, forming: bool, limit: int = 300) -> list[dict]:
    n = len(r["ts"])
    sigs = signal_arrays(r)
    events = []
    for name, a in sigs.items():
        for i in np.flatnonzero(a):
            events.append((int(i), name))
    events.sort()
    out = []
    trade_idx = [e for e in events if e[1] in ("Entry", "Exit", "Close")]
    nxt = {}
    for k, (i, name) in enumerate(trade_idx):
        nxt[(i, name)] = trade_idx[k + 1][0] if k + 1 < len(trade_idx) else None
    for i, name in events:
        price = float(r["c"][i])
        j = nxt.get((i, name))
        end_i = j if j is not None else n - 1
        move = (float(r["c"][end_i]) - price) / price * 100 if price else None
        seg = r["c"][i:end_i + 1]
        out.append({
            "t": int(r["ts"][i]), "type": name, "price": _f(price),
            "forming": bool(forming and i == n - 1),
            "move_pct": _f(move) if name in ("Entry", "Exit", "Close") else None,
            "to_next": "next signal" if j is not None else "now",
            "max_up": _f((seg.max() - price) / price * 100) if len(seg) and name in ("Entry", "Exit", "Close") else None,
            "max_dn": _f((seg.min() - price) / price * 100) if len(seg) and name in ("Entry", "Exit", "Close") else None,
            "bars": end_i - i,
        })
    out.reverse()
    return out[:limit]


# --------------------------------------------------------------------------- backtest
def backtest(r: dict, mode: str = "long", fill: str = "close", fee_pct: float = 0.05,
             forming: bool = False, curve: bool = True) -> dict:
    """mode: 'long' (Entry -> Close/Exit) or 'longshort' (Entry long, Exit short, Close flat).
    fill: 'close' = signal bar close, 'next_open' = next bar open. fee_pct per side."""
    n = len(r["ts"])
    last_closed = n - 2 if forming else n - 1
    o, c, ts = r["o"], r["c"], r["ts"]
    buy, sell, clo = r["buy"], r["sell"], r["close"]
    fee = fee_pct / 100.0
    pos = 0
    entry_px = entry_i = None
    trades = []
    equity = np.ones(n)
    eq = 1.0

    def fill_px(i):
        if fill == "next_open":
            return (float(o[i + 1]), i + 1) if i + 1 < n else (None, None)
        return float(c[i]), i

    def close_trade(i, reason):
        nonlocal pos, eq, entry_px, entry_i
        px, fi = fill_px(i)
        if px is None:
            return False
        ret = (px / entry_px - 1) if pos == 1 else (entry_px / px - 1)
        ret = (1 + ret) * (1 - fee) / (1 + fee) - 1
        eq *= 1 + ret
        trades.append({
            "side": "Long" if pos == 1 else "Short",
            "entry_t": int(ts[entry_i]), "entry": round(entry_px, 2),
            "exit_t": int(ts[fi]), "exit": round(px, 2),
            "ret_pct": round(ret * 100, 2), "bars": fi - entry_i, "reason": reason, "open": False,
        })
        pos = 0
        return True

    def open_trade(i, side):
        nonlocal pos, entry_px, entry_i
        px, fi = fill_px(i)
        if px is None:
            return
        pos, entry_px, entry_i = side, px, fi

    for i in range(max(0, last_closed + 1)):
        if pos != 0 and entry_i is not None and i >= entry_i:
            mtm = (c[i] / entry_px - 1) if pos == 1 else (entry_px / c[i] - 1)
            equity[i] = eq * (1 + mtm)
        else:
            equity[i] = eq
        if buy[i]:
            if pos == -1:
                close_trade(i, "Entry (reverse)")
            if pos == 0:
                open_trade(i, 1)
        elif sell[i]:
            if pos == 1:
                close_trade(i, "Exit")
            if pos == 0 and mode == "longshort":
                open_trade(i, -1)
        elif clo[i] and pos != 0:
            close_trade(i, "Close")

    for i in range(max(0, last_closed + 1), n):
        equity[i] = equity[i - 1] if i > 0 else 1.0
    if pos != 0 and entry_i is not None and n:
        px = float(c[n - 1])
        ret = (px / entry_px - 1) if pos == 1 else (entry_px / px - 1)
        trades.append({
            "side": "Long" if pos == 1 else "Short", "entry_t": int(ts[entry_i]), "entry": round(entry_px, 2),
            "exit_t": int(ts[n - 1]), "exit": round(px, 2), "ret_pct": round(ret * 100, 2),
            "bars": n - 1 - entry_i, "reason": "Open", "open": True,
        })
        equity[n - 1] = eq * (1 + ret)

    closed = [t for t in trades if not t["open"]]
    rets = np.array([t["ret_pct"] for t in closed]) if closed else np.array([])
    wins = rets[rets > 0]
    losses = rets[rets <= 0]
    peak = np.maximum.accumulate(equity) if n else equity
    dd = (equity / peak - 1) * 100 if n else np.array([0.0])
    first_valid = int(np.argmax(~np.isnan(r["trend"]))) if n else 0
    bh = (c[-1] / c[first_valid] - 1) * 100 if n else 0
    # CAGR over the tested period (from the first bar with a valid signal to the last bar) and
    # Calmar = CAGR / |max drawdown|. Annualising a period shorter than ~3 months is meaningless
    # (e.g. 12 days of 1-minute bars), so those report None.
    years = (float(ts[-1]) - float(ts[first_valid])) / (365.25 * 86400) if n else 0.0
    max_dd = float(dd.min()) if n else 0.0
    cagr = calmar = None
    if years >= 0.25:
        cagr = ((eq ** (1 / years)) - 1) * 100 if eq > 0 else -100.0
        calmar = round(cagr / abs(max_dd), 2) if max_dd < 0 else None
        cagr = round(cagr, 2)
    stats = {
        "trades": len(closed),
        "win_rate": round(len(wins) / len(closed) * 100, 1) if closed else None,
        "avg_ret": round(float(rets.mean()), 2) if closed else None,
        "avg_win": round(float(wins.mean()), 2) if len(wins) else None,
        "avg_loss": round(float(losses.mean()), 2) if len(losses) else None,
        "best": round(float(rets.max()), 2) if closed else None,
        "worst": round(float(rets.min()), 2) if closed else None,
        "profit_factor": round(float(wins.sum() / -losses.sum()), 2) if len(losses) and losses.sum() < 0 else None,
        "total_ret": round((eq - 1) * 100, 2),
        "max_dd": round(max_dd, 2),
        "cagr": cagr,
        "calmar": calmar,
        "years": round(years, 2),
        "buy_hold": round(float(bh), 2),
        "avg_bars": round(float(np.mean([t["bars"] for t in closed])), 1) if closed else None,
        "open_trade": trades[-1] if trades and trades[-1]["open"] else None,
    }
    if not curve:   # scanner: stats only
        return {"stats": stats}
    eq_curve = [{"t": int(ts[i]), "v": round(float(equity[i] * 100 - 100), 3)} for i in range(n)]
    return {"stats": stats, "trades": list(reversed(trades)), "equity": eq_curve}


# --------------------------------------------------------------------------- helpers
def run_on_tf(base_arr_for_tf: np.ndarray, tf: TF, p: Params, htf_arr: np.ndarray | None = None,
              max_bars: int | None = None, now: float | None = None):
    """Compute strategy on already-resampled TF bars. Returns (result, forming)."""
    arr = base_arr_for_tf
    if max_bars and len(arr) > max_bars:
        arr = arr[-max_bars:]
    forming = last_is_forming(arr, tf, now)
    htf_tf = None if p.use_current_tf else get_tf(p.htf)
    r = compute(arr, p, htf_arr, htf_tf, tf, forming)
    return r, forming
