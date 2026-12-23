"""Vooraf-bot tegen een nagemaakte beurs, blockchain en Telegram. Er gaat niets naar buiten."""
import asyncio
import dataclasses
import json
import random
import time
from contextlib import asynccontextmanager
from decimal import Decimal as D
from types import SimpleNamespace as NS

import pytest

import bot.pf_live as L
import vooraf as V
import vooraf_tg as T
from bot import updown as U
from bot.models import Side
from bot.pf_account import build_predict_order_builder
from bot.pf_api_client import PredictLegacyApiError, PredictLegacySubmissionOutcomeUnknown
from tests.test_pf_executor import _predict_identity
from tests.test_pf_live import World, market

WEI = 10 ** 18


class W2(World):
    """De beurs uit de Bot 3-tests, met wachtende limietorders erbij."""
    lmode, lock, dups = "ok", 0, 0

    async def submit_order(self, p):
        d = p["data"]; o = d["order"]
        if d["strategy"] != "LIMIT": return await super().submit_order(p)
        assert "isFillOrKill" not in d and o["side"] == 0 and int(o["expiration"]) > time.time() + 120 and int(o["makerAmount"]) * WEI == int(d["pricePerShare"]) * int(o["takerAmount"])
        if self.lmode == "weiger": raise PredictLegacyApiError("x", status=400, body={"error": "create_order_min_order_value_not_met"})
        if self.lmode == "kwijt": raise PredictLegacySubmissionOutcomeUnknown("timeout")
        assert o["hash"] not in self.orders
        self.dups += any(r.get("lim") and r["status"] == "OPEN" and r["o"]["tokenId"] == o["tokenId"] for r in self.orders.values())
        self.orders[o["hash"]] = {"o": o, "status": "OPEN", "lim": 1, "got": 0}
        if self.lmode == "kwijt_wel": raise PredictLegacySubmissionOutcomeUnknown("timeout")

    def open_limits(self): return [h for h, r in self.orders.items() if r.get("lim") and r["status"] == "OPEN"]

    def fill(self, h, share=1.0):
        r = self.orders[h]; o = r["o"]; assert r["status"] == "OPEN"
        n = min(int(int(o["takerAmount"]) * share), int(o["takerAmount"]) - r["got"]); r["got"] += n; tok = int(o["tokenId"])
        self.usdt -= int(o["makerAmount"]) * n // int(o["takerAmount"]); self.tokens[tok] = self.tokens.get(tok, 0) + n
        if r["got"] >= int(o["takerAmount"]): r["status"] = "FILLED"

    async def _request(self, method, path, params=None, json_body=None):
        if path != "/orders/remove-by-hash": return await super()._request(method, path, params)
        out = {"success": True, "removed": [], "noop": [], "rejected": []}
        for h in json_body["data"]["hashes"]:
            r = self.orders.get(h)
            if self.lock: self.lock -= 1; out["rejected"].append(h)
            elif r and r["status"] == "OPEN": r["status"] = "CANCELLED"; out["removed"].append(h)
            else: out["noop"].append(h)
        return 200, out


class Feed:
    def __init__(self): self._poly = NS(up_is_yes={}); self.b, self.ms = {}, []
    def set(self, m, bid, ask, size=400): ask = round(ask, 2); self.b[m.id] = ([(bid, size), (round(bid - .01, 2), size)], [(ask, size), (round(ask + .01, 2), size)])
    def orderbook(self, m, side):
        x = self.b.get(m.id)
        if not x: return None
        f = lambda l, inv: [((1 - D(str(p))) if inv else D(str(p)), D(str(s))) for p, s in l]
        return {"asks": f(x[1], 0), "bids": f(x[0], 0), "ts": 1.0} if side == Side.YES else {"asks": f(x[0], 1), "bids": f(x[1], 1), "ts": 1.0}
    def coming(self, a, tf, n): return [m for m in self.ms if m.asset == a and m.category == f"updown-{tf}" and m.start_ts > time.time()][:n]


