#!/usr/bin/env python3
"""Strategie 4 met echt geld: Up op het ene platform, Down op het andere (predict.fun en Polymarket).

  python pair_main.py --instellen   Polymarket-gegevens invoeren (blijven op deze server)
  python pair_main.py --controle    alles nalopen; verstuurt nooit een order
  python pair_main.py --toestemming Polymarket eenmalig toestaan je aandelen en dollars te gebruiken bij een order
  python pair_main.py --proef       kleine echte testkoop (ongeveer $10): kopen, terugverkopen, uitslag en uitbetaling
  python pair_main.py --ophalen     afgelopen rondes op Polymarket inwisselen (gaat normaal vanzelf)
  python pair_main.py --geldtest    $5 heen en $5 terug tussen je eigen twee wallets (de bot doet dit als er niets open staat)
  python pair_main.py --verdelen-aan / --verdelen-uit   onder $50 op een platform automatisch gelijk maken
  python pair_main.py --aan         na de controle en het woord LIVE mag de bot kopen
  python pair_main.py --noodstop    niets nieuws kopen; lopende rondes worden netjes afgehandeld
  python pair_main.py               het programma zelf (draait als dienst). Zolang de noodstop aanstaat koopt hij niets.

De beslissingen komen uit dezelfde code als de test (nieuw.PairStrategy); zie pair_live.py."""
import asyncio
import getpass
import json
import os
import re
import signal
import sys
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from loguru import logger

ROOT = Path(__file__).resolve().parent
HOME = Path(os.environ.get("PAIR_HOME", ROOT / ".state" / "strategie4"))
KEY, CFG, STOP = HOME / "polymarket_sleutel", HOME / "polymarket.json", HOME / "STOP"
TZ = ZoneInfo("Europe/Amsterdam")
PCT = 0.15                                                            # hoogstens dit deel van het totale saldo per ronde (keuze eigenaar 22 en 24 dec 2026)
GOAL_BY = datetime(2027, 1, 7, 23, 59, tzinfo=TZ).timestamp()          # streefdatum eigenaar: twee weken
MIN_EACH = 20.0                                                       # zoveel moet er minstens op elk platform staan om te beginnen
ADDR = re.compile(r"0x[0-9a-fA-F]{40}")


def private(path, text):
    old = os.umask(0o077)
    try: t = Path(path).with_suffix(".tmp"); t.write_text(text); t.chmod(0o600); t.replace(path)
    finally: os.umask(old)


def setup():
    from eth_account import Account
    HOME.mkdir(parents=True, exist_ok=True, mode=0o700); HOME.chmod(0o700); STOP.touch()
    print("\nGeheime dingen zie je niet op het scherm terwijl je ze plakt. Dat hoort zo. Stuur ze nooit naar iemand.\n")
    while not ADDR.fullmatch(w := input("1. Walletadres van Polymarket (Profiel, Copy address): ").strip()): print("   Dat is geen adres. Het begint met 0x en heeft daarna 40 tekens.")
    while True:
        k = getpass.getpass("2. Private key van Polymarket: ").strip()
        try: a = Account.from_key(k).address; break
        except Exception: print("   Dat is geen goede private key.")
    print(f"   Gelukt. Deze sleutel hoort bij {a[:8]}…{a[-4:]}")
    r = getpass.getpass("3. Relayer API key (Settings, API Keys; Enter = overslaan): ").strip(); ra = ""
    if r:
        while not ADDR.fullmatch(ra := input("   Adres dat bij die Relayer API key staat: ").strip()): print("   Dat is geen adres.")
    else: print("   Overgeslagen: je moet gewonnen geld dan zelf ophalen op Polymarket.")
    private(KEY, k); private(CFG, json.dumps({"wallet": w, "relayer": r, "relayer_address": ra}))
    print("\nOpgeslagen op deze server. De noodstop staat aan, dus er wordt niets gekocht. Volgende stap: --controle\n")


