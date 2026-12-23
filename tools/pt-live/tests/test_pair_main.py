"""Startprogramma van strategie 4: Runner tegen nagemaakte platforms, en de bediening op de server."""
import asyncio
import json
import sqlite3
import os
import time
from decimal import Decimal as D
from types import SimpleNamespace as NS

import pytest

pytest.importorskip("polymarket")
import pair_main as M
from tests.test_pair_live import DN, books_ok, rig, run


async def runner(r, tmp):
    async def snap(): return [r.m]
    async def psnap(): return [r.q]
    async def openo(first=50): return {"data": r.open}
    r.open = []; r.w.get_open_orders = openo; r.feed.snapshot = snap; home = tmp / "home"; home.mkdir(exist_ok=True); r.pm.can_claim = False
    x = M.Runner(r.ex, r.pm, r.feed, NS(snapshot=psnap), NS(s=None), r.w.payout, home, tmp / "STOP"); x.pf.POLL = (.03,) * 400; x.s.PAUSE = .05; x.s.RETRY_S = 1.0
    async def learn(): x.s.base = {k: (0.0, time.time()) for k in ("BTC", "ETH", "BNB")}
    x.s.learn = learn; await x.begin(); r.a, r.s, r.led = x.a, x.s, x.led; return x


async def go(x, k=2):
    for _ in range(k):
        await x.tick(); await asyncio.sleep(.05)
        while x.tasks: await asyncio.gather(*list(x.tasks))


