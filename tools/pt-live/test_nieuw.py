import asyncio
import json
import time
from types import SimpleNamespace as NS

import pytest

import nieuw as N


def go(c): return asyncio.run(asyncio.wait_for(c, 10))


@pytest.fixture
def acct(tmp_path): return N.Account("t", "t", "", tmp_path)


def getter(box):
    async def g(mk): return box[0]
    return g


def test_direct_kopen_en_verkopen_met_kosten(acct):
    box = [N.Book([(.49, 100)], [(.50, 4), (.51, 100)])]
    assert go(N.take(acct, "m", {}, "yes", .51, usd=5, get_book=getter(box), speed=0))
    assert acct.cash == pytest.approx(195) and acct.held("m", "yes") == pytest.approx(4 * .98 + 3 / .51 * (1 - .0098 / .51))
    n = acct.held("m", "yes")
    assert go(N.take(acct, "m", {}, "yes", .48, shares=n, get_book=getter(box), speed=0))
    assert acct.cash == pytest.approx(195 + n * (.49 - .0098)) and acct.held("m", "yes") < 1e-9
    assert not go(N.take(acct, "m", {}, "yes", .50, usd=5, get_book=getter(box), speed=0)) and acct.n["misses"] == 1     # te weinig voor die prijs
    assert go(N.take(acct, "m", {}, "no", .51, usd=5, get_book=getter(box), speed=0))                                     # NEE = 1 - bod op JA
    assert acct.held("m", "no") == pytest.approx(5 / .51 * (1 - .0098 / .51))


def order(mk, acct, side="bid", price=.48, n=10, box=None, sell=False):
    return go(mk.place(acct, "m", {"end": 0}, side, price, n, getter(box or [N.Book([(.48, 50)], [(.50, 50)])]), sell=sell, speed=0))


def test_rij_gaat_voor_en_pas_daarna_wij(acct):
    mk = N.Maker(); o = order(mk, acct); t = time.time() + 4
    mk.on_trade("m", "bid", .48, 30, t); assert acct.held("m", "yes") == 0 and o["queue"] == 20
    mk.on_trade("m", "bid", .48, 24, t); assert acct.held("m", "yes") == pytest.approx(4)
    mk.on_trade("m", "ask", .50, 99, t); mk.on_trade("m", "bid", .49, 99, t); assert acct.held("m", "yes") == pytest.approx(4)
    mk.on_trade("m", "bid", .47, 1, t); assert acct.held("m", "yes") == pytest.approx(10)                                # erdoorheen: alles
    assert acct.cash == pytest.approx(200 - 4.8)


def test_ask_is_nee_kopen_en_paar_is_altijd_een_dollar(acct):
    mk = N.Maker(); t = time.time() + 4
    order(mk, acct); order(mk, acct, "ask", .50)
    mk.on_trade("m", "bid", .40, 1, t); mk.on_trade("m", "ask", .60, 1, t)
    assert acct.held("m", "yes") == acct.held("m", "no") == 10 and acct.cash == pytest.approx(200 - 4.8 - 5)
    acct.close("m", "uitslag", 0.0); assert acct.rows[0]["pnl"] == pytest.approx(.2) and acct.cash == pytest.approx(200.2)


def test_weghalen_te_laat_telt_nog_mee_maar_niet_eeuwig(acct):
    mk = N.Maker(); o = order(mk, acct); mk.cancel(o, bad=True); e = o["end"]
    mk.on_trade("m", "bid", .40, 1, e + 3.5); assert acct.held("m", "yes") == 0
    mk.on_trade("m", "bid", .40, 1, o["live"] + 2.9); assert acct.held("m", "yes") == 0                                   # kan van voor onze order zijn
    o["live"] -= 5; mk.on_trade("m", "bid", .40, 1, e + 2.5); assert acct.held("m", "yes") == 10


def test_order_die_meteen_kosten_zou_betalen_wordt_geweigerd(acct):
    o = order(N.Maker(), acct, price=.50); assert o["dead"] and acct.n["misses"] == 1


