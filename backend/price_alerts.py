"""Price alerts (like TradingView's): fire when a stock's live price crosses or passes a level you set.

Stored in data/price_alerts.json. Checked against live ticks once a second by LiveManager, so the
alert's stock is always streamed (it is added to the live feed ahead of everything but open charts).
"""
from __future__ import annotations

import json
import os
import threading
import time
import uuid

from .config import DATA_DIR
from .timeframes import clock

FILE = os.path.join(DATA_DIR, "price_alerts.json")

CONDS = {
    "cross": "Crossing",
    "cross_up": "Crossing up",
    "cross_down": "Crossing down",
    "above": "Greater than",
    "below": "Less than",
}
TRIGGERS = ("once", "every")   # once: then it stops; every: each crossing (≥/≤: at most once a minute)
EVERY_GAP = 60                 # seconds between repeat fires of a "greater/less than" alert
MAX_ALERTS = 500


def describe(a: dict) -> str:
    return f"{CONDS.get(a['cond'], a['cond'])} {a['price']:,.2f}"


class PriceAlerts:
    def __init__(self, alerts, hub):
        self.alerts = alerts      # Alerts dispatcher (toast / browser / sound / Telegram)
        self.hub = hub
        self._lock = threading.Lock()
        self.items: list[dict] = []
        self.last: dict[str, float] = {}   # alert id -> previous price seen (for crossings)
        try:
            with open(FILE, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            self.items = [a for a in data.get("alerts", []) if isinstance(a, dict) and a.get("id")]
        except Exception:
            self.items = []

    # ------------------------------------------------------------------ storage
    def _save(self):
        tmp = FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"alerts": self.items}, fh, indent=1)
        os.replace(tmp, FILE)

    async def _changed(self):
        with self._lock:
            self._save()
        await self.hub.broadcast({"type": "price_alerts"})

    # ------------------------------------------------------------------ queries
    def list(self, symbol: str | None = None) -> list[dict]:
        sym = (symbol or "").strip().upper()
        return [a for a in self.items if not sym or a["symbol"] == sym]

    def active_keys(self) -> list[str]:
        return list(dict.fromkeys(a["key"] for a in self.items if a.get("status") == "active"))

    def get(self, aid: str) -> dict | None:
        return next((a for a in self.items if a["id"] == aid), None)

    # ------------------------------------------------------------------ edits
    @staticmethod
    def clean(body: dict, base: dict | None = None) -> dict:
        out = dict(base or {})
        if "cond" in body or not base:
            cond = body.get("cond", "cross")
            if cond not in CONDS:
                raise ValueError(f"Unknown condition {cond!r}")
            out["cond"] = cond
        if "price" in body or not base:
            try:
                price = float(body.get("price"))
            except (TypeError, ValueError):
                raise ValueError("Enter a price") from None
            if not price > 0:
                raise ValueError("Price must be above 0")
            out["price"] = round(price, 2)
        if "trigger" in body or not base:
            trig = body.get("trigger", "once")
            if trig not in TRIGGERS:
                raise ValueError(f"Unknown trigger {trig!r}")
            out["trigger"] = trig
        if "note" in body or not base:
            out["note"] = str(body.get("note") or "").strip()[:200]
        return out

    async def add(self, inst: dict, body: dict, ltp: float | None) -> dict:
        if len(self.items) >= MAX_ALERTS:
            raise ValueError(f"Too many alerts (max {MAX_ALERTS}); delete some first")
        a = self.clean(body)
        a.update({"id": uuid.uuid4().hex[:10], "key": inst["key"], "symbol": inst["symbol"],
                  "status": "active", "created": time.time(), "fired_at": None, "fired_price": None, "fired_count": 0})
        if ltp:
            self.last[a["id"]] = float(ltp)
        self.items.append(a)
        await self._changed()
        return a

    async def update(self, aid: str, body: dict, ltp: float | None) -> dict:
        a = self.get(aid)
        if not a:
            raise KeyError(aid)
        a.update(self.clean(body, a))
        if body.get("status") in ("active", "paused"):
            a["status"] = body["status"]
        # editing or re-arming starts a fresh crossing check from the current price
        self.last.pop(aid, None)
        if ltp:
            self.last[aid] = float(ltp)
        await self._changed()
        return a

    async def delete(self, aid: str | None = None, triggered: bool = False) -> int:
        before = len(self.items)
        if triggered:
            self.items = [a for a in self.items if a.get("status") != "triggered"]
        else:
            self.items = [a for a in self.items if a["id"] != aid]
        n = before - len(self.items)
        if n:
            await self._changed()
        return n

    # ------------------------------------------------------------------ checking
    @staticmethod
    def hit(cond: str, level: float, prev: float | None, cur: float) -> bool:
        if cond == "above":
            return cur > level
        if cond == "below":
            return cur < level
        if prev is None:
            return False
        up = prev < level <= cur
        down = prev > level >= cur
        return up if cond == "cross_up" else down if cond == "cross_down" else (up or down)

    async def check(self, prices: dict[str, float]):
        """prices: {instrument key: last traded price}, the latest ticks."""
        if not prices or not self.items:
            return
        now = time.time()
        fired = []
        for a in self.items:
            if a.get("status") != "active" or a["key"] not in prices:
                continue
            cur = float(prices[a["key"]])
            prev = self.last.get(a["id"])
            self.last[a["id"]] = cur
            if not self.hit(a["cond"], a["price"], prev, cur):
                continue
            if a["trigger"] == "every" and a["cond"] in ("above", "below") and a.get("fired_at") \
                    and now - a["fired_at"] < EVERY_GAP:
                continue
            a["fired_at"] = now
            a["fired_price"] = round(cur, 2)
            a["fired_count"] = int(a.get("fired_count") or 0) + 1
            if a["trigger"] == "once":
                a["status"] = "triggered"
            fired.append((a, cur))
        if not fired:
            return
        await self._changed()
        for a, cur in fired:
            await self.alerts.fire({
                "kind": "price", "id": a["id"], "key": a["key"], "symbol": a["symbol"], "tf": "", "type": "Price",
                "cond": a["cond"], "level": a["price"], "price": round(cur, 2), "note": a.get("note") or "",
                "desc": describe(a), "up": a["cond"] in ("cross_up", "above") or (a["cond"] == "cross" and cur >= a["price"]),
                "t": int(clock.now()), "fired_count": a["fired_count"],
            })
