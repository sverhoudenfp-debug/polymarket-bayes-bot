#!/usr/bin/env python3
"""Strategie 10+ — Polymarket (internationaal) <-> predict.fun, crypto Up/Down 5 en 15 min, ALTIJD papier.

Idee (Silvijn, 15 dec): koop het paar (Up op het ene platform + Down op het andere) als het samen onder $1 kost, maar
wacht NIET op de uitslag: verkoop het paar terug zodra dat na alle kosten winst geeft. De twee platforms rekenen af op
een andere prijs (Polymarket: Chainlink BTC/USD, predict.fun: Chainlink BTC/USDT), waardoor ze het in de oude strategie 10
in 10,5% van de rondes oneens waren en beide kanten verloren. Door vóór het einde te verkopen speelt dat geen rol.

Analyse (opgeslagen prijzen van strategie 10, 8-9 dec, 552 rondes BTC/ETH/BNB, elke ±2 s beide platforms tegelijk):
  vasthouden tot de uitslag: verlies; terugverkopen zodra het >= 0,5c per paar winst geeft: 87-94% van de paren lukte dat,
  mediaan na 12 s (5 min) / 42 s (15 min); rest op T-120 s (15 min) / T-60 s (5 min) verkopen tegen de biedingen.
  Positief bij alle 6 combinaties van munt en duur en in 19 van de 24 uren. Marge dun (±1,2c per paar).

Regels:
  * kopen: paar <= 97c en na alle kosten >= 1c per paar over (+0,5c veiligheid), max 3c boven de beste prijs (diepte telt);
    tot minuut 13 (15 min) / minuut 4 (5 min), niet in de eerste 15 s / 10 s; max $30 per ronde, 1 positie per ronde;
  * vlak voor kopen verse orderboeken; dan wachttijd (predict.fun "speed bump", min. 150 ms) en vullen tegen de boeken van
    dat moment; lukt een kant meer dan de andere: overschot meteen terugverkopen tegen de echte biedingen;
  * elke ±2 s: wat levert terugverkopen nu op tegen de echte biedingen (diepte, kosten)? >= inkoop + 0,5c per paar ->
    controle met verse boeken -> verkopen;
  * lukt dat niet: op T-120 s (15 min) / T-60 s (5 min) verkopen wat de biedingen opnemen; de rest wacht op de uitslag.
Kosten: Polymarket uit de markt zelf (rate x p x (1-p)); predict.fun feeRateBps/10000 x min(p, 1-p) per aandeel.
Geen wallet, geen orders: alleen openbare Polymarket-gegevens en de predict.fun-API (alleen-lezen sleutel, door de eigenaar zelf ingevuld).
"""
import json, math, os, threading, time, traceback, urllib.error, urllib.parse, urllib.request
import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import kpmod  # Master Strategie: module Kalshi <-> predict.fun + prijsverzamelaar
except Exception:
    kpmod = None
from datetime import datetime, timezone