def test_verkopen_via_limiet_nooit_meer_dan_we_hebben(acct):
    acct.fill("m", {"end": 0}, "yes", 6, -3, "x"); mk = N.Maker(); o = order(mk, acct, "ask", .55, 10, sell=True)
    mk.on_trade("m", "ask", .60, 99, time.time() + 4); assert acct.held("m", "yes") == 0 and acct.cash == pytest.approx(200 - 3 + 6 * .55)


def test_transactie_lezen():
    f = lambda q, i, p, n: {"quoteType": q, "outcome": {"indexSet": i}, "price": str(int(p * 1e18)), "amount": str(int(n * 1e18))}
    r = N.norm_trade({"market": {"id": 7}, "makers": [f("Bid", 2, .91, 5), f("Bid", 1, .17, 3), f("Ask", 1, .2, 1), f("Ask", 2, .8, 2)]})
    assert r == [("7", "ask", .09, 5), ("7", "bid", .17, 3), ("7", "ask", .2, 1), ("7", "bid", .2, 2)]


def test_eerlijke_prijs_volgt_polymarket_niet_ons_model():
    f = N.Fair(); t = 1000.0
    for i in range(400): r = f.update("s", .50, .40, .24, .26, t + i * .1)       # model 40%, markt 25%: model is te hoog
    assert r == pytest.approx(N.ND.cdf(N.ND.inv_cdf(.5) + N.ND.inv_cdf(.25) - N.ND.inv_cdf(.4)), abs=.005)
    assert f.update("s", .60, .50, .24, .26, t + 40) > r + .05                   # koers springt: wij schuiven meteen mee
    assert f.update("s", .6, .5, .2, .4, t + 41) is None and N.Fair().update("n", .5, .5, .49, .51, 1) is None


def mkt(now, w=300, gone=100): return NS(id="1", asset="BTC", window_s=w, start_ts=now - gone, condition_id="c", slug="s")


def test_strategie1_zet_beide_kanten_met_voordeel_en_stopt_bij_sprong(acct):
    now = time.time(); made = []
    mk = N.Maker(); s = N.QuoteStrategy(acct, mk, None, lambda c: (made.append((c.cr_frame.f_locals["side"], c.cr_frame.f_locals["price"])), c.close()))
    b = N.Book([(.47, 50)], [(.53, 50)])
    s.step(mkt(now), b, .50, 0, now); assert made == [("bid", .47), ("ask", .53)]
    made.clear(); s.step(mkt(now), N.Book([(.49, 50)], [(.50, 50)]), .495, 0, now); assert not made
    made.clear(); s.step(mkt(now), b, .50, .06, now); s.step(mkt(now, gone=240), b, .50, 0, now); s.step(mkt(now), b, None, 0, now); assert not made
    acct.fill("1", {"end": 0}, "yes", 10, -4.8, "x"); made.clear(); s.step(mkt(now), b, .50, 0, now); assert not made       # net gevuld: 10 s rust
    s.step(mkt(now), b, .50, 0, now + 11); assert made == [("ask", .52)]


def test_strategie2_koopt_alleen_echt_voordeel(acct):
    now = time.time(); went = []
    s = N.CompassStrategy(acct, None, lambda c: c.close()); s._go = lambda mk, m, side, lim, **k: went.append((side, round(lim, 3), k))
    def run(b, f, p, gone=100, secs=3.1):
        went.clear(); s.since.clear(); s.step(mkt(now, gone=gone), b, f, p, now); assert not went      # nooit op een flits
        s.step(mkt(now, gone=gone), b, f, p, now + secs); return list(went)
    b = N.Book([(.39, 50)], [(.40, 50)])
    assert not run(b, .43, .46) and not run(b, .46, .43) and not run(b, .46, .45, secs=2)
    assert run(b, .46, .45)[0][0] == "yes" and went[0][1] <= .42
    assert run(N.Book([(.60, 50)], [(.61, 50)]), .54, .54)[0][0] == "no" and not run(b, .50, .50, gone=240)
    acct.fill("1", {"end": 0}, "yes", 10, -4, "x")
    assert not run(b, .375, .375) and run(b, .35, .35)[0][2] == {"shares": 10}                         # verkopen pas bij echt verschil


