#!/usr/bin/env python3
"""Polymarket-deel voor strategie 4 (en later 6): kopen, terugverkopen, controleren, saldo en noodstop.

Dit bestand handelt NIET uit zichzelf. Het geeft alleen veilige bouwstenen; een strategie moet ze aanroepen.

Hoe het fouten voorkomt
 1. Eerst opschrijven, dan versturen. Het ordernummer (de hash) rekenen we zelf vooraf uit. Valt de verbinding weg of start het
    programma opnieuw, dan zoeken we precies díe order op. Een order wordt nooit 'voor de zekerheid' nog eens verstuurd.
 2. Weten we niet zeker of een koop doorging, dan komt er geen nieuwe koop tot dat is uitgezocht.
 3. Kopen is altijd FOK (alles of niets) met een hoogste prijs. Er blijft dus nooit een order open staan.
 4. Noodstop, landcontrole, saldo en grenzen worden vlak voor het versturen gecontroleerd. Verkopen mag tijdens een noodstop wel:
    dat maakt het risico juist kleiner.
 5. Geen eigen ondertekening: alles gaat via de officiele software van Polymarket (polymarket-client, vaste versie).
Sleutels komen nooit in dit bestand, in het logboek of in de database.
"""
from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import stat
import time
from dataclasses import dataclass
from decimal import ROUND_CEILING, ROUND_FLOOR, Decimal as D
from pathlib import Path

import httpx
from loguru import logger

SDK_VERSION = "0.24.0"
GEO_URL = "https://polymarket.com/api/geoblock"
# docs.polymarket.com/api-reference/geoblock (22 dec 2026): hier mag je via de API niets openen.
API_BLOCKED = set("AR AU BY BE BI BR CF CD ET FR DE IQ IT LB LY MM NZ NI KP PL RU SG SO SK SI SS SD TW TH GB US UM VE YE ZW IR SY CU".split())
API_BLOCKED_REGIONS = {"CA": {"BC", "ON", "AB", "QC"}, "UA": {"43", "14", "09"}}
FRONTEND_ONLY = set("IE JP MT NL KR".split())                         # website beperkt, API volgens Polymarket niet

NEW, SENT, UNKNOWN, FILLED, EMPTY = "NEW", "SENT", "UNKNOWN", "FILLED", "EMPTY"
E6 = D(1_000_000)
CENT = D("0.01")


class PmError(Exception): """Order niet verstuurd; er is zeker niets gekocht of verkocht."""


@dataclass(frozen=True)
class Limits:
    max_order_usd: D = D(10)                                          # per koop, inclusief kosten
    max_open_usd: D = D(100)                                          # samen in open posities en lopende kopen
    min_price: D = D("0.02")
    max_price: D = D("0.98")
    min_shares: D = D(5)                                              # kleinste order van Polymarket
    min_usd: D = D(1)
    reserve_usd: D = D(1)                                             # blijft altijd over
    geo_every_s: float = 600.0
    unknown_s: float = 12.0                                           # zo lang zonder enig spoor: order is er nooit gekomen
    resolve_s: float = 45.0


@dataclass(frozen=True)
class Fill:
    ok: bool                                                          # True = er is iets gekocht/verkocht
    shares: D = D(0)
    usd: D = D(0)                                                     # zonder kosten
    fee: D = D(0)
    why: str = ""
    row: int = 0
    unsure: bool = False                                              # True = nog niet zeker; eerst uitzoeken

    @property
    def price(self): return self.usd / self.shares if self.shares else D(0)


def dec(x): return x if isinstance(x, D) else D(str(x))
def fee_usd(shares, price, rate): return (shares * rate * price * (1 - price)).quantize(D("0.00001"))


def geo_verdict(j):
    """(mag het, uitleg). Bij twijfel altijd nee."""
    c, r = str(j.get("country") or "").upper(), str(j.get("region") or "").upper()
    if len(c) != 2 or not isinstance(j.get("blocked"), bool): return False, "land onbekend"
    if c in API_BLOCKED or r.removeprefix(c + "-") in API_BLOCKED_REGIONS.get(c, ()): return False, f"Polymarket staat handelen vanuit {c} niet toe"
    if j["blocked"] and c not in FRONTEND_ONLY: return False, f"Polymarket meldt zelf een blokkade voor {c}"
    return True, f"server staat in {c}"


