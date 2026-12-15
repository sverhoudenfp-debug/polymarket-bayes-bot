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
DRIE VERSIES naast elkaar (zelfde marktgegevens, elk eigen testsaldo en eigen trades):
  A  basis      : staat de koers precies 60 s voor het einde binnen 0,03% van de startprijs -> paar verkopen.
  B  volledig   : (1) de hele laatste 2 minuten bewaken (elke ±2 s, tot 15 s voor het einde);
                  (2) slim verkopen: verwacht verlies (kans dat de platforms het oneens worden x aantal paren)
                      tegenover wat verkopen NU echt kost volgens de biedingen; alleen verkopen als dat goedkoper is;
                  (3) nacontrole direct na het kopen op BEIDE platforms: was een goedkoop aanbod al ingehaald
                      (bod nu hoger dan onze prijs), dan telt dat deel niet als gekocht (rest wordt teruggedraaid);
                  (4) bij elke trade afstand, kansen, verkoopkosten en uitslag vastleggen.
  C  volledig + late-instapfilter: als B, maar geen nieuwe aankopen in de laatste 6 minuten als de koers binnen
                  0,05% van de startprijs staat (alle 7 dure verliezen van de oude strategie 4 waren zulke late instappen).
Kans op 'oneens' per afstand van de eindprijs tot de startprijs komt uit de analyse van 4.135 rondes (14 dec).
  D  alleen de veilige kant: het verschil tussen de Kalshi- en Polymarket-prijs keert terug naar zijn gemiddelde
                  (gemiddelde van de vorige 4 rondes). Daaruit volgt welk van de twee paren het risico op dubbel verlies
                  draagt; D koopt alleen het andere paar en houdt vast tot de uitslag (analyse 4.174 rondes, 7 dagen:
                  dubbel verlies op de veilige kant 5x, op de riskante kant 25x).
  E  als D, maar alleen als de verwachte verandering minstens 0,005% is (duidelijke richting).
  F  idee 15 dec: koopt als B, maar tot minuut 10, en verkoopt het paar terug zodra dat na alle kosten >= 0,5c per paar
                  winst geeft (elke ±2 s gecontroleerd, met verse orderboeken vlak voor verkopen). Dan maakt de uitslag niet uit.
                  Lukt dat niet vóór de laatste 2 minuten: de slimme verkoopregel van B.
  G  als F, maar kopen alleen tot minuut 6 (meer tijd om terug te verkopen). F naast G laat zien wat de beste laatste instap is.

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
START_BAL = float(os.environ.get("S4_START", "200"))  # testsaldo in nep-dollars, per versie
VERSIONS = {
    "a": dict(name="A — basis (één controle op 60 s voor het einde)", exit="t60", post_check=False, late_filter=False),
    "b": dict(name="B — volledig (bewaken, slim verkopen, nacontrole)", exit="smart", post_check=True, late_filter=False),
    "c": dict(name="C — volledig + geen late instap dicht bij de startprijs", exit="smart", post_check=True, late_filter=True),
    # D/E (14 dec, analyse 4.174 rondes): het verschil tussen Kalshi- en Polymarket-prijs keert terug naar zijn gemiddelde.
    # Daardoor is vooraf te zien welke van de twee paren het risico op 'dubbel verlies' draagt. D/E kopen alleen het andere paar
    # en houden vast tot de uitslag (op die kant is 'oneens' vaker dubbele winst dan dubbel verlies, dus vooraf verkopen kost alleen geld).
    "d": dict(name="D — alleen de veilige kant (richting bronverschil), vasthouden", exit="none", post_check=True, late_filter=False, direction=True, min_pred=0.0),
    "e": dict(name="E — als D, maar alleen bij een duidelijke richting", exit="none", post_check=True, late_filter=False, direction=True, min_pred=0.005),
    # F/G (15 dec, idee Silvijn): niet wachten op de uitslag maar het paar terugverkopen zodra dat (na alle kosten) winst
    # geeft. Dan speelt het verschil in prijsbron geen rol meer. Lukt terugverkopen niet op tijd: dan de slimme regel van B.
    # F mag kopen tot minuut 10, G alleen tot minuut 6 (meer tijd om terug te verkopen); zo meten we de beste laatste instap.
    "f": dict(name="F — terugverkopen met winst, kopen tot minuut 10", exit="flip", post_check=True, late_filter=False, entry_until=300),
    "g": dict(name="G — terugverkopen met winst, kopen tot minuut 6", exit="flip", post_check=True, late_filter=False, entry_until=540),
}
# kans dat de platforms het oneens zijn, naar afstand (%) van de eindprijs tot de startprijs (analyse 4.135 rondes)
MISMATCH_RATE = [(0.005, 0.26), (0.01, 0.22), (0.02, 0.063), (0.03, 0.041), (0.05, 0.004)]  # daarboven: 0
CFG = dict(max_combined=0.97, min_net=0.01, min_roi=0.01, safety=0.005, max_usd=30.0, max_fills=3, max_gap_pct=0.0003,
           entry_after=15, stop_before=120, max_slip=0.03, rehedge_cap=1.01,
           exit_at=60, exit_dist_pct=0.03,            # versie A: op T-60 s binnen 0,03% -> verkopen
           watch_from=120, watch_until=15, exit_margin=0.10,  # versies B/C: bewaken T-120..T-15; verkopen als risico > kosten + 10c
           late_s=360, late_dist_pct=0.05,            # versie C: geen instap in laatste 6 min binnen 0,05%
           flip_min=0.005, flip_until=10)             # versies F/G: terugverkopen als het >= 0,5c per paar winst geeft (tot 10 s voor het einde)            # versie C: geen instap in laatste 6 min binnen 0,05%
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
# st = {started, markets: {key: marktgegevens + uitslag}, compared, mismatches, v: {versie: {rounds: {key: trades}}}}
def load_state():
    try:
        st = json.load(open(STATE))
    except Exception:
        st = {}
    st.setdefault("started", time.time()); st.setdefault("markets", {}); st.setdefault("compared", 0); st.setdefault("mismatches", 0)
    st.setdefault("v", {})
    if "rounds" in st:  # oude opzet (één versie) -> wordt versie A, met de bestaande trades
        old = st.pop("rounds")
        st["v"].setdefault("a", {"rounds": {}, "started": st["started"]})
        for k, r in old.items():
            st["markets"].setdefault(k, dict(asset=r["asset"], start=r["start"], pm_id=r.get("pm_id"), k_ticker=r.get("k_ticker"),
                                             k_target=r.get("k_target"), pm_open=r.get("pm_open"), bin_strike=r.get("bin_strike")))
            if r.get("fills"):
                st["v"]["a"]["rounds"][k] = r
    for v in VERSIONS:
        st["v"].setdefault(v, {"rounds": {}, "started": time.time()})
    return st