ROOT = os.environ.get("PF_ROOT", "/opt/mm/pf")
OUT = os.environ.get("PF_OUT", "/opt/mm/www/pf.json")
LIVE_OUT = os.path.join(os.path.dirname(OUT), "pf_live.json")
LIVE, LIVE_SPAN = {}, 300  # goedkoopste paar per markt, laatste 5 minuten (voor de live grafiek)
STATE = f"{ROOT}/state.json"
KEY = os.environ.get("PREDICT_API_KEY", "").strip()
VERSION = "v5-pf-eerst"  # wijzigen = testsaldo opnieuw op START_BAL
START_BAL = float(os.environ.get("PF_START", "200"))
ASSETS = ["btc", "eth", "bnb", "sol", "xrp", "doge", "hype"]
TFS = [15, 5]
CFG = {
    15: dict(entry_after=15, entry_until=780, force_at=120),
    5: dict(entry_after=10, entry_until=240, force_at=60),
    "max_combined": 0.90, "full_limit": 0.88, "pm_slip": 0.01, "pm_delay": 0.15, "edge_usd": 10.0, "exit_band": 0.05, "late_frac": 0.25, "late_stake": 0.5, "min_net": 0.01, "safety": 0.005, "max_slip": 0.03, "max_usd": 30.0,
    "flip_min": 0.005, "flip_stop": 10, "min_delay": 0.15,
}
PF = "https://api.predict.fun/v1"
CLOB = "https://clob.polymarket.com"
GAMMA = "https://gamma-api.polymarket.com"
COMBO_NL = {"up_no": "UP Polymarket + DOWN predict.fun", "down_yes": "DOWN Polymarket + UP predict.fun"}
r4 = lambda x: round(x + 0.0, 4)


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def http(url, body=None, headers=None, timeout=12, tries=3):
    last = None
    for i in range(tries):
        try:
            data = json.dumps(body).encode() if body is not None else None
            h = {"accept": "application/json", "content-type": "application/json", "User-Agent": "papiertest-pf"}
            h.update(headers or {})
            with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=h), timeout=timeout) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            last = e
            if e.code == 404:
                return None
            if e.code == 429:
                time.sleep(1 + i); continue
            if 400 <= e.code < 500:
                raise
        except Exception as e:
            last = e
        time.sleep(0.4 * (i + 1))
    raise last


def pf_get(path):
    return http(f"{PF}{path}", headers={"x-api-key": KEY})


# ------------------------------------------------------------------------------------------- kosten en orderboeken
def fee_unit(fee, p):
    if fee["kind"] == "pm":
        return fee["rate"] * p * (1 - p)
    return fee["bps"] / 10000 * min(p, 1 - p)


def fee_legs(fee, legs):
    return round(sum(q * fee_unit(fee, p) for q, p in legs), 5)


def take(asks, qty, limit=1.0):
    left, cost, legs = qty, 0.0, []
    for p, s in sorted(asks):
        if left <= 1e-9 or p > limit + 1e-12:
            break
        q = min(left, s); legs.append((q, p)); cost += q * p; left -= q
    return qty - left, cost, legs


def sell(bids, qty, fee):
    left, proceeds, legs = qty, 0.0, []
    for p, s in sorted(bids, reverse=True):
        if left <= 1e-9:
            break
        q = min(left, s); legs.append((q, p)); proceeds += q * p; left -= q
    return dict(sold=qty - left, proceeds=proceeds, fees=fee_legs(fee, legs))


def plan_pairs(a, b, fa, fb, budget, min_a, limit=None, cap=None):
    """Zoveel mogelijk paren kopen zolang elk extra paar (incl. kosten) aan de regels voldoet."""
    a = sorted(x for x in a if 0 < x[0] < 1 and x[1] > 0); b = sorted(x for x in b if 0 < x[0] < 1 and x[1] > 0)
    if not a or not b:
        return None
    i = j = 0; ra, rb = a[0][1], b[0][1]; pairs = spent = 0.0
    while i < len(a) and j < len(b):
        pa, pb = a[i][0], b[j][0]
        unit = pa + pb + fee_unit(fa, pa) + fee_unit(fb, pb)
        if pa + pb > (limit or CFG["max_combined"]) + 1e-12 or 1 - unit < CFG["min_net"] + CFG["safety"] - 1e-12:
            break
        if (pa - a[0][0]) + (pb - b[0][0]) > CFG["max_slip"] + 1e-12:
            break
        q = min(ra, rb, (budget - spent) / unit, (cap - pairs) if cap is not None else 1e18)
        if q <= 1e-9:
            break
        pairs += q; spent += q * unit; ra -= q; rb -= q
        if ra <= 1e-9:
            i += 1; ra = a[i][1] if i < len(a) else 0
        if rb <= 1e-9:
            j += 1; rb = b[j][1] if j < len(b) else 0
    pairs = math.floor(pairs + 1e-9)
    if pairs < max(min_a, 1):
        return None
    _, ca, la = take(a, pairs); _, cb, lb = take(b, pairs)
    return dict(pairs=pairs, worst_a=max(p for _, p in la), worst_b=max(p for _, p in lb),
                cost=ca + cb + fee_legs(fa, la) + fee_legs(fb, lb), raw=(ca + cb) / pairs)


