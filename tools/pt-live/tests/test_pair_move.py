"""Geld verdelen tussen de eigen twee wallets: nagemaakte brug en blockchain, echte handtekening voor BNB Chain. Niets gaat naar buiten."""
import asyncio
import json
import random
import time
from decimal import Decimal as D
from types import SimpleNamespace as NS

import pytest

pytest.importorskip("polymarket")
import pair_move as V
from tests.test_pair_live import DN, rig, run
from tests.test_pair_main import go, runner

T = {"predict": "0x" + "a1" * 20, "poly": "0x" + "b2" * 20}
EVIL = "0x" + "66" * 20


class Bridge:
    """Brug + beide blockchains. `mode`: wat er misgaat."""
    def __init__(self, x, w):
        self.x, self.w, self.mode, self.sent, self.tx, self.poly_usd = x, w, "", [], [], None; self.delay = .05; self.change = {}

    async def request(self, method, path, json=None):
        w = self.w; me = lambda a: a.lower() == w["predict"].lower(); pm = lambda a: a.lower() == w["poly"].lower()
        if self.mode == "brug_weg" and path != "/status": raise OSError
        if path == "/withdraw": assert pm(json["address"]) and me(json["recipientAddr"]) and json["toChainId"] == "56" and json["toTokenAddress"] == V.USDT; j = {"address": {"evm": self.change.get("predict", T["predict"])}}
        elif path == "/deposit": assert pm(json["address"]); j = {"address": {"evm": self.change.get("poly", T["poly"])}}
        elif path == "/quote":
            go = json["toChainId"] == "56"; assert me(json["recipientAddress"]) if go else pm(json["recipientAddress"]); a = D(json["fromAmountBaseUnit"]) / D(10 ** (6 if go else 18)); a -= D(3) if self.mode == "duur" else D("0.02"); j = {"estToTokenBaseUnit": str(int(a * 10 ** (18 if go else 6)))}
        else: r = path.rsplit("/", 1)[1]; j = {"transactions": [t for t in self.tx if t["_to"] == r]}
        return NS(raise_for_status=lambda: None, json=lambda: j)

    def leave(self, route, to, base):
        """Geld vertrekt. Alleen het juiste doorgeefadres brengt het naar de eigen wallet."""
        self.sent.append((route, to.lower(), base)); usd = D(base) / D(10 ** (6 if route == "predict" else 18))
        if route == "predict": self.x.n.cash -= base
        else: self.x.w.usdt -= base
        assert to.lower() == T[route], "geld naar een vreemd adres"
        self.tx.insert(0, {"_to": to.lower(), "fromAmountBaseUnit": str(base), "status": "FAILED" if self.mode == "brug_faalt" else "PROCESSING", "createdTimeMs": time.time() * 1000})
        if self.mode not in ("komt_niet", "brug_faalt"): asyncio.get_running_loop().call_later(self.delay, self.arrive, route, usd - D("0.02"))

    def arrive(self, route, usd):
        if route == "predict": self.x.w.usdt += int(usd * 10 ** 18)
        else: self.x.n.cash += int(usd * 10 ** 6)
        self.tx[0]["status"] = "COMPLETED"


