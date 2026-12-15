#!/usr/bin/env python3
"""Per 15-min-ronde, per minuut: Kalshi JA bied/vraag (candlesticks) en Polymarket UP-prijs (prices-history).
Voor de analyse 'paar kopen onder $1 en vóór het einde weer verkopen'. Schrijft minutes.jsonl.
Gebruik: python3 s4_exit_collect.py <dagen>"""
import json, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
ET = ZoneInfo("America/New_York")
ASSETS = ["btc", "eth", "sol", "xrp", "doge", "hype", "bnb"]
K = "https://api.elections.kalshi.com/trade-api/v2"
G = "https://gamma-api.polymarket.com"
C = "https://clob.polymarket.com"


def get(url, tries=4):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "s4-analyse"}), timeout=20) as r:
                return json.load(r)
        except Exception:
            time.sleep(1 + 2 * i)
    return None


def kev(a, end):
    d = datetime.fromtimestamp(end, tz=timezone.utc).astimezone(ET)
    return f"KX{a.upper()}15M-{d:%y}{d:%b}".upper() + f"{d:%d%H%M}"


def num(x):
    if x is None:
        return None
    x = float(x)
    return x / 100 if x > 1.0001 else x


def ohlc(c, side):
    """Kalshi candlestick veld (yes_bid / yes_ask): dollars of centen, oude of nieuwe veldnamen."""
    o = c.get(side) or {}
    out = {}
    for k in ("open", "high", "low", "close"):
        v = o.get(f"{k}_dollars", o.get(k))
        out[k] = num(v)
    return out


def one(job):
    a, s = job
    ev = get(f"{G}/events?slug={a}-updown-15m-{s}")
    if not ev:
        return None
    e = ev[0]; m = (e.get("markets") or [{}])[0]
    try:
        outs = [x.lower() for x in json.loads(m["outcomes"])]; toks = json.loads(m["clobTokenIds"])
        up = toks[outs.index("up")]
        pr = [float(x) for x in json.loads(m.get("outcomePrices") or "[]")]
        pm_up_won = pr[outs.index("up")] > 0.5 if pr and max(pr) > 0.99 else None
    except Exception:
        return None
    fs = m.get("feeSchedule"); fs = json.loads(fs) if isinstance(fs, str) else (fs or {})
    km = (get(f"{K}/markets?event_ticker={kev(a, s + 900)}") or {}).get("markets") or []
    if not km:
        return None
    km = km[0]; tk = km["ticker"]
    ph = (get(f"https://data-api.polymarket.com/v2/prices-history?token_id={up}&start={s}&end={s + 900}&bucket_seconds=60") or {}).get("data") or []
    kc = (get(f"{K}/series/KX{a.upper()}15M/markets/{tk}/candlesticks?start_ts={s}&end_ts={s + 900}&period_interval=1") or {}).get("candlesticks") or []
    if not ph or not kc:
        return None
    return dict(a=a, s=s, pm_rate=fs.get("rate"), pm_up_won=pm_up_won, k_res=km.get("result"),
                pm=[[int(x["timestamp"]), float(x["price"])] for x in ph if x.get("resolution_seconds") == 60],
                k=[[int(c.get("end_period_ts") or 0), ohlc(c, "yes_bid"), ohlc(c, "yes_ask")] for c in kc])


days = float(sys.argv[1]) if len(sys.argv) > 1 else 3
now = int(time.time()); last = now - now % 900 - 1800
jobs = [(a, s) for a in ASSETS for s in range(int(last - days * 86400), last, 900)]
n = 0
with ThreadPoolExecutor(12) as ex, open("minutes.jsonl", "w") as fh:
    for r in ex.map(one, jobs):
        if r:
            fh.write(json.dumps(r) + "\n"); n += 1
print("klaar", n, "van", len(jobs))