def exit_cap(bids_a, bids_b):
    """Hoeveel paren de kopers op beide platforms nu kunnen opnemen binnen 5c van het beste bod."""
    def depth(bids):
        if not bids:
            return 0.0
        top = max(p for p, _ in bids)
        return sum(s for p, s in bids if p >= top - CFG["exit_band"] - 1e-12)
    return math.floor(min(depth(bids_a), depth(bids_b)) + 1e-9)


def smart_plan(book_a, book_b, fa, fb, budget, min_a=1):
    """Eerst paren <= 88c met de volle inzet; alleen als die er niet zijn: 89-90c met maximaal $10.
    Nooit meer paren dan de kopers op beide platforms kunnen opnemen (exit_cap)."""
    cap = exit_cap(book_a["bids"], book_b["bids"])
    if cap < max(min_a, 1):
        return None
    p = plan_pairs(book_a["asks"], book_b["asks"], fa, fb, budget, min_a, limit=CFG["full_limit"], cap=cap)
    if p:
        return dict(p, tier="88", cap=cap)
    p = plan_pairs(book_a["asks"], book_b["asks"], fa, fb, min(budget, CFG["edge_usd"]), min_a, limit=CFG["max_combined"], cap=cap)
    return dict(p, tier="90", cap=cap) if p else None


def pm_books(tokens):
    out = {}
    for b in http(f"{CLOB}/books", [{"token_id": t} for t in tokens]) or []:
        lv = lambda arr: [(float(x["price"]), float(x["size"])) for x in (arr or []) if 0 < float(x["price"]) < 1 and float(x["size"]) > 0]
        out[str(b["asset_id"])] = dict(asks=sorted(lv(b.get("asks"))), bids=sorted(lv(b.get("bids")), reverse=True))
    return out


def pf_book(mid, up_is_yes):
    """predict.fun-boek in de JA-uitkomst -> boeken voor Up en Down (Down = complement)."""
    j = pf_get(f"/markets/{mid}/orderbook") or {}
    d = j.get("data", j)
    lv = lambda arr: [(float(x[0]), float(x[1])) if isinstance(x, list) else (float(x["price"]), float(x["size"])) for x in (arr or [])]
    asks = sorted((p, s) for p, s in lv(d.get("asks")) if 0 < p < 1 and s > 0)
    bids = sorted(((p, s) for p, s in lv(d.get("bids")) if 0 < p < 1 and s > 0), reverse=True)
    yes = dict(asks=asks, bids=bids)
    no = dict(asks=sorted((r4(1 - p), s) for p, s in bids), bids=sorted(((r4(1 - p), s) for p, s in asks), reverse=True))
    return dict(up=yes, down=no) if up_is_yes else dict(up=no, down=yes)


# ------------------------------------------------------------------------------------------- markten
def pm_market(a, tf, start):
    ev = http(f"{GAMMA}/events?slug={a}-updown-{tf}m-{start}")
    m = (ev[0].get("markets") or [None])[0] if ev else None
    if not m:
        return None
    outs = [x.lower() for x in json.loads(m["outcomes"])]; toks = json.loads(m["clobTokenIds"])
    fs = m.get("feeSchedule"); fs = json.loads(fs) if isinstance(fs, str) else (fs or {})
    if m.get("feesEnabled") is False:
        rate = 0.0
    elif fs.get("rate") is not None and float(fs.get("exponent", 1)) == 1:
        rate = float(fs["rate"])
    else:
        return None
    return dict(pm_id=str(m["id"]), up=toks[outs.index("up")], down=toks[outs.index("down")], pm_fee={"kind": "pm", "rate": rate},
                pm_min=float(m.get("orderMinSize") or 5))