def read_key(path):
    """Sleutel uit een bestand dat alleen de eigenaar mag lezen."""
    p = Path(path)
    if not p.is_file(): raise PmError(f"sleutelbestand ontbreekt: {p.name}")
    if os.name == "posix" and stat.S_IMODE(p.stat().st_mode) & 0o077: raise PmError("sleutelbestand is voor anderen leesbaar (moet 600 zijn)")
    return p.read_text().strip()


def certain_refusal(ex):
    """True als vaststaat dat de order niet is aangenomen. Alles wat hier niet in staat, geldt als onzeker."""
    from polymarket.errors import InsufficientAllowanceError, RateLimitError, RequestRejectedError, SigningError, UserInputError
    if isinstance(ex, (UserInputError, SigningError, InsufficientAllowanceError, RateLimitError)): return True
    if not isinstance(ex, RequestRejectedError): return False
    msg = str(ex).lower()
    if "duplicat" in msg: return False                                # hij is er dus wel
    if ex.status in (400, 401, 403, 404, 422, 425, 429): return True
    if ex.status == 500: return "order timed out" in msg or "filled or killed" in msg
    return ex.status == 503 and (ex.restriction is not None or "trading is currently" in msg or "post-only mode" in msg)


class Sdk:
    """Alles wat we van de officiele software gebruiken, op één plek. Bewust niet place_market_order: die kan zelf toestemmingen op
    de blockchain zetten en de order daarna opnieuw versturen."""

    def __init__(self, client): self.c = client

    @classmethod
    async def connect(cls, private_key, wallet, environment=None, relayer_key=None):
        import polymarket
        from polymarket.version import __version__ as v
        if v != SDK_VERSION: raise PmError(f"verkeerde versie van polymarket-client: {v}, moet {SDK_VERSION} zijn")
        if not wallet: raise PmError("walletadres ontbreekt")         # anders maakt de software zelf een nieuwe wallet aan
        kw = {"environment": environment} if environment else {}
        return cls(await polymarket.AsyncSecureClient.create(private_key=private_key, wallet=wallet, api_key=relayer_key, **kw))

    async def close(self): await self.c.close()

    @property
    def cfg(self): return self.c._ctx.environment_config

    async def meta(self, token, fresh=False):
        m = self.c._ctx.order_metadata
        return await (m.fetch_current_market if fresh else m.resolve_market)(self.c._ctx, token_id=token)

    async def sign(self, token, side, qty, limit, kind):
        kw = dict(amount=qty, max_price=limit) if side == "BUY" else dict(shares=qty, min_price=limit)
        return await self.c.create_market_order(asset_id=token, side=side, order_type=kind, **kw)

    async def order_id(self, o):
        """De hash die Polymarket als ordernummer gebruikt (EIP-712), vooraf uitgerekend."""
        from eth_utils.crypto import keccak
        from polymarket._internal.actions.orders import typed_data as T
        from polymarket._internal.actions.orders.context import resolve_order_exchange_address
        from polymarket._internal.actions.orders.types import UnsignedOrder
        from polymarket._internal.protocol import is_v2_position_id
        neg = (await self.meta(o.token_id)).neg_risk
        ver = "3" if is_v2_position_id(o.token_id) else "2"
        u = UnsignedOrder(chain_id=self.cfg.chain_id, builder=o.builder, exchange_address=resolve_order_exchange_address(self.cfg, asset_id=o.token_id, neg_risk=neg),
                          expiration=o.expiration, maker=o.maker, maker_amount=o.maker_amount, metadata=o.metadata, order_type=o.order_type, salt=o.salt, side=o.side,
                          signature_type=o.signature_type, signer=o.signer, taker_amount=o.taker_amount, timestamp=o.timestamp, token_id=o.token_id, protocol_version=ver)
        sep = bytes.fromhex(T._app_domain_separator(u, protocol_version=ver)[2:])
        return "0x" + keccak(b"\x19\x01" + sep + T._order_contents_hash(u)).hex()

    async def post(self, o): return await self.c.post_order(o)

    async def find(self, oid):
        from polymarket.errors import RequestRejectedError
        try: return await self.c.get_order(order_id=oid)
        except RequestRejectedError as ex:
            if ex.status == 404: return None
            raise

    async def trades(self, token, oid, since):
        meta_c, out = await self.c._ctx.order_metadata._conditions.get(token, self._no_condition), []
        async for t in self.c.list_account_trades(asset_id=token, market=meta_c, after=str(int(since) - 30)).iter_items():
            if t.taker_order_id.lower() == oid.lower(): out.append(t)
        return out

    async def _no_condition(self): raise PmError("markt onbekend")

    async def cancel(self, oid): return await self.c.cancel_order(order_id=oid)
    async def cancel_all(self): return await self.c.cancel_all()
    async def open_orders(self): return [o async for o in self.c.list_open_orders().iter_items()]
    async def closed_only(self): return await self.c.get_closed_only_mode()

    async def balance(self, token=None):
        """(saldo in dollars of aandelen, toestemmingen). Vraagt Polymarket eerst zijn eigen stand te verversen."""
        from polymarket._internal.actions import account as A
        from polymarket._internal.protocol import is_v2_position_id
        from polymarket._internal.wallet import signature_type_for
        from polymarket.errors import RequestRejectedError
        kind = "COLLATERAL" if token is None else "CONDITIONAL-V2" if is_v2_position_id(token) else "CONDITIONAL"
        path, q = A.build_update_balance_allowance_request(asset_type=kind, asset_id=token, signature_type=signature_type_for(self.c._ctx.wallet_type))
        try: await self.c._ctx.secure_clob.get_bytes(path, params=q)
        except RequestRejectedError as ex:
            if ex.status != 404: raise
        b = await self.c.get_balance_allowance(asset_type=kind, asset_id=token)
        return D(b.balance) / E6, {k.lower(): v for k, v in b.allowances.items()}

    async def exchange_for(self, token):
        from polymarket._internal.actions.orders.context import resolve_order_exchange_address
        return str(resolve_order_exchange_address(self.cfg, asset_id=token, neg_risk=(await self.meta(token)).neg_risk)).lower()

    async def redeem(self, condition):
        h = await self.c.redeem_positions(condition_id=condition)
        return await h.wait()


