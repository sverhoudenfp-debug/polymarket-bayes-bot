#!/usr/bin/env python3
"""Maakt elke minuut /opt/mm/www/polytutor.json voor de dashboardpagina /polytutor.

Bot 1 (polymarket-btc-5min-black-scholes-bot, paper_ab.py): per versie de winst per 5-min-ronde,
uitgerekend zoals de maker het in ab_report.py doet (afrekenen op Polymarkets eigen uitslag).
Bot 2 (polymarket-black-scholes-hft-bot): saldo en trades uit status.json en trades.jsonl.
"""
import json
import os
import time
from collections import defaultdict
from pathlib import Path

BS5 = Path(os.environ.get("BS5_DATA", "/opt/mm/pt/bs5/paper_data"))
HFT = Path(os.environ.get("HFT_OUT", "/opt/mm/pt/hft/out"))
OUT = Path(os.environ.get("PT_OUT", "/opt/mm/www/polytutor.json"))
START = 100.0

ARMS = [
    ("taker_v1", "Origineel: kopen", "De bot zoals de maker hem schreef: koopt het aanbod als zijn Black-Scholes-kans hoger is dan prijs + kosten. Kijkt elke 3 s. Max $5 per ronde."),
    ("maker_mid", "Bieden rond de marktprijs", "Zet biedingen rond het midden van Polymarkets eigen prijs, zonder eigen voorspelling. Wacht tot iemand ze raakt (geen kosten voor wie biedt)."),
    ("maker_model", "Bieden rond het model", "Zet biedingen rond de Black-Scholes-kans van de bot zelf."),
    ("maker_anchored", "Bieden: marktprijs + koersbeweging", "Zet biedingen rond de marktprijs, verschoven met hoe ver Bitcoin net bewogen is op Binance en OKX."),
]
LADDER = (0, 100, 200, 300, 400)


def read(path: Path):
    out = []
    if not path.exists():
        return out
    with open(path) as fh:
        for line in fh:
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
    return out


def bs5():
    outcomes = {r["window_ts"]: r["outcome"] for r in read(BS5 / "settlements.jsonl")}
    ran = defaultdict(set)
    for r in read(BS5 / "windows.jsonl"):
        if r["window_ts"] in outcomes:
            for a in r.get("arms") or []:
                ran[a].add(r["window_ts"])
    per = defaultdict(lambda: defaultdict(float))
    staked = defaultdict(float)
    fees = defaultdict(float)
    fills = defaultdict(int)
    pending = defaultdict(set)
    for f in read(BS5 / "fills.jsonl"):
        a, w = f["arm"], f["window_ts"]
        if w not in outcomes:
            pending[a].add(w)
            continue
        if w not in ran[a]:
            continue
        s = 1 if f["side"] == "buy" else -1
        pay = 100.0 if outcomes[w] == "up" else 0.0
        per[a][w] += s * f["size"] * (pay - f["price_c"]) / 100.0
        staked[a] += f["size"] * (f["price_c"] if s > 0 else 100 - f["price_c"]) / 100.0
        fills[a] += 1
    for t in read(BS5 / "taker_v1.jsonl"):
        w = t["window_ts"]
        if w not in outcomes:
            pending["taker_v1"].add(w)
            continue
        if w not in ran["taker_v1"]:
            continue
        cost = t["entry"] + t["fee"]
        per["taker_v1"][w] += (1.0 if t["side"] == outcomes[w] else 0.0) - cost
        staked["taker_v1"] += cost
        fees["taker_v1"] += t["fee"]
        fills["taker_v1"] += 1

    def summary(a):
        ws = sorted(ran[a])
        xs = [per[a].get(w, 0.0) for w in ws]
        cum, curve = START, []
        for w, x in zip(ws, xs):
            cum += x
            curve.append([w, round(cum, 4)])
        traded = [(w, per[a][w]) for w in ws if w in per[a]]
        return {
            "rounds": len(ws), "traded": len(traded), "fills": fills[a],
            "wins": sum(1 for _, x in traded if x > 0), "losses": sum(1 for _, x in traded if x < 0),
            "pnl": round(sum(xs), 4), "balance": round(START + sum(xs), 4), "start": START,
            "staked": round(staked[a], 2), "fees": round(fees[a], 2), "waiting": len(pending[a]),
            "recent": [{"w": w, "pnl": round(x, 4)} for w, x in traded[-20:]][::-1],
            "curve": curve[-400:],
        }

    versions = [{"id": a, "name": n, "how": h, **summary(a)} for a, n, h in ARMS]
    ladder = []
    for kind, label in (("mid", "Marktprijs"), ("model", "Model"), ("anchored", "Marktprijs + koers")):
        row = {"kind": label, "cells": []}
        for ms in LADDER:
            s = summary(f"maker_{kind}_{ms}ms")
            row["cells"].append({"ms": ms, "pnl": s["pnl"], "fills": s["fills"], "rounds": s["rounds"]})
        ladder.append(row)
    st = {}
    try:
        st = json.loads((BS5 / "status.json").read_text())
    except (OSError, ValueError):
        pass
    return {"versions": versions, "ladder": ladder, "live": {"t": st.get("t"), "vol_ready": st.get("vol_ready")}}