def parse_pf_round(c):
    m = (c.get("markets") or [None])[0]
    if not m:
        return None
    outs = m.get("outcomes") or []
    up = next((o for o in outs if str(o.get("name", "")).lower() == "up"), None)
    won = [o for o in outs if str(o.get("status", "")).upper() == "WON"]
    res = None
    if len(won) == 1:
        res = "up" if str(won[0].get("name", "")).lower() == "up" else "down"
    elif len(won) == 2:
        res = "tie"
    sb = m.get("speedBump")
    delay = sb if isinstance(sb, (int, float)) else float((sb or {}).get("delayMs") or (sb or {}).get("ms") or 0)
    fee = m.get("feeRateBps", c.get("feeRateBps"))
    return dict(pf_id=str(m["id"]), up_is_yes=(int(up.get("indexSet", 1)) == 1) if up else True,
                pf_fee={"kind": "pf", "bps": float(fee)} if fee is not None else None, delay=max(CFG["min_delay"], (delay or 0) / 1000),
                start=int(datetime.fromisoformat(str(c["startsAt"]).replace("Z", "+00:00")).timestamp()), result=res)


def pf_round(a, tf, start, ended=False):
    j = pf_get(f"/series/{a}-updown-{tf}m/rounds?status={'ENDED' if ended else 'ACTIVE'}&first=50")
    if j is None:
        return "geen reeks"
    for c in (j.get("data") or []):
        try:
            p = parse_pf_round(c)
        except Exception:
            continue
        if p and abs(p["start"] - start) < 3:
            if p["pf_fee"] is None:
                mk = pf_get(f"/markets/{p['pf_id']}") or {}
                f = (mk.get("data") or mk).get("feeRateBps")
                p["pf_fee"] = {"kind": "pf", "bps": float(f)} if f is not None else None
            return p
    return None


# ------------------------------------------------------------------------------------------- toestand
def load_state():
    try:
        st = json.load(open(STATE))
    except Exception:
        st = {}
    if st and st.get("version") != VERSION:  # nieuwe versie van de regels: oude test bewaren, saldo terug naar START_BAL
        try:
            os.replace(STATE, f"{ROOT}/state-{int(time.time())}.json")
        except Exception:
            pass
        st = {}
    st["version"] = VERSION
    st.setdefault("started", time.time()); st.setdefault("rounds", {})
    return st


def save_state(st):
    json.dump(st, open(STATE + ".tmp", "w")); os.replace(STATE + ".tmp", STATE)


def cash_free(st):
    bal = START_BAL + sum(r.get("pnl") or 0 for r in st["rounds"].values() if r["status"] == "settled")
    locked = sum(r["cost"] - r.get("exit_net", 0) for r in st["rounds"].values() if r["status"] in ("entered", "exited", "forced"))
    return bal - locked


def held_books(mk, pbs, fbook):
    """boeken van de twee kanten die we hebben (Polymarket-token, predict.fun-kant)"""
    return pbs.get(mk["tok"]), fbook[mk["pf_side"]]


