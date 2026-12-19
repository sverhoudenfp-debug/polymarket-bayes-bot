import asyncio
import time
from decimal import Decimal as D
from types import SimpleNamespace as NS

import pytest

import bot.pf_live as L
import lab
from bot import updown as U
from bot.models import Side
from bot.pf_account import build_predict_order_builder
from config import Config
from tests.test_pf_executor import _predict_identity
from tests.test_pf_live import Feed, market

WEI = L.WEI


class Book(Feed):
    """Boek met meerdere prijzen, dat tijdens de wachttijd kan veranderen."""
    def orderbook(self, m, side):
        b = self.books.get(m.id)
        if not b:
            return None
        a, d = b
        if side == Side.NO:
            a, d = [(1 - p, s) for p, s in d], [(1 - p, s) for p, s in a]
        return {"asks": a, "bids": d, "ts": 1.0}


def lv(*x): return [(D(str(p)), D(str(s))) for p, s in x]


@pytest.fixture
def rig(tmp_path, monkeypatch):
    monkeypatch.setattr(L, "STOP_FILE", tmp_path / "STOP")
    monkeypatch.setattr(U, "MIN_ELAPSED_S", 0)
    ident = _predict_identity(tmp_path); builder = build_predict_order_builder(ident)

    def make(feed, pay=None, **opt):
        pay = pay if pay is not None else {}
        async def payouts(c): return pay.get(c)
        cfg = Config(_env_file=None, BOT_MODE="paper", INITIAL_CAPITAL=200, FAST_ASSETS="BTC,ETH,BNB")
        v = lab.Variant("t", "t", opt, cfg, feed, builder, ident, payouts, tmp_path)
        v.x.speed = 0.02; v.ex.poll_delays = (0.01,) * 500
        return v
    return make


def go(c): return asyncio.run(asyncio.wait_for(c, 20))


def mk(i=1, **kw):
    m = market(i); U.PF_FEE_BPS[m.id] = 200.0
    m.ref_kind, m.ref_price, m.spot = "chainlink", 100.0, 100.0
    for k, v in kw.items(): setattr(m, k, v)
    return m


async def wait(f):
    for _ in range(600):
        if f(): return
        await asyncio.sleep(0.01)
    raise AssertionError("duurt te lang")


def test_kopen_verkopen_en_geld_klopt_precies(rig):
    async def main():
        f = Book(); m = mk(); f.books[m.id] = (lv((.50, 300)), lv((.49, 300)))
        v = rig(f); await v.start(); start = v.x.usdt
        v.step([m]); await wait(lambda: v.pm.open_positions())
        p = v.pm.open_positions()[0]; t = v.ex.trades[p.id]
        assert start - v.x.usdt == t.cost_wei and v.x.tokens[t.token_id] == t.shares_wei
        assert t.shares_wei / WEI == pytest.approx(t.cost_wei / WEI / .50 * (1 - .02), rel=1e-6)      # 2% kosten in aandelen
        f.books[m.id] = (lv((.80, 300)), lv((.79, 300))); m.yes_price, m.yes_bid, m.no_price, m.no_bid = .80, .79, .21, .20
        v.step([m]); await wait(lambda: not v.pm.open_positions())
        s = v.summary()
        assert s["n"] == 1 and s["wins"] == 1 and v.x.usdt - start == v.store.totals()[2]
        await v.close()
    go(main())


def test_prijs_loopt_weg_tijdens_wachttijd_geen_koop(rig):
    async def main():
        f = Book(); m = mk(); f.books[m.id] = (lv((.50, 300)), lv((.49, 300)))
        v = rig(f); await v.start(); start = v.x.usdt
        v.step([m]); await asyncio.sleep(0); f.books[m.id] = (lv((.55, 300)), lv((.54, 300)))
        await wait(lambda: v.misses)
        assert v.x.usdt == start and not v.pm.open_positions()
        await v.close()
    go(main())


