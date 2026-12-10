"""Settings persisted to data/settings.json."""
from __future__ import annotations

import copy
import json
import os
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.environ.get("EQUITY_SCANNER_DATA", os.path.join(ROOT, "data"))
STATIC_DIR = os.path.join(ROOT, "static")
os.makedirs(DATA_DIR, exist_ok=True)

SETTINGS_FILE = os.path.join(DATA_DIR, "settings.json")

DEFAULTS = {
    "mode": "demo",                 # 'demo' (synthetic data) | 'upstox'
    "upstox_token": "",             # daily access token (expires ~3:30 AM IST)
    "token_saved_at": None,
    "upstox_analytics_token": "",   # read-only analytics token (valid 1 year); preferred when set
    "analytics_saved_at": None,
    "strategy": {
        "src": "close", "ema_fast1": 10, "ema_fast2": 20, "sma_len": 40,
        "range_len": 0.618, "use_current_tf": True, "htf": "1D",
    },
    "rate_limits": {"per_sec": 40, "per_min": 450, "per_30min": 1900},
    "concurrency": 8,
    "universe_series": ["EQ"],      # NSE series included in "All NSE equities"
    "history": {"days_1m": 12, "days_30m": 85, "days_1d": 3600},
    "scanner": {"max_bars": 600, "intraday_max_age": 60},
    "live": {
        "enabled": True,
        "mode": "full",             # 'full' (exact 1-min OHLC + volume) | 'ltpc' (more symbols)
        "max_instruments": 1500,
        "stream_lists": [],         # watchlist ids streamed live
        "include_scan_hits": True,
        "row_refresh_sec": 3,
    },
    "alerts": {
        "browser": False, "sound": True,
        "telegram": False, "telegram_bot_token": "", "telegram_chat_id": "",
        "timeframes": ["5m", "15m", "1h", "1D"],
        "types": ["Entry", "Exit", "Close", "LB", "LS"],
    },
    "backtest": {"fee_pct": 0.05},
    "chart": {"sma2": True, "sma2_len": 400},   # extra SMA overlay on the chart (drawn only)
    "fundamentals": {"enabled": True, "cache_days": 7},   # Screener.in, fetched on demand
}


def _merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _merge(out[k], v)
        else:
            out[k] = v
    return out


class Settings:
    def __init__(self):
        self._lock = threading.Lock()
        self.data = copy.deepcopy(DEFAULTS)
        if os.path.exists(SETTINGS_FILE):
            try:
                with open(SETTINGS_FILE, "r", encoding="utf-8") as fh:
                    self.data = _merge(DEFAULTS, json.load(fh))
            except Exception:
                pass

    def get(self, *path, default=None):
        cur = self.data
        for p in path:
            if not isinstance(cur, dict) or p not in cur:
                return default
            cur = cur[p]
        return cur

    def update(self, patch: dict):
        with self._lock:
            for field, stamp in (("upstox_token", "token_saved_at"), ("upstox_analytics_token", "analytics_saved_at")):
                if field in patch:
                    tok = (patch.get(field) or "").strip()
                    if tok.lower().startswith("bearer "):
                        tok = tok[7:].strip()
                    patch[field] = tok
                    patch[stamp] = time.time() if tok else None
            self.data = _merge(self.data, patch)
            self.save()

    def save(self):
        tmp = SETTINGS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self.data, fh, indent=2)
        os.replace(tmp, SETTINGS_FILE)

    def public(self) -> dict:
        d = copy.deepcopy(self.data)
        tok = d.get("upstox_token") or ""
        d["upstox_token"] = ""
        d["token_set"] = bool(tok)
        d["token_hint"] = (tok[:6] + "..." + tok[-4:]) if len(tok) > 12 else ""
        at = d.get("upstox_analytics_token") or ""
        d["upstox_analytics_token"] = ""
        d["analytics_set"] = bool(at)
        d["analytics_hint"] = (at[:6] + "..." + at[-4:]) if len(at) > 12 else ""
        bt = d["alerts"].get("telegram_bot_token") or ""
        d["alerts"]["telegram_bot_token"] = ""
        d["alerts"]["telegram_token_set"] = bool(bt)
        return d


settings = Settings()