# ------------------------------------------------------------------------------------------- kopen
def try_buy(st, key, mk, pbs, fbook):
    now = time.time(); c = CFG[mk["tf"]]
    if kpmod and kpmod.stopped():  # noodstop van de Master Strategie
        return
    if key in st["rounds"] or not (mk["start"] + c["entry_after"] <= now <= mk["start"] + c["entry_until"]):
        return
    late = now - mk["start"] > CFG["late_frac"] * mk["tf"] * 60  # na het eerste kwart: halve inzet (minder tijd om terug te verkopen)
    budget = min(CFG["max_usd"] * (CFG["late_stake"] if late else 1), cash_free(st) - 1)
    if budget < 3:
        return
    best = None
    for combo, tok, side in (("up_no", mk["up"], "down"), ("down_yes", mk["down"], "up")):
        if tok not in pbs:
            continue
        p = smart_plan(pbs[tok], fbook[side], mk["pm_fee"], mk["pf_fee"], budget, mk["pm_min"])
        if p and (not best or p["cost"] / p["pairs"] < best[0]["cost"] / best[0]["pairs"]):
            best = (p, combo, tok, side)
    if not best:
        return
    _, combo, tok, side = best
    try:  # verse boeken en opnieuw rekenen vlak voor het kopen
        pb = pm_books([tok])[tok]; fb = pf_book(mk["pf_id"], mk["up_is_yes"])[side]
    except Exception:
        return
    plan = smart_plan(pb, fb, mk["pm_fee"], mk["pf_fee"], budget, mk["pm_min"])
    if not plan:
        return
    # Stap 1: eerst de dunne kant (predict.fun) kopen, na de wachttijd, tegen het boek van NA de wachttijd.
    time.sleep(mk["delay"])
    try:
        pfb2 = pf_book(mk["pf_id"], mk["up_is_yes"])[side]
    except Exception:
        return
    fb_, cb, lb = take(pfb2["asks"], plan["pairs"], plan["worst_b"]); fb_ = math.floor(fb_ + 1e-9)
    if fb_ < mk["pm_min"]:
        if fb_ == 0:  # niets gekocht = niets verloren; volgende lus mag het opnieuw proberen
            st["missed"] = st.get("missed", 0) + 1; st["notes"][key] = "predict.fun-prijs was al weg (niets gekocht)"; return
    _, cb, lb = take(pfb2["asks"], fb_, plan["worst_b"])
    pf_unit = (cb + fee_legs(mk["pf_fee"], lb)) / fb_
    # Stap 2: pas daarna Polymarket (diep boek), met eigen wachttijd. Maximaal 1c duurder dan gepland en nooit zo duur dat het paar verlies geeft.
    pm_lim = min(plan["worst_a"] + CFG["pm_slip"], 1 - pf_unit - CFG["safety"] - fee_unit(mk["pm_fee"], plan["worst_a"]))
    time.sleep(CFG["pm_delay"])
    try:
        pmb2 = pm_books([tok])[tok]
    except Exception:
        pmb2 = dict(asks=[], bids=[])
    fa, ca, la = take(pmb2["asks"], fb_, pm_lim) if fb_ >= mk["pm_min"] else (0, 0.0, []); fa = math.floor(fa + 1e-9)
    if fa < mk["pm_min"]:
        fa, ca, la = 0, 0.0, []
    _, ca, la = take(pmb2["asks"], fa, pm_lim) if fa else (0, 0.0, [])
    res = {"pm": pmb2, "pf": pfb2}
    cost = ca + cb + fee_legs(mk["pm_fee"], la) + fee_legs(mk["pf_fee"], lb)
    pairs = min(fa, fb_); note = ""
    if fa > pairs:  # overschot Polymarket meteen terugverkopen
        u = sell(res["pm"]["bids"], fa - pairs, mk["pm_fee"]); cost -= u["proceeds"] - u["fees"]; note = f"{fa - pairs} Polymarket-aandelen meteen terugverkocht"
    if fb_ > pairs:
        try:
            res["pf"] = pf_book(mk["pf_id"], mk["up_is_yes"])[side]  # verse biedingen voor het terugverkopen
        except Exception:
            pass
        u = sell(res["pf"]["bids"], fb_ - pairs, mk["pf_fee"]); cost -= u["proceeds"] - u["fees"]; note = f"{fb_ - pairs} predict.fun-aandelen meteen terugverkocht"
    r = dict(asset=mk["asset"], tf=mk["tf"], start=mk["start"], combo=combo, tok=tok, pf_side=side, pairs=pairs, cost=r4(cost),
             raw=r4(plan["raw"]), tier=plan.get("tier"), cap=plan.get("cap"), t_buy=time.time(), status="entered" if pairs else "settled", note=note, pm_id=mk["pm_id"],
             pnl=r4(-cost) if not pairs else None)
    st["rounds"][key] = r
    log(f"KOOP {key}: {pairs} paren {COMBO_NL[combo]} voor ${cost:.2f} ({plan['raw']*100:.1f}c per paar zonder kosten) {note}")


