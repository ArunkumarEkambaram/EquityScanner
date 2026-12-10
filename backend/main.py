"""FastAPI application: REST API + WebSocket + static frontend."""
from __future__ import annotations

import asyncio
import json
import os
import time
from contextlib import asynccontextmanager

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles

from . import strategy as S
from . import timeframes as T
from .alerts import Alerts
from .price_alerts import CONDS as PRICE_CONDS, PriceAlerts
from .config import DATA_DIR, STATIC_DIR, settings
from .demo import DemoProvider, demo_clock_offset
from .fundamentals import fundamentals
from .instruments import INDEX_PRESETS, fetch_index, instruments, parse_symbols, watchlists
from .live import Hub, LiveManager
from .market_data import MarketData
from .scanner import ScanManager, tf_list
from .store import Store
from .timeframes import IST_OFF, TF_ORDER, clock, get_tf
from .upstox_client import ApiError, RateLimiter, TokenError, UpstoxClient, jwt_claims


class State:
    store: Store
    md: MarketData
    scans: ScanManager
    hub: Hub
    alerts: Alerts
    price_alerts: PriceAlerts
    live: LiveManager
    provider = None
    mode = "demo"
    limiter: RateLimiter | None = None


st = State()


def _limits():
    rl = settings.get("rate_limits") or {}
    return int(rl.get("per_sec", 40)), int(rl.get("per_min", 450)), int(rl.get("per_30min", 1900))


def _tokens() -> list[tuple[str, str]]:
    """Saved Upstox tokens in order of preference: the year-long analytics token, then the daily one."""
    out = []
    if settings.get("upstox_analytics_token"):
        out.append(("analytics", settings.get("upstox_analytics_token")))
    if settings.get("upstox_token"):
        out.append(("access", settings.get("upstox_token")))
    return out


async def apply_mode():
    """Create the data provider for the configured mode and (re)start the live feed."""
    old = st.provider
    if settings.get("mode") == "upstox" and _tokens():
        if st.limiter is None:
            st.limiter = RateLimiter(*_limits())
        st.limiter.set_limits(*_limits())
        st.provider = UpstoxClient(_tokens, st.limiter)
        st.mode = "upstox"
        clock.offset = demo_clock_offset(time.time()) if os.environ.get("ES_FORCE_SIM_CLOCK") else 0.0
    else:
        st.provider = DemoProvider()
        st.mode = "demo"
        clock.offset = demo_clock_offset(time.time())
    st.md.set_provider(st.provider, st.mode)
    await st.live.configure(st.provider, st.mode)
    if old is not None and old is not st.provider:
        try:
            await old.close()
        except Exception:
            pass


@asynccontextmanager
async def lifespan(app: FastAPI):
    st.store = Store()
    st.md = MarketData(st.store)
    st.scans = ScanManager(st.md)
    st.hub = Hub()
    st.alerts = Alerts(st.hub)
    st.live = LiveManager(st.md, st.hub, st.scans, st.alerts)
    st.price_alerts = PriceAlerts(st.alerts, st.hub)
    st.live.price_alerts = st.price_alerts
    asyncio.get_running_loop().run_in_executor(None, instruments.load)
    await apply_mode()
    st.alerts.start()
    st.live.start()

    async def push_fund(sym, entry):
        await st.hub.broadcast({"type": "fund", "symbol": sym, "entry": entry,
                                "pending": fundamentals.status()["pending"]})
    fundamentals.on_result = push_fund
    yield
    await fundamentals.close()
    await st.live.stop_feed()
    if st.provider:
        await st.provider.close()


app = FastAPI(title="Equity Scanner", lifespan=lifespan)


@app.exception_handler(TokenError)
async def _token_err(_req, exc):
    return JSONResponse({"error": str(exc), "token_error": True}, status_code=401)


@app.exception_handler(ApiError)
async def _api_err(_req, exc):
    return JSONResponse({"error": str(exc)}, status_code=502)


# --------------------------------------------------------------------------- helpers
def _inst(symbol: str) -> dict:
    it = instruments.get(symbol)
    if not it:
        if not instruments.items:
            raise HTTPException(503, "Instrument list is still loading, try again in a few seconds")
        raise HTTPException(404, f"Unknown symbol {symbol}")
    return it