def LIMITS():
    """De $100 per platform bewaakt de strategie zelf. Dit is het slot daarachter: iets ruimer, zodat een tweede koop daar niet op stukloopt."""
    from decimal import Decimal as D

    import pm_live as P
    return P.Limits(max_open_usd=D(106), reserve_usd=D("0.25"))


async def connect_poly(stop=None):
    import pm_live as P
    if not KEY.exists() or not CFG.exists(): raise P.PmError("Polymarket is nog niet ingesteld (doe eerst --instellen)")
    c = json.loads(CFG.read_text()); rk = None
    if c.get("relayer"):
        from polymarket import RelayerApiKey
        rk = RelayerApiKey(key=c["relayer"], address=c["relayer_address"])
    sdk = await P.Sdk.connect(P.read_key(KEY), c["wallet"], relayer_key=rk); pm = P.PolyLive(sdk, HOME / "polymarket.db", stop or STOP, LIMITS()); pm.can_claim = rk is not None; return pm


class Runner:
    """Verbindt de strategie met beide platforms. Krijgt alles aangereikt, zodat dezelfde code ook tegen nagemaakte platforms draait."""

    def __init__(self, ex, pm, feed, poly, http, payout, home=HOME, stop=STOP):
        import nieuw as N
        import pair_live as Q
        import pair_move as V
        self.ex, self.pm, self.feed, self.poly, self.http, self.payout, self.home, self.stop = ex, pm, feed, poly, http, payout, Path(home), Path(stop)
        self.tasks, self.live, self.q, self.foreign, self.f_at, self.try_at, self.checks, self.err, self.fixing, self.seen, self.past, self.born = set(), {}, {}, None, 0.0, 0.0, [], "", None, [], [], time.time()
        self.a = N.Account("4echt", "Strategie 4 echt geld", "", self.home); self.led = Q.Ledger(self.home / "predict.db"); self.pf = Q.PfLeg(ex, self.led, lambda: self.foreign == 0)
        self.s = Q.LivePair(self.a, http, self.ubook, lambda slug: self.q.get(slug), self.spawn, self.pf, pm, self.led, self.stop, claim_pm=getattr(pm, "can_claim", True)); self.N = N; self.s.PCT = PCT; self.mv = V.Mover(self, self.home); pm.over = self.over

    def over(self, token):
        """Is de ronde van dit Polymarket-aandeel afgelopen? Onbekend telt als nee."""
        r = self.pm.s.db.execute("SELECT tag FROM orders WHERE token=? ORDER BY id DESC LIMIT 1", (token,)).fetchone(); w = r and self.led.db.execute("SELECT info FROM rounds WHERE slug=?", (r["tag"],)).fetchone()
        return bool(w) and json.loads(w["info"])["end"] + 5 < time.time()

    def spawn(self, c):
        t = asyncio.create_task(c); self.tasks.add(t)
        def end(t):
            self.tasks.discard(t)
            if not t.cancelled() and t.exception(): self.err = f"{type(t.exception()).__name__}"; logger.error(f"{self.err}: {str(t.exception())[:200]}")
        t.add_done_callback(end); return t

    async def ubook(self, mk):
        from bot.models import Side
        m = self.live.get(mk); o = self.feed.orderbook(m, Side.YES) if m else None
        return self.N.Book(o["bids"], o["asks"], o["ts"]) if o and time.time() < m.start_ts + m.window_s else None

    async def scan(self):
        """Handelt er iets anders op dit predict.fun-account? Zolang we dat niet zeker weten: niet kopen."""
        known = {r["hash"] for r in self.led.db.execute("SELECT hash FROM pf")}
        data = (await self.ex.api.get_open_orders(first=100))["data"]
        self.foreign = sum(str((o.get("order") or {}).get("hash", "")).lower() not in known for o in data); self.f_at = time.time()

    async def guard(self):
        """Elke paar seconden: andere bot, en na het weghalen van de noodstop eerst Polymarket opnieuw helemaal nalopen."""
        if time.time() - self.f_at > 15:
            try: await self.scan()
            except Exception as x: self.foreign = None; logger.warning(f"open orders niet te lezen: {type(x).__name__}")
        if any(r["id"] not in self.pf.fast for r in self.led.loose()) and not self.fixing: self.fixing = self.spawn(self.s.recover()); self.fixing.add_done_callback(lambda _: setattr(self, "fixing", None))
        if not self.stop.exists() and not self.pm.ready and time.time() > self.try_at: self.try_at = time.time() + 30; self.checks = await self.pm.start()

    async def begin(self):
        self.recall(); self.mv.begin(); ms = await self.snapshot(); self.checks = await self.pm.start(); await self.s.start(ms); await self.guard(); await self.s.learn()

    async def snapshot(self):
        A = await self.feed.snapshot(); self.q = {m.slug: m for m in await self.poly.snapshot()}
        self.live.update({str(m.id): m for m in A}); return A

    async def tick(self):
        now = time.time()
        for m in await self.snapshot():
            if self.feed._poly.up_is_yes.get(str(m.id), True): self.s.step(m.slug.removeprefix("pf-"), m, self.q.get(m.slug.removeprefix("pf-")), await self.ubook(str(m.id)), now)

    async def settle(self):
        await self.s.results(self.payout)
        for k in [k for k, m in self.live.items() if time.time() > m.start_ts + m.window_s + 900]: self.live.pop(k)

    def hubs(self): return [(k, h) for k, h in (("poly", getattr(self.poly, "_hub", None)), ("predict", getattr(self.feed, "_hub", None))) if h is not None]

    def recall(self, save=False):
        """Afstelling van de koersen van beide platforms onthouden. Anders is de bot na elke herstart tot een kwartier blind (bij BNB)."""
        f = self.home / "afstelling.json"
        if save:
            d = {f"{k} {a}": [h.cl_offset[a], h.cl_offset_n[a], time.time()] for k, h in self.hubs() for a in ("BTC", "ETH", "BNB") if h.cl_offset_n.get(a, 0) > 0}
            if d: t = f.with_suffix(".tmp"); t.write_text(json.dumps(d)); t.replace(f)
            return
        try: d = json.loads(f.read_text())
        except (OSError, ValueError): return
        for k, h in self.hubs():
            for a in ("BTC", "ETH", "BNB"):
                off, n, t = d.get(f"{k} {a}") or (0, 0, 0)
                if n and time.time() - t < 3600 and abs(off) < 0.01 and not h.cl_offset_n.get(a, 0): h.cl_offset[a], h.cl_offset_n[a] = off, n

    def warming(self): return [a for a in ("BTC", "ETH", "BNB") if any(not h.cl_offset_n.get(a, 0) for _, h in self.hubs())]

    async def refresh(self): await self.pm.refresh()

    def look(self, now):
        """Wat de bot nu ziet, voor de radar op het dashboard. Rekent met dezelfde functies als de strategie, maar beslist niets."""
        from bot.models import Side
        s, rows, px = self.s, [], []; mk = {(m.asset, m.window_s): m for m in self.live.values() if m.start_ts <= now < m.start_ts + m.window_s}
        c = lambda x: None if x is None else round(x * 1000)
        for a, w in ((a, w) for w in (300, 900) for a in ("BTC", "ETH", "BNB")):
            m = mk.get((a, w)); k = m.slug.removeprefix("pf-") if m else ""; q = self.q.get(k)
            if m is None: rows.append(None); px.append(None); continue
            o = self.feed.orderbook(m, Side.YES); b = self.N.Book(o["bids"], o["asks"], o["ts"]) if o else None; ok = b is not None and b.ok
            base, g, why = s.base.get(a), None, ""
            if q is None or not q.ref_price or not m.ref_price or not base: why = "startprijs nog niet bekend"
            else:
                g = (q.ref_price / m.ref_price - 1 - base[0]) * 1e4
                if s.gap(m, q, now) is None: why = "startprijzen liggen te dicht bij elkaar" if abs(g) < 5 else "startprijzen kloppen niet"
            cost = lambda up: (lambda x: None if x is None else x / s.N)(s.cost(s.levels(b, up), s.N)) if ok else None
            two = lambda up: (lambda x, y: None if x is None or y is None else x + y)(cost(up), s.poly(k, not up) if q else None)
            p = self.a.pos.get(k); half = min(p["yes"], p["no"]) if p else 0
            rows.append({"s": m.start_ts, "g": None if g is None else round(g, 1), "d": 0 if why else 1 if g > 0 else -1, "why": why, "n": p["pairs"] if p and half > 1 else 0,
                         "c": round(p["paid"] / half, 4) if half > 1 else None, "e": round(half - p["paid"], 2) if half > 1 else None, "sh": round(half, 1)})
            px.append([c(b.ask) if ok else None, c(1 - b.bid) if ok else None, c(q.yes_price or None) if q else None, c(q.no_price or None) if q else None, c(two(True)), c(two(False))])
        return rows, px

    async def radar(self):
        now = time.time(); rows, px = self.look(now); self.seen.append([round(now, 1), px])
        if len(self.seen) % 5 == 0: self.past.append(self.seen[-1])
        self.seen, self.past = self.seen[-10:] if len(self.seen) > 300 else self.seen, self.past[-24:]
        f = Path(os.environ.get("RUNTIME_DIRECTORY") or self.home) / "radar.json"; t = f.with_suffix(".tmp")
        t.write_text(json.dumps({"t": now, "stop": self.stop.exists(), "note": self.s.note, "limit": round(1 - self.s.EDGE, 3), "last": self.s.MIN_LEFT, "r": rows, "x": self.seen[-8:], "h": self.past}, separators=(",", ":"))); t.chmod(0o644); t.replace(f)

    def report(self):
        """Alles voor het dashboard. De testkoop ("Proef") telt niet mee in het resultaat van de strategie, maar staat er wel bij."""
        proof = [x for x in self.a.rows if x["title"] == "Proef"]; r = [x for x in self.a.rows if x["title"] != "Proef"]; day = datetime.now(TZ).replace(hour=0, minute=0, second=0, microsecond=0).timestamp(); curve, by, end, c = [], {}, {}, 0.0
        for x in r:
            c += x["pnl"]; curve.append([round(x["t"]), round(c, 2), round(x["pnl"], 2), x["title"]]); b = by.setdefault(x["title"], [0, 0.0]); b[0] += 1; b[1] = round(b[1] + x["pnl"], 2)
            k = x["reason"] if x["reason"] != "uitslag" else "gewoon" if x.get("pair", 0) > 1 else "tweede koop mislukt"; e = end.setdefault(k, [0, 0.0]); e[0] += 1; e[1] = round(e[1] + x["pnl"], 2)
        gas = (self.ex.wallet_gas or 0) / 1e18; low = self.s.low_funds() or ("BNB bijna op: vul bij, anders kan winst op predict.fun niet opgehaald worden" if gas < 0.0004 else "")
        return {"t": time.time(), "since": self.born, "stop": self.stop.exists(), "note": self.s.note, "low": low, "warm": self.warming(), "err": self.err, "predict": round(self.pf.funds(), 2), "poly": round(float(self.pm.cash), 2), "bnb": round(gas, 5),
                "n": len(r), "wins": sum(x["pnl"] > 0 for x in r), "pnl": round(c, 2), "today": round(sum(x["pnl"] for x in r if x["t"] >= day), 2), "staked": round(sum(x["paid"] for x in r), 2), "proef": round(sum(x["pnl"] for x in proof), 2) if proof else None,
                "curve": curve[-400:], "by": by, "end": end, "open": [{"title": p.get("title", s), "up": p.get("up"), "yes": round(p["yes"], 1), "no": round(p["no"], 1), "in": round(p["paid"], 2), "end": p.get("end"), "pairs": p.get("pairs", 0)} for s, p in self.a.pos.items()],
                "last": [{"t": round(x["t"]), "title": x["title"], "pnl": round(x["pnl"], 2), "paid": round(x["paid"], 2), "reason": x["reason"], "pair": x.get("pair", 0), "g": abs((x.get("x") or {}).get("gap", 0)), "k": sum(str(h).startswith("polymarket") for h in x.get("how", []))} for x in self.a.rows[-40:][::-1]],
                "move": self.mv.report(), "grow": self.grow(), "unclaimed": len(self.led.rounds("closed=1 AND (claim_pf=0 OR claim_pm=0)")), "orders": self.a.n["orders"], "misses": self.a.n["misses"]}

    def grow(self):
        """Inzet per ronde, doelsaldo en rustpauze, voor het dashboard. `groei.json` onthoudt wanneer de nieuwe regels ingingen."""
        s = self.s; t = s.total(); f = self.home / "groei.json"
        try: g = json.loads(f.read_text())
        except (OSError, ValueError):
            g = {"t": round(time.time()), "start": round(t, 2)}
            if s.ready and not self.a.pos and t > 1: f.write_text(json.dumps(g))
        new = [x for x in self.a.rows if x["t"] >= g["t"] and x["title"] != "Proef"]; lost = s.lost(); big, small = s.budget(s.SMALL_GAP), s.budget(0)
        return {"since": g["t"], "start": g["start"], "n": len(new), "won": round(sum(x["pnl"] for x in new), 2), "staked": round(sum(x["paid"] for x in new), 2), "total": round(t, 2), "goal": s.TOP, "by": GOAL_BY, "pct": s.PCT, "round": round(big, 2), "small": round(small, 2), "gap": s.SMALL_GAP / 100, "shares": s.sizes(t)[0], "max": s.N_MAX, "lost": round(lost[0], 2), "lost_pct": round(lost[1], 3), "brake": s.BRAKE}

    async def write(self): self.recall(True); t = self.home / "stand.tmp"; t.write_text(json.dumps(self.report())); t.chmod(0o644); t.replace(self.home / "stand.json")

    def verdict(self):
        """[(goed?, uitleg)] van beide platforms, voor --controle en --aan."""
        x = self.ex; out = [(self.foreign == 0, "geen andere bot actief op je predict.fun-account" if self.foreign == 0 else "er staan open orders van een andere bot op je predict.fun-account: zet de Telegram-bot eerst op pauze en wacht tot zijn rondes klaar zijn")]
        out += [(self.pf.funds() >= MIN_EACH, f"predict.fun: ${self.pf.funds():.2f} (minstens ${MIN_EACH:.0f})"), (bool(x.wallet_gas), "BNB voor de transactiekosten")]
        out += [(ok, "Polymarket: " + t) for ok, t in self.checks if "noodstop" not in t]; out.append((float(self.pm.cash) >= MIN_EACH, f"Polymarket: ${self.pm.cash:.2f} (minstens ${MIN_EACH:.0f})"))
        out.append((len(self.s.base) == 3, "verschil in startprijs gemeten voor BTC, ETH en BNB")); return out


