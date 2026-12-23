"""Vooraf-bot: koopt rondes op predict.fun die nog moeten beginnen.

Per ronde: één kant direct kopen, de andere kant met een wachtende limietorder. Worden beide gevuld, dan ligt de winst vast. Wordt de
limiet niet gevuld, dan bepaalt de instelling wat er gebeurt: wachten tot het einde, of opgeven en de eerste kant verkopen.

Werkt met nepgeld en met echt geld; het beslissen is in beide gevallen dezelfde code. Eerst opschrijven, dan versturen: na een storing of
herstart wordt elke order aan zijn eigen nummer teruggezocht en nooit dubbel geplaatst. Dit bestand weet niets van Telegram."""
from __future__ import annotations

import asyncio
import json
import time
from dataclasses import asdict, dataclass, fields
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from loguru import logger

import nieuw as N
from bot import updown as U
from bot.models import Market, Side
from bot.pfvenue import Bucket as _Bucket
from bot.pfvenue import PfUpDownFeed, _is_fresh_book_timestamp
from pair_live import EMPTY, FILLED, SENT, WEI, Leg, Ledger, PfLeg

REST = "REST"                                                         # limietorder staat in het boek
TZ = ZoneInfo("Europe/Amsterdam")
COINS, TFS = ("BTC", "ETH", "BNB"), ("5m", "15m")
STOP_BUY_S = 6                                                        # zo kort voor de start beginnen we niet meer


# ── instellingen ───────────────────────────────────────────────────────────
@dataclass(frozen=True)
class Settings:
    coins: tuple = ("BTC",)
    tfs: tuple = ("5m",)
    ahead: int = 2                                                    # hoeveel komende rondes
    shares: int = 15                                                  # per kant
    first: str = "goedkoopste"                                        # goedkoopste | up | down
    max_first: int = 50                                               # hoogste prijs directe koop, in centen
    limit: int = 48                                                   # prijs van de wachtende order, in centen
    wait: int = -1                                                    # opgeven: -1 nooit, 0 bij de start, anders zoveel seconden na de start
    stop: int = 0                                                     # opgeven als de eerste kant zoveel cent zakt; 0 = uit
    cap: int = 60                                                     # hoogste bedrag dat tegelijk vastzit
    day_loss: int = 20                                                # stoppen bij dit verlies op één dag; 0 = uit
    notify: str = "alles"                                             # alles | belangrijk

    RANGE = {"ahead": (1, 5), "shares": (3, 500), "max_first": (5, 95), "limit": (5, 95), "stop": (0, 60), "cap": (5, 5000), "day_loss": (0, 5000)}
    WAITS = (-1, 0, 60, 120, 180, 300, 600)

    def need(self):
        """Hoogste inleg voor één ronde."""
        return self.shares * (N.per_share(self.max_first / 100, N.fee) + self.limit / 100)

    def pair(self):
        """Wat één paar hoogstens kost, met kosten."""
        return N.per_share(self.max_first / 100, N.fee) + self.limit / 100

    def markets(self): return len(self.coins) * len(self.tfs)

    def problem(self):
        """Uitleg waarom deze instellingen niet kunnen, of ''."""
        for k, (a, b) in self.RANGE.items():
            v = getattr(self, k)
            if type(v) is not int or not a <= v <= b: return f"Kies een getal van {a} tot en met {b}."
        if not self.coins or not set(self.coins) <= set(COINS): return "Kies minstens één munt."
        if not self.tfs or not set(self.tfs) <= set(TFS): return "Kies minstens één soort ronde."
        if self.first not in ("goedkoopste", "up", "down") or self.wait not in self.WAITS or self.notify not in ("alles", "belangrijk"): return "Onbekende keuze."
        if self.pair() >= 1: return (f"Met {self.max_first}¢ direct en {self.limit}¢ als limiet kost een paar ${self.pair():.3f} inclusief kosten. "
                                     "Je krijgt er altijd maar $1 voor terug, dus dat is altijd verlies. Zet eerst de andere prijs lager.")
        if self.shares * self.limit / 100 < 1.05: return "Dat is te weinig: predict.fun wil minstens $1 per order."
        if self.need() > self.cap: return f"Eén ronde kost tot ${self.need():.2f}, maar er mag hoogstens ${self.cap} tegelijk vastzitten. Pas eerst dat bedrag of het aantal aandelen aan."
        return ""

    def dump(self): return {f.name: list(v) if isinstance(v := getattr(self, f.name), tuple) else v for f in fields(self)}

    @classmethod
    def load(cls, d):
        s = cls(**{f.name: tuple(d[f.name]) if isinstance(d[f.name], list) else d[f.name] for f in fields(cls) if f.name in d})
        return s if not s.problem() else cls()


def write(path, d):
    t = Path(path).with_suffix(".tmp"); t.write_text(json.dumps(d, indent=1)); t.chmod(0o600); t.replace(path)