def chain(br, own):
    """Nagemaakte BNB Chain achter de echte software: controleert de echte, ondertekende transactie."""
    from eth_account import Account
    from eth_account._utils.legacy_transactions import Transaction
    from hexbytes import HexBytes
    from web3 import Web3
    from web3.providers import BaseProvider
    loop = asyncio.get_running_loop(); st = NS(nonce=7, pending=0, rc={})

    class P(BaseProvider):
        def make_request(self, m, p):
            r = lambda v: {"jsonrpc": "2.0", "id": 1, "result": v}
            if m == "eth_chainId": return r("0x38")
            if m == "eth_getTransactionCount": return r(hex(st.nonce + (st.pending if p[1] == "pending" else 0)))
            if m == "eth_estimateGas": return {"jsonrpc": "2.0", "id": 1, "error": {"code": 3, "message": "execution reverted"}} if br.mode == "zou_mislukken" else r(hex(90000))
            if m == "eth_gasPrice": return r(hex(5 * 10 ** 7))
            if m == "eth_maxPriorityFeePerGas": return r(hex(5 * 10 ** 7))
            if m == "eth_getBlockByNumber": return r({"number": "0x1", "baseFeePerGas": "0x0", "timestamp": hex(int(time.time())), "extraData": "0x"})
            if m == "eth_getTransactionReceipt": return r(st.rc.get(p[0]))
            if m == "eth_sendRawTransaction":
                raw = HexBytes(p[0]); h = "0x" + Web3.keccak(raw).hex().removeprefix("0x"); assert h not in st.rc
                if br.mode == "weg_voor": raise OSError
                import rlp
                f = rlp.decode(bytes(raw[1:])) if raw[0] < 0x80 else rlp.decode(bytes(raw)); to, val, data = (f[5], f[6], f[7]) if raw[0] < 0x80 else (f[3], f[4], f[5]); assert "0x" + to.hex() == own.lower() and not val.strip(b"\0")
                i = data.index(bytes.fromhex(V.USDT[2:].lower())); call = data[i + 52:i + 52 + 68]; assert data[i + 20:i + 52] == bytes(32) and call[:4].hex() == "a9059cbb"; to, n = "0x" + call[16:36].hex(), int.from_bytes(call[36:68], "big"); st.nonce += 1
                ok = br.mode != "teruggedraaid"
                st.rc[h] = {"transactionHash": h, "status": "0x1" if ok else "0x0", "blockNumber": "0x1", "blockHash": "0x" + "1" * 64, "transactionIndex": "0x0", "logs": [{"address": V.USDT, "topics": ["0x" + "d" * 64, "0x" + V.pad(own), "0x" + V.pad(to if br.mode != "ander_log" else EVIL)], "data": hex(n), "blockNumber": "0x1", "blockHash": "0x" + "1" * 64, "transactionHash": h, "transactionIndex": "0x0", "logIndex": "0x0", "removed": False}]}
                if ok: loop.call_soon_threadsafe(br.leave, "poly", to, n)
                if br.mode == "weg_na": raise OSError
                return r(h)
            raise AssertionError(m)
    return Web3(P()), st


async def setup(r, tmp, pf=200.0, pm=100.0, on=True, proven=True):
    from predict_sdk._internal.contracts import make_contract
    from predict_sdk.abis import ERC20_ABI
    r.w.usdt, r.n.cash = int(pf * 10 ** 18), int(pm * 10 ** 6); x = await runner(r, tmp); own = str(r.ex.builder._predict_account); w = {"predict": own, "poly": str(r.pm.x.c._ctx.wallet)}
    br = Bridge(r, w); web, st = chain(br, own); b = r.ex.builder; b._web3 = web; r.w._tx_lock = asyncio.Lock(); r.w.maker = own; r.w.usdt_c = make_contract(web, V.USDT, ERC20_ABI)
    # World.usdt is het saldo; de echte Chain heeft daar het contract staan
    x.ex.chain = NS(maker=own, usdt=r.w.usdt_c, usdt_balance=r.w.usdt_balance, gas_balance=r.w.gas_balance, _tx_lock=r.w._tx_lock, token_balance=r.w.token_balance, usdt_flow=r.w.usdt_flow, payout=r.w.payout)
    c = r.pm.x.c
    async def call(*, to, data, block="latest"): assert to == V.PUSD and data == "0x70a08231" + V.pad(w["poly"]); return hex(r.n.cash)
    async def transfer(*, token_address, recipient_address, amount, metadata=None):
        from polymarket.errors import TransactionFailedError, UserInputError
        assert token_address == V.PUSD
        if br.mode == "geweigerd": raise UserInputError("nee")
        if br.mode == "weg_voor": raise OSError
        async def wait():
            if br.mode == "teruggedraaid": raise TransactionFailedError("mislukt")
            return NS(transaction_hash="0x" + "7" * 64)
        if br.mode != "teruggedraaid": br.leave("predict", recipient_address, amount)
        if br.mode == "weg_na": raise OSError
        return NS(wait=wait)
    monkey = c._ctx.rpc; object.__setattr__(monkey, "eth_call", call); object.__setattr__(c, "transfer_erc20", transfer)
    mv = x.mv; mv.http = br; mv.POLL, mv.SURE_S, mv.ARRIVE_S = .03, .05, .8; await x.ex.refresh_wallet(); x.pm.cash = D(r.n.cash) / 10 ** 6; await x.guard()
    if proven: mv.keep({"wallets": w, "transit": dict(T), "proved": {"predict": 1.0, "poly": 1.0}})
    if on: mv.on.touch()
    return x, mv, br, st


