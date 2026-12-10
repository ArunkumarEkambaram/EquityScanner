"""Price alert conditions and triggers (once / every time)."""
import asyncio
import os
import sys
import tempfile

os.environ.setdefault("EQUITY_SCANNER_DATA", tempfile.mkdtemp())
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backend import price_alerts as P  # noqa: E402


class Sink:
    def __init__(self):
        self.got = []

    async def fire(self, a):
        self.got.append(a)

    async def broadcast(self, m):
        pass


def test_hit_conditions():
    h = P.PriceAlerts.hit
    assert h("cross_up", 100, 99.5, 100) and h("cross_up", 100, 99, 101)
    assert not h("cross_up", 100, 101, 99) and not h("cross_up", 100, None, 101)
    assert h("cross_down", 100, 101, 100) and not h("cross_down", 100, 99, 101)
    assert h("cross", 100, 99, 101) and h("cross", 100, 101, 99) and not h("cross", 100, 101, 102)
    assert h("above", 100, None, 100.05) and not h("above", 100, None, 100)
    assert h("below", 100, None, 99.95) and not h("below", 100, None, 100)


def test_once_and_every(tmp_path, monkeypatch):
    monkeypatch.setattr(P, "FILE", str(tmp_path / "pa.json"))
    sink = Sink()
    pa = P.PriceAlerts(sink, sink)
    inst = {"key": "K", "symbol": "ABC"}

    async def run():
        once = await pa.add(inst, {"cond": "cross_up", "price": 100}, ltp=99)
        every = await pa.add(inst, {"cond": "cross", "price": 100, "trigger": "every"}, ltp=99)
        above = await pa.add(inst, {"cond": "above", "price": 100, "trigger": "every"}, ltp=99)
        for px in (99.5, 100.5, 99.0, 101.0, 101.5):
            await pa.check({"K": px})
        return once, every, above

    once, every, above = asyncio.run(run())
    assert once["status"] == "triggered" and once["fired_count"] == 1
    assert every["status"] == "active" and every["fired_count"] == 3     # up, down, up
    assert above["fired_count"] == 1                                     # ≥ repeats at most once a minute
    assert len(sink.got) == 5 and all(a["kind"] == "price" for a in sink.got)
    assert P.PriceAlerts(sink, sink).list("abc")                         # persisted
