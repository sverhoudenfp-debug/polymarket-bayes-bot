"""Strategie 4: geld gelijk verdelen tussen je EIGEN twee wallets (predict.fun en Polymarket). Staat uit tot de eigenaar het test en aanzet.

Hoe voorkomen wordt dat er iets misgaat
 1. Er zijn maar twee routes. De functie die verstuurt krijgt een route en een bedrag, nooit een adres.
 2. Het geld loopt via een doorgeefadres van Polymarket dat bij jouw wallets hoort en elke keer hetzelfde is. Dat adres wordt bij de eerste
    test vastgezet. Een route telt pas als $5 daarover echt in je eigen wallet is aangekomen (gelezen van de blockchain).
 3. Vlak voor elke keer: je twee wallets, het doorgeefadres (opnieuw opgevraagd) en de munt moeten precies gelijk zijn aan wat is vastgezet.
    Klopt er iets niet, dan gaat er niets weg en gaat het verdelen uit.
 4. Eerst opschrijven, dan versturen. Na een storing of herstart wordt nooit opnieuw verstuurd; de bot kijkt alleen of het is aangekomen.
 5. Alleen als er niets open staat, nooit twee tegelijk, hoogstens 4 per dag en hoogstens $125 per keer. Zolang geld onderweg is koopt de bot niets.
 6. Bij elke twijfel: verdelen uit en een melding op het dashboard. Alleen de eigenaar zet het weer aan.
Adressen en sleutels komen niet in het logboek of op het dashboard."""
from __future__ import annotations

import asyncio
import json
import os
import re
import sqlite3
import time
from decimal import ROUND_FLOOR, Decimal as D
from pathlib import Path

from loguru import logger

BRIDGE = "https://bridge.polymarket.com"
USDT, PUSD = "0x55d398326f99059fF775485246999027B3197955", "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB"
ROUTES = {"predict": ("Polymarket", "predict.fun"), "poly": ("predict.fun", "Polymarket")}               # route = waar het geld heen gaat
ADDR, CENT = re.compile(r"0x[0-9a-fA-F]{40}"), D("0.01")
PLAN, SENT, DONE, NOT, STUCK = "PLAN", "SENT", "DONE", "NIET", "VAST"


class Refuse(Exception): """Er klopt iets niet: verdelen gaat uit."""
class Later(Exception): """Nu even niet; later opnieuw proberen."""


def same(a, b): return isinstance(a, str) and isinstance(b, str) and bool(ADDR.fullmatch(a)) and a.lower() == b.lower()
def pad(x): return (x[2:].lower() if isinstance(x, str) else f"{x:x}").rjust(64, "0")


class Book:
    """Logboek van alle overboekingen."""
    def __init__(self, path, ro=False):
        self.db = sqlite3.connect(f"file:{path}?mode=ro" if ro else str(path), uri=ro, timeout=5); self.db.row_factory = sqlite3.Row
        if ro: return
        self.db.execute("PRAGMA journal_mode=WAL"); self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS moves(id INTEGER PRIMARY KEY, t REAL, kind TEXT, route TEXT, usd TEXT, src0 TEXT, dst0 TEXT, state TEXT, tx TEXT DEFAULT '', got TEXT DEFAULT '', why TEXT DEFAULT '', t1 REAL DEFAULT 0)"); self.db.commit()

    def add(self, **k): c = self.db.execute(f"INSERT INTO moves({','.join(k)}) VALUES({','.join('?' * len(k))})", list(k.values())); self.db.commit(); return c.lastrowid
    def set(self, i, **k): self.db.execute(f"UPDATE moves SET {','.join(x + '=?' for x in k)} WHERE id=?", [*k.values(), i]); self.db.commit()
    def rows(self, where="1", *a): return self.db.execute(f"SELECT * FROM moves WHERE {where} ORDER BY id", a).fetchall()


