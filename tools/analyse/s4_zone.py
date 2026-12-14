#!/usr/bin/env python3
"""Strategie 4+: per 15-min-ronde de startprijs en eindprijs van Polymarket (Chainlink) en Kalshi (CF Benchmarks).
Schrijft rounds.jsonl. Gebruik: python3 s4_zone.py <dagen>"""
import json, sys, time, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
ET = ZoneInfo("America/New_York")
ASSETS = ["btc", "eth", "sol", "xrp", "doge", "hype", "bnb"]
K = "https://api.elections.kalshi.com/trade-api/v2"
G = "https://gamma-api.polymarket.com"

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

def one(job):
    a, s = job
    ev = get(f"{G}/events?slug={a}-updown-15m-{s}")
    if not ev:
        return None
    e = ev[0]; md = e.get("eventMetadata") or {}
    m = (e.get("markets") or [{}])[0]
    try:
        pr = [float(x) for x in json.loads(m.get("outcomePrices") or "[]")]
    except Exception:
        pr = []
    km = (get(f"{K}/markets?event_ticker={kev(a, s + 900)}") or {}).get("markets") or []
    if not km:
        return None
    km = km[0]
    return dict(a=a, s=s, pm_s=md.get("priceToBeat"), pm_f=md.get("finalPrice"), pm_up=(pr[0] > 0.5) if len(pr) == 2 and max(pr) > 0.99 else None,
                k_s=km.get("floor_strike"), k_f=km.get("expiration_value"), k_res=km.get("result"))

days = float(sys.argv[1]) if len(sys.argv) > 1 else 3
now = int(time.time()); last = now - now % 900 - 900
jobs = [(a, s) for a in ASSETS for s in range(int(last - days * 86400), last, 900)]
with ThreadPoolExecutor(16) as ex, open("rounds.jsonl", "w") as fh:
    for r in ex.map(one, jobs):
        if r:
            fh.write(json.dumps(r) + "\n")
print("klaar", len(jobs))
