"""
Bot 4: Bot 2 (HFT) op Kalshi in plaats van Polymarket. ALTIJD papier, geen sleutels nodig (openbare marktgegevens).

Alleen de marktlaag is anders; de strategie (analyzer, risk_manager, executor, position_manager, main) en het
kansmodel zijn exact dezelfde code als Bot 2. Kalshi rekent net als het model van Bot 2 af op een gemiddelde:
"het gemiddelde van de 60 s CF Benchmarks BRTI voor het einde >= het gemiddelde van de 60 s voor de start".
Verschillen, allemaal omdat Kalshi anders werkt:
  * markten: Kalshi-reeksen KX{MUNT}15M (BTC, ETH, SOL, XRP, DOGE, BNB) en KXBTC5M als die open markten heeft;
  * orderboeken: Kalshi REST (meerdere markten per verzoek, elke 0,25 s), want de Kalshi-websocket vraagt een sleutel;
  * startprijs: `floor_strike` van Kalshi zelf; daarmee wordt onze eigen prijs afgesteld, net als bij Bot 2;
  * kosten: Kalshi-formule 0,07 x vermenigvuldiger x p x (1 - p) per contract (zelfde vorm als Polymarket),
    zonder Kalshi's afronding naar hele centen per order;
  * uitslag: Kalshi `result` (yes/no).
"""
import asyncio
import time
from datetime import datetime
from typing import Dict, List, Optional, Tuple
from urllib.parse import quote

from loguru import logger

from bot import updown as U
from bot.updown import TF_SECONDS, UpDownFeed, Window

K_API = "https://api.elections.kalshi.com/trade-api/v2"
K_ASSETS = {"BTC", "ETH", "SOL", "XRP", "DOGE", "BNB"}
BOOK_EVERY = 0.25


def _ts(s) -> Optional[int]:
    try:
        return int(datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp())
    except Exception:
        return None


class KalshiBooks:
    """Orderboeken van Kalshi. Kalshi geeft alleen biedingen: JA-biedingen en NEE-biedingen.
    Omhoog kopen = een NEE-bod overnemen (prijs 1 - NEE-bod); omlaag kopen = een JA-bod overnemen."""

    def __init__(self, on_message=None):
        self.on_message = on_message
        self.books: Dict[str, dict] = {}
        self.wanted: List[str] = []
        self.last_msg = 0.0
        self.fetch = None
        self._sig: Dict[str, tuple] = {}

    @property
    def healthy(self) -> bool:
        return time.time() - self.last_msg < 10.0

    @staticmethod
    def split(token: str) -> Tuple[str, str]:
        t, side = token.rsplit("|", 1)
        return t, side

    def want(self, tokens):
        self.wanted = sorted({self.split(t)[0] for t in tokens})

    async def sync(self):
        return

    async def run(self):
        """Haalt de gevraagde boeken elke 0,25 s op (wordt door de feed gestart, net als de Polymarket-stream)."""
        while True:
            try:
                if self.fetch and self.wanted:
                    await self.fetch(self.wanted)
            except asyncio.CancelledError:
                raise
            except Exception as ex:
                logger.debug(f"Kalshi-boeken: {ex!r}")
            await asyncio.sleep(BOOK_EVERY)

    def set_book(self, ticker: str, ob: dict, now: float):
        lv = lambda arr: sorted(((float(p), float(s)) for p, s in (arr or []) if float(s) > 0), reverse=True)
        yes, no = lv(ob.get("yes_dollars")), lv(ob.get("no_dollars"))
        self.books[ticker] = {"yes": yes, "no": no, "ts": now}
        sig = (yes[:1], no[:1])
        if self._sig.get(ticker) != sig:
            self._sig[ticker] = sig
            return True
        return False

    def top(self, token: str) -> Optional[dict]:
        t, side = self.split(token)
        bk = self.books.get(t)
        if not bk:
            return None
        mine, other = (bk["yes"], bk["no"]) if side == "up" else (bk["no"], bk["yes"])
        ask = (round(1 - other[0][0], 4), other[0][1]) if other else None
        return {"ask": ask[0] if ask else None, "ask_size": ask[1] if ask else 0.0,
                "bid": mine[0][0] if mine else None, "ts": bk["ts"]}


