"""Live mode: Upstox Market Data Feed V3 (protobuf over WebSocket) or demo ticks.

* Builds today's 1-minute candles from ticks (exact I1 OHLC/volume in 'full' mode).
* Pushes ticks to open chart pages and refreshed rows for the current scan's matches.
* Fires alerts only for CONFIRMED signals, right after a bar of an alert timeframe closes.
"""
from __future__ import annotations

import asyncio
import json
import time
import uuid

import numpy as np

from . import strategy as S
from . import timeframes as T
from .config import settings
from .demo import demo_tick
from .instruments import instruments, watchlists
from .market_data import EMPTY
from .timeframes import bar_end, clock, get_tf, last_closed_end
from .upstox_client import TokenError

try:
    from .proto import MarketDataFeedV3_pb2 as pb
except Exception:  # pragma: no cover
    pb = None


# --------------------------------------------------------------------------- hub
class Hub:
    """Browser WebSocket clients."""

    def __init__(self):
        self.clients: dict = {}

    def add(self, ws):
        self.clients[ws] = {"watch": set(), "panel": set(), "panel_tf": None, "job": None, "board": None}

    def remove(self, ws):
        self.clients.pop(ws, None)

    def panel_keys(self) -> list:
        out = []
        for c in self.clients.values():
            out.extend(c["panel"])
        return out

    def panel_tfs(self) -> set:
        return {c["panel_tf"] for c in self.clients.values() if c.get("panel_tf") and c["panel"]}

    def watched(self) -> set:
        out = set()
        for c in self.clients.values():
            out |= c["watch"]
        return out

    async def send(self, ws, msg: dict):
        try:
            await ws.send_text(json.dumps(msg, default=_json_default))
        except Exception:
            self.remove(ws)

    async def broadcast(self, msg: dict):
        for ws in list(self.clients):
            await self.send(ws, msg)


def _json_default(o):
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return None if np.isnan(o) else float(o)
    if isinstance(o, np.bool_):
        return bool(o)
    return str(o)


# --------------------------------------------------------------------------- feeds
class BaseFeed:
    def __init__(self, on_tick, on_disconnect):
        self.on_tick = on_tick
        self.on_disconnect = on_disconnect
        self.desired: list[str] = []
        self.subscribed: set[str] = set()
        self.connected = False
        self.error: str | None = None
        self.running = False
        self.task = None
        self.ticks = 0
        self.last_tick_at = 0.0
        self.market_status = None

    def start(self):
        if not self.running:
            self.running = True
            self.task = asyncio.create_task(self._run())

    async def stop(self):
        self.running = False
        if self.task:
            self.task.cancel()
            try:
                await self.task
            except BaseException:
                pass
        self.task = None
        self.connected = False
        self.subscribed = set()
        self.on_disconnect()

    async def set_keys(self, keys: list[str]):
        self.desired = keys

    def status(self):
        return {"connected": self.connected, "subscribed": len(self.subscribed), "error": self.error,
                "ticks": self.ticks, "last_tick_age": round(time.time() - self.last_tick_at, 1) if self.last_tick_at else None,
                "market_status": self.market_status}


