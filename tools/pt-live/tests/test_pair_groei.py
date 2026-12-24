"""Inzet per ronde, meegroeien, rustpauze en de dubbele controle van een order (24 dec 2026)."""
import asyncio
import json
import time
from decimal import Decimal as D

import pytest

pytest.importorskip("polymarket")
from pair_live import EMPTY, FILLED, SENT, WEI
from tests.test_pair_live import DN, books_ok, rig, run
from tests.test_pair_main import go, runner


def money(r, x, pf, pm): r.w.usdt, r.n.cash = int(pf * WEI), int(pm * 1e6); x.ex.wallet_usdt = r.w.usdt; x.pm.cash = D(str(pm))


async def world(r, tmp, pf, pm, gap=5.0, size=500):
    x = await runner(r, tmp); money(r, x, pf, pm); r.q.ref_price = 100.0 * (1 + gap / 1e4); r.poly(.57, .44, size); r.feed.set(r.m, .50, .51)
    if size != 100 and hasattr(r.feed, "size"): r.feed.size = size
    x.s.PAUSE = .02; return x


@pytest.mark.parametrize("pf,pm,gap,pairs", [(100, 87, 5.0, 2), (100, 87, 1.4, 1), (100, 87, -5.0, 0), (60, 50, 1.4, 1), (45, 40, 1.4, 0), (50, 40, 5.0, 1)])
def test_grens_per_ronde(tmp_path, monkeypatch, pf, pm, gap, pairs):
    """$187: twee kopen per ronde, bij een klein verschil in startprijs één. Vandaag waren dat er vier."""
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await world(r, tmp_path, pf, pm, gap)
            for _ in range(7): await go(x, 1); await asyncio.sleep(.03)
            p = x.a.pos.get(r.slug); assert (p["pairs"] if p else 0) == pairs
            if p: assert p["paid"] <= .15 * (pf + pm) + 7.6
    run(t())


def test_aantallen_groeien_mee_en_stoppen(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); s = x.s; n = [s.sizes(v)[0] for v in (50, 187, 200, 300, 400, 600, 2000, 9000)]
            assert n[:3] == [15, 15, 15] and n == sorted(n) and n[-1] == n[-2] <= s.N_MAX and all(s.sizes(v)[-1] == 15 for v in (50, 400, 9000))
            for v in (150, 187, 400, 1000, 2000, 5000):                                             # nooit meer dan de grens plus een halve koop
                money(r, x, v / 2, v / 2); top = min(v, s.TOP); assert s.budget(5) == pytest.approx(.15 * top, rel=1e-6) and s.budget(1.5) == pytest.approx(.075 * top, rel=1e-6)
            money(r, x, 90, 90); s.widen(s.total()); assert x.pm.l.max_order_usd == 16 and x.pm.l.max_open_usd == 106 and s.CAP == 100          # onder $200 alles precies zoals het was
            money(r, x, 300, 300); s.widen(s.total()); assert x.pm.l.max_open_usd > 300 and x.pm.l.max_order_usd > 40 and s.CAP == pytest.approx(330)
            assert x.grow()["goal"] == s.TOP and x.report()["grow"]["total"] == 600
    run(t())


def test_groter_kopen_en_anders_kleiner(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await world(r, tmp_path, 260, 260, 5.0, 400); want = x.s.sizes(520)[0]; assert want >= 35
            await go(x, 1); await asyncio.sleep(.05); await go(x, 1); p = x.a.pos[r.slug]; one = p["yes"] / max(1, p["pairs"]); assert one > 15.5 and p["no"] == pytest.approx(p["yes"], rel=.03) and x.s.N == 15
    run(t())


def test_weinig_te_koop_dan_klein(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await world(r, tmp_path, 260, 260, 5.0, 18); await go(x, 2); await asyncio.sleep(.05); p = x.a.pos[r.slug]; assert p["pairs"] == 1 and p["yes"] == pytest.approx(15, abs=.2)
    run(t())


def test_rustpauze(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await world(r, tmp_path, 70, 65); row = lambda ago, p, ti="ETH 15m": {"t": time.time() - ago, "title": ti, "pnl": p, "paid": 57.0, "reason": "beide verloren", "how": []}
            x.a.rows = [row(50000, -500), row(100, -99, "Proef"), row(3600, -28), row(60, -27)]; await go(x, 2); assert x.a.pos                                   # 29%: nog net niet; oud verlies en de testkoop tellen niet
    run(t())


def test_rustpauze_stopt_kopen_en_gaat_vanzelf_over(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await world(r, tmp_path, 60, 60); x.a.rows = [{"t": time.time() - 100, "title": "ETH 15m", "pnl": -60.0, "paid": 60.0, "reason": "beide verloren", "how": []}]
            await go(x, 3); assert not x.a.pos and r.w.submits == 0 and "rustpauze" in x.s.note and x.report()["grow"]["lost_pct"] == pytest.approx(-.333, abs=.01)
            x.a.rows[0]["t"] -= 43200; await go(x, 2); assert x.a.pos
    run(t())


def test_nepversie_blijft_zoals_hij_was(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            assert r.s.PCT is None; r.q.ref_price = 100.012
            for _ in range(4): await r.step(); await asyncio.sleep(.06)
            assert r.a.pos[r.slug]["pairs"] == 4                                                    # geen grens per ronde
    run(t())


def test_twee_controles_tegelijk(tmp_path, monkeypatch):
    """24 dec 2026: de tweede controle zag geen nieuwe aandelen meer en zette 'gelukt' na een kwartier op 'niet gelukt'."""
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.leg.GIVE_UP = 1.0; await r.step(); i = r.led.db.execute("SELECT id FROM pf WHERE side='BUY'").fetchone()[0]; row = r.led.row(i); assert row["state"] == FILLED
            r.led.set(i, state=SENT, shares="0", usd="0"); a, b = await asyncio.gather(r.leg.confirm(i), r.leg.confirm(i)); await asyncio.sleep(1.2)
            assert a.ok and b.ok and a.shares == b.shares and r.led.row(i)["state"] == FILLED and r.led.row(i)["shares"] == row["shares"]; r.s.sync(r.slug); books_ok(r)
    run(t())


def test_na_een_misser_sneller_opnieuw(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await world(r, tmp_path, 100, 87); x.s.PAUSE, x.s.MISS_S = 30.0, .05; r.w.mode = "leeg"; await go(x, 2); n = r.w.submits; assert n == 1 and not x.a.pos
            await asyncio.sleep(.08); r.w.mode = ""; await go(x, 1); assert x.a.pos[r.slug]["pairs"] == 1 and r.w.submits == n + 1
            await asyncio.sleep(.08); await go(x, 1); assert r.w.submits == n + 1                                              # na een gelukte koop wel de gewone pauze
    run(t())


def test_groei_onthoudt_de_start(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await world(r, tmp_path, 100, 87); a = x.grow(); assert a["start"] == 187 and a["n"] == 0 and (x.home / "groei.json").exists(); money(r, x, 150, 150)
            x.a.rows.append({"t": time.time() + 1, "title": "BTC 5m", "pnl": 2.0, "paid": 29.0, "reason": "uitslag", "how": []}); b = x.grow(); assert b["start"] == 187 and b["n"] == 1 and b["won"] == 2 and b["total"] == 300 and b["round"] == 45 and b["small"] == 22.5
    run(t())
