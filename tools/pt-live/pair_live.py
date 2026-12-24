"""Strategie 4 met echte orders: Up op het ene platform, Down op het andere.

BESLISSEN doet de gewone teststrategie: LivePair erft `step`, `gap`, `cost` en `learn` van nieuw.PairStrategy en verandert daar niets aan.
Dus dezelfde 15 aandelen, hetzelfde voordeel, dezelfde grens van $100 per platform en dezelfde pauzes. Hier staat alleen het UITVOEREN.

Verschillen die niet te vermijden zijn
 * Polymarket weigert kopen onder $1. Zo'n paar beginnen we dus niet.
 * predict.fun meldt een gevulde order pas na ongeveer 2 tot 3 s (gemeten met Bot 3), of eerder via de accountmeldingen.
 * Geld verdelen over de twee platforms moet de eigenaar zelf doen; de bot meldt het als een kant te laag wordt.

Volgorde: eerst predict.fun (die mislukt het vaakst en kost dan niets), daarna Polymarket. Lukt de tweede niet binnen 10 s, dan gaat de
eerste weer weg. Beide logboeken worden geschreven voor het versturen; de positie wordt altijd daaruit berekend, ook na een herstart."""
from __future__ import annotations

import asyncio
import json
import math
import sqlite3
import time
from dataclasses import dataclass, replace
from decimal import Decimal as D
from pathlib import Path
from types import SimpleNamespace as NS

from loguru import logger

import nieuw as N

WEI = 10 ** 18
SENT, FILLED, EMPTY = "SENT", "FILLED", "EMPTY"


@dataclass(frozen=True)
class Leg:
    ok: bool
    shares: float = 0.0
    usd: float = 0.0
    row: int = 0
    sure: bool = True                                                 # False = beurs meldt een match, blockchain nog niet
    why: str = ""


def worst_price(limit, f):
    """Hoogste prijs waarbij een aandeel na kosten hoogstens `limit` kost."""
    lo, hi = 0.0, 0.999
    for _ in range(40):
        mid = (lo + hi) / 2
        if mid > 0 and mid > f(mid) and N.per_share(mid, f) <= limit: lo = mid
        else: hi = mid
    return lo


class Ledger:
    """Logboek van predict.fun-orders en van de rondes waarin we zitten."""

    def __init__(self, path):
        self.db = sqlite3.connect(str(path)); self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL"); self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS pf(id INTEGER PRIMARY KEY, t REAL, slug TEXT, token TEXT, side TEXT, hash TEXT UNIQUE, state TEXT, lim TEXT, shares TEXT DEFAULT '0', usd TEXT DEFAULT '0', why TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS rounds(slug TEXT PRIMARY KEY, info TEXT, closed INTEGER DEFAULT 0, claim_pf INTEGER DEFAULT 0, claim_pm INTEGER DEFAULT 0);"""); self.db.commit()

    def add(self, **k):
        c = self.db.execute(f"INSERT INTO pf({','.join(k)}) VALUES({','.join('?' * len(k))})", list(k.values())); self.db.commit(); return c.lastrowid

    def set(self, i, **k): self.db.execute(f"UPDATE pf SET {','.join(x + '=?' for x in k)} WHERE id=?", [*k.values(), i]); self.db.commit()
    def row(self, i): return self.db.execute("SELECT * FROM pf WHERE id=?", (i,)).fetchone()
    def loose(self): return self.db.execute("SELECT * FROM pf WHERE state=? ORDER BY id", (SENT,)).fetchall()

    def held(self, token):
        """Aandelen (in wei) die we volgens het logboek hebben."""
        return sum((1 if r["side"] == "BUY" else -1) * int(r["shares"]) for r in self.db.execute("SELECT side,shares FROM pf WHERE state=? AND token=?", (FILLED, token)))

    def by_slug(self, slug):
        n = flow = paid = 0
        for r in self.db.execute("SELECT * FROM pf WHERE state=? AND slug=?", (FILLED, slug)):
            s, u = int(r["shares"]), int(r["usd"])
            if r["side"] == "BUY": n, flow, paid = n + s, flow - u, paid + u
            else: n, flow = n - s, flow + u
        return n / WEI, flow / WEI, paid / WEI

    def round(self, slug, info): self.db.execute("INSERT OR IGNORE INTO rounds(slug,info) VALUES(?,?)", (slug, json.dumps(info))); self.db.commit()
    def rounds(self, where="closed=0"): return self.db.execute(f"SELECT * FROM rounds WHERE {where}").fetchall()
    def mark(self, slug, **k): self.db.execute(f"UPDATE rounds SET {','.join(x + '=?' for x in k)} WHERE slug=?", [*k.values(), slug]); self.db.commit()


