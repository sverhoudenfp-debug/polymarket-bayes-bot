"""Strategie 4 live: beide platforms nagemaakt, echte software en handtekeningen, niets gaat naar buiten."""
import asyncio
import dataclasses
import json
import random
import time
from contextlib import asynccontextmanager
from decimal import Decimal as D
from types import SimpleNamespace as NS

import pytest

pytest.importorskip("polymarket")
import bot.pf_live as L
import nieuw as N
import pair_live as Q
import pm_live as P
from bot import updown as U
from bot.models import Side
from bot.pf_account import build_predict_order_builder
from tests.test_pf_executor import _predict_identity
from tests.test_pf_live import World, market
from tests.test_pm_live import DN, UP, world as pm_world

WEI = 10 ** 18


class Feed:
    """predict.fun-boek van Up: vraag- en biedprijzen; Down is het spiegelbeeld."""
    def __init__(self): self._poly = NS(up_is_yes={}); self.b = {}
    def set(self, m, bid, ask, size=400): self.b[m.id] = ([(bid, size), (round(bid - .01, 2), size)], [(ask, size), (round(ask + .01, 2), size)])
    def book(self, mk): x = self.b.get(mk); return N.Book(*x) if x else None
    def orderbook(self, m, side):
        x = self.b.get(m.id)
        if not x: return None
        f = lambda l, inv: [((1 - D(str(p))) if inv else D(str(p)), D(str(s))) for p, s in l]
        return {"asks": f(x[1], 0), "bids": f(x[0], 0), "ts": 1.0} if side == Side.YES else {"asks": f(x[0], 1), "bids": f(x[1], 1), "ts": 1.0}


@asynccontextmanager
async def rig(tmp, monkeypatch, ends_in=200, usdt=200.0, **kw):
    monkeypatch.setattr(L, "STOP_FILE", tmp / "STOP"); monkeypatch.setattr(L, "FLOW_WAITS", (0, .02, .05)); monkeypatch.setattr(N.random, "uniform", lambda a, b: 0)
    async with pm_world(tmp, **kw) as (pm, n):
        ident = _predict_identity(tmp); w, feed, tasks = World(usdt=usdt), Feed(), set()
        ex = L.LiveExecutor(config=NS(initial_capital=200.0, paper_max_slippage=.01), feed=feed, api=w, auth=NS(login=None), chain=w, builder=build_predict_order_builder(ident), identity=ident, store=L.TradeStore(tmp / "t.sqlite3"))
        await ex.refresh_wallet(); ex.api_ok_ts = time.time()
        m = market(1, ends_in); m = dataclasses.replace(m, slug=f"pf-btc-updown-5m-{m.start_ts}", ref_kind="chainlink", ref_price=100.0); U.PF_FEE_BPS[m.id] = 200.0; w.cond_tokens[m.condition_id] = {1: int(m.token_id_yes), 2: int(m.token_id_no)}
        slug = m.slug.removeprefix("pf-")
        r = NS(w=w, n=n, pm=pm, ex=ex, feed=feed, m=m, slug=slug, tasks=tasks, bot3=True)
        r.q = NS(slug=slug, ref_price=100.05, ref_kind="chainlink", token_id_yes=UP, token_id_no=DN, yes_price=.57, no_price=.44, yes_bid=.56, no_bid=.43, yes_ask_size=100, no_ask_size=100)
        def poly(up_ask, dn_ask, size=100):
            r.q.yes_price, r.q.no_price, r.q.yes_bid, r.q.no_bid, r.q.yes_ask_size, r.q.no_ask_size = up_ask, dn_ask, round(1 - dn_ask, 2), round(1 - up_ask, 2), size, size
            for t, a in ((UP, up_ask), (DN, dn_ask)): n.asks[t] = [(D(str(a)), D(size))]
            n.bids[UP], n.bids[DN] = [(D(str(r.q.yes_bid)), D(size))], [(D(str(r.q.no_bid)), D(size))]
        r.poly = poly; poly(.57, .44); feed.set(m, .50, .51)          # Up 0,51 op predict.fun + Down 0,44 op Polymarket
        def spawn(c): t = asyncio.create_task(c); tasks.add(t); t.add_done_callback(tasks.discard)
        async def gb(mk): return feed.book(mk)
        (tmp / "out").mkdir(exist_ok=True)
        def make():
            led = Q.Ledger(tmp / "pair.db"); a = N.Account("4live", "", "", tmp / "out"); leg = Q.PfLeg(ex, led, lambda: r.bot3); leg.POLL = (.03,) * 400
            s = Q.LivePair(a, None, gb, lambda x: r.q, spawn, leg, pm, led, tmp / "STOP", claim_pm=False); s.base = {"BTC": (0.0, time.time())}; s.RETRY_S = 1.0; s.PAUSE = 0.05; r.s, r.a, r.leg, r.led = s, a, leg, led; return s
        r.make = make; await make().start()
        async def step(k=1, wait=True):
            for _ in range(k):
                r.s.step(slug, m, r.q, feed.book(m.id), time.time()); await asyncio.sleep(.03)
                while wait and tasks: await asyncio.gather(*list(tasks), return_exceptions=False)
        r.step = step; await step()                                   # eerste stap: markt voorbereiden
        yield r