async def turn(x, k=8):
    """Een paar rondjes van de bot, en wachten tot een overboeking klaar is."""
    for _ in range(k):
        await x.mv.tick(); await asyncio.sleep(.06)
        while x.mv.task and not x.mv.task.done(): await asyncio.sleep(.02)


def total(r): return r.w.usdt / 1e18 + r.n.cash / 1e6


@pytest.mark.parametrize("pf,pm,route,usd", [(20.0, 180.0, "predict", 80), (180.0, 30.0, "poly", 75), (49.99, 149.99, "predict", 50), (0.5, 300.0, "predict", 125)])
def test_maakt_gelijk(tmp_path, monkeypatch, pf, pm, route, usd):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            if route == "predict" or pf: r.feed.b.clear()
            x, mv, br, st = await setup(r, tmp_path, pf, pm); await turn(x); assert [(a, D(n) / D(10 ** (6 if a == "predict" else 18))) for a, _, n in br.sent] == [(route, D(usd))]
            m = mv.b.rows()[-1]; assert m["state"] == V.DONE and not x.s.hold and total(r) == pytest.approx(pf + pm - .02, abs=1e-6) and min(r.w.usdt / 1e18, r.n.cash / 1e6) >= min(100, usd) - 1
            assert x.pf.funds() == pytest.approx(r.w.usdt / 1e18) and float(x.pm.cash) == pytest.approx(r.n.cash / 1e6); await turn(x, 4); assert len(br.sent) == 1
            d = json.dumps(x.report()); assert x.report()["move"]["on"] and not any(a.lower() in d.lower() for a in (*T.values(), *br.w.values()))                      # geen adressen op het dashboard
    run(t())


@pytest.mark.parametrize("pf,pm", [(50.0, 150.0), (114.0, 99.0), (45.0, 60.0), (30.0, 40.0), (0.0, 20.0)])
def test_niets_doen(tmp_path, monkeypatch, pf, pm):
    async def t():
        async with rig(tmp_path, monkeypatch) as r: r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, pf, pm); await turn(x); assert not br.sent and mv.on.exists() and not x.s.hold
    run(t())