# ------------------------------------------------------------------------------------------- verkopen
def exit_value(r, mk, pm_book, pf_side_book):
    u = sell(pm_book["bids"], r["pairs"], mk["pm_fee"]); v = sell(pf_side_book["bids"], r["pairs"], mk["pf_fee"])
    return dict(net=u["proceeds"] - u["fees"] + v["proceeds"] - v["fees"], sold_pm=u["sold"], sold_pf=v["sold"])


def do_sell(st, key, r, mk, why, forced):
    try:
        pb = pm_books([r["tok"]])[r["tok"]]; fb = pf_book(mk["pf_id"], mk["up_is_yes"])[r["pf_side"]]
    except Exception:
        return False
    ev = exit_value(r, mk, pb, fb)
    if not forced and ev["net"] - r["cost"] < CFG["flip_min"] * r["pairs"]:
        return False
    r.update(exit_net=r4(ev["net"]), left_pm=r4(r["pairs"] - ev["sold_pm"]), left_pf=r4(r["pairs"] - ev["sold_pf"]),
             t_sell=time.time(), status="forced" if forced else "exited", why=why)
    log(f"VERKOCHT {key}: {why} — opbrengst ${ev['net']:.2f}, inkoop ${r['cost']:.2f}")
    return True


def try_sell(st, key, r, mk, pbs, fbook):
    if r["status"] != "entered":
        return
    end = mk["start"] + mk["tf"] * 60; left = end - time.time()
    pb, fb = pbs.get(r["tok"]), fbook[r["pf_side"]]
    if not pb or left < CFG["flip_stop"]:
        return
    ev = exit_value(r, mk, pb, fb)
    r["best_gain"] = r4(max(r.get("best_gain", -99), ev["net"] - r["cost"]))
    full = ev["sold_pm"] >= r["pairs"] - 1e-9 and ev["sold_pf"] >= r["pairs"] - 1e-9
    if full and ev["net"] - r["cost"] >= CFG["flip_min"] * r["pairs"]:
        if do_sell(st, key, r, mk, f"terugverkocht met winst na {int(time.time() - r['t_buy'])} s", False):
            return
    if left <= CFG[mk["tf"]]["force_at"]:
        do_sell(st, key, r, mk, f"niet met winst terug te verkopen; verkocht op T-{int(left)}s", True)


# ------------------------------------------------------------------------------------------- afrekenen
def settle(st, cache):
    now = time.time()
    for key, r in st["rounds"].items():
        if r["status"] not in ("entered", "exited", "forced"):
            continue
        end = r["start"] + r["tf"] * 60
        left_pm = r["pairs"] if r["status"] == "entered" else r.get("left_pm", 0)
        left_pf = r["pairs"] if r["status"] == "entered" else r.get("left_pf", 0)
        if left_pm < 1e-9 and left_pf < 1e-9:
            r.update(status="settled", payout=0.0, pnl=r4(r.get("exit_net", 0) - r["cost"])); continue
        if now < end + 60:
            continue
        try:
            if not r.get("pm_winner"):
                x = http(f"{GAMMA}/markets/{r['pm_id']}") or {}
                if x.get("closed"):
                    outs = [o.lower() for o in json.loads(x["outcomes"])]; pr = [float(o) for o in json.loads(x["outcomePrices"])]
                    wi = next((i for i, p in enumerate(pr) if p >= 0.99), None)
                    if wi is not None:
                        r["pm_winner"] = outs[wi]
            if not r.get("pf_result"):
                ck = (r["asset"], r["tf"])
                if now - cache.get(ck, (0, None))[0] > 60:
                    cache[ck] = (now, pf_get(f"/series/{r['asset']}-updown-{r['tf']}m/rounds?status=ENDED&first=50"))
                for c in ((cache[ck][1] or {}).get("data") or []):
                    p = parse_pf_round(c)
                    if p and abs(p["start"] - r["start"]) < 3 and p["result"]:
                        r["pf_result"] = p["result"]
        except Exception:
            continue
        if not (r.get("pm_winner") and r.get("pf_result")):
            if now > end + 6 * 3600:
                r.update(status="settled", payout=None, pnl=r4(r.get("exit_net", 0) - r["cost"]), why=(r.get("why") or "") + " (geen uitslag)")
            continue
        pm_side = "up" if r["combo"] == "up_no" else "down"
        pay_pm = left_pm if r["pm_winner"] == pm_side else 0.0
        pay_pf = left_pf * (0.5 if r["pf_result"] == "tie" else (1.0 if r["pf_result"] == r["pf_side"] else 0.0))
        r.update(status="settled", payout=r4(pay_pm + pay_pf), pnl=r4(r.get("exit_net", 0) + pay_pm + pay_pf - r["cost"]),
                 mismatch=(r["pm_winner"] == "up") != (r["pf_result"] == "up") if r["pf_result"] != "tie" else None)
        log(f"AFGEREKEND {key}: {r['pnl']:+.2f}")