def _params(request: Request) -> S.Params:
    base = dict(settings.get("strategy") or {})
    qp = request.query_params
    if qp.get("params"):
        try:
            base.update(json.loads(qp["params"]))
        except Exception:
            pass
    return S.Params.from_dict(base)


def _clean(a, nd=2):
    out = []
    for x in a.tolist():
        out.append(None if x is None or (isinstance(x, float) and (x != x)) else round(x, nd))
    return out


def analytics_status() -> dict:
    tok = settings.get("upstox_analytics_token")
    if not tok:
        return {"set": False}
    saved = settings.get("analytics_saved_at")
    exp = jwt_claims(tok).get("exp")
    approx = not isinstance(exp, (int, float))
    if approx:
        exp = (saved or time.time()) + 365 * 86400   # Upstox: valid for 1 year from generation
    days = (exp - time.time()) / 86400
    return {"set": True, "expires_at": int(exp), "expires_text": T.fmt_ts(exp, False), "approx": approx,
            "days_left": int(days), "expired": days <= 0, "expiring": 0 < days <= 14,
            "rejected": bool(st.provider and "analytics" in getattr(st.provider, "bad", ()))}


def token_status() -> dict:
    tok = settings.get("upstox_token")
    saved = settings.get("token_saved_at")
    an = analytics_status()
    likely_expired = False
    if tok and saved and not (an["set"] and not an["expired"] and not an["rejected"]):
        now = time.time()
        d = T.ist_day(now)
        expiry = T.day_start(d) + int(3.5 * 3600)
        if now < expiry:
            expiry -= 86400
        likely_expired = saved < expiry
    return {"set": bool(tok) or an["set"], "saved_at": saved, "likely_expired": likely_expired,
            "access_set": bool(tok), "analytics": an,
            "active": getattr(st.provider, "active_kind", None) if st.mode == "upstox" else None,
            "ok": getattr(st.provider, "token_ok", None) if st.mode == "upstox" else None}


# --------------------------------------------------------------------------- pages
@app.get("/")
async def index():
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.middleware("http")
async def no_stale_ui(request, call_next):
    # Without this the browser may keep serving old JS/CSS after a `git pull` (heuristic caching).
    # "no-cache" still lets it reuse a file, but only after the server confirms it is unchanged (304).
    resp = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


# --------------------------------------------------------------------------- status/settings
@app.get("/api/status")
async def status():
    lim = st.provider.limiter.status() if st.provider and getattr(st.provider, "limiter", None) else {}
    return {
        "mode": st.mode,
        "token": token_status(),
        "last_error": getattr(st.provider, "last_error", None),
        "requests": getattr(st.provider, "requests", 0),
        "rate": lim,
        "instruments": {"count": len(instruments.items), "universe": len(instruments.universe()),
                        "source": instruments.source, "error": instruments.error},
        "live": st.live.status(),
        "market_open": T.is_market_open(),
        "clock": clock.now(), "clock_text": T.fmt_ts(clock.now()), "simulated": clock.offset != 0,
        "scan": st.scans.current.snapshot(include_results=False) if st.scans.current else None,
        "fundamentals": fundamentals.status(),
    }


@app.get("/api/settings")
async def get_settings():
    return settings.public()


@app.post("/api/settings")
async def post_settings(patch: dict):
    patch = dict(patch)
    # never wipe secrets with empty form fields
    for f in ("upstox_token", "upstox_analytics_token"):
        if not patch.get(f):
            patch.pop(f, None)
    if "alerts" in patch and not (patch["alerts"].get("telegram_bot_token") or "").strip():
        patch["alerts"].pop("telegram_bot_token", None)
    for k in ("token_set", "token_hint", "token_saved_at", "analytics_set", "analytics_hint", "analytics_saved_at"):
        patch.pop(k, None)
    if "alerts" in patch:
        patch["alerts"].pop("telegram_token_set", None)
    old_mode = settings.get("mode")
    old_live = json.dumps(settings.get("live"), sort_keys=True)
    settings.update(patch)
    if st.limiter:
        st.limiter.set_limits(*_limits())
    if settings.get("mode") != old_mode or (
            json.dumps(settings.get("live"), sort_keys=True) != old_live and
            (patch.get("live", {}).keys() & {"enabled", "mode"})):
        await apply_mode()
    return settings.public()