class KalshiUpDownFeed(UpDownFeed):
    def __init__(self, config):
        super().__init__(config)
        self.assets = [a for a in self.assets if a in K_ASSETS]
        self._poly = KalshiBooks(on_message=self._mark) if self._poly is not None else None
        self._mult: Dict[str, Optional[float]] = {}     # reeks -> fee_multiplier (None = geen kwadratisch tarief)
        self._loaded: Dict[str, float] = {}             # reeks -> laatste opvraging
        self._empty: Dict[str, float] = {}              # reeks -> tijd waarop er geen open markten waren
        self._ticker: Dict[str, Tuple[str, str]] = {}   # slug -> (ticker, asset)
        if self._poly is not None:
            self._poly.fetch = self._fetch_books

    @staticmethod
    def series(asset: str, tf: str) -> str:
        return f"KX{asset}{tf.upper()}"

    async def _k(self, path: str):
        s = await self._sess()
        async with s.get(f"{K_API}{path}") as r:
            if r.status == 429:
                self.last_error = "Kalshi 429 (te veel verzoeken)"
                return None
            r.raise_for_status()
            return await r.json()

    async def _fee_mult(self, ser: str) -> Optional[float]:
        if ser not in self._mult:
            try:
                j = await self._k(f"/series/{ser}")
            except Exception as ex:
                if getattr(ex, "status", None) == 404:      # reeks bestaat niet (bv. ETH 5 min): niet steeds opnieuw vragen
                    self._mult[ser] = None
                    return None
                raise
            s = (j or {}).get("series") or {}
            ok = str(s.get("fee_type", "")).startswith("quadratic")
            self._mult[ser] = float(s.get("fee_multiplier") or 1) if ok else None
        return self._mult[ser]

    async def _load_series(self, asset: str, tf: str):
        ser = self.series(asset, tf)
        self._loaded[ser] = time.time()
        mult = await self._fee_mult(ser)
        if mult is None:
            return
        j = await self._k(f"/markets?series_ticker={ser}&status=open&limit=5")
        ms = (j or {}).get("markets") or []
        self._empty[ser] = time.time() if (j is not None and not ms) else 0.0
        for m in ms:
            start, end = _ts(m.get("open_time")), _ts(m.get("close_time"))
            if start is None or end is None or end - start != TF_SECONDS.get(tf):
                continue
            tk = str(m["ticker"])
            slug = f"k-{tk}"
            U.FEE_RATES[tk] = 0.07 * mult                # Kalshi: 0,07 x M x p x (1 - p)
            self._ticker[slug] = (tk, asset)
            if slug not in self._windows:
                self._windows[slug] = Window(asset=asset, tf=tf, slug=slug, market_id=tk, condition_id="",
                                             start_ts=start, end_ts=end, token_up=f"{tk}|up", token_dn=f"{tk}|dn",
                                             title=str(m.get("title") or tk), liquidity=0.0)
            strike = m.get("floor_strike")
            if strike and self._refs.get(slug, (0, ""))[1] != "chainlink":
                self._refs[slug] = (float(strike), "chainlink")
                res = self._hub.calibrate(asset, start, float(strike))
                logger.info(f"floor_strike {slug} = {float(strike):.8g} | afstelling {res}")

    # ── vervangt de Polymarket-marktlaag van Bot 2 ─────────────────────────
    async def _current_windows(self, now: float) -> List[Window]:
        if now - getattr(self, "_xs_at", 0.0) >= 60:       # handelt Kalshi nu? (bv. wekelijks onderhoud)
            self._xs_at = now
            try:
                j = await self._k("/exchange/status")
                self.trading_active = bool((j or {}).get("trading_active", True))
            except Exception:
                pass
        jobs = []
        for asset in self.assets:
            for tf in self.tfs:
                ser = self.series(asset, tf)
                if self._mult.get(ser, 0) is None and now - self._loaded.get(ser, 0) < 3600:
                    continue                             # reeks bestaat niet bij Kalshi: elk uur opnieuw proberen
                cur = [w for w in self._windows.values() if w and w.asset == asset and w.tf == tf and w.start_ts <= now < w.end_ts]
                need = not cur or any(self._refs.get(w.slug, (0, ""))[1] != "chainlink" for w in cur)
                gap = 3.0 if cur else (60.0 if now - self._empty.get(ser, 0) < 60 else 2.0)
                if need and now - self._loaded.get(ser, 0) >= gap:
                    jobs.append(self._load_series(asset, tf))
        if jobs:
            res = await asyncio.gather(*jobs, return_exceptions=True)
            for r in res:
                if isinstance(r, Exception):
                    self.last_error = f"Kalshi: {r!r}"[:160]
        for s in [s for s, w in self._windows.items() if w and w.end_ts < now - 3600]:
            self._windows.pop(s, None)
        if now - getattr(self, "_kpruned", 0.0) >= 60:     # geheugen: administratie van oude rondes vergeten
            self._kpruned = now
            for s in [s for s in self._ticker if s not in self._windows]:
                self._ticker.pop(s, None)
                self._refs.pop(s, None)
        self._prune_old(now)
        return [w for w in self._windows.values() if w is not None and w.start_ts <= now < w.end_ts]

    async def _fetch_books(self, tickers: List[str]):
        if not tickers:
            return
        q = "&".join(f"tickers={quote(t)}" for t in tickers)
        j = await self._k(f"/markets/orderbooks?{q}")
        now = time.time()
        changed = False
        for o in (j or {}).get("orderbooks") or []:
            changed |= self._poly.set_book(str(o.get("ticker")), o.get("orderbook_fp") or {}, now)
        if j is not None:
            self._poly.last_msg = now
        if changed and self._poly.on_message:
            self._poly.on_message()

    async def _fetch_refs(self, now: float):
        return            # floor_strike komt mee met de markten (_load_series)

    async def _refresh_books_rest(self, tokens: List[str]):
        await self._fetch_books(sorted({KalshiBooks.split(t)[0] for t in tokens}))

    def _top(self, token: str) -> Optional[dict]:
        t = self._poly.top(token) if self._poly else None
        if t and time.time() - t["ts"] < 30 and (t["ask"] is not None or t["bid"] is not None):
            return t
        return None

    def sources_label(self) -> str:
        ex_ok, ex_total, _ = self._hub.sources_ok()
        n = len(self._active)
        s = f"{ex_ok}/{ex_total} exch + Kalshi startprijs | {n} markten"
        if not getattr(self, "trading_active", True):
            s += " | Kalshi handelt nu niet (onderhoud/pauze)"
        elif not n and self.last_error:
            s += f" | {self.last_error[:120]}"
        return s

    # ── uitslag ────────────────────────────────────────────────────────────
    async def resolution_of(self, slug: str, start_ts: int, window_s: int, asset: str) -> Optional[float]:
        tk = (self._ticker.get(slug) or (slug[2:] if slug.startswith("k-") else slug, asset))[0]
        try:
            j = await self._k(f"/markets/{quote(tk)}")
            m = (j or {}).get("market") or {}
            if m.get("result") == "yes":
                return 1.0
            if m.get("result") == "no":
                return 0.0
        except Exception as ex:
            self.last_error = f"uitslag {tk}: {ex!r}"[:160]
        if time.time() > start_ts + window_s + 600:      # Kalshi traag: eigen 60-s-gemiddelde voor het einde
            ref = (self._refs.get(slug) or (None, ""))[0]
            end = start_ts + window_s
            raw = self._hub.raw_twap(asset, end - 60, end)
            if ref is not None and raw:
                return 1.0 if raw * (1 + self._hub.cl_offset[asset]) >= ref else 0.0
        return None
