"""Master Strategie — module Kalshi <-> predict.fun (crypto 15 min) + prijsverzamelaar. ALTIJD papier.

Draait binnen het proces van pfbot.py (Strategie 10+), zodat er geen extra geheugen nodig is.
pfbot roept elke lus step(...) aan met de markten en predict.fun-boeken die hij al heeft opgehaald.

Wat deze module doet
  1. Prijsverzamelaar: elke lus de 5 beste niveaus van Kalshi, Polymarket en predict.fun voor BTC/ETH 15 min
     -> /opt/mm/pf/master/data/JJJJ-MM-DD.jsonl.gz (voor de backtest van alle drie combinaties).
  2. Papiertest Kalshi <-> predict.fun: paar kopen <= 90c (UP op het ene, DOWN op het andere platform), terugverkopen
     zodra dat na alle kosten >= 0,5c per paar oplevert; anders noodverkoop op T-120 s. Nooit vasthouden tot de uitslag.
  3. Risicobewaker: dag-limiet (-5%), totaal-limiet (-15% vanaf de top), open inzet <= 40% van saldo,
     noodstop-bestand /opt/mm/pf/master/STOP (bestaat het, dan geen nieuwe trades in beide modules).
  4. Rapportage: uitvoeringskosten (verwacht vs echt), vulgraad, beenrisico, winstfactor, grootste daling -> master.json.
Geen wallet, geen orders: alleen openbare Kalshi- en Polymarket-gegevens en de alleen-lezen predict.fun-sleutel.
"""
import gzip, json, math, os, threading, time, traceback, urllib.parse
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

K = "https://api.elections.kalshi.com/trade-api/v2"
ROOT = os.environ.get("PF_ROOT", "/opt/mm/pf")
MDIR = f"{ROOT}/master"
DATA = f"{MDIR}/data"
STATE = f"{MDIR}/kp_state.json"
STOP_FILE = f"{MDIR}/STOP"
OUT = os.path.join(os.path.dirname(os.environ.get("PF_OUT", "/opt/mm/www/pf.json")), "master.json")
VERSION = "kp-v3-pf-eerst"
START_BAL = 200.0
ASSETS = ["btc", "eth"]
TF = 15
ET = ZoneInfo("America/New_York")
CFG = dict(entry_after=15, entry_until=780, force_at=120, flip_stop=10, max_combined=0.90, full_limit=0.88, k_slip=0.01, edge_usd=10.0, exit_band=0.05, min_net=0.01, safety=0.005,
           max_slip=0.03, max_usd=30.0, max_frac=0.15, late_frac=0.25, late_stake=0.5, flip_min=0.005, delay=0.15,
           max_age=3.0, day_loss=0.05, max_dd=0.15, max_open_frac=0.40)
COMBO_NL = {"k_up": "UP Kalshi + DOWN predict.fun", "k_down": "DOWN Kalshi + UP predict.fun"}
r4 = lambda x: round(x + 0.0, 4)

H = {}  # functies uit pfbot (http, pf_book, log, parse_pf_round, pf_get), gezet door init()


def init(**fns):
    H.update(fns)
    os.makedirs(DATA, exist_ok=True)


def log(*a):
    H["log"]("[K<>pf]", *a)


# ------------------------------------------------------------------------------------------- kosten en boeken
def fee_unit(fee, p):
    if fee["kind"] == "k":
        return fee["mult"] * 0.07 * p * (1 - p)
    return fee["bps"] / 10000 * min(p, 1 - p)


def fee_legs(fee, legs):
    f = sum(q * fee_unit(fee, p) for q, p in legs)
    if fee["kind"] == "k":  # Kalshi rekent per order af, naar boven op hele centen
        return math.ceil(round(f * 100, 6)) / 100 if f > 0 else 0.0
    return round(f, 5)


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


def plan_pairs(a, b, fa, fb, budget, limit=None, cap=None):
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
    if pairs < 1:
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


def smart_plan(book_a, book_b, fa, fb, budget):
    """Eerst paren <= 88c met de volle inzet; alleen als die er niet zijn: 89-90c met maximaal $10."""
    cap = exit_cap(book_a["bids"], book_b["bids"])
    if cap < 1:
        return None
    p = plan_pairs(book_a["asks"], book_b["asks"], fa, fb, budget, limit=CFG["full_limit"], cap=cap)
    if p:
        return dict(p, tier="88", cap=cap)
    p = plan_pairs(book_a["asks"], book_b["asks"], fa, fb, min(budget, CFG["edge_usd"]), limit=CFG["max_combined"], cap=cap)
    return dict(p, tier="90", cap=cap) if p else None