def save_state(st):
    json.dump(st, open(STATE + ".tmp", "w")); os.replace(STATE + ".tmp", STATE)


def round_cost(r):
    return sum(f["cost"] for f in r["fills"])


def cash_free(vs):
    rs = vs["rounds"].values()
    bal = START_BAL + sum(r.get("pnl") or 0 for r in rs if r.get("status") == "settled")
    locked = sum(round_cost(r) - (r.get("exit") or {}).get("net", 0) for r in rs if r.get("status") in ("entered", "exited"))
    return bal - locked


def mismatch_rate(dist_pct):
    for hi, p in MISMATCH_RATE:
        if dist_pct < hi:
            return p
    return 0.0


# ------------------------------------------------------------------------------------------- koersen (Binance, voor afstand tot startprijs)
SPOT_HIST = {a: [] for a in ASSETS}  # (tijd, prijs) laatste ±10 min


def record_spot(spot):
    t = time.time()
    for a, p in spot.items():
        if p:
            h = SPOT_HIST[a]; h.append((t, p))
            while h and h[0][0] < t - 600:
                h.pop(0)


def vol_per_s(a):
    """beweeglijkheid (log-rendement per seconde) uit de eigen metingen van de laatste 10 minuten."""
    h = SPOT_HIST[a]
    rets = [math.log(h[i][1] / h[i - 1][1]) / math.sqrt(max(0.5, h[i][0] - h[i - 1][0])) for i in range(1, len(h)) if h[i - 1][1] > 0]
    return statistics.pstdev(rets) if len(rets) > 30 else None


def p_mismatch(a, mkt, spot, left):
    """Kans dat de platforms het oneens worden: verdeling van de eindafstand (normaal rond de huidige afstand,
    spreiding = beweeglijkheid over de resterende tijd; de 60s-middeling aan het einde halveert die ruwweg)
    gecombineerd met de gemeten 'oneens'-kans per afstand."""
    S = mkt.get("bin_strike")
    if not S or not spot:
        return None, None
    d = (spot - S) / S * 100  # huidige afstand in %, met teken
    vol = vol_per_s(a)
    if not vol:
        return mismatch_rate(abs(d)), d
    sd = vol * 100 * math.sqrt(max(1.0, left)) * 0.6
    if sd < 1e-6:
        return mismatch_rate(abs(d)), d
    cdf = lambda x: 0.5 * (1 + math.erf((x - d) / (sd * math.sqrt(2))))
    p, lo = 0.0, 0.0
    for hi, rate in MISMATCH_RATE:  # banden aan beide kanten van de startprijs
        p += rate * ((cdf(hi) - cdf(lo)) + (cdf(-lo) - cdf(-hi)))
        lo = hi
    return min(1.0, p), d


# ------------------------------------------------------------------------------------------- richting bronverschil (D/E)
BASIS = {}       # (munt, start) -> (Kalshi-startprijs - Polymarket-startprijs) / Polymarket-startprijs in %
BASIS_TRY = {}


