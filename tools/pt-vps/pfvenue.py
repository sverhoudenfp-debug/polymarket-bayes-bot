"""
Bot 3: Bot 2 (HFT) op predict.fun in plaats van Polymarket. ALTIJD papier.

Alleen de marktlaag is anders; de strategie (analyzer, risk_manager, executor, position_manager, main) is exact
dezelfde code als Bot 2. Verschillen, allemaal omdat predict.fun anders werkt:
  * markten: predict.fun-reeksen {munt}-updown-{5m,15m}; predict.fun heeft alleen BTC, ETH en BNB;
  * orderboeken: predict.fun-websocket (predictOrderbook/{marketId}, boek in de JA-uitkomst; Down = complement);
  * startprijs: `startPrice` van predict.fun zelf (Chainlink Data Streams, USDT); daarmee wordt onze eigen
    prijs (mediaan van 6 beurzen) afgesteld, net als bij Bot 2 met Polymarkets priceToBeat;
  * kansmodel: predict.fun betaalt uit op EEN prijs op het eindmoment (niet het 60-s-gemiddelde), dus
    P(eindprijs > startprijs) = Phi((spot - start) / (spot * sigma * sqrt(resterende tijd))), zelfde sigma en basis;
  * kosten: feeRateBps / 10000 x min(p, 1 - p) per aandeel (predict.fun-formule), per markt uitgelezen;
  * vertraging papieren order: max(150 ms, predict.fun "speed bump");
  * uitslag: predict.fun-ronde (WON-uitkomst, anders eindprijs vs startprijs; gelijk = 50/50).
Geen wallet, geen orders. De predict.fun-sleutel (alleen lezen) komt uit /opt/mm/pf/pf.env en wordt nooit getoond.
"""
import asyncio
import json
import math
import os
import time
from datetime import datetime
from typing import Dict, List, Optional, Set, Tuple

import aiohttp
from loguru import logger

from bot import updown as U
from bot.models import Market
from bot.updown import TF_SECONDS, SLUG_PREFIX, UpDownFeed, Window

PF_API = "https://api.predict.fun/v1"
PF_WS = "wss://ws.predict.fun/ws"
KEY = os.environ.get("PREDICT_API_KEY", "").strip()
PF_ASSETS = {"BTC", "ETH", "BNB"}          # predict.fun heeft (Chainlink USDT-streams) alleen deze drie
MIN_LATENCY_MS = 150


def prob_up_point(ref: float, spot: float, secs_left: float, sigma_s: float, basis: float = 0.0) -> float:
    """P(prijs op het eindmoment > ref): predict.fun vergelijkt eindprijs met startprijs (geen gemiddelde)."""
    std = spot * sigma_s * math.sqrt(max(secs_left, 0.0))
    std = math.sqrt(std * std + (basis * spot) ** 2)
    if std <= 0:
        return 1.0 if spot > ref else 0.0
    return U.norm_cdf((spot - ref) / std)


def _find(obj, key):
    """Eerste waarde van `key` ergens in een geneste dict/list (de API zet startPrice in variantData)."""
    if isinstance(obj, dict):
        if obj.get(key) is not None:
            return obj[key]
        for v in obj.values():
            r = _find(v, key)
            if r is not None:
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = _find(v, key)
            if r is not None:
                return r
    return None


def _ts(s) -> Optional[int]:
    try:
        return int(datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp())
    except Exception:
        return None


class Bucket:
    """Eenvoudige limiet op REST-verzoeken (de predict.fun-limiet geldt per app en wordt gedeeld met strategie 10+)."""

    def __init__(self, per_min: float, burst: int):
        self.rate, self.cap, self.tokens, self.t = per_min / 60.0, burst, float(burst), time.time()

    def take(self) -> bool:
        now = time.time()
        self.tokens = min(self.cap, self.tokens + (now - self.t) * self.rate)
        self.t = now
        if self.tokens >= 1:
            self.tokens -= 1
            return True
        return False