def test_uit_noodstop_en_open_ronde(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x, mv, br, _ = await setup(r, tmp_path, 40.0, 160.0, on=False); await turn(x, 4); assert not br.sent
            mv.on.touch(); (tmp_path / "STOP").touch(); await turn(x, 4); assert not br.sent; (tmp_path / "STOP").unlink(); await x.guard()
            await go(x); assert r.a.pos; await turn(x, 5); assert not br.sent and "open" in mv.say                                                            # ronde open: niets verplaatsen
    run(t())


def test_tijdens_verdelen_koopt_hij_niets(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x, mv, br, _ = await setup(r, tmp_path, 40.0, 160.0); br.delay = .4
            while not br.sent: await mv.tick(); await asyncio.sleep(.03)
            n = r.w.submits
            for _ in range(4): await x.tick(); await asyncio.sleep(.02)
            assert x.s.hold and r.w.submits == n and "verdeeld" in x.s.note and x.report()["move"]["busy"]
            while x.tasks: await asyncio.sleep(.05)
            await go(x); assert r.w.submits == n + 1 and r.a.pos                                                                                              # daarna gewoon verder
    run(t())


@pytest.mark.parametrize("route", ["predict", "poly"])
@pytest.mark.parametrize("wat", ["doorgeefadres", "wallet_a", "wallet_b", "pin", "munt"])
def test_iets_klopt_niet_dan_gaat_er_niets_weg(tmp_path, monkeypatch, route, wat):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, *((20.0, 180.0) if route == "predict" else (180.0, 20.0))); p = mv.pins()
            if wat == "doorgeefadres": br.change[route] = EVIL
            if wat == "wallet_a": p["wallets"]["predict"] = EVIL; mv.keep(p)
            if wat == "wallet_b": p["wallets"]["poly"] = EVIL; mv.keep(p)
            if wat == "pin": p["transit"][route] = EVIL; mv.keep(p)
            if wat == "munt": monkeypatch.setattr(x.ex.chain, "usdt", NS(address=EVIL))
            await turn(x); assert not br.sent and not mv.on.exists() and mv.bad.exists() and not x.s.hold and x.report()["move"]["bad"]; await turn(x, 4); assert not br.sent
    run(t())


@pytest.mark.parametrize("nep", [None, "", "0x123", 5, "0x" + "0" * 40, "0x" + "0" * 39 + "1", "wallet", V.USDT])
def test_vreemd_antwoord_van_de_brug(tmp_path, monkeypatch, nep):
    async def t():
        async with rig(tmp_path, monkeypatch) as r: r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, 20.0, 180.0); br.change["predict"] = br.w["predict"] if nep == "wallet" else nep; await turn(x); assert not br.sent and not mv.on.exists()
    run(t())


@pytest.mark.parametrize("route", ["predict", "poly"])
def test_antwoord_kwijt_wordt_nooit_dubbel_verstuurd(tmp_path, monkeypatch, route):
    async def t():
        async with rig(tmp_path, monkeypatch) as r: r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, *((20.0, 180.0) if route == "predict" else (180.0, 20.0))); br.mode = "weg_na"; await turn(x); assert len(br.sent) == 1 and mv.b.rows()[-1]["state"] == V.DONE and mv.on.exists()
    run(t())


@pytest.mark.parametrize("route", ["predict", "poly"])
@pytest.mark.parametrize("mode", ["weg_voor", "komt_niet", "brug_faalt"])
def test_komt_niet_aan_dan_uit_en_melding(tmp_path, monkeypatch, route, mode):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, *((20.0, 180.0) if route == "predict" else (180.0, 20.0))); br.mode = mode; await turn(x)
            assert len(br.sent) == (mode != "weg_voor") and mv.b.rows()[-1]["state"] == V.STUCK and not mv.on.exists() and x.report()["move"]["bad"] and not x.s.hold; n = len(br.sent); br.mode = ""; await turn(x, 5); assert len(br.sent) == n
            if mode == "komt_niet": br.arrive(route, D(80)); mv.late = 0; await turn(x, 2); assert mv.b.rows()[-1]["state"] == V.DONE and "toch aangekomen" in x.report()["move"]["bad"] and not mv.on.exists()
    run(t())


@pytest.mark.parametrize("route,mode", [("predict", "teruggedraaid"), ("poly", "teruggedraaid"), ("predict", "geweigerd"), ("poly", "zou_mislukken"), ("predict", "duur"), ("poly", "brug_weg")])
def test_mislukt_zonder_dat_geld_weg_is(tmp_path, monkeypatch, route, mode):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, *((20.0, 180.0) if route == "predict" else (180.0, 20.0))); br.mode = mode; await turn(x); assert not br.sent and total(r) == 200 and not x.s.hold and mv.next > time.time() and mv.on.exists()
            if mode in ("teruggedraaid", "geweigerd"): mv.next = 0; await turn(x); assert not mv.on.exists() and not br.sent                                   # twee keer mis: uit
            else: br.mode = ""; mv.next = 0; await turn(x); assert len(br.sent) == 1 and mv.b.rows()[-1]["state"] == V.DONE                                   # later wel
    run(t())


def test_andere_transactie_op_de_blockchain(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r: r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, 180.0, 20.0); br.mode = "ander_log"; await turn(x); assert mv.b.rows()[-1]["state"] == V.STUCK and not mv.on.exists()
    run(t())