def basis_of(a, s):
    """Bronverschil bij de start van ronde s; uit eigen gegevens, anders opgehaald bij Polymarket en Kalshi."""
    if (a, s) in BASIS:
        return BASIS[(a, s)]
    if time.time() - BASIS_TRY.get((a, s), 0) < 60:
        return None
    BASIS_TRY[(a, s)] = time.time()
    try:
        ev = http(f"{GAMMA}/events?slug={a}-updown-15m-{s}")
        S = float(((ev[0].get("eventMetadata") or {}).get("priceToBeat")) or 0) if ev else 0
        km = (http(f"{K}/markets?event_ticker={kalshi_event(a, s + WIN)}").get("markets") or [None])[0]
        T = float(km["floor_strike"]) if km and km.get("floor_strike") is not None else 0
        if S > 0 and T > 0:
            BASIS[(a, s)] = (T - S) / S * 100
            return BASIS[(a, s)]
    except Exception:
        pass
    return None


def basis_pred(a, start, S, T):
    """Verwachte verandering van het bronverschil tot het einde = gemiddelde van de vorige 4 rondes - nu.
    > 0: 'UP Polymarket + NEE Kalshi' draagt het risico op dubbel verlies; < 0: 'DOWN Polymarket + JA Kalshi'."""
    BASIS[(a, start)] = (T - S) / S * 100
    prev = [basis_of(a, start - WIN * i) for i in range(1, 5)]
    if any(x is None for x in prev):
        return None
    return statistics.fmean(prev) - BASIS[(a, start)]


# ------------------------------------------------------------------------------------------- kopen
SEEN = {}


def minus_own(levels, took):
    """Eigen eerdere aankopen in deze ronde van het aanbod aftrekken: wat wij al kochten is in het echt weg.
    (Komt er op die prijs nieuw aanbod bij, dan tellen we dat dus niet mee: liever iets te streng dan te mooi.)"""
    if not took:
        return levels
    out = []
    for p, s in levels:
        left = s - took.get(f"{p:.4f}", 0.0)
        if left > 1e-9:
            out.append((p, left))
    return out


def remember(took, legs):
    for q, p in legs:
        k = f"{p:.4f}"; took[k] = took.get(k, 0.0) + q


def post_check(levels_bought, avg, fresh_bids, legs_levels):
    """Nacontrole: bieden kopers direct na onze aankoop al meer dan wat wij betaalden, dan was dat goedkope aanbod
    al ingehaald. Alleen aanbod dat minstens zo duur is als het hoogste bod van nu telt als echt gekocht."""
    top = max((p for p, _ in fresh_bids), default=None)
    if top is None or top <= avg + 1e-9:
        return None, top
    return [x for x in legs_levels if x[0] >= top - 1e-9], top


