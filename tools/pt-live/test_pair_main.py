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