def test_andere_transactie_loopt_nog(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r: r.feed.b.clear(); x, mv, br, st = await setup(r, tmp_path, 180.0, 20.0); st.pending = 1; await turn(x); assert not br.sent; st.pending = 0; mv.next = 0; await turn(x); assert len(br.sent) == 1
    run(t())


@pytest.mark.parametrize("route", ["predict", "poly"])
def test_herstart_halverwege(tmp_path, monkeypatch, route):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, *((20.0, 180.0) if route == "predict" else (180.0, 20.0))); br.delay = .5
            while not br.sent: await mv.tick(); await asyncio.sleep(.03)
            mv.task.cancel(); await asyncio.gather(mv.task, return_exceptions=True); assert mv.b.rows()[-1]["state"] == V.SENT
            new = V.Mover(x, x.home, br); new.POLL, new.ARRIVE_S = .03, 2; x.mv = new; x.s.hold = ""; new.begin(); assert x.s.hold; await turn(x); assert len(br.sent) == 1 and new.b.rows()[-1]["state"] == V.DONE and not x.s.hold
            i = new.b.add(t=time.time(), kind="auto", route=route, usd="80", src0="1", dst0="1", state=V.PLAN); new.begin(); assert new.b.rows("id=?", i)[0]["state"] == V.NOT      # opgeschreven maar nooit verstuurd
    run(t())


def test_noodstop_vlak_voor_versturen(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, 20.0, 180.0); real = mv.verify
            async def v(k): (tmp_path / "STOP").touch(); return await real(k)
            mv.verify = v; await turn(x); assert not br.sent and not x.s.hold
    run(t())


def test_hoogstens_vier_per_dag(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, 20.0, 180.0); mv.REST = 0
            for _ in range(7): await turn(x, 5); r.w.usdt, r.n.cash = 20 * 10 ** 18, 180 * 10 ** 6; await mv.fresh()
            assert len(br.sent) == 4 and "vandaag" in mv.say
            mv.PER_DAY, mv.REST = 9, 1800; await turn(x, 5); assert len(br.sent) == 4                                                                         # en minstens een half uur ertussen
    run(t())


def test_versturen_kan_alleen_een_vaste_route(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, 200.0, 200.0)
            for route, usd in ((EVIL, D(5)), ("predict", D(126)), ("predict", D("4.99")), ("poly", D("50.001")), ("poly", 50.0), ("poly", D(-5))):
                with pytest.raises(V.Refuse): await mv.pay(1, route, usd)
            assert not br.sent
    run(t())


def test_toeval(tmp_path, monkeypatch):
    """Veel willekeurige standen en storingen: nooit geld naar een vreemd adres, nooit dubbel, nooit twee tegelijk."""
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, st = await setup(r, tmp_path, 100.0, 100.0); mv.REST = 0; mv.PER_DAY = 10 ** 6; mv.ARRIVE_S = .15; g = random.Random(7)
            for k in range(90):
                lo, hi = g.randrange(0, 50), g.randrange(90, 250); lo, hi = (lo, hi) if g.random() < .5 else (hi, lo); r.w.usdt, r.n.cash = lo * 10 ** 18, hi * 10 ** 6; br.mode = g.choice(["", "", "weg_na", "weg_voor", "komt_niet", "duur", "brug_faalt", "teruggedraaid", "geweigerd", "zou_mislukken", "brug_weg"]); br.change = {g.choice(list(T)): EVIL} if g.random() < .15 else {}
                n, m = len(br.sent), len(mv.b.rows()); await mv.fresh(); mv.next = 0; mv.on.touch(); mv.SURE_S = .01; await turn(x, 3); assert len(br.sent) - n <= len(mv.b.rows()) - m and not mv.b.rows("state IN ('PLAN','SENT')") and not x.s.hold; await asyncio.sleep(.06)
            assert len(br.sent) > 25 and {a[0] for a in br.sent} == set(T) and all(a[1] == T[a[0]] for a in br.sent)
    run(t())


