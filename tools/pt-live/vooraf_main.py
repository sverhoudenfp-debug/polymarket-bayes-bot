#!/usr/bin/env python3
"""Vooraf-bot met Telegram-bediening.

  python vooraf_main.py --instellen   Telegram-code en wachtwoord invoeren (blijft op deze server)
  python vooraf_main.py --controle    kijkt of alles klaar is; verstuurt geen orders
  python vooraf_main.py               de bot zelf. Begint altijd op nepgeld en pauze; echt geld zet je in Telegram aan."""
import asyncio
import getpass
import json
import os
import re
import signal
import sys
import time
from pathlib import Path

from loguru import logger

ROOT = Path(__file__).resolve().parent
HOME = Path(os.environ.get("VOORAF_HOME", ROOT / ".state" / "vooraf"))
TOKEN, LOGIN = HOME / "telegram_code", HOME / "toegang.json"
BOT3_STOP = ROOT / ".state" / "STOP"


async def setup():
    from vooraf_tg import Tg, TgError, set_pw
    HOME.mkdir(parents=True, exist_ok=True, mode=0o700); HOME.chmod(0o700)
    print("\nWat je hier typt zie je niet op het scherm. Dat hoort zo.\n")
    while True:
        t = getpass.getpass("1. Plak de code van @BotFather en druk op Enter: ").strip()
        if not re.fullmatch(r"\d{5,}:[\w-]{30,}", t): print("   Dat lijkt geen goede code. Hij ziet eruit als cijfers, een dubbele punt en letters.\n"); continue
        tg = Tg(t)
        try: me = await tg.call("getMe")
        except TgError: print("   Telegram herkent deze code niet. Probeer het nog eens.\n"); continue
        finally: await tg.close()
        print(f"   Gelukt: dit is @{me['username']}\n"); break
    while True:
        a = getpass.getpass("2. Kies een wachtwoord voor de bot (minstens 10 tekens): ")
        if len(a) < 10: print("   Te kort.\n"); continue
        if a != getpass.getpass("   Nog een keer hetzelfde wachtwoord: "): print("   Niet hetzelfde. Probeer het nog eens.\n"); continue
        break
    old = os.umask(0o077); TOKEN.write_text(t); os.umask(old); TOKEN.chmod(0o600); set_pw(LOGIN, a)
    print(f"\nKlaar. Open @{me['username']} in Telegram, druk op Start en stuur je wachtwoord.\nHet eerste account dat dat doet wordt de eigenaar. Doe het dus meteen.\n")