def test_startprijs_zelf_berekend_tot_de_echte_er_is(tmp_path, monkeypatch):
    monkeypatch.setattr(N, "OUT", tmp_path)
    class Base: pass
    f = N.polymarket_feed(Base)(); w = NS(slug="btc-updown-5m-1000", asset="BTC", start_ts=1000)
    f._refs = {}; f._hub = NS(cl_offset_n={"BTC": 0}, cl_offset={"BTC": .001}, raw_twap=lambda a, x, y: 100.0 if (x, y) == (940, 1000) else None)
    assert f._ref(w) is None
    f._hub.cl_offset_n["BTC"] = 1; assert f._ref(w) == (pytest.approx(100.1), "berekend")
    f._hub.cl_offset["BTC"] = .5; assert f._ref(w)[0] == pytest.approx(100.1)                          # verandert niet halverwege
    f._refs[w.slug] = (100.0, "chainlink"); assert f._ref(w) == (100.0, "chainlink") == f._ref(w)
    assert len(open(tmp_path / "startprijs.jsonl").readlines()) == 1


def test_andere_startprijs_is_opnieuw_afstellen():
    f = N.Fair()
    for i in range(100): r = f.update("s", .5, .5, .49, .51, 1000 + i * .1, "berekend")
    assert r and f.update("s", .5, .4, .49, .51, 1010.1, "chainlink") is None


def test_strategie5_koopt_alleen_de_dure_kant(acct):
    now = time.time(); went = []
    s = N.PriceyStrategy(acct, None, lambda c: c.close()); s._go = lambda mk, m, side, lim, **k: went.append((side, round(lim, 3)))
    def run(b, f, p):
        went.clear(); s.since.clear(); s.step(mkt(now), b, f, p, now); s.step(mkt(now), b, f, p, now + 3.1); return list(went)
    assert not run(N.Book([(.39, 50)], [(.40, 50)]), .46, .45)                     # strategie 2 zou hier kopen
    assert run(N.Book([(.85, 50)], [(.86, 50)]), .91, .91)[0][0] == "yes"
    assert run(N.Book([(.13, 50)], [(.14, 50)]), .08, .08)[0][0] == "no"          # NEE kost 1 - 0,13 = 0,87
    assert not run(N.Book([(.83, 50)], [(.84, 50)]), .90, .90)


def test_strategie3_kiest_en_koppelt_goed(acct):
    s = N.SlowStrategy(acct, N.Maker(), None, None); P = lambda b, a: N.Book([(b, 500)], [(a, 500)])
    assert s.entry(P(.38, .40), P(.43, .44))[:2] == ("take", "yes") and s.entry(P(.50, .52), P(.45, .46))[:2] == ("take", "no")
    k = s.entry(P(.40, .46), P(.43, .44)); assert k[0] == "make" and k[1:3] == ("bid", .41)
    assert s.entry(P(.43, .44), P(.43, .44)) is None
    assert N.same_outcome("Over 9.5", "Over") and N.same_outcome("Yes", "yes") and not N.same_outcome("Lakers", "Yes") and not N.same_outcome("No", "Norway")


def test_strategie3_blijft_weg_bij_wedstrijden_die_bezig_zijn(acct):
    s = N.SlowStrategy(acct, N.Maker(), None, None); k = s.kickoff; now = time.time()
    assert k({"gameStartTime": "2026-12-20 11:30:00+00"}, "x") == 1797766200 and k({"events": [{"startTime": "2026-12-20T11:30:00Z"}]}, "x") == 1797766200
    assert k({}, "cs2-a-b-2026-12-20") == 0 and k({}, "next-president") is None
    s.u = {"a": {"kick": None}, "b": {"kick": 0}, "c": {"kick": now + 300}, "d": {"kick": now + 3600}}
    assert [s.quiet(m, now) for m in "abcd"] == [True, False, False, True]
    P = lambda b, a: N.Book([(b, 500)], [(a, 500)]); went = []; s._take = lambda mk, *x, **y: went.append(mk)
    for m in s.u: s.u[m] |= {"end": now + 9e4, "vol": 900, "event": m, "title": m}; s.books[m], s.poly[m] = P(.38, .40), P(.43, .44); s.hist[m] = [(now, .435)] * 3
    s.step(now); assert sorted(went) == ["a", "d"]