def _looks_like_analytics(tok: str) -> bool:
    c = jwt_claims(tok)
    exp, iat = c.get("exp"), c.get("iat")
    return isinstance(exp, (int, float)) and isinstance(iat, (int, float)) and exp - iat > 3 * 86400


@app.post("/api/token")
async def set_token(body: dict):
    """Save a token. kind: 'access' (daily) or 'analytics' (1 year, read-only)."""
    tok = (body.get("token") or "").strip()
    if tok.lower().startswith("bearer "):
        tok = tok[7:].strip()
    if not tok:
        raise HTTPException(400, "Token is empty")
    kind = body.get("kind") or "access"
    note = None
    if kind == "access" and _looks_like_analytics(tok):
        kind, note = "analytics", "This is a long-lived analytics token, so it was saved as one."
    field = "upstox_analytics_token" if kind == "analytics" else "upstox_token"
    settings.update({field: tok, "mode": "upstox"})
    await apply_mode()
    out = await _verify(kind)
    out["kind"] = kind
    if note:
        out["note"] = note
    return out


async def _verify(kind: str | None = None) -> dict:
    try:
        r = await st.provider.check(kind)
        return {"ok": True, **r, "token": token_status()}
    except TokenError as e:
        return {"ok": False, "error": str(e), "token": token_status()}
    except Exception as e:
        return {"ok": False, "error": f"Saved, but could not verify: {e}", "token": token_status()}


@app.post("/api/token/test")
async def test_token():
    if st.mode != "upstox":
        return {"ok": False, "error": "Running in demo mode"}
    st.provider.bad.clear()   # give tokens rejected earlier another chance
    st.provider.token_ok = None
    return await _verify()


@app.post("/api/token/clear")
async def clear_token(body: dict):
    field = "upstox_analytics_token" if body.get("kind") == "analytics" else "upstox_token"
    settings.update({field: ""})
    if not _tokens():
        settings.update({"mode": "demo"})
    await apply_mode()
    return {"ok": True, "token": token_status(), "mode": st.mode}


@app.post("/api/mode")
async def set_mode(body: dict):
    mode = body.get("mode")
    if mode not in ("demo", "upstox"):
        raise HTTPException(400, "mode must be demo or upstox")
    if mode == "upstox" and not _tokens():
        raise HTTPException(400, "Paste your Upstox access or analytics token first")
    settings.update({"mode": mode})
    await apply_mode()
    return {"mode": st.mode}


@app.get("/api/timeframes")
async def timeframes():
    return tf_list()


@app.get("/api/search")
async def search(q: str = "", limit: int = 20):
    return [{"key": i["key"], "symbol": i["symbol"], "name": i["name"], "series": i["series"]}
            for i in instruments.search(q, limit)]


@app.post("/api/instruments/reload")
async def reload_instruments():
    await asyncio.to_thread(instruments.load, True)
    return {"count": len(instruments.items), "source": instruments.source, "error": instruments.error}