class PfBookStream:
    """predict.fun-orderboeken via websocket. Elk bericht is het volledige boek (JA-uitkomst) van een markt."""

    def __init__(self, on_message=None):
        self.on_message = on_message
        self.books: Dict[str, dict] = {}          # market_id -> {"asks": [(p,s)], "bids": [(p,s)], "ts"}
        self.up_is_yes: Dict[str, bool] = {}
        self.wanted: Set[str] = set()
        self.subscribed: Set[str] = set()
        self.last_msg = 0.0
        self._ws = None
        self._rid = 10

    @property
    def healthy(self) -> bool:
        return time.time() - self.last_msg < 10.0

    @staticmethod
    def split(token: str) -> Tuple[str, str]:
        mid, side = token.rsplit(":", 1)
        return mid, side

    def want(self, tokens: Set[str]):
        self.wanted = {self.split(t)[0] for t in tokens}

    async def _send(self, ws, method, params=None, data=None):
        self._rid += 1
        msg = {"requestId": self._rid, "method": method}
        if params is not None:
            msg["params"] = params
        if data is not None:
            msg["data"] = data
        await ws.send_str(json.dumps(msg))

    async def sync(self):
        ws = self._ws
        if ws is None or ws.closed:
            return
        new = self.wanted - self.subscribed
        if new:
            await self._send(ws, "subscribe", [f"predictOrderbook/{m}" for m in sorted(new)])
            self.subscribed |= new
        drop = self.subscribed - self.wanted
        if drop:
            await self._send(ws, "unsubscribe", [f"predictOrderbook/{m}" for m in sorted(drop)])
            self.subscribed -= drop
            for m in drop:
                self.books.pop(m, None)

    def set_book(self, mid: str, asks, bids, now: float):
        lv = lambda arr: [(float(x[0]), float(x[1])) if isinstance(x, (list, tuple)) else (float(x["price"]), float(x["size"]))
                          for x in (arr or [])]
        a = sorted((p, s) for p, s in lv(asks) if 0 < p < 1 and s > 0)
        b = sorted(((p, s) for p, s in lv(bids) if 0 < p < 1 and s > 0), reverse=True)
        self.books[str(mid)] = {"asks": a, "bids": b, "ts": now}

    def top(self, token: str) -> Optional[dict]:
        mid, side = self.split(token)
        bk = self.books.get(mid)
        if not bk:
            return None
        yes = side == ("up" if self.up_is_yes.get(mid, True) else "dn")
        if yes:
            ask = bk["asks"][0] if bk["asks"] else None
            bid = bk["bids"][0][0] if bk["bids"] else None
        else:          # NEE-kant: kopen = JA-bod overnemen, verkopen = tegen de JA-vraag
            ask = (round(1 - bk["bids"][0][0], 4), bk["bids"][0][1]) if bk["bids"] else None
            bid = round(1 - bk["asks"][0][0], 4) if bk["asks"] else None
        return {"ask": ask[0] if ask else None, "ask_size": ask[1] if ask else 0.0, "bid": bid, "ts": bk["ts"]}

    async def run(self):
        backoff = 1.0
        while True:
            while not self.wanted:
                await asyncio.sleep(0.2)
            try:
                async with aiohttp.ClientSession(headers={"x-api-key": KEY} if KEY else None) as sess:
                    async with sess.ws_connect(PF_WS, heartbeat=None, timeout=10) as ws:
                        self._ws, backoff, self.subscribed = ws, 1.0, set()
                        await self.sync()
                        async for msg in ws:
                            if msg.type != aiohttp.WSMsgType.TEXT:
                                if msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                                    break
                                continue
                            try:
                                j = json.loads(msg.data)
                            except ValueError:
                                continue
                            topic = str(j.get("topic", ""))
                            if topic == "heartbeat":
                                await self._send(ws, "heartbeat", data=j.get("data"))
                                continue
                            if j.get("type") == "R" and not j.get("success", True):
                                logger.warning(f"predict.fun ws: {str(j)[:200]}")
                                continue
                            if topic.startswith("predictOrderbook/") and isinstance(j.get("data"), dict):
                                now = time.time()
                                d = j["data"]
                                self.set_book(topic.split("/", 1)[1], d.get("asks"), d.get("bids"), now)
                                self.last_msg = now
                                if self.on_message:
                                    self.on_message()
            except asyncio.CancelledError:
                raise
            except Exception as ex:
                logger.debug(f"predict.fun ws: {ex}")
            finally:
                self._ws = None
                self.subscribed = set()
            await asyncio.sleep(min(backoff, 10.0))
            backoff *= 2