class PfLeg:
    """Kopen en verkopen op predict.fun, meerdere keren per ronde. Gebruikt het ondertekenen, versturen en de blockchain van Bot 3."""
    POLL = (0.35,) * 12 + (0.7,) * 10
    TTL, GIVE_UP, DEAD_S = 360.0, 900.0, 20.0

    def __init__(self, ex, ledger, other_bot_stopped):
        self.ex, self.l, self.stopped = ex, ledger, other_bot_stopped
        self.events, self.bell, self.fast = {}, asyncio.Event(), {}

    def on_event(self, e):                                            # accountmeldingen van predict.fun, sneller dan navragen
        h = str(e.get("orderHash", "")).lower(); self.events[h] = str(e.get("type")); self.bell.set()
        if len(self.events) > 500: self.events.pop(next(iter(self.events)))

    def blocked(self):
        if not self.stopped(): return "er handelt nog een andere bot op dit predict.fun-account (Bot 3 of de Telegram-bot)"
        if self.l.loose() and any(r["id"] not in self.fast for r in self.l.loose()): return "een order op predict.fun wordt nog uitgezocht"
        return self.ex.entries_blocked()

    def funds(self): return ((self.ex.wallet_usdt or 0) - self.ex.inflight_wei) / WEI

    async def clean(self, m):
        """Staan er in deze ronde alleen aandelen die wij zelf kochten? Anders telt de blockchain die van een ander mee."""
        for t in (m.token_id_yes, m.token_id_no):
            if abs(await self.ex.chain.token_balance(int(t)) - self.l.held(t)) > WEI // 50: return False
        return True

    async def buy(self, m, up, budget, worst, slug):
        from bot.models import Side
        from bot.pf_live import U
        from bot.pf_order_planner import prepare_market_order
        why = self.blocked()
        if why: return Leg(False, why=why)
        if m.protocol != "LEGACY" or m.is_neg_risk is not False or m.is_yield_bearing is not False: return Leg(False, why="markttype wordt niet ondersteund")
        side = Side.YES if up else Side.NO; book = self.ex.feed.orderbook(m, side)
        if not book or not book["asks"]: return Leg(False, why="geen actueel orderboek")
        budget = math.ceil(round(budget * 100, 6)) / 100; left, last = D(str(budget)), None
        for p, s in book["asks"]:
            left -= p * s; last = p
            if left <= 0: break
        if left > 0 or float(last) > worst: return Leg(False, why="de prijs liep weg")
        if budget > self.funds(): return Leg(False, why="te weinig vrij USDT")
        try:
            plan = prepare_market_order(builder=self.ex.builder, market=m, outcome=side, action="BUY", book=self.ex._fresh(book), budget_usdc=str(budget), slippage_bps=max(0, int((1 - float(last) / worst) * 10000)))
            payload = self.ex._sign(plan, m)
        except Exception as x: return Leg(False, why=f"order niet te maken: {type(x).__name__}: {str(x)[:120]}")
        token = m.token_id_yes if up else m.token_id_no; avg = plan.maker_amount_wei / plan.share_amount_wei
        expect = plan.share_amount_wei / WEI * (1 - U.taker_fee_per_share(avg, m) / avg)
        i = self.l.add(t=time.time(), slug=slug, token=token, side="BUY", hash=plan.order_hash.lower(), state=SENT, lim=str(plan.maker_amount_wei)); self.fast[i] = 1
        self.ex.inflight_wei += plan.maker_amount_wei
        try:
            sent = await self.ex._submit(payload, "KOOP")
            if sent is not None: self.l.set(i, state=EMPTY, why=sent); return Leg(False, row=i, why=sent)
            st = await self._outcome(i)
            if st == "MATCHED": return Leg(True, expect, plan.maker_amount_wei / WEI, i, sure=False)
            return await self.confirm(i, st)
        finally: self.ex.inflight_wei = max(0, self.ex.inflight_wei - plan.maker_amount_wei); self.fast.pop(i, None)

    async def _status(self, h):
        """Melding of navraag. None = nog niets bekend."""
        from bot.pf_api_client import PredictLegacyApiError
        e = self.events.get(h)
        if e in ("orderTransactionSubmitted", "orderTransactionSuccess"): return "MATCHED"
        try: st = str((await self.ex.api.get_order_by_hash(h)).get("status") or "").upper(); self.ex.api_ok_ts = time.time()
        except PredictLegacyApiError as x:
            if x.status == 401: await self.ex.login()
            return "404" if x.status == 404 else None
        except Exception: return None
        return st if st in ("FILLED", "CANCELLED", "EXPIRED", "INVALIDATED") else None

    async def _outcome(self, i):
        """'MATCHED', 'FILLED' of een reden waarom er niets gebeurde. Geeft pas op als de order niet meer uitgevoerd kan worden."""
        r = self.l.row(i); k = 0
        while True:
            st = await self._status(r["hash"]); age = time.time() - r["t"]
            if st in ("MATCHED", "FILLED"): return st
            if st in ("CANCELLED", "EXPIRED", "INVALIDATED") or (st == "404" and age > self.TTL) or age > self.GIVE_UP:
                return "FILLED" if await self._changed(r) else st or "ONBEKEND"
            self.bell.clear()
            try: await asyncio.wait_for(self.bell.wait(), self.POLL[k] if k < len(self.POLL) else 3.0)
            except asyncio.TimeoutError: pass
            k += 1

    async def _changed(self, r):
        now, was = await self.ex.chain.token_balance(int(r["token"])), self.l.held(r["token"])
        return now - was if r["side"] == "BUY" else was - now if now < was else 0

    async def confirm(self, i, st=None):
        """Echte aantallen en bedragen van de blockchain. Dit is de waarheid; de melding van de beurs is dat niet."""
        r = self.l.row(i)
        if r["state"] != SENT: return self._leg(r)
        self.fast[i] = 1
        try:
            wait = 0.4
            while True:
                try:
                    if self.l.row(i)["state"] != SENT: return self._leg(self.l.row(i))        # een andere controle van dezelfde order was eerder klaar (24 dec 2026: anders werd "gelukt" na 15 min alsnog "niet gelukt")
                    n = await self._changed(r)
                    if n > 0:
                        flow = await self.ex._flow(NS(order_hash=r["hash"]), n); again = await self._changed(r)
                        if again == n:
                            lim = int(r["lim"]); buy = r["side"] == "BUY"; usd = -flow if buy else flow
                            if not (0 < usd <= lim if buy else 0 < usd <= n): usd = lim if buy else lim * 98 // 100     # niet te lezen: reken ongunstig
                            self.l.set(i, state=FILLED, shares=str(n), usd=str(usd)); break
                        continue
                    st = await self._status(r["hash"]) if st in (None, "MATCHED", "FILLED") else st; old = time.time() - r["t"]
                    dead = self.events.get(r["hash"]) in ("orderTransactionFailed", "orderCancelled", "orderNotAccepted")
                    if st in ("CANCELLED", "EXPIRED", "INVALIDATED", "ONBEKEND") or (st == "404" and old > self.TTL) or (dead and old > self.DEAD_S) or old > self.GIVE_UP:
                        self.l.set(i, state=EMPTY, why=f"niet gevuld ({st})"); break
                except Exception as x: logger.warning(f"predict.fun uitzoeken: {type(x).__name__}: {str(x)[:80]}")
                await asyncio.sleep(wait); wait = min(4.0, wait * 1.4)
            await self.ex._quiet_refresh()
            return self._leg(self.l.row(i))
        finally: self.fast.pop(i, None)

    @staticmethod
    def _leg(r): return Leg(r["state"] == FILLED, int(r["shares"]) / WEI, int(r["usd"]) / WEI, r["id"], True, r["why"])

    async def sell(self, m, up, shares, slug, within=30.0):
        """Terugverkopen tegen wat er geboden wordt, net als de test. Wat niet lukt, blijft staan tot de uitslag."""
        from bot.models import Side
        from bot.pf_live import DUST_WEI, five_digits
        from bot.pf_order_planner import prepare_market_order
        side, token, t0, sold, usd, why = Side.YES if up else Side.NO, m.token_id_yes if up else m.token_id_no, time.time(), 0.0, 0.0, ""
        end = m.start_ts + m.window_s
        while time.time() - t0 < within and time.time() < end - 1:
            left = five_digits(min(int((shares - sold) * WEI), self.l.held(token)))
            if left < DUST_WEI: break
            book = self.ex.feed.orderbook(m, side); depth, last = D(0), None
            for p, s in (book or {}).get("bids", []):
                depth += s; last = p
                if depth * WEI >= left: break
            q = five_digits(min(left, int(depth * WEI)))
            if last is None or q < DUST_WEI: why = "geen koper"; await asyncio.sleep(0.5); continue
            floor = max(D("0.001"), last - D("0.02"))
            try:
                plan = prepare_market_order(builder=self.ex.builder, market=m, outcome=side, action="SELL", book=self.ex._fresh(book), shares=format(D(q) / WEI, "f"), slippage_bps=max(0, int((1 - floor / last) * 10000)))
                payload = self.ex._sign(plan, m)
            except Exception as x: why = f"verkoop niet te maken: {type(x).__name__}: {str(x)[:90]}"; await asyncio.sleep(1); continue
            i = self.l.add(t=time.time(), slug=slug, token=token, side="SELL", hash=plan.order_hash.lower(), state=SENT, lim=str(plan.taker_amount_wei)); self.fast[i] = 1
            try:
                sent = await self.ex._submit(payload, "VERKOOP")
                if sent is not None: self.l.set(i, state=EMPTY, why=sent); why = sent; await asyncio.sleep(1); continue
                g = await self.confirm(i, await self._outcome(i))
            finally: self.fast.pop(i, None)
            if g.ok: sold += g.shares; usd += g.usd; why = ""
            else: why = g.why
        return Leg(sold > 0, sold, usd, why=why)

    async def claim(self, cond, up):
        """Winst ophalen op de blockchain. True als er niets meer op te halen is."""
        pay = await self.ex.chain.payout(cond["cond"])
        if pay is None: return False
        idx, token = (1, cond["yes"]) if up else (2, cond["no"])
        if pay[idx - 1] == 0 or await self.ex.chain.token_balance(int(token)) == 0: return True
        r = await self.ex.chain.redeem(cond["cond"], idx); await self.ex._quiet_refresh()
        return bool(getattr(r, "success", False))