async def build(orders=True, stop=None):
    from eth_account import Account as Key
    from predict_sdk import ChainId, OrderBuilder

    import bot.pf_live as L
    import nieuw as N
    from bot.pfvenue import PfUpDownFeed
    from bot.updown import UpDownFeed
    from config import Config
    from lab import Payouts
    HOME.mkdir(parents=True, exist_ok=True, mode=0o700); L.STOP_FILE = stop or STOP
    if not (HOME / "ooit").exists(): STOP.touch()                     # allereerste keer: altijd met de noodstop aan
    N.OUT = HOME; cfg = Config(fast_journal=False); feed = PfUpDownFeed(cfg); poly = N.polymarket_feed(UpDownFeed)(cfg.model_copy(update={"fast_assets": "BTC,ETH,BNB"}))
    ex = await L.build_live_executor(cfg, feed); ex.api.allow_order_submission = orders; await ex.login(); await ex.refresh_wallet(); ex.api_ok_ts = time.time(); allow, sell = await ex.chain.approvals()
    pm = await connect_poly(stop); key = Key.create(); chain = L.Chain(await asyncio.to_thread(OrderBuilder.make, ChainId.BNB_MAINNET, key), key.address, key.address)
    r = Runner(ex, pm, feed, poly, N.Http(cfg.predict_api_key), Payouts(chain.payout), stop=stop or STOP); r.allowed = allow > 10 ** 24 and sell; return r


