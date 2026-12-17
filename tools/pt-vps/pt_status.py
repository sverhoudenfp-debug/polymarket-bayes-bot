#!/usr/bin/env python3
"""Maakt elke minuut /opt/mm/www/polytutor.json voor de dashboardpagina /polytutor.

Bot 2 (polymarket-black-scholes-hft-bot, Polymarket), Bot 3 (dezelfde strategie op predict.fun) en Bot 4 (op Kalshi):
saldo en trades uit status.json en trades.jsonl. Bot 1 is gestopt (16 dec) en staat niet meer op de pagina.
"""
import json
import os
import time
from collections import defaultdict
from pathlib import Path

HFT = Path(os.environ.get("HFT_OUT", "/opt/mm/pt/hft/out"))
HFTPF = Path(os.environ.get("HFTPF_OUT", "/opt/mm/pt/hftpf/out"))
HFTK = Path(os.environ.get("HFTK_OUT", "/opt/mm/pt/hftk/out"))
OUT = Path(os.environ.get("PT_OUT", "/opt/mm/www/polytutor.json"))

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


def hft(HFT=HFT, name="HFT-bot (6 munten, 5 en 15 min)"):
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
        "name": name,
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
        for k, fn in (("hft", hft), ("hftpf", lambda: hft(HFTPF, "HFT-bot op predict.fun (3 munten, 5 en 15 min)")),
                      ("hftk", lambda: hft(HFTK, "HFT-bot op Kalshi (6 munten, 15 min)"))):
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
