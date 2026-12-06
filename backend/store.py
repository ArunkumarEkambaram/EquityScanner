"""SQLite cache of base candle series, stored as compressed numpy blobs."""
from __future__ import annotations

import os
import sqlite3
import threading
import time
import zlib
from collections import OrderedDict

import numpy as np

from .config import DATA_DIR


class Store:
    def __init__(self, path: str | None = None, mem_items: int = 800):
        self.path = path or os.path.join(DATA_DIR, "cache.sqlite")
        self.lock = threading.Lock()
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS series (mode TEXT, key TEXT, base TEXT, fetched_until INTEGER, "
            "updated REAL, data BLOB, PRIMARY KEY (mode, key, base))")
        self.db.commit()
        self.mem: OrderedDict = OrderedDict()
        self.mem_items = mem_items

    def get(self, mode: str, key: str, base: str):
        """Returns (array N x 6, fetched_until_day) or (None, None)."""
        k = (mode, key, base)
        with self.lock:
            if k in self.mem:
                self.mem.move_to_end(k)
                return self.mem[k]
            row = self.db.execute("SELECT fetched_until, data FROM series WHERE mode=? AND key=? AND base=?",
                                  (mode, key, base)).fetchone()
        if not row:
            return None, None
        arr = np.frombuffer(zlib.decompress(row[1]), dtype=np.float64).reshape(-1, 6).copy()
        val = (arr, row[0])
        with self.lock:
            self._remember(k, val)
        return val

    def put(self, mode: str, key: str, base: str, arr: np.ndarray, fetched_until: int):
        blob = zlib.compress(np.ascontiguousarray(arr, dtype=np.float64).tobytes(), 3)
        k = (mode, key, base)
        with self.lock:
            self.db.execute("INSERT OR REPLACE INTO series VALUES (?,?,?,?,?,?)",
                            (mode, key, base, int(fetched_until), time.time(), blob))
            self.db.commit()
            self._remember(k, (arr, fetched_until))

    def _remember(self, k, val):
        self.mem[k] = val
        self.mem.move_to_end(k)
        while len(self.mem) > self.mem_items:
            self.mem.popitem(last=False)

    def clear(self, mode: str | None = None):
        with self.lock:
            if mode:
                self.db.execute("DELETE FROM series WHERE mode=?", (mode,))
            else:
                self.db.execute("DELETE FROM series")
            self.db.commit()
            self.db.execute("VACUUM")
            self.mem.clear()

    def stats(self) -> dict:
        with self.lock:
            rows = self.db.execute("SELECT mode, base, COUNT(*) FROM series GROUP BY mode, base").fetchall()
        size = os.path.getsize(self.path) if os.path.exists(self.path) else 0
        return {"size_mb": round(size / 1e6, 1), "series": [{"mode": m, "base": b, "count": c} for m, b, c in rows]}