async def close(r):
    for t in list(r.tasks): t.cancel()
    await asyncio.gather(*r.tasks, return_exceptions=True)
    for f in (r.feed.close, r.poly.close, r.pm.x.close, r.ex.close): await f()
    if r.http.s: await r.http.s.close()


async def forever(fn, every):
    while True:
        try: await fn()
        except asyncio.CancelledError: raise
        except Exception as x: logger.warning(f"{fn.__name__}: {type(x).__name__}: {str(x)[:120]}"); await asyncio.sleep(2)
        await asyncio.sleep(every)


async def main():
    HOME.mkdir(parents=True, exist_ok=True, mode=0o700); logger.remove(); logger.add(str(HOME / "strategie4.log"), level="INFO", rotation="5 MB", retention=3)
    if not KEY.exists(): print("Nog niet ingesteld."); return 78
    r = await build(); await r.begin(); quit_ = asyncio.Event(); r.ex._task = asyncio.create_task(r.ex._housekeeping())
    for s in (signal.SIGINT, signal.SIGTERM): asyncio.get_running_loop().add_signal_handler(s, quit_.set)

    async def account():
        from bot.pf_wallet_stream import PredictWalletEventStream
        await PredictWalletEventStream(auth=r.ex.auth, on_event=r.pf.on_event, on_reconnect=lambda: None).run(asyncio.Event())

    async def tick(): await r.feed.wait_update(0.25); await r.tick()
    loops = [asyncio.create_task(forever(f, e)) for f, e in ((tick, .05), (r.settle, 3), (r.guard, 3), (r.refresh, 30), (r.s.learn, 300), (r.write, 10), (r.radar, 1), (r.mv.tick, 5), (account, 5))]
    await quit_.wait()
    for t in loops: t.cancel()
    await asyncio.gather(*loops, return_exceptions=True)
    if r.tasks: await asyncio.wait(r.tasks, timeout=15)               # een koop die onderweg is even afmaken; de rest staat in het logboek
    r.a.save(); await close(r)