class PairKit:
    def __init__(self, acct, book, up=(.50, 99), dn=(.45, 99)):
        self.now = time.time(); self.book = book; self.jobs = []
        self.q = NS(yes_price=up[0], yes_ask_size=up[1], no_price=dn[0], no_ask_size=dn[1], ref_kind="chainlink", ref_price=100.05)
        self.m = NS(id="7", asset="BTC", window_s=300, start_ts=self.now - 100, condition_id="c", ref_kind="chainlink", ref_price=100.0)
        async def gb(mk): return self.book
        self.s = N.PairStrategy(acct, None, gb, lambda slug: self.q, self.jobs.append); self.s.base["BTC"] = (0.0, self.now)
        self.s.POLY_S, self.s.RETRY_S = .01, .05
    def go(self):
        self.s.step("r", self.m, self.q, self.book, self.now); j, self.jobs[:] = list(self.jobs), []
        for c in j: asyncio.run(c)
        return len(j)


def settle_pair(k, y, z):
    async def pay(c): return (y, 1 - y, 1)
    async def get(u, p): return [{"markets": [{"closed": True, "outcomePrices": json.dumps([str(z), str(1 - z)])}]}]
    k.s.http = NS(get=get)
    for p in k.s.a.pos.values(): p["end"] = 0
    asyncio.run(k.s.results(pay)); return k.s.a.rows[-1]


def test_strategie4_koopt_paar_alleen_met_gunstige_startprijs(acct):
    b = N.Book([(.48, 99)], [(.50, 99)]); k = PairKit(acct, b)
    k.q.ref_price = 99.95; assert k.go() == 0                         # lat ligt verkeerd om: Up 0,50 + Down 0,45 lijkt gratis geld, maar is het niet
    k.q.ref_price = 100.005; assert k.go() == 0                       # te klein verschil
    k.q.ref_price = 100.05; k.s.base["BTC"] = (0.0, k.now - 2000); assert k.go() == 0      # afwijking verouderd
    k.s.base["BTC"] = (0.0, k.now); k.q.ref_kind = "berekend"; k.q.ref_price = 100.015; assert k.go() == 0
    k.q.ref_kind, k.q.ref_price = "chainlink", 100.05; assert k.go() == 1
    p = acct.pos["r"]; n = k.s.N; assert n == 15 and (p["yes"], p["no"], p["up"]) == (n, n, True)
    c = n * .5 / (1 - .01 / .5) + n * .45 / (1 - .05 * .45 * .55 / .45)
    assert p["paid"] == pytest.approx(c) and acct.n["pf"] + acct.n["pm"] == pytest.approx(acct.cash) == pytest.approx(200 - c)
    r = settle_pair(k, 1, 1); assert r["reason"] == "uitslag" and r["pnl"] == pytest.approx(n - c, abs=1e-3) and 0.3 < r["pnl"] < 0.45
    assert acct.n["pf"] + acct.n["pm"] == pytest.approx(acct.cash)


def test_strategie4_andere_uitslag_en_andere_kant(acct):
    k = PairKit(acct, N.Book([(.52, 99)], [(.54, 99)]), up=(.45, 99)); k.q.ref_price = 99.95
    assert k.go() == 1 and acct.pos["r"]["up"] is False
    r = settle_pair(k, 1, 0); assert r["reason"] == "beide verloren" and r["pnl"] == pytest.approx(-r["paid"], abs=1e-3)
    k.s.wait.clear(); k.s.chk.clear(); assert k.go() == 1; r = settle_pair(k, 0, 1); assert r["reason"] == "beide gewonnen" and r["pnl"] == pytest.approx(2 * k.s.N - r["paid"], abs=1e-3)