class PfUpDownFeed(UpDownFeed):
    def __init__(self, config):
        super().__init__(config)
        self.assets = [a for a in self.assets if a in PF_ASSETS]
        self._poly = PfBookStream(on_message=self._mark) if self._poly is not None else None
        self._rounds_ts: Dict[str, float] = {}           # reeks -> laatste ACTIVE-opvraging
        self._ended: Dict[str, Tuple[float, list]] = {}  # reeks -> (tijd, ENDED-rondes)
        self._meta: Dict[str, Tuple[str, str]] = {}      # slug -> (asset, tf)
        self._rest_bucket = Bucket(60, 5)                # rondes/markten: max 60 per minuut
        self._book_bucket = Bucket(120, 4)               # REST-orderboeken (alleen als de websocket hapert)
        self.bump_ms = 0.0

    # ── predict.fun REST ───────────────────────────────────────────────────
    async def _pf(self, path: str, bucket: Optional[Bucket] = None):
        if not (bucket or self._rest_bucket).take():
            return None
        s = await self._sess()
        async with s.get(f"{PF_API}{path}", headers={"x-api-key": KEY}) as r:
            if r.status == 429:
                self.last_error = "predict.fun 429 (te veel verzoeken)"
                return None
            r.raise_for_status()
            return await r.json()

    def _parse_round(self, asset: str, tf: str, c: dict) -> Optional[Window]:
        m = (c.get("markets") or [None])[0]
        start = _ts(c.get("startsAt"))
        if not m or start is None:
            return None
        end = _ts(c.get("endsAt")) or start + TF_SECONDS[tf]
        mid = str(m["id"])
        outs = m.get("outcomes") or []
        up = next((o for o in outs if str(o.get("name", "")).lower() == "up"), None)
        self._poly.up_is_yes[mid] = (int(up.get("indexSet", 1)) == 1) if up else True
        fee = m.get("feeRateBps", c.get("feeRateBps"))
        if fee is not None:
            U.PF_FEE_BPS[mid] = float(fee)
        sb = m.get("speedBump")
        bump = sb if isinstance(sb, (int, float)) else float((sb or {}).get("delayMs") or (sb or {}).get("ms") or 0)
        if bump and bump > self.bump_ms:
            self.bump_ms = float(bump)
            try:
                self.config.paper_fill_latency_ms = int(max(MIN_LATENCY_MS, self.bump_ms))
            except Exception:
                pass
        slug = f"pf-{SLUG_PREFIX[asset]}-updown-{tf}-{start}"
        self._meta[slug] = (asset, tf)
        sp = _find(c, "startPrice")
        if sp:
            self._set_ref(asset, slug, start, float(sp))
        return Window(asset=asset, tf=tf, slug=slug, market_id=mid, condition_id="", start_ts=start, end_ts=end,
                      token_up=f"{mid}:up", token_dn=f"{mid}:dn", title=str(c.get("title") or slug), liquidity=0.0)

    def _set_ref(self, asset: str, slug: str, start: int, sp: float):
        if self._refs.get(slug, (0, ""))[1] == "chainlink" or sp <= 0:
            return
        self._refs[slug] = (sp, "chainlink")
        logger.info(f"startPrice {slug} = {sp:.8g} | afstelling {self._calibrate(asset, start, sp)}")

    def _calibrate(self, asset: str, start: int, sp: float) -> str:
        """Zelfde afstelling als Bot 2, maar predict.fun gebruikt EEN prijs op het startmoment (geen 60-s-gemiddelde)."""
        hub = self._hub
        vals = [v for t, v in hub.raw.get(asset, ()) if start - 1.5 <= t <= start + 1.5]
        if len(vals) < 2:
            return "te weinig eigen prijzen"
        rel = sp / (sum(vals) / len(vals)) - 1.0
        if abs(rel) > 0.003:
            return f"overgeslagen ({rel:+.5f})"
        n = hub.cl_offset_n[asset]
        hub.cl_offset[asset] = rel if n == 0 else hub.cl_offset[asset] + 0.3 * (rel - hub.cl_offset[asset])
        hub.cl_offset_n[asset] = n + 1
        return f"{rel:+.5f} -> {hub.cl_offset[asset]:+.5f}"

    async def _load_series(self, asset: str, tf: str):
        key = f"{SLUG_PREFIX[asset]}-updown-{tf}"
        self._rounds_ts[key] = time.time()
        j = await self._pf(f"/series/{key}/rounds?status=ACTIVE&first=3")
        if j is None:
            return
        for c in (j.get("data") or []):
            try:
                w = self._parse_round(asset, tf, c)
            except Exception as ex:
                self.last_error = f"ronde {key}: {ex}"
                continue
            if w:
                old = self._windows.get(w.slug)
                self._windows[w.slug] = old or w
                if w.market_id not in U.PF_FEE_BPS:      # tarief niet in de ronde: bij de markt zelf ophalen
                    try:
                        mk = await self._pf(f"/markets/{w.market_id}")
                        f = (mk.get("data") or mk).get("feeRateBps") if mk else None
                        if f is not None:
                            U.PF_FEE_BPS[w.market_id] = float(f)
                    except Exception as ex:
                        self.last_error = f"tarief {w.market_id}: {ex}"

    # ── vervangt de Polymarket-marktlaag van Bot 2 ─────────────────────────
    async def _current_windows(self, now: float) -> List[Window]:
        jobs = []
        for asset in self.assets:
            for tf in self.tfs:
                step = TF_SECONDS[tf]
                start = int(now) - int(now) % step
                slug = f"pf-{SLUG_PREFIX[asset]}-updown-{tf}-{start}"
                key = f"{SLUG_PREFIX[asset]}-updown-{tf}"
                need = slug not in self._windows or (self._refs.get(slug, (0, ""))[1] != "chainlink" and now >= start + 1)
                gap = 4.0 if slug in self._windows else 2.0
                if need and now - self._rounds_ts.get(key, 0) >= gap:
                    jobs.append(self._load_series(asset, tf))
        if jobs:
            await asyncio.gather(*jobs, return_exceptions=True)
        for s in [s for s, w in self._windows.items() if w and w.end_ts < now - 3600]:
            self._windows.pop(s, None)
        self._prune_old(now)
        for s in [s for s in self._meta if s not in self._windows and s not in self._refs]:
            self._meta.pop(s, None)
        return [w for w in self._windows.values() if w is not None and w.start_ts <= now < w.end_ts]

    async def _fetch_refs(self, now: float):
        return            # startPrice komt mee met de rondes (_load_series)

    async def _refresh_books_rest(self, tokens: List[str]):
        for mid in sorted({PfBookStream.split(t)[0] for t in tokens}):
            try:
                j = await self._pf(f"/markets/{mid}/orderbook", self._book_bucket)
                if j is None:
                    continue
                d = j.get("data", j)
                self._poly.set_book(mid, d.get("asks"), d.get("bids"), time.time())
            except Exception as ex:
                self.last_error = f"boek {mid}: {ex}"

    def _top(self, token: str) -> Optional[dict]:
        t = self._poly.top(token) if self._poly else None
        if t and time.time() - t["ts"] < 30 and (t["ask"] is not None or t["bid"] is not None):
            return t
        return None

    def sources_label(self) -> str:
        ex_ok, ex_total, _ = self._hub.sources_ok()
        n = len(self._active)
        s = f"{ex_ok}/{ex_total} exch + predict.fun startprijs | {n} markten"
        if not n and self.last_error:
            s += f" | {self.last_error[:120]}"
        return s

    # ── snapshot: zelfde als Bot 2, alleen het kansmodel volgt de predict.fun-uitbetaling ──
    async def snapshot(self) -> List[Market]:
        await self.start()
        self.snap_arrival = self.last_arrival
        now = time.time()
        hub = self._hub
        basis = getattr(self.config, "fast_basis", 0.0)
        markets: List[Market] = []
        for w in self._active:
            if not (w.start_ts <= now < w.end_ts) or w.market_id not in U.PF_FEE_BPS:
                continue        # zonder bekend predict.fun-tarief niet handelen
            cl_fresh = now - hub.last_msg.get("chainlink", 0) <= 5
            spot_bl = hub.est_spot(w.asset, now)
            if not hub.fresh(w.asset, now) and not cl_fresh:
                spot_bl = None
            spot_cl = hub.chainlink_last(w.asset) if cl_fresh else None
            spot = spot_cl if getattr(self.config, "fast_price_source", "blend") == "chainlink" else spot_bl
            if not spot:
                continue
            ref_k, sigma = self._ref(w), self._sigma.get(w.asset)
            if ref_k is None or sigma is None:
                continue
            ref, kind = ref_k
            bu, bd = self._top(w.token_up), self._top(w.token_dn)
            if not bu or not bd:
                continue
            left = w.end_ts - now
            b_eff = basis * (1.0 if kind == "chainlink" else 4.0)
            p_up = prob_up_point(ref, spot, left, sigma * self.config.fast_sigma_mult, basis=b_eff)
            markets.append(Market(
                id=w.market_id, question=f"{w.asset} {w.tf} Up/Down {datetime.utcfromtimestamp(w.start_ts):%H:%M}Z",
                condition_id=w.condition_id, token_id_yes=w.token_up, token_id_no=w.token_dn,
                yes_price=bu["ask"] if bu["ask"] is not None else 1.0,
                no_price=bd["ask"] if bd["ask"] is not None else 1.0,
                volume=0.0, liquidity=w.liquidity,
                end_date=datetime.utcfromtimestamp(w.end_ts),
                category=f"updown-{w.tf}", asset=w.asset,
                target_price=ref, direction="above",
                kind="updown", ref_price=ref, spot=spot, p_model_yes=p_up,
                yes_bid=bu["bid"], no_bid=bd["bid"],
                yes_ask_size=bu["ask_size"], no_ask_size=bd["ask_size"],
                start_ts=w.start_ts, window_s=w.total, slug=w.slug, ref_kind=kind,
            ))
        return markets

    # ── uitslag ────────────────────────────────────────────────────────────
    async def resolution_of(self, slug: str, start_ts: int, window_s: int, asset: str) -> Optional[float]:
        """Waarde van Up: 1.0, 0.0, 0.5 (gelijk) of None als predict.fun nog niet heeft afgerekend."""
        tf = (self._meta.get(slug) or (asset, f"{window_s // 60}m"))[1]
        key = f"{SLUG_PREFIX[asset]}-updown-{tf}"
        now = time.time()
        hit = self._ended.get(key)
        if not hit or now - hit[0] >= 4:
            try:
                j = await self._pf(f"/series/{key}/rounds?status=ENDED&first=20")
                if j is not None:
                    self._ended[key] = hit = (now, j.get("data") or [])
            except Exception as ex:
                self.last_error = f"uitslag {key}: {ex}"
        for c in (hit[1] if hit else []):
            if _ts(c.get("startsAt")) != start_ts:
                continue
            m = (c.get("markets") or [{}])[0]
            won = [str(o.get("name", "")).lower() for o in (m.get("outcomes") or []) if str(o.get("status", "")).upper() == "WON"]
            if won == ["up"]:
                return 1.0
            if won == ["down"]:
                return 0.0
            if len(won) == 2:
                return 0.5
            sp, ep = _find(c, "startPrice"), _find(c, "endPrice")
            if sp and ep:
                sp, ep = float(sp), float(ep)
                return 1.0 if ep > sp else (0.0 if ep < sp else 0.5)
        if now > start_ts + window_s + 600:     # predict.fun traag: eigen prijs op het eindmoment
            ref = (self._refs.get(slug) or (None, ""))[0]
            end_px = self._hub.ref_at(asset, start_ts + window_s)
            if ref is not None and end_px is not None:
                return 1.0 if end_px > ref else (0.0 if end_px < ref else 0.5)
        return None
