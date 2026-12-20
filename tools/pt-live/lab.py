#!/usr/bin/env python3
"""Vergelijkt versies van de strategie met nepgeld, zo echt mogelijk. Kan nooit echt handelen.

Elke versie gebruikt de uitvoering van de live bot (bot/pf_live.py) en dezelfde beslisregels, op dezelfde live orderboeken.
Alleen de beurs is nagebootst (SimExchange), met de tijden die op 19 dec 2026 bij echte orders gemeten zijn:
  order aan de beurt na ca. 0,28 s (reis + wachttijd van predict.fun), orderboek komt 0,18 s later bij ons binnen,
  afwijzing bekend na ca. 1,2 s, bevestigde koop/verkoop na ca. 3 s. Uitslag en uitbetaling: pas als de blockchain hem heeft.
Er wordt een weggooisleutel zonder geld gebruikt; er gaat geen order naar predict.fun.
"""
import asyncio
import json
import os
import random
import sys
import time
from dataclasses import replace
from decimal import Decimal as D
from pathlib import Path
from types import SimpleNamespace as NS

from loguru import logger

import bot.pf_live as L
from bot import updown as U
from bot.analyzer import MarketAnalyzer
from bot.models import BotStats, Side
from bot.pf_api_client import PredictLegacyApiError
from bot.position_manager import PositionManager
from bot.risk_manager import RiskManager

WEI = L.WEI
MATCH_S, BOOK_LAG_S = 0.28, 0.18
FAIL_COOLDOWN_S = 3.0                      # gelijk aan main.py
OUT = Path(os.environ.get("LAB_OUT", "out"))

# naam, uitleg, instellingen: min_ask / edge / blend (gewicht van de markt) / lock (vroeg verkopen)
VARIANTS = [
    ("1", "Huidige strategie", {}),
    ("2", "Niet vroeg verkopen bij +30%", dict(lock=0.0)),
    ("3", "Niet kopen onder 30 cent", dict(min_ask=0.30)),
    ("4", "Voordeel minstens 10%", dict(edge=0.10)),
    ("5", "Markt telt voor een kwart mee", dict(blend=0.25)),
    ("6", "Punt 3 + 4 + 5", dict(min_ask=0.30, edge=0.10, blend=0.25)),
    ("7", "Alles samen", dict(min_ask=0.30, edge=0.10, blend=0.25, lock=0.0)),
    ("8", "Punt 2 + 3", dict(min_ask=0.30, lock=0.0)),
    ("9", "Punt 3 + 5", dict(min_ask=0.30, blend=0.25)),
    ("10", "Alleen kopen vanaf 50 cent", dict(min_ask=0.50)),
]


def fee(price: D, shares: D, bps: D) -> D:
    return shares * bps / 10000 * min(price, 1 - price)


