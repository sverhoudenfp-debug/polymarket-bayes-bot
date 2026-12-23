"""Tests met de echte Polymarket-software tegen een nagemaakte Polymarket (pm_nep.py). Er gaat niets naar buiten."""
import asyncio
import dataclasses
import os
import time
from contextlib import asynccontextmanager
from decimal import Decimal as D

import pytest

pytest.importorskip("polymarket")
from aiohttp import web
from eth_account import Account
from polymarket._internal.environment import PRODUCTION_CONFIG, create_environment
from polymarket._internal.wallet import derive_beacon_deposit_wallet_address

import pm_live as P
import pm_nep as F

BASE = (1 << 248) | (0xABCDEF << 120)
UP, DN = str(BASE), str(BASE + 1)
ES = {"blocked": False, "country": "ES", "region": "MD"}


@asynccontextmanager
async def world(tmp, geo=ES, start=True, session=False, prep=None, **lim):
    k = Account.create(); owner = Account.create() if session else k
    w = derive_beacon_deposit_wallet_address(owner.address, PRODUCTION_CONFIG.wallet_derivation)
    n = F.Nep(k.address, w, [UP, DN]); r = web.AppRunner(n.app()); await r.setup(); s = web.TCPSite(r, "127.0.0.1", 0); await s.start()
    u = f"http://127.0.0.1:{s._server.sockets[0].getsockname()[1]}"
    n.env = create_environment(name="nep", config=dataclasses.replace(PRODUCTION_CONFIG, clob_url=u, relayer_url=u, gamma_url=u, data_url=u, rpc_url=u))
    if prep: prep(n)
    x = await P.Sdk.connect(k.key.hex(), w, n.env)
    async def g():
        if isinstance(geo, Exception): raise geo
        return geo
    limits = P.Limits(**{"unknown_s": 0.8, "resolve_s": 5.0, **lim})
    n.new = lambda: P.PolyLive(x, tmp / "o.db", tmp / "STOP", limits, g)
    b = n.new()
    try:
        if start: n.report = await b.start()
        if b.ready: await b.warm(UP); await b.warm(DN)
        yield b, n
    finally: await x.close(); await r.cleanup()


def run(coro): return asyncio.run(asyncio.wait_for(coro, 240))
def money(b, n): assert abs(b.cash - D(n.cash) / 10 ** 6) < D("0.001"), (b.cash, n.cash)


def money_near(b, n): assert abs(b.cash - D(n.cash) / 10 ** 6) < D("0.02"), (b.cash, n.cash)


# ── gewone gang van zaken ──────────────────────────────────────────────────
@pytest.mark.parametrize("units", [False, True])
def test_kopen_bevestigen_verkopen(tmp_path, units):
    async def t():
        async with world(tmp_path) as (b, n):
            n.units = units                                           # bedragen in dollars of in miljoensten: beide goed
            f = await b.buy(UP, 5, .47, .48, "t")
            assert f.ok and f.price == pytest.approx(D("0.47"), abs=D("0.0001")) and D(5) <= f.shares < D("5.2") and f.fee == pytest.approx(f.shares * D("0.05") * D("0.47") * D("0.53"), abs=D("0.0001"))
            assert await b.settle(f.row) == "CONFIRMED" and not await b.compare(); money(b, n)
            s = await b.sell(UP, f.shares, .44)
            assert s.ok and s.shares == f.shares.quantize(D("0.01"), "ROUND_FLOOR") and s.why == ""; money(b, n)
            assert b.s.result() == pytest.approx(s.usd - s.fee - f.usd - f.fee, abs=D("0.005"))
            assert [p[0] for p in n.posts] == ["FOK", "FAK"]
    run(t())


def test_beperkte_handelssleutel_werkt(tmp_path):
    """Een sleutel die alleen mag handelen: het ordernummer blijft goed te berekenen. De handtekening is anders verpakt."""
    async def t():
        async with world(tmp_path, session=True, start=False) as (b, n):
            assert b.x.c._ctx.signer_type == "SESSION_KEY"
            o = await b.x.sign(UP, "BUY", D("2.40"), D("0.48"), "FOK"); assert o.maker.lower() == n.wallet.lower() and (await b.x.order_id(o)) == n.check({**{"builder": o.builder, "expiration": o.expiration, "maker": o.maker,
                "makerAmount": o.maker_amount, "metadata": o.metadata, "salt": o.salt, "side": o.side, "signature": "0x" + Account.create().unsafe_sign_hash(b"1" * 32).signature.hex(), "signatureType": o.signature_type, "signer": o.signer, "takerAmount": o.taker_amount, "timestamp": o.timestamp, "tokenId": o.token_id}})[1]
    run(t())


