"""Telegram-bediening van de vooraf-bot: menu, instellingen, meldingen en beveiliging.

Beveiliging
 * Zonder wachtwoord kan niemand iets zien of doen. Het eerste account dat het goede wachtwoord stuurt wordt de eigenaar; daarna krijgt
   ieder ander account helemaal geen antwoord meer, ook niet met het goede wachtwoord.
 * Een bericht met een wachtwoord wordt meteen uit de chat gehaald. Het wachtwoord staat nergens leesbaar opgeslagen.
 * Na 5 foute pogingen 15 minuten dicht, daarna steeds langer. Na een tijd niets doen gaat de bot vanzelf op slot.
 * Stoppen mag altijd, ook als de bot op slot staat. Starten met echt geld vraagt opnieuw het wachtwoord.
 * De Telegram-code en sleutels staan alleen op de server en komen nooit in een bericht of logboek."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import html
import json
import os
import time
from collections import deque
from dataclasses import replace
from pathlib import Path

import aiohttp
from loguru import logger

import vooraf as V


# ── beveiliging ────────────────────────────────────────────────────────────
def hash_pw(pw, salt): return hashlib.scrypt(pw.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32).hex()


def set_pw(path, pw):
    if len(pw) < 10: raise ValueError("kies minstens 10 tekens")
    salt = os.urandom(16); V.write(path, {"salt": salt.hex(), "hash": hash_pw(pw, salt), "owner": None, "fails": 0, "until": 0})


class Guard:
    TRIES = 5

    def __init__(self, path): self.path = Path(path); self.d = json.loads(self.path.read_text()); self.seen = 0.0; self.open = False; self.idle = 3600.0

    @property
    def owner(self): return self.d["owner"]
    def save(self): V.write(self.path, self.d)
    def locked(self):
        if self.open and time.time() - self.seen > self.idle: self.open = False
        return not self.open
    def touch(self): self.seen = time.time()
    def lock(self): self.open = False
    def wait_s(self): return max(0, int(self.d["until"] - time.time()))

    def check(self, pw):
        """Alleen vergelijken en fouten tellen. Zolang de deur dicht is, telt zelfs het goede wachtwoord niet."""
        if self.wait_s(): return False
        if hmac.compare_digest(hash_pw(pw[:200], bytes.fromhex(self.d["salt"])), self.d["hash"]): self.d["fails"] = 0; self.save(); return True
        self.d["fails"] += 1
        if self.d["fails"] >= self.TRIES: self.d["until"] = time.time() + 900 * 2 ** min(6, self.d["fails"] - self.TRIES)
        self.save(); return False

    def login(self, uid, pw):
        if self.owner not in (None, uid) or not self.check(pw): return False
        if self.owner is None: self.d["owner"] = uid; self.save()
        self.open = True; self.touch(); return True


# ── verbinding met Telegram ────────────────────────────────────────────────
class Tg:
    def __init__(self, token, base="https://api.telegram.org"): self._u, self.s = f"{base}/bot{token}/", None

    async def call(self, name, wait=20, **k):
        """Fouten bevatten nooit het adres: daar zit de geheime code in."""
        if self.s is None: self.s = aiohttp.ClientSession()
        for _ in range(4):
            try:
                async with self.s.post(self._u + name, json=k, timeout=aiohttp.ClientTimeout(total=wait)) as r: j = await r.json(content_type=None)
            except asyncio.CancelledError: raise
            except Exception as x: raise TgError(type(x).__name__) from None
            if j.get("ok"): return j["result"]
            if j.get("error_code") == 429: await asyncio.sleep(min(60, (j.get("parameters") or {}).get("retry_after", 3))); continue
            raise TgError(str(j.get("description"))[:150])
        raise TgError("te druk")

    async def close(self):
        if self.s: await self.s.close()


class TgError(Exception): pass


# ── schermen ───────────────────────────────────────────────────────────────
B = lambda t, d: {"text": t, "callback_data": d}
usd = lambda x: f"{'+' if x >= .005 else '−' if x <= -.005 else ''}${abs(x):.2f}"
WAIT = {-1: "Tot het einde van de ronde", 0: "Tot de start van de ronde", 60: "Tot 1 min na de start", 120: "Tot 2 min na de start", 180: "Tot 3 min na de start", 300: "Tot 5 min na de start", 600: "Tot 10 min na de start"}
FIRST = {"goedkoopste": "Goedkoopste kant", "up": "Altijd Up", "down": "Altijd Down"}
MODE = {"nep": "🧪 NEPGELD", "echt": "💰 ECHT GELD"}
STEP = {"ahead": ((-1, 1), "Rondes vooruit", "", "Hoeveel komende rondes hij alvast koopt, per munt en soort."),
        "shares": ((-5, -1, 1, 5), "Aandelen per kant", "", "Zoveel aandelen koopt hij van Up én van Down."),
        "max_first": ((-5, -1, 1, 5), "Hoogste prijs directe koop", "¢", "Is de prijs hoger, dan wacht hij tot het weer kan."),
        "limit": ((-5, -1, 1, 5), "Prijs van de limietorder", "¢", "Lager geeft meer winst per paar, maar wordt minder vaak gevuld."),
        "stop": ((-5, -1, 1, 5), "Verkopen bij daling", "¢", "Is de limiet nog niet gevuld en zakt de eerste kant zoveel cent, dan verkoopt hij die. 0 is uit."),
        "cap": ((-50, -10, 10, 50), "Hoogste bedrag vast", "$", "Zoveel geld mag er hoogstens tegelijk in rondes zitten."),
        "day_loss": ((-10, -5, 5, 10), "Stop bij dagverlies", "$", "Bij dit verlies op één dag koopt hij tot middernacht niets nieuws. 0 is uit.")}


def val(k, v):
    u = STEP[k][2]
    if v == 0 and k in ("stop", "day_loss"): return "uit"
    return f"${v}" if u == "$" else f"{v}{u}"


class Panel:
    """Alles wat je in Telegram ziet en kunt aanraken."""

    def __init__(self, tg, guard, app): self.tg, self.g, self.app, self.ask, self.msg, self.out, self.last = tg, guard, app, None, None, deque(maxlen=200), {}; self.bell = asyncio.Event()

    # meldingen: nooit wachten op Telegram, de handel gaat voor
    def say(self, text, important=False):
        if important or self.app.settings.notify == "alles": self.out.append(text); self.bell.set()

    async def sender(self):
        while True:
            while self.out and self.g.owner:
                t = [self.out.popleft()]
                while self.out and len(t) < 8 and sum(map(len, t)) < 2500: t.append(self.out.popleft())
                try: await self.tg.call("sendMessage", chat_id=self.g.owner, text="\n\n".join(t), parse_mode="HTML")
                except TgError as x: logger.warning(f"melding niet verstuurd: {x}")
                await asyncio.sleep(1.1)
            self.bell.clear(); await self.bell.wait()

    async def poll(self):
        off = None
        while True:
            try:
                if off is None:                                       # wat er tijdens een storing is getikt, voeren we niet alsnog uit
                    old = await self.tg.call("getUpdates", offset=-1, timeout=0); off = old[-1]["update_id"] + 1 if old else 0
                for u in await self.tg.call("getUpdates", wait=45, offset=off, timeout=30, allowed_updates=["message", "callback_query"]):
                    off = u["update_id"] + 1
                    try: await self.handle(u)
                    except TgError as x: logger.warning(f"Telegram: {x}")
                    except Exception as x: logger.error(f"bediening: {type(x).__name__}: {str(x)[:150]}")
            except TgError as x: logger.warning(f"Telegram: {x}"); await asyncio.sleep(4)

    async def handle(self, u):
        q, m = u.get("callback_query"), u.get("message"); src = q or m
        if not src: return
        uid, msg = (src.get("from") or {}).get("id"), q.get("message") or {} if q else m; chat = msg.get("chat") or {}
        if not uid or chat.get("type") != "private" or chat.get("id") != uid or self.g.owner not in (None, uid): return      # vreemden krijgen geen antwoord
        if q:
            await self.quiet("answerCallbackQuery", callback_query_id=q["id"])
            if self.g.owner != uid: return
            return await self.press(uid, str(q.get("data") or ""), msg.get("message_id"))
        text = str(m.get("text") or "").strip()
        if text.startswith("/stop") and self.g.owner == uid: return await self.press(uid, "nood", None)
        if self.g.locked():
            if not text or text.startswith("/"): return await self.send(uid, "🔒 <b>Deze bot is beveiligd.</b>\nStuur je wachtwoord. Je bericht wordt meteen verwijderd.")
            await self.quiet("deleteMessage", chat_id=uid, message_id=m["message_id"])
            if self.g.wait_s(): return await self.send(uid, f"⛔ Te veel foute pogingen. Probeer het over {self.g.wait_s() // 60 + 1} minuten weer.")
            if await self._login(uid, text): self.ask = None; return await self.show(uid, "menu", new=True)
            return await self.send(uid, "❌ Dat klopt niet.")
        self.g.touch()
        if self.ask and not text.startswith("/"): return await self.answer(uid, text, m["message_id"])
        self.ask = None; await self.show(uid, "menu", new=True)

    async def _login(self, uid, pw):
        ok = self.g.login(uid, pw); await asyncio.sleep(.5); return ok

    async def quiet(self, name, **k):
        try: await self.tg.call(name, **k)
        except TgError: pass

    async def send(self, uid, text, kb=None):
        r = await self.tg.call("sendMessage", chat_id=uid, text=text, parse_mode="HTML", **({"reply_markup": {"inline_keyboard": kb}} if kb else {})); return r["message_id"]

    async def show(self, uid, page, mid=None, new=False, top=""):
        text, kb = getattr(self, "p_" + page)(); text = f"{top}\n\n{text}" if top else text; mid = None if new else mid or self.msg
        if mid:
            try: await self.tg.call("editMessageText", chat_id=uid, message_id=mid, text=text, parse_mode="HTML", reply_markup={"inline_keyboard": kb}); self.msg = mid; return
            except TgError as x:
                if "not modified" in str(x): return
        self.msg = await self.send(uid, text, kb)

    # ── knoppen ────────────────────────────────────────────────────────────
    async def press(self, uid, d, mid):
        a, s = self.app, self.app.settings; self.ask = None
        if d == "nood":                                               # stoppen mag altijd, ook op slot
            a.stop_file.touch(); a.engine.on = False; a.save(); return await self.send(uid, "🛑 <b>Noodstop staat aan.</b>\nEr wordt niets nieuws gekocht. Rondes die al lopen worden netjes afgehandeld.", [[B("Menu", "menu")]])
        if self.g.locked(): return await self.send(uid, "🔒 De bot staat op slot. Stuur je wachtwoord.")
        self.g.touch(); k, _, v = d.partition(":")
        if k in ("menu", "stand", "open", "inst", "geld", "coins", "tfs", "first", "wait", "meer", "alles"): return await self.show(uid, k, mid)
        if k == "slot": self.g.lock(); return await self.tg.call("editMessageText", chat_id=uid, message_id=mid, text="🔒 Op slot. Stuur je wachtwoord om verder te gaan.\nMeldingen blijven gewoon komen.")
        if k == "start":
            if a.stop_file.exists(): return await self.show(uid, "nood", mid)
            if a.mode == "echt" and v != "ja": return await self.show(uid, "zeker", mid)
            a.engine.on = True; a.save(); return await self.show(uid, "menu", mid, top="▶️ Gestart.")
        if k == "pauze": a.engine.on = False; a.save(); return await self.show(uid, "menu", mid, top="⏸ Gepauzeerd. Lopende rondes worden afgehandeld.")
        if k == "eraf": a.stop_file.unlink(missing_ok=True); return await self.show(uid, "menu", mid, top="Noodstop is eraf. Druk op Start als je verder wilt.")
        if k == "sluit": a.engine.on = False; a.save(); a.engine.spawn(self._close(a.engine)); return await self.show(uid, "menu", mid, top="Bezig met sluiten. Je krijgt per ronde een melding.")
        if k == "naar":
            if v == "nep": a.switch("nep"); return await self.show(uid, "menu", mid, top="Hij staat nu op nepgeld, gepauzeerd.")
            if a.live is None: return await self.show(uid, "geld", mid, top="⚠️ Echt geld kan nu niet: " + html.escape(a.live_why))
            bad = [t for ok, t in await a.check_live() if not ok]
            if bad: return await self.show(uid, "geld", mid, top="⚠️ Echt geld kan nog niet:\n• " + "\n• ".join(map(html.escape, bad)))
            self.ask = ("live", time.time()); return await self.send(uid, "💰 <b>Overstappen op echt geld</b>\nStuur nog een keer je wachtwoord om dit te bevestigen. Daarna staat hij op pauze tot jij op Start drukt.")
        if k == "coin": return await self.change(uid, mid, "coins", coins=self.flip(s.coins, v, V.COINS))
        if k == "tf": return await self.change(uid, mid, "tfs", tfs=self.flip(s.tfs, v, V.TFS))
        if k == "eerst": return await self.change(uid, mid, "first", first=v)
        if k == "wacht": return await self.change(uid, mid, "wait", wait=int(v))
        if k == "meld": return await self.change(uid, mid, "meer", notify=v)
        if k == "idle": a.idle = int(v); self.g.idle = a.idle * 60.0; a.save(); return await self.show(uid, "meer", mid)
        if k in STEP:
            if v == "typ": self.ask = (k, time.time()); return await self.send(uid, f"✏️ Stuur het getal voor <b>{STEP[k][1].lower()}</b> ({s.RANGE[k][0]} t/m {s.RANGE[k][1]}).")
            if v: lo, hi = s.RANGE[k]; return await self.change(uid, mid, k, **{k: min(hi, max(lo, getattr(s, k) + int(v)))})
            return await self.show(uid, "num_" + k, mid)

    @staticmethod
    def flip(t, v, allv): n = set(t) ^ ({v} & set(allv)); return tuple(x for x in allv if x in n)

    async def change(self, uid, mid, page, **k):
        s = replace(self.app.settings, **k); bad = s.problem()
        if not bad: self.app.settings = s; self.app.save()
        await self.show(uid, "num_" + page if page in STEP else page, mid, top="⚠️ Niet aangepast. " + bad if bad else "")

    def __getattr__(self, n):
        if n.startswith("p_num_"): return lambda: self.number(n[6:])
        raise AttributeError(n)

    async def answer(self, uid, text, mid):
        (what, t), self.ask = self.ask, None
        if what == "live":
            await self.quiet("deleteMessage", chat_id=uid, message_id=mid)
            if time.time() - t > 120: return await self.send(uid, "Dat duurde te lang. Begin opnieuw via het menu.")
            if not await self._login(uid, text): self.g.lock(); return await self.send(uid, "❌ Dat klopt niet. De bot staat nu op slot.")
            self.app.switch("echt"); return await self.show(uid, "menu", new=True, top="💰 Hij staat nu op <b>echt geld</b>, gepauzeerd.")
        t = text.replace("¢", "").replace("$", "").strip()
        if not t.lstrip("-").isdigit() or len(t) > 6: return await self.send(uid, "Dat is geen heel getal. Er is niets aangepast.")
        self.msg = None; await self.change(uid, None, what, **{what: int(t)})

    async def _close(self, e): await e.close_all(); self.say("Klaar met sluiten. Volledige paren lopen door tot de uitslag.", True)

    # ── pagina's: (tekst, knoppen) ─────────────────────────────────────────
    def p_menu(self):
        a, e, s = self.app, self.app.engine, self.app.settings; r = e.results(); o = e.open_rounds()
        st = "🛑 Noodstop" if a.stop_file.exists() else "🟢 Aan" if e.on else "⏸ Gepauzeerd"
        t = (f"<b>{MODE[a.mode]}</b>  ·  {st}\n\n💼 Saldo <b>${e.cash:.2f}</b>  (vast ${e.used():.2f})\n📅 Vandaag <b>{usd(r['today'])}</b>  ({r['today_n']} rondes)\n📈 Totaal <b>{usd(r['pnl'])}</b>  ({r['n']} rondes)\n📂 Open rondes: {len(o)}"
             f"\n\n{', '.join(s.coins)}  ·  {' en '.join(x.replace('m', ' min') for x in s.tfs)}  ·  {s.ahead} vooruit\n{s.shares} aandelen  ·  direct t/m {s.max_first}¢  ·  limiet {s.limit}¢")
        if e.note and e.on: t += f"\n\n<i>Nu: {html.escape(e.note)}</i>"
        return t, [[B("⏸ Pauze", "pauze") if e.on else B("▶️ Start", "start"), B("🛑 Noodstop", "nood") if not a.stop_file.exists() else B("Noodstop eraf", "eraf")], [B("📊 Cijfers", "stand"), B("📂 Open rondes", "open")],
                   [B("⚙️ Instellingen", "inst"), B("💱 Geldsoort", "geld")], [B("🔄 Verversen", "menu"), B("🔒 Op slot", "slot")]]

    def p_nood(self): return "🛑 De noodstop staat aan. Haal die er eerst af.", [[B("Noodstop eraf", "eraf")], [B("‹ Terug", "menu")]]

    def p_zeker(self):
        s = self.app.settings; mis = s.shares * V.N.per_share(s.max_first / 100, V.N.fee); win = s.shares * (1 - s.pair())
        return (f"💰 <b>Starten met echt geld?</b>\n\nPer ronde gaat er tot <b>${s.need():.2f}</b> in, en hoogstens <b>${s.cap}</b> tegelijk.\n\n✅ Beide kanten gevuld: ongeveer <b>+${win:.2f}</b> of meer\n❌ Limiet niet gevuld en verkeerde kant: tot <b>−${mis:.2f}</b>\n\n"
                f"Eén misser kost dus net zoveel als {mis / win:.0f} goede rondes opleveren.\nStop bij dagverlies: <b>{val('day_loss', s.day_loss)}</b>"), [[B("Ja, start met echt geld", "start:ja")], [B("‹ Nee, terug", "menu")]]

    def p_stand(self):
        r = self.app.engine.results(); p = lambda a, b: f"{a / b:.0%}" if b else "–"
        t = f"📊 <b>Cijfers</b>  ·  {MODE[self.app.mode]}\n\nRondes klaar: <b>{r['n']}</b>\nMet winst: <b>{p(r['win'], r['n'])}</b>\nBeide kanten gevuld: <b>{p(r['paired'], r['n'])}</b>\nVandaag: <b>{usd(r['today'])}</b>\nTotaal: <b>{usd(r['pnl'])}</b>"
        if r["n"]: t += f"\nGemiddeld per ronde: <b>{usd(r['pnl'] / r['n'])}</b>\n\n<b>Per markt</b>\n" + "\n".join(f"{k}: {usd(v[1])} ({v[0]})" for k, v in sorted(r["by"].items()))
        if r["last"]: t += "\n\n<b>Laatste rondes</b>\n" + "\n".join(f"{'🟢' if x['pnl'] > 0 else '🔴'} {V.tag(V.unpack(x['m']))}  {usd(x['pnl'])}" for x in r["last"][-8:][::-1])
        if r["n"] < 200: t += f"\n\n<i>Te weinig rondes voor een oordeel ({r['n']} van 200).</i>"
        return t, [[B("🔄 Verversen", "stand"), B("‹ Terug", "menu")]]

    def p_open(self):
        o = self.app.engine.open_rounds(); L = []
        for x in o[:12]:
            f, g = ("Up", "Down") if x["up"] else ("Down", "Up"); full = x["b"] >= x["n"] * .95
            L.append(f"<b>{V.tag(x['m'])}</b>\n{f} {x['a']:.1f} gekocht  ·  {g} {'✅ gevuld' if full else f'⏳ {x['b']:.1f} van {x['n']} op {x['limit']}¢'}" + (f"\nVaste winst {usd(min(x['a'], x['b']) + x['flow'])}" if full else ""))
        return "📂 <b>Open rondes</b>\n\n" + ("\n\n".join(L) or "Er staat niets open."), [[B("🔄 Verversen", "open"), B("‹ Terug", "menu")]] + ([[B("Alles sluiten…", "alles")]] if o else [])

    def p_alles(self): return "Alles sluiten?\n\nDe bot gaat op pauze, haalt open limietorders weg en verkoopt elke kant die nog geen paar heeft. Dat kan verlies geven. Volledige paren blijven staan tot de uitslag.", [[B("Ja, alles sluiten", "sluit")], [B("‹ Nee, terug", "open")]]

    def p_inst(self):
        s = self.app.settings
        return ("⚙️ <b>Instellingen</b>\nTik op wat je wilt aanpassen. Het geldt voor nieuwe rondes; wat al loopt verandert niet.",
                [[B(f"🪙 Munten: {', '.join(s.coins)}", "coins")], [B(f"⏱ Rondes: {' en '.join(x.replace('m', ' min') for x in s.tfs)}", "tfs"), B(f"⏭ Vooruit: {s.ahead}", "ahead")], [B(f"🔢 Aandelen per kant: {s.shares}", "shares")],
                 [B(f"1️⃣ Direct: {FIRST[s.first].lower()}", "first"), B(f"Hoogstens {s.max_first}¢", "max_first")], [B(f"2️⃣ Limietorder op {s.limit}¢", "limit")], [B(f"⏳ Wacht: {WAIT[s.wait].lower()}", "wait")], [B(f"📉 Verkopen bij daling: {val('stop', s.stop)}", "stop")],
                 [B(f"🧱 Hoogstens vast: ${s.cap}", "cap"), B(f"🚧 Dagverlies: {val('day_loss', s.day_loss)}", "day_loss")], [B("🔔 Meldingen en slot", "meer"), B("‹ Terug", "menu")]])

    def number(self, k):
        s = self.app.settings; steps, name, _, help_ = STEP[k]; f = lambda x: f"{'+' if x > 0 else '−'}{abs(x)}"
        t = f"<b>{name}: {val(k, getattr(s, k))}</b>\n{help_}\n\nPer ronde tot ${s.need():.2f}  ·  paar kost hoogstens ${s.pair():.3f}, dus winst vanaf ${s.shares * (1 - s.pair()):.2f}"
        if k in ("cap", "ahead"): t += f"\nVoor alles wat je nu kiest is ongeveer ${s.need() * s.markets() * (s.ahead + 1):.0f} nodig."
        return t, [[B(f(x), f"{k}:{x}") for x in steps], [B("✏️ Zelf typen", f"{k}:typ"), B("‹ Terug", "inst")]]

    def pick(self, title, items, cur, key, many=False): return title, [[B(("✅ " if (v in cur if many else v == cur) else "▫️ " if many else "") + t, f"{key}:{v}")] for v, t in items] + [[B("‹ Terug", "inst")]]
    def p_coins(self): return self.pick("🪙 <b>Welke munten?</b>\nTik om aan of uit te zetten.", [(c, c) for c in V.COINS], self.app.settings.coins, "coin", True)
    def p_tfs(self): return self.pick("⏱ <b>Welke rondes?</b>", [("5m", "5 minuten"), ("15m", "15 minuten")], self.app.settings.tfs, "tf", True)
    def p_first(self): return self.pick("1️⃣ <b>Welke kant direct kopen?</b>\nDe andere kant krijgt de limietorder.", FIRST.items(), self.app.settings.first, "eerst")
    def p_wait(self): return self.pick("⏳ <b>Hoelang wachten op de limietorder?</b>\nDaarna haalt hij de order weg en verkoopt hij de eerste kant.", WAIT.items(), self.app.settings.wait, "wacht")

    def p_meer(self):
        s, a = self.app.settings, self.app; c = lambda x, y: "✅ " if x == y else ""
        return "🔔 <b>Meldingen</b>\nFouten en grote verliezen krijg je altijd.\n\n🔒 <b>Vanzelf op slot</b>\nAls je zo lang niets doet.", [[B(c(s.notify, "alles") + "Alles", "meld:alles"), B(c(s.notify, "belangrijk") + "Alleen belangrijk", "meld:belangrijk")], [B(c(a.idle, n) + t, f"idle:{n}") for n, t in ((15, "15 min"), (60, "1 uur"), (720, "12 uur"))], [B("‹ Terug", "inst")]]

    def p_geld(self):
        a = self.app; return (f"💱 <b>Geldsoort</b>\nNu: <b>{MODE[a.mode]}</b>\n\nNepgeld gebruikt echte prijzen, maar koopt niets. Beide hebben hun eigen cijfers. Bij wisselen gaat de bot op pauze; rondes die al lopen worden afgehandeld.",
                              [[B("Naar echt geld…", "naar:echt") if a.mode == "nep" else B("Naar nepgeld", "naar:nep")], [B("‹ Terug", "menu")]])


# ── alles samen ────────────────────────────────────────────────────────────
class App:
    """Houdt instellingen en geldsoort bij. Beide geldsoorten draaien door, zodat lopende rondes nooit blijven liggen."""

    def __init__(self, home, dry, live, live_why=""):
        self.home, self.dry, self.live, self.live_why, self.stop_file = Path(home), dry, live, live_why, Path(home) / "STOP"
        self.settings, self.mode, self.idle = V.Settings(), "nep", 60; f = self.home / "instellingen.json"
        if f.exists():
            d = json.loads(f.read_text()); self.settings = V.Settings.load(d["settings"]); self.mode = d["mode"] if d["mode"] == "nep" or live else "nep"; self.idle = d.get("idle", 60)
            self.engine.on = bool(d.get("on")) and d["mode"] == self.mode

    @property
    def engine(self): return self.live if self.mode == "echt" else self.dry
    def engines(self): return [e for e in (self.dry, self.live) if e]
    def save(self): V.write(self.home / "instellingen.json", {"settings": self.settings.dump(), "mode": self.mode, "on": self.engine.on, "idle": self.idle})
    def switch(self, mode):
        for e in self.engines(): e.on = False
        self.mode = mode; self.save()

    async def check_live(self):
        """[(goed?, uitleg)]: alles wat in orde moet zijn voor echt geld. Verstuurt niets."""
        x, out = self.live.x.ex, []
        try:
            await x.refresh_wallet(); allow, sell = await x.chain.approvals(); need = int(self.settings.cap * V.WEI)
            out += [(x.wallet_usdt >= int(self.settings.need() * V.WEI), f"te weinig USDT op predict.fun (${x.wallet_usdt / V.WEI:.2f}, één ronde kost tot ${self.settings.need():.2f})"), (x.wallet_gas > 0, "geen BNB voor de transactiekosten"), (allow >= need and sell, "de toestemmingen voor kopen en verkopen staan niet aan")]
        except Exception as ex: out.append((False, f"het account is niet te lezen ({type(ex).__name__})"))
        out.append((self.live.x.stopped(), "Bot 3 moet eerst op noodstop staan")); why = x.entries_blocked(); out.append((not why or "noodstop" in why, why)); return out

    def report(self):
        e = self.engine; r = e.results(); s = self.settings; c, cum = [], r["pnl"] - sum(x["pnl"] for x in r["last"])
        for x in r["last"]: cum += x["pnl"]; c.append(round(cum, 2))
        return {"t": time.time(), "mode": self.mode, "on": e.on, "stop": self.stop_file.exists(), "note": e.note, "cash": round(e.cash, 2), "used": round(e.used(), 2), "n": r["n"], "wins": r["win"], "paired": r["paired"], "pnl": round(r["pnl"], 2), "today": round(r["today"], 2),
                "by": {k: [v[0], round(v[1], 2)] for k, v in r["by"].items()}, "curve": c[-120:], "last": [{"t": x["t"], "title": V.tag(V.unpack(x["m"])), "pnl": round(x["pnl"], 2)} for x in r["last"][-6:][::-1]],
                "open": [{"title": V.tag(x["m"]), "first": "Up" if x["up"] else "Down", "a": round(x["a"], 1), "b": round(x["b"], 1), "n": x["n"], "limit": x["limit"]} for x in e.open_rounds()[:10]],
                "set": f"{', '.join(s.coins)} · {' en '.join(x.replace('m', ' min') for x in s.tfs)} · {s.ahead} vooruit · {s.shares} aandelen · direct t/m {s.max_first}¢ · limiet {s.limit}¢"}