class SimExchange:
    """Beurs + blockchain voor één versie. Vult alleen uit het echte orderboek van dat moment; alles of niets."""

    def __init__(self, feed, payouts, usdt_wei: int, tokens=None, rnd=None, speed=1.0):
        self.feed, self.payouts, self.usdt, self.tokens = feed, payouts, usdt_wei, dict(tokens or {})
        self.markets, self.orders, self.cond = {}, {}, {}
        self.rnd, self.speed = rnd or random.Random(), speed
        self._tasks = set()

    def know(self, m):
        self.markets[int(m.token_id_yes)], self.markets[int(m.token_id_no)] = (m, Side.YES), (m, Side.NO)
        self.cond[m.condition_id] = (int(m.token_id_yes), int(m.token_id_no)) if self.feed._poly.up_is_yes.get(str(m.id), True) \
            else (int(m.token_id_no), int(m.token_id_yes))

    # ── beurs ───────────────────────────────────────────────────────────
    async def submit_order(self, payload):
        o = payload["data"]["order"]
        rec = {"o": o, "price": int(payload["data"]["pricePerShare"]), "status": "OPEN"}
        assert o["hash"] not in self.orders, "zelfde order twee keer verstuurd"
        self.orders[o["hash"]] = rec
        t = asyncio.create_task(self._work(rec)); self._tasks.add(t); t.add_done_callback(self._tasks.discard)
        await asyncio.sleep(self.rnd.uniform(0.25, 0.28) * self.speed)

    async def _work(self, rec):
        await asyncio.sleep((MATCH_S + BOOK_LAG_S + self.rnd.uniform(-0.02, 0.04)) * self.speed)
        fill = self.match(rec)
        if fill is None:
            await asyncio.sleep(self.rnd.uniform(0.45, 0.65) * self.speed)
            rec["status"] = "CANCELLED"
            return
        await asyncio.sleep(self.rnd.uniform(1.3, 2.4) * self.speed)           # bevestiging op de blockchain
        shares, cash = fill
        tok = int(rec["o"]["tokenId"])
        self.tokens[tok] = self.tokens.get(tok, 0) + shares
        self.usdt += cash
        rec.update(status="FILLED", cash=cash, n=abs(shares))

    def match(self, rec):
        """(verandering aandelen, verandering USDT) of None. Het boek is dat van het moment dat de order aan de beurt is."""
        o = rec["o"]
        known = self.markets.get(int(o["tokenId"]))
        book = self.feed.orderbook(*known) if known else None
        if not book or time.time() >= known[0].start_ts + known[0].window_s:
            return None
        bps, maker, least = D(o["feeRateBps"]), D(int(o["makerAmount"])) / WEI, D(int(o["takerAmount"])) / WEI
        buy = int(o["side"]) == 0
        want = maker / (D(rec["price"]) / WEI) if buy else maker
        got = cash = fees = D(0)
        for price, size in (book["asks"] if buy else book["bids"]):
            n = min(size, want - got)
            if buy:
                n = min(n, (maker - cash) / price)
            if n <= 0:
                break
            got, cash, fees = got + n, cash + n * price, fees + fee(price, n, bps) / (price if buy else 1)
        if buy:
            if got < least or got <= 0:
                return None
            return int((got - fees) * WEI), -int(cash * WEI)
        if got < want * D("0.999999") or cash < least:
            return None
        return -int(o["makerAmount"]), int((cash - fees) * WEI)

    async def get_order_by_hash(self, h):
        if h not in self.orders:
            raise PredictLegacyApiError("onbekend", status=404)
        return {"order": {"hash": h}, "status": self.orders[h]["status"]}

    async def get_open_orders(self, **_):
        return {"data": [], "cursor": None}

    async def _request(self, method, path, params=None):
        h = params["orderHashes"]
        r = self.orders.get(h, {})
        return 200, {"data": [{"transactionHash": h, "amountFilled": str(r["n"]), "taker": {"hash": h, "fee": {}}}] if "n" in r else []}

    # ── blockchain ──────────────────────────────────────────────────────
    async def usdt_balance(self): return self.usdt
    async def gas_balance(self): return WEI
    async def token_balance(self, t): return self.tokens.get(int(t), 0)
    async def approvals(self): return 2 ** 255, True
    async def usdt_flow(self, h): return self.orders[h]["cash"]
    async def payout(self, c): return await self.payouts(c)

    async def redeem(self, cond, idx):
        await asyncio.sleep(3 * self.speed)
        a, b, den = await self.payouts(cond)
        tok = self.cond[cond][idx - 1]
        self.usdt += self.tokens.get(tok, 0) * (a, b)[idx - 1] // den
        self.tokens[tok] = 0
        return NS(success=True)


class Payouts:
    """Echte uitslagen van BNB Chain, één keer gelezen voor alle versies samen."""

    def __init__(self, read): self.read, self.done, self.busy = read, {}, {}

    async def __call__(self, cond):
        if cond in self.done:
            return self.done[cond]
        t = self.busy.get(cond)
        if t is None:
            t = self.busy[cond] = asyncio.create_task(self.read(cond))
            t.add_done_callback(lambda _: asyncio.get_running_loop().call_later(2.5, self.busy.pop, cond, None))
        hit = await asyncio.shield(t)
        if hit:
            self.done[cond] = hit
            if len(self.done) > 500:
                self.done.pop(next(iter(self.done)))
        return hit