def try_buy(vid, vs, mkt, a, start, mk, r, pbs, kbs, spot):
    cfgv = VERSIONS[vid]; now = time.time(); end = start + WIN
    if not (now - start >= CFG["entry_after"] and now <= end - cfgv.get("entry_until", CFG["stop_before"]) and len(r["fills"]) < CFG["max_fills"] and r["status"] in ("watching", "entered")):
        return
    S, T = mkt.get("pm_open"), mk["k_target"]
    if not S or not T:
        r["note"] = "startprijs van een platform nog onbekend"; return
    up, dn, kk = pbs.get(mk["up"]), pbs.get(mk["down"]), kbs.get(mk["k_ticker"])
    if not up or not dn or not kk:
        return
    dist = abs(spot - mkt["bin_strike"]) / mkt["bin_strike"] * 100 if spot and mkt.get("bin_strike") else None
    if cfgv["late_filter"] and end - now < CFG["late_s"] and (dist is None or dist < CFG["late_dist_pct"]):
        r["note"] = f"late-instapfilter: nog {int(end-now)} s en koers {'?' if dist is None else f'{dist:.3f}%'} van de startprijs — niet kopen"; return
    budget = min(CFG["max_usd"] - round_cost(r), cash_free(vs) - 1)
    if budget < 2:
        return
    safe, pred = None, None
    if cfgv.get("direction"):
        pred = basis_pred(a, start, S, T)
        if pred is None:
            r["note"] = "richting bronverschil nog onbekend (vorige rondes ophalen)"; return
        if abs(pred) < cfgv["min_pred"]:
            r["note"] = f"richting bronverschil te onduidelijk ({pred:+.4f}%) — niet kopen"; return
        safe = "pm_up_k_no" if pred < 0 else "pm_down_k_yes"
    cands = []
    for combo in ("pm_up_k_no", "pm_down_k_yes"):
        zone = max(0.0, S - T) if combo == "pm_up_k_no" else max(0.0, T - S)
        if safe and combo != safe:
            continue
        if not safe and zone > CFG["max_gap_pct"] * S + 1e-12:
            continue
        tk = r.setdefault("took", {})
        c_tok = mk["up"] if combo == "pm_up_k_no" else mk["down"]; c_ks = "no" if combo == "pm_up_k_no" else "yes"
        pm_asks = minus_own((up if combo == "pm_up_k_no" else dn)["asks"], tk.get(f"pm:{c_tok}"))
        k_asks = minus_own(kk[f"{c_ks}_asks"], tk.get(f"k:{c_ks}"))
        p = plan_pairs(pm_asks, k_asks, mk["pm_fee"], mk["k_fee"], budget, mk["pm_min"])
        if p:
            cands.append((p["net"], combo, p, zone))
    best = min(((up["asks"] or [(9, 0)])[0][0] + (kk["no_asks"] or [(9, 0)])[0][0]), ((dn["asks"] or [(9, 0)])[0][0] + (kk["yes_asks"] or [(9, 0)])[0][0]))
    r["best_seen"] = min(r.get("best_seen") or 9, best)
    if not cands:
        r["note"] = f"beste paar nu {best*100:.1f}c — geen kans na kosten" + (f" (alleen {COMBO_NL[safe]} toegestaan)" if safe else ""); return
    _, combo, plan, zone = max(cands, key=lambda x: x[0])
    key = f"{vid}:{a}:{start}:{combo}"; prev = SEEN.get(key); SEEN[key] = now
    if not prev or now - prev > 6:
        r["note"] = f"{COMBO_NL[combo]} {(plan['avg_a']+plan['avg_b'])*100:.1f}c — wacht op 2e prijscontrole"; return
    pm_side = "up" if combo == "pm_up_k_no" else "down"; k_side = "no" if combo == "pm_up_k_no" else "yes"
    tok = mk["up"] if pm_side == "up" else mk["down"]
    try:  # vlak voor kopen: verse orderboeken en opnieuw rekenen
        b2 = pm_books([tok])[tok]; k2 = k_book(mk["k_ticker"])
    except Exception:
        return
    tk = r.setdefault("took", {}); t_pm = tk.setdefault(f"pm:{tok}", {}); t_k = tk.setdefault(f"k:{k_side}", {})
    plan = plan_pairs(minus_own(b2["asks"], t_pm), minus_own(k2[f"{k_side}_asks"], t_k), mk["pm_fee"], mk["k_fee"], budget, mk["pm_min"])
    if not plan:
        r["note"] = "kans verdween bij de controle vlak voor het kopen"; return
    k_lim = kalshi_limit(plan["cost_a"] / plan["pairs"], plan["fee_a"] / plan["pairs"], plan["worst_b"], mk["k_fee"]["mult"])
    if k_lim <= 0:
        return
    res = {}  # beide orders tegelijk: gevuld tegen de orderboeken zoals die bij aankomst zijn
    def g_pm():
        try: res["pm"] = pm_books([tok])[tok]
        except Exception: res["pm"] = None
    def g_k():
        try: res["k"] = k_book(mk["k_ticker"])
        except Exception: res["k"] = None
    th = [threading.Thread(target=g_pm), threading.Thread(target=g_k)]
    [t.start() for t in th]; [t.join() for t in th]
    pm_now, k_now = res["pm"], res["k"]
    pm_asks_now = minus_own(pm_now["asks"], t_pm) if pm_now else []; k_asks_now = minus_own(k_now[f"{k_side}_asks"], t_k) if k_now else []
    pf = ioc(pm_asks_now, plan["pairs"], plan["worst_a"], mk["pm_fee"]); kf = ioc(k_asks_now, plan["pairs"], k_lim, mk["k_fee"])
    check_note = ""
    if cfgv["post_check"] and (pf["filled"] or kf["filled"]):  # (3) nacontrole op beide platforms
        try:
            pm_post = pm_books([tok])[tok]; k_post = k_book(mk["k_ticker"])
            if pf["filled"]:
                keep, top = post_check(None, pf["avg"], pm_post["bids"], pm_asks_now)
                if keep is not None:
                    old = pf["filled"]; pf = ioc(keep, plan["pairs"], plan["worst_a"], mk["pm_fee"])
                    check_note += f"Polymarket-prijs was al ingehaald (bod nu {top*100:.1f}c): {pf['filled']} van {old} telt. "
            if kf["filled"]:
                keep, top = post_check(None, kf["avg"], k_post[f"{k_side}_bids"], k_asks_now)
                if keep is not None:
                    old = kf["filled"]; kf = ioc(keep, plan["pairs"], k_lim, mk["k_fee"])
                    check_note += f"Kalshi-prijs was al ingehaald (bod nu {top*100:.1f}c): {kf['filled']} van {old} telt. "
        except Exception:
            pass
    if pf["filled"] == 0 and kf["filled"] == 0:
        r["note"] = ("nacontrole: " + check_note) if check_note else "beide orders niet gevuld (prijs was al weg)"
        return
    remember(t_pm, pf["legs"]); remember(t_k, kf["legs"])
    pairs_first = min(pf["filled"], kf["filled"]); extra_pm = pf["filled"] - pairs_first; extra_k = kf["filled"] - pairs_first
    cost = pf["cost"] + pf["fees"] + kf["cost"] + kf["fees"]; pm_sh, k_sh = pf["filled"], kf["filled"]; note = check_note
    if extra_pm or extra_k:  # tweede poging: alsnog kopen (paar <= $1,01) of terugverkopen, de goedkoopste
        try:
            pm2 = pm_books([tok])[tok]; kb2 = k_book(mk["k_ticker"])
        except Exception:
            pm2, kb2 = pm_now or {"asks": [], "bids": []}, k_now or {f"{k_side}_asks": [], f"{k_side}_bids": []}
        if extra_pm:
            have = (pf["cost"] + pf["fees"]) / pf["filled"]
            lim = rehedge_limit(have, mk["k_fee"])
            h = ioc(minus_own(kb2[f"{k_side}_asks"], t_k), extra_pm, lim, mk["k_fee"]) if lim > 0 else ioc([], 0, 0, mk["k_fee"])
            u = sell(pm2["bids"], extra_pm, mk["pm_fee"])
            hedge_loss = have + (h["cost"] + h["fees"]) / h["filled"] - 1 if h["filled"] else 9
            unwind_loss = have - (u["proceeds"] - u["fees"]) / u["sold"] if u["sold"] else 9
            rest = extra_pm
            if h["filled"] and hedge_loss <= unwind_loss:
                cost += h["cost"] + h["fees"]; k_sh += h["filled"]; rest = extra_pm - h["filled"]; remember(t_k, h["legs"])
                kf = dict(kf, avg=(kf["cost"] + h["cost"]) / (kf["filled"] + h["filled"]))
                note += f"Kalshi alsnog gekocht: {h['filled']} x {h['avg']*100:.1f}c. "
            if rest > 0:
                u = sell(pm2["bids"], rest, mk["pm_fee"]); cost -= u["proceeds"] - u["fees"]; pm_sh -= u["sold"]
                note += f"{u['sold']:.0f} Polymarket-aandelen terugverkocht. "
        else:
            have = (kf["cost"] + kf["fees"]) / kf["filled"]
            lim = rehedge_limit(have, mk["pm_fee"])
            h = ioc(minus_own(pm2["asks"], t_pm), extra_k, lim, mk["pm_fee"]) if lim > 0 and extra_k >= mk["pm_min"] else ioc([], 0, 0, mk["pm_fee"])
            u = sell(kb2[f"{k_side}_bids"], extra_k, mk["k_fee"])
            hedge_loss = have + (h["cost"] + h["fees"]) / h["filled"] - 1 if h["filled"] else 9
            unwind_loss = have - (u["proceeds"] - u["fees"]) / u["sold"] if u["sold"] else 9
            rest = extra_k
            if h["filled"] and hedge_loss <= unwind_loss:
                cost += h["cost"] + h["fees"]; pm_sh += h["filled"]; rest = extra_k - h["filled"]; remember(t_pm, h["legs"])
                pf = dict(pf, avg=(pf["cost"] + h["cost"]) / (pf["filled"] + h["filled"]))
                note += f"Polymarket alsnog gekocht: {h['filled']} x {h['avg']*100:.1f}c. "
            if rest > 0:
                u = sell(kb2[f"{k_side}_bids"], rest, mk["k_fee"]); cost -= u["proceeds"] - u["fees"]; k_sh -= u["sold"]
                note += f"{u['sold']:.0f} Kalshi-contracten terugverkocht. "
    f = dict(t=time.time(), combo=combo, pm_side=pm_side, k_side=k_side, pm_sh=r4(pm_sh), k_sh=r4(k_sh), pairs=r4(min(pm_sh, k_sh)),
             pm_avg=r4(pf["avg"]), k_avg=r4(kf["avg"]), cost=r4(cost), fees=r4(pf["fees"] + kf["fees"]), zone=r4(zone),
             left_s=int(end - time.time()), dist_entry=None if dist is None else r4(dist), note=note.strip(),
             pred=None if pred is None else round(pred, 5))
    r["fills"].append(f); r["status"] = "entered"; r["note"] = None
    log(f"[{vid.upper()}] KOOP {a.upper()} {start}: {f['pairs']} paren {COMBO_NL[combo]} PM {f['pm_avg']*100:.1f}c + K {f['k_avg']*100:.1f}c, kosten ${f['cost']:.2f} {f['note']}")