def test_betere_prijs_kost_minder_en_te_weinig_diepte_is_niets(rig):
    f = Book(); m = mk(); v = None
    async def main():
        v = rig(f); v.x.know(m)
        rec = {"price": WEI // 2, "o": {"tokenId": m.token_id_yes, "feeRateBps": "200", "side": 0,
                                        "makerAmount": str(5 * WEI), "takerAmount": str(int(9.81 * WEI))}}
        f.books[m.id] = (lv((.40, 300)), lv((.39, 300)))
        n, c = v.x.match(rec); assert c == -4 * WEI and n == int(D("9.8") * WEI)          # 10 aandelen voor $4
        f.books[m.id] = (lv((.50, 4), (.51, 300)), lv((.39, 300)))
        n, c = v.x.match(rec); assert -5 * WEI <= c and 9.8 * .97 < n / WEI < 9.8
        f.books[m.id] = (lv((.50, 4), (.60, 300)), lv((.39, 300))); assert v.x.match(rec) is None
        f.books[m.id] = (lv((.50, 4)), lv((.39, 300))); assert v.x.match(rec) is None
        m.start_ts = int(time.time()) - 400; f.books[m.id] = (lv((.40, 300)), lv((.39, 300))); assert v.x.match(rec) is None
    go(main())


def test_uitslag_pas_als_de_blockchain_hem_heeft(rig):
    async def main():
        f, pay = Book(), {}; m = mk(); f.books[m.id] = (lv((.50, 300)), lv((.49, 300)))
        v = rig(f, pay, lock=0.0); await v.start(); start = v.x.usdt
        v.step([m]); await wait(lambda: v.pm.open_positions())
        p = v.pm.open_positions()[0]; p.market.start_ts -= 1000
        await asyncio.sleep(1.2); assert v.pm.open_positions()
        pay[m.condition_id] = (1, 0, 1); n = v.ex.trades[p.id].shares_wei; v.ex._payouts.clear()
        await wait(lambda: not v.pm.open_positions())
        assert v.x.usdt - start == v.store.totals()[2] and abs(v.x.usdt - start - n + p.size_usdc * WEI) < 10 ** 6
        await v.close()
    go(main())


def test_versies_filteren_wat_ze_beloven(rig):
    async def main():
        f = Book()
        goedkoop = mk(1, yes_price=.20, yes_bid=.19, no_price=.81, no_bid=.80, p_model_yes=.33)
        midden = mk(2, p_model_yes=.615)                                    # voordeel 8,5%
        sterk = mk(3, p_model_yes=.70)
        for m, a, b in ((goedkoop, .20, .19), (midden, .50, .49), (sterk, .50, .49)):
            f.books[m.id] = (lv((a, 300)), lv((b, 300)))
        def picks(**o):
            v = rig(f, **o); v.traded = set(); seen = []
            v.spawn = lambda c: (seen.append(set(v.pending)), c.close())
            v.ex.api_ok_ts = time.time(); v.ex.wallet_gas = 1
            v.step([goedkoop, midden, sterk]); return {int(x) - 1000 for x in v.pending}
        assert picks() == {1, 2, 3}
        assert picks(min_ask=.30) == {2, 3}
        assert picks(edge=.10) == {1, 3} - ({1} if U.side_edges(goedkoop)[0][4] < .10 else set())
        assert picks(blend=.25) == {3}
        assert picks(min_ask=.50) == {2, 3}
    go(main())


def test_herstart_bewaart_saldo_en_positie(rig):
    async def main():
        f, pay = Book(), {}; m = mk(); f.books[m.id] = (lv((.50, 300)), lv((.49, 300)))
        v = rig(f, pay); await v.start(); v.step([m]); await wait(lambda: v.pm.open_positions()); usdt = v.x.usdt; await v.close()
        v2 = rig(f, pay); await v2.start()
        assert v2.x.usdt == usdt and len(v2.pm.open_positions()) == 1 and m.id in v2.traded
        await v2.close()
    go(main())


def test_geen_weg_naar_de_echte_beurs():
    src = open(lab.__file__).read()
    for woord in ("PredictLegacyApiClient(", "build_live_executor", "PredictAuth", ".secrets", "private_key"):
        assert woord not in src