async def build(say):
    """(app, feed, taken). Echt geld is er alleen als het predict.fun-account compleet is ingesteld."""
    from eth_account import Account as Key
    from predict_sdk import ChainId, OrderBuilder

    import bot.pf_live as L
    import nieuw as N
    import vooraf as V
    from bot.pfvenue import _ts
    from config import Config
    from lab import Payouts
    from vooraf_tg import App

    HOME.mkdir(parents=True, exist_ok=True, mode=0o700); L.STOP_FILE = HOME / "STOP"      # alleen in dit programma: onze eigen noodstop
    cfg = Config(fast_journal=False); box = {}

    def wanted():
        a = box.get("app")
        if not a: return set(), set()
        s = a.settings; ids = {json.loads(r["info"])["m"]["id"] for e in a.engines() for r in e.l.rounds()}
        return {(c, t) for c in s.coins for t in s.tfs}, ids
    feed = V.RoundFeed(cfg, wanted); key = Key.create()               # weggooisleutel, alleen om uitslagen te lezen
    chain = L.Chain(await asyncio.to_thread(OrderBuilder.make, ChainId.BNB_MAINNET, key), key.address, key.address); pay = Payouts(chain.payout)
    settings = lambda: box["app"].settings
    ld = V.Book(HOME / "nep.db"); ds = V.DrySide(ld, feed, pay); ds.reset()
    dry = V.Engine(ds, feed, ld, settings, pay, lambda t, i=False: say("🧪 " + t, i), HOME / "STOP")
    live, why, ex = None, "", None
    try:
        ex = await L.build_live_executor(cfg, feed); await ex.login(); await ex.refresh_wallet(); ex.api_ok_ts = time.time()
        ll = V.Book(HOME / "echt.db"); live = V.Engine(V.LiveSide(ex, ll, BOT3_STOP.exists), feed, ll, settings, pay, lambda t, i=False: say("💰 " + t, i), HOME / "STOP")
    except Exception as x:
        why = f"het predict.fun-account is niet klaar ({type(x).__name__})"; logger.warning(f"echt geld niet beschikbaar: {type(x).__name__}: {str(x)[:120]}")
        if ex: await ex.close()
        ex = None
        if (HOME / "echt.db").exists(): raise                         # er kunnen nog echte rondes openstaan: dan niet zonder verder, maar opnieuw proberen
    app = box["app"] = App(HOME, dry, live, why); app.ex, app.feed = ex, feed
    http = N.Http(cfg.predict_api_key); app.http = http; seen, since = {}, [int(time.time() * 1000) - 5000]

    async def step():
        for e in app.engines(): e.step()
    async def money():
        for e in app.engines(): await e.money()
    async def claims():
        for e in app.engines(): await e.claims()
    async def trades():                                               # echte transacties vullen de nep-limietorders
        if not ds.rest: since[0] = int(time.time() * 1000) - 5000; return
        cur, top = None, since[0]
        for _ in range(5):
            r = await http.pred("/orders/matches", first=150, executedAfter=since[0] - 6000, **({"after": cur} if cur else {}))
            for m in r["data"]:
                k = (m["transactionHash"], m["taker"]["hash"], m["amountFilled"], m["priceExecuted"])
                if k in seen: continue
                t = _ts(m["executedAt"]); seen[k] = t; top = max(top, int(t * 1000))
                for x in N.norm_trade(m): ds.mk.on_trade(*x, t)
            cur = r.get("cursor")
            if not cur or len(r["data"]) < 150: break
        since[0] = top; ds.mk.sweep()
        for k in [k for k, t in seen.items() if t < time.time() - 120]: seen.pop(k)
    async def report():
        t = HOME / "stand.tmp"; t.write_text(json.dumps(app.report())); t.chmod(0o644); t.replace(HOME / "stand.json")
    jobs = [(step, .4), (money, 2), (claims, 15), (trades, 4), (report, 10)]

    async def account():                                              # snelle meldingen over onze orders; zonder werkt alles ook, alleen trager
        from bot.pf_wallet_stream import PredictWalletEventStream
        await PredictWalletEventStream(auth=ex.auth, on_event=live.x.on_event, on_reconnect=lambda: None).run(asyncio.Event())
    return app, feed, jobs, account if ex else None


async def forever(fn, every, say):
    bad = 0
    while True:
        try: await fn(); bad = 0
        except asyncio.CancelledError: raise
        except Exception as x:
            bad += 1; logger.warning(f"{fn.__name__}: {type(x).__name__}: {str(x)[:120]}")
            if bad == 20 and fn.__name__ in ("step", "money"): say(f"⚠️ Er gaat steeds iets mis ({fn.__name__}: {type(x).__name__}). Kijk even mee.", True)
        await asyncio.sleep(every if bad < 5 else max(every, 5))