# ------------------------------------------------------------------------------------------- verkopen
def consume(bids, qty):
    out, left = [], qty
    for p, s in sorted(bids, reverse=True):
        q = min(left, s); left -= q
        if s - q > 1e-9:
            out.append((p, s - q))
    return out


def exit_value(r, mk, books, kb):
    """Wat het hele paar NU opbrengt bij verkopen tegen de biedingen (na kosten), en hoeveel er dan blijft liggen."""
    books = {t: dict(b) for t, b in books.items()}; kb = dict(kb)
    proceeds = fees = sold_pm = sold_k = 0.0
    for f in r["fills"]:
        tok = mk["up"] if f["pm_side"] == "up" else mk["down"]
        u = sell(books[tok]["bids"], f["pm_sh"], mk["pm_fee"]); books[tok]["bids"] = consume(books[tok]["bids"], u["sold"])
        v = sell(kb[f"{f['k_side']}_bids"], f["k_sh"], mk["k_fee"]); kb[f"{f['k_side']}_bids"] = consume(kb[f"{f['k_side']}_bids"], v["sold"])
        proceeds += u["proceeds"] + v["proceeds"]; fees += u["fees"] + v["fees"]; sold_pm += u["sold"]; sold_k += v["sold"]
    return dict(proceeds=proceeds, fees=fees, net=proceeds - fees, sold_pm=sold_pm, sold_k=sold_k)