class UpstoxFeed(BaseFeed):
    def __init__(self, client, on_tick, on_disconnect, mode="full"):
        super().__init__(on_tick, on_disconnect)
        self.client = client
        self.mode = mode
        self.ws = None

    async def _run(self):
        import websockets
        backoff = 2
        while self.running:
            try:
                if pb is None:
                    raise RuntimeError("protobuf module missing (pip install protobuf)")
                url = await self.client.feed_authorize()
                async with websockets.connect(url, max_size=2 ** 24, ping_interval=20, ping_timeout=30,
                                              open_timeout=20) as ws:
                    self.ws = ws
                    self.connected = True
                    self.error = None
                    self.subscribed = set()
                    backoff = 2
                    sync = asyncio.create_task(self._sync_loop())
                    try:
                        async for msg in ws:
                            if isinstance(msg, (bytes, bytearray)):
                                self._handle(msg)
                    finally:
                        sync.cancel()
            except asyncio.CancelledError:
                raise
            except TokenError as e:
                self.error = str(e)
                backoff = 60
            except Exception as e:
                self.error = f"Feed: {type(e).__name__}: {e}"
            finally:
                if self.connected:
                    self.connected = False
                    self.on_disconnect()
                self.ws = None
                self.subscribed = set()
            if self.running:
                await asyncio.sleep(backoff)
                backoff = min(60, backoff * 2)

    async def _send(self, method, keys, mode=None):
        for i in range(0, len(keys), 200):
            req = {"guid": uuid.uuid4().hex, "method": method, "data": {"instrumentKeys": keys[i:i + 200]}}
            if mode:
                req["data"]["mode"] = mode
            await self.ws.send(json.dumps(req).encode("utf-8"))

    async def _sync_loop(self):
        while True:
            try:
                want = set(self.desired)
                add = [k for k in self.desired if k not in self.subscribed]
                rem = [k for k in self.subscribed if k not in want]
                if rem:
                    await self._send("unsub", rem)
                    self.subscribed -= set(rem)
                if add:
                    await self._send("sub", add, self.mode)
                    self.subscribed |= set(add)
            except Exception as e:
                self.error = f"Subscribe error: {e}"
            await asyncio.sleep(2)

    def _handle(self, msg: bytes):
        try:
            resp = pb.FeedResponse.FromString(msg)
        except Exception:
            return
        if resp.HasField("marketInfo"):
            st = dict(resp.marketInfo.segmentStatus)
            self.market_status = st.get("NSE_EQ", self.market_status)
            try:
                self.market_status = pb.MarketStatus.Name(self.market_status) if isinstance(self.market_status, int) else self.market_status
            except Exception:
                pass
        now_ts = (resp.currentTs or 0) / 1000 or time.time()
        for key, feed in resp.feeds.items():
            which = feed.WhichOneof("FeedUnion")
            ohlc = None
            vtt = None
            if which == "ltpc":
                l = feed.ltpc
            elif which == "fullFeed":
                w = feed.fullFeed.WhichOneof("FullFeedUnion")
                m = feed.fullFeed.marketFF if w == "marketFF" else feed.fullFeed.indexFF
                l = m.ltpc
                ohlc = [(o.interval, o.open, o.high, o.low, o.close, o.vol, o.ts) for o in m.marketOHLC.ohlc]
                if w == "marketFF":
                    vtt = m.vtt
            else:
                continue
            if not l.ltp:
                continue
            ts = l.ltt / 1000 if l.ltt else now_ts
            self.ticks += 1
            self.last_tick_at = time.time()
            self.on_tick(key, float(l.ltp), ts, vtt, ohlc, float(l.cp) if l.cp else None)


class DemoFeed(BaseFeed):
    """Random-walk ticks once per second for subscribed keys (simulated market)."""

    def __init__(self, md, on_tick, on_disconnect):
        super().__init__(on_tick, on_disconnect)
        self.md = md
        self.cum = {}

    async def _run(self):
        self.connected = True
        self.market_status = "DEMO"
        try:
            while self.running:
                self.subscribed = set(self.desired)
                now = clock.now()
                if T.is_market_open(now):
                    for k in list(self.subscribed):
                        arr = self.md.today_arr(k)
                        last = float(arr[-1, 4]) if len(arr) else (self.md.quote_info(k) or {}).get("ltp")
                        if not last:
                            continue
                        px = demo_tick(last)
                        if k not in self.cum:
                            self.cum[k] = float(arr[:, 5].sum()) if len(arr) else 0.0
                        self.cum[k] += float(np.random.randint(5, 120))
                        self.ticks += 1
                        self.last_tick_at = time.time()
                        self.on_tick(k, px, now, self.cum[k], None, None)
                await asyncio.sleep(1.0)
        finally:
            self.connected = False


