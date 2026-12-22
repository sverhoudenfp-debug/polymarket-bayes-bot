#!/usr/bin/env python3
"""Vier nieuwe strategieën voor predict.fun, met nepgeld. Dit programma kan geen echte orders plaatsen (geen sleutel, geen login).

1 Prijs neerzetten : limietorders op BTC/ETH/BNB Up/Down, iets beter dan de eerlijke prijs. Maker: geen kosten.
2 Polymarket-kompas: direct kopen als predict.fun na kosten duidelijk goedkoper is dan de eerlijke prijs.
3 Langzame markten : sport, politiek e.d. die ook op Polymarket staan; goedkoper kopen dan daar, en weer verkopen.
4 Twee platforms   : Up op het ene en Down op het andere platform, samen onder $1, en alleen als de startprijzen gunstig verschillen.
6 Bitcoin-richting : Bitcoin 15 minuten op Polymarket; koopt als de koers al die kant op gaat en het aandeel toch te goedkoop is.

Eerlijke prijs (1 en 2): Polymarket rekent met een gemiddelde over 60 s, predict.fun met één moment. Daarom vergelijken we op
Polymarket de marktprijs met ons model, en passen we díe afwijking toe op het model voor predict.fun.

Nagebootst zoals echt (gemeten 19 dec 2026): order na ca. 0,28 s aan de beurt, orderboek 0,18 s oud. Een limietorder wordt alleen
gevuld door echte transacties van predict.fun, en pas nadat alles wat er al op die prijs stond aan de beurt is geweest.
Prijzen zijn overal die van de JA/Up-kant. Koop NEE voor q = verkooporder (ask) op 1-q.
"""
import asyncio
import json
import math
import os
import random
import re
import sys
import time
from collections import deque
from pathlib import Path
from statistics import NormalDist, median

import aiohttp
from loguru import logger

from bot.models import Side

API = "https://api.predict.fun/v1"
GAMMA, CLOB = "https://gamma-api.polymarket.com", "https://clob.polymarket.com"
OUT = Path(os.environ.get("NIEUW_OUT", "out"))
START = 200.0
MATCH_S, LAG_S, CANCEL_S = 0.28, 0.18, 0.30
EPS = 1e-9
ND = NormalDist()


def fee(p): return 0.02 * min(p, 1 - p)
def down(p): return math.floor(round(p * 100, 6)) / 100
def up(p): return math.ceil(round(p * 100, 6)) / 100


class Book:
    """Orderboek in JA-prijzen: bids aflopend, asks oplopend."""
    __slots__ = ("bids", "asks", "ts")

    def __init__(self, bids, asks, ts=None):
        self.bids = sorted(((float(p), float(s)) for p, s in bids if float(s) > 0), reverse=True)
        self.asks = sorted((float(p), float(s)) for p, s in asks if float(s) > 0)
        self.ts = ts or time.time()

    @property
    def ok(self): return bool(self.bids and self.asks and self.bids[0][0] < self.asks[0][0])
    @property
    def bid(self): return self.bids[0][0]
    @property
    def ask(self): return self.asks[0][0]
    @property
    def mid(self): return (self.bid + self.ask) / 2
    def size(self, side, p): return sum(s for q, s in (self.bids if side == "bid" else self.asks) if abs(q - p) < 1e-6)