def test_nooit_duurder_dan_de_grens(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            n.asks[UP] = [(D("0.49"), D(100))]
            f = await b.buy(UP, 5, .47, .48); assert not f.ok and not f.unsure and n.have[UP] == 0 and n.cash == 100 * F.E6 and not b.s.loose()
            n.asks[UP] = [(D("0.47"), D(2)), (D("0.48"), D(2)), (D("0.49"), D(100))]
            f = await b.buy(UP, 5, .47, .48); assert not f.ok and n.have[UP] == 0                             # te weinig aanbod: alles of niets
            n.asks[UP] = [(D("0.47"), D(2)), (D("0.48"), D(50))]
            f = await b.buy(UP, 5, .47, .48); assert f.ok and f.price <= D("0.48"); money(b, n)
    run(t())


# ── storingen ──────────────────────────────────────────────────────────────
@pytest.mark.parametrize("act", ["weg_na", "500_na", "delayed"])
def test_antwoord_kwijt_maar_order_ging_door(tmp_path, act):
    async def t():
        async with world(tmp_path) as (b, n):
            n.plan = [act]; n.hide = 2                                # transactie verschijnt ook nog wat later
            f = await b.buy(UP, 5, .47, .48); assert f.ok and f.shares == pytest.approx(D(n.have[UP]) / F.E6, abs=D("0.001"))
            assert len(n.posts) == 1 and not b.s.loose(); money(b, n)
    run(t())


@pytest.mark.parametrize("act", ["weg_voor", "500", "raar"])
def test_antwoord_kwijt_en_order_nooit_aangekomen(tmp_path, act):
    async def t():
        async with world(tmp_path) as (b, n):
            n.plan = [act]; t0 = time.time(); f = await b.buy(UP, 5, .47, .48)
            assert not f.ok and not f.unsure and f.why == "nooit aangekomen" and time.time() - t0 >= 0.8 and len(n.posts) == 1 and not b.s.loose()
            assert (await b.buy(UP, 5, .47, .48)).ok; money(b, n)     # daarna weer gewoon verder
    run(t())


@pytest.mark.parametrize("act", ["herstart", "cancel_only", "druk", "timeout_zeker", "geblokkeerd"])
def test_duidelijke_weigering_is_meteen_klaar(tmp_path, act):
    async def t():
        async with world(tmp_path) as (b, n):
            n.plan = [act]; t0 = time.time(); f = await b.buy(UP, 5, .47, .48)
            assert not f.ok and not f.unsure and time.time() - t0 < 0.7 and len(n.posts) == 1 and not b.s.loose()
    run(t())


def test_gedode_order_met_antwoord_kwijt(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            n.asks[UP] = [(D("0.60"), D(9))]; n.plan = ["weg_na"]; f = await b.buy(UP, 5, .47, .48); assert not f.ok and "niet gevuld" in f.why
    run(t())


def test_onbekend_blijft_dicht_tot_het_is_uitgezocht(tmp_path):
    async def t():
        async with world(tmp_path, resolve_s=1.5) as (b, n):
            n.plan = ["weg_na"]; n.hide = 999; n.blind = 1            # niets terug te vinden, maar ons aantal aandelen klopt niet meer
            f = await b.buy(UP, 5, .47, .48); assert not f.ok and f.unsure and len(b.s.loose()) == 1
            with pytest.raises(P.PmError, match="uitgezocht"): await b.buy(DN, 5, .47, .48)
            assert (await b.sell(UP, 5, .4)).unsure and len(n.posts) == 1
            n.hide = n.blind = 0; await b.refresh(); assert not b.s.loose() and b.s.positions()[UP][0] > 5; money(b, n)
            assert (await b.buy(DN, 5, .47, .48)).ok
    run(t())


@pytest.mark.parametrize("came", [True, False])
def test_programma_valt_uit_tijdens_versturen(tmp_path, came):
    async def t():
        async with world(tmp_path) as (b, n):
            real = b.x.post
            async def crash(o):
                if came: await real(o)
                raise asyncio.CancelledError
            b.x.post = crash
            with pytest.raises(asyncio.CancelledError): await b.buy(UP, 5, .47, .48)
            b.x.post = real; b.s.db.close(); c = n.new(); rep = await c.start()
            assert all(ok for ok, _ in rep), rep
            assert (UP in c.s.positions()) == came and len(n.posts) == (1 if came else 0); money(c, n)
    run(t())


def test_opgeschreven_voor_versturen(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            real, seen = b.x.post, []
            async def look(o):
                import sqlite3; seen.append(sqlite3.connect(tmp_path / "o.db").execute("SELECT state,oid FROM orders").fetchall()); return await real(o)
            b.x.post = look; await b.buy(UP, 5, .47, .48); assert seen == [[("SENT", n.posts[0][2])]]
    run(t())


def test_afrekening_mislukt_draait_terug(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            n.trade_status = "TRADE_STATUS_MATCHED"; f = await b.buy(UP, 5, .47, .48); assert await b.settle(f.row, .1) == "PENDING"
            n.trade_status = "TRADE_STATUS_FAILED"; assert await b.settle(f.row) == "FAILED" and not b.s.positions() and b.cash == pytest.approx(D(100))
    run(t())


def test_ander_ordernummer_zet_kopen_uit(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            n.plan = ["ander_nummer"]; f = await b.buy(UP, 5, .47, .48); assert f.ok
            with pytest.raises(P.PmError, match="ordernummer"): await b.buy(UP, 5, .47, .48)
    run(t())


# ── verkopen ───────────────────────────────────────────────────────────────
def test_verkopen_in_stukken_en_net_gekochte_aandelen(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            f = await b.buy(UP, 10, .47, .48); n.bids[UP] = [(D("0.45"), D(4)), (D("0.44"), D(3))]; n.unsettled = n.have[UP]
            async def later(): await asyncio.sleep(.6); n.unsettled = 0; await asyncio.sleep(1); n.bids[UP] = [(D("0.45"), D(50))]
            j = asyncio.create_task(later()); s = await b.sell(UP, f.shares, .44); await j
            assert s.ok and s.shares == f.shares.quantize(D("0.01"), "ROUND_FLOOR") and s.why == ""; money(b, n)
    run(t())


def test_verkopen_stopt_op_tijd_en_nooit_onder_de_bodem(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            f = await b.buy(UP, 5, .47, .48); n.bids[UP] = [(D("0.30"), D(50))]; t0 = time.time()
            s = await b.sell(UP, f.shares, .44, within=1); assert not s.ok and time.time() - t0 < 4 and n.have[UP] > 5 * F.E6 - 1 and s.why
            assert (await b.sell(UP, 99, .29)).shares <= f.shares     # nooit meer dan we hebben
            assert not (await b.sell(DN, 5, .1)).ok
    run(t())


# ── grenzen, noodstop en land ──────────────────────────────────────────────
def test_grenzen(tmp_path):
    async def t():
        async with world(tmp_path, max_open_usd=D(6)) as (b, n):
            for a, m in (((UP, 4, .47, .48), "aandelen"), ((UP, 5, .47, .99), "grenzen"), ((UP, 5, .01, .02), "grenzen"), ((UP, 5, .48, .47), "grenzen"), ((UP, 40, .47, .48), "groter"), ((UP, 5, .10, .11), r"\$1"), (("123", 5, .47, .48), "voorbereid"), ((UP, 5, .47, .475), "niet gemaakt")):
                with pytest.raises(P.PmError, match=m): await b.buy(*a)
            assert not n.posts; assert (await b.buy(UP, 5, .47, .48)).ok and (await b.buy(DN, 5, .47, .48)).ok
            with pytest.raises(P.PmError, match="tegelijk open"): await b.buy(UP, 5, .47, .48)
            assert len(n.posts) == 2
    run(t())


def test_tegelijk_kopen_gaat_nooit_over_grens_of_saldo(tmp_path):
    async def t():
        async with world(tmp_path, max_open_usd=D(9)) as (b, n):
            r = await asyncio.gather(*(b.buy(x, 5, .47, .48) for x in (UP, DN) * 5), return_exceptions=True)
            assert sum(isinstance(x, P.Fill) and x.ok for x in r) == 3 and len(n.posts) == 3 and b.open_usd() <= 9; money(b, n)
        (tmp_path / "2").mkdir()
        async with world(tmp_path / "2", prep=lambda n: setattr(n, "cash", 6 * F.E6)) as (b, n):
            r = await asyncio.gather(*(b.buy(x, 5, .47, .48) for x in (UP, DN) * 3), return_exceptions=True)
            assert len(n.posts) == 1 and sum(isinstance(x, P.PmError) and "saldo" in str(x) for x in r) == 5
    run(t())


def test_noodstop(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            f = await b.buy(UP, 5, .47, .48); (tmp_path / "STOP").write_text("x")
            with pytest.raises(P.PmError, match="noodstop"): await b.buy(DN, 5, .47, .48)
            assert len(n.posts) == 1 and (await b.sell(UP, f.shares, .44)).ok                                  # afbouwen mag wel
            (tmp_path / "STOP").unlink(); n.live_orders = [{"id": "a", "market": n.cond, "asset_id": UP, "owner": "nep", "maker_address": n.wallet, "side": "BUY", "price": "0.4", "original_size": "5", "size_matched": "0",
                              "outcome": "Up", "order_type": "GTC", "status": "LIVE", "created_at": 1797900000, "expiration": "0"}]
            assert await b.stop("test") and n.cancels == 1 and (tmp_path / "STOP").exists()
            with pytest.raises(P.PmError, match="noodstop"): await b.buy(DN, 5, .47, .48)
            assert not (await b.start())[-1][0] and not b.ready                                                 # herstart heft de noodstop niet op
    run(t())


def test_landcontrole():
    v = lambda c, blocked=False, r="": P.geo_verdict({"blocked": blocked, "country": c, "region": r})[0]
    assert v("ES") and v("IE", True) and v("SE") and v("CA", r="NS")
    assert not any((v("GB", True), v("GB"), v("US"), v("DE"), v("FR"), v("CA", r="ON"), v("CA", r="CA-QC"), v("XX", True), v(""), P.geo_verdict({})[0], P.geo_verdict({"country": "ES"})[0]))


@pytest.mark.parametrize("geo,word", [({"blocked": True, "country": "GB", "region": "ENG"}, "GB"), (OSError("x"), "landcontrole")])
def test_verkeerd_land_koopt_niet(tmp_path, geo, word):
    async def t():
        async with world(tmp_path, geo=geo) as (b, n):
            assert not b.ready
            with pytest.raises(P.PmError, match=word): await b.buy(UP, 5, .47, .48)
            assert not n.posts
    run(t())


def test_land_verandert_onderweg(tmp_path):
    async def t():
        async with world(tmp_path, geo_every_s=0) as (b, n):
            b._geo_ok = (False, "nee"); b.l = dataclasses.replace(b.l, geo_every_s=600)
            with pytest.raises(P.PmError, match="nee"): await b.buy(UP, 5, .47, .48)
            b._geo_ok = (True, ""); b._geo_at = time.time() - 9999
            with pytest.raises(P.PmError, match="te oud"): await b.buy(UP, 5, .47, .48)
    run(t())


# ── opstarten ──────────────────────────────────────────────────────────────
@pytest.mark.parametrize("k,v,word", [("closed_only", True, "nieuwe posities"), ("allow", 50 * F.E6, "toestemming"), ("cash", 0, "saldo"), ("down", 1, "niet te lezen")])
def test_start_weigert_als_iets_niet_klopt(tmp_path, k, v, word):
    async def t():
        async with world(tmp_path, prep=lambda n: setattr(n, k, v)) as (b, n):
            bad = [x for ok, x in n.report if not ok]; assert not b.ready and len(bad) == 1 and word in bad[0]
            with pytest.raises(P.PmError): await b.buy(UP, 5, .47, .48)
    run(t())


def test_posities_kloppen_niet(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            f = await b.buy(UP, 5, .47, .48); await b.settle(f.row); n.have[UP] -= F.E6; b.s.db.execute('UPDATE orders SET t=t-100'); b.s.db.commit(); await b.refresh(); await b.refresh()
            with pytest.raises(P.PmError, match="kloppen"): await b.buy(DN, 5, .47, .48)
            assert not n.new().ready and not all(ok for ok, _ in await n.new().start())
    run(t())


def test_niet_kunnen_verkopen_is_niet_kopen(tmp_path):
    async def t():
        async with world(tmp_path, start=False) as (b, n):
            await b.start(); n.allow_sell = 0
            with pytest.raises(P.PmError, match="verkopen"): await b.warm(UP)
            with pytest.raises(P.PmError, match="voorbereid"): await b.buy(UP, 5, .47, .48)
    run(t())


def test_uitslag_en_boekhouding(tmp_path):
    async def t():
        async with world(tmp_path) as (b, n):
            f = await b.buy(UP, 5, .47, .48); g = await b.buy(DN, 5, .47, .48)
            assert b.paid_out(UP, 1) == f.shares and b.paid_out(DN, 0) == 0 and not b.s.positions() and b.open_usd() == 0
            b.paid_out(UP, 1); assert b.s.result() == f.shares - f.usd - f.fee - g.usd - g.fee
            with pytest.raises(P.PmError): b.paid_out(DN, .7)
    run(t())


def test_bedragen_lezen():
    A = P.PolyLive._amounts
    assert A("BUY", D("2.4"), D(".48"), D("2.4"), D("5.1")) == (D("5.1"), D("2.4")) == A("BUY", D("2.4"), D(".48"), D(2400000), D(5100000))
    assert A("SELL", D(5), D(".4"), D("1.5"), D(".66")) == A("SELL", D(5), D(".4"), D(1500000), D(660000)) == (D("1.5"), D(".66"))
    assert A("BUY", D("2.4"), D(".48"), D("2.4"), D("4")) is None and A("BUY", D("2.4"), D(".48"), D(0), D(0)) is None               # duurder dan de grens, of leeg: uitzoeken


def test_sleutelbestand(tmp_path):
    p = tmp_path / "k"; p.write_text("geheim\n"); os.chmod(p, 0o644)
    with pytest.raises(P.PmError, match="600"): P.read_key(p)
    os.chmod(p, 0o600); assert P.read_key(p) == "geheim"
    with pytest.raises(P.PmError, match="ontbreekt"): P.read_key(tmp_path / "x")


def test_geen_sleutel_in_logboek_of_database(tmp_path):
    async def t():
        from loguru import logger
        lines = []; h = logger.add(lines.append, level=0)
        async with world(tmp_path) as (b, n):
            n.plan = ["500_na"]; await b.buy(UP, 5, .47, .48); n.plan = ["raar"]; await b.buy(UP, 5, .47, .48)
            key = b.x.c._ctx.signer.key.hex().removeprefix("0x"); b.s.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            blob = (tmp_path / "o.db").read_bytes() + "".join(map(str, lines)).encode()
            assert lines and key.encode() not in blob and F.SECRET.encode() not in blob
        logger.remove(h)
    run(t())


@pytest.mark.parametrize("seed", range(4))
def test_honderden_willekeurige_storingen(tmp_path, seed):
    """Na elke stap moet onze boekhouding gelijk zijn aan die van Polymarket, en mag geen order dubbel verstuurd zijn."""
    import random
    R = random.Random(seed)
    async def t():
        async with world(tmp_path, unknown_s=.15, max_open_usd=D(60)) as (b, n):
            n.cash = 2000 * F.E6; await b.refresh()
            for step in range(110):
                for tk in (UP, DN):
                    p = D(R.randint(25, 70)) / 100; n.asks[tk] = [(p, D(R.randint(1, 9))), (p + D("0.01"), D(R.randint(1, 40)))]; n.bids[tk] = [(p - D("0.02"), D(R.randint(1, 9))), (p - D("0.03"), D(R.randint(1, 40)))]
                n.units = R.random() < .5; n.hide = R.choice((0, 0, 1, 2)); n.unsettled = 0
                n.plan = [R.choice(("ok",) * 6 + ("weg_na", "weg_voor", "500_na", "500", "raar", "delayed", "druk", "herstart", "timeout_zeker"))]
                tk = R.choice((UP, DN)); have = b.s.positions().get(tk, (D(0),))[0]
                if have < 5 or (R.random() < .5 and b.open_usd() < 45):
                    try: await b.buy(tk, R.randint(5, 9), n.asks[tk][0][0], n.asks[tk][0][0] + D("0.01"))
                    except P.PmError as ex: assert "tegelijk open" in str(ex), ex
                else: await b.sell(tk, have, n.bids[tk][-1][0], within=R.choice((0, .2)))
                if R.random() < .1: b.s.db.close(); b = n.new(); assert all(ok for ok, _ in await b.start()); await b.warm(UP); await b.warm(DN)
                assert not b.s.loose(); money_near(b, n); assert not await b.compare()
            ids = [x[2] for x in n.posts]; assert len(ids) == len(set(ids)) and len(ids) >= 100
            assert b.s.result() == pytest.approx(b.cash + sum((c for _, c in b.s.positions().values()), D(0)) - 2000, abs=D("0.05"))
    run(t())