def test_kopen_en_noodstop(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            (tmp_path / "STOP").touch(); x = await runner(r, tmp_path); await go(x, 3); assert r.w.submits == 0 and "noodstop" in x.s.note and not x.pm.ready
            (tmp_path / "STOP").unlink(); x.try_at = 0; await x.guard(); assert x.pm.ready; await go(x); assert r.a.pos[r.slug]["pairs"] == 1 and r.n.have[DN] > 14e6; books_ok(r)
            assert all(ok for ok, _ in x.verdict()); await x.write(); d = json.loads((tmp_path / "home" / "stand.json").read_text()); assert len(d["open"]) == 1 and not d["stop"] and "sleutel" not in json.dumps(d)
            (tmp_path / "STOP").touch(); n = r.w.submits; await asyncio.sleep(.1); await go(x); assert r.w.submits == n
    run(t())


def test_andere_bot_op_hetzelfde_account(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); r.open = [{"order": {"hash": "0x" + "9" * 64}}]; x.f_at = 0; await x.guard(); await go(x, 3); assert r.w.submits == 0 and "andere bot" in x.s.note and not x.verdict()[0][0]
            async def down(first=50): raise OSError
            r.w.get_open_orders = down; x.f_at = 0; await x.guard(); await go(x); assert r.w.submits == 0                                            # niet te lezen: ook niet kopen
            async def none(first=50): return {"data": []}
            r.w.get_open_orders = none; x.f_at = 0; await x.guard(); await go(x); assert r.w.submits == 1
    run(t())


def test_ronde_met_aandelen_van_een_ander(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            r.w.tokens[int(r.m.token_id_yes)] = 10 ** 19; x = await runner(r, tmp_path); await go(x, 4); assert r.w.submits == 0 and x.s.warmed[r.slug] is False
    run(t())


def test_instellen_bewaart_veilig(tmp_path, monkeypatch, capsys):
    for k, v in (("HOME", tmp_path / "h"), ("KEY", tmp_path / "h/k"), ("CFG", tmp_path / "h/c.json"), ("STOP", tmp_path / "h/STOP")): monkeypatch.setattr(M, k, v)
    key = "0x" + "1f" * 32; a = iter(["fout", "0x" + "a" * 40, "0x" + "b" * 40]); g = iter(["mis", key, "relayer-geheim"]); monkeypatch.setattr("builtins.input", lambda *_: next(a)); monkeypatch.setattr(M.getpass, "getpass", lambda *_: next(g))
    M.setup(); o = capsys.readouterr().out; assert key[2:] not in o and "relayer-geheim" not in o and M.STOP.exists() and all(os.stat(p).st_mode & 0o77 == 0 for p in (M.KEY, M.CFG)) and json.loads(M.CFG.read_text())["wallet"] == "0x" + "a" * 40


def test_aanzetten_vraagt_live(tmp_path, monkeypatch):
    for k, v in (("HOME", tmp_path), ("STOP", tmp_path / "STOP")): monkeypatch.setattr(M, k, v)
    M.STOP.touch(); res = {"c": 1}
    async def chk(): return res["c"]
    monkeypatch.setattr(M, "check", chk); monkeypatch.setattr("builtins.input", lambda *_: "LIVE"); assert M.switch_on() == 1 and M.STOP.exists()             # controle niet goed: nooit aan
    res["c"] = 0; monkeypatch.setattr("builtins.input", lambda *_: "ja"); assert M.switch_on() == 1 and M.STOP.exists()
    monkeypatch.setattr("builtins.input", lambda *_: "LIVE"); assert M.switch_on() == 0 and not M.STOP.exists()


def test_cijfers_voor_dashboard(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); r.a.rows += [{"t": time.time(), "title": k, "pnl": p, "paid": 10.0, "reason": w, "pair": q, "how": ["predict U 0.5", "polymarket D 0.4"]} for k, p, w, q in (("Proef", -5.85, "beide verloren", 5), ("BTC 5m", 1.5, "uitslag", 15), ("BTC 5m", -.5, "uitslag", 0), ("ETH 15m", 2.0, "beide gewonnen", 15))]
            await go(x); d = x.report(); assert d["curve"][-1][1] == 3.0 == d["pnl"] and d["by"] == {"BTC 5m": [2, 1.0], "ETH 15m": [1, 2.0]} and d["wins"] == 2 and d["n"] == 3 and d["proef"] == -5.85
            assert d["end"] == {"gewoon": [1, 1.5], "tweede koop mislukt": [1, -.5], "beide gewonnen": [1, 2.0]} and len(d["last"]) == 4 and d["last"][0]["k"] == 1 and d["open"][0]["pairs"] == 1 and d["open"][0]["end"]; json.dumps(d)
            x.ex.wallet_gas = 10 ** 14; r.a.pos.clear(); assert "BNB" in x.report()["low"]
    run(t())


@pytest.mark.parametrize("antw,stuk,code", [("JA", False, 0), ("nee", False, 1), ("JA", True, 1)])
def test_ophalen(tmp_path, monkeypatch, capsys, antw, stuk, code):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            await r.step(); r.pm.s.finish(DN, D("15"), D("15")); r.pm.can_claim = True; k = []
            async def conn(): return r.pm
            async def redeem(c):
                k.append(c)
                if stuk: raise RuntimeError("weg")
                r.n.cash += r.n.have[DN]; r.n.have[DN] = 0
            async def cond(t): return "0xc"
            async def dicht(): pass
            async def kort(*_): pass
            r.pm.x.redeem, r.pm.x._cond, r.pm.x.close = redeem, cond, dicht; monkeypatch.setattr(M, "connect_poly", conn); monkeypatch.setattr("builtins.input", lambda *_: antw); monkeypatch.setattr(M.asyncio, "sleep", kort)
            return await M.fetch(), k
    got, k = run(t()); o = capsys.readouterr().out; assert got == code and len(k) == (antw == "JA") and ("OPHALEN WERKT" in o) == (code == 0)


def test_kleine_bundels(monkeypatch):
    import polymarket
    import pm_live as P
    n = []
    async def many(q, **k): n.append(len(q)); return list(q)
    c = NS(_ctx=NS(rpc=NS(eth_call_batch=many)))
    async def create(**k): return c
    monkeypatch.setattr(polymarket.AsyncSecureClient, "create", create); x = asyncio.run(P.Sdk.connect("k", "0x1")); assert asyncio.run(x.c._ctx.rpc.eth_call_batch(list(range(19)))) == list(range(19)) and n == [8, 8, 3]


@pytest.mark.parametrize("claim,antw,verwacht,gedaan", [(True, "JA", 0, 1), (True, "nee", 1, 0), (False, "JA", 1, 0), (True, None, 0, 0)])
def test_toestemming(monkeypatch, claim, antw, verwacht, gedaan):
    import polymarket._internal.actions.relayer.approvals as A
    n = {"open": 0 if antw is None else 3, "calls": 0}
    async def state(*_, **k): return NS(missing=NS(erc20=[1] * n["open"], erc1155=[]))
    async def setup(): n["calls"] += 1; n["open"] = 0
    async def dicht(): n["dicht"] = 1
    async def conn(): return NS(can_claim=claim, x=NS(cfg=None, close=dicht, c=NS(_ctx=NS(rpc=None, wallet="0x"), setup_trading_approvals=setup)))
    def vraag(*_): assert antw is not None; return antw
    monkeypatch.setattr(A, "get_trading_approvals_state", state); monkeypatch.setattr(M, "connect_poly", conn); monkeypatch.setattr("builtins.input", vraag)
    assert asyncio.run(M.permit()) == verwacht and n["calls"] == gedaan and n["dicht"] == 1


def test_doorsturen():
    import httpx
    import pair_dash as P
    got = {}
    def srv(q): got.update(u=str(q.url), b=json.loads(q.content)); return httpx.Response(200, json=True)
    assert P.push(httpx.Client(transport=httpx.MockTransport(srv)), "https://x/", "k", "c", "radar", {"n": 1}) and got["u"].endswith("/rpc/pf_live_put") and got["b"] == {"p_code": "c", "p_kind": "radar", "p_doc": {"n": 1}}


def test_radar_laat_hetzelfde_zien_als_de_strategie(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); rows, px = x.look(time.time()); assert rows[0]["d"] == 1 and rows[0]["n"] == 0 and rows[1] is None and px[0][:4] == [510, 500, 570, 440]
            s = x.s; b = r.feed.book(r.m.id); assert px[0][4] == round((s.cost(s.levels(b, True), s.N) / s.N + s.poly(r.slug, False)) * 1000)
            n = r.w.submits; [await x.radar() for _ in range(12)]; assert r.w.submits == n
            await go(x); await x.radar(); d = json.loads((x.home / "radar.json").read_text()); q = d["r"][0]; assert q["n"] == 1 and .9 < q["c"] < 1 and q["e"] > 0 and len(d["x"]) == 8 and len(d["h"]) == 2 and len(json.dumps(d)) < 9000
            r.q.ref_price = 100.0; rows, _ = x.look(time.time()); assert rows[0]["d"] == 0 and "dicht" in rows[0]["why"]
            r.feed.b.clear(); r.q.yes_price = None; _, px = x.look(time.time()); assert px[0][:3] == [None, None, None] and px[0][4:] == [None, None]
    run(t())


def test_landcontrole_hapert(tmp_path, monkeypatch):
    """Eén mislukte landcontrole mag niet tot halve paren leiden: óf gewoon doorgaan, óf ook de eerste koop niet doen."""
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); ok = r.pm._geo
            async def weg(): raise OSError
            r.pm._geo = weg; r.pm._geo_at -= 700; await r.pm.refresh(); await go(x); assert r.a.pos[r.slug]["pairs"] == 1; books_ok(r)
            n = r.w.submits; r.pm._geo_at -= 3000; await r.pm.refresh(); await asyncio.sleep(.1); await go(x, 3); assert r.w.submits == n and "landcontrole" in x.s.note
            r.pm._geo = ok; await r.pm.refresh(); await go(x); assert r.w.submits == n + 1; books_ok(r)
    run(t())


@pytest.mark.parametrize("waar", ["eerste", "tweede", "allebei_stil"])
def test_onverwachte_storing_laat_niets_half(tmp_path, monkeypatch, waar):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path)
            if waar == "eerste":
                real = x.pf._outcome
                async def stuk(i): await real(i); x.pf._outcome = real; raise RuntimeError("weg")
                x.pf._outcome = stuk
            elif waar == "tweede":
                async def stuk(*a, **k): raise RuntimeError("weg")
                r.pm.buy = stuk
            else:
                async def niets(*a, **k): raise RuntimeError("weg")
                x.s.hedge = niets; lv = x.s.level; k = {"n": 0}
                async def een(*a, **kw):
                    k["n"] += 1
                    if k["n"] == 1: return None                       # ook het opruimen valt één keer uit
                    return await lv(*a, **kw)
                x.s.level = een
            await go(x, 3); p = r.a.pos[r.slug]; assert p["yes"] < .01 and p["no"] == 0 and p["stop"] and not r.led.loose(); books_ok(r)
    run(t())