async def check():
    logger.remove(); r = await build(orders=False)
    async def no(*_): raise RuntimeError("controle: orders versturen staat uit")
    r.pm.x.post = no
    try:
        r.checks = await r.pm.start(); await r.scan(); await r.s.learn(); good = True
        for ok, t in [*r.verdict(), (r.allowed, "predict.fun: toestemmingen voor kopen en verkopen")]: good &= bool(ok); print("  OK " if ok else "  NEE", t)
        if not r.pm.can_claim: print("  LET OP: geen Relayer API key. Gewonnen geld op Polymarket moet je zelf ophalen.")
        t = []
        for _ in range(5): a = time.perf_counter(); await r.pm.x.balance(); t.append(1000 * (time.perf_counter() - a))
        print(f"  Reactietijd Polymarket: {sorted(t)[2]:.0f} ms"); print("\nAlles in orde." if good else "\nNog niet klaar om te starten."); return 0 if good else 1
    finally: await close(r)


async def permit():
    """Eenmalig: de standaardtoestemmingen van Polymarket zelf (dezelfde die de website vraagt). Koopt niets."""
    from polymarket._internal.actions.relayer.approvals import get_trading_approvals_state
    logger.remove(); pm = await connect_poly(); c = pm.x.c
    async def missing(): m = (await get_trading_approvals_state(c._ctx.rpc, wallet=c._ctx.wallet, config=pm.x.cfg)).missing; return len(m.erc20) + len(m.erc1155)
    try:
        if not (n := await missing()): print("\nPolymarket heeft alle toestemmingen al. Je hoeft niets te doen."); return 0
        print(f"\nEr ontbreken {n} toestemmingen. Zonder die kan de bot niet kopen of verkopen.\nHiermee mogen de officiële contracten van Polymarket je dollars en aandelen gebruiken als jij (of de bot) een order plaatst. Er wordt nu niets gekocht.")
        if not pm.can_claim: print("Hiervoor is eerst de Relayer API key nodig: doe --instellen opnieuw en vul hem in."); return 1
        if input("Typ JA om dit goed te vinden: ").strip().upper() != "JA": print("Niets veranderd."); return 1
        await c.setup_trading_approvals()
        for _ in range(10):
            if not await missing(): print("Gelukt."); return 0
            await asyncio.sleep(3)
        print("Nog niet zichtbaar. Wacht een minuut en doe --toestemming opnieuw."); return 1
    finally: await pm.x.close()


