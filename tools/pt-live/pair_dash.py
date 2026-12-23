#!/usr/bin/env python3
"""Stuurt de cijfers (elke 10 s) en de radar (elke 2 s) van strategie 4 naar het dashboard. Leest verder niets en kan niets aan de bot veranderen."""
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

import httpx

STAND = Path(os.environ.get("PAIR_STAND", Path(__file__).resolve().parent / ".state" / "strategie4" / "stand.json"))
RADAR = Path(os.environ.get("PAIR_RADAR", "/run/strategie4/radar.json"))


def prices(home, slugs):
    """Gemiddelde koopprijs per aandeel, mét kosten: {ronde: [predict.fun, Polymarket]}. Leest de logboeken van de bot alleen-lezen."""
    out = {s: [None, None] for s in slugs}; q = ",".join("?" * len(out)); avg = lambda usd, n: round(usd / n, 4) if n > 0 else None
    if not out: return out
    for i, (f, sql) in enumerate((("predict.db", "SELECT slug,shares,usd,0 FROM pf WHERE side='BUY' AND state='FILLED' AND slug"), ("polymarket.db", "SELECT tag,shares,usd,fee FROM orders WHERE side='BUY' AND state='FILLED' AND tag"))):
        db = sqlite3.connect(f"file:{home / f}?mode=ro", uri=True, timeout=1); tot = {}
        try:
            for s, n, usd, fee in db.execute(f"{sql} IN ({q})", list(out)): a = tot.setdefault(s, [0.0, 0.0]); a[0] += float(usd or 0) + float(fee or 0); a[1] += float(n or 0)
        finally: db.close()
        for s, (usd, n) in tot.items(): out[s][i] = avg(usd, n)
    return out


def enrich(doc, home):
    """Zet bij open en afgeronde rondes `a`: [Up op predict.fun?, gemiddelde predict.fun, gemiddelde Polymarket]. Lukt dat niet, dan gaat alles gewoon door zonder."""
    try:
        rows = {}
        if doc["last"]:
            with open(home / "s4echt.jsonl", "rb") as f:
                f.seek(max(0, f.seek(0, 2) - 200_000))
                for l in f.read().decode(errors="replace").splitlines():
                    try: r = json.loads(l); rows[round(r["t"]), r["title"]] = (r["mk"], next((h.split()[1] == "Up" for h in r["how"] if h.startswith("predict ")), None))
                    except (ValueError, KeyError, IndexError): pass
        todo = []
        for o in doc["open"]:
            c, w = o["title"].split() if " " in o["title"] else ("", "0m")
            todo.append((o, f"{c.lower()}-updown-{w}-{round(o['end']) - int(w[:-1]) * 60}", o["up"]))
        todo += [(x, *rows[x["t"], x["title"]]) for x in doc["last"] if (x["t"], x["title"]) in rows]
        p = prices(home, {s for _, s, _ in todo})
        for x, s, up in todo:
            if up is not None and p[s] != [None, None]: x["a"] = [bool(up), *p[s]]
    except Exception as x: print(f"koopprijzen: {type(x).__name__}: {str(x)[:120]}", file=sys.stderr, flush=True)
    return doc


def push(h, url, key, code, kind, doc):
    r = h.post(url.rstrip("/") + "/rest/v1/rpc/pf_live_put", json={"p_code": code, "p_kind": kind, "p_doc": doc}, headers={"apikey": key}); r.raise_for_status(); return r.json() is True


def main():
    code = (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "dash_write").read_text().strip(); sent, err, h = {}, "", httpx.Client(timeout=10, headers={"user-agent": "strategie4-dash"})
    while True:
        t0 = time.time()
        for kind, f, every in (("radar", RADAR, 0), ("pair", STAND, 5)):
            m, at = sent.get(kind, (0, 0))
            if t0 - at < every: continue
            try:
                n = f.stat().st_mtime
                if n == m: continue
                doc = json.loads(f.read_text())
                if kind == "pair": enrich(doc, STAND.parent)
                if not push(h, os.environ["DASH_URL"], os.environ["DASH_KEY"], code, kind, doc): raise RuntimeError("opslag weigert de code")
                sent[kind] = (n, t0); err = ""
            except FileNotFoundError: pass                            # de bot draait (nog) niet
            except Exception as x:
                e = f"{kind}: {type(x).__name__}: {str(x)[:120]}"
                if e != err: print(e, file=sys.stderr, flush=True)
                err = e; time.sleep(3)
        time.sleep(max(.5, 2 - (time.time() - t0)))


if __name__ == "__main__": main()