def test_vergeten_order_wordt_opgezocht(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); real, rec = x.pf._outcome, x.s.recover
            async def stuk(i): await real(i); x.pf._outcome = real; raise RuntimeError("weg")
            async def nee(*a): x.s.recover = rec
            x.pf._outcome, x.s.recover = stuk, nee; await go(x); assert r.led.loose()
            await x.guard(); await go(x, 3); assert not r.led.loose() and r.a.pos[r.slug]["yes"] < .01; books_ok(r)
    run(t())


def test_twee_rondes_delen_hetzelfde_geld_niet(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); await go(x); await asyncio.sleep(.1); n = r.w.submits; x.s.res["andere"] = (5.0, float(r.pm.cash) - 5)
            await go(x); assert r.w.submits == n; x.s.res.pop("andere"); await go(x); assert r.w.submits == n + 1
    run(t())


def test_geen_vals_alarm_wel_echt_alarm(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); await go(x); r.pm.s.db.execute("UPDATE orders SET t=t-100"); r.pm.s.db.commit(); bal = r.pm.x.balance
            async def weg(token=None): raise OSError
            r.pm.x.balance = weg; [await r.pm.refresh() for _ in range(3)]; assert r.pm.ready and not r.pm.halt
            r.pm.x.balance = bal; h = r.n.have[DN]; r.n.have[DN] = h - 3_000_000; await r.pm.refresh(); assert not r.pm.halt; await r.pm.refresh(); assert "kloppen niet" in r.pm.halt and not r.pm.ready and "kloppen" in x.s.blocked()
            r.n.have[DN] = h; x.try_at = 0; await x.guard(); assert r.pm.ready and not r.pm.halt                                                     # weer goed: vanzelf verder
    run(t())


