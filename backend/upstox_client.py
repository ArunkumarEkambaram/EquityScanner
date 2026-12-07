"""Async Upstox REST client (V3 candles + quotes) with a sliding-window rate limiter."""
from __future__ import annotations

import asyncio
import base64
import json
import os
import time
from collections import deque
from urllib.parse import quote

import httpx

from .timeframes import parse_ts

API = os.environ.get("UPSTOX_API_BASE", "https://api.upstox.com")  # override only for testing


class TokenError(Exception):
    """Access token missing, invalid or expired."""


class ApiError(Exception):
    pass


class RateLimiter:
    """Enforces per-second, per-minute and per-30-minute request limits."""

    def __init__(self, per_sec=40, per_min=450, per_30min=1900):
        self.set_limits(per_sec, per_min, per_30min)
        self.hist: deque[float] = deque()
        self.lock = asyncio.Lock()
        self.blocked_until = 0.0

    def set_limits(self, per_sec, per_min, per_30min):
        self.windows = [(1.0, int(per_sec)), (60.0, int(per_min)), (1800.0, int(per_30min))]

    def _wait_time(self, now: float) -> float:
        while self.hist and now - self.hist[0] > 1800:
            self.hist.popleft()
        wait = max(0.0, self.blocked_until - now)
        n = len(self.hist)
        for span, limit in self.windows:
            # count requests inside the window
            cnt = 0
            for t in reversed(self.hist):
                if now - t < span:
                    cnt += 1
                else:
                    break
            if cnt >= limit:
                # time until the oldest request inside window leaves it
                oldest = self.hist[n - cnt]
                wait = max(wait, span - (now - oldest) + 0.01)
        return wait

    async def acquire(self):
        async with self.lock:
            while True:
                now = time.monotonic()
                w = self._wait_time(now)
                if w <= 0:
                    self.hist.append(now)
                    return
                await asyncio.sleep(min(w, 5.0))

    def penalise(self, seconds: float):
        self.blocked_until = max(self.blocked_until, time.monotonic() + seconds)

    def status(self) -> dict:
        now = time.monotonic()
        out = {}
        for span, limit in self.windows:
            cnt = sum(1 for t in self.hist if now - t < span)
            out[f"{int(span)}s"] = {"used": cnt, "limit": limit}
        out["throttled"] = self._wait_time(now) > 0
        return out


def _rows(candles) -> list[list[float]]:
    out = []
    for c in candles or []:
        try:
            out.append([parse_ts(c[0]), float(c[1]), float(c[2]), float(c[3]), float(c[4]), float(c[5] or 0)])
        except Exception:
            continue
    out.sort(key=lambda r: r[0])
    return out


def jwt_claims(tok: str) -> dict:
    """Claims of a JWT (unverified; only used to show expiry dates). {} if it isn't one."""
    try:
        part = tok.split(".")[1]
        part += "=" * (-len(part) % 4)
        return json.loads(base64.urlsafe_b64decode(part.encode()))
    except Exception:
        return {}