def run(c): return asyncio.run(asyncio.wait_for(c, 60))


def books_ok(r):
    """Logboek = wat er echt op beide platforms staat, en het geld klopt."""
    p = r.a.pos.get(r.slug) or {"yes": 0, "no": 0, "flow": 0}
    up = r.w.tokens.get(int(r.m.token_id_yes), 0) + r.w.tokens.get(int(r.m.token_id_no), 0)
    assert p["yes"] == pytest.approx(up / WEI, abs=1e-6) and p["no"] == pytest.approx((r.n.have[UP] + r.n.have[DN]) / 1e6, abs=1e-3)
    spent = (200 * WEI - r.w.usdt) / WEI + (100e6 - r.n.cash) / 1e6
    assert p["flow"] == pytest.approx(-spent, abs=2e-3) and r.a.cash == pytest.approx(200 - spent, abs=2e-3)


def test_paar_kopen(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            await r.step(); p = r.a.pos[r.slug]
            assert p["up"] and p["pairs"] == 1 and p["yes"] == pytest.approx(15, abs=.15) and p["no"] == pytest.approx(p["yes"], abs=.35) and r.n.have[DN] > 14e6 and r.n.have[UP] == 0 and r.w.tokens[int(r.m.token_id_yes)] > 0
            books_ok(r); await asyncio.sleep(.06); await r.step(); books_ok(r); assert r.a.pos[r.slug]["pairs"] == 2 and r.w.submits == 2                     # vaker in dezelfde ronde
    run(t())


def test_andere_kant(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.q.ref_price = 99.95; r.poly(.44, .57); r.feed.set(r.m, .49, .50); await r.step()                                                         # Down 0,51 hier + Up 0,44 daar
            assert not r.a.pos[r.slug]["up"] and r.n.have[UP] > 14e6 and r.w.tokens[int(r.m.token_id_no)] > 0; books_ok(r)
    run(t())


@pytest.mark.parametrize("mode", ["leeg", "weiger400"])
def test_eerste_koop_mislukt_kost_niets(tmp_path, monkeypatch, mode):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.w.mode = mode; await r.step(); assert not r.a.pos and not r.n.posts and r.a.n["misses"] == 1 and r.a.cash == 200 and not r.led.loose()
    run(t())


def test_eerste_koop_antwoord_kwijt(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.w.mode = "timeout_wel"; await r.step(); assert r.a.pos[r.slug]["pairs"] == 1 and r.w.submits == 1; books_ok(r)
    run(t())


@pytest.mark.parametrize("plan", [["weg_na"], ["500_na"], ["weg_voor"], ["druk"], ["herstart", "ok"]])
def test_storing_bij_tweede_koop(tmp_path, monkeypatch, plan):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.n.plan = plan; await r.step(); books_ok(r); p = r.a.pos[r.slug]
            assert abs(p["yes"] - p["no"]) < 1.0 and len({x[2] for x in r.n.posts}) == len(r.n.posts)                                                  # nooit een half paar, nooit dubbel
    run(t())


def test_tweede_koop_te_duur_dan_terugverkopen(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            real = r.ex._submit
            async def sub(p, l): r.poly(.45, .56); return await real(p, l)
            r.ex._submit = sub; await r.step(); p = r.a.pos[r.slug]
            assert p["stop"] and p["yes"] < .01 and p["no"] == 0 and not r.n.posts and -1.2 < p["flow"] < 0; books_ok(r)
            r.ex._submit = real; r.poly(.57, .44); await asyncio.sleep(.06); await r.step(2); assert r.w.submits == 2                                    # deze ronde niet nog eens
    run(t())


def test_match_gemeld_maar_blockchain_mislukt(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.w.mode = "leeg"; real = r.ex._submit
            async def sub(p, l):
                h = p["data"]["order"]["hash"]; x = await real(p, l); r.w.orders[h]["status"] = "OPEN"; r.leg.on_event({"orderHash": h, "type": "orderTransactionSubmitted"}); asyncio.get_running_loop().call_later(.5, r.leg.on_event, {"orderHash": h, "type": "orderTransactionFailed"}); return x
            r.leg.DEAD_S = .5; r.ex._submit = sub; await r.step(); p = r.a.pos[r.slug]
            assert p["yes"] == 0 and p["no"] < .02 and p["stop"] and [x[0] for x in r.n.posts] == ["FOK", "FAK"]; books_ok(r)                           # tweede koop weer verkocht
    run(t())


def test_snelle_melding_start_tweede_koop_eerder(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.w.settle = 1.0; real, times = r.ex._submit, []
            async def sub(p, l):
                x = await real(p, l); times.append(time.time()); r.leg.on_event({"orderHash": p["data"]["order"]["hash"].upper().replace("0X", "0x"), "type": "orderTransactionSubmitted"}); return x
            async def buy(*a, _b=r.pm.buy): times.append(time.time()); return await _b(*a)
            r.ex._submit = sub; r.pm.buy = buy; await r.step(); assert times[1] - times[0] < .3 and r.a.pos[r.slug]["pairs"] == 1; books_ok(r)
    run(t())


def test_polymarket_afrekening_mislukt(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            async def fail(row, within=60): r.pm.s.set(row, state="EMPTY", shares=D(0), usd=D(0), fee=D(0), settled="FAILED"); r.n.have[DN] = 0; r.n.cash = 100 * 10 ** 6; return "FAILED"
            r.pm.settle = fail; await r.step(); p = r.a.pos[r.slug]; assert p["stop"] and p["yes"] < .01 and p["no"] == 0; books_ok(r)
    run(t())


def test_onder_een_dollar_beginnen_we_niet(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.poly(.96, .06); r.feed.set(r.m, .87, .88); await r.step(2); assert r.w.submits == 0 and not r.a.pos
            r.poly(.93, .08); await r.step(); assert r.w.submits == 1
    run(t())


def test_noodstop_bot3_en_halt(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            (tmp_path / "STOP").write_text("x"); await r.step(2); assert r.w.submits == 0 and "noodstop" in r.s.note; (tmp_path / "STOP").unlink()
            r.bot3 = False; await r.step(2); assert r.w.submits == 0 and "Bot 3" in r.s.note; r.bot3 = True
            r.pm.halt = "test"; await r.step(2); assert r.w.submits == 0; r.pm.halt = ""; await r.step(); assert r.w.submits == 1
    run(t())


def test_noodstop_tussen_de_twee_kopen(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            real = r.ex._submit
            async def sub(p, l): x = await real(p, l); (tmp_path / "STOP").write_text("x"); return x
            r.ex._submit = sub; await r.step(); p = r.a.pos[r.slug]; assert not r.n.posts and p["yes"] < .01; books_ok(r)
    run(t())


@pytest.mark.parametrize("where", ["na_eerste", "tijdens_tweede"])
def test_crash_en_herstart(tmp_path, monkeypatch, where):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            async def crash(*a): raise asyncio.CancelledError
            if where == "na_eerste": r.s.hedge = crash
            else:
                real = r.pm.x.post
                async def post(o): await real(o); raise asyncio.CancelledError
                r.pm.x.post = post
            r.s.step(r.slug, r.m, r.q, r.feed.book(r.m.id), time.time()); await asyncio.sleep(1.0); await asyncio.gather(*list(r.tasks), return_exceptions=True)
            if where != "na_eerste": r.pm.x.post = real
            r.pm.s.db.close(); r.led.db.close(); (tmp_path / "out" / "s4live.json").unlink(missing_ok=True)                                              # ook het scorebestand kwijt
            r.pm = r.n.new(); assert all(ok for ok, _ in await r.pm.start())
            s = r.make(); s.pm = r.pm; await s.start([r.m]); await asyncio.gather(*list(r.tasks)); p = r.a.pos[r.slug]; books_ok(r)
            assert (p["yes"] < .01 and p["stop"]) if where == "na_eerste" else abs(p["yes"] - p["no"]) < 1
    run(t())


@pytest.mark.parametrize("a,b,why", [(1, 1, "uitslag"), (0, 0, "uitslag"), (1, 0, "beide gewonnen"), (0, 1, "beide verloren")])
def test_uitslag(tmp_path, monkeypatch, a, b, why):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            await r.step(); p = dict(r.a.pos[r.slug]); r.a.pos[r.slug]["end"] = time.time() - 60; r.w.pay[r.m.condition_id] = (a, 1 - a, 1)
            async def get(u, q): return [{"markets": [{"closed": True, "outcomePrices": json.dumps([str(b), str(1 - b)])}]}]
            r.s.http = NS(get=get); before = r.w.usdt; await r.s.results(r.w.payout); await asyncio.gather(*list(r.tasks))
            row = r.a.rows[-1]; assert row["reason"] == why and row["pnl"] == pytest.approx(p["flow"] + p["yes"] * a + p["no"] * (1 - b), abs=1e-3)
            assert (r.w.usdt - before) / WEI == pytest.approx(p["yes"] * a, abs=1e-6) and r.w.redeems == a and not r.pm.s.positions() and not r.led.rounds()
            await r.s.results(r.w.payout); await asyncio.gather(*list(r.tasks)); assert r.w.redeems == a    # niet nog eens ophalen
    run(t())


# ── live = test ────────────────────────────────────────────────────────────
def test_zelfde_beslissingen_als_de_teststrategie(tmp_path, monkeypatch):
    """2.000 willekeurige momenten over 40 rondes: test en live moeten op precies dezelfde momenten hetzelfde kopen."""
    R = random.Random(5); clock = [1_800_000_000.0]; monkeypatch.setattr(N.time, "time", lambda: clock[0]); monkeypatch.setattr(N, "MATCH_S", 0); monkeypatch.setattr(N, "LAG_S", 0); monkeypatch.setattr(N.random, "uniform", lambda a, b: 0)
    async def none(*_): return None
    async def t():
        async def nosleep(s, _r=asyncio.sleep): clock[0] += max(s, 0); await _r(0)
        monkeypatch.setattr(N.asyncio, "sleep", nosleep)
        q, book = {}, {}; log = {"test": [], "live": []}; tasks = {"test": [], "live": []}
        async def gb(mk): return book.get(mk)
        def mk(kind):
            (tmp_path / kind).mkdir(); a = N.Account(kind, "", "", tmp_path / kind); sp = lambda c: tasks[kind].append(asyncio.create_task(c))
            if kind == "test": s = N.PairStrategy(a, None, gb, q.get, sp); s.POLY_S = 0
            else:
                led = Q.Ledger(tmp_path / "l.db"); pf = Q.DryPf(led, gb, 100.0); pm = Q.DryPm(tmp_path / "p.db", q.get, lambda s: .05, 100.0); pf.MATCH = pf.KNOW = pf.NO = pm.WAIT = 0
                s = Q.DryPair(a, None, gb, q.get, sp, pf, pm, led, tmp_path / "STOP"); s.ready = True
            real = s.buy
            async def buy(slug, m, up, edge, g, c2): log[kind].append((slug, up, round(edge, 6), round(g, 6), round(c2, 6), round(clock[0]))); await real(slug, m, up, edge, g, c2)
            s.buy = buy; return s
        S = {k: mk(k) for k in log}
        for rnd in range(40):
            st = int(clock[0] // 300 * 300 + 300); clock[0] = st + 6; m = dataclasses.replace(market(rnd + 1), start_ts=st, window_s=300, slug=f"pf-btc-updown-5m-{st}", ref_kind="chainlink", ref_price=100.0, asset="BTC"); slug = m.slug[3:]
            for x in S.values(): x.a.cash = 200.0; x.a.n["pf"] = x.a.n["pm"] = 100.0                                     # elke ronde gelijk beginnen: anders beslist een cent afronding bij een bijna leeg potje
            S["live"].fund()
            gap = R.choice((-6, -3, 3, 6)); U.PF_FEE_BPS[m.id] = 200.0
            for _ in range(50):
                p = R.randint(20, 80) / 100; e = R.choice((.0, .03, .06, .09)); clock[0] = max(clock[0], st) + 5; now = clock[0]
                book[m.id] = N.Book([(p - .01, R.choice((9, 60)))], [(p, R.choice((9, 60)))]); d = 1 if gap > 0 else -1; o = round(1 - p - e, 2) if d > 0 else round(p - .01 - e, 2)
                y, n = (round(1 - o + .01, 2), o) if d > 0 else (o, round(1 - o + .01, 2))
                q[slug] = NS(slug=slug, ref_price=100 * (1 + gap / 1e4), ref_kind="chainlink", token_id_yes=f"{slug}Y", token_id_no=f"{slug}N", yes_price=y, no_price=n, yes_bid=round(1 - n, 2), no_bid=round(1 - y, 2), yes_ask_size=100, no_ask_size=100)
                if o * 15 < 1.02: continue
                for k, s in S.items(): clock[0] = now; s.base = {"BTC": (0.0, now)}; s.warmed = {slug: True}; k0 = len(log[k]); s.step(slug, m, q[slug], book[m.id], now); [await x for x in tasks[k]]; tasks[k].clear(); s.wait = {slug: now + 20} if len(log[k]) > k0 else s.wait
                clock[0] = now
            y, z = R.choice(((1, 1), (0, 0), (1, 0))); clock[0] = st + 330
            async def get(u, qq): return [{"markets": [{"closed": True, "outcomePrices": json.dumps([str(z), str(1 - z)])}]}]
            async def pay(c): return (y, 1 - y, 1)
            for s in S.values(): s.http = NS(get=get); s.chk = {}; await s.results(pay)
        A, B = S["test"].a, S["live"].a
        assert len(log["test"]) > 200 and log["test"] == log["live"]
        assert len(A.rows) == len(B.rows) and [r["reason"] for r in A.rows] == [r["reason"] for r in B.rows]
        assert sum(r["pnl"] for r in A.rows) == pytest.approx(sum(r["pnl"] for r in B.rows), abs=.02 * len(log["test"]))                                       # alleen afronding op hele centen
    run(t())


def test_beslissen_is_letterlijk_dezelfde_code():
    for k in ("gap", "cost", "learn", "balance", "open_usd", "levels", "pm_fee"): assert k not in vars(Q.LivePair) and k not in vars(Q.DryPair)
    for k in ("N", "EDGE", "MAX_EDGE", "GAP", "GAP_EST", "CAP", "PAUSE", "ROUND_PCT", "MIN_LEFT", "RETRY_S"): assert getattr(Q.LivePair, k) == getattr(N.PairStrategy, k) and k not in vars(Q.LivePair)


def test_repetitie_herstart_en_uitslag(tmp_path, monkeypatch):
    """Repetitie: half paar na een herstart wordt verkocht, geld in de potjes en het totaal blijven gelijk."""
    monkeypatch.setattr(Q.DryPf, "MATCH", 0); monkeypatch.setattr(Q.DryPf, "KNOW", 0); monkeypatch.setattr(Q.DryPm, "WAIT", 0)
    async def t():
        m = dataclasses.replace(market(1, 200), ref_kind="chainlink", ref_price=100.0); m = dataclasses.replace(m, slug=f"pf-btc-updown-5m-{m.start_ts}"); slug = m.slug[3:]; book = N.Book([(.50, 400)], [(.51, 400)])
        q = NS(slug=slug, ref_price=100.05, ref_kind="chainlink", token_id_yes="Y", token_id_no="N", yes_price=.57, no_price=.44, yes_bid=.56, no_bid=.43, yes_ask_size=100, no_ask_size=100); tasks = []
        async def gb(mk): return book
        def make():
            a = N.Account("4L", "", "", tmp_path); led = Q.Ledger(tmp_path / "a.db"); s = Q.DryPair(a, None, gb, lambda x: q, lambda c: tasks.append(asyncio.create_task(c)), Q.DryPf(led, gb, 0.0), Q.DryPm(tmp_path / "b.db", lambda x: q, lambda x: .05, 0.0), led, tmp_path / "STOP"); s.base = {"BTC": (0.0, time.time())}; return s
        s = make(); await s.start()
        for _ in range(2): s.step(slug, m, q, book, time.time()); [await x for x in tasks]; tasks.clear()
        p = s.a.pos[slug]; assert p["pairs"] == 1 and s.a.n["pf"] == 100 and sum((s.pf.cash, float(s.pm.cash))) == pytest.approx(s.a.cash, abs=1e-6)
        await s.pf.buy(m, True, 7.0, .6, slug); s.a.cash -= 0; s2 = make(); s2.a.n["pf"] = s.pf.cash; s2.a.n["pm"] = float(s.pm.cash); await s2.start([m]); [await x for x in tasks]; tasks.clear()
        p = s2.a.pos[slug]; assert p["stop"] and abs(p["yes"] - p["no"]) < 1 and s2.pf.cash + float(s2.pm.cash) == pytest.approx(s2.a.cash, abs=1e-6)
        p["end"] = time.time() - 60
        async def get(u, qq): return [{"markets": [{"closed": True, "outcomePrices": '["1","0"]'}]}]
        async def pay(c): return (1, 0, 1)
        s2.http = NS(get=get); await s2.results(pay); n = s2.a.n; assert not s2.a.pos and n["pf"] + n["pm"] == pytest.approx(s2.a.cash, abs=1e-6)
    run(t())
