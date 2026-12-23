#!/usr/bin/env python3
"""Stuurt de cijfers van de live bot naar het dashboard (alleen lezen; kan niets aan de bot of het geld veranderen).

Los programma: als dit stopt, handelt de bot gewoon door. Leest live_out/status.json, live_out/trades.jsonl en
.state/live_trades.sqlite3 en stuurt elke 10 s een klein bericht ("now"), en na elke afgeronde trade de hele lijst ("full").
"""
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.request
from collections import defaultdict
from pathlib import Path

ROOT = Path(os.environ.get("DASH_ROOT", Path(__file__).resolve().parent))
OUT = Path(os.environ.get("HFT_OUT", ROOT / "live_out"))
DB = ROOT / ".state" / "live_trades.sqlite3"
STOP = ROOT / ".state" / "STOP"
LAB = Path(os.environ.get("LAB_FILE", ROOT.parent / "lab" / "out" / "lab.json"))
VOORAF = ROOT / ".state" / "vooraf" / "stand.json"         # vooraf-bot met Telegram-bediening
EVERY = 10
CURVE_MAX = 5000
USDT = "0x55d398326f99059fF775485246999027B3197955"     # USDT op BNB Smart Chain


def status() -> dict:
    try:
        return json.loads((OUT / "status.json").read_text())
    except (OSError, ValueError):
        return {}


def journal() -> tuple:
    opened, closed = {}, {}
    try:
        with open(OUT / "trades.jsonl") as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                    (opened if r["kind"] == "open" else closed)[str(r["id"]).removeprefix("live:")] = r
                except (ValueError, KeyError):
                    pass
    except OSError:
        pass
    return opened, closed


def ledger() -> list:
    """Alle trades uit de boekhouding van de bot: (id, state, realized_wei, updated, doc)."""
    if not DB.exists():
        return []
    for mode in ("mode=ro", "immutable=1"):             # immutable: als de bot uit staat en er geen WAL-bestand is
        try:
            c = sqlite3.connect(f"file:{DB}?{mode}", uri=True, timeout=5)
            try:
                return c.execute("SELECT id,state,realized_wei,updated,doc FROM trades ORDER BY updated").fetchall()
            finally:
                c.close()
        except sqlite3.Error as ex:
            err = ex
    raise err


def build(st: dict) -> tuple:
    opened, closed = journal()
    start = float(st.get("start_capital") or 0)
    cum, curve, recent, open_rows = start, [], [], []
    reasons, by = defaultdict(int), defaultdict(lambda: {"n": 0, "pnl": 0.0})
    wins = losses = 0
    staked = fees = 0.0
    for tid, state, real, updated, doc in ledger():
        if state == "FAILED":
            continue
        d = json.loads(doc)
        m, o, c = d["market"], opened.get(tid, {}), closed.get(tid, {})
        tf = (m.get("category") or "").replace("updown-", "")
        row = {"id": tid, "t": updated, "asset": m["asset"], "tf": tf, "side": "Up" if d["side"].upper().endswith("YES") else "Down",
               "entry": d["entry_price"], "fee": round(d.get("fee") or 0, 4)}
        if state != "CLOSED":
            end = (m.get("start_ts") or 0) + (m.get("window_s") or 0)
            t = d.get("opened") or d.get("order_ts") or updated
            open_rows.append({**row, "t": t, "cost": round(int(d["cost_wei"] or 0) / 1e18, 4), "left_s": round(end - t, 1), "state": state})
            continue
        pnl = int(real) / 1e18
        cost = o.get("cost") or c.get("cost") or 0
        cum += pnl
        curve.append([round(updated, 1), round(cum, 4), round(pnl, 4), f'{m["asset"]} {tf}'.strip()])
        reason = c.get("reason") or "?"
        reasons[reason] += 1
        k = by[f'{m["asset"]} {tf}'.strip()]
        k["n"] += 1
        k["pnl"] = round(k["pnl"] + pnl, 4)
        wins, losses = wins + (pnl > 0), losses + (pnl < 0)
        staked, fees = staked + cost, fees + (d.get("fee") or 0)
        recent.append({**row, "cost": cost, "pnl": round(pnl, 4), "reason": reason, "exit": c.get("exit")})
    full = {"name": "Bot 3 live", "start": start, "balance": round(cum, 4), "pnl": round(cum - start, 4), "trades": len(curve),
            "wins": wins, "losses": losses, "staked": round(staked, 2), "fees": round(fees, 2), "reasons": dict(reasons),
            "by_asset": dict(sorted(by.items())), "recent": recent[-40:][::-1], "curve": curve[-CURVE_MAX:]}
    return full, open_rows[::-1]