# ------------------------------------------------------------------------------------------- status voor het dashboard
def write_status(st, info):
    rs = [r for r in st["rounds"].values() if r.get("pairs") or r.get("cost")]
    done = sorted([r for r in rs if r["status"] == "settled"], key=lambda r: r["start"])
    bal, curve = START_BAL, []
    for r in done:
        bal += r["pnl"]; curve.append([r["start"] + r["tf"] * 60, round(bal, 2)])
    def grp(rows):
        return dict(n=len(rows), pnl=round(sum(r["pnl"] for r in rows), 2), wins=sum(r["pnl"] > 0 for r in rows), losses=sum(r["pnl"] < 0 for r in rows))
    recent = []
    for r in sorted(rs, key=lambda r: r.get("t_buy", r["start"]), reverse=True)[:40]:
        recent.append(dict(asset=r["asset"], tf=r["tf"], start=r["start"], combo=COMBO_NL[r["combo"]], pairs=r["pairs"], raw=r["raw"],
                           cost=r["cost"], status=r["status"], pnl=r.get("pnl"), why=r.get("why"), held_s=int(r["t_sell"] - r["t_buy"]) if r.get("t_sell") else None,
                           best_gain=r.get("best_gain"), mismatch=r.get("mismatch"), note=r.get("note"), tier=r.get("tier")))
    out = dict(updated=time.time(), started=st["started"], start=START_BAL, balance=round(bal, 2), pnl=round(bal - START_BAL, 2),
               trades=len(rs), settled=len(done), open=len(rs) - len(done),
               flipped=grp([r for r in done if (r.get("why") or "").startswith("terugverkocht")]),
               by_tier={t: grp([r for r in done if r.get("tier") == t]) for t in ("88", "90")},
               forced=grp([r for r in done if "T-" in (r.get("why") or "")]),
               held=grp([r for r in done if not r.get("why")]),
               by_tf={str(tf): grp([r for r in done if r["tf"] == tf]) for tf in TFS},
               by_asset={a: grp([r for r in done if r["asset"] == a]) for a in ASSETS if any(r["asset"] == a for r in done)},
               staked=round(sum(r["cost"] for r in rs), 2), missed=st.get("missed", 0), half=sum(1 for r in rs if not r.get("pairs")), markets=info, recent=recent, curve=curve[-500:], rules=CFG)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    json.dump(out, open(OUT + ".tmp", "w")); os.replace(OUT + ".tmp", OUT)