def test_saldo_zichtbaar_met_noodstop(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            (tmp_path / "STOP").touch(); x = await runner(r, tmp_path); r.n.cash = 55_000_000; await x.refresh(); assert x.report()["poly"] == 55 and not r.pm.ready
    run(t())


@pytest.mark.parametrize("uit", [1, 0])
def test_proefkoop(tmp_path, monkeypatch, capsys, uit):
    import pair_proef as T
    async def t():
        async with rig(tmp_path, monkeypatch, ends_in=200) as r:
            r.poly(.55, .52); r.feed.set(r.m, .49, .50); x = await runner(r, tmp_path); b0 = x.begin
            async def snap(): return [r.m]
            async def get(*a, **k): return [{"markets": [{"closed": True, "outcomePrices": json.dumps([str(uit), str(1 - uit)])}]}]
            x.http = x.s.http = NS(get=get); real = x.settle
            async def settle():
                for p in r.a.pos.values(): p["end"] = time.time() - 60
                r.w.pay[r.m.condition_id] = (uit, 1 - uit, 1); x.s.chk = {}; await real()
            async def claim(slug, token):                             # Polymarket betaalt Down uit als Up verliest
                n, r.n.have[token] = r.n.have[token], 0; r.n.cash += n * (1 - uit); return True
            x.settle = settle; x.pm.claim = claim; x.s.claim_pm = True
            code = await T.trial(x, wait_s=5, poll=.01, after=80); return code, r
    code, r = run(t()); o = capsys.readouterr().out; print(o)
    assert code == 0 and "FOUT" not in o and "HELEMAAL GOED" in o and "op beide platforms gekocht" in o and o.count("terugverkocht voor") == 2 and "uitslag binnen" in o and "aantallen na het verkopen kloppen" in o


def test_proef_vraagt_toestemming(monkeypatch):
    import pair_proef as T
    k = []
    async def nep(): k.append("run"); return 0
    monkeypatch.setattr(T, "run", nep); monkeypatch.setattr("builtins.input", lambda *_: "ja"); assert T.command(k.append) == 1 and not k
    monkeypatch.setattr("builtins.input", lambda *_: "PROEF"); assert T.command(k.append) == 0 and k == ["stop", "run", "start"]


def test_afstelling_onthouden(tmp_path, monkeypatch):
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); hub = lambda: NS(cl_offset={}, cl_offset_n={}); x.poly._hub, x.feed._hub = hub(), hub(); assert x.warming() == ["BTC", "ETH", "BNB"] and x.report()["warm"] == ["BTC", "ETH", "BNB"]
            for h, o in ((x.poly._hub, -.0011), (x.feed._hub, .00003)): h.cl_offset["BTC"], h.cl_offset_n["BTC"] = o, 4
            x.recall(True); x.poly._hub, x.feed._hub = hub(), hub(); x.recall(); assert x.poly._hub.cl_offset == {"BTC": -.0011} and x.feed._hub.cl_offset == {"BTC": .00003} and x.warming() == ["ETH", "BNB"]
            f = x.home / "afstelling.json"; f.write_text(json.dumps({"poly BTC": [-.0011, 4, time.time() - 7200], "BTC": [-.0011, 1, time.time()]})); x.poly._hub = hub(); x.recall(); assert not x.poly._hub.cl_offset_n   # te oud of oude vorm: opnieuw meten
    run(t())