def running() -> bool:
    try:
        r = subprocess.run(["systemctl", "is-active", "predictfun-live"], capture_output=True, text=True, timeout=5)
        return r.stdout.strip() == "active"
    except (OSError, subprocess.SubprocessError):
        return False


def _post(url: str, body, headers=None, timeout=15):
    req = urllib.request.Request(url, json.dumps(body).encode(), {"content-type": "application/json", "user-agent": "bot3-dash", **(headers or {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    return json.loads(raw) if raw else None


def wallet() -> dict:
    """USDT en BNB van de (openbare) adressen, rechtstreeks van BNB Chain. Nodig zolang de bot uit staat."""
    acc, gas, rpc = os.environ.get("DASH_ACCOUNT"), os.environ.get("DASH_GAS"), os.environ.get("DASH_RPC", "https://bsc-dataseed.bnbchain.org")
    if not acc or not gas:
        return {}
    data = "0x70a08231" + acc.lower().removeprefix("0x").rjust(64, "0")
    call = lambda m, p: int(_post(rpc, {"jsonrpc": "2.0", "id": 1, "method": m, "params": p})["result"], 16) / 1e18
    return {"usdt": call("eth_call", [{"to": USDT, "data": data}, "latest"]), "bnb": call("eth_getBalance", [gas, "latest"])}


def secret(name: str) -> str:
    base = os.environ.get("CREDENTIALS_DIRECTORY")
    return (Path(base) / name if base else ROOT / ".secrets" / name).read_text().strip()


def main():
    url, key, code = os.environ["DASH_URL"].rstrip("/"), os.environ["DASH_KEY"], secret("dash_write")

    def put(kind, doc):
        if _post(f"{url}/rest/v1/rpc/pf_live_put", {"p_code": code, "p_kind": kind, "p_doc": doc}, {"apikey": key}) is not True:
            raise RuntimeError("opslag weigert de code")

    sent_rev, full_at, wal, wal_at, last_err, lab_t = None, 0.0, {}, 0.0, "", 0.0
    while True:
        t0 = time.time()
        try:
            st, on = status(), running()
            full, open_rows = build(st)
            if not on and t0 - wal_at > 60:
                wal_at = t0
                try:
                    wal = wallet()
                except Exception:
                    pass                                  # oude stand laten staan
            rev = f'{full["trades"]}:{full["balance"]}:{full["start"]}'
            if rev != sent_rev or t0 - full_at > 900:
                put("full", {**full, "rev": rev})
                sent_rev, full_at = rev, t0
            fresh = on and t0 - float(st.get("t") or 0) < 90
            put("now", {"t": t0, "rev": rev, "running": on, "stop": STOP.exists(), "bot_t": st.get("t"), "started": st.get("started") if on else None,
                        "usdt": st.get("wallet_usdt") if fresh else wal.get("usdt"), "bnb": st.get("wallet_bnb") if fresh else wal.get("bnb"),
                        "blocked": st.get("blocked") if on else "", "alert": st.get("alert") if on else "", "in_flight": st.get("in_flight") if on else 0,
                        "sources": st.get("sources") if on else "", "offsets": st.get("offsets") if on else {}, "open_rows": open_rows})
            if LAB.exists() and (lm := LAB.stat().st_mtime) != lab_t and t0 - lab_t > 25:
                lab = json.loads(LAB.read_text())
                try:
                    lab["vooraf"] = json.loads(VOORAF.read_text())
                except (OSError, ValueError):
                    pass                                  # bot niet ingesteld: dan geen vak op het dashboard
                put("lab", lab)
                lab_t = lm
            last_err = ""
        except Exception as ex:
            msg = f"{type(ex).__name__}: {ex}"[:200]
            if msg != last_err:
                print(f"dashboard: {msg}", file=sys.stderr, flush=True)
            last_err = msg
        if os.environ.get("DASH_ONCE"):
            return sys.exit(1 if last_err else 0)
        time.sleep(max(1.0, EVERY - (time.time() - t0)))


if __name__ == "__main__":
    main()
