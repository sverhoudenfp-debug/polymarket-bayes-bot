"""Kleine testkoop met echt geld voor strategie 4: precies dezelfde koop-, verkoop- en uitbetaalcode als live, maar één keer en klein.

Koopt ongeveer 10 aandelen op elk platform (samen ongeveer $10), verkoopt de helft meteen terug, wacht op de uitslag, haalt de winst op en
vergelijkt daarna onze boekhouding met wat er echt op beide rekeningen bij- of afging. De noodstop van de bot zelf blijft al die tijd aan."""
import asyncio
import signal
import subprocess
import time
from decimal import Decimal as D

N_TEST, BACK, MAX_SUM, WAIT_S, UNIT = 10.5, 5.2, 1.07, 1800.0, "predictfun-strategie4"


def say(ok, txt): print(("  OK   " if ok else "  FOUT ") + txt, flush=True); return bool(ok)


def pick(r, now):
    """Een rustige ronde van 5 minuten waarin beide kanten rond de 50 cent staan, aan de veilige kant (net als de strategie)."""
    best = None
    for m in list(r.live.values()):
        slug = m.slug.removeprefix("pf-"); q = r.q.get(slug); left = m.start_ts + m.window_s - now
        if m.window_s != 300 or q is None or not 120 < left < 285 or r.s.warmed.get(slug) is not True or slug in r.s.a.pos: continue
        g, b = r.s.gap(m, q, now), r.books.get(str(m.id))
        if g is None or b is None or not b.ok: continue
        up = g > 0; lv = r.s.levels(b, up); c1, c2 = r.s.cost(lv, r.s.N), r.s.poly(slug, not up)
        if c1 is None or c2 is None or not .25 < lv[0][0] < .75 or not .25 < c2 < .8: continue
        tot = c1 / r.s.N + c2
        if tot <= MAX_SUM - .02 and (best is None or tot < best[0]): best = (tot, slug, m, up, g, c1, c2)
    return best


async def trial(r, wait_s=WAIT_S, poll=.2, after=1200.0):
    s, a = r.s, r.s.a; s.N, s.MAX_SUM, s.EDGE, s.TITLE = N_TEST, MAX_SUM, -2 * (MAX_SUM - 1), "Proef"; s.GAP, s.GAP_EST = .3, 1.0; good = True; r.books = {}
    await r.begin(); await r.ex.refresh_wallet(); await r.pm.refresh()
    bad = [t for ok, t in r.verdict() if not ok]
    if bad or not r.pm.ready or a.pos: say(False, "niet begonnen: " + ("; ".join(bad) or r.pm.halt or "er staat nog een ronde open")); return 1
    pf0, pm0 = r.ex.wallet_usdt / 1e18, float(r.pm.cash)
    print(f"\n  Saldo nu: predict.fun ${pf0:.2f}, Polymarket ${pm0:.2f}\n  Zoeken naar een geschikte ronde (duurt meestal een paar minuten)...", flush=True)
    t0, tries, slug = time.time(), 0, None
    while time.time() - t0 < wait_s and tries < 4:
        now = time.time()
        for m in await r.snapshot():
            k = m.slug.removeprefix("pf-"); q = r.q.get(k); r.books[str(m.id)] = await r.ubook(str(m.id))
            if m.window_s == 300 and q is not None and k not in s.warmed and m.start_ts <= now < m.start_ts + 180: s.warmed[k] = False; r.spawn(s.warm(k, q, m))
        x = pick(r, time.time()); why = s.blocked()
        if x is None or why: await asyncio.sleep(poll); continue
        tot, slug, m, up, g, c1, c2 = x; tries += 1
        print(f"\n  Ronde {m.asset} 5m: {'Up' if up else 'Down'} op predict.fun en {'Down' if up else 'Up'} op Polymarket, samen {tot * 100:.1f} cent per paar", flush=True)
        s.busy.add(slug); s.res[slug] = (c1, c2 * s.N); await s.buy(slug, m, up, 1 - tot, g, c2)
        if slug in a.pos: break
        print("  predict.fun kon niet kopen tegen deze prijs. Er is niets uitgegeven, ik probeer het nog eens.", flush=True); await asyncio.sleep(1)
    p = a.pos.get(slug)
    if p is None: say(False, "geen koop gelukt. Er is geen geld gebruikt. Probeer het later nog eens"); return 1
    for w in p["how"]: print("       ", w)
    if not p["pairs"]: good = say(False, f"de tweede koop lukte niet; de eerste is teruggegeven (kosten {-p['flow']:.2f} dollar). Dit is het vangnet, maar de test is niet compleet")
    else:
        say(True, f"op beide platforms gekocht: {p['yes']:.2f} en {p['no']:.2f} aandelen, ingelegd ${p['paid']:.2f}"); token = p["pm_no"] if up else p["pm_yes"]
        row = r.pm.s.db.execute("SELECT id FROM orders WHERE tag=? AND side='BUY' AND state='FILLED' ORDER BY id DESC", (slug,)).fetchone()[0]
        good &= say(await r.pm.settle(row, 90) == "CONFIRMED", "Polymarket-koop staat op de blockchain")
        good &= await same(r, m, "na het kopen")
        x = await s.pf.sell(m, up, BACK, slug); good &= say(x.ok, f"predict.fun: {x.shares:.2f} terugverkocht voor ${x.usd:.2f}" if x.ok else f"predict.fun terugverkopen lukte niet ({x.why})")
        q = s.get_poly(slug); bid = (q.no_bid if up else q.yes_bid) if q else None
        y = await r.pm.sell(token, D(str(BACK)), D(str(max(.01, round((bid or .1) - .05, 2)))), slug); good &= say(y.ok, f"Polymarket: {y.shares:.2f} terugverkocht voor ${y.usd - y.fee:.2f}" if y.ok else f"Polymarket terugverkopen lukte niet ({y.why})")
        s.sync(slug); await asyncio.sleep(min(20, 100 * poll)); good &= await same(r, m, "na het verkopen")
    print(f"\n  Nu wachten op de uitslag en de uitbetaling (nog ongeveer {max(1, round((p['end'] - time.time()) / 60) + 2)} minuten). Laat dit venster open...", flush=True)
    row = None
    while time.time() < p["end"] + after:
        await r.settle(); row = next((x for x in a.rows if x["mk"] == slug), None); w = r.led.db.execute("SELECT * FROM rounds WHERE slug=?", (slug,)).fetchone()
        if row and w["claim_pf"] and w["claim_pm"]: break
        await asyncio.sleep(15 * poll)
    if not row: say(False, "nog geen uitslag gekregen. De gewone bot handelt dit verder af"); return 1
    say(True, f"uitslag binnen: {row['reason']}, resultaat {row['pnl']:+.2f} dollar"); good &= say(w["claim_pf"], "predict.fun uitbetaald"); good &= say(w["claim_pm"], "Polymarket uitbetaald")
    for _ in range(12):
        await r.ex.refresh_wallet(); await r.pm.refresh(); pf1, pm1 = r.ex.wallet_usdt / 1e18, float(r.pm.cash); real = pf1 - pf0 + pm1 - pm0
        if abs(real - row["pnl"]) < .03: break
        await asyncio.sleep(25 * poll)
    print(f"\n  Saldo nu: predict.fun ${pf1:.2f} ({pf1 - pf0:+.2f}), Polymarket ${pm1:.2f} ({pm1 - pm0:+.2f})")
    good &= say(abs(real - row["pnl"]) < .03, f"boekhouding klopt: wij rekenden {row['pnl']:+.3f}, in het echt {real:+.3f}")
    print("\nDE TEST IS HELEMAAL GOED." if good else "\nEr ging iets niet goed. Zet de bot nog niet live en stuur dit scherm naar Claude."); return 0 if good else 1