class LivePair(N.PairStrategy):
    MIN_USD = 1.02
    TRY_S = 0.25
    MAX_SUM = 1.0                                                     # tweede koop: samen nooit duurder dan dit per aandeel
    SPARE = 1.0                                                       # extra ruimte op Polymarket, zodat de tweede koop niet op het saldo stukloopt
    TITLE = ""
    # Inzet per ronde (24 dec 2026, wens eigenaar: meegroeien met het saldo, en stoppen met groeien op het doelsaldo). PCT = None: zoals de nepversie.
    PCT, TOP = None, 2500.0                                           # deel van het totale saldo per ronde; boven TOP groeit de inzet niet meer
    SMALL_GAP, SMALL_PART = 2.0, 0.5                                  # verschil in startprijs onder 0,02%: halve inzet (dubbel verlies komt daar vaker voor)
    N_MIN, N_MAX = 15, 60                                             # aandelen per koop: nooit minder dan nu, en voorlopig niet meer dan dit
    MISS_S = 3.0                                                      # niet gevuld kost niets: dan niet 20 s wachten zoals na een koop (24 dec 2026: 3 van de 4 pogingen misten, terwijl een kans vaak nog stond)
    BRAKE, BRAKE_S = 0.30, 43200.0                                    # zoveel van het saldo kwijt binnen 12 uur: rustpauze tot het verlies uit dat venster is

    def __init__(self, acct, http, get_book, get_poly, spawn, pf, pm, ledger, stop_file, claim_pm=True):
        super().__init__(acct, http, get_book, get_poly, spawn)
        self.pf, self.pm, self.l, self.stop_file, self.claim_pm = pf, pm, ledger, Path(stop_file), claim_pm
        self.warmed, self.second, self.note, self.ready, self.claim_at, self.fixes, self.claiming, self.hold, self.size = {}, set(), "", False, {}, {}, False, "", {}

    # ── beslissen: ongewijzigd uit de test, met alleen een slot ervoor ─────
    def step(self, slug, m, q, b, now):
        self.mend(slug, m, now); self.note = self.blocked()
        if self.note or q is None: return
        if self.warmed.get(slug) is not True:
            if slug not in self.warmed: self.warmed[slug] = False; self.spawn(self.warm(slug, q, m))
            return
        self.a.n["pf"] = self.pf.funds() - sum(x[0] for x in self.res.values())            # wat al gereserveerd is voor een andere ronde telt niet mee
        self.a.n["pm"] = float(self.pm.cash - self.pm.held()) - sum(x[1] for x in self.res.values()) - self.SPARE
        if self.PCT is None: return super().step(slug, m, q, b, now)
        g = self.gap(m, q, now)
        if g is None or slug in self.busy: return
        t, room = self.total(), self.budget(g); have = self.a.pos.get(slug); used = have.get("pfc", 0.0) + have.get("pmc", 0.0) if have else 0.0; self.widen(t)
        for n in self.sizes(t):                                       # eerst de grootste koop; ligt er niet genoeg, dan een kleinere
            if used + 0.49 * n > room: continue                       # een paar kost ongeveer $0,98: afgerond op hele kopen binnen de grens
            self.N, self.size[slug] = float(n), n
            try: super().step(slug, m, q, b, now)
            finally: self.N = float(self.N_MIN)
            if slug in self.busy: return

    # ── hoeveel per ronde ──────────────────────────────────────────────────
    def total(self):
        """Alles samen: vrij geld op beide platforms plus wat in open rondes zit. Nog niet opgehaalde winst telt even niet mee."""
        return max(0.0, self.pf.funds()) + float(self.pm.cash) + sum(p["paid"] for p in self.a.pos.values())

    def budget(self, g): return (self.PCT or 0.0) * min(self.total(), self.TOP) * (self.SMALL_PART if abs(g) < self.SMALL_GAP else 1.0)

    def sizes(self, t):
        top = int(max(self.N_MIN, min(self.N_MAX, (self.PCT or 0.0) * min(t, self.TOP) / 1.94)))        # ongeveer twee kopen per ronde
        return sorted({top, *(int(top * f) for f in (.75, .5) if top * f > self.N_MIN), self.N_MIN}, reverse=True)

    def widen(self, t):
        """De grenzen per platform en per order groeien mee met het saldo; onder $200 zijn ze precies als eerst."""
        self.CAP = max(100.0, 0.55 * min(t, self.TOP)); l = getattr(self.pm, "l", None); big = max(16.0, self.sizes(t)[0] * 1.06); wide = max(106.0, self.CAP * 1.06)
        if l is not None and (float(l.max_order_usd), float(l.max_open_usd)) != (round(big, 2), round(wide, 2)): self.pm.l = replace(l, max_order_usd=D(str(round(big, 2))), max_open_usd=D(str(round(wide, 2))))

    def lost(self):
        """Resultaat van de laatste 12 uur, als deel van het saldo van daarvoor. Negatief = verlies."""
        s = 0.0
        for r in reversed(self.a.rows):
            if r["t"] < time.time() - self.BRAKE_S: break
            s += r["pnl"] if r["title"] != "Proef" else 0.0
        return s, s / max(1.0, self.total() - s)

    def blocked(self):
        if not self.ready: return "nog niet klaar met opstarten"
        if self.stop_file.exists(): return "noodstop staat aan"
        if self.PCT is not None and self.lost()[1] <= -self.BRAKE: return f"rustpauze: ${-self.lost()[0]:.2f} verlies in 12 uur. Gaat vanzelf weer aan"
        if self.hold: return self.hold                                # er wordt geld verdeeld tussen de twee wallets (pair_move.py)
        return (self.pm.refusal() if hasattr(self.pm, "refusal") else self.pm.halt) or self.pf.blocked()

    async def warm(self, slug, q, m=None):
        if m is not None and hasattr(self.pf, "clean"):
            try: ok = await self.pf.clean(m)
            except Exception as x: logger.warning(f"{slug}: aandelen niet te lezen ({type(x).__name__})"); await asyncio.sleep(3); self.warmed.pop(slug, None); return
            if not ok: logger.warning(f"{slug} overgeslagen: er staan aandelen in die niet van deze bot zijn"); return      # blijft op False: deze ronde niet
        try: await self.pm.warm(q.token_id_yes); await self.pm.warm(q.token_id_no); self.warmed[slug] = True
        except Exception as x: logger.warning(f"{slug} niet voorbereid: {type(x).__name__}: {str(x)[:80]}"); await asyncio.sleep(5); self.warmed.pop(slug, None)
        for k in [k for k in self.warmed if int(k.rsplit("-", 1)[1]) < time.time() - 3600]: self.warmed.pop(k)

    def ask(self, slug, up):
        q = self.get_poly(slug)
        return (None, None) if q is None else (q.yes_price, q.token_id_yes) if up else (q.no_price, q.token_id_no)

    def poly(self, slug, up):
        n = self.N; self.N = float(self.size.get(slug, n)) if slug in self.busy else n
        try: c = super().poly(slug, up)
        finally: self.N = n
        if c is None or slug in self.second: return c
        return c if self.ask(slug, up)[0] * self.N >= self.MIN_USD else None      # Polymarket weigert kopen onder $1

    def rebalance(self): pass                                         # echt geld verplaatst alleen de eigenaar

    # ── uitvoeren ──────────────────────────────────────────────────────────
    def sync(self, slug):
        """Positie berekenen uit de twee logboeken; nooit los bijhouden."""
        p = self.a.pos.get(slug)
        if p is None: return
        y, fy, py = self.l.by_slug(slug); z, fz, pz = (float(x) for x in self.pm.s.by_tag(slug))
        self.a.cash += fy + fz - p["flow"]
        p.update(yes=y, no=z, flow=fy + fz, paid=py + pz, pfc=max(0.0, -fy), pmc=max(0.0, -fz)); self.a.save()

    def open_pos(self, slug, info):
        if slug not in self.a.pos: self.a.pos[slug] = {"yes": 0.0, "no": 0.0, "flow": 0.0, "paid": 0.0, "t": time.time(), "how": [], "pairs": 0, "pfc": 0.0, "pmc": 0.0, **info}

    def say(self, slug, txt):
        p = self.a.pos.get(slug)
        logger.info(f"{slug}: {txt}")
        if p is not None and len(p["how"]) < 60: p["how"].append(txt)

    async def buy(self, slug, m, up, edge, g, c2):
        a, word, pause = self.a, ("Up", "Down") if up else ("Down", "Up"), self.PAUSE
        try:
            a.n["orders"] += 1
            info = {"title": self.TITLE or f"{m.asset} {m.window_s // 60}m", "cond": m.condition_id, "end": m.start_ts + m.window_s, "up": up, "yes_id": m.token_id_yes, "no_id": m.token_id_no,
                    "pm_yes": self.ask(slug, True)[1], "pm_no": self.ask(slug, False)[1], "x": {"gap": round(g, 2), "edge": round(edge, 4), "left": round(m.start_ts + m.window_s - time.time())}}
            self.l.round(slug, info)                                  # eerst opschrijven welke ronde dit is
            try: one = await self.pf.buy(m, up, self.res[slug][0], worst_price(1 - c2 - self.EDGE / 2, N.fee), slug)
            except Exception as x:                                    # nooit een koop kwijtraken door een storing: `recover` zoekt hem op
                logger.error(f"{slug} eerste koop onderbroken: {type(x).__name__}: {str(x)[:120]}"); await self.recover(slug); await self.level(slug, m, up) if slug in a.pos else None; return
            if not one.ok: pause = pause if self.PCT is None else min(pause, self.MISS_S); a.n["misses"] += 1; a.save(); logger.info(f"{slug}: eerste koop niet gevuld ({one.why})"); return
            a.n["fills"] += 1; self.open_pos(slug, info); self.sync(slug); self.say(slug, f"predict {word[0]} {one.usd / one.shares:.3f}")
            try: done = await self.hedge(slug, m, up, one.shares, one.usd / one.shares, time.time() + self.RETRY_S)
            except Exception as x: done = 0.0; logger.error(f"{slug} tweede koop onderbroken: {type(x).__name__}: {str(x)[:120]}")
            real = one if one.sure else await self.pf.confirm(one.row)
            self.sync(slug)
            if done: a.pos[slug]["pairs"] += 1; a.n["fills"] += 1; self.say(slug, f"polymarket {word[1]} {done:.3f}")
            await self.level(slug, m, up, real.ok)
        finally:
            self.wait[slug] = time.time() + pause; self.busy.discard(slug); self.res.pop(slug, None)

    async def hedge(self, slug, m, up, shares, c1, until):
        """Tweede koop: zolang het samen niet boven $1 komt. Geeft de prijs per aandeel, of 0."""
        from pm_store import PmError
        self.second.add(slug); f5 = self.pm_fee(slug)
        try:
            while time.time() < until and time.time() < m.start_ts + m.window_s - 2:
                p, (ask, token) = self.poly(slug, not up), self.ask(slug, not up)
                if p is not None and c1 + p <= self.MAX_SUM:
                    top = math.floor(round(min(ask + 0.01, worst_price(self.MAX_SUM - c1, f5)) * 100, 6)) / 100
                    lim = max(top, ask)
                    try: f = await self.pm.buy(token, D(str(round(max(shares, 1.01 / ask), 4))), D(str(ask)), D(str(round(lim, 4))), slug)
                    except PmError as x: self.note = str(x); logger.warning(f"{slug} tweede koop: {x}")
                    except Exception as x: logger.warning(f"{slug} tweede koop: {type(x).__name__}: {str(x)[:100]}")     # niet verstuurd, of staat als 'uitzoeken' in het logboek
                    else:
                        if f.unsure: return 0.0                       # kopen staat nu vanzelf uit; `level` wacht op duidelijkheid
                        if f.ok: self.spawn(self.watch(slug, m, up, f.row)); return float((f.usd + f.fee) / f.shares)
                await asyncio.sleep(self.TRY_S)
            return 0.0
        finally: self.second.discard(slug)

    async def watch(self, slug, m, up, row):
        """Een match op Polymarket kan op de blockchain alsnog mislukken. Dan is ons paar half en gaat de eerste koop weer weg."""
        while await self.pm.settle(row) == "PENDING":
            if time.time() > m.start_ts + m.window_s + 600: return
        while slug in self.busy: await asyncio.sleep(0.2)
        if slug in self.a.pos: await self.fix(slug, m, up)

    async def fix(self, slug, m, up, first_ok=True):
        """`level`, maar nooit tegelijk met een koop of een andere verkoop in dezelfde ronde."""
        self.busy.add(slug)
        try: await self.level(slug, m, up, first_ok)
        finally: self.wait[slug] = time.time() + self.PAUSE; self.busy.discard(slug)

    def mend(self, slug, m, now):
        """Vangnet: staat er een halve positie en is er niemand mee bezig, dan alsnog verkopen (hoogstens 4 keer proberen)."""
        p = self.a.pos.get(slug)
        if p is None or slug in self.busy or not self.ready or m.start_ts + m.window_s - now < 5: return
        k, at = self.fixes.get(slug, (0, 0.0)); lone = p["no"] > 2 * p["yes"] + 1.0
        if k >= 4 or now < at or not (p["yes"] - p["no"] > 1.0 or lone) or any(r["slug"] == slug for r in self.l.loose()): return
        self.fixes[slug] = (k + 1, now + 20); self.busy.add(slug); logger.warning(f"{slug}: halve positie, wordt verkocht"); self.spawn(self.fix(slug, m, p["up"], not lone))
        for s in [s for s in self.fixes if s not in self.a.pos]: self.fixes.pop(s)

    async def recover(self, slug=None):
        """Orders op predict.fun waar niemand meer op wacht: uitzoeken en in de positie zetten."""
        for r in [r for r in self.l.loose() if r["id"] not in getattr(self.pf, "fast", {}) and slug in (None, r["slug"])]:
            g = await self.pf.confirm(r["id"]); w = self.l.db.execute("SELECT info,closed FROM rounds WHERE slug=?", (r["slug"],)).fetchone()
            if g.ok and w and not w["closed"]: self.open_pos(r["slug"], json.loads(w["info"])); self.sync(r["slug"]); self.a.save()

    async def level(self, slug, m, up, first_ok=True):
        """Alles wat niet gedekt is weer verkopen. Daarna niets meer kopen in deze ronde."""
        token = self.ask(slug, not up)[1] or self.a.pos[slug].get("pm_no" if up else "pm_yes")
        for r in [r for r in self.pm.loose() if r["tag"] == slug]: await self.pm.resolve(r["id"])
        self.sync(slug); p = self.a.pos[slug]; open_pm = any(r["tag"] == slug for r in self.pm.loose())
        if p["yes"] - p["no"] > 1.0 and not open_pm:
            self.a.n["misses"] += 1; s = await self.pf.sell(m, up, p["yes"] - p["no"], slug)
            self.sync(slug); p["stop"] = True; self.say(slug, f"tweede koop mislukt, terug {s.usd / s.shares:.3f}" if s.ok else f"terugverkopen lukte niet ({s.why})")
        elif p["no"] - p["yes"] > 1.0 and not first_ok:               # eerste koop bleek toch niet door te gaan
            q = self.get_poly(slug); bid = (q.no_bid if up else q.yes_bid) if q else None
            s = await self.pm.sell(token, D(str(p["no"] - p["yes"])), D(str(max(0.01, round((bid or 0.03) - 0.02, 2)))), slug)
            self.sync(slug); p["stop"] = True; self.say(slug, "eerste koop ging niet door, tweede verkocht" if s.ok else "eerste koop ging niet door; tweede niet verkocht")
        self.a.save()

    # ── opstarten, uitslag en geld ophalen ─────────────────────────────────
    async def start(self, markets=()):
        """Na een herstart: losse orders uitzoeken, posities herbouwen en halve paren afmaken of verkopen."""
        for r in self.l.loose(): await self.pf.confirm(r["id"])
        known = {r["slug"]: json.loads(r["info"]) for r in self.l.rounds()}; have = {m.slug.removeprefix("pf-"): m for m in markets}
        for slug in [s for s in self.a.pos if s not in known]: self.a.pos.pop(slug)
        for slug, info in known.items():
            y, z = self.l.by_slug(slug), self.pm.s.by_tag(slug)
            if y[2] == 0 and z[2] == 0:
                if info["end"] < time.time(): self.l.mark(slug, closed=1)
                continue
            self.open_pos(slug, info); self.sync(slug); p = self.a.pos[slug]
            if abs(p["yes"] - p["no"]) > 1.0:
                p["stop"] = True
                if slug in have: self.busy.add(slug); self.spawn(self.fix(slug, have[slug], info["up"], y[0] > 0))
        self.a.save(); self.ready = True

    async def results(self, pay):
        before = dict(self.a.pos)
        n0 = dict(self.a.n); await super().results(pay); self.a.n.update({k: n0[k] for k in ("pf", "pm") if k in n0})      # echt saldo komt van de platforms zelf
        for slug in before.keys() - self.a.pos.keys():
            p = before[slug]; z = p["x"]["uit"][1]; self.l.mark(slug, closed=1)
            for t, v in ((p["pm_yes"], z), (p["pm_no"], 1 - z)): self.pm.paid_out(t, v)
            logger.info(f"{slug}: klaar, {p['flow']:+.2f}")
        if not self.claiming: self.claiming = True; self.spawn(self.collect())            # apart, zodat trage uitbetaling de rest niet ophoudt

    async def collect(self):
        try: await self._collect()
        finally: self.claiming = False

    async def _collect(self):
        for r in self.l.rounds("closed=1 AND (claim_pf=0 OR claim_pm=0)"):
            info = json.loads(r["info"]); slug = r["slug"]
            if self.claim_at.get(slug, 0) > time.time(): continue
            self.claim_at[slug] = time.time() + 45                    # lukt het niet, dan niet elke paar seconden opnieuw
            try:
                if not r["claim_pf"] and await self.pf.claim({"cond": info["cond"], "yes": info["yes_id"], "no": info["no_id"]}, info["up"]): self.l.mark(slug, claim_pf=1)
                if not r["claim_pm"] and (not self.claim_pm or await self.pm.claim(slug, info["pm_no"] if info["up"] else info["pm_yes"])): self.l.mark(slug, claim_pm=1)
            except Exception as x: logger.warning(f"{slug} ophalen: {type(x).__name__}: {str(x)[:80]}")

    def low_funds(self):
        """Melding als een van de twee platforms te weinig heeft voor een nieuw paar."""
        pf, pm = self.pf.funds(), float(self.pm.cash)
        low = [w for w, v in (("predict.fun", pf), ("Polymarket", pm)) if v < self.N + 1]
        return f"te weinig geld op {' en '.join(low)}: verplaats zelf geld" if low and not self.a.pos else ""