class Account:
    """Eigen potje van $200 per strategie. Een 'trade' is één ronde of markt, van eerste koop tot alles weg of uitbetaald is."""

    def __init__(self, key, name, about, out: Path):
        self.key, self.name, self.about = key, name, about
        self.file, self.log = out / f"s{key}.json", out / f"s{key}.jsonl"
        self.cash, self.pos, self.n = START, {}, {"orders": 0, "fills": 0, "misses": 0}
        if self.file.exists():
            d = json.loads(self.file.read_text()); self.cash, self.pos, self.n = d["cash"], d["pos"], d["n"]
        self.rows = [json.loads(x) for x in open(self.log)] if self.log.exists() else []

    def save(self):
        t = self.file.with_suffix(".tmp"); t.write_text(json.dumps({"cash": self.cash, "pos": self.pos, "n": self.n})); t.replace(self.file)

    def held(self, mk, side): return self.pos.get(mk, {}).get(side, 0.0)

    def fill(self, mk, info, side, shares, cash, how):
        """shares/cash: + is erbij, - is eraf. side: yes of no."""
        p = self.pos.setdefault(mk, {"yes": 0.0, "no": 0.0, "flow": 0.0, "paid": 0.0, "t": time.time(), "how": [], **info})
        p[side] = max(0.0, p[side] + shares)
        p["flow"] += cash; self.cash += cash
        if cash < 0:
            p["paid"] -= cash
        if len(p["how"]) < 60:
            p["how"].append(how)
        self.n["fills"] += 1
        self.save()

    def close(self, mk, reason, pay_yes=None, got=None):
        p = self.pos.pop(mk)
        if got is not None: self.cash += got; p["flow"] += got
        if pay_yes is not None:
            got = p["yes"] * pay_yes + p["no"] * (1 - pay_yes)
            self.cash += got; p["flow"] += got
        row = {"t": time.time(), "mk": mk, "title": p.get("title", mk), "pnl": round(p["flow"], 4), "paid": round(p["paid"], 4), "reason": reason,
               "how": p["how"], "opened": p["t"], "pair": round(min(p["yes"], p["no"]), 2)}
        if "x" in p: row["x"] = p["x"]
        self.rows.append(row)
        with open(self.log, "a") as fh:
            fh.write(json.dumps(row) + "\n")
        self.save()

    def value(self, book_of):
        """Wat de open posities nu opbrengen bij direct verkopen, na kosten."""
        v = 0.0
        for mk, p in self.pos.items():
            pair = min(p["yes"], p["no"]); v += pair
            y, n, b = p["yes"] - pair, p["no"] - pair, book_of(mk)
            if b and b.bids and y > EPS: v += y * (b.bid - fee(b.bid))
            elif b and b.asks and n > EPS: v += n * (1 - b.ask - fee(1 - b.ask))
            elif y + n > EPS: v += max(0.0, p["paid"] - pair) if not b else 0.0
        return v

    def summary(self, book_of):
        pnl = [r["pnl"] for r in self.rows]; n, tot = len(pnl), sum(pnl)
        sd = (sum((x - tot / n) ** 2 for x in pnl) / (n - 1)) ** 0.5 if n > 1 else 0.0
        c, curve = 0.0, [0.0]
        for x in pnl:
            c += x; curve.append(round(c, 2))
        step = max(1, len(curve) // 80)
        opened = self.cash + self.value(book_of) - START - tot
        return {"k": self.key, "name": self.name, "about": self.about, "n": n, "wins": sum(x > 0 for x in pnl), "pnl": round(tot, 2),
                "staked": round(sum(r["paid"] for r in self.rows), 2), "open": len(self.pos), "open_pnl": round(opened, 2) if self.pos else 0.0,
                **self.n, "margin": round(2 * sd * n ** 0.5, 2), "curve": curve[::step] + ([curve[-1]] if (len(curve) - 1) % step else []),
                "last": [{q: r[q] for q in ("t", "title", "pnl", "paid", "reason")} for r in self.rows[-6:][::-1]]}


class Maker:
    """Limietorders met een eerlijke rij: eerst alles wat er al stond, dan wij; gevuld door echte transacties."""
    SETTLE_MIN, SETTLE_MAX = 1.0, 3.0              # zoveel later verschijnt een transactie in de lijst

    def __init__(self):
        self.orders = []

    async def place(self, acct, mk, info, side, price, shares, get_book, sell=False, speed=1.0):
        """side 'bid': koop JA (of verkoop NEE); 'ask': koop NEE (of verkoop JA). price is de JA-prijs."""
        o = {"acct": acct, "mk": mk, "info": info, "side": side, "price": price, "left": shares, "sell": sell,
             "live": None, "end": None, "bad": False, "queue": 0.0, "dead": False, "made": time.time()}
        self.orders.append(o); acct.n["orders"] += 1
        await asyncio.sleep((MATCH_S + LAG_S) * speed)
        b = await get_book(mk)
        if b is None or (b.asks and side == "bid" and b.ask <= price + EPS) or (b.bids and side == "ask" and b.bid >= price - EPS):
            o["dead"] = True; acct.n["misses"] += 1          # zou meteen kosten betalen: predict.fun weigert hem dan
            return o
        o["queue"], o["live"] = b.size(side, price), time.time() - LAG_S
        return o

    def cancel(self, o, bad=True):
        """bad: we trekken terug omdat de prijs tegen ons in gaat. Dan tellen late transacties ruim mee (voorzichtig)."""
        if o["end"] is None:
            o["end"], o["bad"] = time.time() + CANCEL_S, bad

    def active(self, acct, mk=None):
        return [o for o in self.orders if o["acct"] is acct and not o["dead"] and o["end"] is None and (mk is None or o["mk"] == mk)]

    def reserved(self, acct):
        now = time.time()
        return sum(o["left"] * (o["price"] if o["side"] == "bid" else 1 - o["price"]) for o in self.orders
                   if o["acct"] is acct and not o["sell"] and not o["dead"] and (o["end"] is None or now < o["end"] + 4))

    def on_trade(self, mk, side, price, amount, ex_ts):
        for o in self.orders:
            if o["mk"] != mk or o["side"] != side or o["dead"] or o["live"] is None or o["left"] <= EPS:
                continue
            first, last = ex_ts - self.SETTLE_MAX, ex_ts - self.SETTLE_MIN
            if first < o["live"] or (o["end"] is not None and (first if o["bad"] else last) > o["end"]):
                continue
            through = price < o["price"] - 1e-6 if side == "bid" else price > o["price"] + 1e-6
            if through:
                n = o["left"]                                        # markt ging door onze prijs heen: alles gevuld
            elif abs(price - o["price"]) < 1e-6:
                used = min(o["queue"], amount); o["queue"] -= used
                n = min(o["left"], amount - used)
            else:
                continue
            if n > EPS:
                self._fill(o, n)

    def _fill(self, o, n):
        yes = (o["side"] == "bid") != o["sell"]                      # koop JA of verkoop JA
        what = "yes" if yes else "no"
        px = o["price"] if yes else 1 - o["price"]
        if o["sell"]:
            n = min(n, o["acct"].held(o["mk"], what))
            if n <= EPS:
                o["dead"] = True; return
        o["left"] -= n
        sign = -1 if o["sell"] else 1
        o["acct"].fill(o["mk"], o["info"], what, sign * n, -sign * n * px, f"{'verkoop' if o['sell'] else 'koop'} {what} {px:.2f} limiet")
        if o["left"] <= 0.01:
            o["dead"] = True

    def sweep(self):
        now = time.time()
        self.orders = [o for o in self.orders if not (o["dead"] and now - o["made"] > 1) and not (o["end"] and now > o["end"] + 15)]


async def take(acct, mk, info, side, limit, usd=None, shares=None, get_book=None, speed=1.0):
    """Direct kopen (usd) of verkopen (shares) voor hoogstens/minstens `limit` (prijs van die kant). Alles of niets, met kosten."""
    acct.n["orders"] += 1
    await asyncio.sleep((MATCH_S + LAG_S + random.uniform(-0.02, 0.05)) * speed)
    b = await get_book(mk)
    if b is None:
        acct.n["misses"] += 1; return False
    sell = shares is not None
    if side == "yes":
        lv = b.bids if sell else b.asks
    else:
        lv = [(1 - p, s) for p, s in (b.asks if sell else b.bids)]
    n = cash = 0.0
    for p, s in lv:
        if (p < limit - EPS) if sell else (p > limit + EPS):
            break
        q = min(s, shares - n) if sell else min(s, (usd - cash) / p)
        if q <= EPS:
            break
        n += q * (1 if sell else 1 - fee(p) / p); cash += q * (p - fee(p) if sell else p)
    if (n < shares * 0.999) if sell else (cash < usd * 0.999):
        acct.n["misses"] += 1; return False
    if sell:
        n = min(n, acct.held(mk, side))
    acct.fill(mk, info, side, -n if sell else n, cash if sell else -cash, f"{'verkoop' if sell else 'koop'} {side} {cash / n:.2f} direct")
    return True


def norm_trade(m):
    """Transactie van predict.fun -> [(markt, kant van het boek, JA-prijs, aantal)] voor elke limietorder die gevuld werd."""
    out, mk = [], str(m["market"]["id"])
    for f in m.get("makers") or []:
        p, yes, bid = int(f["price"]) / 1e18, int(f["outcome"]["indexSet"]) == 1, f["quoteType"] == "Bid"
        out.append((mk, "bid" if bid == yes else "ask", round(p if yes else 1 - p, 4), int(f["amount"]) / 1e18))
    return out


class Fair:
    """Eerlijke prijs van Up op predict.fun, met Polymarket als maat."""
    TAU = 8.0

    def __init__(self): self.s = {}

    def update(self, slug, p_pred, p_poly, poly_bid, poly_ask, now, kind=""):
        if None in (p_pred, p_poly, poly_bid, poly_ask) or not 0 < poly_bid < poly_ask < 1 or poly_ask - poly_bid > 0.06:
            return None
        z = lambda p: ND.inv_cdf(min(0.985, max(0.015, p)))
        off, s = z((poly_bid + poly_ask) / 2) - z(p_poly), self.s.get(slug)
        if s is None or now - s["t"] > 10 or s["kind"] != kind:     # andere bron van de startprijs: opnieuw afstellen
            s = self.s[slug] = {"off": off, "t": now, "since": now, "kind": kind, "hist": deque(maxlen=400)}
        a = 1 - math.exp(-(now - s["t"]) / self.TAU); s["off"] += a * (off - s["off"]); s["t"] = now
        f = ND.cdf(z(p_pred) + s["off"]); s["hist"].append((now, f))
        if now - s["since"] < 8 or abs(s["off"]) > 1.2:
            return None
        return f

    def jump(self, slug, now, secs=4.0):
        h = [f for t, f in self.s[slug]["hist"] if now - t <= secs]
        return max(h) - min(h) if h else 1.0

    def prune(self, now):
        for k in [k for k, v in self.s.items() if now - v["t"] > 1200]: self.s.pop(k)


def polymarket_feed(base):
    """Polymarket geeft de startprijs van een ronde pas na 1 tot 5 minuten door (gemeten 20 dec 2026). Tot dan rekenen we hem
    zelf uit: ons eigen gemiddelde over de laatste 60 s voor de start, maal de vaste afwijking uit eerdere rondes."""
    class Feed(base):
        est, checked = {}, set()

        async def _fetch_window(self, asset, tf, start_ts):           # SOL en XRP alleen voor de meting bij strategie 6
            return None if asset in ("SOL", "XRP") and tf != "15m" else await super()._fetch_window(asset, tf, start_ts)

        def _ref(self, w):
            hit, hub = self._refs.get(w.slug), self._hub
            if hub.cl_offset_n.get(w.asset, 0) == 0: return None
            if w.slug not in self.est:
                raw = hub.raw_twap(w.asset, w.start_ts - 60, w.start_ts)
                late = hit and hit[1] == "chainlink"                  # dan zit deze ronde zelf al in de afwijking
                self.est[w.slug] = raw * (1 + hub.cl_offset[w.asset]) if raw and not late else None
                for k in [k for k in self.est if int(k.rsplit("-", 1)[1]) < w.start_ts - 7200]: self.est.pop(k); self.checked.discard(k)
            e = self.est[w.slug]
            if hit and hit[1] == "chainlink":
                if e and w.slug not in self.checked:
                    self.checked.add(w.slug)
                    with open(OUT / "startprijs.jsonl", "a") as fh: fh.write(json.dumps([round(time.time() - w.start_ts), w.slug, round(e / hit[0] - 1, 7)]) + "\n")
                return hit
            return (e, "berekend") if e else None
    return Feed


class Bucket:
    """Zoveel verzoeken mag een echte bot ook: plaatsen en weghalen tellen mee."""
    def __init__(self, per_min, burst): self.r, self.b, self.v, self.t = per_min / 60, burst, float(burst), time.time()
    def take(self, n=1):
        now = time.time(); self.v = min(self.b, self.v + (now - self.t) * self.r); self.t = now
        if self.v < n: return False
        self.v -= n; return True


# ── strategie 1 ────────────────────────────────────────────────────────────
class QuoteStrategy:
    EDGE, EDGE_PAIR, SHARES, MAX_BUY, REST = 0.025, 0.015, 10.0, 30.0, 10.0

    def __init__(self, acct, maker, get_book, spawn):
        self.a, self.mk, self.get_book, self.spawn, self.bucket = acct, maker, get_book, spawn, Bucket(120, 12)
        self.seen = {}

    def want(self, b, f, yes, no):
        """(bied-prijs JA of None, vraag-prijs JA of None). Wie al aan één kant zit, zoekt vooral de andere kant."""
        net = yes - no
        wide = b.ask - b.bid >= 0.0299
        eb, ea = (self.EDGE_PAIR if net < -EPS else self.EDGE), (self.EDGE_PAIR if net > EPS else self.EDGE)
        bid = min(down(f - eb), round(b.bid + (0.01 if wide else 0), 2))
        ask = max(up(f + ea), round(b.ask - (0.01 if wide else 0), 2))
        buy = net < self.SHARES - 0.5 and bid >= b.bid - 0.0101
        sell = -net < self.SHARES - 0.5 and ask <= b.ask + 0.0101
        return (bid if buy and 0 < bid < b.ask else None), (ask if sell and b.bid < ask < 1 else None)

    def step(self, m, b, f, jump, now):
        mk, left, gone = str(m.id), m.start_ts + m.window_s - now, now - m.start_ts
        ours = self.mk.active(self.a, mk)
        paid = self.a.pos.get(mk, {}).get("paid", 0.0)
        if self.seen.get(mk, (0.0, 0))[0] != paid: self.seen[mk] = (paid, now)      # net gevuld: even wachten, de koers loopt dan vaak door
        rest = paid > 0 and now - self.seen[mk][1] < self.REST
        good = (not rest and b is not None and b.ok and f is not None and 0.12 < f < 0.88 and jump < 0.05 and abs(f - b.mid) < 0.08
                and gone > 20 and left > (75 if m.window_s <= 300 else 150))
        if not good:
            for o in ours: self.mk.cancel(o)
            return
        yes, no = self.a.held(mk, "yes"), self.a.held(mk, "no")
        bid, ask = self.want(b, f, yes, no)
        full = self.a.pos.get(mk, {}).get("paid", 0.0) >= self.MAX_BUY * 0.9
        for side, px in (("bid", bid), ("ask", ask)):
            o = next((x for x in ours if x["side"] == side), None)
            if full and (side == "bid") == (yes >= no):
                px = None
            if o:
                worse = px is None or (px < o["price"] - EPS if side == "bid" else px > o["price"] + EPS)
                better = px is not None and abs(px - o["price"]) > EPS and not worse and now - o["made"] > 3
                if worse or better:
                    self.bucket.take(); self.mk.cancel(o, bad=worse)
                continue
            if px is None or any(x["mk"] == mk and x["side"] == side and x["acct"] is self.a and not x["dead"] and now < (x["end"] or now + 1) + 0.2 for x in self.mk.orders):
                continue
            cost = self.SHARES * (px if side == "bid" else 1 - px)
            if cost < 1 or cost > self.a.cash - self.mk.reserved(self.a) or not self.bucket.take():
                continue
            info = {"title": f"{m.asset} {m.window_s // 60}m", "cond": m.condition_id, "end": m.start_ts + m.window_s}
            self.spawn(self.mk.place(self.a, mk, info, side, px, self.SHARES, self.get_book))


# ── strategie 2 ────────────────────────────────────────────────────────────
class CompassStrategy:
    EDGE, EXIT, HOLD, USD, PER_ROUND, MIN_PX = 0.03, 0.02, 3.0, 5.0, 10.0, 0.05

    def __init__(self, acct, get_book, spawn):
        self.a, self.get_book, self.spawn, self.busy, self.wait = acct, get_book, spawn, set(), {}
        self.since = {}

    def steady(self, key, yes, now):
        """Pas handelen als het voordeel HOLD seconden achter elkaar blijft staan; een flits is meestal ruis."""
        if not yes: self.since.pop(key, None); return False
        return now - self.since.setdefault(key, now) >= self.HOLD

    def step(self, m, b, f, poly_mid, now):
        mk, left, gone = str(m.id), m.start_ts + m.window_s - now, now - m.start_ts
        if b is None or not b.ok or f is None or poly_mid is None or mk in self.busy or self.wait.get(mk, 0) > now or left < 8:
            self.since.pop((mk, "yes"), None); self.since.pop((mk, "no"), None)
            return
        for side, px, sz, bidpx, fs, ps in (("yes", b.ask, b.asks[0][1], b.bid, f, poly_mid), ("no", 1 - b.bid, b.bids[0][1], 1 - b.ask, 1 - f, 1 - poly_mid)):
            have = self.a.held(mk, side)
            if have > 0.01:
                if self.steady((mk, side), bidpx - fee(bidpx) >= fs + self.EXIT, now):      # nu meer waard dan wachten op de uitslag
                    return self._go(mk, m, side, bidpx - 0.005, shares=have)
                continue
            worth = min(fs, ps)                                       # beide maten moeten het goedkoop vinden
            if self.steady((mk, side), left > 75 and gone > 12 and self.MIN_PX - EPS <= px < 0.95 and worth - px - fee(px) >= self.EDGE and fs - px < 0.15 and px * sz >= self.USD
                    and self.a.pos.get(mk, {}).get("paid", 0) + self.USD <= self.PER_ROUND and self.a.cash > self.USD, now):
                return self._go(mk, m, side, min(px + 0.01, worth - fee(px) - 0.01), usd=self.USD)

    def _go(self, mk, m, side, limit, **kw):
        self.busy.add(mk)
        info = {"title": f"{m.asset} {m.window_s // 60}m", "cond": m.condition_id, "end": m.start_ts + m.window_s}

        async def run():
            try:
                ok = await take(self.a, mk, info, side, limit, get_book=self.get_book, **kw)
                self.wait[mk] = time.time() + (2.5 if ok else 3.0)    # bevestiging op de blockchain
            finally:
                self.busy.discard(mk)
        self.spawn(run())


class PriceyStrategy(CompassStrategy):
    """Strategie 5: precies strategie 2, maar alleen de dure kant (85 cent of meer). Getest 21 dec 2026: in 106 trades van
    strategie 2 won die kant 95% bij gemiddeld 89 cent betaald. Kan toeval zijn; daarom een eigen test met alleen nieuwe trades."""
    MIN_PX = 0.85


# ── strategie 3 ────────────────────────────────────────────────────────────
def same_outcome(a, b):
    a, b = a.strip().lower(), b.strip().lower()
    return a == b or (len(b) > 2 and (a.startswith(b + " ") or b.startswith(a + " ")))


class SlowStrategy:
    EDGE_MAKE, EDGE_TAKE, EXIT, USD, MAX_ORDERS, MAX_POS, PER_EVENT, DAYS = 0.015, 0.02, 0.01, 8.0, 14, 16, 2, 30

    def __init__(self, acct, maker, http, spawn):
        self.a, self.mk, self.http, self.spawn = acct, maker, http, spawn
        self.u, self.books, self.poly, self.hist, self.busy, self.stats = {}, {}, {}, {}, set(), {}

    @staticmethod
    def kickoff(g, event):
        """Begintijd van de wedstrijd. None = geen wedstrijd. 0 = wel een wedstrijd (datum in de naam), begintijd onbekend."""
        t = _ts(g.get("gameStartTime")) or next((_ts(e.get("startTime")) for e in g.get("events") or [] if e.get("startTime")), None)
        return t or (0 if re.search(r"-20\d\d-\d\d-\d\d", str(event)) else None)

    def quiet(self, mk, now):
        """Tijdens een wedstrijd springt de koers in seconden; dat is geen langzame markt."""
        k = self.u.get(mk, {}).get("kick"); return k is None or now < k - 600

    async def universe(self):
        """Alle open markten met een vaste Polymarket-koppeling, waarvan ook de uitkomsten dezelfde naam hebben."""
        found, cur = [], None
        for _ in range(90):
            r = await self.http.pred("/markets", first=100, status="OPEN", **({"after": cur} if cur else {}))
            found += [x for x in r["data"] if len(x.get("polymarketConditionIds") or []) == 1 and "UP_DOWN" not in str(x.get("marketVariant"))
                      and x["tradingStatus"] == "OPEN" and len(x["outcomes"]) == 2 and x["feeRateBps"] == 200]
            cur = r.get("cursor")
            if not cur or not r["data"]: break
            await asyncio.sleep(0.8)
        out, now = {}, time.time()
        for i in range(0, len(found), 50):
            part = {x["polymarketConditionIds"][0]: x for x in found[i:i + 50]}
            for g in await self.http.get(GAMMA + "/markets", [("limit", "100")] + [("condition_ids", c) for c in part]):
                x = part.get(g["conditionId"])
                try:
                    names, toks, end = json.loads(g["outcomes"]), json.loads(g["clobTokenIds"]), _ts(g.get("endDate"))
                    on = [o["name"] for o in sorted(x["outcomes"], key=lambda o: o["indexSet"])]
                    if not end or not now + 7200 < end < now + self.DAYS * 86400 or not (same_outcome(on[0], names[0]) and same_outcome(on[1], names[1])):
                        continue
                    out[str(x["id"])] = {"tok": toks[0], "title": x["question"][:70], "event": x["categorySlug"], "end": end, "kick": self.kickoff(g, x["categorySlug"]), "vol": float(g.get("volume24hr") or 0)}
                except (KeyError, ValueError, TypeError, AttributeError):
                    continue
            await asyncio.sleep(0.15)
        for mk in self.a.pos:
            if mk in self.u and mk not in out: out[mk] = self.u[mk]
        self.u = out
        logger.warning(f"langzame markten: {len(found)} gekoppeld, {len(out)} bruikbaar")

    async def refresh(self, ids):
        ids = [i for i in ids if i in self.u]
        for i in range(0, len(ids), 100):
            for b in (await self.http.pred("/markets/orderbooks", ids=",".join(ids[i:i + 100])))["data"]:
                self.books[str(b["marketId"])] = Book(b["bids"], b["asks"])
            if len(ids) > 100: await asyncio.sleep(0.4)
        toks = {self.u[i]["tok"]: i for i in ids}
        lst = list(toks)
        for i in range(0, len(lst), 250):
            for b in await self.http.post(CLOB + "/books", [{"token_id": t} for t in lst[i:i + 250]]):
                mk = toks.get(str(b.get("asset_id")))
                if mk:
                    p = Book([(x["price"], x["size"]) for x in b.get("bids", [])], [(x["price"], x["size"]) for x in b.get("asks", [])])
                    self.poly[mk] = p
                    if p.ok: self.hist.setdefault(mk, deque(maxlen=120)).append((p.ts, p.mid))

    async def fresh(self, mk):
        """Het orderboek op het moment dat de order aan de beurt is."""
        try:
            r = await self.http.pred(f"/markets/{mk}/orderbook"); d = r["data"]
            self.books[mk] = Book(d["bids"], d["asks"])
            return self.books[mk]
        except Exception:
            return None

    def look(self, mk, now):
        b, p = self.books.get(mk), self.poly.get(mk)
        if not b or not p or not b.ok or not p.ok or now - b.ts > 90 or now - p.ts > 90 or p.ask - p.bid > 0.0301:
            return None
        h = [x for t, x in self.hist.get(mk, ()) if now - t < 420]
        return b, p, (max(h) - min(h) if h else 1.0), len(h)

    def entry(self, b, p):
        """(soort, kant, prijs, voordeel). Direct kopen als het zó goedkoop is dat Polymarket er meer voor biedt; anders een limietorder."""
        f = p.mid
        best = max(((min(f, p.bid + 0.005) - b.ask - fee(b.ask), "yes", b.ask, b.asks[0][1]), (min(1 - f, 1 - p.ask + 0.005) - (1 - b.bid) - fee(1 - b.bid), "no", 1 - b.bid, b.bids[0][1])))
        if best[0] >= self.EDGE_TAKE and best[2] * best[3] >= self.USD and 0.04 < best[2] < 0.96:
            return "take", best[1], best[2], best[0]
        wide = b.ask - b.bid >= 0.0299
        bid, ask = round(b.bid + (0.01 if wide else 0), 2), round(b.ask - (0.01 if wide else 0), 2)
        opts = [(f - bid, "bid", bid)] if bid < b.ask - EPS else []
        if ask > b.bid + EPS: opts.append((ask - f, "ask", ask))
        if not opts: return None
        e, side, px = max(opts)
        return ("make", side, px, e) if e >= self.EDGE_MAKE else None

    def info(self, mk): x = self.u[mk]; return {"title": x["title"], "end": x["end"], "event": x["event"]}

    def step(self, now):
        mine = self.mk.active(self.a)
        for o in mine:                                                # bestaande orders nalopen
            v = self.look(o["mk"], now)
            f = v[1].mid if v else None
            if v is None: self.mk.cancel(o)
            elif not o["sell"]:
                e = f - o["price"] if o["side"] == "bid" else o["price"] - f
                if e < self.EDGE_MAKE - 0.005 or v[2] > 0.02 or not self.quiet(o["mk"], now): self.mk.cancel(o)
                elif now - o["made"] > 1800: self.mk.cancel(o, bad=False)
            elif abs((up(f + self.EXIT) if o["side"] == "ask" else down(f - self.EXIT)) - o["price"]) > 0.0101: self.mk.cancel(o, bad=False)
        for mk, p in list(self.a.pos.items()):                        # verkopen wat we hebben
            v = self.look(mk, now)
            if mk in self.busy or v is None: continue
            b, q, _, _ = v
            for side in ("yes", "no"):
                n = p[side]
                if n < 0.5: continue
                got, worth = (b.bid, q.mid) if side == "yes" else (1 - b.ask, 1 - q.mid)
                if got - fee(got) >= worth: self._take(mk, side, got - 0.005, shares=n); break
                if not any(o["sell"] for o in self.mk.active(self.a, mk)):
                    s, px = ("ask", max(up(q.mid + self.EXIT), round(b.bid + 0.01, 2))) if side == "yes" else ("bid", min(down(q.mid - self.EXIT), round(b.ask - 0.01, 2)))
                    if 0 < px < 1: self.spawn(self.mk.place(self.a, mk, self.info(mk), s, px, n, self.fresh, sell=True))
                break
        buys = [o for o in self.mk.active(self.a) if not o["sell"]]
        used = {}
        for mk in {o["mk"] for o in buys} | set(self.a.pos):
            e = (self.u.get(mk) or self.a.pos.get(mk, {})).get("event"); used[e] = used.get(e, 0) + 1
        opts = []
        for mk, x in self.u.items():
            if mk in self.a.pos or mk in self.busy or x["end"] - now < 5400 or not self.quiet(mk, now) or any(o["mk"] == mk for o in self.mk.orders if o["acct"] is self.a): continue
            v = self.look(mk, now)
            if v is None or v[2] > 0.015 or v[3] < 3 or not 0.06 < v[1].mid < 0.94: continue
            e = self.entry(v[0], v[1])
            if e and (e[0] == "take" or x["vol"] >= 500): opts.append((e[0] == "take", e[3] * math.log10(10 + x["vol"]), mk, e))
        self.stats = {"bekeken": len(self.u), "kansen": len(opts)}
        for _, _, mk, (kind, side, px, e) in sorted(opts, reverse=True):
            ev = self.u[mk]["event"]
            if used.get(ev, 0) >= self.PER_EVENT or len(self.a.pos) >= self.MAX_POS or self.a.cash - self.mk.reserved(self.a) < self.USD: continue
            if kind == "take": self._take(mk, side, px + 0.001, usd=self.USD)
            elif len(buys) < self.MAX_ORDERS:
                buys.append(1); self.spawn(self.mk.place(self.a, mk, self.info(mk), side, px, self.USD / (px if side == "bid" else 1 - px), self.fresh))
            else: continue
            used[ev] = used.get(ev, 0) + 1

    def _take(self, mk, side, limit, **kw):
        self.busy.add(mk)
        for o in self.mk.active(self.a, mk): self.mk.cancel(o, bad=False)

        async def run():
            try:
                await take(self.a, mk, self.info(mk) if mk in self.u else {}, side, limit, get_book=self.fresh, **kw)
                await asyncio.sleep(60 if self.a.n["misses"] else 5)
            finally:
                self.busy.discard(mk)
        self.spawn(run())

    async def results(self):
        for mk, p in list(self.a.pos.items()):
            if p["yes"] < 0.02 and p["no"] < 0.02 and not any(o["mk"] == mk and not o["sell"] for o in self.mk.orders):
                self.a.close(mk, "verkocht"); continue
            if time.time() < p["end"] - 3600 and time.time() - p.get("chk", 0) < 3600 or time.time() - p.get("chk", 0) < 240: continue
            p["chk"] = time.time()
            d = (await self.http.pred(f"/markets/{mk}"))["data"]
            st = {o["indexSet"]: str(o.get("status") or "").upper() for o in d["outcomes"]}
            if "WON" in st.values(): self.a.close(mk, "uitslag", 1.0 if st.get(1) == "WON" else 0.0)
            elif str(d.get("status")).upper() == "RESOLVED" and d.get("resolution"): 
                i = (d["resolution"] or {}).get("indexSet"); self.a.close(mk, "uitslag", 1.0 if i == 1 else 0.0 if i == 2 else 0.5)


# ── strategie 4 ────────────────────────────────────────────────────────────
def fee_pm(p): return 0.05 * p * (1 - p)                              # Polymarket crypto, directe koop (feeSchedule 20 dec 2026)
def per_share(p, f): return p / (1 - f(p) / p)                        # kosten gaan van de aandelen af: prijs per aandeel dat je overhoudt


class PairStrategy:
    """Up op het ene platform + Down op het andere. Eén van de twee betaalt $1 uit, BEHALVE als de platforms een andere uitslag geven.
    Gemeten over 4.500 rondes: dat gebeurt bij 12,6% (5 min) en 6,6% (15 min). predict.fun rekent met één moment van BTC/USDT,
    Polymarket met een gemiddelde over 60 s van BTC/USD. Welke kant op het misgaat hangt af van de startprijzen: ligt de lat voor
    'onze' Up lager dan die voor 'onze' Down, dan verliezen zelden beide (1,4%) en winnen vaker beide. Daarom alleen dan kopen.
    In de positie: yes = aandelen op predict.fun, no = aandelen op Polymarket.
    22 dec 2026 (keuze eigenaar): 15 aandelen per kant, zoveel paren per ronde als er kansen zijn, maar per platform nooit meer
    dan $100 tegelijk in open posities (alle rondes samen, ook als het potje door winst groter is)."""
    N, EDGE, MAX_EDGE, GAP, GAP_EST, CAP, PAUSE = 15.0, 0.02, 0.20, 1.0, 2.0, 100.0, 20.0
    ROUND_PCT = None                                                  # hoogstens dit deel van het saldo in één ronde; None = geen grens
    MIN_LEFT = 60.0                                                   # daarna geen nieuwe koop meer in deze ronde
    POLY_S, RETRY_S = 0.6, 10.0                                       # zo lang duurt de tweede koop; zo lang blijven we proberen

    def __init__(self, acct, http, get_book, get_poly, spawn):
        self.a, self.http, self.get_book, self.get_poly, self.spawn = acct, http, get_book, get_poly, spawn
        self.base, self.busy, self.wait, self.chk, self.res = {}, set(), {}, {}, {}
        for k in ("pf", "pm"): acct.n.setdefault(k, START / 2)        # twee losse potjes, zoals in het echt
        acct.n.setdefault("moves", 0)

    async def learn(self):
        """Vaste afwijking tussen de twee koersen (USD/USDT): mediaan van de startprijzen van de laatste 24 rondes."""
        for a in ("btc", "eth", "bnb"):
            mine = {}
            for c in (await self.http.pred(f"/series/{a}-updown-5m/rounds", status="ENDED", first=36))["data"]:
                for m in c["markets"]:
                    v = (m.get("variantData") or {}).get("startPrice")
                    if v: mine[m["categorySlug"]] = float(v)
            rel, slugs = {}, list(mine)
            for i in range(0, len(slugs), 18):
                for e in await self.http.get(GAMMA + "/events", [("limit", "20")] + [("slug", x) for x in slugs[i:i + 18]]):
                    v = (e.get("eventMetadata") or {}).get("priceToBeat")
                    if v: rel[e["slug"]] = float(v) / mine[e["slug"]] - 1
            last = [rel[k] for k in sorted(rel, key=lambda k: int(k.rsplit("-", 1)[1]))][-24:]
            if len(last) >= 12: self.base[a.upper()] = (median(last), time.time())

    def gap(self, m, q, now):
        """Hoeveel de lat op Polymarket hoger ligt dan op predict.fun, in honderdsten van een procent. None = onbekend."""
        b = self.base.get(m.asset)
        if not b or now - b[1] > 1800 or m.ref_kind != "chainlink" or not m.ref_price or not q.ref_price: return None
        g = (q.ref_price / m.ref_price - 1 - b[0]) * 1e4
        return g if abs(g) < 30 and abs(g) >= (self.GAP if q.ref_kind == "chainlink" else self.GAP_EST) else None

    @staticmethod
    def cost(levels, n, limit=1.0):
        """Wat n aandelen (na kosten) op predict.fun kosten; None als het er niet ligt."""
        left = n; cash = 0.0
        for p, s in levels:
            if p > limit + EPS: break
            net = s * (1 - fee(p) / p); x = min(net, left); cash += x * per_share(p, fee); left -= x
            if left <= EPS: return cash
        return None

    def pm_fee(self, slug): return fee_pm

    def poly(self, slug, up):
        q = self.get_poly(slug); fee_pm = self.pm_fee(slug)
        if q is None: return None
        p, s = (q.yes_price, q.yes_ask_size) if up else (q.no_price, q.no_ask_size)
        return per_share(p, fee_pm) if p and 0.02 < p < 0.98 and (s or 0) * (1 - fee_pm(p) / p) >= self.N else None

    def balance(self):
        """Saldo waarin open rondes nog op nul winst staan: start + alles wat al is afgerekend."""
        return self.a.cash - sum(p["flow"] for p in self.a.pos.values())

    def open_usd(self):
        """Wat er nu per platform vastzit: open posities plus koopopdrachten die nog onderweg zijn."""
        pf = sum(p.get("pfc", p["paid"] / 2) for p in self.a.pos.values()) + sum(x[0] for x in self.res.values())
        pm = sum(p.get("pmc", p["paid"] / 2) for p in self.a.pos.values()) + sum(x[1] for x in self.res.values())
        return pf, pm

    @staticmethod
    def levels(b, up): return b.asks if up else [(1 - p, s) for p, s in b.bids]

    def step(self, slug, m, q, b, now):
        left = m.start_ts + m.window_s - now
        if b is None or not b.ok or q is None or slug in self.busy or self.wait.get(slug, 0) > now or left < self.MIN_LEFT or now - m.start_ts < 5: return
        g = self.gap(m, q, now)
        if g is None: return
        up = g > 0                                                    # lat op Polymarket hoger: Up op predict.fun, Down op Polymarket
        have = self.a.pos.get(slug)
        if have and (have["up"] != up or have.get("stop")): return        # nooit beide kanten tegelijk; na een mislukte koop klaar

        lv = self.levels(b, up); c1, c2 = self.cost(lv, self.N), self.poly(slug, not up)
        if c1 is None or c2 is None or not 0.02 < lv[0][0] < 0.98: return
        edge = 1 - c1 / self.N - c2
        if not self.EDGE <= edge <= self.MAX_EDGE or self.a.n["pf"] < c1 + 1 or self.a.n["pm"] < c2 * self.N + 1: return
        pf, pm = self.open_usd()
        if pf + c1 > self.CAP or pm + c2 * self.N > self.CAP: return
        if self.ROUND_PCT is not None:
            used = have.get("pfc", 0.0) + have.get("pmc", 0.0) if have else 0.0
            if used + c1 + c2 * self.N > self.ROUND_PCT * self.balance() + EPS: return
        self.busy.add(slug); self.res[slug] = (c1, c2 * self.N); self.spawn(self.buy(slug, m, up, edge, g, c2))

    async def buy(self, slug, m, up, edge, g, c2):
        a, mk, word = self.a, str(m.id), ("Up", "Down") if up else ("Down", "Up")
        try:
            a.n["orders"] += 1
            await asyncio.sleep(MATCH_S + LAG_S + random.uniform(-0.02, 0.05))
            b = await self.get_book(mk)
            c1 = self.cost(self.levels(b, up), self.N) if b and b.ok else None
            if c1 is None or 1 - c1 / self.N - c2 < self.EDGE / 2:                       # limiet: anders gaat de order niet door
                a.n["misses"] += 1; a.save(); return
            info = {"title": f"{m.asset} {m.window_s // 60}m", "cond": m.condition_id, "end": m.start_ts + m.window_s, "up": up, "pairs": 0, "pfc": 0.0, "pmc": 0.0,
                    "x": {"gap": round(g, 2), "edge": round(edge, 4), "left": round(m.start_ts + m.window_s - time.time())}}
            a.n["pf"] -= c1; a.fill(slug, info, "yes", self.N, -c1, f"predict {word[0]} {c1 / self.N:.3f}"); a.pos[slug]["pfc"] = a.pos[slug].get("pfc", 0.0) + c1
            t0 = time.time()
            while time.time() - t0 < self.RETRY_S:                                       # tweede been: zolang het samen niet boven $1 komt
                await asyncio.sleep(self.POLY_S)
                p = self.poly(slug, not up)
                if p is not None and c1 / self.N + p <= 1.0 and a.n["pm"] >= p * self.N:
                    a.n["pm"] -= p * self.N; a.pos[slug]["pairs"] += 1; a.pos[slug]["pmc"] = a.pos[slug].get("pmc", 0.0) + p * self.N
                    a.fill(slug, {}, "no", self.N, -p * self.N, f"polymarket {word[1]} {p:.3f}"); return
            a.n["misses"] += 1
            b = await self.get_book(mk)                                                  # mislukt: eerste been meteen terugverkopen
            lv, n, cash = ([(1 - p, s) for p, s in b.asks] if not up else b.bids) if b else [], self.N, 0.0
            for p, s in lv:
                x = min(s, n); cash += x * (p - fee(p)); n -= x
                if n <= EPS: break
            if cash:
                a.n["pf"] += cash; a.pos[slug]["pfc"] = max(0.0, a.pos[slug].get("pfc", 0.0) - cash)
                a.fill(slug, {}, "yes", -(self.N - n), cash, f"tweede koop mislukt, terug {cash / (self.N - n):.3f}")
            a.pos[slug]["stop"] = True; a.save()                                         # deze ronde niet nog eens
        finally:
            self.wait[slug] = time.time() + self.PAUSE; self.busy.discard(slug); self.res.pop(slug, None)

    async def results(self, pay):
        now = time.time()
        for slug, p in list(self.a.pos.items()):
            if now < p["end"] + 12 or now - self.chk.get(slug, 0) < 6 or slug in self.busy: continue
            self.chk[slug] = now; hit = await pay(p["cond"])
            if not hit: continue
            e = await self.http.get(GAMMA + "/events", [("slug", slug)])
            mk = e[0]["markets"][0] if e else {}
            o = json.loads(mk["outcomePrices"]) if mk.get("closed") and mk.get("outcomePrices") else None
            if not o or float(o[0]) not in (0.0, 0.5, 1.0): continue
            y, z = hit[0] / hit[2], float(o[0])
            g1, g2 = p["yes"] * (y if p["up"] else 1 - y), p["no"] * (1 - z if p["up"] else z)
            self.a.n["pf"] += g1; self.a.n["pm"] += g2; p["x"]["uit"] = [y, z]
            same = min(p["yes"], p["no"]) < EPS or y == z
            self.a.close(slug, "uitslag" if same else "beide gewonnen" if g1 + g2 > 1 else "beide verloren", got=g1 + g2)
        self.rebalance()
        for d in (self.wait, self.chk):
            for k in [k for k, t in d.items() if now - t > 3600]: d.pop(k)

    def rebalance(self):
        """Geld weer gelijk verdelen (in het echt: overmaken) zodra niets openstaat en één potje onder de $100-grens zit."""
        n = self.a.n
        if not self.a.pos and not self.busy and min(n["pf"], n["pm"]) < min(self.CAP, self.a.cash / 2) - 1:
            n["pf"] = n["pm"] = self.a.cash / 2; n["moves"] += 1; self.a.save()


class PairStrategyB(PairStrategy):
    """4B (22 dec 2026): als strategie 4, met drie verschillen: het echte Polymarket-tarief (sinds 20 nov 2026: 0,05 alleen voor
    BTC 5m/15m, andere munten 0,01), kopen vanaf 1 cent voordeel, en geen nieuwe koop in de laatste 90 s.
    De grens van 15% van het saldo per ronde stond alleen op 22 dec 2026 van 15:01 tot ongeveer 15:30 aan; op verzoek van de
    eigenaar weer uit in de test. Voor de live versie is 15% wel afgesproken (ROUND_PCT = 0.15)."""
    EDGE, MIN_LEFT = 0.01, 90.0

    @staticmethod
    def fee_alt(p): return 0.01 * p * (1 - p)

    def pm_fee(self, slug): return fee_pm if slug.startswith("btc-") else self.fee_alt


# ── strategie 6 ────────────────────────────────────────────────────────────
class TrendStrategy:
    """Regels van github.com/prajwolp2/kalshi-bot (v0.4.2, 23 nov 2026), zelf nagebouwd en ongewijzigd overgenomen voor Polymarket.
    Kans op Up = toevalsbeweging vanaf de koers van nu tot het gemiddelde over de laatste 60 s. Kopen als dat na kosten minstens
    2 cent meer waard is dan de prijs, de laatste 1, 3 en 5 minuten dezelfde kant op gingen, en het afgelopen uur niet al meer dan
    0,30% die kant op ging. Het signaal moet 4 s blijven staan. Eén koop per ronde, daarna wachten op de uitslag.
    Nagerekend op 1.582 rondes BTC 15m (27 okt t/m 12 nov 2026): +3,0 cent per aandeel over 641 trades. BTC 5m gaf verlies.
    Alleen BTC telt mee; ETH, SOL en XRP draaien als losse meting met een eigen potje."""
    SHARES, EDGE, Z, HOUR, HOLD, LOOK, SLIP = 5.0, 0.02, 1.0, 0.003, 4.0, 2.0, 0.01
    MIN_LEFT, LOW, HIGH, SPREAD, VOL, POLY_S = 90.0, 0.10, 0.90, 0.02, 1.05, 0.6

    def __init__(self, acct, asset, http, hub, klines, get_poly, rate, spawn):
        self.a, self.asset, self.http, self.hub, self.klines, self.get_poly, self.rate, self.spawn = acct, asset, http, hub, klines, get_poly, rate, spawn
        self.since, self.look, self.busy, self.chk, self.done = {}, {}, set(), {}, set()

    @classmethod
    def signal(cls, spot, ref, sigma, m1, m3, m5, hour, left, bid, ask, rate):
        """(kant, voordeel, prijs, kans) of None. bid/ask zijn die van Up; Down kost 1 - bid."""
        if left < cls.MIN_LEFT or not 0 < bid < ask < 1 or not cls.LOW <= (bid + ask) / 2 <= cls.HIGH or ask - bid > cls.SPREAD + EPS or not sigma > 0: return None
        p, z = ND.cdf(math.log(spot / ref) / (sigma * cls.VOL * math.sqrt(left - 40))), m3 / (sigma * math.sqrt(180))
        for side, g, pp, px in (("yes", 1, p, ask), ("no", -1, 1 - p, 1 - bid)):
            if g * z < cls.Z or g * m1 <= 0 or g * m5 <= 0 or g * hour > cls.HOUR: continue
            e = pp - px - rate * px * (1 - px)
            if e >= cls.EDGE - EPS: return side, e, px, pp
        return None

    def moves(self, now):
        """(sigma per seconde, beweging over 1, 3 en 5 minuten, en over een uur); None als de gegevens niet vers of niet compleet zijn."""
        raw, (kl, kt) = self.hub.raw.get(self.asset), self.klines(self.asset)
        if not raw or now - raw[-1][0] > 3 or not kl or len(kl) < 62 or now - kt > 90 or len(self.hub.fresh(self.asset, now)) < 2: return None
        want, out = [60.0, 180.0, 300.0], []
        for t, v in reversed(raw):                                    # laatste prijs op of net voor elk moment
            while want and t <= now - want[0]:
                if now - want[0] - t > 20: return None
                out.append(math.log(raw[-1][1] / v)); want.pop(0)
            if not want: break
        if want: return None
        c = [float(k[4]) for k in kl[-62:-1]]                         # 61 afgeronde minuten = 60 stappen
        rets = [math.log(b / a) for a, b in zip(c, c[1:])]; m = sum(rets) / len(rets)
        return (math.sqrt(sum((x - m) ** 2 for x in rets) / (len(rets) - 1) / 60), *out, math.log(float(kl[-1][4]) / c[0]))

    def step(self, q, now):
        slug, left = q.slug, q.start_ts + q.window_s - now
        if slug in self.busy or slug in self.done or slug in self.a.pos or left < self.MIN_LEFT or now - self.look.get(slug, 0) < self.LOOK: return
        self.look[slug] = now
        mv = self.moves(now) if q.ref_price and q.spot and q.ref_kind in ("chainlink", "berekend") else None
        sg = self.signal(q.spot, q.ref_price, *mv, left, q.yes_bid or 0, q.yes_price, self.rate(q)) if mv else None
        if sg is None: self.since.pop(slug, None); return
        old = self.since.get(slug)
        if not old or old[0] != sg[0]: self.since[slug] = (sg[0], now); return
        if now - old[1] < self.HOLD - 0.05: return
        self.since.pop(slug)
        if self.a.cash < self.SHARES: return
        self.busy.add(slug)
        self.spawn(self.buy(q, sg, {"p": round(sg[3], 4), "edge": round(sg[1], 4), "left": round(left), "z": round(mv[2] / (mv[0] * math.sqrt(180)), 2), "hour": round(mv[4], 5), "ref": q.ref_kind}))

    async def buy(self, q, sg, x):
        """Koop voor hoogstens 1 cent meer dan gezien, alles of niets. Kosten gaan van de aandelen af, dus iets meer kopen."""
        a, (side, _, seen, _), rate = self.a, sg, self.rate(q)
        f = lambda p: rate * p * (1 - p)
        try:
            a.n["orders"] += 1
            await asyncio.sleep(self.POLY_S)
            n = self.get_poly(q.slug)
            px, size = (None, 0) if n is None else (n.yes_price, n.yes_ask_size) if side == "yes" else (n.no_price, n.no_ask_size)
            if not px or not 0 < px <= seen + self.SLIP + EPS or (size or 0) * (1 - f(px) / px) < self.SHARES:
                a.n["misses"] += 1; a.save(); return
            info = {"title": f"{q.asset} {q.window_s // 60}m", "cond": q.condition_id, "end": q.start_ts + q.window_s, "x": {**x, "seen": round(seen, 3), "px": px}}
            a.fill(q.slug, info, side, self.SHARES, -self.SHARES * per_share(px, f), f"koop {'Up' if side == 'yes' else 'Down'} {px:.3f}")
            self.done.add(q.slug)                                     # één koop per ronde
        finally:
            self.busy.discard(q.slug)

    async def results(self):
        now = time.time()
        for slug, p in list(self.a.pos.items()):
            if now < p["end"] + 12 or now - self.chk.get(slug, 0) < 8: continue
            self.chk[slug] = now
            e = await self.http.get(GAMMA + "/events", [("slug", slug)])
            mk = e[0]["markets"][0] if e else {}
            o = json.loads(mk["outcomePrices"]) if mk.get("closed") and mk.get("outcomePrices") else None
            if o and float(o[0]) in (0.0, 0.5, 1.0): self.a.close(slug, "uitslag", float(o[0]))
        for d in (self.look, self.chk, self.since):
            for k in [k for k in d if int(k.rsplit("-", 1)[1]) < now - 7200]: d.pop(k)
        self.done = {k for k in self.done if int(k.rsplit("-", 1)[1]) > now - 7200}


def _ts(s):
    from datetime import datetime
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() if s else None


class Http:
    def __init__(self, key): self.key, self.s, self.calls = key, None, deque(maxlen=400)
    async def _do(self, method, url, **kw):
        if self.s is None: self.s = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20), headers={"user-agent": "Mozilla/5.0"})
        for i in range(3):
            async with self.s.request(method, url, **kw) as r:
                if r.status == 429: await asyncio.sleep(5 * (i + 1)); continue
                r.raise_for_status(); return await r.json()
        raise RuntimeError("429")
    async def pred(self, path, **q):
        self.calls.append(time.time())
        return await self._do("GET", API + path, params={k: str(v) for k, v in q.items()}, headers={"x-api-key": self.key})
    async def get(self, url, params): return await self._do("GET", url, params=params)
    async def post(self, url, body): return await self._do("POST", url, json=body)