async def fetch():
    """Ophalen op Polymarket uitproberen of met de hand doen: alles wat nog van afgelopen rondes in de wallet staat inwisselen."""
    logger.remove(); pm = await connect_poly()
    try:
        if not pm.can_claim: print("Hiervoor is de Relayer API key nodig: doe --instellen opnieuw en vul hem in."); return 1
        todo = []
        for r in pm.s.db.execute("SELECT DISTINCT token FROM orders WHERE side='BUY' AND token IN (SELECT token FROM done) ORDER BY id DESC LIMIT 60").fetchall():
            n, _ = await pm.x.balance(r["token"])
            if n > 0: todo.append((r["token"], n))
        if not todo: print("\nEr staat niets meer om op te halen."); return 0
        won = {r["token"]: float(r["payout"]) for r in pm.s.db.execute("SELECT token,payout FROM done")}; before = (await pm.x.balance())[0]
        print(f"\n{len(todo)} afgelopen ronde(s) om in te wisselen, samen goed voor ongeveer ${sum(float(n) for t, n in todo if won.get(t, 0) > 0):.2f}.\nEr wordt niets gekocht of verkocht, en het kost niets.")
        if input("Typ JA om dit te doen: ").strip().upper() != "JA": print("Niets gedaan."); return 1
        bad = 0
        for t, n in todo:
            try: await asyncio.wait_for(pm.x.redeem(await pm.x._cond(t)), 120); print(f"  OK   {float(n):.6f} aandelen ingewisseld", flush=True)
            except Exception as x: bad += 1; print(f"  FOUT {type(x).__name__}: {str(x)[:200]}", flush=True)
        await asyncio.sleep(5); print(f"  Saldo op Polymarket: ${(await pm.x.balance())[0]:.2f} (was ${before:.2f})")
        print("\nOPHALEN WERKT." if not bad else "\nNiet alles lukte. Stuur dit scherm naar Claude."); return 1 if bad else 0
    finally: await pm.x.close()