class Store:
    """Logboek van alle orders. Wordt op schijf gezet voordat een order de deur uit gaat."""

    def __init__(self, path):
        self.db = sqlite3.connect(str(path)); self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL"); self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, t REAL, tag TEXT, token TEXT, side TEXT, kind TEXT, qty TEXT, lim TEXT, oid TEXT UNIQUE,
          state TEXT, shares TEXT DEFAULT '0', usd TEXT DEFAULT '0', fee TEXT DEFAULT '0', trades TEXT DEFAULT '[]', settled TEXT DEFAULT '', why TEXT DEFAULT '', held TEXT DEFAULT '0');
        CREATE TABLE IF NOT EXISTS done(token TEXT PRIMARY KEY, t REAL, payout TEXT, shares TEXT);""")
        self.db.commit()

    def add(self, **k):
        c = self.db.execute(f"INSERT INTO orders({','.join(k)}) VALUES({','.join('?' * len(k))})", [str(v) if isinstance(v, D) else v for v in k.values()])
        self.db.commit(); return c.lastrowid

    def set(self, i, **k):
        self.db.execute(f"UPDATE orders SET {','.join(x + '=?' for x in k)} WHERE id=?", [str(v) if isinstance(v, D) else v for v in k.values()] + [i]); self.db.commit()

    def row(self, i): return self.db.execute("SELECT * FROM orders WHERE id=?", (i,)).fetchone()
    def loose(self): return self.db.execute("SELECT * FROM orders WHERE state IN (?,?,?) ORDER BY id", (NEW, SENT, UNKNOWN)).fetchall()
    def unsettled(self): return self.db.execute("SELECT * FROM orders WHERE state=? AND settled='' ORDER BY id", (FILLED,)).fetchall()

    def positions(self):
        """{token: (aandelen, wat ze gekostten inclusief kosten)}, zonder afgeronde markten."""
        out = {}
        for r in self.db.execute("SELECT * FROM orders WHERE state=? AND token NOT IN (SELECT token FROM done) ORDER BY id", (FILLED,)):
            n, c = out.get(r["token"], (D(0), D(0))); s = D(r["shares"])
            if r["side"] == "BUY": n, c = n + s, c + D(r["usd"]) + D(r["fee"])
            elif n > 0: c -= c * min(s, n) / n; n = max(D(0), n - s)
            out[r["token"]] = (n, c)
        return {k: v for k, v in out.items() if v[0] > 0}

    def finish(self, token, payout, shares):
        self.db.execute("INSERT OR IGNORE INTO done VALUES(?,?,?,?)", (token, time.time(), str(payout), str(shares))); self.db.commit()

    def result(self):
        """Echte winst of verlies van alles wat helemaal klaar is, inclusief kosten."""
        s = D(0)
        for r in self.db.execute("SELECT * FROM orders WHERE state=?", (FILLED,)): s += (-1 if r["side"] == "BUY" else 1) * D(r["usd"]) - D(r["fee"])
        return s + sum((D(r["payout"]) for r in self.db.execute("SELECT payout FROM done")), D(0)) + sum((c for _, c in self.positions().values()), D(0))


class PolyLive:
    def __init__(self, sdk: Sdk, db, stop_file, limits=Limits(), geo=None):
        self.x, self.s, self.stop_file, self.l = sdk, Store(db), Path(stop_file), limits
        self._geo = geo or self._ask_geo
        self.ready, self.halt, self.cash, self._geo_at, self._geo_ok = False, "nog niet gestart", D(0), 0.0, (False, "nog niet gecontroleerd")
        self._gate, self._busy, self._sellable = asyncio.Lock(), {}, set()
        self._flying, self._locks = set(), {}                         # orders die nu onderweg zijn; niet tegelijk laten uitzoeken

    # ── controles ──────────────────────────────────────────────────────────
    async def _ask_geo(self):
        async with httpx.AsyncClient(timeout=8) as h:
            r = await h.get(GEO_URL); r.raise_for_status(); return r.json()

    async def geo(self, force=False):
        if force or time.time() - self._geo_at > self.l.geo_every_s:
            try: self._geo_ok = geo_verdict(await self._geo())
            except Exception as ex: self._geo_ok = (False, f"landcontrole mislukt ({type(ex).__name__})")
            self._geo_at = time.time()
        return self._geo_ok

    async def start(self):
        """Alles nalopen voordat er iets mag. Geeft [(goed?, uitleg)]; bij één 'nee' blijft kopen uit."""
        out, self.ready = [], False
        def line(ok, txt): out.append((bool(ok), txt)); return ok
        line(*await self.geo(True))
        try: line(not await self.x.closed_only(), "account mag nieuwe posities openen")
        except Exception as ex: line(False, f"account niet te lezen ({type(ex).__name__})")
        for r in self.loose(): await self.resolve(r["id"])            # eerst dit, dan pas het saldo lezen: anders telt zo'n order dubbel
        line(not self.s.loose(), "alle eerdere orders zijn uitgezocht")
        try:
            self.cash, allow = await self.x.balance()
            line(self.cash > self.l.reserve_usd, f"saldo ${self.cash:.2f}")
            line(allow.get(str(self.x.cfg.exchange_v3).lower(), 0) >= 2 ** 255, "toestemming om met pUSD te kopen staat op maximaal")
        except Exception as ex: line(False, f"saldo niet te lezen ({type(ex).__name__})")
        try:
            left = await self.x.open_orders()
            line(not left, "geen losse orders open" if not left else f"{len(left)} losse order(s) open op dit account: eerst zelf bekijken")
        except Exception as ex: line(False, f"open orders niet te lezen ({type(ex).__name__})")
        bad = await self.compare()
        line(not bad, "posities kloppen met Polymarket" if not bad else "posities kloppen NIET: " + "; ".join(bad))
        line(not self.stop_file.exists(), "noodstop staat uit")
        self.ready = all(ok for ok, _ in out)
        self.halt = "" if self.ready else next(t for ok, t in out if not ok)
        return out

    async def compare(self):
        """Eigen boekhouding naast die van Polymarket. Verschil groter dan 0,02 aandeel is fout."""
        bad = []
        for token, (n, _) in self.s.positions().items():
            try: real, _ = await self.x.balance(token)
            except Exception as ex: bad.append(f"…{token[-6:]} niet te lezen ({type(ex).__name__})"); continue
            if abs(real - n) > D("0.02"): bad.append(f"…{token[-6:]}: wij {n:.2f}, Polymarket {real:.2f}")
        return bad

    async def warm(self, token):
        """Voor een ronde alvast ophalen: prijsstap en kosten, en of we straks ook weer mogen verkopen."""
        m = await self.x.meta(token)
        if token not in self._sellable:
            _, allow = await self.x.balance(token)
            if allow.get(await self.x.exchange_for(token), 0) <= 0: raise PmError("geen toestemming om deze aandelen weer te verkopen")
            self._sellable.add(token)
        return m

    # ── kopen ──────────────────────────────────────────────────────────────
    def loose(self): return [r for r in self.s.loose() if r["id"] not in self._flying]

    def held(self): return sum((D(r["held"]) for r in self.s.loose() if r["side"] == "BUY"), D(0)) + sum(self._busy.values(), D(0))

    def open_usd(self):
        return sum((c for _, c in self.s.positions().values()), D(0)) + self.held()

    def amount_for(self, shares, ask, limit):
        """Bedrag in hele centen voor `shares` tegen de prijs van nu, en nooit onder de kleinste order bij de hoogste prijs."""
        return max(shares * ask, self.l.min_shares * limit).quantize(CENT, ROUND_CEILING)

    async def buy(self, token, shares, ask, limit, tag=""):
        """Koop alles of niets, voor hoogstens `limit` per aandeel (zonder kosten). ask = de prijs die we nu zien."""
        shares, ask, limit = dec(shares), dec(ask), dec(limit)
        if not self.ready or self.halt: raise PmError(f"kopen staat uit: {self.halt or 'nog niet gestart'}")
        if not self._geo_ok[0]: raise PmError(self._geo_ok[1])
        if time.time() - self._geo_at > 3 * self.l.geo_every_s: raise PmError("landcontrole is te oud (refresh loopt niet)")
        if not self.l.min_price <= ask <= limit <= self.l.max_price: raise PmError(f"prijs buiten de grenzen ({ask} / {limit})")
        if shares < self.l.min_shares: raise PmError(f"minder dan {self.l.min_shares} aandelen")
        if token not in self._sellable: raise PmError("markt niet voorbereid (warm)")
        rate = (await self.x.meta(token)).fee_info.rate
        amount = self.amount_for(shares, ask, limit)
        most = amount * (1 + rate) + CENT                             # kosten zijn bedrag x tarief x (1 - prijs), dus nooit meer dan dit
        if amount < self.l.min_usd: raise PmError("minder dan $1")
        if most > self.l.max_order_usd: raise PmError(f"order van ${most:.2f} is groter dan de grens van ${self.l.max_order_usd}")
        key = object()
        async with self._gate:                                        # tellen en reserveren in één stap, zodat twee kopen samen niet te veel uitgeven
            if self.loose(): raise PmError("er is nog een order die uitgezocht moet worden")
            if self.open_usd() + most > self.l.max_open_usd: raise PmError(f"meer dan ${self.l.max_open_usd} tegelijk open")
            if self.cash - self.held() - most < self.l.reserve_usd: raise PmError("te weinig saldo")
            self._busy[key] = most
        try: return await self._send(token, "BUY", "FOK", amount, limit, tag, most, key)
        finally: self._busy.pop(key, None)

    async def _send(self, token, side, kind, qty, limit, tag, held=D(0), key=None):
        try: o = await self.x.sign(token, side, qty, limit, kind); oid = await self.x.order_id(o)
        except Exception as ex: raise PmError(f"order niet gemaakt: {type(ex).__name__}: {str(ex)[:160]}") from ex
        if side == "BUY" and (D(o.maker_amount) / E6 > qty or o.taker_amount <= 0): raise PmError("order klopt niet met het bedrag")
        if side == "BUY" and self.stop_file.exists(): raise PmError("noodstop staat aan")
        i = self.s.add(t=time.time(), tag=tag, token=token, side=side, kind=kind, qty=qty, lim=limit, oid=oid, state=SENT, held=held)
        self._flying.add(i); self._busy.pop(key, None)                                     # staat nu in het logboek; niet dubbel tellen
        try: return await self._post(i, o, oid, side, qty, limit)
        finally: self._flying.discard(i)

    async def _post(self, i, o, oid, side, qty, limit):
        try: r = await self.x.post(o)
        except asyncio.CancelledError: self.s.set(i, state=UNKNOWN, why="programma gestopt tijdens versturen"); raise
        except Exception as ex:
            why = f"{type(ex).__name__}: {str(ex)[:160]}"
            if certain_refusal(ex): self.s.set(i, state=EMPTY, why=why); return Fill(False, why=why, row=i)
            logger.warning(f"onzeker of order {oid[:10]} doorging: {why}"); self.s.set(i, state=UNKNOWN, why=why)
            return await self.resolve(i)
        if not r.ok:
            if "duplicat" in r.message.lower(): self.s.set(i, state=UNKNOWN, why=r.message); return await self.resolve(i)
            if r.code == "unknown" and r.message == "Unknown order failure": self.s.set(i, state=UNKNOWN, why="onbekend antwoord"); return await self.resolve(i)
            self.s.set(i, state=EMPTY, why=f"{r.code}: {r.message}"[:200]); return Fill(False, why=r.code, row=i)
        if r.order_id.lower() != oid.lower():
            logger.error("ordernummer anders dan berekend"); self.halt = "ordernummer klopt niet met onze berekening"
            self.s.set(i, oid=r.order_id)
        got = self._amounts(side, qty, limit, r.making_amount, r.taking_amount) if r.status == "matched" else None
        if got is None: self.s.set(i, state=UNKNOWN, why=f"status {r.status}"); return await self.resolve(i)
        return self._filled(i, *got, list(r.trade_ids))

    @staticmethod
    def _amounts(side, qty, limit, making, taking):
        """(aandelen, dollars). Polymarket geeft bedragen soms als dollars en soms in miljoensten; aan ons eigen bedrag zien we welke."""
        if making <= 0 or taking <= 0: return None
        if making > qty * D("1.01"): making, taking = making / E6, taking / E6
        shares, usd = (taking, making) if side == "BUY" else (making, taking)
        px = usd / shares
        good = making <= qty * D("1.01") and 0 < px < 1 and (px <= limit + D("0.002") if side == "BUY" else px >= limit - D("0.002"))
        return (shares, usd) if good else None

    def _filled(self, i, shares, usd, trades):
        r = self.s.row(i); rate = self._rate(r["token"])
        if r["state"] == FILLED: return self._as_fill(r)              # al verwerkt: nooit dubbel tellen
        fee = fee_usd(shares, usd / shares, rate)
        self.s.set(i, state=FILLED, shares=shares, usd=usd, fee=fee, trades=json.dumps(trades), why="")
        self.cash += -(usd + fee) if r["side"] == "BUY" else usd - fee
        return Fill(True, shares, usd, fee, row=i)

    @staticmethod
    def _as_fill(r): return Fill(r["state"] == FILLED, D(r["shares"]), D(r["usd"]), D(r["fee"]), r["why"], r["id"], r["state"] in (NEW, SENT, UNKNOWN))

    def _rate(self, token):
        for v in self.x.c._ctx.order_metadata._markets._values.values():
            if token in v.value.token_ids: return v.value.fee_info.rate
        return D("0.07")                                              # onbekend: liever te hoog

    # ── uitzoeken ──────────────────────────────────────────────────────────
    async def resolve(self, i):
        """Zoek uit wat er met een order is gebeurd: via het ordernummer, de transacties en ons aantal aandelen."""
        async with self._locks.setdefault(i, asyncio.Lock()): return await self._resolve(i)

    async def _resolve(self, i):
        r = self.s.row(i); side, qty, oid = r["side"], D(r["qty"]), r["oid"]
        if r["state"] in (FILLED, EMPTY): return self._as_fill(r)
        if r["state"] == NEW: self.s.set(i, state=EMPTY, why="nooit verstuurd"); return Fill(False, why="nooit verstuurd", row=i)
        t0, quiet, wait = time.time(), None, 0.4
        while time.time() - t0 < self.l.resolve_s:
            try:
                await self.x.meta(r["token"])
                o, tr = await self.x.find(oid), await self.x.trades(r["token"], oid, r["t"])
                good = [t for t in tr if t.status != "FAILED"]
                if good:
                    n, usd = self._sum(good, side, qty, r["token"])
                    whole = self._human(o.size_matched, side, qty) if o else n
                    if n + sum((self._sum([t], side, qty, r["token"])[0] for t in tr if t.status == "FAILED"), D(0)) >= whole - D("0.02"):   # alle deeltransacties zijn binnen
                        return self._filled(i, n, usd, [t.id for t in good])
                if o is not None:
                    state = o.status.upper()
                    if "LIVE" in state or "DELAY" in state:
                        if "LIVE" in state: await self.x.cancel(oid)  # hoort nooit te blijven staan
                    elif o.size_matched <= 0 and not tr: return self._empty(i, f"niet gevuld ({state.lower()})")
                    quiet = None
                elif not tr:
                    n0 = self.s.positions().get(r["token"], (D(0),))[0]
                    real, _ = await self.x.balance(r["token"])
                    if abs(real - n0) <= D("0.02"):
                        quiet = quiet or time.time()
                        if time.time() - max(quiet, r["t"]) >= self.l.unknown_s: return self._empty(i, "nooit aangekomen")
                    else: quiet = None
                if tr and not good: return self._empty(i, "afrekening mislukt bij Polymarket")
            except Exception as ex: logger.warning(f"uitzoeken {oid[:10]}: {type(ex).__name__}: {str(ex)[:100]}"); quiet = None
            await asyncio.sleep(wait); wait = min(2.0, wait * 1.5)
        logger.error(f"order {oid[:10]} blijft onbekend; geen nieuwe kopen"); self.s.set(i, state=UNKNOWN)
        return Fill(False, why="nog onbekend", row=i, unsure=True)

    @staticmethod
    def _human(x, side, qty): return x / E6 if x > (qty * 100 if side == "BUY" else qty * D("1.01")) else x

    def _empty(self, i, why): self.s.set(i, state=EMPTY, why=why); return Fill(False, why=why, row=i)

    @staticmethod
    def _sum(trades, side, qty, token):
        n = usd = D(0); h = lambda x: PolyLive._human(x, side, qty)
        for t in trades:
            size = h(t.size)
            parts = [(h(m.matched_amount), m.price if m.asset_id == token else 1 - m.price) for m in t.maker_orders]
            usd += sum((a * p for a, p in parts), D(0)) if parts and abs(sum(a for a, _ in parts) - size) < D("0.01") else size * t.price
            n += size
        return n, usd

    async def settle(self, i, within=60.0):
        """Wacht tot een order echt op de blockchain staat. 'CONFIRMED', 'FAILED' (dan is de positie teruggedraaid) of 'PENDING'."""
        t0 = time.time()
        while True:
            r = self.s.row(i)
            if r["state"] != FILLED: return r["settled"] or "FAILED"
            if r["settled"]: return r["settled"]
            try:
                tr = await self.x.trades(r["token"], r["oid"], r["t"])
                if tr and all(t.status in ("CONFIRMED", "FAILED") for t in tr) and self._sum(tr, r["side"], D(r["qty"]), r["token"])[0] >= D(r["shares"]) - D("0.02"):
                    good = [t for t in tr if t.status == "CONFIRMED"]
                    if len(good) == len(tr): self.s.set(i, settled="CONFIRMED"); return "CONFIRMED"
                    back = (1 if r["side"] == "BUY" else -1) * D(r["usd"]) + D(r["fee"])
                    if good:
                        n, usd = self._sum(good, r["side"], D(r["qty"]), r["token"]); fee = fee_usd(n, usd / n, self._rate(r["token"]))
                        self.s.set(i, shares=n, usd=usd, fee=fee, settled="CONFIRMED", why="deels mislukt"); back -= (1 if r["side"] == "BUY" else -1) * usd + fee
                    else: self.s.set(i, state=EMPTY, shares=D(0), usd=D(0), fee=D(0), settled="FAILED", why="afrekening mislukt bij Polymarket")
                    self.cash += back; logger.error(f"afrekening van order {r['oid'][:10]} (deels) mislukt")
                    return "CONFIRMED" if good else "FAILED"
            except Exception as ex: logger.warning(f"afrekening lezen: {type(ex).__name__}")
            if time.time() - t0 >= within: return "PENDING"
            await asyncio.sleep(1.0)

    # ── verkopen ───────────────────────────────────────────────────────────
    async def sell(self, token, shares, floor, tag="", within=20.0):
        """Verkoop zoveel mogelijk voor minstens `floor`, in één of meer keren. Net gekochte aandelen zijn soms pas na enkele
        seconden te verkopen; dan proberen we het opnieuw. Geeft het totaal; `why` zegt wat er eventueel overbleef."""
        shares, floor = dec(shares), dec(floor); t0, n, usd, fee, why, last, wait = time.time(), D(0), D(0), D(0), "", 0, 0.3
        if any(r["token"] == token for r in self.loose()): return Fill(False, why="eerst een eerdere order uitzoeken", unsure=True)
        while True:
            left = min(shares - n, self.s.positions().get(token, (D(0),))[0]).quantize(CENT, ROUND_FLOOR)
            if left <= 0: why = ""; break
            try: f = await self._send(token, "SELL", "FAK", left, floor, tag)
            except PmError as ex: why = str(ex); break
            last = f.row
            if f.unsure: return Fill(n > 0, n, usd, fee, f.why, last, True)
            if f.ok: n, usd, fee, why, wait = n + f.shares, usd + f.usd, fee + f.fee, "", 0.3
            else:
                why = f.why
                if "size" in why.lower() and "minimum" in why.lower(): why = "rest te klein om te verkopen"; break
            if time.time() - t0 > within: break
            if not f.ok: await asyncio.sleep(wait); wait = min(2.0, wait * 1.6)
        return Fill(n > 0, n, usd, fee, why or ("" if n >= shares - CENT else "deel over"), last)

    # ── uitslag en onderhoud ───────────────────────────────────────────────
    def paid_out(self, token, per_share):
        """De uitslag is bekend (0, 0,5 of 1 per aandeel). Het geld zelf komt pas binnen na 'redeem' op Polymarket."""
        n = self.s.positions().get(token, (D(0),))[0]; per_share = dec(per_share)
        if per_share not in (D(0), D("0.5"), D(1)): raise PmError("vreemde uitslag")
        self.s.finish(token, n * per_share, n); return n * per_share

    async def refresh(self):
        """Regelmatig aanroepen (bv. elke 30 s): echt saldo, land, losse eindjes. Zet kopen uit zodra iets niet klopt."""
        for r in self.loose(): await self.resolve(r["id"])
        await self.geo()
        if not self.ready: return
        if not self._busy and not self.s.loose():
            try: self.cash = (await self.x.balance())[0]
            except Exception as ex: logger.warning(f"saldo lezen: {type(ex).__name__}")
        young = any(time.time() - r["t"] < 60 for r in self.s.unsettled())
        bad = [] if young else await self.compare()                   # vlak na een koop loopt de stand van Polymarket nog achter
        if bad: self.halt = "posities kloppen niet: " + "; ".join(bad); logger.error(self.halt)

    async def stop(self, why="handmatig"):
        """Noodstop: niets meer kopen en alles intrekken wat eventueel open staat."""
        self.halt = f"noodstop ({why})"; self.stop_file.parent.mkdir(parents=True, exist_ok=True); self.stop_file.write_text(f"{time.time():.0f} {why}\n")
        for _ in range(3):
            try: await self.x.cancel_all(); return not await self.x.open_orders()
            except Exception as ex: logger.warning(f"intrekken: {type(ex).__name__}"); await asyncio.sleep(1)
        return False