# --------------------------------------------------------------------------- chart
@app.get("/api/chart")
async def chart(request: Request, symbol: str, tf: str = "15m"):
    it = _inst(symbol)
    tfo = get_tf(tf)
    p = _params(request)
    arr = await st.md.get_tf(it["key"], tfo.code, max_age=15)
    htf_arr = None if p.use_current_tf else await st.md.get_tf(it["key"], p.htf, max_age=15)
    try:
        await st.md.bulk_quotes([it["key"]], max_age=15)
    except TokenError:
        raise
    except Exception:
        pass
    q = st.md.quote_info(it["key"])
    if len(arr) == 0:
        return {"symbol": it["symbol"], "key": it["key"], "name": it["name"], "tf": tfo.code, "empty": True,
                "quote": q, "params": p.to_dict()}
    r, forming = S.run_on_tf(arr, tfo, p, htf_arr)
    col = S.colors(r)
    pal = {S.C_ORANGE: 0, S.C_GREEN: 1, S.C_GREEN_LIGHT: 2, S.C_RED: 3, S.C_RED_LIGHT: 4}
    sigs = []
    for name, a in S.signal_arrays(r).items():
        for i in np.flatnonzero(a):
            sigs.append([int(i), name])
    sigs.sort()
    return {
        "symbol": it["symbol"], "key": it["key"], "name": it["name"], "tf": tfo.code,
        "params": p.to_dict(), "forming": forming, "quote": q, "ist_offset": IST_OFF,
        "intraday": tfo.kind == "min",
        "t": [int(x) for x in r["ts"].tolist()],
        "o": _clean(r["o"]), "h": _clean(r["h"]), "l": _clean(r["l"]), "c": _clean(r["c"]),
        "v": _clean(r["v"], 0),
        "f1": _clean(r["f1"], 3), "f2": _clean(r["f2"], 3), "tr": _clean(r["trend"], 3),
        "top": _clean(r["top"], 3), "bot": _clean(r["bot"], 3),
        "dir": r["dir"].tolist(), "cond": r["cond"].tolist(),
        "bc": [pal[x] for x in col["bar"].tolist()],
        "fc": [pal[x] for x in col["ma_fast"].tolist()],
        "tc": [pal[x] for x in col["ma_trend"].tolist()],
        "sig": sigs,
        "summary": S.summarize(r, tfo, forming),
        "history": S.signal_history(r, forming),
        "bar_end": T.bar_end(r["ts"][-1], tfo),
    }


@app.get("/api/mtf")
async def mtf(request: Request, symbol: str):
    it = _inst(symbol)
    p = _params(request)
    out = []
    htf_cache = {}
    for code in TF_ORDER:
        tf = get_tf(code)
        try:
            arr = await st.md.get_tf(it["key"], code, max_age=30)
            htf_arr = None
            if not p.use_current_tf:
                if p.htf not in htf_cache:
                    htf_cache[p.htf] = await st.md.get_tf(it["key"], p.htf, max_age=30)
                htf_arr = htf_cache[p.htf]
            if len(arr) == 0:
                out.append({"tf": code, "empty": True})
                continue
            r, forming = S.run_on_tf(arr, tf, p, htf_arr, 1500)
            out.append(S.summarize(r, tf, forming))
        except TokenError:
            raise
        except Exception as e:
            out.append({"tf": code, "error": str(e)})
    return {"symbol": it["symbol"], "rows": out}


@app.get("/api/backtest")
async def backtest(request: Request, symbol: str, tf: str = "1D", mode: str = "long", fill: str = "close",
                   fee: float | None = None):
    it = _inst(symbol)
    tfo = get_tf(tf)
    p = _params(request)
    arr = await st.md.get_tf(it["key"], tfo.code, max_age=30)
    htf_arr = None if p.use_current_tf else await st.md.get_tf(it["key"], p.htf, max_age=30)
    if len(arr) == 0:
        return {"empty": True}
    r, forming = S.run_on_tf(arr, tfo, p, htf_arr)
    fee = settings.get("backtest", "fee_pct") if fee is None else fee
    res = S.backtest(r, "longshort" if mode == "longshort" else "long", fill, float(fee or 0), forming)
    res.update({"symbol": it["symbol"], "tf": tfo.code, "mode": mode, "fill": fill, "fee": fee,
                "from": int(arr[0, 0]), "to": int(arr[-1, 0]), "bars": len(arr)})
    return res


# --------------------------------------------------------------------------- watchlists
def _list_out(l, detail=False):
    d = {"id": l["id"], "name": l["name"], "count": len(l["keys"]), "created": l.get("created"),
         "live": l["id"] in (settings.get("live", "stream_lists") or [])}
    if detail:
        d["symbols"] = [{"key": k, "symbol": (instruments.get(k) or {}).get("symbol", k),
                         "name": (instruments.get(k) or {}).get("name", "")} for k in l["keys"]]
    return d


# --------------------------------------------------------------------------- chart drawings
DRAW_FILE = os.path.join(DATA_DIR, "drawings.json")
_DRAW_TYPES = {"trend", "ray", "hline", "hray", "rect", "range", "long", "short", "fib"}