def mk(i, starts_in=200, asset="BTC", w=300):
    st = int(time.time()) + starts_in; m = market(i, 0)
    return dataclasses.replace(m, start_ts=st, window_s=w, asset=asset, category=f"updown-{w // 60}m", slug=f"pf-{asset.lower()}-updown-{w // 60}m-{i}-{st}")


@asynccontextmanager
async def rig(tmp, monkeypatch, kind="echt", n=1, usdt=200.0, s=None, bid=.49, ask=.50, starts_in=200):
    monkeypatch.setattr(L, "STOP_FILE", tmp / "STOP"); monkeypatch.setattr(L, "FLOW_WAITS", (0, .02, .05)); monkeypatch.setattr(V.LiveSide, "POLL", (.03,) * 400)
    slp = asyncio.sleep; monkeypatch.setattr(V.asyncio, "sleep", lambda t, *a: slp(min(t, .03)))
    ident = _predict_identity(tmp); w, feed = W2(usdt=usdt), Feed(); r = NS(w=w, feed=feed, said=[], bot3=True, s=s or V.Settings())
    ex = L.LiveExecutor(config=NS(initial_capital=200.0, paper_max_slippage=.01), feed=feed, api=w, auth=NS(login=None), chain=w, builder=build_predict_order_builder(ident), identity=ident, store=L.TradeStore(tmp / "t.sqlite3"))
    await ex.refresh_wallet(); ex.api_ok_ts = time.time(); r.ex = ex
    for i in range(n):
        m = mk(i + 1, starts_in + 300 * i); feed.ms.append(m); feed.set(m, bid, ask); U.PF_FEE_BPS[m.id] = 200.0; w.cond_tokens[m.condition_id] = {1: int(m.token_id_yes), 2: int(m.token_id_no)}
    r.m = feed.ms[0]

    def make():
        led = V.Book(tmp / f"{kind}.db"); side = V.LiveSide(ex, led, lambda: r.bot3) if kind == "echt" else V.DrySide(led, feed, w.payout)
        if kind == "nep": side.reset()
        e = V.Engine(side, feed, led, lambda: r.s, w.payout, lambda t, i=False: r.said.append(t), tmp / "STOP"); e.LOOK_S = e.RETRY_S = 0; e.on = True; r.e, r.l, r.x = e, led, side; return e
    r.make = make; make(); await r.e.money()

    async def step(k=1):
        for _ in range(k):
            r.e.wait.clear(); r.e.checked.clear(); r.e.step()
            while r.e.tasks: await asyncio.gather(*list(r.e.tasks), return_exceptions=True)
            await ex.refresh_wallet(); await r.e.money()
    r.step = step

    def shift(sec):
        """Tijd vooruit: alle rondes sec eerder."""
        for x in feed.ms: x.start_ts -= sec
        for q in r.l.rounds("1=1"): i = json.loads(q["info"]); i["m"]["start_ts"] -= sec; r.l.info(q["slug"], m=i["m"])
    r.shift = shift
    yield r


def run(c): return asyncio.run(asyncio.wait_for(c, 90))


def honest(r):
    """Logboek = blockchain, tot op de cent."""
    for q in r.l.rounds():
        i = json.loads(q["info"]); a, b, *_ = r.l.pos(q["slug"]); y, n = (r.w.tokens.get(int(i["m"][k]), 0) / WEI for k in ("token_id_yes", "token_id_no"))
        assert (a, b) == pytest.approx((y, n) if i["up"] else (n, y), abs=1e-6)
    flow = sum(r.l.pos(q["slug"])[2] for q in r.l.rounds()); done = sum(x["pnl"] for x in r.l.done())
    assert r.w.usdt / WEI == pytest.approx(200 + flow + done, abs=.03) and r.w.dups == 0