def kalshi_event(asset, end_s):
    d = datetime.fromtimestamp(end_s, tz=timezone.utc).astimezone(ET)
    return f"KX{asset.upper()}15M-{d:%y}{d:%b}".upper() + f"{d:%d%H%M}"


def kalshi_book(ob):
    lv = lambda arr: [(float(x[0]), float(x[1])) for x in (arr or []) if float(x[1]) > 0]
    yb, nb = lv(ob.get("yes_dollars")), lv(ob.get("no_dollars"))
    return dict(up=dict(asks=sorted((r4(1 - p), s) for p, s in nb), bids=sorted(yb, reverse=True)),
                down=dict(asks=sorted((r4(1 - p), s) for p, s in yb), bids=sorted(nb, reverse=True)))


def k_books(tickers):
    j = H["http"](f"{K}/markets/orderbooks?" + "&".join(f"tickers={urllib.parse.quote(t)}" for t in tickers)) or {}
    return {str(o["ticker"]): kalshi_book(o.get("orderbook_fp") or {}) for o in j.get("orderbooks") or []}


def k_book(t):
    return kalshi_book(((H["http"](f"{K}/markets/{urllib.parse.quote(t)}/orderbook") or {}).get("orderbook_fp")) or {})


KFEE, KM = {}, {}


def k_fee(asset):
    if asset not in KFEE:
        s = (H["http"](f"{K}/series/KX{asset.upper()}15M") or {}).get("series") or {}
        if s.get("fee_type") not in ("quadratic", "quadratic_with_maker_fees", "quadratic_with_combo_maker_fees"):
            return None
        KFEE[asset] = {"kind": "k", "mult": float(s.get("fee_multiplier") or 1)}
    return KFEE[asset]


def k_market(asset, start):
    key = (asset, start)
    if key not in KM:
        km = ((H["http"](f"{K}/markets?event_ticker={kalshi_event(asset, start + TF * 60)}") or {}).get("markets") or [None])[0]
        fee = k_fee(asset)
        KM[key] = dict(ticker=str(km["ticker"]), strike=km.get("floor_strike"), fee=fee) if km and fee else None
        for k_ in [k_ for k_ in KM if k_[1] < start - 3600]:
            KM.pop(k_, None)
    return KM[key]


# ------------------------------------------------------------------------------------------- toestand
def load_state():
    try:
        st = json.load(open(STATE))
    except Exception:
        st = {}
    if st and st.get("version") != VERSION:
        try:
            os.replace(STATE, f"{MDIR}/kp_state-{int(time.time())}.json")
        except Exception:
            pass
        st = {}
    st["version"] = VERSION
    st.setdefault("started", time.time()); st.setdefault("rounds", {}); st.setdefault("skips", {}); st.setdefault("chances", 0)
    return st


def save_state(st):
    json.dump(st, open(STATE + ".tmp", "w")); os.replace(STATE + ".tmp", STATE)


def balance(st):
    return START_BAL + sum(r.get("pnl") or 0 for r in st["rounds"].values() if r["status"] == "settled")


def locked(st):
    return sum(r["cost"] - r.get("exit_net", 0) for r in st["rounds"].values() if r["status"] in ("entered", "exited", "forced"))