def test_strategie4_tweede_koop_mislukt_verkoopt_terug(acct):
    k = PairKit(acct, N.Book([(.48, 99)], [(.50, 99)]))
    k.s.step("r", k.m, k.q, k.book, k.now); k.q.no_price = .60; asyncio.run(k.jobs[0])
    p = acct.pos["r"]; assert p["yes"] == p["no"] == 0 and -0.9 < p["flow"] < -0.3 and p["stop"]
    k.s.wait.clear(); k.q.no_price = .45; k.jobs.clear(); assert k.go() == 0
    assert settle_pair(k, 1, 1)["pnl"] < 0 and acct.n["pf"] + acct.n["pm"] == pytest.approx(acct.cash)


def test_strategie4_meer_paren_per_ronde_tot_100_per_platform(acct):
    k = PairKit(acct, N.Book([(.48, 999)], [(.50, 999)])); acct.cash, acct.n["pf"], acct.n["pm"] = 300, 150, 150     # potjes groter door winst
    for i in range(30): k.s.wait.clear(); k.go()
    p = acct.pos["r"]; pf, pm = k.s.open_usd(); one = pf / p["pairs"]
    assert p["pairs"] == 13 and p["yes"] == p["no"] == 13 * 15 and pf == pytest.approx(p["pfc"]) and 100 - one < pf <= 100 and pm <= 100
    k.s.wait.clear(); assert k.go() == 0                              # nog een paar zou boven $100 op predict.fun komen
    k.s.N = 1.0; k.s.wait.clear(); assert k.go() == 1                 # een klein paar past nog wel
    r = settle_pair(k, 1, 1); assert r["pnl"] > 0 and k.s.open_usd() == (0, 0)


def test_strategie4_potjes_weer_gelijk_als_niets_open(acct):
    k = PairKit(acct, N.Book([(.48, 999)], [(.50, 999)])); acct.cash, acct.n["pf"], acct.n["pm"] = 268, 36, 232
    async def pay(c): return None
    asyncio.run(k.s.results(pay)); assert acct.n["pf"] == acct.n["pm"] == 134 and acct.n["moves"] == 1
    acct.n["pf"], acct.n["pm"] = 100.5, 167.5; asyncio.run(k.s.results(pay)); assert acct.n["moves"] == 1     # allebei genoeg: niets doen


def test_strategie4b_kosten_drempel_en_laatste_90_seconden(acct):
    k = PairKit(acct, N.Book([(.48, 99)], [(.50, 99)]))
    B = N.PairStrategyB(acct, None, k.s.get_book, k.s.get_poly, k.jobs.append); B.base = k.s.base
    assert (k.s.EDGE, k.s.MIN_LEFT, k.s.N, k.s.CAP) == (.02, 60, 15, 100) and (B.EDGE, B.MIN_LEFT, B.N, B.CAP) == (.01, 90, 15, 100)
    k.q.no_price = .40
    assert k.s.poly("eth-updown-5m-1", False) == k.s.poly("btc-updown-5m-1", False) == B.poly("btc-updown-5m-1", False) == N.per_share(.40, N.fee_pm)
    assert B.poly("eth-updown-5m-1", False) == pytest.approx(.40 / (1 - .01 * .40 * .60 / .40))
    assert B.poly("eth-updown-5m-1", False) < k.s.poly("eth-updown-5m-1", False)
    # Up 0,50 + Down 0,465: na juiste kosten 1 a 2 cent over: alleen 4B koopt
    k.q.no_price = .465; k.m.asset = "ETH"; k.s.base["ETH"] = (0.0, k.now); st = lambda S, now: (S.step("eth-updown-5m-1", k.m, k.q, k.book, now), len(k.jobs))[1]
    assert st(k.s, k.now) == 0 and st(B, k.now) == 1; [c.close() for c in k.jobs]; k.jobs.clear(); B.busy.clear(); B.res.clear()
    k.s.base["ETH"] = (0.0, k.now + 130); k.q.no_price = .40
    assert st(B, k.now + 115) == 0 and st(k.s, k.now + 115) == 1; [c.close() for c in k.jobs]                      # nog 85 s: 4 mag, 4B niet


