"""Startprogramma van strategie 4: Runner tegen nagemaakte platforms, en de bediening op de server."""
import asyncio
import json
import os
import time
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
            x = await runner(r, tmp_path); r.a.rows += [{"t": time.time(), "title": k, "pnl": p, "paid": 10.0, "reason": "uitslag"} for k, p in (("BTC 5m", 1.5), ("BTC 5m", -.5), ("ETH 15m", 2.0))]
            d = x.report(); assert d["curve"][-1] == 3.0 == d["pnl"] and d["by"] == {"BTC 5m": [2, 1.0], "ETH 15m": [1, 2.0]} and d["wins"] == 2 and d["n"] == 3; json.dumps(d)
    run(t())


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


def test_doorsturen(monkeypatch):
    import pair_dash as P
    got = {}
    class R:
        def __enter__(s): return s
        def __exit__(s, *a): pass
        def read(s): return b"true"
    monkeypatch.setattr(P.urllib.request, "urlopen", lambda q, timeout: got.update(u=q.full_url, b=json.loads(q.data)) or R())
    assert P.push("https://x/", "k", "c", {"n": 1}) and got["u"].endswith("/rpc/pf_live_put") and got["b"]["p_kind"] == "pair" and got["b"]["p_doc"] == {"n": 1}
