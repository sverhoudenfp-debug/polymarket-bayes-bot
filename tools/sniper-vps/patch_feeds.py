#!/usr/bin/env python3
"""Vervangt de verouderde Polymarket-RTDS-prijsstroom in de Benj4minCup sniper door openbare Coinbase-koersen.

Waarom: sinds de overstap naar PolyBolt (wss://ws-live-v2.polymarket.com/ws) geeft de oude RTDS-stroom geen prijzen
meer, en PolyBolt vraagt om Polymarket-API-sleutels (een Polymarket-wallet). Zonder die prijzen doet de bot niets.
Aanpassing (alleen data/polymarket_rtds_feed.py, achteraan toegevoegd):
  * "Chainlink-prijs" (cl_*)  = laatste Coinbase BTC-USD-prijs (Chainlink BTC/USD volgt de beurzen op enkele dollars na);
  * "60s-TWAP"                = zelf berekend: gemiddelde van de prijs per seconde over de laatste 60 s
                                (zo rekent Chainlink de TWAP waarop deze markten worden afgerekend).
De uitslag van elke markt (voor winst/verlies) komt later gewoon van Polymarket zelf.
Gebruik: python3 patch_feeds.py <pad naar polymarket_rtds_feed.py>
"""
import sys
p = sys.argv[1]
s = open(p).read()
if "PAPIERTEST-AANPASSING" in s:
    print("al aangepast"); sys.exit(0)
s += r'''


# ======================================================================================== PAPIERTEST-AANPASSING
# RTDS-prijzen zijn verhuisd naar PolyBolt (vraagt Polymarket-API-sleutels). Daarom: Coinbase BTC-USD als
# benadering van de Chainlink-prijs, en de 60s-TWAP zelf berekend uit één meting per seconde.
import collections as _collections

_CB_LAST: dict[str, float] = {}
_CB_SAMPLES: dict[str, "_collections.deque[tuple[float, float]]"] = {}
_CB_STARTED: set[str] = set()


async def _cb_ticker_loop(product: str) -> None:
    url = "wss://ws-feed.exchange.coinbase.com"
    backoff = 2.0
    while True:
        try:
            async with websockets.connect(url, ping_interval=20, ping_timeout=20, close_timeout=5) as ws:
                await ws.send(json.dumps({"type": "subscribe", "channels": [{"name": "ticker", "product_ids": [product]}]}))
                backoff = 2.0
                while True:
                    raw = await asyncio.wait_for(ws.recv(), timeout=30)
                    msg = json.loads(raw)
                    if msg.get("type") == "ticker" and msg.get("product_id") == product:
                        px = float(msg.get("price") or 0)
                        if px > 0:
                            _CB_LAST[product] = px
        except asyncio.CancelledError:
            raise
        except Exception as e:  # opnieuw verbinden
            log.warning("Coinbase-koers (papiertest) verbroken (%s); opnieuw over %.0fs", e, backoff)
            await asyncio.sleep(backoff)
            backoff = min(30.0, backoff * 1.7)


async def _cb_sampler(product: str) -> None:
    dq = _CB_SAMPLES.setdefault(product, _collections.deque(maxlen=900))
    while True:
        px = _CB_LAST.get(product)
        if px:
            dq.append((time.time(), px))
        await asyncio.sleep(1.0)


def _cb_ensure(product: str) -> None:
    if product in _CB_STARTED:
        return
    _CB_STARTED.add(product)
    asyncio.get_running_loop().create_task(_cb_ticker_loop(product), name=f"cb-{product}")
    asyncio.get_running_loop().create_task(_cb_sampler(product), name=f"cb-sample-{product}")


def _cb_twap(product: str, window_s: int) -> float | None:
    dq = _CB_SAMPLES.get(product)
    if not dq:
        return None
    now = time.time()
    pts = [px for (t, px) in dq if t >= now - window_s]
    oldest = dq[0][0]
    if len(pts) < max(5, int(window_s * 0.8)) or now - oldest < window_s * 0.9:
        return None  # nog geen volle minuut aan metingen
    return sum(pts) / len(pts)


async def run_polymarket_rtds_twap_loop(  # noqa: F811  (vervangt de RTDS-versie)
    *, asset: str, window_seconds: int, product_id: str, price_store: dict[str, float], stop_event: asyncio.Event,
    meta_store: dict[str, Any] | None = None, ws_url: str = "", stale_timeout_s: float = 0.0,
) -> None:
    product = f"{str(asset).upper()}-USD"
    _cb_ensure(product)
    win = 60 if int(window_seconds) > 30 else 30
    while not stop_event.is_set():
        tw = _cb_twap(product, win)
        if tw:
            price_store[product_id] = float(tw)
            _mark_meta(meta_store, product_id, price=float(tw), symbol=f"{asset}/usd", window_seconds=win)
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=0.5)
        except asyncio.TimeoutError:
            pass


async def run_polymarket_rtds_chainlink_spot_feeds(  # noqa: F811  (vervangt de RTDS-versie)
    symbols: list[str], *, price_store: dict[str, float], stop_event: asyncio.Event,
    meta_store: dict[str, Any] | None = None, **_kw: Any,
) -> None:
    syms = sorted({str(s).lower().strip() for s in symbols if s})
    prods = {s: f"{s.upper()}-USD" for s in syms}
    for pr in prods.values():
        _cb_ensure(pr)
    while not stop_event.is_set():
        for s, pr in prods.items():
            px = _CB_LAST.get(pr)
            if px:
                price_store[pr] = float(px)
                _mark_chainlink_spot_meta(meta_store, pr, price=float(px), symbol=f"{s}/usd")
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=0.2)
        except asyncio.TimeoutError:
            pass
'''
open(p, "w").write(s)
print("prijsstroom vervangen door Coinbase + zelf berekende 60s-TWAP")
