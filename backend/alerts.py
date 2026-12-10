"""Alert dispatcher: in-app/browser notifications (via the WebSocket hub) and Telegram."""
from __future__ import annotations

import asyncio
import json
import os
import time
from collections import deque

import httpx

from .config import DATA_DIR, settings
from .timeframes import fmt_ts

LOG_FILE = os.path.join(DATA_DIR, "alerts.jsonl")
EMOJI = {"Entry": "🟢", "Exit": "🔴", "Close": "✖️", "LB": "⬆️", "LS": "⬇️"}


class Alerts:
    def __init__(self, hub):
        self.hub = hub
        self.log: deque = deque(maxlen=300)
        self.seen: set = set()
        self.tg_queue: asyncio.Queue = asyncio.Queue()
        self.tg_task = None
        self.tg_last_error = None
        if os.path.exists(LOG_FILE):
            try:
                with open(LOG_FILE, "r", encoding="utf-8") as fh:
                    for line in fh.readlines()[-300:]:
                        self.log.append(json.loads(line))
            except Exception:
                pass

    def start(self):
        if not self.tg_task:
            self.tg_task = asyncio.create_task(self._telegram_worker())

    async def fire(self, alert: dict, force: bool = False):
        """alert: {key, symbol, tf, type, price, t, trend, ...}"""
        sig = (alert.get("key"), alert.get("tf"), alert.get("t"), alert.get("type"), alert.get("id"))
        if sig in self.seen and not force:
            return
        self.seen.add(sig)
        cfg = settings.get("alerts") or {}
        # price alerts are set one by one, so they ignore the signal-type filter
        if not force and alert.get("kind") != "price" and alert.get("type") not in (cfg.get("types") or []):
            return
        alert = {**alert, "at": time.time(), "bar_time": fmt_ts(alert["t"]) if alert.get("t") else ""}
        self.log.appendleft(alert)
        try:
            with open(LOG_FILE, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(alert) + "\n")
        except Exception:
            pass
        await self.hub.broadcast({"type": "alert", "alert": alert,
                                  "browser": bool(cfg.get("browser")), "sound": bool(cfg.get("sound"))})
        if cfg.get("telegram") and cfg.get("telegram_bot_token") and cfg.get("telegram_chat_id"):
            await self.tg_queue.put(alert)

    @staticmethod
    def text(a: dict) -> str:
        if a.get("kind") == "price":
            note = f"\n{a['note']}" if a.get("note") else ""
            return (f"🔔 PRICE ALERT • {a['symbol']}\n{a.get('desc', '')}\n"
                    f"Price {a.get('price')} • {a.get('bar_time', '')} IST{note}")
        trend = {1: "Up", -1: "Down", 0: "Range"}.get(a.get("trend"), "-")
        test = " (TEST)" if a.get("test") else ""
        return (f"{EMOJI.get(a['type'], '•')} {a['type'].upper()}{test} • {a['symbol']} • {a['tf']}\n"
                f"Price {a.get('price')} • bar {a.get('bar_time', '')} IST\n"
                f"Trend: {trend}")

    async def send_telegram(self, text: str) -> tuple[bool, str]:
        cfg = settings.get("alerts") or {}
        tok, chat = cfg.get("telegram_bot_token"), cfg.get("telegram_chat_id")
        if not tok or not chat:
            return False, "Telegram bot token / chat id not set"
        try:
            async with httpx.AsyncClient(timeout=15) as c:
                r = await c.post(f"https://api.telegram.org/bot{tok}/sendMessage",
                                 json={"chat_id": chat, "text": text, "disable_web_page_preview": True})
            if r.status_code == 200:
                self.tg_last_error = None
                return True, "sent"
            self.tg_last_error = f"Telegram HTTP {r.status_code}: {r.text[:200]}"
            return False, self.tg_last_error
        except Exception as e:
            self.tg_last_error = f"Telegram error: {e}"
            return False, self.tg_last_error

    async def _telegram_worker(self):
        while True:
            a = await self.tg_queue.get()
            await self.send_telegram(self.text(a))
            await asyncio.sleep(1.1)  # Telegram: ~1 msg/sec per chat