def risk_block(st):
    """Reden om GEEN nieuwe trades te doen, of None."""
    if os.path.exists(STOP_FILE):
        return "noodstop actief (bestand STOP)"
    bal = balance(st)
    done = sorted([r for r in st["rounds"].values() if r["status"] == "settled"], key=lambda r: r.get("t_done", 0))
    peak, run = START_BAL, START_BAL
    for r in done:
        run += r["pnl"]; peak = max(peak, run)
    if bal < peak * (1 - CFG["max_dd"]):
        return f"totaal-limiet: {100 * (1 - bal / peak):.1f}% onder de hoogste stand"
    day0 = int(time.time() // 86400 * 86400)
    today = sum(r["pnl"] for r in done if r.get("t_done", 0) >= day0)
    if today <= -CFG["day_loss"] * (bal - today):
        return f"dag-limiet: ${today:.2f} vandaag"
    if locked(st) > CFG["max_open_frac"] * bal:
        return "te veel geld in open posities"
    return None


def skip(st, why):
    st["skips"][why] = st["skips"].get(why, 0) + 1


# ------------------------------------------------------------------------------------------- kopen
def try_buy(st, key, mk, km, kb, fbook, fb_age, now):
    c = CFG
    if key in st["rounds"] or not (mk["start"] + c["entry_after"] <= now <= mk["start"] + c["entry_until"]):
        return
    best = None
    for combo, kside, pside in (("k_up", "up", "down"), ("k_down", "down", "up")):
        a, b = kb[kside]["asks"], fbook[pside]["asks"]
        if a and b and a[0][0] + b[0][0] <= c["max_combined"]:
            if not best or a[0][0] + b[0][0] < best[0]:
                best = (a[0][0] + b[0][0], combo, kside, pside)
    if not best:
        return
    st["chances"] += 1
    why = risk_block(st)
    if why:
        return skip(st, why)
    if fb_age > c["max_age"]:
        return skip(st, "predict.fun-prijs ouder dan 3 s")
    bal = balance(st)
    late = now - mk["start"] > c["late_frac"] * TF * 60
    budget = min(c["max_usd"], c["max_frac"] * bal, bal - locked(st) - 1) * (c["late_stake"] if late else 1)
    if budget < 3:
        return skip(st, "te weinig vrij saldo")
    _, combo, kside, pside = best
    try:  # verse boeken vlak voor het kopen
        kb2 = k_book(km["ticker"]); fb2 = H["pf_book"](mk["pf_id"], mk["up_is_yes"])
    except Exception:
        return skip(st, "boeken ophalen mislukt")
    plan = smart_plan(kb2[kside], fb2[pside], km["fee"], mk["pf_fee"], budget)
    if not plan:
        return skip(st, "geen winstgevend paar dat ook weer te verkopen is")
    # Stap 1: eerst de dunne kant (predict.fun), na de wachttijd, tegen het boek van NA de wachttijd.
    time.sleep(max(c["delay"], mk.get("delay") or 0))
    try:
        pfb2 = H["pf_book"](mk["pf_id"], mk["up_is_yes"])[pside]
    except Exception:
        return skip(st, "predict.fun-boek na wachttijd niet op te halen")
    fb, _, _ = take(pfb2["asks"], plan["pairs"], plan["worst_b"]); fb = math.floor(fb + 1e-9)
    if fb == 0:  # niets gekocht = niets verloren
        return skip(st, "predict.fun-prijs was al weg (niets gekocht)")
    _, cb, lb = take(pfb2["asks"], fb, plan["worst_b"])
    pf_unit = (cb + fee_legs(mk["pf_fee"], lb)) / fb
    # Stap 2: dan Kalshi (diep boek): maximaal 1c duurder dan gepland en nooit zo duur dat het paar verlies geeft.
    k_lim = min(plan["worst_a"] + c["k_slip"], 1 - pf_unit - c["safety"] - fee_unit(km["fee"], plan["worst_a"]))
    try:
        kb3 = k_book(km["ticker"])[kside]
    except Exception:
        kb3 = dict(asks=[], bids=[])
    fa, _, _ = take(kb3["asks"], fb, k_lim); fa = math.floor(fa + 1e-9)
    _, ca, la = take(kb3["asks"], fa, k_lim) if fa else (0, 0.0, [])
    res = {"k": kb3, "p": pfb2}
    cost = ca + cb + fee_legs(km["fee"], la) + fee_legs(mk["pf_fee"], lb)
    pairs = min(fa, fb); note = ""; leg = 0.0
    if fa > pairs:
        u = sell(res["k"]["bids"], fa - pairs, km["fee"]); back = u["proceeds"] - u["fees"]; cost -= back
        leg = (fa - pairs) * (ca / fa) - back; note = f"{fa - pairs} Kalshi-contracten meteen terugverkocht"
    if fb > pairs:
        try:
            res["p"] = H["pf_book"](mk["pf_id"], mk["up_is_yes"])[pside]
        except Exception:
            pass
        u = sell(res["p"]["bids"], fb - pairs, mk["pf_fee"]); back = u["proceeds"] - u["fees"]; cost -= back
        leg = (fb - pairs) * (cb / fb) - back; note = f"{fb - pairs} predict.fun-aandelen meteen terugverkocht"
    exp_unit = plan["cost"] / plan["pairs"]
    r = dict(asset=mk["asset"], start=mk["start"], combo=combo, kside=kside, pside=pside, k_ticker=km["ticker"], pf_id=mk["pf_id"],
             up_is_yes=mk["up_is_yes"], k_fee=km["fee"], pf_fee=mk["pf_fee"], pairs=pairs, planned=plan["pairs"], cost=r4(cost),
             raw=r4((ca / fa if fa else 0) + (cb / fb if fb else 0)) if pairs else r4(plan["raw"]), exp_unit=r4(exp_unit), tier=plan["tier"], cap=plan["cap"], t_buy=now,
             exec_cost=r4((cost / pairs - exp_unit)) if pairs else None, leg_cost=r4(leg), late=late, note=note,
             status="entered" if pairs else "settled", pnl=r4(-cost) if not pairs else None, t_done=now if not pairs else None)
    st["rounds"][key] = r
    log(f"KOOP {key}: {pairs}/{plan['pairs']} paren {COMBO_NL[combo]} voor ${cost:.2f} ({plan['raw'] * 100:.1f}c per paar zonder kosten) {note}")


# ------------------------------------------------------------------------------------------- verkopen
def exit_value(r, kbook, pbook):
    u = sell(kbook["bids"], r["pairs"], r["k_fee"]); v = sell(pbook["bids"], r["pairs"], r["pf_fee"])
    return dict(net=u["proceeds"] - u["fees"] + v["proceeds"] - v["fees"], sold_k=u["sold"], sold_p=v["sold"])


def do_sell(key, r, why, forced):
    for i in range(3):  # bij een fout 3 keer opnieuw proberen
        try:
            kb = k_book(r["k_ticker"])[r["kside"]]; pb = H["pf_book"](r["pf_id"], r["up_is_yes"])[r["pside"]]
            break
        except Exception:
            time.sleep(0.5)
    else:
        return False
    ev = exit_value(r, kb, pb)
    if not forced and ev["net"] - r["cost"] < CFG["flip_min"] * r["pairs"]:
        return False
    r.update(exit_net=r4(ev["net"]), left_k=r4(r["pairs"] - ev["sold_k"]), left_p=r4(r["pairs"] - ev["sold_p"]),
             t_sell=time.time(), status="forced" if forced else "exited", why=why)
    log(f"VERKOCHT {key}: {why} — opbrengst ${ev['net']:.2f}, inkoop ${r['cost']:.2f}")
    return True


def try_sell(key, r, kb, fbook, now):
    if r["status"] != "entered":
        return
    left = r["start"] + TF * 60 - now
    if left < CFG["flip_stop"]:
        return
    ev = exit_value(r, kb[r["kside"]], fbook[r["pside"]])
    r["best_gain"] = r4(max(r.get("best_gain", -99), ev["net"] - r["cost"]))
    full = ev["sold_k"] >= r["pairs"] - 1e-9 and ev["sold_p"] >= r["pairs"] - 1e-9
    if full and ev["net"] - r["cost"] >= CFG["flip_min"] * r["pairs"]:
        if do_sell(key, r, f"terugverkocht met winst na {int(now - r['t_buy'])} s", False):
            return
    if left <= CFG["force_at"]:
        do_sell(key, r, f"niet met winst terug te verkopen; verkocht op T-{int(left)}s", True)


# ------------------------------------------------------------------------------------------- afrekenen (alleen restanten)
def settle(st, cache):
    now = time.time()
    for key, r in st["rounds"].items():
        if r["status"] not in ("entered", "exited", "forced"):
            continue
        end = r["start"] + TF * 60
        lk = r["pairs"] if r["status"] == "entered" else r.get("left_k", 0)
        lp = r["pairs"] if r["status"] == "entered" else r.get("left_p", 0)
        if lk < 1e-9 and lp < 1e-9:
            r.update(status="settled", payout=0.0, pnl=r4(r.get("exit_net", 0) - r["cost"]), t_done=now); continue
        if now < end + 60:
            continue
        try:
            if not r.get("k_result"):
                m = (H["http"](f"{K}/markets/{r['k_ticker']}") or {}).get("market") or {}
                if m.get("result") in ("yes", "no"):
                    r["k_result"] = "up" if m["result"] == "yes" else "down"
            if not r.get("pf_result"):
                ck = r["asset"]
                if now - cache.get(ck, (0, None))[0] > 60:
                    cache[ck] = (now, H["pf_get"](f"/series/{r['asset']}-updown-15m/rounds?status=ENDED&first=50"))
                for c_ in ((cache[ck][1] or {}).get("data") or []):
                    p = H["parse_pf_round"](c_)
                    if p and abs(p["start"] - r["start"]) < 3 and p["result"]:
                        r["pf_result"] = p["result"]
        except Exception:
            continue
        if not (r.get("k_result") and r.get("pf_result")):
            if now > end + 6 * 3600:
                r.update(status="settled", payout=None, pnl=r4(r.get("exit_net", 0) - r["cost"]), t_done=now, why=(r.get("why") or "") + " (geen uitslag)")
            continue
        pay = lk * (1.0 if r["k_result"] == r["kside"] else 0.0) + lp * (0.5 if r["pf_result"] == "tie" else (1.0 if r["pf_result"] == r["pside"] else 0.0))
        r.update(status="settled", payout=r4(pay), pnl=r4(r.get("exit_net", 0) + pay - r["cost"]), t_done=now,
                 mismatch=(r["k_result"] != r["pf_result"]) if r["pf_result"] != "tie" else None)
        log(f"AFGEREKEND {key}: {r['pnl']:+.2f}")


# ------------------------------------------------------------------------------------------- prijsverzamelaar
BUF, LAST_FLUSH = [], [0.0]


def top(bk, n=5):
    return dict(a=[[p, round(s, 2)] for p, s in bk["asks"][:n]], b=[[p, round(s, 2)] for p, s in bk["bids"][:n]])


def collect(now, mk, km, kb, fbook, pbs):
    row = dict(t=round(now, 2), a=mk["asset"], s=mk["start"], ks=km.get("strike"),
               k={"u": top(kb["up"]), "d": top(kb["down"])}, f={"u": top(fbook["up"]), "d": top(fbook["down"])})
    if pbs.get(mk["up"]) and pbs.get(mk["down"]):
        row["p"] = {"u": top(pbs[mk["up"]]), "d": top(pbs[mk["down"]])}
    BUF.append(json.dumps(row, separators=(",", ":")))


def flush(now, force=False):
    if not BUF or (not force and now - LAST_FLUSH[0] < 30):
        return
    fn = f"{DATA}/{datetime.fromtimestamp(now, tz=timezone.utc):%Y-%m-%d}.jsonl.gz"
    with gzip.open(fn, "at") as f:  # elk blok is een los gzip-deel; samen een geldig bestand
        f.write("\n".join(BUF) + "\n")
    BUF.clear(); LAST_FLUSH[0] = now


# ------------------------------------------------------------------------------------------- status
LIVE = {}


def write_status(st):
    rs = [r for r in st["rounds"].values() if r.get("pairs")]
    done = sorted([r for r in rs if r["status"] == "settled"], key=lambda r: r.get("t_done", 0))
    bal, curve, peak, dd = START_BAL, [], START_BAL, 0.0
    for r in done:
        bal += r["pnl"]; peak = max(peak, bal); dd = max(dd, (peak - bal) / peak)
        curve.append([round(r.get("t_done") or r["start"]), round(bal, 2)])
    wins = [r["pnl"] for r in done if r["pnl"] > 0]; losses = [r["pnl"] for r in done if r["pnl"] < 0]
    def grp(rows):
        return dict(n=len(rows), pnl=round(sum(r["pnl"] for r in rows), 2), wins=sum(r["pnl"] > 0 for r in rows), losses=sum(r["pnl"] < 0 for r in rows))
    attempts = [r for r in st["rounds"].values() if r.get("planned")]
    ex = [r["exec_cost"] for r in rs if r.get("exec_cost") is not None]
    legs = [r for r in rs if r.get("note")]
    recent = [dict(asset=r["asset"], start=r["start"], combo=COMBO_NL[r["combo"]], pairs=r["pairs"], planned=r.get("planned"),
                   raw=r["raw"], cost=r["cost"], status=r["status"], pnl=r.get("pnl"), why=r.get("why"), note=r.get("note"),
                   held_s=int(r["t_sell"] - r["t_buy"]) if r.get("t_sell") else None, exec_cost=r.get("exec_cost"),
                   mismatch=r.get("mismatch"), late=r.get("late"))
              for r in sorted(rs, key=lambda r: r["t_buy"], reverse=True)[:40]]
    out = dict(updated=time.time(), started=st["started"], start=START_BAL, balance=round(bal, 2), pnl=round(bal - START_BAL, 2),
               trades=len(rs), settled=len(done), open=len(rs) - len(done), chances=st["chances"],
               win_rate=round(len(wins) / len(done), 3) if done else None,
               profit_factor=round(sum(wins) / -sum(losses), 2) if losses else None, max_dd=round(dd, 4),
               exec_cost_avg=round(sum(ex) / len(ex), 4) if ex else None,
               fill_rate=round(sum(r["pairs"] for r in attempts) / max(1, sum(r["planned"] for r in attempts)), 3) if attempts else None,
               leg_events=len(legs), leg_cost=round(sum(r.get("leg_cost") or 0 for r in rs), 2),
               flipped=grp([r for r in done if (r.get("why") or "").startswith("terugverkocht")]),
               forced=grp([r for r in done if "T-" in (r.get("why") or "")]),
               held=grp([r for r in done if not r.get("why")]),
               by_asset={a: grp([r for r in done if r["asset"] == a]) for a in ASSETS},
               mismatches=sum(1 for r in done if r.get("mismatch")), block=risk_block(st), skips=st["skips"],
               locked=round(locked(st), 2), recent=recent, curve=curve[-500:], rules=CFG,
               collector=dict(files=sorted(os.listdir(DATA))[-3:] if os.path.isdir(DATA) else [],
                              mb=round(sum(os.path.getsize(f"{DATA}/{f}") for f in os.listdir(DATA)) / 1e6, 1) if os.path.isdir(DATA) else 0),
               live=dict(line=CFG["max_combined"], series=LIVE))
    json.dump(out, open(OUT + ".tmp", "w")); os.replace(OUT + ".tmp", OUT)


# ------------------------------------------------------------------------------------------- per lus
S = {}


def step(t0, MK, pf_last, pbs):
    """Aangeroepen door pfbot elke lus. MK: markten van pfbot; pf_last: (tijd, predict.fun-boeken) per markt."""
    if not S:
        S.update(st=load_state(), cache={}, last_status=0, last_settle=0, last_save=0)
        log("module gestart (Kalshi <-> predict.fun 15 min, terugverkopen, $200 papier)")
    st = S["st"]
    start = int(t0 // (TF * 60) * TF * 60)
    work = []
    for a in ASSETS:
        key = f"{a}:{TF}:{start}"
        mk = MK.get(key)
        if not mk or key not in pf_last or pf_last[key][1] is None:
            continue
        try:
            km = k_market(a, start)
        except Exception:
            km = None
        if km:
            work.append((key, mk, km))
    if not work:
        flush(t0); return
    try:
        kbs = k_books([km["ticker"] for _, _, km in work])
    except Exception:
        return
    for key, mk, km in work:
        kb = kbs.get(km["ticker"])
        if not kb:
            continue
        fage, fbook = t0 - pf_last[key][0], pf_last[key][1]
        try:
            collect(t0, mk, km, kb, fbook, pbs)
            ask = lambda bk: bk["asks"][0][0] if bk["asks"] else 9
            best = min(ask(kb["up"]) + ask(fbook["down"]), ask(kb["down"]) + ask(fbook["up"]))
            if best < 9:
                LIVE.setdefault(f"{mk['asset'].upper()} K↔pf", []).append([round(t0, 1), round(best, 4)])
            r = st["rounds"].get(key)
            if r is None:
                try_buy(st, key, mk, km, kb, fbook, fage, t0)
            else:
                try_sell(key, r, kb, fbook, t0)
        except Exception:
            log("fout", key, traceback.format_exc()[-400:])
    for k_ in list(LIVE):
        LIVE[k_] = [p for p in LIVE[k_] if p[0] > t0 - 300]
    if t0 - S["last_settle"] > 30:
        settle(st, S["cache"]); S["last_settle"] = t0
    flush(t0)
    if t0 - S["last_save"] > 5:
        save_state(st); S["last_save"] = t0
    if t0 - S["last_status"] > 2:
        write_status(st); S["last_status"] = t0


def stopped():
    """Noodstop geldt voor alle modules."""
    return os.path.exists(STOP_FILE)