def test_grens_van_15_procent_per_ronde_werkt_als_hij_aan_staat(acct):
    def rounds(cash, slug="r"):
        acct.cash, acct.n["pf"], acct.n["pm"] = cash, cash / 2, cash / 2; acct.pos.clear()
        k = PairKit(acct, N.Book([(.48, 9999)], [(.50, 9999)])); B = N.PairStrategyB(acct, None, k.s.get_book, k.s.get_poly, k.jobs.append); B.base = k.s.base; B.POLY_S = .01; B.ROUND_PCT = .15
        k.m.start_ts = k.now - 10; k.s = B
        for _ in range(12): B.wait.clear(); k.go()
        p = acct.pos[slug]; assert B.balance() == pytest.approx(cash) and p["paid"] <= .15 * cash + 1e-6      # open rondes tellen niet als verlies
        return p["pairs"]
    assert [rounds(c) for c in (200, 400, 90 / .15)] == [2, 4, 6]                                              # paar kost hier ongeveer $14,6
    assert N.PairStrategy.ROUND_PCT is None and N.PairStrategyB.ROUND_PCT is None      # in de test staat hij uit


def test_strategie4_reserveert_tijdens_kopen(acct):
    k = PairKit(acct, N.Book([(.48, 999)], [(.50, 999)])); k.s.CAP = 12
    k.s.step("r", k.m, k.q, k.book, k.now); k.s.step("s", k.m, k.q, k.book, k.now)
    assert len(k.jobs) == 1 and k.s.res                              # tweede ronde mag niet: het geld is al onderweg
    for c in k.jobs: asyncio.run(c)
    assert not k.s.res


# strategie 6
SIG = dict(spot=100.05, ref=100.0, sigma=5e-5, m1=1e-4, m3=9e-4, m5=1e-3, hour=1e-3, left=400, bid=.60, ask=.61, rate=.05)


def test_strategie6_regels():
    f = lambda **k: N.TrendStrategy.signal(**{**SIG, **k})
    s = f(); p = N.ND.cdf(N.math.log(1.0005) / (5e-5 * 1.05 * 360 ** .5))
    assert s[0] == "yes" and s[2] == .61 and s[3] == pytest.approx(p) and s[1] == pytest.approx(p - .61 - .05 * .61 * .39)
    for k in (dict(left=89), dict(ask=.63), dict(m1=-1e-5), dict(m5=0), dict(m3=6e-4), dict(hour=.0031), dict(bid=.90, ask=.91), dict(bid=.66, ask=.67), dict(bid=0)): assert f(**k) is None, k
    d = f(spot=99.95, m1=-1e-4, m3=-9e-4, m5=-1e-3, hour=-1e-3, bid=.39, ask=.40)                         # spiegelbeeld: Down
    assert d[0] == "no" and d[2] == pytest.approx(.61) and d[1] == pytest.approx(s[1], abs=2e-4)
    assert f(hour=-.02) and f(rate=.01)[1] > s[1]