async def same(r, m, when):
    for _ in range(8):
        bad, pf = await r.pm.compare(), await r.s.pf.clean(m)
        if pf and not bad: return say(True, f"aantallen {when} kloppen op beide platforms")
        await asyncio.sleep(2)
    return say(False, f"aantallen {when} kloppen niet: " + ("" if pf else "predict.fun ") + "; ".join(bad))


async def run():
    import pair_main as M
    from loguru import logger
    logger.remove(); logger.add(str(M.HOME / "proef.log"), level="INFO"); stop = M.HOME / "STOP_proef"; stop.unlink(missing_ok=True); M.STOP.touch(); r = await M.build(stop=stop); loops = []
    try:
        async def account():
            from bot.pf_wallet_stream import PredictWalletEventStream
            await PredictWalletEventStream(auth=r.ex.auth, on_event=r.pf.on_event, on_reconnect=lambda: None).run(asyncio.Event())
        r.ex._task = asyncio.create_task(r.ex._housekeeping()); loops = [asyncio.create_task(M.forever(f, e)) for f, e in ((account, 5), (r.guard, 5))]
        return await trial(r)
    finally:
        stop.touch()                                                  # vanaf hier kan ook deze test niets meer kopen
        for t in loops: t.cancel()
        await asyncio.gather(*loops, return_exceptions=True); r.s.a.save(); await M.close(r)


def command(ctl=lambda x: subprocess.run(["systemctl", x, UNIT], check=True)):
    print("\nTestkoop met ECHT GELD: ongeveer $5 op elk platform, één ronde van 5 minuten.\nMeestal kost dit $0,50 tot $1 (kosten van kopen en terugverkopen). In het slechtste geval (beide kanten verliezen) ongeveer $6.\nDe bot zelf blijft uit; de noodstop blijft aan.")
    if input("Typ PROEF om te beginnen: ").strip().upper() != "PROEF": print("Niets gedaan."); return 1
    def bye(*_): raise KeyboardInterrupt
    for s in (signal.SIGHUP, signal.SIGTERM): signal.signal(s, bye)
    ctl("stop")
    try: return asyncio.run(run())
    finally: ctl("start")                                             # met de noodstop aan; handelt een open testronde zo nodig verder af
