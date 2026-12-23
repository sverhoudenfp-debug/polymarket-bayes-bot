#!/usr/bin/env python3
"""Stuurt stand.json van strategie 4 (echt geld) elke 10 s naar het dashboard. Leest verder niets en kan niets aan de bot veranderen."""
import json
import os
import sys
import time
import urllib.request
from pathlib import Path

STAND = Path(os.environ.get("PAIR_STAND", Path(__file__).resolve().parent / ".state" / "strategie4" / "stand.json"))


def push(url, key, code, doc):
    q = urllib.request.Request(url.rstrip("/") + "/rest/v1/rpc/pf_live_put", json.dumps({"p_code": code, "p_kind": "pair", "p_doc": doc}).encode(), {"content-type": "application/json", "user-agent": "strategie4-dash", "apikey": key})
    with urllib.request.urlopen(q, timeout=15) as r: return json.loads(r.read() or "null") is True


def main():
    code = (Path(os.environ["CREDENTIALS_DIRECTORY"]) / "dash_write").read_text().strip(); sent, err = 0.0, ""
    while True:
        try:
            m = STAND.stat().st_mtime
            if m != sent:
                if not push(os.environ["DASH_URL"], os.environ["DASH_KEY"], code, json.loads(STAND.read_text())): raise RuntimeError("opslag weigert de code")
                sent = m
            err = ""
        except FileNotFoundError: pass                                # de bot heeft nog niet gedraaid
        except Exception as x:
            if (e := f"{type(x).__name__}: {str(x)[:120]}") != err: print(e, file=sys.stderr, flush=True)
            err = e
        time.sleep(10)


if __name__ == "__main__": main()
