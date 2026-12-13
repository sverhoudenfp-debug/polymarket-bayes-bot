#!/usr/bin/env python3
"""Statusbestand voor de Sniper-papiertest: /opt/mm/www/sniper.json (elke minuut).

Leest per versie de papier-vullingen (paper_fills.jsonl), zoekt bij Polymarket op welke markt en kant
elk aandeel hoort en wat de echte uitslag was, en rekent zo de winst/verlies per markt uit.
Startsaldo per versie: $100 nepgeld (alleen voor de weergave; inzet is steeds 10 aandelen).
"""
import json, os, time, urllib.request, urllib.parse

ROOT = "/opt/mm/sniper"
OUT = "/opt/mm/www/sniper.json"
CACHE = f"{ROOT}/markets_cache.json"
START = 100.0
VERSIONS = [
    ("buy1", "Buy1 — omkering (TWAP tegen de koers in)",
     "In de laatste 60 s: ligt het 60s-gemiddelde nét boven/onder de startprijs maar beweegt de koers er duidelijk tegenin, "
     "dan koopt hij de goedkope kant (30–55¢) die volgens die beweging alsnog gaat winnen."),
    ("buy3", "Buy3 — favoriet in de laatste minuut",
     "In de laatste 60 s: staan zowel het 60s-gemiddelde als de huidige koers duidelijk aan één kant van de startprijs, "
     "dan koopt hij die kant als de prijs tussen 60¢ en 99¢ ligt."),
]


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "papiertest-status"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)


def load_cache():
    try:
        return json.load(open(CACHE))
    except Exception:
        return {}


def market_for_token(tok, cache):
    """token -> {slug, end, outcome, tokens, winner_idx|None}"""
    m = cache.get(tok)
    if m and m.get("winner_idx") is not None:
        return m
    try:
        res = get("https://gamma-api.polymarket.com/markets?" + urllib.parse.urlencode({"clob_token_ids": tok}))
        if not res:
            res = get("https://gamma-api.polymarket.com/markets?" + urllib.parse.urlencode({"clob_token_ids": tok, "closed": "true"}))
    except Exception:
        return m
    if not res:
        return m
    x = res[0]
    toks = json.loads(x.get("clobTokenIds") or "[]")
    outs = json.loads(x.get("outcomes") or "[]")
    prices = json.loads(x.get("outcomePrices") or "[]")
    winner = None
    if x.get("closed") and len(prices) == 2:
        try:
            p = [float(v) for v in prices]
            if max(p) >= 0.99:
                winner = p.index(max(p))
        except Exception:
            pass
    info = {"slug": x.get("slug"), "end": x.get("endDate"), "tokens": toks, "outcomes": outs, "winner_idx": winner}
    for t in toks:
        cache[t] = info
    return info


SPLIT_PX = 0.58  # Buy1 koopt 30-56c (incl. 1c vertraging), Buy3 60-99c


def build(version, cache):
    path = f"{ROOT}/run/paper_fills.jsonl"
    fills = []
    if os.path.exists(path):
        for line in open(path):
            try:
                fills.append(json.loads(line))
            except Exception:
                pass
    markets = {}
    for f in fills:
        m = market_for_token(f["token"], cache)
        if not m:
            continue
        k = m["slug"]
        g = markets.setdefault(k, {"slug": k, "end": m["end"], "t": f["t"], "buys": [], "sells": [], "m": m})
        (g["buys"] if f["side"] == "BUY" else g["sells"]).append(f)
    rows = []
    for g in markets.values():
        if not g["buys"]:
            continue
        kind = "buy1" if g["buys"][0]["px"] < SPLIT_PX else "buy3"
        if kind != version:
            continue
        m = g["m"]
        held = {}
        cost = sum(b.get("cost", b["px"] * b["sh"] + b.get("fee", 0)) for b in g["buys"])
        proceeds = sum(s.get("proceeds", s["px"] * s["sh"] - s.get("fee", 0)) for s in g["sells"])
        for b in g["buys"]:
            held[b["token"]] = held.get(b["token"], 0) + b["sh"]
        for s in g["sells"]:
            held[s["token"]] = held.get(s["token"], 0) - s["sh"]
        side_tok = g["buys"][0]["token"] if g["buys"] else None
        side = None
        if side_tok and side_tok in m["tokens"]:
            side = (m["outcomes"] or ["Up", "Down"])[m["tokens"].index(side_tok)]
        shares = sum(b["sh"] for b in g["buys"])
        avg = (sum(b["px"] * b["sh"] for b in g["buys"]) / shares) if shares else 0
        fees = sum(b.get("fee", 0) for b in g["buys"]) + sum(s.get("fee", 0) for s in g["sells"])
        if m.get("winner_idx") is None:
            status, pnl = "open", None
        else:
            win_tok = m["tokens"][m["winner_idx"]]
            payout = max(0.0, held.get(win_tok, 0.0))
            pnl = round(payout + proceeds - cost, 4)
            status = "gewonnen" if pnl > 0 else "verloren" if pnl < 0 else "gelijk"
        rows.append({"slug": g["slug"], "t": g["t"], "side": side, "shares": round(shares, 2), "avg": round(avg, 4),
                     "cost": round(cost, 4), "fees": round(fees, 4), "sold": round(proceeds, 4), "status": status, "pnl": pnl})
    rows.sort(key=lambda r: r["t"])
    done = [r for r in rows if r["pnl"] is not None]
    pnl = sum(r["pnl"] for r in done)
    bal, curve = START, []
    for r in done:
        bal += r["pnl"]
        curve.append([round(r["t"]), round(bal, 2)])
    return {
        "trades": len(rows), "settled": len(done), "open": len(rows) - len(done),
        "wins": sum(r["pnl"] > 0 for r in done), "losses": sum(r["pnl"] < 0 for r in done),
        "pnl": round(pnl, 2), "balance": round(START + pnl, 2), "start": START,
        "fees": round(sum(r["fees"] for r in rows), 2), "staked": round(sum(r["cost"] for r in rows), 2),
        "recent": list(reversed(rows[-40:])), "curve": curve[-500:],
    }


def main():
    while True:
        cache = load_cache()
        out = {"updated": time.time(), "versions": []}
        for v, name, how in VERSIONS:
            try:
                out["versions"].append({"id": v, "name": name, "how": how, **build(v, cache)})
            except Exception as e:  # nooit de hele pagina laten vallen
                out["versions"].append({"id": v, "name": name, "how": how, "error": str(e)[:200]})
        try:
            json.dump(cache, open(CACHE + ".tmp", "w")); os.replace(CACHE + ".tmp", CACHE)
        except Exception:
            pass
        json.dump(out, open(OUT + ".tmp", "w")); os.replace(OUT + ".tmp", OUT)
        time.sleep(60)


if __name__ == "__main__":
    main()