class TrendKit:
    def __init__(self, a, now):
        from collections import deque
        self.now, self.jobs, self.a = now, [], a
        self.hub = NS(raw={"BTC": deque((now - 700 + i, 100 * (1 + 4e-6 * i)) for i in range(701))}, fresh=lambda a, n: {"x": 1, "y": 1})
        self.kl = [[0, 0, 0, 0, 100 * (1 + (1 if i % 2 else -1) * 1.5e-4)] for i in range(70)]
        self.q = NS(id="7", slug=f"btc-updown-15m-{int(now) - 300}", asset="BTC", start_ts=int(now) - 300, window_s=900, condition_id="c", ref_price=100.0, ref_kind="berekend",
                    spot=100.12, yes_bid=.60, yes_price=.61, yes_ask_size=50, no_price=.40, no_ask_size=50)
        self.s = N.TrendStrategy(a, "BTC", None, self.hub, lambda x: (self.kl, self.now), lambda slug: self.q, lambda q: .05, self.jobs.append); self.s.POLY_S = 0

    def tick(self, dt):
        last = self.hub.raw["BTC"][-1]
        for i in range(1, dt + 1): self.hub.raw["BTC"].append((last[0] + i, last[1] * (1 + 4e-6 * i)))
        self.now += dt; self.s.step(self.q, self.now)
        while self.jobs: go(self.jobs.pop())


def test_strategie6_wacht_4_seconden_en_koopt_een_keer(acct):
    k = TrendKit(acct, time.time()); assert k.s.moves(k.now)
    k.tick(0); k.tick(2); assert not acct.pos
    k.tick(2); p = acct.pos[k.q.slug]
    assert p["yes"] == 5 and p["no"] == 0 and acct.cash == pytest.approx(200 - 5 * .61 / (1 - .05 * .39)) and p["x"]["seen"] == .61
    for _ in range(6): k.tick(2)
    assert acct.n["orders"] == 1 and p["yes"] == 5
    async def get(u, q): return [{"markets": [{"closed": True, "outcomePrices": '["1", "0"]'}]}]
    k.s.http = NS(get=get); p["end"] = time.time() - 60; go(k.s.results())
    assert not acct.pos and acct.rows[0]["pnl"] == pytest.approx(5 - 5 * .61 / (1 - .05 * .39), abs=1e-3)
    for _ in range(6): k.tick(2)
    assert acct.n["orders"] == 1                                                                         # ook na de uitslag niet opnieuw


def test_strategie6_prijs_weggelopen_of_te_weinig_of_oude_koers(acct):
    k = TrendKit(acct, time.time())
    real = k.q; k.s.get_poly = lambda s: NS(**{**vars(real), "yes_price": .63})
    for _ in range(3): k.tick(2)
    assert acct.n["misses"] == 1 and not acct.pos and acct.cash == 200
    k.s.get_poly = lambda s: NS(**{**vars(real), "yes_ask_size": 5})
    for _ in range(3): k.tick(2)
    assert acct.n["misses"] == 2 and not acct.pos
    assert k.s.moves(k.now + 5) is None                                                                  # koers ouder dan 3 s
    k.hub.fresh = lambda a, n: {"x": 1}; assert k.s.moves(k.now) is None                                 # maar één beurs
    k.hub.fresh = lambda a, n: {"x": 1, "y": 1}; k.kl = k.kl[:50]; assert k.s.moves(k.now) is None


def test_strategie6_onderbroken_signaal_begint_opnieuw(acct):
    k = TrendKit(acct, time.time()); k.tick(0); k.tick(2); k.q.yes_price = .70; k.tick(2); k.q.yes_price = .61
    k.tick(2); k.tick(2); assert not acct.pos
    k.tick(2); assert acct.pos


def test_herstart_bewaart_alles(acct, tmp_path):
    acct.fill("m", {"end": 5, "title": "x"}, "yes", 10, -4, "k"); acct.fill("n", {"end": 5}, "no", 10, -4, "k"); acct.close("n", "uitslag", 0.0)
    b = N.Account("t", "t", "", tmp_path); assert b.cash == acct.cash == pytest.approx(202) and b.pos == acct.pos and len(b.rows) == 1
    v = b.summary(lambda mk: N.Book([(.5, 9)], [(.6, 9)])); assert v["pnl"] == 6 and v["open_pnl"] == pytest.approx(10 * .49 - 4, abs=.01)


def test_kan_niet_echt_handelen():
    src = open(N.__file__).read()
    for w in ("submit_order", "/auth", "build_live_executor", ".secrets", "PredictAuth", "jwt"): assert w not in src
