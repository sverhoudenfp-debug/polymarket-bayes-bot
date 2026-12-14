#!/usr/bin/env python3
"""Strategie 4+ — kruis-arbitrage 15 min Polymarket (internationaal) <-> Kalshi, ALTIJD papier, met verkoopregel.

Zelfde regels als strategie 4 (zie supabase/functions/pm-xarb/xc15.ts):
  * 7 munten (BTC ETH SOL XRP DOGE HYPE BNB), elke 15 minuten dezelfde vraag op beide platforms;
  * koop UP-Polymarket + NEE-Kalshi of DOWN-Polymarket + JA-Kalshi als het paar <= 97c kost en na ALLE kosten
    (+0,5c veiligheidsmarge) >= 1c per paar overhoudt; max $30 per ronde, max 3 aankopen, niet in de eerste 15 s
    en niet in de laatste 2 minuten; startprijzen van beide platforms moeten (in ons voordeel) bijna gelijk zijn;
  * kans moet 2 prijscontroles achter elkaar bestaan; vlak voor kopen verse orderboeken; beide orders tegelijk,
    gevuld tegen de echte orderboeken; lukt een kant maar deels: de goedkoopste van "alsnog kopen (paar <= $1,01)"
    of "overschot terugverkopen tegen de echte biedingen".
NIEUW (uit de analyse van 14 dec): staat de koers 60 s voor het einde nog binnen 0,03% van de startprijs, dan
verkoopt de bot het hele paar tegen de echte biedingen van dat moment (met kosten). Daar ontstaat anders het risico
dat de twee platforms een andere uitslag geven (Chainlink vs CF Benchmarks).

Afstand tot de startprijs wordt gemeten met Binance (openbaar): startprijs = gemiddelde van de minuut voor de start.
Uitslag: rechtstreeks van Polymarket en Kalshi. Geen sleutels, geen wallet, geen echte orders.
Uitvoer: /opt/mm/s4/state.json (alle trades) en /opt/mm/www/s4.json (voor het dashboard).
"""
import json, math, os, statistics, time, threading, traceback, urllib.parse, urllib.request
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

ROOT = os.environ.get("S4_ROOT", "/opt/mm/s4")
OUT = os.environ.get("S4_OUT", "/opt/mm/www/s4.json")
STATE = f"{ROOT}/state.json"
ASSETS = ["btc", "eth", "sol", "xrp", "doge", "hype", "bnb"]
BIN = {"btc": "BTCUSDT", "eth": "ETHUSDT", "sol": "SOLUSDT", "xrp": "XRPUSDT", "doge": "DOGEUSDT", "hype": "HYPEUSDT", "bnb": "BNBUSDT"}
WIN = 900
START_BAL = float(os.environ.get("S4_START", "200"))  # testsaldo in nep-dollars
CFG = dict(max_combined=0.97, min_net=0.01, min_roi=0.01, safety=0.005, max_usd=30.0, max_fills=3, max_gap_pct=0.0003,
           entry_after=15, stop_before=120, max_slip=0.03, rehedge_cap=1.01,
           exit_at=60, exit_dist_pct=0.03)  # NIEUW: op T-60 s binnen 0,03% -> verkopen