# ── rondes en orderboeken ──────────────────────────────────────────────────
class RoundFeed(PfUpDownFeed):
    """Lopende én komende rondes met hun orderboek. Geen koersen van andere beurzen: die heeft deze bot niet nodig."""
    LIST_S, AHEAD = 15.0, 5

    def __init__(self, config, wanted):
        super().__init__(config); self._streams, self.journal, self.wanted = [], None, wanted
        self._rest_bucket = _Bucket(60, 12)                           # ruimte om alle markten in één keer op te halen

    def _set_ref(self, *a): pass

    async def _load_series(self, asset, tf):
        key = f"{U.SLUG_PREFIX[asset]}-updown-{tf}"; self._rounds_ts[key] = time.time()
        j = await self._pf(f"/series/{key}/rounds?status=ACTIVE&first={self.AHEAD + 4}")
        if j is None: self._rounds_ts[key] = time.time() - self.LIST_S + 1.5; return      # te druk: zo weer, anders wordt steeds dezelfde markt overgeslagen
        for c in j.get("data") or []:
            try: w = self._parse_round(asset, tf, c)
            except Exception as x: self.last_error = f"ronde {key}: {type(x).__name__}"; continue
            if w and self._poly.up_is_yes.get(w.market_id) and not w.is_neg_risk and not w.is_yield_bearing: self._windows.setdefault(w.slug, w)

    async def _maintenance(self):
        while True:
            try:
                now, want = time.time(), self.wanted()                # {(munt, soort)}, {markt-id's die we ook nodig hebben}
                jobs = [self._load_series(a, tf) for a, tf in want[0] if now - self._rounds_ts.get(f"{U.SLUG_PREFIX[a]}-updown-{tf}", 0) > self.LIST_S]
                if jobs: await asyncio.gather(*jobs, return_exceptions=True)
                for s in [s for s, w in self._windows.items() if w.end_ts < now - 1800]: self._windows.pop(s)
                self._active = [w for w in self._windows.values() if w.end_ts > now and ((w.asset, w.tf) in want[0] or w.market_id in want[1])]
                toks = {w.token_up for w in self._active} | {f"{i}:up" for i in want[1]}
                self._poly.want(toks); await self._poly.sync()
                miss = [t for t in toks if self._poly.top(t) is None or now - self._poly.books[t.split(":")[0]]["ts"] > 25]
                if miss: await self._refresh_books_rest(miss[:4])
                self._ready.set()
            except asyncio.CancelledError: raise
            except Exception as x: self.last_error = f"onderhoud: {type(x).__name__}"; logger.warning(self.last_error)
            await asyncio.sleep(0.5)

    def orderbook(self, m, side):
        b = self._poly.full_book(f"{m.id}:{'up' if side == Side.YES else 'dn'}")
        return b if b and _is_fresh_book_timestamp(b["ts"], now=time.time(), max_age=60.0) else None

    def coming(self, asset, tf, n):
        """De eerstvolgende n rondes die nog moeten beginnen, op volgorde. Alleen een aaneengesloten rij: een gat betekent 'nog niet open'."""
        step = U.TF_SECONDS[tf]; t = int(time.time() // step * step) + step
        w = [self._windows.get(f"pf-{U.SLUG_PREFIX[asset]}-updown-{tf}-{t + i * step}") for i in range(n)]
        return [market_of(x) for x in w if x]


def market_of(w):
    return Market(id=w.market_id, question=w.title, condition_id=w.condition_id, token_id_yes=w.token_id_up, token_id_no=w.token_id_dn, yes_price=.5, no_price=.5, volume=0.0, liquidity=0.0,
                  end_date=datetime.utcfromtimestamp(w.end_ts), category=f"updown-{w.tf}", asset=w.asset, kind="updown", start_ts=w.start_ts, window_s=w.end_ts - w.start_ts, slug=w.slug,
                  protocol=w.protocol, market_variant=w.market_variant, is_neg_risk=w.is_neg_risk, is_yield_bearing=w.is_yield_bearing, trading_status=w.trading_status, decimal_precision=w.decimal_precision, fee_rate_bps=w.fee_rate_bps)


def pack(m): d = asdict(m); d["end_date"] = m.end_date.isoformat(); return d
def unpack(d): return Market(**{**d, "end_date": datetime.fromisoformat(d["end_date"])})


def tag(m):
    f = lambda t: datetime.fromtimestamp(t, TZ).strftime("%H:%M")
    return f"{m.asset} {m.window_s // 60}m {f(m.start_ts)}–{f(m.start_ts + m.window_s)}"


class Book(Ledger):
    """Logboek van alle orders en rondes van één geldsoort."""

    def limits(self, where="state IN ('SENT','REST')"): return self.db.execute(f"SELECT * FROM pf WHERE side='LIMIT' AND {where} ORDER BY id").fetchall()
    def loose(self): return self.db.execute("SELECT * FROM pf WHERE state=? AND side!='LIMIT' ORDER BY id", (SENT,)).fetchall()

    def held(self, token):
        return sum((-1 if r["side"] == "SELL" else 1) * int(r["shares"]) for r in self.db.execute("SELECT side,shares FROM pf WHERE token=? AND (state='FILLED' OR side='LIMIT')", (token,)))

    def pos(self, slug):
        """(aandelen eerste kant, aandelen limietkant, netto geldstroom, nog vastgezet voor de limiet)"""
        a = b = flow = hold = 0
        rows = self.db.execute("SELECT * FROM pf WHERE slug=?", (slug,)).fetchall(); lt = {r["token"] for r in rows if r["side"] == "LIMIT"}
        for r in rows:
            s, u = int(r["shares"]), int(r["usd"])
            if r["side"] == "SELL" and r["token"] in lt:
                if r["state"] == FILLED: b -= s; flow += u
                continue
            if r["side"] == "LIMIT":
                b += s; flow -= u
                if r["state"] in (SENT, REST): hold += max(0, int(r["lim"]) - u)
            elif r["state"] == FILLED:
                a, flow = (a + s, flow - u) if r["side"] == "BUY" else (a - s, flow + u)
            elif r["state"] == SENT and r["side"] == "BUY": hold += int(r["lim"])
        return a / WEI, b / WEI, flow / WEI, hold / WEI

    def info(self, slug, **k):
        r = self.db.execute("SELECT info FROM rounds WHERE slug=?", (slug,)).fetchone(); d = json.loads(r["info"])
        if k: d.update(k); self.db.execute("UPDATE rounds SET info=? WHERE slug=?", (json.dumps(d), slug)); self.db.commit()
        return d

    def done(self): return [json.loads(r["info"]) for r in self.db.execute("SELECT info FROM rounds WHERE closed=1")]


# ── uitvoeren met echt geld ────────────────────────────────────────────────
class LiveSide(PfLeg):
    """Directe koop en verkoop komen uit PfLeg; hier komt de wachtende limietorder bij."""
    name, LOST_S = "echt", 45.0

    async def place(self, m, up, cents, shares, slug):
        """Zet de limietorder in het boek. Geeft het regelnummer, of een tekst als hij zeker niet geplaatst is."""
        why = self.ex.entries_blocked()
        if why and "noodstop" not in why: return why                  # de tegenkant van een paar mag ook tijdens de noodstop
        try: payload, h, cost = self._limit(m, up, cents, shares)
        except Exception as x: return f"order niet te maken: {type(x).__name__}: {str(x)[:100]}"
        i = self.l.add(t=time.time(), slug=slug, token=m.token_id_yes if up else m.token_id_no, side="LIMIT", hash=h, state=SENT, lim=str(cost))
        sent = await self.ex._submit(payload, "LIMIET")
        if sent is not None: self.l.set(i, state=EMPTY, why=sent); return sent
        await self.look(i); return i

    def _limit(self, m, up, cents, shares):
        from predict_sdk import BuildOrderInput, LimitHelperInput, Side as S
        from bot.pf_order_serializer import serialize_legacy_order
        b, idn = self.ex.builder, self.ex.identity
        a = b.get_limit_order_amounts(LimitHelperInput(side=S.BUY, price_per_share_wei=cents * 10 ** 16, quantity_wei=int(shares) * WEI))
        o = b.build_order("LIMIT", BuildOrderInput(side=S.BUY, token_id=str(m.token_id_yes if up else m.token_id_no), maker_amount=str(a.maker_amount), taker_amount=str(a.taker_amount), fee_rate_bps=int(m.fee_rate_bps),
                                                  maker=idn.maker_address, signer=idn.maker_address, expires_at=datetime.fromtimestamp(m.start_ts + m.window_s, ZoneInfo("UTC"))))
        t = b.build_typed_data(o, is_neg_risk=False, is_yield_bearing=False); h = b.build_typed_data_hash(t); s = b.sign_typed_data_order(t); s.hash = h
        if isinstance(s.signature, str) and not s.signature.startswith("0x"): s.signature = "0x" + s.signature
        smart = idn.mode == "PREDICT_ACCOUNT"
        return serialize_legacy_order(s, builder=b, is_neg_risk=False, is_yield_bearing=False, price_per_share_wei=str(a.price_per_share), strategy="LIMIT", decimal_precision=m.decimal_precision, minimum_fee_rate_bps=int(m.fee_rate_bps),
                                      account_mode=idn.mode, predict_account_address=idn.maker_address if smart else None, predict_account_owner=idn.owner_address if smart else None), h.lower(), a.maker_amount

    async def _mine(self, r):
        """Aandelen van deze limietorder: wat er op de blockchain staat, min wat bij andere regels hoort."""
        return max(int(r["shares"]), await self.ex.chain.token_balance(int(r["token"])) - (self.l.held(r["token"]) - int(r["shares"])))

    async def look(self, i, final=False):
        """Werkt bij hoeveel er van de limietorder gevuld is. De blockchain telt; de status van de beurs zegt alleen of er nog iets kan komen."""
        r = self.l.row(i)
        if r["state"] not in (SENT, REST): return r
        st = await self._limit_status(r["hash"]); have = await self._mine(r); lim, old = int(r["lim"]), int(r["shares"])
        info = self.l.info(r["slug"]); full, px = info["n"] * WEI, info["limit"] / 100
        usd = min(lim, int(have * px))
        if have and st == "FILLED" and have < full * 0.9995:          # direct gevuld bij plaatsing: dan gaan er kosten van de aandelen af
            usd = -await self.ex._flow(_H(r["hash"]), have); usd = usd if 0 < usd <= lim else lim
        state = REST
        if st == "FILLED" and have >= full * 0.97 or have >= full * 0.9995: state = FILLED
        elif st in ("CANCELLED", "EXPIRED", "INVALIDATED") or final: state = FILLED if have else EMPTY
        elif st == "404" and not have:                                # nooit aangekomen? Eerst laten weghalen, dan pas opgeven
            state = SENT
            if time.time() - r["t"] > self.LOST_S: await self._remove(r["hash"]); state = EMPTY
        elif st is None: state = r["state"]
        self.l.set(i, state=state, shares=str(have), usd=str(usd))
        if have != old: await self.ex._quiet_refresh()
        return self.l.row(i)

    async def _limit_status(self, h):
        from bot.pf_api_client import PredictLegacyApiError
        try: st = str((await self.ex.api.get_order_by_hash(h)).get("status") or "").upper(); self.ex.api_ok_ts = time.time(); return st
        except PredictLegacyApiError as x:
            if x.status == 401: await self.ex.login()
            return "404" if x.status == 404 else None

    async def cancel(self, i):
        """True als de order zeker niet meer gevuld kan worden. De stand is dan bijgewerkt."""
        r = self.l.row(i)
        if r["state"] not in (SENT, REST): return True
        if not await self._remove(r["hash"]): return False                                # nog even vergrendeld: straks opnieuw
        for w in (0.6, 1.2, 2.0):                                     # een vulling kan net onderweg zijn
            await asyncio.sleep(w); r = await self.look(i)
            if r["state"] == FILLED: return True
        r = await self.look(i, final=True); return True

    async def _remove(self, h):
        _, b = await self.ex.api._request("POST", "/orders/remove-by-hash", json_body={"data": {"hashes": [h]}})
        return h in {str(x).lower() for k in ("removed", "noop") for x in b.get(k) or []}

    async def late(self, slug):
        """Kwam er na het weghalen toch nog iets binnen? Dan telt dat gewoon mee."""
        for r in self.l.limits("state IN ('EMPTY','FILLED')"):
            if r["slug"] != slug: continue
            have = await self._mine(r)
            if have > int(r["shares"]): px = self.l.info(slug)["limit"] / 100; self.l.set(r["id"], state=FILLED, shares=str(have), usd=str(min(int(r["lim"]), int(have * px)) if int(r["lim"]) else int(have * px))); return True
        return False

    async def balance(self): return (self.ex.wallet_usdt or 0) / WEI


class _H:
    def __init__(self, h): self.order_hash = h


# ── nadoen met nepgeld ─────────────────────────────────────────────────────
class DrySide:
    """Nepgeld met echte orderboeken en echte transacties. Wachttijden zoals Bot 3 ze in het echt haalde (18-20 dec 2026)."""
    name, MATCH, KNOW, START = "nep", 0.46, 2.5, 200.0

    def __init__(self, ledger, feed, payout):
        self.l, self.feed, self.payout_fn, self.mk, self.rest, self.n = ledger, feed, payout, N.Maker(), {}, {"orders": 0, "misses": 0}

    def blocked(self): return ""
    def reset(self):                                                  # koop die bij een herstart onderweg was: nooit gebeurd
        for r in self.l.loose(): self.l.set(r["id"], state=EMPTY, why="herstart")
    def _book(self, m): o = self.feed.orderbook(m, Side.YES); return N.Book(o["bids"], o["asks"]) if o else None

    async def balance(self):
        open_ = sum(self.l.pos(r["slug"])[2] for r in self.l.rounds())
        return self.START + sum(d.get("pnl", 0.0) for d in self.l.done()) + open_

    async def buy(self, m, up, budget, worst, slug):
        i = self.l.add(t=time.time(), slug=slug, token=m.token_id_yes if up else m.token_id_no, side="BUY", hash=f"nep-{time.time_ns()}", state=SENT, lim=str(int(budget * WEI)))
        await asyncio.sleep(self.MATCH); b = self._book(m); left, n, usd = budget, 0.0, 0.0
        for p, s in (b.asks if up else [(1 - p, s) for p, s in b.bids]) if b and b.ok else []:
            if p > worst + 1e-9: break
            x = min(s, left / p); n += x * (1 - N.fee(p) / p); usd += x * p; left -= x * p
            if left <= 1e-6: break
        if not n or left > 1e-6: self.l.set(i, state=EMPTY, why="niet gevuld"); return Leg(False, row=i, why="de prijs liep weg")
        await asyncio.sleep(self.KNOW - self.MATCH); self.l.set(i, state=FILLED, shares=str(int(n * WEI)), usd=str(int(usd * WEI)))
        return Leg(True, n, usd, i)

    async def confirm(self, i): r = self.l.row(i); return Leg(r["state"] == FILLED, int(r["shares"]) / WEI, int(r["usd"]) / WEI, i)

    async def place(self, m, up, cents, shares, slug):
        px = cents / 100; b = self._book(m)
        if not b: return "geen orderboek"
        i = self.l.add(t=time.time(), slug=slug, token=m.token_id_yes if up else m.token_id_no, side="LIMIT", hash=f"nep-{time.time_ns()}", state=REST, lim=str(int(px * shares * WEI)))
        await self._put(i, m, up, px, shares); return i

    async def _put(self, i, m, up, px, shares):
        b = self._book(m); ask = (b.ask if up else 1 - b.bid) if b and b.ok else 1.0
        if ask <= px + 1e-9:                                          # wordt meteen gevuld: gewone koop met kosten
            n = shares * (1 - N.fee(ask) / ask); await asyncio.sleep(self.MATCH); self.l.set(i, state=FILLED, shares=str(int(n * WEI)), usd=str(int(shares * ask * WEI))); return
        me = self

        class Acct:
            n, cash = me.n, 0.0
            def fill(self, mk, info, what, sh, cash, how):
                r = me.l.row(i); s, u = int(r["shares"]) + int(sh * WEI), int(r["usd"]) - int(cash * WEI)
                me.l.set(i, shares=str(s), usd=str(u), state=FILLED if s >= shares * WEI * 0.999 else r["state"])
        async def gb(_): return self._book(m)
        self.rest[i] = await self.mk.place(Acct(), str(m.id), {}, "bid" if up else "ask", px if up else round(1 - px, 4), shares, gb)

    async def look(self, i, final=False):
        r = self.l.row(i)
        if r["state"] == REST and i not in self.rest:                 # na een herstart weer achteraan in de rij
            inf = self.l.info(r["slug"]); m = unpack(inf["m"]); left = inf["n"] - int(r["shares"]) / WEI
            if time.time() < m.start_ts + m.window_s: await self._put(i, m, r["token"] == m.token_id_yes, inf["limit"] / 100, left)
            r = self.l.row(i)
        o = self.rest.get(i)
        if r["state"] == REST and o and o["dead"] and o["live"] is None: self.rest.pop(i)      # niet geplaatst: opnieuw
        if final and r["state"] == REST: self.l.set(i, state=FILLED if int(r["shares"]) else EMPTY); self.rest.pop(i, None)
        return self.l.row(i)

    async def cancel(self, i):
        if self.l.row(i)["state"] != REST: return True
        o = self.rest.get(i)
        if o: self.mk.cancel(o); await asyncio.sleep(4.5)             # transacties van net ervoor tellen nog mee
        await self.look(i, final=True); return True

    async def late(self, slug): return False

    async def sell(self, m, up, shares, slug, within=30.0):
        t0, n, usd = time.time(), 0.0, 0.0
        while n < shares - 0.01 and time.time() - t0 < within and time.time() < m.start_ts + m.window_s - 1:
            await asyncio.sleep(self.MATCH); b = self._book(m)
            for p, s in (b.bids if up else [(1 - p, s) for p, s in b.asks]) if b else []:
                x = min(s, shares - n); n += x; usd += x * (p - N.fee(p))
                if n >= shares - 1e-9: break
        if not n: return Leg(False, why="geen koper")
        i = self.l.add(t=time.time(), slug=slug, token=m.token_id_yes if up else m.token_id_no, side="SELL", hash=f"nep-{time.time_ns()}", state=FILLED, lim="0", shares=str(int(n * WEI)), usd=str(int(usd * WEI)))
        return Leg(True, n, usd, i)

    async def claim(self, cond, up): return True


# ── de bot ─────────────────────────────────────────────────────────────────
class Engine:
    """Eén geldsoort. `on` = nieuwe rondes openen; lopende rondes worden altijd netjes afgehandeld."""
    RETRY_S, LOOK_S, MAX_TRY = 4.0, 6.0, 40

    def __init__(self, side, feed, ledger, settings, payout, say, stop_file):
        self.x, self.feed, self.l, self.settings, self.payout, self.say, self.stop_file = side, feed, ledger, settings, payout, say, Path(stop_file)
        self.on, self.note, self.busy, self.wait, self.tries, self.res = False, "", set(), {}, {}, {}
        self.checked, self.skip, self.tasks, self.told, self.cash, self.closing = {}, {}, set(), {}, 0.0, False
        self._sum = None

    def spawn(self, c):
        t = asyncio.create_task(c); self.tasks.add(t)
        def end(t):
            self.tasks.discard(t)
            if not t.cancelled() and t.exception(): logger.error(f"{self.x.name}: {type(t.exception()).__name__}: {str(t.exception())[:200]}")
        t.add_done_callback(end); return t

    # ── cijfers ────────────────────────────────────────────────────────────
    def used(self): return sum(max(0.0, -f) + h for f, h in ((p[2], p[3]) for p in (self.l.pos(r["slug"]) for r in self.l.rounds()))) + sum(self.res.values())
    def held(self): return sum(self.l.pos(r["slug"])[3] for r in self.l.rounds()) + sum(self.res.values())
    def free(self): return self.cash - self.held()

    def results(self):
        today = datetime.now(TZ).date()
        if self._sum and self._sum[0] == today: return self._sum[1]
        d = [x for x in self.l.done() if "pnl" in x]; day = datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        by = {}
        for x in d: k = by.setdefault(f"{x['m']['asset']} {x['m']['window_s'] // 60}m", [0, 0.0]); k[0] += 1; k[1] += x["pnl"]
        self._sum = today, {"n": len(d), "win": sum(x["pnl"] > 0 for x in d), "pnl": sum(x["pnl"] for x in d), "today": sum(x["pnl"] for x in d if x.get("t", 0) >= day), "today_n": sum(x.get("t", 0) >= day for x in d),
                "paired": sum(x.get("how") == "paar" for x in d), "by": by, "last": sorted(d, key=lambda x: x.get("t", 0))[-300:]}; return self._sum[1]

    def open_rounds(self):
        out = []
        for r in self.l.rounds():
            i = json.loads(r["info"]); a, b, flow, hold = self.l.pos(r["slug"])
            if a > .01 or b > .01 or hold > .01: out.append({"m": unpack(i["m"]), "up": i["up"], "a": a, "b": b, "flow": flow, "hold": hold, "limit": i["limit"], "n": i["n"]})
        return sorted(out, key=lambda x: x["m"].start_ts)

    def block(self):
        s = self.settings()
        if self.stop_file.exists(): return "de noodstop staat aan"
        if self.closing: return "alles wordt gesloten"
        if s.day_loss and self.results()["today"] <= -s.day_loss: return f"het dagverlies van ${s.day_loss} is bereikt; morgen gaat hij weer verder"
        return self.x.blocked()

    # ── één stap ───────────────────────────────────────────────────────────
    def step(self):
        for r in self.l.rounds():
            if r["slug"] in self.busy: continue
            m = json.loads(r["info"])["m"]
            if self._started(r["slug"]) or time.time() > m["start_ts"] + m["window_s"]: self.go(r["slug"], self.care(r["slug"]))
        self.note = ""
        if not self.on: return
        why = self.block()
        if why:
            self.note = why
            if self.told.get("block") != why and ("dagverlies" in why or "weigert" in why or "BNB" in why): self.say(f"⏸ Koopt nu niet: {why}.", True)
            self.told["block"] = why; return
        self.told.pop("block", None); s, now = self.settings(), time.time(); known = {r["slug"] for r in self.l.rounds("1=1")}
        todo = sorted((m for a in s.coins for tf in s.tfs for m in self.feed.coming(a, tf, s.ahead)), key=lambda m: (m.start_ts, m.asset))
        for m in todo:
            slug = m.slug
            if slug in known and self._started(slug) or slug in self.busy or self.wait.get(slug, 0) > now or m.start_ts - now < STOP_BUY_S or self.tries.get(slug, 0) >= self.MAX_TRY: continue
            pick = self.choose(m, s)
            if isinstance(pick, str): self.note = pick; continue
            need = s.need()
            if self.used() + need > s.cap + 1e-9: self.note = f"er zit al ${self.used():.0f} van de ${s.cap} vast"; break
            if self.free() < need: self.note = f"te weinig vrij saldo (${self.free():.2f})"; break
            self.res[slug] = need; self.go(slug, self.open(m, s, *pick))

    def _started(self, slug): return any(r["state"] != EMPTY for r in self.l.db.execute("SELECT state FROM pf WHERE slug=?", (slug,)))

    def go(self, slug, c):
        self.busy.add(slug)
        async def run():
            try: await c
            finally: self.busy.discard(slug); self.res.pop(slug, None)
        self.spawn(run())

    def choose(self, m, s):
        """(Up?, inleg) voor de directe koop, of waarom niet."""
        bk = {u: self.feed.orderbook(m, Side.YES if u else Side.NO) for u in (True, False)}
        if not all(b and b["asks"] for b in bk.values()): return "wacht op een orderboek"
        ask = {u: float(b["asks"][0][0]) for u, b in bk.items()}
        up = s.first == "up" if s.first != "goedkoopste" else ask[True] < ask[False] or ask[True] == ask[False] and m.start_ts // m.window_s % 2 == 0
        lv = [(float(p), float(q)) for p, q in bk[up]["asks"] if float(p) <= s.max_first / 100 + 1e-9]
        cost = N.PairStrategy.cost(lv, s.shares)
        if cost is None: return f"{tag(m)}: prijs is {ask[up] * 100:.0f}¢ of er is te weinig aanbod (hoogstens {s.max_first}¢)"
        if cost < 1.05: return f"{tag(m)}: order zou onder $1 zijn"
        return up, cost

    async def open(self, m, s, up, cost):
        slug = m.slug; self.tries[slug] = self.tries.get(slug, 0) + 1
        self.l.round(slug, {"m": pack(m), "up": up, "n": s.shares, "limit": s.limit, "wait": s.wait, "stop": s.stop})
        self.l.info(slug, up=up, n=s.shares, limit=s.limit, wait=s.wait, stop=s.stop, quit=0, paired=0, how="")      # bij een nieuwe poging gelden de instellingen van nu
        leg = await self.x.buy(m, up, cost, s.max_first / 100, slug)
        if not leg.ok: self.wait[slug] = time.time() + self.RETRY_S; self.note = f"{tag(m)}: {leg.why}"; return
        self.res.pop(slug, None); await self.pair(m, slug)
        if not leg.sure:
            leg = await self.x.confirm(leg.row)
            if not leg.ok: await self.give_up(m, slug, "de directe koop ging op de blockchain niet door"); return
        self.say(f"🛒 <b>{tag(m)}</b>\n{'Up' if up else 'Down'} gekocht: {leg.shares:.2f} voor ${leg.usd:.2f} ({leg.usd / leg.shares * 100:.1f}¢ met kosten)\n{'Down' if up else 'Up'}: limiet op {s.limit}¢ {'staat klaar' if self.lim(slug) is not None and self.lim(slug)['state'] != EMPTY else 'is nog niet geplaatst'}")

    def lim(self, slug): r = [r for r in self.l.limits("1=1") if r["slug"] == slug]; return r[-1] if r else None

    async def pair(self, m, slug):
        """Zorgt dat de limietorder er staat. Een order waarvan het lot onzeker is, telt als geplaatst: dus nooit twee."""
        i, r = self.l.info(slug), self.lim(slug)
        if r is not None and r["state"] != EMPTY or i.get("quit") or m.start_ts + m.window_s - time.time() < 130 or self.wait.get("L" + slug, 0) > time.time(): return
        got = await self.x.place(m, not i["up"], i["limit"], i["n"], slug)
        if isinstance(got, str):
            self.wait["L" + slug] = time.time() + 5
            if not self.told.get(slug): self.told[slug] = 1; self.say(f"⚠️ <b>{tag(m)}</b>\nLimietorder nog niet geplaatst: {got}\nIk blijf het proberen.", True)

    async def care(self, slug):
        """Lopende ronde: limiet volgen, opgeven als dat zo is ingesteld, en na afloop afrekenen."""
        now = time.time(); i = self.l.info(slug); m = unpack(i["m"]); end = m.start_ts + m.window_s
        for r in self.l.loose():
            if r["slug"] == slug: await self.x.confirm(r["id"])
        r = self.lim(slug); a, b, flow, hold = self.l.pos(slug)
        if r is not None and r["state"] in (SENT, REST) and (now - self.checked.get(slug, 0) > self.LOOK_S or r["hash"] in getattr(self.x, "events", {}) and self.told.get("e" + slug) != self.x.events[r["hash"]]):
            self.checked[slug] = now; self.told["e" + slug] = getattr(self.x, "events", {}).get(r["hash"])
            r = await self.x.look(r["id"], final=now > end + 20); a, b, flow, hold = self.l.pos(slug)
        if b >= i["n"] * .95 and a >= i["n"] * .9 and not i.get("paired"):
            self.l.info(slug, paired=1, how="paar"); self.say(f"✅ <b>{tag(m)}</b>\nBeide kanten binnen. Vaste winst: <b>${min(a, b) + flow:+.2f}</b>")
        if now < end:
            if i.get("quit") == 1: return
            if i.get("quit"): await self.give_up(m, slug, i["why"])    # was al aan het opgeven: afmaken, nooit opnieuw een limiet plaatsen
            elif a > .05 and b < i["n"] * .95: await self.pair(m, slug); await self.maybe_quit(m, slug, i, a, b)
            elif b - a > .5: await self.give_up(m, slug, "de directe koop ging niet door")
            return
        if a < .01 and b < .01 and hold == 0:                         # nooit iets gekocht, of alles weer verkocht
            if now < end + 5: return
            if flow: self.finish(slug, m, flow, i.get("how") or "teruggedraaid")
            else: self.l.mark(slug, closed=1, claim_pf=1)
            return
        if now < end + 12 or now - self.checked.get("u" + slug, 0) < 6: return
        self.checked["u" + slug] = now; hit = await self.payout(m.condition_id)
        if not hit: return
        if r is not None and r["state"] in (SENT, REST): await self.x.look(r["id"], final=True)
        await self.x.late(slug); a, b, flow, _ = self.l.pos(slug); u = hit[0] / hit[2]; w = u if i["up"] else 1 - u
        self.finish(slug, m, flow + a * w + b * (1 - w), i.get("how") or ("gewonnen" if w > .5 else "verloren"))

    def finish(self, slug, m, pnl, how):
        self.l.info(slug, pnl=round(pnl, 4), how=how, t=time.time()); self.l.mark(slug, closed=1); self._sum = None
        word = {"paar": "beide kanten gevuld", "gewonnen": "limiet niet gevuld, maar goed afgelopen", "verloren": "limiet niet gevuld", "opgegeven": "opgegeven en verkocht"}.get(how, how); t = self.results()
        self.say(f"{'🟢' if pnl > 0 else '🔴'} <b>{tag(m)}</b> klaar: <b>${pnl:+.2f}</b>\n{word}\nVandaag ${t['today']:+.2f} · totaal ${t['pnl']:+.2f}", pnl < -1)
        for d in (self.wait, self.tries, self.checked, self.told):
            for k in [k for k in d if str(k).endswith(slug)]: d.pop(k)

    async def maybe_quit(self, m, slug, i, a, b):
        now, why = time.time(), ""
        if i["wait"] >= 0 and now >= m.start_ts + i["wait"]: why = "de wachttijd is voorbij"
        if not why and i["stop"]:
            o = self.feed.orderbook(m, Side.YES if i["up"] else Side.NO); bid = float(o["bids"][0][0]) if o and o["bids"] else None
            paid = self.l.db.execute("SELECT SUM(CAST(usd AS REAL))/SUM(CAST(shares AS REAL)) x FROM pf WHERE slug=? AND side='BUY' AND state='FILLED'", (slug,)).fetchone()["x"]
            if bid is not None and paid and bid <= paid - i["stop"] / 100 + 1e-9: why = f"de prijs is {i['stop']}¢ gezakt"
        if why: await self.give_up(m, slug, why)

    async def give_up(self, m, slug, why):
        """Limiet weghalen en alles wat niet gedekt is verkopen. Pas verkopen als de limiet zeker weg is."""
        if self.wait.get("Q" + slug, 0) > time.time(): return
        self.wait["Q" + slug] = time.time() + 2; i = self.l.info(slug, quit=2, why=why); r = self.lim(slug)
        if r is not None and not await self.x.cancel(r["id"]): return              # nog niet weg: de volgende stap probeert het weer
        a, b, *_ = self.l.pos(slug); s = None
        if a >= i["n"] * .9 and b >= i["n"] * .95: self.l.info(slug, quit=0); return              # op het laatste moment toch nog gevuld: gewoon een paar
        if a - b > .05: s = await self.x.sell(m, i["up"], a - b, slug)
        elif b - a > .05: s = await self.x.sell(m, not i["up"], b - a, slug)     # alleen de limietkant over: ook weg
        a, b, *_ = self.l.pos(slug)
        if abs(a - b) > .5 and time.time() < m.start_ts + m.window_s - 3: return self.say_once("v" + slug, f"⚠️ <b>{tag(m)}</b>\nVerkopen lukt nog niet ({s.why if s else ''}). Ik blijf het proberen.")
        self.l.info(slug, quit=1, how="opgegeven")
        self.say(f"↩️ <b>{tag(m)}</b>\nOpgegeven: {why}." + (f"\n{s.shares:.2f} verkocht voor ${s.usd:.2f}" if s and s.ok else ""), True)

    def say_once(self, k, t):
        if not self.told.get(k): self.told[k] = 1; self.say(t, True)

    async def close_all(self):
        """Alles sluiten: limieten weg en losse kanten verkopen. Volledige paren blijven staan; die zijn al winst."""
        self.on = False; self.closing = True
        try:
            for r in self.l.rounds():
                slug, i = r["slug"], self.l.info(r["slug"]); m = unpack(i["m"]); a, b, _, hold = self.l.pos(slug)
                if time.time() > m.start_ts + m.window_s - 5 or i.get("quit") == 1 or (a - b < .5 and hold < .01): continue
                while slug in self.busy: await asyncio.sleep(.2)
                self.busy.add(slug)
                try: await self.give_up(m, slug, "je koos voor alles sluiten")
                except Exception as x: self.say(f"⚠️ {tag(m)} sluiten mislukte ({type(x).__name__}); probeer het nog eens.", True)
                finally: self.busy.discard(slug)
        finally: self.closing = False

    async def claims(self):
        for r in self.l.rounds("closed=1 AND claim_pf=0"):
            i = json.loads(r["info"]); m = i["m"]; c = {"cond": m["condition_id"], "yes": m["token_id_yes"], "no": m["token_id_no"]}
            if await self.x.claim(c, True) and await self.x.claim(c, False): self.l.mark(r["slug"], claim_pf=1)

    async def money(self): self.cash = await self.x.balance()