def do_exit(vid, a, start, mk, r, why, extra):
    try:
        books = pm_books([mk["up"], mk["down"]]); kb = k_book(mk["k_ticker"])  # verse boeken, echte biedingen
    except Exception:
        r.setdefault("exit_log", []).append(dict(t=time.time(), why="verkopen mislukt: orderboek niet op te halen")); return
    ev = exit_value(r, mk, books, kb)
    pm_sh = sum(f["pm_sh"] for f in r["fills"]); k_sh = sum(f["k_sh"] for f in r["fills"])
    r["exit"] = dict(t=time.time(), proceeds=r4(ev["proceeds"]), fees=r4(ev["fees"]), net=r4(ev["net"]), sold_pm=r4(ev["sold_pm"]), sold_k=r4(ev["sold_k"]),
                     left_pm=r4(pm_sh - ev["sold_pm"]), left_k=r4(k_sh - ev["sold_k"]), **extra)
    r["status"] = "exited"; r["exit_note"] = why
    log(f"[{vid.upper()}] VERKOCHT {a.upper()} {start}: {why} — opbrengst ${ev['net']:.2f} (paar kostte ${round_cost(r):.2f})")


def try_exit(vid, a, start, mk, mkt, r, spot, pbs, kbs):
    end = start + WIN; now = time.time(); left = end - now
    if r["status"] != "entered" or VERSIONS[vid]["exit"] == "none":
        return
    S = mkt.get("bin_strike")
    if VERSIONS[vid]["exit"] == "flip" and left > CFG["flip_until"]:  # versies F/G: terugverkopen zodra het winst geeft
        if mk["up"] in pbs and mk["down"] in pbs and mk["k_ticker"] in kbs:
            pairs = sum(f["pairs"] for f in r["fills"]); cost = round_cost(r)
            ev = exit_value(r, mk, {t: pbs[t] for t in (mk["up"], mk["down"])}, kbs[mk["k_ticker"]])
            gain = ev["net"] - cost
            r["best_flip"] = r4(max(r.get("best_flip", -9), gain))
            if gain >= CFG["flip_min"] * pairs and ev["sold_pm"] >= sum(f["pm_sh"] for f in r["fills"]) - 1e-9 \
                    and ev["sold_k"] >= sum(f["k_sh"] for f in r["fills"]) - 1e-9:
                try:  # controle met verse orderboeken vlak voor het verkopen
                    fb = pm_books([mk["up"], mk["down"]]); fk = k_book(mk["k_ticker"])
                    ev2 = exit_value(r, mk, fb, fk)
                except Exception:
                    ev2 = None
                if ev2 and ev2["net"] - cost >= CFG["flip_min"] * pairs:
                    do_exit(vid, a, start, mk, r, f"terugverkocht met winst op T-{int(left)}s: ${ev2['net']:.2f} voor een paar dat ${cost:.2f} kostte",
                            dict(flip=True, gain=r4(ev2["net"] - cost)))
                    return
    if VERSIONS[vid]["exit"] == "t60":  # versie A: één controle op T-60 s
        if r.get("exit_checked") or left > CFG["exit_at"] or left < 5:
            return
        r["exit_checked"] = True
        if not S or not spot:
            r["exit_note"] = "afstand onbekend (geen Binance-koers) — vastgehouden"; return
        dist = abs(spot - S) / S * 100; r["dist_t60"] = r4(dist)
        if dist >= CFG["exit_dist_pct"]:
            r["exit_note"] = f"op T-{int(left)}s {dist:.4f}% van de startprijs — veilig, vastgehouden"; return
        do_exit(vid, a, start, mk, r, f"op T-{int(left)}s nog maar {dist:.4f}% van de startprijs", dict(dist=r4(dist)))
        return
    # versies B/C (en F/G als terugverkopen niet lukte): (1) bewaken van T-120 tot T-15, (2) slim verkopen
    if left > CFG["watch_from"] or left < CFG["watch_until"]:
        return
    p, d = p_mismatch(a, mkt, spot, left)
    if p is None:
        return
    pairs = sum(f["pairs"] for f in r["fills"])
    ev = exit_value(r, mk, {t: pbs[t] for t in (mk["up"], mk["down"]) if t in pbs}, kbs[mk["k_ticker"]]) if mk["up"] in pbs and mk["down"] in pbs and mk["k_ticker"] in kbs else None
    if not ev:
        return
    exit_cost = pairs - ev["net"]           # normaal betaalt één kant $1 per paar; zoveel minder krijg je door nu te verkopen
    risk = p * pairs                         # verwacht verlies als je vasthoudt (oneens = beide kanten verliezen)
    r["watch"] = dict(left=int(left), dist=r4(abs(d)), p=round(p, 4), risk=round(risk, 2), exit_cost=round(exit_cost, 2))  # (4) vastleggen
    r.setdefault("watch_min_dist", abs(d)); r["watch_min_dist"] = min(r["watch_min_dist"], abs(d))
    r["watch_max_p"] = max(r.get("watch_max_p", 0), p)
    if risk > exit_cost + CFG["exit_margin"]:
        do_exit(vid, a, start, mk, r, f"op T-{int(left)}s {abs(d):.4f}% van de startprijs: kans op 'oneens' {p*100:.1f}% "
                f"(verwacht verlies ${risk:.2f}) > verkoopkosten ${exit_cost:.2f}", dict(dist=r4(abs(d)), p=round(p, 4), risk=round(risk, 2), exit_cost=round(exit_cost, 2)))