# ── generale repetitie: hetzelfde programma, nepgeld, echte prijzen ─────────
class DryPf:
    """Doet alsof het predict.fun is, met de tijden die Bot 3 in het echt haalde (18-20 dec 2026): match na ±0,46 s, 'gevuld' bekend na
    ±2,5 s, 'niet gevuld' na ±1,2 s."""
    MATCH, KNOW, NO = 0.46, 2.5, 1.2

    def __init__(self, ledger, get_book, cash): self.l, self.get_book, self.cash = ledger, get_book, cash
    def blocked(self): return ""
    def funds(self): return self.cash

    async def buy(self, m, up, budget, worst, slug):
        await asyncio.sleep(self.MATCH); b = await self.get_book(str(m.id)); lv = N.PairStrategy.levels(b, up) if b and b.ok else []
        left = min(budget, self.cash); n = usd = gross = 0.0
        for p, s in lv:
            x = min(s, left / p); n += x * (1 - N.fee(p) / p); usd += x * p; gross += x; left -= x * p
            if left <= 1e-6: break
        if not n or left > 1e-6 or usd / gross > worst + 1e-6: await asyncio.sleep(self.NO - self.MATCH); return Leg(False, why="CANCELLED")
        self.cash -= usd; await asyncio.sleep(self.KNOW - self.MATCH); return self._log(m, up, "BUY", n, usd, slug)

    def _log(self, m, up, side, n, usd, slug):
        i = self.l.add(t=time.time(), slug=slug, token=m.token_id_yes if up else m.token_id_no, side=side, hash=f"droog-{time.time_ns()}", state=FILLED, lim="0", shares=str(int(n * WEI)), usd=str(int(usd * WEI)))
        return Leg(True, n, usd, i)

    async def confirm(self, i): return PfLeg._leg(self.l.row(i))

    async def sell(self, m, up, shares, slug, within=30.0):
        t0, n, usd = time.time(), 0.0, 0.0
        while n < shares - 0.01 and time.time() - t0 < within and time.time() < m.start_ts + m.window_s - 1:
            await asyncio.sleep(self.MATCH); b = await self.get_book(str(m.id)); lv = (b.bids if up else [(1 - p, s) for p, s in b.asks]) if b else []; x0 = n
            for p, s in lv:
                x = min(s, shares - n); n += x; usd += x * (p - N.fee(p))
                if n >= shares - 1e-9: break
            await asyncio.sleep(self.KNOW - self.MATCH if n > x0 else 0.5)
        if not n: return Leg(False, why="geen koper")
        self.cash += usd; return self._log(m, up, "SELL", n, usd, slug)

    async def claim(self, c, up): return True