# ── de test van $5 en de bediening ─────────────────────────────────────────
def test_geldtest(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, 114.0, 99.0, on=False, proven=False); mv.on.touch(); await turn(x, 3); assert not br.sent and not mv.proven(); mv.on.unlink()
            mv.ask.touch(); await turn(x, 2); assert [(a, n) for a, _, n in br.sent] == [("predict", 5 * 10 ** 6), ("poly", 5 * 10 ** 18)] and mv.proven() and not mv.ask.exists() and not mv.bad.exists() and mv.pin.stat().st_mode & 0o77 == 0
            assert not mv.on.exists() and not x.s.hold; await turn(x, 3); assert len(br.sent) == 2                                                            # goedgekeurd is nog niet aangezet
    run(t())


@pytest.mark.parametrize("mode", ["komt_niet", "teruggedraaid", "wisselt"])
def test_geldtest_mislukt(tmp_path, monkeypatch, mode):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.feed.b.clear(); x, mv, br, _ = await setup(r, tmp_path, 114.0, 99.0, on=False, proven=False); br.mode = mode; k = [0]
            if mode == "wisselt":
                real = br.request
                async def q(m, p, json=None): k[0] += 1; br.change["predict"] = "0x" + f"{k[0] + 2 ** 40:040x}"; return await real(m, p, json)
                br.request = q
            mv.ask.touch(); await turn(x, 4); assert len(br.sent) == (mode == "komt_niet") and not mv.proven() and mv.bad.exists() and not mv.ask.exists() and not x.s.hold
    run(t())


def test_bediening(tmp_path, capsys):
    h = tmp_path; s = h / "STOP"; ja = lambda *_: "JA"
    assert V.command_test(h, s, ja) == 1 and V.command_on(h, ja) == 1                                                                                          # bot draait niet, nog geen test
    (h / "stand.json").write_text(json.dumps({"t": time.time()})); s.touch(); assert V.command_test(h, s, ja) == 1; s.unlink(); assert V.command_test(h, s, lambda *_: "nee") == 1 and not (h / "verdelen_test").exists()
    b = V.Book(h / "verdelen.db")
    def bot(ok):
        def sleep(_):
            i = b.add(t=time.time(), kind="test", route="predict", usd="5", src0="1", dst0="1", state=V.DONE, got="4.98", t1=time.time() + 30)
            if ok: (h / "verdelen_test").unlink()
            else: (h / "verdelen_fout").write_text("kapot")
        return sleep
    assert V.command_test(h, s, ja, bot(True)) == 0 and "WERKT" in capsys.readouterr().out; assert V.command_test(h, s, ja, bot(False)) == 1 and "kapot" in capsys.readouterr().out
    (h / "verdelen.json").write_text(json.dumps({"proved": {"predict": 1}})); assert V.command_on(h, ja) == 1
    (h / "verdelen.json").write_text(json.dumps({"proved": {"predict": 1, "poly": 1}})); assert V.command_on(h, lambda *_: "nee") == 1 and not (h / "VERDELEN_AAN").exists(); assert V.command_on(h, ja) == 0 and (h / "VERDELEN_AAN").exists() and not (h / "verdelen_fout").exists()


def test_polymarket_betaalt_zelf_uit(tmp_path, monkeypatch):
    """23 dec 2026: Polymarket had de winst al uitbetaald voordat onze bot de uitslag had. Geen vals alarm, maar tijdens de ronde nog wel."""
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); await go(x); n = r.n.have[DN]; assert n > 0 and not await x.pm.compare(); r.n.have[DN] = 0; assert await x.pm.compare()   # ronde loopt nog: wel een fout
            i = json.loads(x.led.rounds()[0]["info"]); i["end"] = time.time() - 30; x.led.db.execute("UPDATE rounds SET info=?", (json.dumps(i),)); assert not await x.pm.compare()
            r.n.have[DN] = n + 5 * 10 ** 6; assert await x.pm.compare()                                                                                       # te veel aandelen blijft altijd een fout
    run(t())