# ------------------------------------------------------------------------------------------- afrekenen
def settle(st):
    now = time.time()
    for key, m in st["markets"].items():
        if m.get("done") or now < m["start"] + WIN + 45:
            continue
        try:
            if not m.get("pm_winner"):
                x = http(f"{GAMMA}/markets/{m['pm_id']}")
                if x.get("closed"):
                    outs = [o.lower() for o in json.loads(x["outcomes"])]; pr = [float(o) for o in json.loads(x["outcomePrices"])]
                    wi = next((i for i, p in enumerate(pr) if p >= 0.99), None)
                    if wi is not None:
                        m["pm_winner"] = outs[wi]
            if not m.get("k_result"):
                km = http(f"{K}/markets/{m['k_ticker']}").get("market") or {}
                if km.get("result") in ("yes", "no"):
                    m["k_result"] = km["result"]
        except Exception:
            continue
        if not (m.get("pm_winner") and m.get("k_result")):
            if now > m["start"] + WIN + 6 * 3600:
                m["done"] = True
                for vs in st["v"].values():
                    r = vs["rounds"].get(key)
                    if r and r["status"] in ("entered", "exited"):
                        r["status"] = "geen_uitslag"
            continue
        m["done"] = True
        mism = (m["pm_winner"] == "up") != (m["k_result"] == "yes")
        m["mismatch"] = mism; st["compared"] += 1; st["mismatches"] += int(mism)
        for vid, vs in st["v"].items():
            r = vs["rounds"].get(key)
            if not r or r["status"] not in ("entered", "exited"):
                continue
            ex = r.get("exit") or {}
            tot_pm = sum(f["pm_sh"] for f in r["fills"]) or 1e-9; tot_k = sum(f["k_sh"] for f in r["fills"]) or 1e-9
            payout = 0.0
            for f in r["fills"]:
                pm_left = f["pm_sh"] * (ex.get("left_pm", 0) / tot_pm) if ex else f["pm_sh"]
                k_left = f["k_sh"] * (ex.get("left_k", 0) / tot_k) if ex else f["k_sh"]
                payout += (pm_left if f["pm_side"] == m["pm_winner"] else 0) + (k_left if f["k_side"] == m["k_result"] else 0)
            r.update(pm_winner=m["pm_winner"], k_result=m["k_result"], mismatch=mism, payout=r4(payout),
                     pnl=r4(payout + ex.get("net", 0) - round_cost(r)), avoided=bool(ex) and mism, status="settled")
            if ex:  # (4) wat had vasthouden opgeleverd? zo zie je of verkopen de juiste keuze was
                hold = sum((f["pm_sh"] if f["pm_side"] == m["pm_winner"] else 0) + (f["k_sh"] if f["k_side"] == m["k_result"] else 0) for f in r["fills"])
                r["hold_pnl"] = r4(hold - round_cost(r))
            log(f"[{vid.upper()}] AFGEREKEND {key}: PM {m['pm_winner']} / Kalshi {m['k_result']}{' ONEENS' if mism else ''} -> {r['pnl']:+.2f}{' (vooraf verkocht)' if ex else ''}")
    # oude marktgegevens zonder trades opruimen
    for k_ in [k_ for k_, m in st["markets"].items() if m.get("done") and m["start"] < now - 2 * 86400
               and not any(k_ in vs["rounds"] for vs in st["v"].values())]:
        st["markets"].pop(k_)