class DryPm:
    """Doet alsof het Polymarket is: 0,6 s per order, alles of niets, en weigert onder $1."""
    WAIT = 0.6

    def __init__(self, path, get_poly, rate, cash):
        from pm_store import Store
        self.s, self.get_poly, self.rate, self.cash, self.halt = Store(path), get_poly, rate, D(str(cash)), ""

    def held(self): return D(0)
    def loose(self): return []
    async def warm(self, t): return None
    async def settle(self, row): return "CONFIRMED"
    async def claim(self, slug, t): return True

    def _find(self, token, slug):
        q = self.get_poly(slug)
        return None if q is None else ((q.yes_price, q.yes_ask_size, q.yes_bid) if token == q.token_id_yes else (q.no_price, q.no_ask_size, q.no_bid))

    async def buy(self, token, shares, ask, limit, tag=""):
        from pm_store import FILLED as OK, Fill, PmError
        amount = (shares * ask).quantize(D("0.01"), "ROUND_CEILING")
        if amount < 1: raise PmError("minder dan $1")
        await asyncio.sleep(self.WAIT); q = self._find(token, tag)
        if not q or not q[0] or D(str(q[0])) > limit or D(str(q[1] or 0)) * D(str(q[0])) < amount: return Fill(False, why="niet gevuld")
        px = D(str(q[0])); n = amount / px; fee = n * D(str(self.rate(tag))) * px * (1 - px)
        if self.cash < amount + fee: return Fill(False, why="saldo")
        self.cash -= amount + fee
        i = self.s.add(t=time.time(), tag=tag, token=token, side="BUY", kind="FOK", qty=amount, lim=limit, oid=f"droog-{time.time_ns()}", state=OK, shares=n, usd=amount, fee=fee)
        return Fill(True, n, amount, fee, row=i)

    async def sell(self, token, shares, floor, tag="", within=20.0):
        from pm_store import FILLED as OK, Fill
        await asyncio.sleep(self.WAIT); q = self._find(token, tag)
        if not q or not q[2] or D(str(q[2])) < floor: return Fill(False, why="geen koper")
        px = D(str(q[2])); usd = shares * px; fee = shares * D(str(self.rate(tag))) * px * (1 - px); self.cash += usd - fee
        self.s.add(t=time.time(), tag=tag, token=token, side="SELL", kind="FAK", qty=shares, lim=floor, oid=f"droog-{time.time_ns()}", state=OK, shares=shares, usd=usd, fee=fee)
        return Fill(True, shares, usd, fee)

    def paid_out(self, token, v):
        n = self.s.positions().get(token, (D(0),))[0]; self.s.finish(token, n * D(str(v)), n)


class DryPair(LivePair):
    """Zelfde programma met nepgeld; alleen het geld wordt weer gelijk verdeeld, zoals in test 4."""
    async def start(self, markets=()): self.fund(); await super().start(markets)

    def fund(self): self.pf.cash, self.pm.cash = self.a.n["pf"], D(str(self.a.n["pm"]))

    async def results(self, pay):
        keep = {s: (p["yes"], p["no"], p["up"], p["x"]) for s, p in self.a.pos.items()}
        await super().results(pay)
        for s in keep.keys() - self.a.pos.keys():
            y, z, up, x = keep[s]; u, v = x["uit"]; self.pf.cash += y * (u if up else 1 - u); self.pm.cash += D(str(z * (1 - v if up else v)))
        self.a.n["pf"], self.a.n["pm"] = self.pf.cash, float(self.pm.cash)
        m = self.a.n["moves"]; N.PairStrategy.rebalance(self)
        if self.a.n["moves"] != m: self.fund()
        self.a.save()