K = "https://api.elections.kalshi.com/trade-api/v2"
CLOB = "https://clob.polymarket.com"
GAMMA = "https://gamma-api.polymarket.com"
ET = ZoneInfo("America/New_York")
COMBO_NL = {"pm_up_k_no": "UP Polymarket + NEE Kalshi", "pm_down_k_yes": "DOWN Polymarket + JA Kalshi"}


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def http(url, body=None, timeout=12, tries=3):
    last = None
    for i in range(tries):
        try:
            data = json.dumps(body).encode() if body is not None else None
            req = urllib.request.Request(url, data=data, headers={"accept": "application/json", "content-type": "application/json", "User-Agent": "papiertest-s4"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            last = e
            if e.code == 429:
                time.sleep(1 + i)
                continue
            if 400 <= e.code < 500:
                raise
        except Exception as e:
            last = e
        time.sleep(0.4 * (i + 1))
    raise last


r4 = lambda x: round(x + 0.0, 4)
ceil_cent = lambda x: math.ceil(round(x * 100, 6)) / 100


# ------------------------------------------------------------------------------------------- kosten en orderboek-rekenen
def unit_fee(fee, p):
    if fee["kind"] == "pm":
        return fee["rate"] * p * (1 - p)
    return fee["mult"] * 0.07 * p * (1 - p)  # kalshi


def order_fee(fee, legs):
    """legs = [(aantal, prijs)] van één order."""
    if fee["kind"] == "pm":
        return round(sum(q * fee["rate"] * p * (1 - p) for q, p in legs), 5)
    return ceil_cent(sum(q * fee["mult"] * 0.07 * p * (1 - p) for q, p in legs))


def take(levels, qty, limit=1.0):
    """koop `qty` tegen asks tot `limit`: (gevuld, gemiddelde, kosten, [(q,p)])."""
    left, cost, legs = qty, 0.0, []
    for p, s in sorted(levels):
        if left <= 1e-9 or p > limit + 1e-12:
            break
        q = min(left, s)
        legs.append((q, p)); cost += q * p; left -= q
    filled = qty - left
    return filled, (cost / filled if filled else 0.0), cost, legs


def ioc(levels, qty, limit, fee):
    f, avg, cost, legs = take(levels, qty, limit)
    f = math.floor(f + 1e-9)
    if f <= 0:
        return dict(filled=0, avg=0.0, cost=0.0, fees=0.0, legs=[])
    f, avg, cost, legs = take(levels, f, limit)
    return dict(filled=f, avg=avg, cost=cost, fees=order_fee(fee, legs), legs=legs)


def sell(bids, qty, fee):
    left, proceeds, legs = qty, 0.0, []
    for p, s in sorted(bids, reverse=True):
        if left <= 1e-9:
            break
        q = min(left, s)
        legs.append((q, p)); proceeds += q * p; left -= q
    sold = qty - left
    return dict(sold=sold, proceeds=proceeds, fees=order_fee(fee, legs) if legs else 0.0)


def plan_pairs(a, b, fa, fb, budget, min_a):
    a = sorted(x for x in a if 0 < x[0] < 1 and x[1] > 0); b = sorted(x for x in b if 0 < x[0] < 1 and x[1] > 0)
    if not a or not b:
        return None
    i = j = 0; ra, rb = a[0][1], b[0][1]; pairs = spent = 0.0
    while i < len(a) and j < len(b):
        pa, pb = a[i][0], b[j][0]
        fu = unit_fee(fa, pa) + unit_fee(fb, pb)
        unit_cost = pa + pb + fu; unit_net = 1 - pa - pb - fu - CFG["safety"]
        if not (pa + pb <= CFG["max_combined"] + 1e-12 and unit_net >= CFG["min_net"] - 1e-12 and unit_net / unit_cost >= CFG["min_roi"] - 1e-12):
            break
        if (pa - a[0][0]) + (pb - b[0][0]) > CFG["max_slip"] + 1e-12:
            break
        q = min(ra, rb, (budget - spent) / unit_cost)
        if q <= 1e-9:
            break
        pairs += q; spent += q * unit_cost; ra -= q; rb -= q
        if ra <= 1e-9:
            i += 1; ra = a[i][1] if i < len(a) else 0
        if rb <= 1e-9:
            j += 1; rb = b[j][1] if j < len(b) else 0
    pairs = math.floor(pairs + 1e-9)
    if pairs < max(min_a, 1):
        return None
    fa_, avg_a, ca, la = take(a, pairs); fb_, avg_b, cb, lb = take(b, pairs)
    fees = order_fee(fa, la) + order_fee(fb, lb)
    net = pairs - ca - cb - fees - CFG["safety"] * pairs
    return dict(pairs=pairs, avg_a=avg_a, avg_b=avg_b, worst_a=max(p for _, p in la), worst_b=max(p for _, p in lb), cost_a=ca, fee_a=order_fee(fa, la), net=net)


def kalshi_limit(pm_avg, pm_fee_per, plan_worst, mult):
    p = min(plan_worst, math.floor(round((CFG["max_combined"] - pm_avg) * 1e6) / 1000) / 1000)
    while p > 0 and 1 - pm_avg - pm_fee_per - p - 0.07 * mult * p * (1 - p) - CFG["safety"] < 0:
        p = r4(p - 0.001)
    return p


def rehedge_limit(have_all_in, fee):
    p = min(0.99, math.floor((CFG["rehedge_cap"] - have_all_in) * 1000 + 1e-9) / 1000)
    while p > 0 and have_all_in + p + unit_fee(fee, p) > CFG["rehedge_cap"] + 1e-9:
        p = r4(p - 0.001)
    return p


# ------------------------------------------------------------------------------------------- marktgegevens
def kalshi_event(asset, end_s):
    d = datetime.fromtimestamp(end_s, tz=timezone.utc).astimezone(ET)
    return f"KX{asset.upper()}15M-{d:%y}{d:%b}".upper() + f"{d:%d%H%M}"


def kalshi_book(ob):
    lv = lambda arr: [(float(x[0]), float(x[1])) for x in (arr or []) if float(x[1]) > 0]
    yb, nb = lv(ob.get("yes_dollars")), lv(ob.get("no_dollars"))
    return dict(yes_bids=yb, no_bids=nb, yes_asks=sorted((r4(1 - p), s) for p, s in nb), no_asks=sorted((r4(1 - p), s) for p, s in yb))


def pm_books(tokens):
    out = {}
    for b in http(f"{CLOB}/books", [{"token_id": t} for t in tokens]):
        lv = lambda arr: [(float(x["price"]), float(x["size"])) for x in (arr or []) if 0 < float(x["price"]) < 1 and float(x["size"]) > 0]
        out[str(b["asset_id"])] = dict(asks=sorted(lv(b.get("asks"))), bids=sorted(lv(b.get("bids")), reverse=True),
                                       ts=float(b.get("timestamp") or 0) / 1000)
    return out


def k_books(tickers):
    j = http(f"{K}/markets/orderbooks?" + "&".join(f"tickers={urllib.parse.quote(t)}" for t in tickers))
    return {str(o["ticker"]): kalshi_book(o.get("orderbook_fp") or {}) for o in j.get("orderbooks") or []}


def k_book(t):
    return kalshi_book((http(f"{K}/markets/{urllib.parse.quote(t)}/orderbook").get("orderbook_fp")) or {})


KFEE = {}


def k_fee(asset):
    if asset not in KFEE:
        s = http(f"{K}/series/KX{asset.upper()}15M").get("series") or {}
        ft = s.get("fee_type")
        if ft not in ("quadratic", "quadratic_with_maker_fees", "quadratic_with_combo_maker_fees"):
            return None
        KFEE[asset] = {"kind": "k", "mult": float(s.get("fee_multiplier") or 1)}
    return KFEE[asset]


def load_markets(asset, start):
    slug = f"{asset}-updown-15m-{start}"
    ev = http(f"{GAMMA}/events?slug={slug}")
    m = (ev[0].get("markets") or [None])[0] if ev else None
    if not m:
        return None
    outs = [x.lower() for x in json.loads(m["outcomes"])]; toks = json.loads(m["clobTokenIds"])
    fs = m.get("feeSchedule"); fs = json.loads(fs) if isinstance(fs, str) else (fs or {})
    if m.get("feesEnabled") is False:
        pmfee = {"kind": "pm", "rate": 0.0}
    elif fs.get("rate") is not None and float(fs.get("exponent", 1)) == 1:
        pmfee = {"kind": "pm", "rate": float(fs["rate"])}
    else:
        return None
    km = (http(f"{K}/markets?event_ticker={kalshi_event(asset, start + WIN)}").get("markets") or [None])[0]
    kf = k_fee(asset)
    if not km or not kf:
        return None
    return dict(slug=slug, pm_id=str(m["id"]), up=toks[outs.index("up")], down=toks[outs.index("down")], pm_fee=pmfee,
                pm_min=float(m.get("orderMinSize") or 5), k_ticker=str(km["ticker"]), k_target=float(km["floor_strike"]) if km.get("floor_strike") is not None else None,
                k_fee=kf)


def pm_open_price(asset, start):
    iso = lambda s: datetime.fromtimestamp(s, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    try:
        j = http(f"https://polymarket.com/api/crypto/crypto-price?symbol={asset.upper()}&eventStartTime={iso(start)}&variant=fifteen&endDate={iso(start + WIN)}&twapEnabled=true&twapLookbackSeconds=60")
        v = float(j.get("openPrice") or 0)
        return v if v > 0 else None
    except Exception:
        return None


def binance_strike(asset, start):
    rows = http(f"https://data-api.binance.vision/api/v3/klines?symbol={BIN[asset]}&interval=1s&startTime={(start - 60) * 1000}&endTime={(start - 1) * 1000}&limit=100")
    v = [float(r[4]) for r in rows]
    return statistics.fmean(v) if len(v) >= 40 else None


def binance_prices():
    j = http("https://data-api.binance.vision/api/v3/ticker/price?symbols=" + urllib.parse.quote(json.dumps(list(BIN.values()), separators=(",", ":"))))
    by = {x["symbol"]: float(x["price"]) for x in j}
    return {a: by.get(s) for a, s in BIN.items()}


# ------------------------------------------------------------------------------------------- toestand
def load_state():
    try:
        return json.load(open(STATE))
    except Exception:
        return {"started": time.time(), "rounds": {}, "compared": 0, "mismatches": 0, "mismatch_near": 0}


def save_state(st):
    json.dump(st, open(STATE + ".tmp", "w")); os.replace(STATE + ".tmp", STATE)


def round_cost(r):
    return sum(f["cost"] for f in r["fills"])


def cash_free(st):
    bal = START_BAL + sum(r.get("pnl") or 0 for r in st["rounds"].values() if r.get("status") == "settled")
    locked = sum(round_cost(r) - (r.get("exit", {}) or {}).get("net", 0) for r in st["rounds"].values() if r.get("status") in ("entered", "exited"))
    return bal - locked


# ------------------------------------------------------------------------------------------- kopen
SEEN = {}


def try_buy(st, a, start, mk, r, pbs, kbs):
    now = time.time(); end = start + WIN
    if not (now - start >= CFG["entry_after"] and now <= end - CFG["stop_before"] and len(r["fills"]) < CFG["max_fills"] and r["status"] in ("watching", "entered")):
        return
    S, T = r.get("pm_open"), mk["k_target"]
    if not S or not T:
        r["note"] = "startprijs van een platform nog onbekend"; return
    up, dn, kk = pbs.get(mk["up"]), pbs.get(mk["down"]), kbs.get(mk["k_ticker"])
    if not up or not dn or not kk:
        return
    budget = min(CFG["max_usd"] - round_cost(r), cash_free(st) - 1)
    if budget < 2:
        return
    cands = []
    for combo in ("pm_up_k_no", "pm_down_k_yes"):
        zone = max(0.0, S - T) if combo == "pm_up_k_no" else max(0.0, T - S)
        if zone > CFG["max_gap_pct"] * S + 1e-12:
            continue
        pm_asks = (up if combo == "pm_up_k_no" else dn)["asks"]; k_asks = kk["no_asks" if combo == "pm_up_k_no" else "yes_asks"]
        p = plan_pairs(pm_asks, k_asks, mk["pm_fee"], mk["k_fee"], budget, mk["pm_min"])
        if p:
            cands.append((p["net"], combo, p, zone))
    best = min([x[0] + x[1] for x in [((up["asks"] or [(9, 0)])[0][0], (kk["no_asks"] or [(9, 0)])[0][0]), ((dn["asks"] or [(9, 0)])[0][0], (kk["yes_asks"] or [(9, 0)])[0][0])]])
    r["best_seen"] = min(r.get("best_seen") or 9, best)
    if not cands:
        r["note"] = f"beste paar nu {best*100:.1f}c — geen kans na kosten"; return
    _, combo, plan, zone = max(cands, key=lambda x: x[0])
    key = f"{a}:{start}:{combo}"; prev = SEEN.get(key); SEEN[key] = now
    if not prev or now - prev > 6:
        r["note"] = f"{COMBO_NL[combo]} {(plan['avg_a']+plan['avg_b'])*100:.1f}c — wacht op 2e prijscontrole"; return
    pm_side = "up" if combo == "pm_up_k_no" else "down"; k_side = "no" if combo == "pm_up_k_no" else "yes"
    tok = mk["up"] if pm_side == "up" else mk["down"]
    # vlak voor kopen: verse orderboeken en opnieuw rekenen
    try:
        b2 = pm_books([tok])[tok]; k2 = k_book(mk["k_ticker"])
    except Exception:
        return
    plan = plan_pairs(b2["asks"], k2[f"{k_side}_asks"], mk["pm_fee"], mk["k_fee"], budget, mk["pm_min"])
    if not plan:
        r["note"] = "kans verdween bij de controle vlak voor het kopen"; return
    k_lim = kalshi_limit(plan["cost_a"] / plan["pairs"], plan["fee_a"] / plan["pairs"], plan["worst_b"], mk["k_fee"]["mult"])
    if k_lim <= 0:
        return
    # beide orders tegelijk: gevuld tegen de orderboeken zoals die bij aankomst zijn
    res = {}
    def g_pm():
        try: res["pm"] = pm_books([tok])[tok]
        except Exception: res["pm"] = None
    def g_k():
        try: res["k"] = k_book(mk["k_ticker"])
        except Exception: res["k"] = None
    th = [threading.Thread(target=g_pm), threading.Thread(target=g_k)]
    [t.start() for t in th]; [t.join() for t in th]
    pm_now, k_now = res["pm"], res["k"]
    pf = ioc(pm_now["asks"], plan["pairs"], plan["worst_a"], mk["pm_fee"]) if pm_now else ioc([], 0, 0, mk["pm_fee"])
    kf = ioc(k_now[f"{k_side}_asks"], plan["pairs"], k_lim, mk["k_fee"]) if k_now else ioc([], 0, 0, mk["k_fee"])
    if pf["filled"] == 0 and kf["filled"] == 0:
        r["note"] = "beide orders niet gevuld (prijs was al weg)"; return
    pairs_first = min(pf["filled"], kf["filled"]); extra_pm = pf["filled"] - pairs_first; extra_k = kf["filled"] - pairs_first
    cost = pf["cost"] + pf["fees"] + kf["cost"] + kf["fees"]; pm_sh, k_sh = pf["filled"], kf["filled"]; note = ""
    if extra_pm or extra_k:  # tweede poging: alsnog kopen (paar <= $1,01) of terugverkopen, de goedkoopste
        try:
            pm2 = pm_books([tok])[tok]; kb2 = k_book(mk["k_ticker"])
        except Exception:
            pm2, kb2 = pm_now or {"asks": [], "bids": []}, k_now or {f"{k_side}_asks": [], f"{k_side}_bids": []}
        if extra_pm:
            have = (pf["cost"] + pf["fees"]) / pf["filled"]
            lim = rehedge_limit(have, mk["k_fee"])
            h = ioc(kb2[f"{k_side}_asks"], extra_pm, lim, mk["k_fee"]) if lim > 0 else ioc([], 0, 0, mk["k_fee"])
            u = sell(pm2["bids"], extra_pm, mk["pm_fee"])
            hedge_loss = have + (h["cost"] + h["fees"]) / h["filled"] - 1 if h["filled"] else 9
            unwind_loss = have - (u["proceeds"] - u["fees"]) / u["sold"] if u["sold"] else 9
            if h["filled"] and hedge_loss <= unwind_loss:
                cost += h["cost"] + h["fees"]; k_sh += h["filled"]; rest = extra_pm - h["filled"]
                note = f"Kalshi alsnog gekocht: {h['filled']} x {h['avg']*100:.1f}c"
            else:
                rest = extra_pm
            if rest > 0:
                u = sell(pm2["bids"], rest, mk["pm_fee"]); cost -= u["proceeds"] - u["fees"]; pm_sh -= u["sold"]
                note += f"{'; ' if note else ''}{u['sold']:.0f} Polymarket-aandelen terugverkocht"
        else:
            have = (kf["cost"] + kf["fees"]) / kf["filled"]
            lim = rehedge_limit(have, mk["pm_fee"])
            h = ioc(pm2["asks"], extra_k, lim, mk["pm_fee"]) if lim > 0 and extra_k >= mk["pm_min"] else ioc([], 0, 0, mk["pm_fee"])
            u = sell(kb2[f"{k_side}_bids"], extra_k, mk["k_fee"])
            hedge_loss = have + (h["cost"] + h["fees"]) / h["filled"] - 1 if h["filled"] else 9
            unwind_loss = have - (u["proceeds"] - u["fees"]) / u["sold"] if u["sold"] else 9
            if h["filled"] and hedge_loss <= unwind_loss:
                cost += h["cost"] + h["fees"]; pm_sh += h["filled"]; rest = extra_k - h["filled"]
                note = f"Polymarket alsnog gekocht: {h['filled']} x {h['avg']*100:.1f}c"
            else:
                rest = extra_k
            if rest > 0:
                u = sell(kb2[f"{k_side}_bids"], rest, mk["k_fee"]); cost -= u["proceeds"] - u["fees"]; k_sh -= u["sold"]
                note += f"{'; ' if note else ''}{u['sold']:.0f} Kalshi-contracten terugverkocht"
    f = dict(t=time.time(), combo=combo, pm_side=pm_side, k_side=k_side, pm_sh=r4(pm_sh), k_sh=r4(k_sh), pairs=r4(min(pm_sh, k_sh)),
             pm_avg=r4(pf["avg"]), k_avg=r4(kf["avg"]), cost=r4(cost), fees=r4(pf["fees"] + kf["fees"]), zone=r4(zone),
             left_s=int(end - time.time()), note=note)
    r["fills"].append(f); r["status"] = "entered"; r["note"] = None
    log(f"KOOP {a.upper()} {start}: {f['pairs']} paren {COMBO_NL[combo]} PM {f['pm_avg']*100:.1f}c + K {f['k_avg']*100:.1f}c, kosten ${f['cost']:.2f} {note}")


# ------------------------------------------------------------------------------------------- NIEUW: verkoopregel op T-60
def try_exit(a, start, mk, r, spot):
    end = start + WIN; now = time.time()
    if r["status"] != "entered" or r.get("exit_checked") or now < end - CFG["exit_at"] or now > end - 5:
        return
    r["exit_checked"] = True
    S = r.get("bin_strike"); px = spot
    if not S or not px:
        r["exit_note"] = "afstand onbekend (geen Binance-koers) — vastgehouden"; return
    dist = abs(px - S) / S * 100
    r["dist_t60"] = r4(dist)
    if dist >= CFG["exit_dist_pct"]:
        r["exit_note"] = f"op T-{int(end-now)}s {dist:.4f}% van de startprijs — veilig, vastgehouden"; return
    pm_sh = sum(f["pm_sh"] for f in r["fills"]); k_sh = sum(f["k_sh"] for f in r["fills"])
    pm_tok = {f["pm_side"] for f in r["fills"]}; k_side = {f["k_side"] for f in r["fills"]}
    proceeds = fees = 0.0; sold_pm = sold_k = 0.0
    try:
        books = pm_books([mk["up"], mk["down"]]); kb = k_book(mk["k_ticker"])
    except Exception:
        r["exit_note"] = "verkopen mislukt (orderboek niet op te halen) — vastgehouden"; return
    for f in r["fills"]:
        tok = mk["up"] if f["pm_side"] == "up" else mk["down"]
        u = sell(books[tok]["bids"], f["pm_sh"], mk["pm_fee"]); books[tok]["bids"] = consume(books[tok]["bids"], u["sold"])
        v = sell(kb[f"{f['k_side']}_bids"], f["k_sh"], mk["k_fee"]); kb[f"{f['k_side']}_bids"] = consume(kb[f"{f['k_side']}_bids"], v["sold"])
        proceeds += u["proceeds"] + v["proceeds"]; fees += u["fees"] + v["fees"]; sold_pm += u["sold"]; sold_k += v["sold"]
    r["exit"] = dict(t=time.time(), dist=r4(dist), sold_pm=r4(sold_pm), sold_k=r4(sold_k), proceeds=r4(proceeds), fees=r4(fees), net=r4(proceeds - fees),
                     left_pm=r4(pm_sh - sold_pm), left_k=r4(k_sh - sold_k))
    r["status"] = "exited"
    r["exit_note"] = f"op T-{int(end-now)}s nog maar {dist:.4f}% van de startprijs — paar verkocht voor ${proceeds - fees:.2f}"
    log(f"VERKOCHT {a.upper()} {start}: afstand {dist:.4f}%, opbrengst ${proceeds - fees:.2f} (kosten paar ${round_cost(r):.2f})")


def consume(bids, qty):
    out, left = [], qty
    for p, s in sorted(bids, reverse=True):
        q = min(left, s); left -= q
        if s - q > 1e-9:
            out.append((p, s - q))
    return out


# ------------------------------------------------------------------------------------------- afrekenen
def settle(st):
    now = time.time()
    for key, r in st["rounds"].items():
        if r["status"] not in ("entered", "exited", "watching") or now < r["start"] + WIN + 45:
            continue
        try:
            if not r.get("pm_winner"):
                m = http(f"{GAMMA}/markets/{r['pm_id']}")
                if m.get("closed"):
                    outs = [x.lower() for x in json.loads(m["outcomes"])]; pr = [float(x) for x in json.loads(m["outcomePrices"])]
                    wi = next((i for i, p in enumerate(pr) if p >= 0.99), None)
                    if wi is not None:
                        r["pm_winner"] = outs[wi]
            if not r.get("k_result"):
                km = http(f"{K}/markets/{r['k_ticker']}").get("market") or {}
                if km.get("result") in ("yes", "no"):
                    r["k_result"] = km["result"]
        except Exception:
            continue
        if not (r.get("pm_winner") and r.get("k_result")):
            if now > r["start"] + WIN + 6 * 3600:
                r["status"] = "geen_uitslag"
            continue
        mism = (r["pm_winner"] == "up") != (r["k_result"] == "yes")
        r["mismatch"] = mism
        st["compared"] += 1; st["mismatches"] += int(mism)
        if r["status"] == "watching":
            r["status"] = "no_trade"; continue
        ex = r.get("exit") or {}
        payout = 0.0
        for f in r["fills"]:
            pm_left = f["pm_sh"] * (ex.get("left_pm", 0) / max(1e-9, sum(x["pm_sh"] for x in r["fills"]))) if ex else f["pm_sh"]
            k_left = f["k_sh"] * (ex.get("left_k", 0) / max(1e-9, sum(x["k_sh"] for x in r["fills"]))) if ex else f["k_sh"]
            payout += (pm_left if f["pm_side"] == r["pm_winner"] else 0) + (k_left if f["k_side"] == r["k_result"] else 0)
        r["payout"] = r4(payout)
        r["pnl"] = r4(payout + ex.get("net", 0) - round_cost(r))
        r["avoided"] = bool(ex) and mism  # verkocht EN de platforms waren het inderdaad oneens
        r["status"] = "settled"
        log(f"AFGEREKEND {key}: PM {r['pm_winner']} / Kalshi {r['k_result']}{' ONEENS' if mism else ''} -> {r['pnl']:+.2f}{' (vooraf verkocht)' if ex else ''}")


# ------------------------------------------------------------------------------------------- status voor het dashboard
def write_status(st):
    rs = [r for r in st["rounds"].values() if r["fills"]]
    done = sorted([r for r in rs if r["status"] == "settled"], key=lambda r: r["start"])
    bal, curve = START_BAL, []
    for r in done:
        bal += r["pnl"]; curve.append([r["start"] + WIN, round(bal, 2)])
    recent = []
    for r in sorted(rs, key=lambda r: r["start"], reverse=True)[:40]:
        f0 = r["fills"][0]
        recent.append(dict(asset=r["asset"], start=r["start"], combo=COMBO_NL[f0["combo"]], pairs=r4(sum(f["pairs"] for f in r["fills"])),
                           price=r4(sum(f["pm_avg"] + f["k_avg"] for f in r["fills"]) / len(r["fills"])), cost=r4(round_cost(r)),
                           status=r["status"], pnl=r.get("pnl"), exit=r.get("exit_note"), mismatch=r.get("mismatch"),
                           pm=r.get("pm_winner"), k=r.get("k_result")))
    out = dict(updated=time.time(), started=st["started"], start=START_BAL, balance=round(START_BAL + sum(r["pnl"] for r in done), 2),
               pnl=round(sum(r["pnl"] for r in done), 2), trades=len(rs), settled=len(done), open=len(rs) - len(done),
               wins=sum(r["pnl"] > 0 for r in done), losses=sum(r["pnl"] < 0 for r in done),
               exits=sum(1 for r in rs if r.get("exit")), exits_pnl=round(sum(r["pnl"] for r in done if r.get("exit")), 2),
               mismatch_trades=sum(1 for r in done if r.get("mismatch")), mismatch_hit=sum(1 for r in done if r.get("mismatch") and not r.get("exit")),
               mismatch_avoided=sum(1 for r in done if r.get("avoided")), compared=st["compared"], mismatches=st["mismatches"],
               staked=round(sum(round_cost(r) for r in rs), 2), recent=recent, curve=curve[-500:], rules=CFG)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    json.dump(out, open(OUT + ".tmp", "w")); os.replace(OUT + ".tmp", OUT)


# ------------------------------------------------------------------------------------------- hoofdlus
def main():
    os.makedirs(ROOT, exist_ok=True)
    st = load_state(); MK = {}; last_settle = last_status = 0
    log("Strategie 4+ papiertest gestart")
    while True:
        t0 = time.time()
        try:
            start = int(t0 // WIN * WIN)
            for a in ASSETS:
                key = f"{a}:{start}"
                if key not in MK:
                    try:
                        MK[key] = load_markets(a, start)
                    except Exception as e:
                        MK[key] = None; log("markt laden mislukt", key, e)
                mk = MK[key]
                if not mk:
                    continue
                r = st["rounds"].setdefault(key, dict(asset=a, start=start, status="watching", fills=[], pm_id=mk["pm_id"], k_ticker=mk["k_ticker"],
                                                     k_target=mk["k_target"], pm_open=None, bin_strike=None))
                if not r.get("pm_open") and t0 - start > 5:
                    r["pm_open"] = pm_open_price(a, start)
                if not r.get("bin_strike") and t0 - start > 3:
                    try:
                        r["bin_strike"] = binance_strike(a, start)
                    except Exception:
                        pass
            # verlopen marktinfo opruimen
            for k_ in [k_ for k_ in MK if int(k_.split(":")[1]) < start - WIN]:
                MK.pop(k_, None)
            live = [(a, MK.get(f"{a}:{start}")) for a in ASSETS if MK.get(f"{a}:{start}")]
            if live:
                toks = [t for _, mk in live for t in (mk["up"], mk["down"])]
                pbs = pm_books(toks); kbs = k_books([mk["k_ticker"] for _, mk in live])
                spot = {}
                if t0 >= start + WIN - CFG["exit_at"] - 2:
                    try:
                        spot = binance_prices()
                    except Exception:
                        spot = {}
                for a, mk in live:
                    r = st["rounds"][f"{a}:{start}"]
                    try_buy(st, a, start, mk, r, pbs, kbs)
                    try_exit(a, start, mk, r, spot.get(a))
            if t0 - last_settle > 30:
                settle(st); last_settle = t0
                # oude rondes zonder trade opruimen (alleen de telling blijft)
                for k_ in [k_ for k_, r in st["rounds"].items() if r["status"] == "no_trade" and r["start"] < t0 - 86400]:
                    st["rounds"].pop(k_)
            save_state(st)
            if t0 - last_status > 20:
                write_status(st); last_status = t0
        except Exception:
            log("FOUT", traceback.format_exc()[-600:])
        time.sleep(max(0.5, 2.0 - (time.time() - t0)))


if __name__ == "__main__":
    main()