def test_gemiddelde_koopprijs(tmp_path, monkeypatch, capsys):
    import pair_dash as P
    async def t():
        async with rig(tmp_path, monkeypatch) as r:
            x = await runner(r, tmp_path); await go(x); await asyncio.sleep(.1); a, w = r.slug.split("-")[0].upper(), r.slug.split("-")[2]
            p = r.a.pos[r.slug]; assert p["pairs"] == 1; d = x.report(); o = d["open"][0]; assert o["title"] == f"{a} {w}"
            o["end"] = int(r.slug.split("-")[3]) + int(w[:-1]) * 60                                   # de nepronde in de test duurt korter
            for q, f in ((r.led.db, "predict.db"), (r.pm.s.db, "polymarket.db")): c = sqlite3.connect(x.home / f); q.backup(c); c.close()       # zelfde namen als op de server
            P.enrich(d, x.home); up, c1, c2 = o["a"]; assert up is True and abs(c1 - p["pfc"] / p["yes"]) < 2e-4 and abs(c2 - p["pmc"] / p["no"]) < 2e-4
            row = {"t": time.time(), "mk": r.slug, "title": "BTC 5m", "pnl": 1.0, "paid": 10.0, "reason": "uitslag", "pair": 15, "how": ["predict Down 0.5", "polymarket Up 0.4"]}
            (x.home / "s4echt.jsonl").write_text("kapot\n" + json.dumps(row) + "\n"); r.a.rows.append(row); d = x.report(); d["open"] = []; P.enrich(d, x.home); assert d["last"][0]["a"] == [False, c1, c2]
            (x.home / "s4echt.jsonl").unlink(); d = x.report(); P.enrich(d, x.home); assert "a" not in d["last"][0] and d["n"] == 1 and "koopprijzen" in capsys.readouterr().err   # nooit stuk door een ontbrekend bestand
    run(t())