def _drawings_load() -> dict:
    try:
        with open(DRAW_FILE, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


@app.get("/api/drawings")
async def get_drawings(symbol: str):
    sym = symbol.strip().upper()
    return {"symbol": sym, "drawings": _drawings_load().get(sym, [])}


@app.put("/api/drawings")
async def put_drawings(body: dict):
    sym = (body.get("symbol") or "").strip().upper()
    items = body.get("drawings")
    if not sym or not isinstance(items, list) or len(items) > 1000:
        raise HTTPException(400, "Bad drawings payload")
    clean = []
    for d in items:
        if not isinstance(d, dict) or d.get("type") not in _DRAW_TYPES or not isinstance(d.get("pts"), list):
            continue
        clean.append(d)
    data = _drawings_load()
    if clean:
        data[sym] = clean
    else:
        data.pop(sym, None)
    tmp = DRAW_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(data, fh)
    os.replace(tmp, DRAW_FILE)
    return {"ok": True, "count": len(clean)}


@app.get("/api/lists")
async def lists(keys: int = 0):
    out = []
    for l in watchlists.lists:
        d = _list_out(l)
        if keys:
            d["keys"] = list(l["keys"])
        out.append(d)
    return out


@app.get("/api/lists/{lid}")
async def list_detail(lid: str):
    l = watchlists.get(lid)
    if not l:
        raise HTTPException(404, "List not found")
    return _list_out(l, True)


@app.post("/api/lists")
async def create_list(body: dict):
    keys, missing = parse_symbols(body.get("text") or "")
    keys += [k for k in body.get("keys") or [] if instruments.get(k)]
    if not keys:
        raise HTTPException(400, "No valid NSE symbols found" + (f" (unmatched: {', '.join(missing[:20])})" if missing else ""))
    l = watchlists.create((body.get("name") or "My list").strip(), keys)
    return {"list": _list_out(l), "matched": len(keys), "missing": missing}


@app.post("/api/lists/upload")
async def upload_list(name: str = Form("Uploaded list"), file: UploadFile = File(...), list_id: str = Form("")):
    raw = await file.read()
    if file.filename and file.filename.lower().endswith((".xlsx", ".xls")):
        raise HTTPException(400, "Please save Excel files as CSV first")
    text = raw.decode("utf-8", errors="ignore")
    keys, missing = parse_symbols(text)
    if not keys:
        raise HTTPException(400, "No valid NSE symbols found in the file")
    if list_id and watchlists.get(list_id):
        l = watchlists.get(list_id)
        l = watchlists.update(list_id, keys=l["keys"] + keys)
    else:
        l = watchlists.create(name.strip() or (file.filename or "Uploaded list"), keys)
    return {"list": _list_out(l), "matched": len(keys), "missing": missing}


@app.put("/api/lists/{lid}")
async def update_list(lid: str, body: dict):
    l = watchlists.get(lid)
    if not l:
        raise HTTPException(404, "List not found")
    keys = None
    missing = []
    before = set(l["keys"])
    if "text" in body:
        keys, missing = parse_symbols(body.get("text") or "")
    if isinstance(body.get("keys"), list):   # exact contents/order (e.g. undoing a removal)
        keys = list(dict.fromkeys(instruments.get(k)["key"] for k in body["keys"] if instruments.get(k)))
    if body.get("add"):
        if isinstance(body["add"], str):
            add, missing = parse_symbols(body["add"])
        else:
            add = [k for k in body["add"] if instruments.get(k)]
            add = [instruments.get(k)["key"] for k in add]
        keys = (keys if keys is not None else l["keys"]) + add
    if body.get("remove"):
        rm = set(body["remove"])
        keys = [k for k in (keys if keys is not None else l["keys"]) if k not in rm]
    l = watchlists.update(lid, body.get("name"), keys)
    after = set(l["keys"])
    changes = {"added": len(after - before), "removed": len(before - after)}
    if "live" in body:
        sl = list(settings.get("live", "stream_lists") or [])
        if body["live"] and lid not in sl:
            sl.append(lid)
        if not body["live"]:
            sl = [x for x in sl if x != lid]
        settings.update({"live": {"stream_lists": sl}})
    return {"list": _list_out(l, True), "missing": missing, **changes}


@app.delete("/api/lists/{lid}")
async def delete_list(lid: str):
    watchlists.delete(lid)
    sl = [x for x in (settings.get("live", "stream_lists") or []) if x != lid]
    settings.update({"live": {"stream_lists": sl}})
    return {"ok": True}


@app.get("/api/indices")
async def indices():
    return list(INDEX_PRESETS.keys())


@app.post("/api/lists/import-index")
async def import_index(body: dict):
    name = body.get("index")
    try:
        keys, missing = await asyncio.to_thread(fetch_index, name)
    except Exception as e:
        raise HTTPException(502, str(e))
    if not keys:
        raise HTTPException(502, "Index file downloaded but no symbols matched")
    l = watchlists.create(name, keys)
    return {"list": _list_out(l), "matched": len(keys), "missing": missing}


# --------------------------------------------------------------------------- scanning
@app.post("/api/scan")
async def start_scan(filters: dict):
    if not instruments.items:
        raise HTTPException(503, "Instrument list is still loading")
    job = st.scans.start(filters)
    return job.snapshot(include_results=False)


@app.post("/api/board")
async def start_board(body: dict):
    """Watchlist panel on the chart page: quotes + strategy state for every stock in a list
    (or the last scan's matches) on one timeframe. Poll it with GET /api/scan/{id}."""
    src = body.get("source") or ""
    if src == "__scan":
        j = st.scans.current
        keys = list(j.results.keys()) if j else []
    else:
        l = watchlists.get(src)
        if not l:
            raise HTTPException(404, "Watchlist not found")
        keys = list(l["keys"])
    tf = get_tf(body.get("tf") or "15m").code
    live_ok = bool(st.live.feed and st.live.feed.connected)
    job = st.scans.start_board(keys[:2000], tf, body.get("params"), max_age=60 if live_ok else 300,
                               bt_mode="longshort" if body.get("bt_mode") == "longshort" else "long")
    out = job.snapshot(include_results=False)
    out["symbols"] = [{"key": k, "symbol": (instruments.get(k) or {}).get("symbol", k),
                       "name": (instruments.get(k) or {}).get("name", "")} for k in keys[:2000]]
    return out


@app.get("/api/scan/current")
async def current_scan():
    j = st.scans.current
    return j.snapshot() if j else {}


@app.get("/api/scan/{jid}")
async def scan_status(jid: str, since: int = -1):
    j = st.scans.get(jid)
    if not j:
        raise HTTPException(404, "Scan not found")
    return j.snapshot(since)


@app.post("/api/scan/{jid}/cancel")
async def scan_cancel(jid: str):
    j = st.scans.get(jid)
    if j:
        j.cancelled = True
    return {"ok": True}


@app.get("/api/scan/{jid}/csv")
async def scan_csv(jid: str):
    j = st.scans.get(jid)
    if not j:
        raise HTTPException(404, "Scan not found")
    return PlainTextResponse(j.to_csv(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="scan_{jid}.csv"'})


@app.post("/api/scan/{jid}/save-list")
async def scan_save(jid: str, body: dict):
    j = st.scans.get(jid)
    if not j or not j.results:
        raise HTTPException(400, "No results to save")
    l = watchlists.create(body.get("name") or f"Scan {time.strftime('%d %b %H:%M')}", list(j.results.keys()))
    return {"list": _list_out(l)}


# --------------------------------------------------------------------------- alerts/cache
@app.get("/api/alerts")
async def alerts_log():
    return {"alerts": list(st.alerts.log), "telegram_error": st.alerts.tg_last_error}


@app.post("/api/alerts/test")
async def alerts_test():
    a = {"key": "TEST", "symbol": "TEST", "tf": "15m", "type": "Entry", "price": 123.45,
         "t": int(clock.now()), "trend": 1, "test": True}
    await st.alerts.fire(a, force=True)
    return {"ok": True}


def _ltp(key: str):
    q = st.md.quote_info(key) or {}
    return q.get("ltp")


@app.get("/api/price-alerts")
async def price_alerts_list(symbol: str = ""):
    return {"alerts": st.price_alerts.list(symbol), "conds": PRICE_CONDS,
            "live": bool(st.live.feed and st.live.feed.connected)}


@app.post("/api/price-alerts")
async def price_alerts_add(body: dict):
    it = _inst(str(body.get("symbol") or ""))
    try:
        await st.md.bulk_quotes([it["key"]], max_age=15)
    except Exception:
        pass
    try:
        return {"alert": await st.price_alerts.add(it, body, _ltp(it["key"]))}
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.put("/api/price-alerts/{aid}")
async def price_alerts_update(aid: str, body: dict):
    a = st.price_alerts.get(aid)
    if not a:
        raise HTTPException(404, "No such alert")
    try:
        return {"alert": await st.price_alerts.update(aid, body, _ltp(a["key"]))}
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.delete("/api/price-alerts/{aid}")
async def price_alerts_delete(aid: str):
    if aid == "triggered":
        return {"deleted": await st.price_alerts.delete(triggered=True)}
    return {"deleted": await st.price_alerts.delete(aid)}


@app.post("/api/telegram/test")
async def telegram_test():
    ok, msg = await st.alerts.send_telegram("✅ Equity Scanner: Telegram alerts are working.")
    return {"ok": ok, "message": msg}


@app.get("/api/cache")
async def cache_stats():
    return st.store.stats()


# --------------------------------------------------------------------------- fundamentals (Screener.in)
def _fund_on():
    if not fundamentals.enabled():
        raise HTTPException(403, "Fundamentals are switched off in Settings")


@app.get("/api/fundamentals/status")
async def fund_status():
    return fundamentals.status()


@app.get("/api/fundamentals/{symbol}")
async def fund_one(symbol: str, refresh: bool = False):
    _fund_on()
    sym = symbol.strip().upper()
    entry = await fundamentals.get(sym, refresh=refresh)
    if "error" in entry and fundamentals.stale(sym):   # keep showing the last good copy
        return {**fundamentals.stale(sym), "refresh_error": entry["error"]}
    return entry


@app.post("/api/fundamentals")
async def fund_many(body: dict):
    """Cached entries now; missing/expired ones are fetched in the background, 1/second,
    and pushed to the browser as {"type": "fund"} WebSocket messages."""
    _fund_on()
    syms = [str(s).strip().upper() for s in (body.get("symbols") or []) if str(s).strip()]
    if body.get("cached_only"):
        return {"data": {s: e for s in syms if (e := fundamentals.cached(s) or fundamentals.stale(s))}, "pending": 0}
    return fundamentals.request(syms)


@app.post("/api/fundamentals/stop")
async def fund_stop():
    fundamentals.cancel_queue()
    return fundamentals.status()


@app.post("/api/fundamentals/clear")
async def fund_clear():
    fundamentals.cancel_queue()
    fundamentals.clear()
    return fundamentals.status()


@app.post("/api/cache/clear")
async def cache_clear():
    st.store.clear()
    st.md.today.clear()
    st.md.quotes.clear()
    return st.store.stats()


# --------------------------------------------------------------------------- websocket
@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    st.hub.add(ws)
    await st.hub.send(ws, {"type": "status", "status": st.live.status()})
    try:
        while True:
            msg = await ws.receive_json()
            c = st.hub.clients.get(ws)
            if c is None:
                break
            if msg.get("action") == "watch":
                keys = set()
                for s in msg.get("symbols") or []:
                    it = instruments.get(s)
                    if it:
                        keys.add(it["key"])
                c["watch"] = keys
            elif msg.get("action") == "panel":
                keys = []
                for s in msg.get("symbols") or []:
                    it = instruments.get(s)
                    if it:
                        keys.append(it["key"])
                c["panel"] = set(keys[:2000])
                try:
                    c["panel_tf"] = get_tf(msg.get("tf") or "15m").code
                except ValueError:
                    c["panel_tf"] = None
                c["board"] = msg.get("board")
            elif msg.get("action") == "scan":
                c["job"] = msg.get("job")
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        st.hub.remove(ws)