# ------------------------------------------------------------------------------------------- status voor het dashboard
def version_status(vid, vs):
    rs = [r for r in vs["rounds"].values() if r["fills"]]
    done = sorted([r for r in rs if r["status"] == "settled"], key=lambda r: r["start"])
    bal, curve = START_BAL, []
    for r in done:
        bal += r["pnl"]; curve.append([r["start"] + WIN, round(bal, 2)])
    recent = []
    for r in sorted(rs, key=lambda r: r["start"], reverse=True)[:40]:
        f0 = r["fills"][0]
        recent.append(dict(asset=r["asset"], start=r["start"], combo=COMBO_NL[f0["combo"]], pairs=r4(sum(f["pairs"] for f in r["fills"])),
                           price=r4(sum(f["pm_avg"] + f["k_avg"] for f in r["fills"]) / len(r["fills"])), cost=r4(round_cost(r)),
                           status=r["status"], pnl=r.get("pnl"), exited=bool(r.get("exit")), exit=r.get("exit_note"), hold_pnl=r.get("hold_pnl"),
                           mismatch=r.get("mismatch"), pm=r.get("pm_winner"), k=r.get("k_result"),
                           note="; ".join(f["note"] for f in r["fills"] if f.get("note"))))
    ex_done = [r for r in done if r.get("exit")]
    return dict(id=vid, name=VERSIONS[vid]["name"], start=START_BAL, balance=round(START_BAL + sum(r["pnl"] for r in done), 2),
                pnl=round(sum(r["pnl"] for r in done), 2), trades=len(rs), settled=len(done), open=len(rs) - len(done),
                wins=sum(r["pnl"] > 0 for r in done), losses=sum(r["pnl"] < 0 for r in done),
                exits=sum(1 for r in rs if r.get("exit")), exits_pnl=round(sum(r["pnl"] for r in ex_done), 2),
                exits_vs_hold=round(sum(r["pnl"] - (r.get("hold_pnl") or 0) for r in ex_done), 2),
                mismatch_trades=sum(1 for r in done if r.get("mismatch")), mismatch_hit=sum(1 for r in done if r.get("mismatch") and not r.get("exit")),
                mismatch_avoided=sum(1 for r in done if r.get("avoided")), staked=round(sum(round_cost(r) for r in rs), 2),
                recent=recent, curve=curve[-500:])


def write_status(st):
    out = dict(updated=time.time(), started=st["started"], compared=st["compared"], mismatches=st["mismatches"], rules=CFG,
               versions=[version_status(v, st["v"][v]) for v in VERSIONS])
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    json.dump(out, open(OUT + ".tmp", "w")); os.replace(OUT + ".tmp", OUT)


# ------------------------------------------------------------------------------------------- hoofdlus
def main():
    os.makedirs(ROOT, exist_ok=True)
    st = load_state(); MK = {}; last_settle = last_status = 0
    log("Strategie 4+ papiertest gestart (versies " + ", ".join(VERSIONS) + ")")
    while True:
        t0 = time.time()
        try:
            start = int(t0 // WIN * WIN)
            try:
                spot = binance_prices(); record_spot(spot)
            except Exception:
                spot = {}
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
                m = st["markets"].setdefault(key, dict(asset=a, start=start, pm_id=mk["pm_id"], k_ticker=mk["k_ticker"], k_target=mk["k_target"], pm_open=None, bin_strike=None))
                if not m.get("pm_open") and t0 - start > 5:
                    m["pm_open"] = pm_open_price(a, start)
                if not m.get("bin_strike") and t0 - start > 3:
                    try:
                        m["bin_strike"] = binance_strike(a, start)
                    except Exception:
                        pass
            for k_ in [k_ for k_ in MK if int(k_.split(":")[1]) < start - WIN]:
                MK.pop(k_, None)
            live = [(a, MK.get(f"{a}:{start}")) for a in ASSETS if MK.get(f"{a}:{start}")]
            if live:
                pbs = pm_books([t for _, mk in live for t in (mk["up"], mk["down"])]); kbs = k_books([mk["k_ticker"] for _, mk in live])
                for a, mk in live:
                    key = f"{a}:{start}"; m = st["markets"][key]
                    for vid, vs in st["v"].items():
                        r = vs["rounds"].get(key) or dict(asset=a, start=start, status="watching", fills=[])
                        try:
                            try_buy(vid, vs, m, a, start, mk, r, pbs, kbs, spot.get(a))
                            try_exit(vid, a, start, mk, m, r, spot.get(a), pbs, kbs)
                        except Exception:
                            log(f"[{vid}] fout bij {key}", traceback.format_exc()[-400:])
                        if r["fills"]:
                            vs["rounds"][key] = r
            if t0 - last_settle > 30:
                settle(st); last_settle = t0
            save_state(st)
            if t0 - last_status > 20:
                write_status(st); last_status = t0
        except Exception:
            log("FOUT", traceback.format_exc()[-600:])
        time.sleep(max(0.5, 2.0 - (time.time() - t0)))


if __name__ == "__main__":
    main()