def test_paar_van_begin_tot_uitbetaling(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            await r.step(); a, b, flow, hold = r.l.pos(r.m.slug); assert a == pytest.approx(15, abs=.03) and b == 0 and hold == pytest.approx(7.2) and flow == pytest.approx(-7.66, abs=.02)
            o = r.w.orders[r.w.open_limits()[0]]["o"]; assert o["tokenId"] == str(r.m.token_id_no) and o["makerAmount"] == str(int(7.2 * WEI)) and o["takerAmount"] == str(15 * WEI) and int(o["expiration"]) == r.m.start_ts + 300; honest(r)
            await r.step(3); assert r.w.submits == 1 and len(r.w.open_limits()) == 1                                       # één keer, niet vaker
            r.w.fill(r.w.open_limits()[0]); await r.step(); assert "Vaste winst" in r.said[-1]; honest(r)
            r.shift(600); await r.step(); assert not r.l.done(); r.w.pay[r.m.condition_id] = (0, 1, 1); await r.step(); d = r.l.done()[0]
            assert d["how"] == "paar" and d["pnl"] == pytest.approx(15 - 7.2 - 7.66, abs=.05); before = r.w.usdt; await r.e.claims(); assert r.w.usdt - before == 15 * WEI and r.w.redeems == 1
            await r.e.claims(); assert r.w.redeems == 1 and not r.l.rounds("claim_pf=0"); honest(r)
    run(t())


@pytest.mark.parametrize("up,pnl", [(1, 15 - 7.66), (0, -7.66)])
def test_limiet_nooit_gevuld(tmp_path, monkeypatch, up, pnl):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            await r.step(); h = r.w.open_limits()[0]; r.shift(520); r.w.orders[h]["status"] = "EXPIRED"; r.w.pay[r.m.condition_id] = (up, 1 - up, 1); await r.step(2)
            assert r.l.done()[0]["pnl"] == pytest.approx(pnl, abs=.05) and r.e.used() == 0; await r.e.claims(); honest(r)
    run(t())


@pytest.mark.parametrize("kw,shift,bid,quits", [({"wait": 0}, 201, .49, 1), ({"wait": 60}, 230, .49, 0), ({"wait": 60}, 262, .49, 1), ({"stop": 10}, 210, .40, 1), ({"stop": 10}, 210, .45, 0), ({}, 400, .10, 0)])
def test_opgeven(tmp_path, monkeypatch, kw, shift, bid, quits):
    async def t():
        async with rig(tmp_path, monkeypatch, s=V.Settings(**kw)) as r:
            await r.step(); r.shift(shift); r.feed.set(r.m, bid, bid + .01); await r.step(2); a, b, flow, hold = r.l.pos(r.m.slug)
            assert (a < .01 and hold == 0 and not r.w.open_limits()) if quits else (a > 14 and hold > 7); honest(r)
            await r.step(2); assert r.w.submits == 1 + quits and len(r.w.orders) == 2 + quits                                 # niet opnieuw kopen of plaatsen
    run(t())


def test_opgeven_terwijl_hij_net_gevuld_wordt(tmp_path, monkeypatch):
    async def t():
        for part in (1.0, .4):
            (tmp_path / str(part)).mkdir()
            async with rig(tmp_path / str(part), monkeypatch, s=V.Settings(wait=0)) as r:
                await r.step(); h = r.w.open_limits()[0]; real = r.w._request
                async def req(m, p, params=None, json_body=None):
                    if "remove" in p and r.w.orders[h]["status"] == "OPEN": r.w.fill(h, part)
                    return await real(m, p, params, json_body)
                r.w._request = req; r.shift(201); await r.step(2); a, b, *_ = r.l.pos(r.m.slug); honest(r)
                assert b == pytest.approx(15 * part) and a == pytest.approx(b, abs=.06)                                    # alleen verkopen wat niet gedekt is
    run(t())


def test_weghalen_is_even_geblokkeerd(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch, s=V.Settings(wait=0)) as r:
            await r.step(); r.w.lock = 2; r.shift(201); await r.step(2); assert r.l.pos(r.m.slug)[0] > 14                      # eerst zeker weg, dan pas verkopen
            await r.step(2); assert r.l.pos(r.m.slug)[0] < .01; honest(r)
    run(t())


def test_limiet_geweigerd_of_antwoord_kwijt(tmp_path, monkeypatch):
    async def t():
        for mode in ("weiger", "kwijt", "kwijt_wel"):
            (tmp_path / mode).mkdir()
            async with rig(tmp_path / mode, monkeypatch) as r:
                r.w.lmode = mode; await r.step(3)
                if mode == "kwijt": assert len(r.l.limits("1=1")) == 1; r.x.LOST_S = 0; r.w.lmode = "ok"; await r.step(3)       # pas na wachttijd en weghalen opnieuw
                if mode == "weiger": assert any("nog niet geplaatst" in x for x in r.said); r.w.lmode = "ok"; await r.step()
                assert len(r.w.open_limits()) == 1; honest(r)
    run(t())


def test_directe_koop_mislukt(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.w.mode = "leeg"; await r.step(); assert not r.w.open_limits() and r.e.used() == 0; r.w.mode = "ok"; await r.step(); assert len(r.w.open_limits()) == 1; honest(r)
        (tmp_path / "b").mkdir()
        async with rig(tmp_path / "b", monkeypatch) as r:                                                                # beurs meldt een match, blockchain niet; limiet al gevuld
            r.w.mode = "leeg"; real = r.ex._submit
            async def sub(p, l):
                h = p["data"]["order"]["hash"].lower(); x = await real(p, l)
                if l == "KOOP": r.x.on_event({"orderHash": h, "type": "orderTransactionSubmitted"}); asyncio.get_running_loop().call_later(.2, r.x.on_event, {"orderHash": h, "type": "orderTransactionFailed"})
                if l == "LIMIET": r.w.fill(h); r.w.mode = "ok"
                return x
            r.x.DEAD_S = .2; r.ex._submit = sub; await r.step(2); a, b, *_ = r.l.pos(r.m.slug); assert a == 0 and b < .02; honest(r)
    run(t())


@pytest.mark.parametrize("when", ["voor_limiet", "na_limiet", "tijdens_koop"])
def test_crash_en_herstart(tmp_path, monkeypatch, when):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            async def crash(*a, **k): raise asyncio.CancelledError
            keep = r.x.place, r.x._outcome
            if when == "voor_limiet": r.x.place = crash
            if when == "tijdens_koop": r.x._outcome = crash
            r.e.step(); await asyncio.gather(*list(r.e.tasks), return_exceptions=True)
            if when == "na_limiet": r.w.fill(r.w.open_limits()[0], .5)
            r.l.db.close(); r.make(); await asyncio.sleep(.1); await r.step(2); a, b, _, hold = r.l.pos(r.m.slug)
            assert a > 14.9 and r.w.submits == 1 and len(r.w.open_limits()) == 1 and b + hold / .48 == pytest.approx(15, abs=.01); honest(r)
    run(t())


def test_grenzen(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch, n=5, s=V.Settings(ahead=5, cap=40)) as r:
            await r.step(3); assert len(r.e.open_rounds()) == 2 and r.e.used() <= 40 and "vast" in r.e.note; honest(r)
        for i, (kw, bid, ask, txt) in enumerate((({}, .52, .53, ""), ({"first": "up"}, .54, .55, "prijs is 55"), ({"first": "down"}, .40, .41, "prijs is 60"))):
            (tmp_path / str(i)).mkdir()
            async with rig(tmp_path / str(i), monkeypatch, bid=bid, ask=ask, s=V.Settings(**kw)) as r:
                await r.step(); assert (txt in r.e.note and r.w.submits == 0) if txt else r.w.submits == 1
                if not txt: assert r.w.tokens[int(r.m.token_id_no)] > 0                                                    # Down (48¢) was hier het goedkoopst
        (tmp_path / "arm").mkdir()
        async with rig(tmp_path / "arm", monkeypatch, usdt=10.0) as r: await r.step(); assert r.w.submits == 0 and "saldo" in r.e.note
        (tmp_path / "laat").mkdir()
        async with rig(tmp_path / "laat", monkeypatch, starts_in=4) as r: await r.step(); assert r.w.submits == 0
    run(t())


def test_noodstop_dagverlies_bot3(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch, n=2, s=V.Settings(ahead=2)) as r:
            r.s = V.Settings(ahead=1); await r.step(); (tmp_path / "STOP").touch(); r.s = V.Settings(ahead=2); await r.step(); assert r.w.submits == 1 and "noodstop" in r.e.note
            r.shift(520); r.w.orders[r.w.open_limits()[0]]["status"] = "EXPIRED"; r.w.pay[r.m.condition_id] = (0, 1, 1); await r.step(2); assert r.l.done()                   # lopende ronde gewoon afgehandeld
            (tmp_path / "STOP").unlink(); r.s = V.Settings(day_loss=5); m = mk(9); r.feed.ms.append(m); r.feed.set(m, .49, .5); await r.step(); assert "dagverlies" in r.e.note and r.w.submits == 1
            r.s = V.Settings(day_loss=0); r.bot3 = False; await r.step(); assert "Bot 3" in r.e.note and r.w.submits == 1; r.bot3 = True; await r.step(); assert r.w.submits == 2
            r.e.on = False; await r.e.close_all(); assert not r.w.open_limits() and all(p["a"] < .01 for p in r.e.open_rounds()); honest(r)
    run(t())


def test_honderden_rondes_met_storingen(tmp_path, monkeypatch):
    """Willekeurige volgorde van vullen, storingen, opgeven, herstarten: het geld moet altijd kloppen."""
    async def t():
        R = random.Random(4)
        async with rig(tmp_path, monkeypatch, usdt=200.0) as r:
            for k in range(120):
                r.feed.ms.clear(); m = mk(100 + k); r.feed.ms.append(m); a = R.choice((.46, .48, .5)); r.feed.set(m, a - .01, a); U.PF_FEE_BPS[m.id] = 200.0; r.w.cond_tokens[m.condition_id] = {1: int(m.token_id_yes), 2: int(m.token_id_no)}
                r.s = V.Settings(wait=R.choice(V.Settings.WAITS), stop=R.choice((0, 5, 20)), day_loss=0, cap=100, shares=R.choice((5, 15)), first=R.choice(("goedkoopste", "up")), limit=R.choice((40, 48)))
                r.w.mode = R.choice(("ok", "ok", "ok", "leeg", "timeout_wel")); r.w.lmode = R.choice(("ok", "ok", "ok", "kwijt_wel", "weiger")); await r.step(2)
                for part in R.choice(((), (1.0,), (.3,), (.5, 1.0))):
                    for h in r.w.open_limits(): r.w.fill(h, part)
                    if R.random() < .7: await r.step()
                if R.random() < .3: r.l.db.close(); r.make(); await r.e.money()
                r.w.lmode = "ok"; r.w.mode = "ok"; await r.step(); r.shift(R.choice((205, 270, 330))); r.feed.set(m, *R.choice(((.2, .21), (.49, .5), (.8, .81)))); await r.step(2)
                for h in r.w.open_limits() if R.random() < .4 else (): r.w.fill(h)
                r.shift(400)
                for h in r.w.open_limits(): r.w.orders[h]["status"] = "EXPIRED"
                u = R.choice((0, 1)); r.w.pay[m.condition_id] = (u, 1 - u, 1); await r.step(2); await r.e.claims(); assert not r.l.rounds() and not r.l.rounds("claim_pf=0"); honest(r)
                r.w.usdt += 0
            assert len(r.l.done()) > 90
    run(t())


# ── nepgeld ────────────────────────────────────────────────────────────────
def test_nepgeld(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch, kind="nep") as r:
            await r.step(); a, b, flow, hold = r.l.pos(r.m.slug); assert a == pytest.approx(15, abs=.03) and hold == pytest.approx(7.2) and r.w.submits == 0
            i = r.l.limits()[0]["id"]; o = r.x.rest[i]; assert o["side"] == "ask" and o["price"] == .52 and o["queue"] == 0
            r.x.mk.on_trade(str(r.m.id), "ask", .51, 50, time.time() + 9); await r.step(); assert r.l.pos(r.m.slug)[1] == 0                 # Down 49¢: onze 48¢ niet geraakt
            r.x.mk.on_trade(str(r.m.id), "ask", .52, 6, time.time() + 9); await r.step(); assert r.l.pos(r.m.slug)[1] == pytest.approx(6)
            r.l.db.close(); r.make(); await r.step(2); r.x.mk.on_trade(str(r.m.id), "ask", .53, 1, time.time() + 9); await r.step(); assert r.l.pos(r.m.slug)[1] == pytest.approx(15)       # ook na herstart; erdoorheen = vol
            r.shift(600); r.w.pay[r.m.condition_id] = (1, 0, 1); await r.step(2); assert r.l.done()[0]["how"] == "paar" and r.e.cash == pytest.approx(200 + r.l.done()[0]["pnl"]); await r.e.claims()
        (tmp_path / "b").mkdir()
        async with rig(tmp_path / "b", monkeypatch, kind="nep", s=V.Settings(wait=0)) as r:
            await r.step(); r.shift(201); await r.step(2); assert r.l.pos(r.m.slug)[0] < .01 and not r.l.limits(); r.shift(400); await r.step(); assert -1 < r.l.done()[0]["pnl"] < 0
    run(t())


# ── instellingen en Telegram ───────────────────────────────────────────────
def test_instellingen():
    assert not V.Settings().problem() and V.Settings().need() == pytest.approx(14.85, abs=.01)
    for kw in ({"limit": 49}, {"max_first": 60, "limit": 45}, {"coins": ()}, {"coins": ("DOGE",)}, {"shares": 100}, {"shares": 3, "limit": 20}, {"ahead": 0}, {"wait": 7}, {"shares": True}): assert V.Settings(**kw).problem(), kw
    s = V.Settings(coins=("BTC", "ETH"), wait=60); assert V.Settings.load(json.loads(json.dumps(s.dump()))) == s and V.Settings.load({"limit": 99}) == V.Settings()


class Fake:
    def __init__(self): self.c, self.n = [], 0
    async def call(self, name, wait=20, **k): self.c.append((name, k)); self.n += 1; return {"message_id": self.n}
    def text(self): return next((k["text"] for n, k in reversed(self.c) if "text" in k), "")
    def buttons(self): return [b["callback_data"] for n, k in reversed(self.c) if "reply_markup" in k for row in k["reply_markup"]["inline_keyboard"] for b in row]


@pytest.fixture
def ui(tmp_path):
    T.set_pw(tmp_path / "t.json", "geheim wachtwoord"); g = T.Guard(tmp_path / "t.json"); f = Fake(); feed = Feed(); led = V.Book(tmp_path / "nep.db"); led2 = V.Book(tmp_path / "echt.db"); r = NS(g=g, f=f, tmp=tmp_path)
    mkE = lambda side, l: V.Engine(side, feed, l, lambda: r.app.settings, None, lambda *a: None, tmp_path / "STOP")
    ex = NS(wallet_usdt=100 * WEI, wallet_gas=1, entries_blocked=lambda: ""); r.ex = ex
    async def nop(): return None
    async def appr(): return 2 ** 255, True
    ex.refresh_wallet, ex.chain = nop, NS(approvals=appr); live = V.LiveSide(ex, led2, lambda: True)
    r.app = T.App(tmp_path, mkE(V.DrySide(led, feed, None), led), mkE(live, led2)); r.p = T.Panel(f, g, r.app)
    r.msg = lambda t, uid=7, kind="private": run(r.p.handle({"message": {"message_id": 5, "from": {"id": uid}, "chat": {"id": uid, "type": kind}, "text": t}}))
    r.tap = lambda d, uid=7: run(r.p.handle({"callback_query": {"id": "1", "from": {"id": uid}, "data": d, "message": {"message_id": 9, "chat": {"id": uid, "type": "private"}}}}))
    return r


def test_beveiliging(ui):
    ui.tap("start"); ui.msg("/start"); assert "beveiligd" in ui.f.text() and not ui.app.engine.on
    ui.msg("fout"); assert "klopt niet" in ui.f.text() and any(n == "deleteMessage" for n, _ in ui.f.c)
    ui.msg("geheim wachtwoord"); assert ui.g.owner == 7 and "NEPGELD" in ui.f.text() and "geheim" not in json.dumps([k for _, k in ui.f.c]) and "geheim" not in (ui.tmp / "t.json").read_text()
    n = ui.f.n
    for uid in (8, 9):                                                                                                     # vreemden: geen enkel antwoord, ook niet met het goede wachtwoord
        ui.msg("/start", uid); ui.msg("geheim wachtwoord", uid); ui.msg("/stop", uid); ui.tap("start", uid)
    ui.msg("/start", 7, "group"); assert all(k.get("chat_id") in (None, 7) for _, k in ui.f.c) and [x for x, _ in ui.f.c[n:] if x != "answerCallbackQuery"] == [] and not ui.app.engine.on
    ui.tap("slot"); ui.tap("start"); assert "op slot" in ui.f.text() and not ui.app.engine.on
    for _ in range(5): ui.msg("raden")
    ui.msg("geheim wachtwoord"); assert "Te veel" in ui.f.text() and ui.g.locked(); assert T.Guard(ui.tmp / "t.json").wait_s() > 800                       # ook na een herstart nog dicht
    ui.tap("nood"); assert (ui.tmp / "STOP").exists()                                                                      # stoppen mag altijd
    ui.g.d["until"] = 0; ui.msg("geheim wachtwoord"); assert not ui.g.locked(); ui.g.seen -= 4000; ui.tap("inst"); assert "op slot" in ui.f.text()


def test_menu_en_instellingen(ui):
    ui.msg("geheim wachtwoord")
    for d in ("menu", "stand", "open", "inst", "geld", "coins", "tfs", "first", "wait", "meer", "alles", *T.STEP): ui.tap(d); assert ui.f.text() and all(len(b.encode()) <= 64 for b in ui.f.buttons())
    ui.tap("coin:ETH"); ui.tap("tf:15m"); assert ui.app.settings.coins == ("BTC", "ETH") and ui.app.settings.tfs == ("5m", "15m")
    ui.tap("coin:BTC"); ui.tap("coin:ETH"); assert ui.app.settings.coins == ("ETH",) and "minstens één munt" in ui.f.text()
    ui.tap("limit:1"); assert ui.app.settings.limit == 48 and "altijd verlies" in ui.f.text(); ui.tap("limit:-1"); assert ui.app.settings.limit == 47
    ui.tap("shares:typ"); ui.msg("20"); assert ui.app.settings.shares == 20; ui.tap("shares:typ"); ui.msg("veel"); ui.tap("shares:typ"); ui.msg("9999"); assert ui.app.settings.shares == 20
    ui.tap("wacht:60"); ui.tap("stop:5"); ui.tap("eerst:up"); ui.tap("meld:belangrijk"); ui.tap("idle:15"); ui.tap("rommel:1"); ui.tap("wacht:0")
    a = T.App(ui.tmp, ui.app.dry, ui.app.live); assert a.settings == ui.app.settings and a.settings.wait == 0 and a.idle == 15 and ui.g.idle == 900
    ui.p.say("klein"); assert not ui.p.out; ui.p.say("groot", True); assert ui.p.out


def test_echt_geld_aanzetten(ui):
    ui.msg("geheim wachtwoord"); ui.ex.wallet_gas = 0; ui.tap("naar:echt"); assert "BNB" in ui.f.text() and ui.app.mode == "nep"; ui.ex.wallet_gas = 1
    ui.tap("naar:echt"); ui.msg("mis"); assert ui.app.mode == "nep" and ui.g.locked(); ui.msg("geheim wachtwoord"); ui.tap("naar:echt"); ui.msg("geheim wachtwoord"); assert ui.app.mode == "echt" and not ui.app.engine.on
    ui.tap("start"); assert "Starten met echt geld" in ui.f.text() and "misser" in ui.f.text() and not ui.app.engine.on; ui.tap("start:ja"); assert ui.app.live.on and not ui.app.dry.on
    b = T.App(ui.tmp, ui.app.dry, ui.app.live); assert b.mode == "echt" and b.engine.on; assert T.App(ui.tmp, ui.app.dry, None).mode == "nep"
    ui.tap("nood"); assert not ui.app.live.on; ui.tap("start:ja"); assert not ui.app.live.on; ui.tap("eraf"); assert not ui.app.live.on; ui.tap("naar:nep"); assert ui.app.mode == "nep"
    assert ui.app.report()["mode"] == "nep"


def test_code_lekt_niet_bij_storing():
    async def t():
        tg = T.Tg("12345:" + "x" * 35, base="http://127.0.0.1:9")
        with pytest.raises(T.TgError) as e: await tg.call("getMe", wait=2)
        await tg.close(); assert "xxxx" not in str(e.value) + repr(e.value.__context__ if not e.value.__suppress_context__ else "")
    run(t())


def test_verkopen_lukt_eerst_niet(tmp_path, monkeypatch):
    """Geen koper: blijven proberen, maar nooit opnieuw een limietorder neerzetten."""
    async def t():
        async with rig(tmp_path, monkeypatch, s=V.Settings(wait=0)) as r:
            await r.step(); r.shift(201); b = r.feed.b[r.m.id]; r.feed.b[r.m.id] = ([], b[1]); sell = r.x.sell; r.x.sell = lambda *a: sell(*a, within=.2)
            await r.step(3); assert len(r.w.orders) == 2 and not r.w.open_limits() and r.l.pos(r.m.slug)[0] > 14 and sum("lukt nog niet" in x for x in r.said) == 1
            r.feed.b[r.m.id] = b; await r.step(); assert r.l.pos(r.m.slug)[0] < .01; honest(r)
    run(t())


def test_alle_markten_komen_aan_de_beurt(monkeypatch):
    """Zes markten tegelijk bij een krappe limiet: geen enkele mag steeds worden overgeslagen."""
    from bot.pfvenue import Bucket
    from config import Config

    async def t():
        want = {(a, tf) for a in V.COINS for tf in V.TFS}; f = V.RoundFeed(Config(fast_journal=False), lambda: (want, set())); f._rest_bucket = Bucket(600, 2); got = set()
        async def pf(path, bucket=None):
            if not f._rest_bucket.take(): return None
            got.add(path.split("/")[2]); return {"data": []}
        async def nop(*a): return None
        f._pf = pf; f._poly.sync = nop; monkeypatch.setattr(V.RoundFeed, "LIST_S", 2.0); x = asyncio.create_task(f._maintenance()); await asyncio.sleep(4); x.cancel(); await asyncio.gather(x, return_exceptions=True); assert len(got) == 6
    run(t())