async def main():
    from config import Config
    from eth_account import Account as Key
    from predict_sdk import ChainId, OrderBuilder
    from bot.pf_live import Chain
    from bot.pfvenue import PfUpDownFeed
    from bot.updown import FEE_RATES, UpDownFeed
    from lab import Payouts

    OUT.mkdir(parents=True, exist_ok=True)
    logger.remove(); logger.add(str(OUT / "nieuw.log"), level="WARNING", rotation="5 MB", retention=2)
    cfg = Config(bot_mode="paper", fast_journal=False)
    key = Key.create()                                                # weggooisleutel, alleen om uitslagen te lezen
    chain = Chain(await asyncio.to_thread(OrderBuilder.make, ChainId.BNB_MAINNET, key), key.address, key.address)
    pay, http = Payouts(chain.payout), Http(cfg.predict_api_key)
    pf, pm, maker, fair = PfUpDownFeed(cfg), polymarket_feed(UpDownFeed)(cfg.model_copy(update={"fast_assets": "BTC,ETH,BNB,SOL,XRP"})), Maker(), Fair()
    a1 = Account("1", "Zelf een prijs neerzetten", "Zet orders klaar op BTC, ETH en BNB en wacht tot iemand ze neemt. Betaalt geen kosten.", OUT)
    a2 = Account("2", "Polymarket als kompas", "Koopt alleen als predict.fun na kosten duidelijk goedkoper is dan Polymarket.", OUT)
    a3 = Account("3", "Langzame markten", "Sport, politiek en nieuws: koopt goedkoper in dan op Polymarket en verkoopt weer.", OUT)
    a4 = Account("4", "Twee platforms tegelijk", "Koopt Up op het ene en Down op het andere platform als dat samen minder dan $1 kost en de startprijzen gunstig liggen.", OUT)
    a4b = Account("4B", "Twee platforms, verbeterd", "Als strategie 4, maar met de juiste kosten per munt, vanaf 1 cent voordeel, en geen koop meer in de laatste 90 seconden.", OUT)
    a4l = Account("4L", "Strategie 4, zoals live", "Dezelfde regels als strategie 4, maar uitgevoerd door het live-programma: met de echte wachttijden en zonder kopen onder $1. Later begonnen dan 4.", OUT)
    a5 = Account("5", "Alleen de dure kant", "Als strategie 2, maar koopt alleen een kant die 85 cent of meer kost: vaak een kleine winst, soms een groter verlies.", OUT)
    a6 = Account("6", "Bitcoin 15 min: met de koers mee", "Alleen Bitcoin 15 minuten op Polymarket. Koopt 5 aandelen als de koers al die kant op gaat en de prijs na kosten toch minstens 2 cent te laag is.", OUT)
    a6x = {k: Account("6" + k, k, "", OUT) for k in ("ETH", "SOL", "XRP")}                  # meting, telt niet mee
    poly_now = {}
    tasks, live, polymid = set(), {}, {}

    def spawn(c):
        t = asyncio.create_task(c); tasks.add(t)
        def end(t):
            tasks.discard(t)
            if not t.cancelled() and t.exception(): logger.error(f"{type(t.exception()).__name__}: {t.exception()}")
        t.add_done_callback(end)

    def ub(mk):
        m = live.get(mk); o = pf.orderbook(m, Side.YES) if m else None
        return Book(o["bids"], o["asks"], o["ts"]) if o and time.time() < m.start_ts + m.window_s else None
    async def ubook(mk): return ub(mk)
    s1, s2, s3 = QuoteStrategy(a1, maker, ubook, spawn), CompassStrategy(a2, ubook, spawn), SlowStrategy(a3, maker, http, spawn)
    s5 = PriceyStrategy(a5, ubook, spawn)
    s4 = PairStrategy(a4, http, ubook, lambda slug: poly_now.get(slug), spawn)
    s4b = PairStrategyB(a4b, http, ubook, lambda slug: poly_now.get(slug), spawn); s4b.base = s4.base     # zelfde gemeten afwijking
    sys.modules.setdefault("nieuw", sys.modules[__name__])             # pair_live erft van precies deze klassen
    from pair_live import DryPair, DryPf, DryPm, Ledger
    led = Ledger(OUT / "s4L-pf.db")
    s4l = DryPair(a4l, http, ubook, lambda slug: poly_now.get(slug), spawn, DryPf(led, ubook, 0.0),
                  DryPm(OUT / "s4L-pm.db", lambda slug: poly_now.get(slug), lambda slug: FEE_RATES.get(getattr(poly_now.get(slug), "id", None), 0.05), 0.0), led, OUT / "STOP-4L")
    s4l.base = s4.base
    s6 = {k: TrendStrategy(a, k, http, pm._hub, lambda x: (pm._klines.get(x), pm._kl_ts.get(x, 0)), lambda slug: poly_now.get(slug), lambda q: FEE_RATES.get(q.id, 0.05), spawn)
          for k, a in {"BTC": a6, **a6x}.items()}

    async def forever(fn, every):
        while True:
            try: await fn()
            except asyncio.CancelledError: raise
            except Exception as ex: logger.warning(f"{fn.__name__}: {type(ex).__name__}: {str(ex)[:120]}")
            await asyncio.sleep(every)

    seen, since = {}, [int(time.time() * 1000) - 5000]
    async def trades():
        cur, top = None, since[0]
        for _ in range(5):
            r = await http.pred("/orders/matches", first=150, executedAfter=since[0] - 6000, **({"after": cur} if cur else {}))
            for m in r["data"]:
                k = (m["transactionHash"], m["taker"]["hash"], m["amountFilled"], m["priceExecuted"])
                if k in seen: continue
                ex = _ts(m["executedAt"]); seen[k] = ex; top = max(top, int(ex * 1000))
                for t in norm_trade(m): maker.on_trade(*t, ex)
            cur = r.get("cursor")
            if not cur or len(r["data"]) < 150: break
        since[0] = top
        for k in [k for k, t in seen.items() if t < time.time() - 120]: seen.pop(k)
        maker.sweep()

    async def settle():
        for a in (a1, a2, a5):
            for mk, p in list(a.pos.items()):
                if time.time() > p["end"] + 12:
                    hit = await pay(p["cond"])
                    if hit: a.close(mk, "uitslag", hit[0] / hit[2])
        await s4.results(pay)
        await s4b.results(pay)
        await s4l.results(pay)
        await s3.results()
        for s in s6.values(): await s.results()
        for mk in [k for k, m in live.items() if time.time() > m.start_ts + m.window_s + 900]: live.pop(mk)
        fair.prune(time.time())

    async def slow_all(): await s3.refresh(list(s3.u)); s3.step(time.time())
    async def slow_mine():
        ids = {o["mk"] for o in maker.orders if o["acct"] is a3} | set(a3.pos)
        if ids: await s3.refresh(sorted(ids)); s3.step(time.time())
    async def universe(): await s3.universe()
    async def learn(): await s4.learn()

    started = OUT / "started"
    if not started.exists(): started.write_text(str(time.time()))
    probe = {}
    async def report():
        bk = lambda mk: ub(mk) or s3.books.get(mk)
        doc = {"t": time.time(), "started": float(started.read_text()), "rows": [a.summary(bk) for a in (a1, a2, a3, a4, a4l, a4b, a5, a6)],
               "side6": [{"k": k, "n": len(a.rows), "wins": sum(r["pnl"] > 0 for r in a.rows), "pnl": round(sum(r["pnl"] for r in a.rows), 2)} for k, a in a6x.items()],
               "rpm": sum(time.time() - t < 60 for t in http.calls), "markets": len(live), "slow": s3.stats}
        t = OUT / "nieuw.json.tmp"; t.write_text(json.dumps(doc)); t.replace(OUT / "nieuw.json")

    first = await pf.snapshot(); poly_now.update({m.slug: m for m in await pm.snapshot()}); live.update({str(m.id): m for m in first})
    await s4l.start(first)
    for fn, ev in ((trades, 4), (settle, 3), (universe, 3600), (slow_all, 60), (learn, 300), (slow_mine, 10), (report, 15)): spawn(forever(fn, ev))
    try:
        while True:
            await pf.wait_update(0.25); t0 = time.monotonic(); now = time.time()
            A = {m.slug.removeprefix("pf-"): m for m in await pf.snapshot()}
            B = {m.slug: m for m in await pm.snapshot()}
            poly_now.clear(); poly_now.update(B)
            for slug, m in A.items():
                if not pf._poly.up_is_yes.get(str(m.id), True): continue
                live[str(m.id)] = m; q = B.get(slug); b = ub(str(m.id))
                f = fair.update(slug, m.p_model_yes, q.p_model_yes, q.yes_bid, q.yes_price, now, q.ref_kind) if q and m.ref_kind == "chainlink" and q.ref_kind in ("chainlink", "berekend") else None
                mid = (q.yes_bid + q.yes_price) / 2 if f is not None else None
                try:
                    s1.step(m, b, f, fair.jump(slug, now) if f is not None else 1.0, now); s2.step(m, b, f, mid, now); s5.step(m, b, f, mid, now); s4.step(slug, m, q, b, now); s4b.step(slug, m, q, b, now)
                except Exception as ex: logger.exception(f"stap: {ex}")
                try: s4l.step(slug, m, q, b, now)
                except Exception as ex: logger.exception(f"stap 4L: {ex}")
                if f is not None and b and b.ok and now - probe.get(slug, 0) > 10:
                    probe[slug] = now
                    with open(OUT / "meting.jsonl", "a") as fh:
                        fh.write(json.dumps([round(now, 1), slug, m.condition_id, round(m.start_ts + m.window_s - now), round(f, 4), b.bid, b.ask, q.yes_bid, q.yes_price, round(m.p_model_yes, 4), round(q.p_model_yes, 4)]) + "\n")
            for slug, q in B.items():
                if q.window_s == 900 and q.asset in s6:
                    try: s6[q.asset].step(q, now)
                    except Exception as ex: logger.exception(f"stap 6: {ex}")
            if len(probe) > 400: probe.clear()
            await asyncio.sleep(max(0.0, 0.06 - (time.monotonic() - t0)))
    finally:
        for t in list(tasks): t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for a in (a1, a2, a3, a4, a4l, a4b, a5, a6, *a6x.values()): a.save()
        await pf.close(); await pm.close()
        if http.s: await http.s.close()


if __name__ == "__main__":
    try: asyncio.run(main())
    except KeyboardInterrupt: sys.exit(0)