async def main():
    from vooraf_tg import Guard, Panel, Tg
    if not TOKEN.exists() or not LOGIN.exists(): print("Nog niet ingesteld. Doe eerst: python vooraf_main.py --instellen"); return 78
    HOME.mkdir(parents=True, exist_ok=True); logger.remove(); logger.add(str(HOME / "vooraf.log"), level="INFO", rotation="5 MB", retention=3)
    box = {}; say = lambda t, i=False: box["p"].say(t, i) if "p" in box else None
    tg = Tg(TOKEN.read_text().strip()); g = Guard(LOGIN)
    try: app, feed, jobs, account = await build(say)
    except Exception as x:
        f = HOME / "startfout"; logger.error(f"opstarten mislukt: {type(x).__name__}: {str(x)[:150]}")
        if g.owner and (not f.exists() or time.time() - f.stat().st_mtime > 1800):
            f.touch(); await tg.call("sendMessage", chat_id=g.owner, text=f"⚠️ De bot kan niet opstarten ({type(x).__name__}). Hij blijft het vanzelf proberen. Kijk zelf even op predict.fun als er rondes openstaan.")
        await tg.close(); return 1
    g.idle = app.idle * 60.0; p = box["p"] = Panel(tg, g, app)
    await feed.start(); tasks = [asyncio.create_task(forever(f, e, say)) for f, e in jobs]
    if app.ex: tasks += [asyncio.create_task(app.ex._housekeeping()), asyncio.create_task(forever(account, 10, say))]
    tasks += [asyncio.create_task(forever(p.poll, 5, say)), asyncio.create_task(forever(p.sender, 5, say))]
    try: await tg.call("setMyCommands", commands=[{"command": "menu", "description": "Menu openen"}, {"command": "stop", "description": "Noodstop: niets nieuws kopen"}])
    except Exception as x: logger.warning(f"Telegram: {x}")
    say(f"🔄 De bot is (opnieuw) gestart: {'💰 echt geld' if app.mode == 'echt' else '🧪 nepgeld'}, {'aan' if app.engine.on else 'op pauze'}.", True)
    stop = asyncio.Event()
    for s in (signal.SIGINT, signal.SIGTERM): asyncio.get_running_loop().add_signal_handler(s, stop.set)
    await stop.wait()
    for t in tasks: t.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    busy = [t for e in app.engines() for t in e.tasks]
    if busy: await asyncio.wait(busy, timeout=12)                     # een order die onderweg is even afmaken; de rest staat in het logboek
    await tg.close(); await feed.close()
    if app.http.s: await app.http.s.close()
    if app.ex: await app.ex.close()


async def check():
    """Alleen lezen."""
    logger.remove(); out = []; app, feed, jobs, _ = await build(lambda t, i=False: out.append(t)); await feed.start()
    if app.ex: app.ex.api.allow_order_submission = False
    ok = True
    def line(good, t): nonlocal ok; ok &= bool(good); print("  OK " if good else "  NEE", t)
    for _ in range(40):
        await asyncio.sleep(.5)
        m = feed.coming("BTC", "5m", 2)
        if len(m) == 2 and all(isinstance(app.dry.choose(x, app.settings), tuple) or "prijs is" in app.dry.choose(x, app.settings) for x in m): break
    line(len(m) == 2, f"komende rondes gevonden: {len(m)} van 2")
    import vooraf as V
    for x in m:
        b = feed.orderbook(x, V.Side.YES); line(b, f"{V.tag(x)}: " + (f"Up {b['asks'][0][0]} / Down {1 - b['bids'][0][0]}" if b and b["asks"] and b["bids"] else "geen orderboek"))
    line(TOKEN.exists() and LOGIN.exists(), "Telegram-code en wachtwoord zijn ingesteld")
    print("\nEcht geld (hoeft nu nog niet):")
    if not app.live: print("  NEE", app.live_why)
    else:
        for good, t in await app.check_live(): print("  OK  in orde" if good else f"  NEE {t}")
        for x in m[:1]: _, h, c = app.live.x._limit(x, False, app.settings.limit, app.settings.shares); print(f"  OK  proef-limietorder ondertekend, NIET verstuurd (${c / V.WEI:.2f})")
    await feed.close()
    if app.http.s: await app.http.s.close()
    if app.ex: await app.ex.close()
    return 0 if ok else 1


if __name__ == "__main__":
    try: sys.exit(asyncio.run(setup() if "--instellen" in sys.argv else check() if "--controle" in sys.argv else main()) or 0)
    except KeyboardInterrupt: sys.exit(0)