class Variant:
    def __init__(self, key, name, opt, cfg, feed, builder, identity, payouts, out: Path):
        self.key, self.name, self.opt = key, name, opt
        self.cfg = cfg.model_copy(update=dict(fast_min_edge=opt.get("edge", cfg.fast_min_edge),
                                              lock_profit_pct=opt.get("lock", cfg.lock_profit_pct)))
        self.store = L.TradeStore(out / f"v{key}.sqlite3")
        self.log = out / f"v{key}.jsonl"
        held = [t for t in self.store.unfinished() if t.state != L.BUYING]
        spent = sum(t.cost_wei for t in held)
        self.x = SimExchange(feed, payouts, int(self.cfg.initial_capital * WEI) + self.store.totals()[2] - spent,
                             {t.token_id: t.shares_wei for t in held})
        for t in self.store.unfinished():
            self.x.know(t.market)
        auth = NS(login=self._nothing)
        self.ex = L.LiveExecutor(config=self.cfg, feed=feed, api=self.x, auth=auth, chain=self.x, builder=builder,
                                 identity=identity, store=self.store)
        self.an, self.risk = MarketAnalyzer(self.cfg), RiskManager(self.cfg)
        self.pm = PositionManager(self.cfg, self.ex)
        self.pm.resolver = self.ex.resolve
        self.stats = BotStats(current_capital=self.cfg.initial_capital)
        self.pending, self.fail_until, self.bg = {}, {}, set()
        self.tries = self.misses = 0
        self.why = {}                                  # waarom een koop niet doorging

    async def _nothing(self): pass

    async def start(self):
        for p in await self.ex.start():
            self.pm.add_position(p)
        n, wins, realized = self.store.totals()
        self.stats.total_trades, self.stats.winning_trades, self.stats.total_pnl = n, wins, realized / WEI
        self.stats.current_capital += realized / WEI
        self.traded = self.store.traded_market_ids(time.time() - 7200)
        for t in self.ex.resuming:
            self.pending[t.market.id] = t.limit_wei / WEI
            self.spawn(self._resume(t))
        self.spawn(self._settle())

    def spawn(self, coro):
        t = asyncio.create_task(coro); self.bg.add(t); t.add_done_callback(self._ended)

    def _ended(self, t):
        self.bg.discard(t)
        if not t.cancelled() and t.exception():
            logger.error(f"versie {self.key}: {type(t.exception()).__name__}: {t.exception()}")

    def rec(self, kind, p, reason=""):
        m = p.market
        row = {"t": time.time(), "kind": kind, "id": p.id, "asset": m.asset, "tf": (m.category or "").replace("updown-", ""), "slug": m.slug,
               "side": "Up" if p.side == Side.YES else "Down", "entry": p.entry_price, "cost": round(p.size_usdc, 4), "p_up": m.p_model_yes}
        if kind == "close":
            row.update(exit=p.exit_price, pnl=round(p.realized_pnl, 4), reason=reason)
        with open(self.log, "a") as fh:
            fh.write(json.dumps(row, default=str) + "\n")

    async def _resume(self, t):
        try:
            r = await self.ex.finish_buy(t)
            if r.success:
                self.pm.add_position(r.position)
        finally:
            self.pending.pop(t.market.id, None)

    async def _settle(self):
        while True:
            try:
                self._closed(await self.pm.settle_due(self.stats))
            except asyncio.CancelledError:
                raise
            except Exception as ex:
                logger.warning(f"versie {self.key} afrekenen: {type(ex).__name__}")
            await asyncio.sleep(1.0)

    def _closed(self, ps):
        for p in ps:
            self.rec("close", p, self.pm.last_reason.get(p.id, "CLOSE"))

    async def _enter(self, opp, size):
        try:
            self.tries += 1
            r = await self.ex.execute(opp, size)
            if r.success and r.position:
                self.pm.add_position(r.position)
                self.rec("open", r.position)
            else:
                self.misses += 1
                w = str(r.error)[:70]; self.why[w] = self.why.get(w, 0) + 1
                self.traded.discard(opp.market.id)
                self.fail_until[opp.market.id] = time.time() + FAIL_COOLDOWN_S
        finally:
            self.pending.pop(opp.market.id, None)

    async def _close(self, items):
        self._closed(await self.pm.close_items(items, self.stats))

    def view(self, m):
        """Versie met 'de markt telt mee': de kans schuift een stuk naar het midden van bied- en laatprijs."""
        w = self.opt.get("blend", 0.0)
        if not w or m.p_model_yes is None or m.yes_bid is None or not 0 < m.yes_price < 1:
            return m
        return replace(m, p_model_yes=(1 - w) * m.p_model_yes + w * (m.yes_bid + m.yes_price) / 2)

    def step(self, markets):
        """Zelfde volgorde als main.py: prijzen, kansen, risico, kopen, verkopen."""
        ms = [self.view(m) for m in markets]
        for m in markets:
            self.x.know(m)
        self.pm.refresh_prices(ms)
        now, low = time.time(), self.opt.get("min_ask", 0.0)
        opps = [o for o in self.an.find_opportunities(ms, {}, {})
                if o.market.id not in self.traded and self.fail_until.get(o.market.id, 0) <= now and o.bet_price >= low - 1e-9]
        self.risk.pending_usdc, self.risk.pending_count = sum(self.pending.values()), len(self.pending)
        if opps and not self.ex.entries_blocked():
            for o in self.risk.filter_opportunities(opps, self.pm.open_positions(), self.stats):
                size = o._bet_size
                self.traded.add(o.market.id)
                self.pending[o.market.id] = size
                self.spawn(self._enter(o, size))
        items = self.pm.plan()
        planned = {p.id for p, _, _ in items}
        items += [(p, "RESUMED_SELL", None) for p in self.ex.unfinished_sells(self.pm._idle()) if p.id not in planned]
        if items:
            self.spawn(self._close(items))

    def summary(self):
        rows = []
        if self.log.exists():
            rows = [r for r in map(json.loads, open(self.log)) if r["kind"] == "close"]
        pnl = [r["pnl"] for r in rows]
        n, tot = len(pnl), sum(pnl)
        sd = (sum((x - tot / n) ** 2 for x in pnl) / (n - 1)) ** 0.5 if n > 1 else 0.0
        curve, c = [0.0], 0.0
        for x in pnl:
            c += x; curve.append(round(c, 2))
        step = max(1, len(curve) // 60)
        return {"k": self.key, "name": self.name, "n": n, "wins": sum(x > 0 for x in pnl), "pnl": round(tot, 2),
                "staked": round(sum(r["cost"] for r in rows), 2), "open": len(self.pm.open_positions()), "tries": self.tries, "misses": self.misses,
                "why": self.why, "margin": round(2 * sd * n ** 0.5, 2), "curve": curve[::step] + ([curve[-1]] if (len(curve) - 1) % step else [])}

    async def close(self):
        for t in list(self.bg) + list(self.x._tasks):
            t.cancel()
        await asyncio.gather(*self.bg, return_exceptions=True)
        await self.ex.close()


async def main():
    from config import Config
    from eth_account import Account
    from predict_sdk import ChainId, OrderBuilder
    from bot.pfvenue import PfUpDownFeed

    OUT.mkdir(parents=True, exist_ok=True)
    logger.remove()
    logger.add(str(OUT / "lab.log"), level="WARNING", rotation="5 MB", retention=2)
    cfg = Config(bot_mode="paper")
    L.STOP_FILE = OUT / "STOP"
    L.logger = logger
    key = Account.create()                              # weggooisleutel: hier staat nooit geld op
    identity = NS(mode="EOA", maker_address=key.address, owner_address=key.address, signer=key)
    builder = await asyncio.to_thread(OrderBuilder.make, ChainId.BNB_MAINNET, key)
    chain = L.Chain(builder, key.address, key.address)
    feed, payouts = PfUpDownFeed(cfg), Payouts(chain.payout)
    vs = [Variant(k, n, o, cfg, feed, builder, identity, payouts, OUT) for k, n, o in VARIANTS]
    for v in vs:
        await v.start()
    started = OUT / "started"
    if not started.exists():
        started.write_text(str(time.time()))
    last = 0.0
    try:
        while True:
            await feed.wait_update(0.25)
            t0 = time.monotonic()
            markets = await feed.snapshot()
            for v in vs:
                try:
                    v.step(markets)
                except Exception as ex:
                    logger.exception(f"versie {v.key}: {ex}")
            if time.time() - last > 20:
                last = time.time()
                doc = {"t": last, "started": float(started.read_text()), "markets": len(markets), "loop_ms": round((time.monotonic() - t0) * 1000, 1),
                       "rows": [v.summary() for v in vs]}
                tmp = OUT / "lab.json.tmp"; tmp.write_text(json.dumps(doc)); tmp.replace(OUT / "lab.json")
            await asyncio.sleep(max(0.0, cfg.react_min_interval_ms / 1000 - (time.monotonic() - t0)))
    finally:
        for v in vs:
            await v.close()
        await feed.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