class UpstoxClient:
    def __init__(self, token_getter, limiter: RateLimiter):
        """token_getter() -> [(kind, token), ...] in order of preference ('analytics', 'access').
        A token Upstox rejects (401) is skipped for the rest of this client's life and the next
        one is tried, so an expired daily token never blocks a valid analytics token or vice versa."""
        self.token_getter = token_getter
        self.bad: set[str] = set()
        self.active_kind: str | None = None
        self.limiter = limiter
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=15.0),
                                      limits=httpx.Limits(max_connections=20, max_keepalive_connections=20))
        self.token_ok: bool | None = None
        self.last_error: str | None = None
        self.requests = 0

    async def close(self):
        await self.http.aclose()

    def _pick(self, only: str | None = None):
        cands = [(k, t) for k, t in self.token_getter() if t and (only is None or k == only)]
        if not cands:
            raise TokenError("No Upstox token set. Paste one in Settings.")
        if only:
            return cands[0]
        for k, t in cands:
            if k not in self.bad:
                return k, t
        raise TokenError(self.last_error or "Upstox rejected every saved token (401). Paste a fresh token in Settings.")

    async def get(self, path: str, params: dict | None = None, retries: int = 4, only: str | None = None):
        """only: use just this kind of token (no fallback), e.g. to verify a newly pasted token."""
        url = path if path.startswith("http") else API + path
        for attempt in range(retries + 1):
            kind, tok = self._pick(only)      # per request: concurrent requests may use different tokens
            if not only:
                self.active_kind = kind
            headers = {"Authorization": f"Bearer {tok}", "Accept": "application/json"}
            await self.limiter.acquire()
            self.requests += 1
            try:
                resp = await self.http.get(url, params=params, headers=headers)
            except httpx.HTTPError as e:
                self.last_error = f"Network error: {e}"
                if attempt >= retries:
                    raise ApiError(self.last_error)
                await asyncio.sleep(1.5 * (attempt + 1))
                continue
            if resp.status_code == 401:
                self.bad.add(kind)
                name = "analytics token" if kind == "analytics" else "access token"
                self.last_error = f"Upstox {name} invalid or expired (401). Paste a fresh one in Settings."
                if not only and any(k not in self.bad and t for k, t in self.token_getter()):
                    continue          # fall back to the other saved token
                if only and any(k not in self.bad and t for k, t in self.token_getter()):
                    raise TokenError(self.last_error)   # the other token still works: not a global failure
                self.token_ok = False
                raise TokenError(self.last_error)
            if resp.status_code == 429:
                self.last_error = "Rate limited by Upstox (429); backing off"
                self.limiter.penalise(5 * (attempt + 1))
                await asyncio.sleep(5 * (attempt + 1))
                continue
            if resp.status_code >= 500:
                self.last_error = f"Upstox server error {resp.status_code}"
                if attempt >= retries:
                    raise ApiError(self.last_error)
                await asyncio.sleep(2 * (attempt + 1))
                continue
            try:
                data = resp.json()
            except Exception:
                raise ApiError(f"Bad response {resp.status_code}: {resp.text[:200]}")
            if resp.status_code >= 400 or data.get("status") == "error":
                errs = data.get("errors") or [{}]
                msg = errs[0].get("message") or errs[0].get("errorCode") or resp.text[:200]
                self.last_error = f"Upstox error {resp.status_code}: {msg}"
                raise ApiError(self.last_error)
            self.token_ok = True
            return data
        raise ApiError(self.last_error or "Request failed")

    # ------------------------------------------------------------------ endpoints
    async def check(self, kind: str | None = None) -> dict:
        """Verify one token (kind) or the one in use. The analytics token can't read the user
        profile (that needs a whitelisted static IP), so it's checked with a market quote instead."""
        kind = kind or self._pick()[0]
        if kind == "analytics":
            d = await self.get("/v3/market-quote/ohlc", params={"instrument_key": "NSE_INDEX|Nifty 50", "interval": "1d"},
                               only="analytics")
            v = next(iter((d.get("data") or {}).values()), {})
            return {"kind": "analytics", "nifty": v.get("last_price")}
        d = await self.get("/v2/user/profile", only="access")
        prof = d.get("data") or {}
        return {"kind": "access", "profile": {k: prof.get(k) for k in ("user_name", "user_id", "broker")}}

    async def profile(self) -> dict:
        d = await self.get("/v2/user/profile")
        return d.get("data") or {}

    async def historical(self, key: str, unit: str, interval: int, to_date: str, from_date: str):
        path = f"/v3/historical-candle/{quote(key, safe='')}/{unit}/{interval}/{to_date}/{from_date}"
        d = await self.get(path)
        return _rows((d.get("data") or {}).get("candles"))

    async def intraday(self, key: str, unit: str, interval: int):
        path = f"/v3/historical-candle/intraday/{quote(key, safe='')}/{unit}/{interval}"
        d = await self.get(path)
        return _rows((d.get("data") or {}).get("candles"))

    async def ohlc_quotes(self, keys: list[str], interval: str = "1d") -> dict:
        """Returns {instrument_key: {ltp, prev: {...}, live: {...}}} for up to 500 keys per call."""
        out = {}
        for i in range(0, len(keys), 500):
            chunk = keys[i:i + 500]
            d = await self.get("/v3/market-quote/ohlc", params={"instrument_key": ",".join(chunk), "interval": interval})
            for _, q in (d.get("data") or {}).items():
                k = q.get("instrument_token")
                if not k:
                    continue
                out[k] = {
                    "ltp": q.get("last_price"),
                    "prev": _bar(q.get("prev_ohlc")),
                    "live": _bar(q.get("live_ohlc")),
                }
        return out

    async def feed_authorize(self) -> str:
        d = await self.get("/v3/feed/market-data-feed/authorize")
        return d["data"]["authorized_redirect_uri"]


def _bar(b):
    if not b:
        return None
    ts = b.get("ts")
    try:
        ts = int(ts) // 1000 if ts and int(ts) > 10**11 else int(ts or 0)
    except Exception:
        ts = 0
    return {"ts": ts, "open": b.get("open"), "high": b.get("high"), "low": b.get("low"),
            "close": b.get("close"), "volume": b.get("volume") or 0}