def switch_on():
    if asyncio.run(check()): return 1
    print("\nLET OP: hierna koopt de bot zelfstandig met ECHT GELD: 15 aandelen per kant, hoogstens $100 per platform tegelijk.")
    if input("Typ LIVE om te starten: ").strip() != "LIVE": print("Niet gestart."); return 1
    (HOME / "ooit").touch(); STOP.unlink(missing_ok=True); print("Aan. Stoppen kan altijd met --noodstop."); return 0


if __name__ == "__main__":
    a = sys.argv[1:]
    try:
        if "--instellen" in a: setup(); sys.exit(0)
        if "--noodstop" in a: HOME.mkdir(parents=True, exist_ok=True); STOP.touch(); print("Noodstop staat aan. Er wordt niets nieuws gekocht."); sys.exit(0)
        if "--geldtest" in a: import pair_move; sys.exit(pair_move.command_test(HOME, STOP))
        if "--verdelen-aan" in a: import pair_move; sys.exit(pair_move.command_on(HOME))
        if "--verdelen-uit" in a: (HOME / "VERDELEN_AAN").unlink(missing_ok=True); print("Verdelen staat uit. De bot handelt gewoon door."); sys.exit(0)
        if "--proef" in a: import pair_proef; sys.exit(pair_proef.command())
        if "--ophalen" in a: sys.exit(asyncio.run(fetch()))
        if "--toestemming" in a: sys.exit(asyncio.run(permit()))
        sys.exit(switch_on() if "--aan" in a else asyncio.run(check() if "--controle" in a else main()) or 0)
    except KeyboardInterrupt: sys.exit(0)
