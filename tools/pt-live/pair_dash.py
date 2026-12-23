#!/usr/bin/env python3
"""Stuurt de cijfers (elke 10 s) en de radar (elke 2 s) van strategie 4 naar het dashboard. Leest verder niets en kan niets aan de bot veranderen."""
import json
import os
import sys
import time
from pathlib import Path

import httpx

STAND = Path(os.environ.get("PAIR_STAND", Path(__file__).resolve().parent / ".state" / "strategie4" / "stand.json"))
RADAR = Path(os.environ.get("PAIR_RADAR", "/run/strategie4/radar.json"))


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
                if not push(h, os.environ["DASH_URL"], os.environ["DASH_KEY"], code, kind, json.loads(f.read_text())): raise RuntimeError("opslag weigert de code")
                sent[kind] = (n, t0); err = ""
            except FileNotFoundError: pass                            # de bot draait (nog) niet
            except Exception as x:
                e = f"{kind}: {type(x).__name__}: {str(x)[:120]}"
                if e != err: print(e, file=sys.stderr, flush=True)
                err = e; time.sleep(3)
        time.sleep(max(.5, 2 - (time.time() - t0)))


if __name__ == "__main__": main()