# --------------------------------------------------------------------------- manager
class LiveManager:
    def __init__(self, md, hub: Hub, scans, alerts):
        self.md = md
        self.hub = hub
        self.scans = scans
        self.alerts = alerts
        self.feed: BaseFeed | None = None
        self.provider = None
        self.mode = None
        self.ready: set[str] = set()
        self.booting: set[str] = set()
        self.dirty: set[str] = set()
        self.tick_buf: dict[str, dict] = {}
        self.vtt_base: dict[str, float] = {}
        self.vtt_last: dict[str, float] = {}
        self.last_end: dict[str, int] = {}
        self.loop_task = None
        self.boot_sem = asyncio.Semaphore(4)
        self.last_rows = 0.0
        self.last_status = 0.0
        self.last_persist_day = None
        self.alert_running = False
        self.price_alerts = None   # PriceAlerts, set by main

    # ------------------------------------------------------------------ control
    async def configure(self, provider, mode: str):
        """(Re)build the feed for the current data mode."""
        await self.stop_feed()
        self.provider = provider
        self.mode = mode
        if not settings.get("live", "enabled"):
            return
        if mode == "demo":
            self.feed = DemoFeed(self.md, self.on_tick, self.on_disconnect)
        else:
            self.feed = UpstoxFeed(provider, self.on_tick, self.on_disconnect, settings.get("live", "mode") or "full")
        self.feed.start()

    async def stop_feed(self):
        if self.feed:
            await self.feed.stop()
        self.feed = None
        self.on_disconnect()

    def start(self):
        if not self.loop_task:
            self.loop_task = asyncio.create_task(self._loop())

    def on_disconnect(self):
        self.md.live_keys.clear()
        self.ready.clear()

    # ------------------------------------------------------------------ desired set
    def desired_keys(self) -> list[str]:
        cfg = settings.get("live") or {}
        cap = int(cfg.get("max_instruments") or 1500)
        if (cfg.get("mode") or "full") == "full":
            cap = min(cap, 2000)
        else:
            cap = min(cap, 5000)
        out = list(self.hub.watched())
        if self.price_alerts:
            out.extend(self.price_alerts.active_keys())
        for lid in cfg.get("stream_lists") or []:
            l = watchlists.get(lid)
            if l:
                out.extend(l["keys"])
        out.extend(self.hub.panel_keys())   # chart watchlist panel
        if cfg.get("include_scan_hits", True):
            out.extend(self.scans.live_targets())
        out = [k for k in dict.fromkeys(out) if k]
        return out[:cap]

    def _priority_keys(self) -> set:
        keys = set(self.hub.watched())
        for lid in settings.get("live", "stream_lists") or []:
            l = watchlists.get(lid)
            if l:
                keys |= set(l["keys"])
        return keys

    # ------------------------------------------------------------------ ticks
    def on_tick(self, key, ltp, ts, vtt=None, ohlc=None, cp=None):
        q = self.md.quotes.get(key)
        if q is not None:
            q["ltp"] = ltp
            if cp and not q.get("cp"):
                q["cp"] = cp
        elif cp:
            self.md.quotes[key] = {"ltp": ltp, "prev": None, "live": None, "cp": cp, "t": time.time()}
        self.tick_buf[key] = {"ltp": ltp, "t": ts}
        day = T.today_day()
        if ohlc:
            for (iv, o, h, l, c, vol, ots) in ohlc:
                if iv == "I1" and ots:
                    self._set_minute(key, day, ots / 1000, o, h, l, c, float(vol))
                elif iv == "1d" and q is not None and o:
                    q["live"] = {"ts": int(ots / 1000) if ots else T.day_start(day), "open": o, "high": h, "low": l,
                                 "close": c, "volume": float(vol)}
        if not (T.session_open(day) <= ts < T.session_close(day)):
            return
        t = self.md.today.get(key)
        if not t or t["day"] != day:
            t = {"day": day, "arr": EMPTY, "fetched": 0.0}
            self.md.today[key] = t
        arr = t["arr"]
        m = ts - ts % 60
        if vtt is not None:
            vtt = float(vtt)
            if key not in self.vtt_base:
                self.vtt_base[key] = vtt
        if len(arr) and arr[-1, 0] == m:
            row = arr[-1]
            row[2] = max(row[2], ltp)
            row[3] = min(row[3], ltp)
            row[4] = ltp
            if vtt is not None and not ohlc:
                row[5] = max(row[5], vtt - self.vtt_base[key])
        elif not len(arr) or arr[-1, 0] < m:
            if vtt is not None:
                self.vtt_base[key] = self.vtt_last.get(key, vtt)
            new = np.array([[m, ltp, ltp, ltp, ltp, max(0.0, (vtt or 0) - self.vtt_base.get(key, vtt or 0))]])
            t["arr"] = np.vstack([arr, new]) if len(arr) else new
        if vtt is not None:
            self.vtt_last[key] = vtt
        self.dirty.add(key)

    def _set_minute(self, key, day, ts, o, h, l, c, vol):
        if not (T.session_open(day) <= ts < T.session_close(day)) or not o:
            return
        m = ts - ts % 60
        t = self.md.today.get(key)
        if not t or t["day"] != day:
            t = {"day": day, "arr": EMPTY, "fetched": 0.0}
            self.md.today[key] = t
        arr = t["arr"]
        if len(arr) and arr[-1, 0] == m:
            arr[-1, 1:] = [o, h, l, c, vol]
        elif not len(arr) or arr[-1, 0] < m:
            new = np.array([[m, o, h, l, c, vol]])
            t["arr"] = np.vstack([arr, new]) if len(arr) else new
        else:
            idx = np.searchsorted(arr[:, 0], m)
            if idx < len(arr) and arr[idx, 0] == m:
                arr[idx, 1:] = [o, h, l, c, vol]

    # ------------------------------------------------------------------ bootstrap
    async def _boot(self, key: str):
        async with self.boot_sem:
            try:
                # Scan hits only need the scan's timeframes (keeps the request budget low);
                # watchlist-streamed and open-chart stocks also get every alert timeframe.
                bases = set()
                job = self.scans.current
                if job:
                    bases |= {get_tf(t).base for t in job.f["timeframes"]}
                bases |= {get_tf(t).base for t in self.hub.panel_tfs()}
                if key in self._priority_keys() or not bases:
                    bases |= {get_tf(t).base for t in (settings.get("alerts", "timeframes") or [])}
                for b in bases:
                    await self.md.ensure_hist(key, b)
                await self.md.ensure_today(key, max_age=90)
                if self.feed and self.feed.connected:
                    self.md.live_keys.add(key)
                    self.ready.add(key)
            except Exception as e:
                if self.feed:
                    self.feed.error = f"Bootstrap {key}: {e}"
            finally:
                self.booting.discard(key)

    # ------------------------------------------------------------------ main loop
    async def _loop(self):
        while True:
            try:
                await self._tick()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # keep running
                if self.feed:
                    self.feed.error = f"Live loop: {e}"
            await asyncio.sleep(1.0)

    async def _tick(self):
        now = time.time()
        feed = self.feed
        if feed:
            want = self.desired_keys()
            await feed.set_keys(want)
            wanted = set(want)
            for k in list(self.ready):
                if k not in wanted:
                    self.ready.discard(k)
                    self.md.live_keys.discard(k)
            if feed.connected:
                for k in want:
                    if k not in self.ready and k not in self.booting:
                        self.booting.add(k)
                        asyncio.create_task(self._boot(k))

        # ticks to chart pages (and price alerts)
        if self.tick_buf:
            buf, self.tick_buf = self.tick_buf, {}
            if self.price_alerts:
                try:
                    await self.price_alerts.check({k: v["ltp"] for k, v in buf.items()})
                except Exception as e:
                    if self.feed:
                        self.feed.error = f"Price alerts: {e}"
            for ws, c in list(self.hub.clients.items()):
                sub = {k: v for k, v in buf.items() if k in c["watch"] or k in c["panel"]}
                if sub:
                    await self.hub.send(ws, {"type": "ticks", "data": sub})

        # refreshed scan rows
        every = float(settings.get("live", "row_refresh_sec") or 3)
        if now - self.last_rows >= every and self.dirty:
            self.last_rows = now
            await self._push_rows()

        # alerts on bar close
        if feed and feed.connected and not self.alert_running:
            await self._check_alerts()

        # end of day: fold today's candles into history
        day = T.today_day()
        if self.last_persist_day != day and clock.now() > T.session_close(day) + 120 and T.is_weekday(day):
            self.last_persist_day = day
            for k in list(self.ready):
                self.md.persist_today(k)

        if now - self.last_status >= 3:
            self.last_status = now
            await self.hub.broadcast({"type": "status", "status": self.status()})

    async def _push_rows(self):
        dirty, self.dirty = self.dirty, set()
        if not dirty:
            return
        for job in (self.scans.current, self.scans.board):
            if job and job.results:
                await self._push_job_rows(job, dirty)

    async def _push_job_rows(self, job, dirty: set):
        from .scanner import compute_row_cached, passes
        keys = [k for k in dirty if k in job.results and k in self.ready][:150]
        if not keys:
            return
        f = job.f
        params = job.params
        max_bars = int(settings.get("scanner", "max_bars") or 600)

        def work():
            out = []
            for k in keys:
                try:
                    row = compute_row_cached(self.md, k, job.row_tfs, params, max_bars, job.bt_mode, job.bt_tf)
                    if row:
                        row["match"] = True if job.keep_all else passes(row, f)
                        out.append(row)
                except Exception:
                    pass
            return out

        rows = await asyncio.to_thread(work)
        for r in rows:
            job.results[r["key"]] = r
        if rows:
            for ws, c in list(self.hub.clients.items()):
                if c.get("job") == job.id or c.get("board") == job.id:
                    await self.hub.send(ws, {"type": "rows", "job": job.id, "rows": rows})

    async def _check_alerts(self):
        tfs = settings.get("alerts", "timeframes") or []
        now = clock.now()
        due = []
        for code in tfs:
            try:
                tf = get_tf(code)
            except ValueError:
                continue
            end = last_closed_end(tf, now - 2)
            prev = self.last_end.get(code)
            if prev is None:
                self.last_end[code] = end
                continue
            if end > prev:
                self.last_end[code] = end
                due.append((code, end))
        if not due or not self.ready:
            return
        self.alert_running = True
        try:
            params = S.Params.from_dict(settings.get("strategy"))
            keys = list(self.ready)

            def work():
                found = []
                for code, end in due:
                    tf = get_tf(code)
                    for k in keys:
                        arr = self.md.get_tf_cached(k, code)
                        if arr is None or len(arr) < 3:
                            continue
                        arr = arr[-600:]
                        idx = len(arr) - 1
                        if bar_end(arr[idx, 0], tf) > now:
                            idx -= 1
                        if idx < 1 or bar_end(arr[idx, 0], tf) != end:
                            continue
                        htf = None if params.use_current_tf else self.md.get_tf_cached(k, params.htf)
                        r = S.compute(arr[:idx + 1], params, htf, None if params.use_current_tf else get_tf(params.htf), tf, False)
                        for name, a in S.signal_arrays(r).items():
                            if a[idx]:
                                inst = instruments.get(k) or {"symbol": k}
                                found.append({"key": k, "symbol": inst["symbol"], "tf": code, "type": name,
                                              "t": int(arr[idx, 0]), "price": round(float(arr[idx, 4]), 2),
                                              "trend": int(r["dir"][idx])})
                return found

            for a in await asyncio.to_thread(work):
                await self.alerts.fire(a)
        finally:
            self.alert_running = False

    # ------------------------------------------------------------------ status
    def status(self) -> dict:
        f = self.feed
        st = f.status() if f else {"connected": False, "subscribed": 0, "error": None}
        st.update({"enabled": bool(settings.get("live", "enabled")), "ready": len(self.ready),
                   "booting": len(self.booting), "wanted": len(self.desired_keys()) if f else 0,
                   "feed_mode": settings.get("live", "mode"), "market_open": T.is_market_open(),
                   "clock": clock.now(), "clock_text": T.fmt_ts(clock.now()), "simulated": clock.offset != 0})
        return st