# ------------------------------------------------------------------------------------------- hoofdlus
def main():
    if not KEY:
        log("STOP: geen predict.fun API-sleutel (PREDICT_API_KEY)"); time.sleep(3600); return
    os.makedirs(ROOT, exist_ok=True)
    st = load_state(); st["notes"] = {}
    MK, no_series, pf_last, cache = {}, {}, {}, {}
    last_status = last_settle = 0
    log("Strategie 10+ papiertest gestart (Polymarket <-> predict.fun, terugverkopen met winst)")
    if kpmod:
        try:
            kpmod.init(http=http, pf_book=pf_book, log=log, parse_pf_round=parse_pf_round, pf_get=pf_get)
        except Exception:
            log("Master-module niet gestart", traceback.format_exc()[-300:])
            globals()["kpmod"] = None
    while True:
        t0 = time.time()
        try:
            live = []
            for tf in TFS:
                start = int(t0 // (tf * 60) * tf * 60)
                for a in ASSETS:
                    if t0 - no_series.get((a, tf), 0) < 3600:
                        continue
                    key = f"{a}:{tf}:{start}"
                    if key not in MK:
                        try:
                            pm = pm_market(a, tf, start)
                            pf = pf_round(a, tf, start) if pm else None
                            if pf == "geen reeks":
                                no_series[(a, tf)] = t0; MK[key] = None; continue
                            MK[key] = dict(pm, **{k: v for k, v in pf.items() if k not in ("start", "result")}, asset=a, tf=tf, start=start) if pm and pf and pf.get("pf_fee") else None
                            if not MK[key] and t0 - start < 30:
                                MK.pop(key, None)  # ronde nog niet zichtbaar: straks opnieuw proberen
                        except Exception as e:
                            log("markt laden mislukt", key, e); MK[key] = None
                    if MK.get(key):
                        live.append((key, MK[key]))
            for k_ in [k_ for k_ in MK if int(k_.split(":")[2]) < t0 - 1800]:
                MK.pop(k_, None)
            if live:
                pbs = pm_books([t for _, mk in live for t in (mk["up"], mk["down"])])
                # predict.fun: max ±240 verzoeken per minuut -> elk boek hooguit om de max(2, n/3) s verversen
                gap = max(2.0, len(live) / 3.0)
                for key, mk in live:
                    r = st["rounds"].get(key)
                    need = (r is None or r["status"] == "entered")
                    if t0 - pf_last.get(key, (0, None))[0] >= gap or pf_last.get(key, (0, None))[1] is None:
                        try:
                            pf_last[key] = (time.time(), pf_book(mk["pf_id"], mk["up_is_yes"]))
                        except Exception:
                            continue
                    fbook = pf_last[key][1]
                    try:  # live grafiek: goedkoopste paar (zonder kosten) van de twee combinaties
                        ask = lambda bk: bk["asks"][0][0] if bk and bk.get("asks") else 9
                        best = min(ask(pbs.get(mk["up"])) + ask(fbook["down"]), ask(pbs.get(mk["down"])) + ask(fbook["up"]))
                        if best < 9:
                            LIVE.setdefault(f"{mk['asset'].upper()} {mk['tf']}m", []).append([round(t0, 1), round(best, 4)])
                    except Exception:
                        pass
                    if not need:
                        continue
                    try:
                        if r is None:
                            try_buy(st, key, mk, pbs, fbook)
                        else:
                            mk2 = dict(mk, tok=r["tok"], pf_side=r["pf_side"])
                            try_sell(st, key, r, mk2, pbs, fbook)
                    except Exception:
                        log(f"fout bij {key}", traceback.format_exc()[-400:])
                if kpmod:
                    try:
                        kpmod.step(t0, MK, pf_last, pbs)
                    except Exception:
                        log("Master-module fout", traceback.format_exc()[-400:])
            if t0 - last_settle > 30:
                settle(st, cache); last_settle = t0
            notes = st.pop("notes", {}); save_state(st); st["notes"] = notes
            try:
                for k_ in list(LIVE):
                    LIVE[k_] = [p for p in LIVE[k_] if p[0] > t0 - LIVE_SPAN]
                    if not LIVE[k_]:
                        LIVE.pop(k_)
                json.dump(dict(updated=time.time(), line=CFG["max_combined"], series=LIVE), open(LIVE_OUT + ".tmp", "w"))
                os.replace(LIVE_OUT + ".tmp", LIVE_OUT)
            except Exception:
                pass
            if t0 - last_status > 20:
                write_status(st, sorted({f"{mk['asset'].upper()} {mk['tf']}m" for _, mk in live})); last_status = t0
        except Exception:
            log("FOUT", traceback.format_exc()[-600:])
        time.sleep(max(0.5, 2.0 - (time.time() - t0)))


if __name__ == "__main__":
    main()