class Mover:
    LOW, LEAST, MOST, PER_DAY, REST = D(50), D(15), D(125), 4, 1800.0
    TEST, ARRIVE_S, POLL, SURE_S = D(5), 900.0, 5.0, 20.0
    BUSY = "geld wordt gelijk verdeeld over je twee wallets"

    def __init__(self, runner, home, http=None):
        self.r, self.home = runner, Path(home); self.b = Book(self.home / "verdelen.db"); self.http = http
        self.pin, self.on, self.ask, self.bad = (self.home / x for x in ("verdelen.json", "VERDELEN_AAN", "verdelen_test", "verdelen_fout"))
        self.task, self.seen, self.next, self.late, self.say = None, None, 0.0, 0.0, ""

    # ── vastgezette gegevens ───────────────────────────────────────────────
    def pins(self):
        try: return json.loads(self.pin.read_text())
        except FileNotFoundError: return {}

    def keep(self, d):
        old = os.umask(0o077)
        try: t = self.pin.with_suffix(".tmp"); t.write_text(json.dumps(d)); t.chmod(0o600); t.replace(self.pin)
        finally: os.umask(old)

    def wallets(self): return {"predict": str(self.r.ex.chain.maker), "poly": str(self.r.pm.x.c._ctx.wallet)}

    def proven(self): p = self.pins(); return all(p.get("proved", {}).get(k) for k in ROUTES)

    async def fetch(self, method, path, body=None):
        if self.http is None: import httpx; self.http = httpx.AsyncClient(timeout=20, base_url=BRIDGE)
        r = await self.http.request(method, path, json=body); r.raise_for_status(); return r.json()

    async def transit(self, route):
        """Doorgeefadres van Polymarket voor deze route. Vraagt alleen iets op; er gaat niets weg."""
        w = self.wallets()
        j = await (self.fetch("POST", "/withdraw", {"address": w["poly"], "toChainId": "56", "toTokenAddress": USDT, "recipientAddr": w["predict"]}) if route == "predict" else self.fetch("POST", "/deposit", {"address": w["poly"]}))
        a = (j.get("address") or {}).get("evm")
        if not isinstance(a, str) or not ADDR.fullmatch(a) or int(a, 16) < 2 ** 32 or any(same(a, x) for x in (*w.values(), USDT, PUSD)): raise Refuse("Polymarket gaf een vreemd doorgeefadres")
        return a

    async def verify(self, route):
        """Alles moet precies gelijk zijn aan wat is vastgezet. Geeft het doorgeefadres."""
        p, w = self.pins(), self.wallets()
        if not same(p.get("wallets", {}).get("predict"), w["predict"]) or not same(p.get("wallets", {}).get("poly"), w["poly"]): raise Refuse("je walletadressen zijn anders dan bij de test")
        if not same(str(self.r.ex.chain.usdt.address), USDT) or not same(str(self.r.pm.x.cfg.collateral_token), PUSD): raise Refuse("de munt is anders dan verwacht")
        a = p.get("transit", {}).get(route)
        if not same(a, await self.transit(route)): raise Refuse("het doorgeefadres van Polymarket is veranderd")
        return a

    async def learn(self):
        """Alleen bij de test die de eigenaar zelf start: adressen vastzetten. Een route telt daarna pas als er $5 over is aangekomen."""
        p, w = self.pins(), self.wallets(); new = {}
        for k in ROUTES:
            new[k] = await self.transit(k); await asyncio.sleep(min(2.0, self.POLL))
            if not same(new[k], await self.transit(k)): raise Refuse("Polymarket geeft niet steeds hetzelfde doorgeefadres")
        if same(new["predict"], new["poly"]): raise Refuse("beide routes hebben hetzelfde doorgeefadres")
        if not p or p["transit"] != new or p["wallets"] != w: self.on.unlink(missing_ok=True); self.keep({"wallets": w, "transit": new, "proved": {}})       # nieuw of veranderd: beide routes moeten (opnieuw) bewezen worden

    async def fair(self, route, usd):
        """Prijsopgave: te duur of geen antwoord, dan nu niet."""
        w = self.wallets(); go = route == "predict"
        j = await self.fetch("POST", "/quote", {"fromAmountBaseUnit": str(self.base(route, usd)), "fromChainId": "137" if go else "56", "fromTokenAddress": PUSD if go else USDT, "recipientAddress": w[route], "toChainId": "56" if go else "137", "toTokenAddress": USDT if go else PUSD})
        out = D(str(j["estToTokenBaseUnit"])) / D(10 ** (18 if go else 6))
        if not usd - out <= usd / 100 + D("0.10"): raise Later(f"overzetten kost nu ${usd - out:.2f}, dat is te duur")

    # ── saldo's van de blockchain zelf ─────────────────────────────────────
    @staticmethod
    def base(route, usd): return int(usd * 10 ** (6 if route == "predict" else 18))              # pUSD heeft 6 cijfers achter de komma, USDT op BNB Chain 18

    async def funds(self, where):
        if where == "predict": return D(await self.r.ex.chain.usdt_balance()) / D(10 ** 18)
        x = await self.r.pm.x.c._ctx.rpc.eth_call(to=PUSD, data="0x70a08231" + pad(self.wallets()["poly"])); return D(int(x, 16)) / D(10 ** 6)

    def floor(self):
        """Ondergrens per platform: $50, en bij een groter saldo een kwart van het totaal, zodat beide kanten groot genoeg blijven om te kopen."""
        try: return max(self.LOW, (D(str(self.r.s.total())) / 4).quantize(D(1), ROUND_FLOOR))
        except Exception: return self.LOW

    def idle(self):
        """Niets open, niets onderweg, niets meer op te halen."""
        r, s = self.r, self.r.s
        return bool(s.ready and r.pm.ready and not r.pm.halt and r.foreign == 0 and not (r.a.pos or s.busy or s.res or s.claiming or r.led.loose() or r.pm.s.loose() or r.pm._busy or r.led.rounds("closed=1 AND (claim_pf=0 OR claim_pm=0)")))

    # ── versturen: alleen een route en een bedrag, nooit een adres ─────────
    async def pay(self, i, route, usd):
        if route not in ROUTES or not isinstance(usd, D) or not self.TEST <= usd <= self.MOST or usd != usd.quantize(CENT): raise Refuse("vreemd bedrag of vreemde route")
        to, n = await self.verify(route), self.base(route, usd)
        if self.r.stop.exists() or not (self.on.exists() or self.ask.exists()): raise Later("noodstop staat aan of verdelen is uitgezet")
        if route == "poly":
            async with self.r.ex.chain._tx_lock:                      # nooit tegelijk met het ophalen van winst
                raw, h = await asyncio.to_thread(self.sign_predict, to, n)
                self.b.set(i, state=SENT, tx=h, t=time.time()); await asyncio.to_thread(self.r.ex.builder._web3.eth.send_raw_transaction, raw)
            return None
        from polymarket._internal.actions.relayer.calls import erc20_transfer_call
        c = self.r.pm.x.c; call = erc20_transfer_call(token_address=PUSD, recipient=to, amount=n)
        if not same(str(call.to), PUSD) or call.data.lower() != "0xa9059cbb" + pad(to) + pad(n): raise Refuse("opdracht klopt niet")
        self.b.set(i, state=SENT, t=time.time())
        return await c.transfer_erc20(token_address=PUSD, recipient_address=to, amount=n, metadata="Verdelen tussen eigen wallets")

    def sign_predict(self, to, n):
        """Maakt en ondertekent de opdracht op BNB Chain, en rekent het transactienummer vooraf uit."""
        from predict_sdk._internal.contracts import make_contract
        from predict_sdk.abis import KERNEL_ABI
        b, u, w3 = self.r.ex.builder, self.r.ex.chain.usdt, self.r.ex.builder._web3; me, own = b._signer.address, self.wallets()["predict"]
        enc = u.encode_abi(abi_element_identifier="transfer", args=[w3.to_checksum_address(to), n]); data = b._encode_execution_calldata(u.address, enc, value=0)
        if enc.lower() != "0xa9059cbb" + pad(to) + pad(n) or data != bytes.fromhex(USDT[2:]) + bytes(32) + bytes.fromhex(enc[2:]): raise Refuse("opdracht klopt niet")
        k = w3.eth.get_transaction_count(me, "latest")
        if k != w3.eth.get_transaction_count(me, "pending"): raise Later("er loopt nog een andere transactie")
        f = make_contract(w3, own, KERNEL_ABI).functions.execute(b._execution_mode, data)
        tx = f.build_transaction({"from": me, "nonce": k, "gas": f.estimate_gas({"from": me}) * 5 // 4})                                                 # estimate_gas speelt hem eerst na: zou hij mislukken, dan stopt het hier
        if not same(str(tx["to"]), own) or tx.get("value", 0): raise Refuse("opdracht klopt niet")
        s = b._signer.sign_transaction(tx); return s.raw_transaction, "0x" + bytes(s.hash).hex()

    # ── één overboeking van begin tot eind ─────────────────────────────────
    async def move(self, kind, route, usd):
        src = "poly" if route == "predict" else "predict"; i = None
        a0, b0 = await self.funds(src), await self.funds(route)
        if a0 - usd < (self.floor() - 1 if kind == "auto" else 1): raise Later("te weinig geld om over te zetten")
        if route == "poly" and (self.r.ex.wallet_gas or 0) < 4 * 10 ** 14: raise Later("te weinig BNB voor de kosten")
        await self.verify(route); await self.fair(route, usd)
        i = self.b.add(t=time.time(), kind=kind, route=route, usd=str(usd), src0=str(a0), dst0=str(b0), state=PLAN); h = None
        try: h = await self.pay(i, route, usd)
        except (Refuse, Later) as x: self.b.set(i, state=NOT, why=str(x), t1=time.time()); raise
        except Exception as x:
            if self.b.rows("id=?", i)[0]["state"] == PLAN or self.refused(x): self.b.set(i, state=NOT, why=f"{type(x).__name__}", t1=time.time()); raise Later(f"versturen lukte niet ({type(x).__name__})") from x
            logger.warning(f"verdelen: onzeker of het verstuurd is ({type(x).__name__}); er wordt niets opnieuw verstuurd")
        logger.info(f"verdelen: ${usd} van {ROUTES[route][0]} naar {ROUTES[route][1]} onderweg")
        return await self.follow(i, h)

    @staticmethod
    def refused(x):
        """Alleen True als vaststaat dat Polymarket de opdracht niet heeft aangenomen."""
        from polymarket.errors import RateLimitError, RequestRejectedError, SigningError, UserInputError
        return isinstance(x, (UserInputError, SigningError, RateLimitError)) or (isinstance(x, RequestRejectedError) and x.status in (400, 401, 403, 404, 422, 429))

    async def left(self, m, h):
        """Vertrek controleren. False = zeker niet vertrokken, True = vertrokken, None = nog onbekend."""
        if m["route"] == "poly":
            from web3.exceptions import TransactionNotFound
            try: rc = await asyncio.to_thread(self.r.ex.builder._web3.eth.get_transaction_receipt, m["tx"])
            except TransactionNotFound: return None
            if rc["status"] != 1: return False
            hx = lambda v: (v if isinstance(v, str) else bytes(v).hex()).removeprefix("0x").lower(); to = self.pins()["transit"]["poly"]
            for l in rc["logs"]:
                t = [hx(x) for x in l["topics"]]
                if same(str(l["address"]), USDT) and len(t) == 3 and t[1] == pad(self.wallets()["predict"]) and t[2] == pad(to) and int(hx(l["data"]) or "0", 16) == self.base("poly", D(m["usd"])): return True
            raise Refuse("de transactie op de blockchain is anders dan bedoeld")
        if h is None: return None
        from polymarket.errors import TransactionFailedError
        try: r = await asyncio.wait_for(h.wait(), 60); self.b.set(m["id"], tx=str(getattr(r, "transaction_hash", "") or "")); return True
        except TransactionFailedError: return False

    async def bridge(self, m):
        """Wat de doorgever zelf meldt over deze overboeking, of leeg."""
        n = str(self.base(m["route"], D(m["usd"])))
        for t in (await self.fetch("GET", "/status/" + self.pins()["transit"][m["route"]])).get("transactions", []):
            if str(t.get("fromAmountBaseUnit")) == n and (t.get("createdTimeMs") or 9e15) / 1000 > m["t"] - 60: return str(t.get("status") or "")
        return ""

    async def follow(self, i, h=None):
        """Volgen tot het geld in de eigen wallet staat. Verstuurt nooit iets."""
        m = self.b.rows("id=?", i)[0]; usd, went = D(m["usd"]), None; need = D(m["dst0"]) + usd - max(D("0.15"), usd * 3 / 100)
        while True:
            try:
                if went is None:
                    went = await self.left(m, h)
                    if went is False: self.b.set(i, state=NOT, why="transactie mislukt; het geld is niet weggegaan", t1=time.time()); raise Later("transactie mislukt; het geld is niet weggegaan")
                now = await self.funds(m["route"])
                if now >= need: self.b.set(i, state=DONE, got=str(now - D(m["dst0"])), t1=time.time()); logger.info(f"verdelen: ${now - D(m['dst0']):.2f} aangekomen"); return True
                if await self.bridge(m) == "FAILED": raise Refuse("Polymarket meldt dat het overzetten is mislukt")
            except (Refuse, Later) as x:
                if isinstance(x, Refuse): self.b.set(i, state=STUCK, why=str(x), t1=time.time())
                raise
            except Exception as x: logger.warning(f"verdelen volgen: {type(x).__name__}: {str(x)[:80]}")
            if time.time() - m["t"] > self.ARRIVE_S: self.b.set(i, state=STUCK, why="na 15 minuten nog niet aangekomen", t1=time.time()); raise Refuse(f"${usd} naar {ROUTES[m['route']][1]} is na 15 minuten nog niet aangekomen")
            await asyncio.sleep(self.POLL)

    # ── wanneer ────────────────────────────────────────────────────────────
    def off(self, why): self.on.unlink(missing_ok=True); self.ask.unlink(missing_ok=True); self.bad.write_text(why); logger.error(f"verdelen uitgezet: {why}")

    def begin(self):
        """Na een herstart: niets opnieuw versturen. Wat nog onderweg was, wordt gevolgd voordat er weer gekocht wordt."""
        for m in self.b.rows("state=?", PLAN): self.b.set(m["id"], state=NOT, why="programma gestopt voor het versturen", t1=time.time())
        if self.b.rows("state=?", SENT): self.r.s.hold = self.BUSY

    async def tick(self):
        if self.task and not self.task.done(): return
        if self.ask.exists() and time.time() - self.ask.stat().st_mtime > 7200: self.ask.unlink(missing_ok=True)      # oude aanvraag voor een test
        self.task = None; run = self.b.rows("state=?", SENT)
        if run: job = self.follow(run[0]["id"])
        elif self.r.stop.exists(): self.say = "noodstop staat aan"; return
        elif self.ask.exists() or self.on.exists():
            if time.time() < self.next and not self.ask.exists(): return
            job = await self.choose()
        else: self.say = ""; return await self.lately()
        if job: self.r.s.hold = self.BUSY; self.task = self.r.spawn(self.guarded(job))

    async def choose(self):
        """Welke overboeking nu, of None. Zet bij een echte kandidaat meteen het kopen stil."""
        if not self.idle(): self.say = "wacht tot er niets meer open staat"; self.seen = None; return None
        if self.ask.exists(): return self.test()
        self.say = ""
        if not self.proven(): return None
        pf, pm = D(str(self.r.pf.funds())), D(self.r.pm.cash)
        low = self.floor()
        if min(pf, pm) >= low: self.seen = None; return None
        now = [m for m in self.b.rows("kind='auto' AND state!=? AND t>?", NOT, time.time() - 86400)]
        if len(now) >= self.PER_DAY: self.say = f"vandaag al {self.PER_DAY} keer verdeeld"; return None
        if now and time.time() - now[-1]["t"] < self.REST: return None
        a, b = await self.funds("predict"), await self.funds("poly"); usd = min(self.MOST, (abs(a - b) / 2).quantize(CENT, ROUND_FLOOR))
        if min(a, b) >= low or abs(a - pf) > D("0.05") or abs(b - pm) > D("0.05"): self.seen = None; return None      # de cijfers van de bot en de blockchain moeten gelijk zijn
        if usd < self.LEAST or max(a, b) - usd < low - 1: self.say = "te weinig geld om te verdelen"; return None
        if not self.seen or self.seen[:2] != (a, b): self.seen = (a, b, time.time()); return None
        if time.time() - self.seen[2] < self.SURE_S or not self.idle(): return None
        self.seen = None; return self.move("auto", "predict" if a < b else "poly", usd)

    async def test(self):
        """$5 heen en $5 terug. Pas als het in je eigen wallet is aangekomen, telt een route als goedgekeurd."""
        await self.learn()
        for k in ROUTES:
            await self.verify(k); await self.move("test", k, self.TEST); p = self.pins(); p["proved"][k] = time.time(); self.keep(p); await self.fresh()
        self.ask.unlink(missing_ok=True); self.bad.unlink(missing_ok=True)

    async def fresh(self):
        await self.r.ex._quiet_refresh()
        try: self.r.pm.cash = (await self.r.pm.x.balance())[0]
        except Exception as x: logger.warning(f"saldo lezen: {type(x).__name__}")

    async def guarded(self, job):
        try: await job
        except Refuse as x: self.off(str(x))
        except Later as x:
            self.next, self.say = time.time() + 600, str(x); logger.warning(f"verdelen: {x}"); last = self.b.rows("1")[-2:]
            if self.ask.exists(): self.off(f"de test is niet gelukt: {x}")
            elif len(last) == 2 and all(m["state"] == NOT and m["t"] > time.time() - 7200 for m in last): self.off(f"twee keer niet gelukt: {x}")
        except asyncio.CancelledError: raise
        except Exception as x: self.off(f"onverwachte fout ({type(x).__name__})") if self.ask.exists() else logger.warning(f"verdelen: {type(x).__name__}: {str(x)[:100]}"); self.next = time.time() + 600
        finally:
            await self.fresh()
            if not self.b.rows("state=?", SENT): self.r.s.hold = ""

    async def lately(self):
        """Kwam iets dat vastzat later toch nog aan? Alleen melden; aanzetten doet de eigenaar."""
        if time.time() < self.late: return
        self.late = time.time() + 60
        for m in self.b.rows("state=? AND t>?", STUCK, time.time() - 3 * 86400):
            if await self.bridge(m) == "COMPLETED": self.b.set(m["id"], state=DONE, why="later aangekomen", t1=time.time()); self.bad.write_text(f"${m['usd']} naar {ROUTES[m['route']][1]} is later toch aangekomen. Je kunt het verdelen weer aanzetten")

    def report(self):
        try: bad = self.bad.read_text()
        except FileNotFoundError: bad = ""
        return {"on": self.on.exists(), "ok": self.proven(), "busy": bool(self.r.s.hold), "bad": bad, "say": self.say, "low": int(self.floor()),
                "last": [{"t": round(m["t"]), "to": m["route"], "usd": float(m["usd"]), "got": float(m["got"] or 0), "s": m["state"], "test": m["kind"] == "test"} for m in self.b.rows("state!=?", NOT)[-5:][::-1]]}


# ── bediening op de server ─────────────────────────────────────────────────
def running(home):
    try: return time.time() - json.loads((home / "stand.json").read_text())["t"] < 60
    except (OSError, ValueError, KeyError): return False


def command_test(home, stop, ask=input, sleep=time.sleep, limit=3600):
    if not running(home): print("De bot draait niet. Start hem eerst."); return 1
    if stop.exists(): print("De noodstop staat aan. Dan wordt er ook geen geld overgezet."); return 1
    print("\nTest: $5 van Polymarket naar predict.fun, en daarna $5 terug.\nHet gaat alleen tussen je eigen twee wallets. De kosten zijn meestal een paar cent per keer.\nDe bot doet dit zodra er geen ronde open staat. Zolang het geld onderweg is, koopt hij niets.")
    if ask("Typ JA om te starten: ").strip().upper() != "JA": print("Niets gedaan."); return 1
    (home / "verdelen_fout").unlink(missing_ok=True); t0 = time.time(); (home / "verdelen_test").touch(); seen, told = {}, False
    while time.time() - t0 < limit:
        rows = Book(home / "verdelen.db", ro=True).rows("kind='test' AND t>?", t0 - 5) if (home / "verdelen.db").exists() else []
        for m in rows:
            if seen.get(m["id"]) == m["state"]: continue
            seen[m["id"]] = m["state"]; a, b = ROUTES[m["route"]]
            if m["state"] == SENT: print(f"  ${m['usd']} van {a} naar {b} is onderweg…", flush=True)
            if m["state"] == DONE: print(f"  OK   ${float(m['got']):.2f} aangekomen op {b} na {m['t1'] - m['t']:.0f} seconden", flush=True)
        if (home / "verdelen_fout").exists(): print(f"\nNIET GELUKT: {(home / 'verdelen_fout').read_text()}\nStuur dit scherm naar Claude."); return 1
        if not (home / "verdelen_test").exists(): print("\nOVERZETTEN WERKT in beide richtingen."); return 0
        if not rows and not told and time.time() - t0 > 15: told = True; print("  Even wachten tot er geen ronde meer open staat…", flush=True)
        sleep(2)
    (home / "verdelen_test").unlink(missing_ok=True); print("\nEr bleef steeds iets open staan. Probeer het later nog eens."); return 1


def command_on(home, ask=input):
    try: p = json.loads((home / "verdelen.json").read_text())
    except (OSError, ValueError): p = {}
    if not all(p.get("proved", {}).get(k) for k in ROUTES): print("Doe eerst de test: --geldtest"); return 1
    if (home / "verdelen_fout").exists(): print(f"Laatste melding: {(home / 'verdelen_fout').read_text()}")
    print(f"\nKomt een platform onder ${Mover.LOW}, dan maakt de bot beide kanten gelijk. Hoogstens {Mover.PER_DAY} keer per dag en hoogstens ${Mover.MOST} per keer.")
    if ask("Typ JA om dit aan te zetten: ").strip().upper() != "JA": print("Niets veranderd."); return 1
    (home / "verdelen_fout").unlink(missing_ok=True); (home / "VERDELEN_AAN").touch(); print("Aan. Uitzetten kan altijd met --verdelen-uit."); return 0