def hft():
    st = {}
    try:
        st = json.loads((HFT / "status.json").read_text())
    except (OSError, ValueError):
        pass
    rows = read(HFT / "trades.jsonl")
    opened = {r["id"]: r for r in rows if r["kind"] == "open"}
    closed = [r for r in rows if r["kind"] == "close"]
    done = {r["id"] for r in closed}
    start = float(st.get("start_capital") or 200.0)
    cum, curve = start, []
    for r in closed:  # [tijd, saldo, winst/verlies van deze trade, markt] voor de saldografiek op het dashboard
        p = r.get("pnl") or 0.0
        cum += p
        curve.append([r["t"], round(cum, 4), round(p, 4), f'{r.get("asset", "")} {r.get("tf", "")}'.strip()])
    reasons = defaultdict(int)
    for r in closed:
        reasons[r.get("reason") or "?"] += 1
    by_asset = defaultdict(lambda: {"n": 0, "pnl": 0.0})
    for r in closed:
        k = f'{r["asset"]} {r["tf"]}'
        by_asset[k]["n"] += 1
        by_asset[k]["pnl"] = round(by_asset[k]["pnl"] + (r.get("pnl") or 0.0), 4)
    pnl = sum(r.get("pnl") or 0.0 for r in closed)
    recent = [{**opened.get(r["id"], {}), **r} for r in closed[-25:]][::-1]
    # een positie zonder afsluiting die ouder is dan 1 uur is verloren gegaan bij een herstart: niet meer tonen
    open_rows = [r for i, r in opened.items() if i not in done and r["t"] > time.time() - 3600][-10:]
    return {
        "name": "HFT-bot (6 munten, 5 en 15 min)",
        "start": start, "balance": round(start + pnl, 4), "pnl": round(pnl, 4),
        "trades": len(closed), "wins": sum(1 for r in closed if (r.get("pnl") or 0) > 0),
        "losses": sum(1 for r in closed if (r.get("pnl") or 0) < 0), "open": len(open_rows),
        "staked": round(sum(r.get("cost") or 0 for r in closed), 2),
        "fees": round(sum(r.get("fee") or 0 for r in closed), 2),
        "reasons": dict(reasons), "by_asset": dict(sorted(by_asset.items())),
        "recent": recent, "open_rows": open_rows[::-1], "curve": curve[-20000:],
        "live": {"t": st.get("t"), "sources": st.get("sources"), "offsets": st.get("offsets")},
    }


def main():
    while True:
        doc = {"updated": time.time()}
        for k, fn in (("bs5", bs5), ("hft", hft)):
            try:
                doc[k] = fn()
            except Exception as ex:   # een fout in de ene bot mag de andere niet blokkeren
                doc[k] = {"error": str(ex)[:200]}
        tmp = OUT.with_suffix(".tmp")
        tmp.write_text(json.dumps(doc))
        tmp.replace(OUT)
        if os.environ.get("PT_ONCE"):
            return
        time.sleep(60)


if __name__ == "__main__":
    main()
