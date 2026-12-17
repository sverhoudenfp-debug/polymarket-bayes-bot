#!/usr/bin/env python3
"""Maakt de Polytutor HFT-bot geschikt voor onze papiertest (alleen nep-geld, geen sleutels).

Wat er verandert (de strategie zelf blijft hetzelfde):
 1. Chainlink-feed: Polymarket heeft de oude prijsfeed (RTDS) verhuisd naar een versie met inlog (PolyBolt).
    In plaats daarvan maken we elke seconde een eigen "Chainlink"-prijs: de mediaan van 6 beurzen,
    gecorrigeerd met een verschil dat steeds opnieuw wordt afgesteld op Polymarkets eigen startprijs.
 2. Startprijs ("price to beat"): die halen we nu exact bij Polymarket zelf (eventMetadata.priceToBeat),
    dus net zo exact als met de echte Chainlink-feed.
 3. Kosten: het tarief komt uit de markt zelf (feeSchedule): nu 0,05 voor BTC 5/15 min en 0,01 voor de rest.
    De bot rekende overal met het oude tarief 0,07.
 4. Server-modus: minder schermtekenen en logboek, en elke trade gaat naar een bestand voor het dashboard.
 5. Geheugen (17 dec): vergeet rondes die al uren voorbij zijn en oude afgesloten posities. Dat is alleen
    administratie: open posities, de regels en het kansmodel blijven precies gelijk.

Gebruik: python3 patch_hft.py <map van de bot>
"""
import sys
from pathlib import Path

ROOT = Path(sys.argv[1])


def sub(rel, old, new, count=1):
    p = ROOT / rel
    s = p.read_text()
    if new in s:          # al aangepast (script mag vaker draaien)
        return
    n = s.count(old)
    if n != count:
        raise SystemExit(f"STOP: onverwachte code in {rel} ({n}x gevonden): {old[:60]!r}")
    p.write_text(s.replace(old, new))


# ── 1. eigen 'Chainlink' uit de beurzen ───────────────────────────────────────
sub("bot/pricefeeds.py",
    "        self.cl_first_ts: Dict[str, float] = {}\n",
    "        self.cl_first_ts: Dict[str, float] = {}\n"
    "        self.raw: Dict[str, deque] = {a: deque(maxlen=4000) for a in self.assets}   # (ts, mediaan beurzen)\n"
    "        self.cl_offset: Dict[str, float] = {a: 0.0 for a in self.assets}            # afgesteld op priceToBeat\n"
    "        self.cl_offset_n: Dict[str, int] = {a: 0 for a in self.assets}\n")

sub("bot/pricefeeds.py",
    "    def sources_ok(self, now: Optional[float] = None)",
    "    def raw_twap(self, asset: str, start_ts: float, end_ts: float) -> Optional[float]:\n"
    "        vals = [v for t, v in self.raw.get(asset, ()) if start_ts <= t <= end_ts]\n"
    "        return sum(vals) / len(vals) if len(vals) >= 45 else None\n\n"
    "    def calibrate(self, asset: str, start_ts: float, price_to_beat: float):\n"
    "        \"\"\"priceToBeat = Chainlink-TWAP van de 60 s voor de start; vergelijk met onze eigen mediaan.\"\"\"\n"
    "        raw = self.raw_twap(asset, start_ts - 60, start_ts)\n"
    "        if not raw or price_to_beat <= 0:\n"
    "            return \"te weinig eigen prijzen\"\n"
    "        rel = price_to_beat / raw - 1.0\n"
    "        if abs(rel) > 0.003:\n"
    "            return f\"overgeslagen ({rel:+.5f})\"\n"
    "        n = self.cl_offset_n[asset]\n"
    "        self.cl_offset[asset] = rel if n == 0 else self.cl_offset[asset] + 0.3 * (rel - self.cl_offset[asset])\n"
    "        self.cl_offset_n[asset] = n + 1\n"
    "        return f\"{rel:+.5f} -> {self.cl_offset[asset]:+.5f}\"\n\n"
    "    def sources_ok(self, now: Optional[float] = None)")

p = ROOT / "bot/pricefeeds.py"
s = p.read_text()
start = s.index("class ChainlinkStream:")
if "Vervanging" not in s:
    s = s[:start] + '''class ChainlinkStream:
    """Vervanging van de Polymarket RTDS-feed (verhuisd naar PolyBolt, met inlog).
    Elke seconde: mediaan van de verse beursprijzen x (1 + afgesteld verschil met Chainlink)."""

    def __init__(self, hub: PriceHub):
        self.hub = hub

    async def run(self):
        while True:
            now = time.time()
            for a in self.hub.assets:
                c = self.hub.composite(a, now)
                if c:
                    self.hub.raw[a].append((now, c))
                    self.hub.on_chainlink(a, c * (1.0 + self.hub.cl_offset[a]), now, now)
            await asyncio.sleep(1.0 - (time.time() % 1.0))
'''
    p.write_text(s)

# ── 2 + 3. exacte startprijs en het echte tarief per markt ───────────────────
sub("bot/updown.py", "\nimport aiohttp\n", "\nimport aiohttp\nfrom loguru import logger\n")
sub("bot/updown.py",
    "def taker_fee_per_share(price: float) -> float:\n    return FEE_RATE * price * (1.0 - price)\n",
    "FEE_RATES: Dict[str, float] = {}     # markt-id -> tarief uit Polymarkets feeSchedule\n\n\n"
    "def default_rate(asset: str, tf: str) -> float:\n"
    "    return 0.05 if asset == \"BTC\" and tf in (\"5m\", \"15m\") else 0.01\n\n\n"
    "def taker_fee_per_share(price: float, market=None) -> float:\n"
    "    rate = FEE_RATES.get(str(getattr(market, \"id\", \"\")), 0.05)\n"
    "    return rate * price * (1.0 - price)\n")
sub("bot/updown.py", "        cost = ask + taker_fee_per_share(ask)\n", "        cost = ask + taker_fee_per_share(ask, market)\n")
sub("bot/updown.py",
    "            self._windows[slug] = w\n            return w\n",
    "            fs = m.get(\"feeSchedule\") or {}\n"
    "            FEE_RATES[w.market_id] = (float(fs.get(\"rate\", default_rate(asset, tf))) if m.get(\"feesEnabled\", True)\n"
    "                                      else 0.0)\n"
    "            self._windows[slug] = w\n            return w\n")
sub("bot/updown.py",
    "        self._refs: Dict[str, Tuple[float, str]] = {}\n",
    "        self._refs: Dict[str, Tuple[float, str]] = {}\n"
    "        self._ref_try: Dict[str, float] = {}\n")
sub("bot/updown.py",
    "                if self.journal and now - self._last_journal > 5:\n",
    "                jobs.append(self._fetch_refs(now))\n"
    "                if self.journal and now - self._last_journal > 5:\n")
sub("bot/updown.py",
    "    async def _journal_outcomes(self, now: float):\n",
    "    async def _fetch_refs(self, now: float):\n"
    "        \"\"\"Exacte startprijs (priceToBeat) van Polymarket zelf, en daarmee onze eigen feed afstellen.\"\"\"\n"
    "        for w in self._active:\n"
    "            hit = self._refs.get(w.slug)\n"
    "            if (hit and hit[1] == \"chainlink\") or now - self._ref_try.get(w.slug, 0) < 3:\n"
    "                continue\n"
    "            self._ref_try[w.slug] = now\n"
    "            try:\n"
    "                s = await self._sess()\n"
    "                async with s.get(f\"{GAMMA}/events\", params={\"slug\": w.slug}) as r:\n"
    "                    r.raise_for_status()\n"
    "                    data = await r.json()\n"
    "                ptb = float(((data[0].get(\"eventMetadata\") or {}).get(\"priceToBeat\")) or 0)\n"
    "                if ptb > 0:\n"
    "                    self._refs[w.slug] = (ptb, \"chainlink\")\n"
    "                    res = self._hub.calibrate(w.asset, w.start_ts, ptb)\n"
    "                    logger.info(f\"priceToBeat {w.slug} = {ptb:.8g} | afstelling {res}\")\n"
    "            except Exception as ex:\n"
    "                logger.warning(f\"priceToBeat {w.slug}: {ex!r}\")\n\n"
    "    async def _journal_outcomes(self, now: float):\n")
sub("bot/updown.py",
    "        hit = self._refs.get(w.slug)\n        if hit and hit[1] == \"chainlink\":\n            return hit\n"
    "        r = self._hub.ref_at(w.asset, w.start_ts)\n        if r is not None:\n"
    "            self._refs[w.slug] = (r, \"chainlink\")\n            return self._refs[w.slug]\n",
    "        hit = self._refs.get(w.slug)\n"
    "        if self._hub.cl_offset_n.get(w.asset, 0) == 0:\n"
    "            return None      # eigen prijs nog niet afgesteld op Chainlink: nog niet handelen\n"
    "        if hit and hit[1] == \"chainlink\":\n            return hit\n"
    "        r = self._hub.ref_at(w.asset, w.start_ts)\n        if r is not None:\n"
    "            return (r, \"eigen\")      # benadering; met FAST_REQUIRE_EXACT_REF wordt hier niet op gehandeld\n")

sub("bot/executor.py", "taker_fee_per_share(entry_price)", "taker_fee_per_share(entry_price, opp.market)")
sub("bot/executor.py", "taker_fee_per_share(exit_price)", "taker_fee_per_share(exit_price, position.market)")
sub("bot/position_manager.py", "taker_fee_per_share(bid) if p.market", "taker_fee_per_share(bid, p.market) if p.market")
sub("bot/position_manager.py", "net_bid = bid - taker_fee_per_share(bid)", "net_bid = bid - taker_fee_per_share(bid, m)")

# ── 4. server-modus en trades naar een bestand ───────────────────────────────
sub("main.py", "RENDER_EVERY_S = 0.12\n", "RENDER_EVERY_S = 5.0\n")
sub("main.py", 'retention="7 days", level="DEBUG", enqueue=True)', 'retention="3 days", level="INFO", enqueue=True)', count=2)
sub("main.py", "async def _empty_list():\n",
    "OUT = Path(os.environ.get(\"HFT_OUT\", str(Path(__file__).parent / \"paper_out\")))\n"
    "OUT.mkdir(parents=True, exist_ok=True)\n\n\n"
    "def _rec(kind, p, reason=\"\"):\n"
    "    import json as _j\n"
    "    m = p.market\n"
    "    row = {\"t\": time.time(), \"kind\": kind, \"id\": p.id, \"asset\": m.asset, \"tf\": (m.category or \"\").replace(\"updown-\", \"\"),\n"
    "           \"slug\": m.slug, \"side\": \"Up\" if str(p.side).upper().endswith(\"YES\") else \"Down\",\n"
    "           \"entry\": p.entry_price, \"shares\": round(p.shares, 4), \"cost\": round(p.size_usdc, 4),\n"
    "           \"fee\": round(getattr(p, \"fee_paid\", 0.0) or 0.0, 4), \"p_model\": m.p_model_yes,\n"
    "           \"left_s\": round(m.start_ts + m.window_s - time.time(), 1)}\n"
    "    if kind == \"close\":\n"
    "        row.update(exit=p.exit_price, pnl=round(p.realized_pnl, 4), reason=reason)\n"
    "    with open(OUT / \"trades.jsonl\", \"a\") as fh:\n"
    "        fh.write(_j.dumps(row, default=str) + \"\\n\")\n\n\n"
    "async def _empty_list():\n")
sub("main.py",
    "    def log_closed(closed):\n        for p in closed:\n",
    "    def log_closed(closed):\n        for p in closed:\n"
    "            _rec(\"close\", p, position_manager.last_reason.get(p.id, \"CLOSE\"))\n")
sub("main.py",
    "                position_manager.add_position(result.position)\n",
    "                position_manager.add_position(result.position)\n"
    "                _rec(\"open\", result.position)\n")
sub("main.py",
    "    settle_task = asyncio.create_task(settle_loop())\n",
    "    settle_task = asyncio.create_task(settle_loop())\n\n"
    "    async def status_loop():\n"
    "        import json as _j\n"
    "        t0 = time.time()\n"
    "        while True:\n"
    "            try:\n"
    "                doc = {\"t\": time.time(), \"started\": t0, \"capital\": stats.current_capital,\n"
    "                       \"start_capital\": config.initial_capital, \"pnl\": stats.total_pnl,\n"
    "                       \"trades\": stats.total_trades, \"wins\": stats.winning_trades,\n"
    "                       \"open\": len(position_manager.open_positions()),\n"
    "                       \"sources\": feed.sources_label() if feed else \"\",\n"
    "                       \"offsets\": dict(feed._hub.cl_offset) if feed else {}}\n"
    "                tmp = OUT / \"status.json.tmp\"\n"
    "                tmp.write_text(_j.dumps(doc))\n"
    "                tmp.replace(OUT / \"status.json\")\n"
    "            except Exception as ex:\n"
    "                logger.debug(f\"status: {ex}\")\n"
    "            await asyncio.sleep(15)\n\n"
    "    status_task = asyncio.create_task(status_loop())\n")

# minder geheugen: numpy/scipy zijn alleen nodig voor de (uitgeschakelde) lange markten
sub("bot/analyzer.py", "import numpy as np\nfrom scipy.stats import norm\n",
    "import math as _m\n\n\nclass _NP:\n    log = staticmethod(_m.log)\n    sqrt = staticmethod(_m.sqrt)\n"
    "    exp = staticmethod(_m.exp)\n\n\nclass _Norm:\n    @staticmethod\n    def cdf(x):\n"
    "        return 0.5 * (1.0 + _m.erf(x / _m.sqrt(2.0)))\n\n\nnp, norm = _NP(), _Norm()\n")
sub("bot/price_feed.py", "\nimport numpy as np\n", "\n# numpy pas laden als het nodig is\n")
sub("bot/price_feed.py", "            arr = np.array(closes)\n", "            import numpy as np\n            arr = np.array(closes)\n")

# geen echte orders mogelijk: live-pad blokkeren
sub("bot/executor.py",
    "            return await self._live_execute(opp, size_usdc)\n",
    "            raise RuntimeError(\"papiertest: live handelen is uitgeschakeld\")\n")
# ── 5. geheugen: oude administratie opruimen (niet de strategie) ─────────────
sub("bot/updown.py",
    "        res = await asyncio.gather(*tasks)\n"
    "        return [w for w in res if w is not None and w.start_ts <= now < w.end_ts]\n",
    "        res = await asyncio.gather(*tasks)\n"
    "        self._prune_old(now)\n"
    "        return [w for w in res if w is not None and w.start_ts <= now < w.end_ts]\n")
sub("bot/updown.py",
    "    async def _refresh_spot_rest(self):\n",
    "    def _prune_old(self, now: float, keep_s: float = 3 * 3600):\n"
    "        \"\"\"Geheugen: vergeet rondes die al uren voorbij zijn (alleen administratie, niet de strategie).\"\"\"\n"
    "        if now - getattr(self, \"_pruned_at\", 0.0) < 60:\n"
    "            return\n"
    "        self._pruned_at = now\n"
    "\n"
    "        def old(slug) -> bool:\n"
    "            try:\n"
    "                ts = int(str(slug).rsplit(\"-\", 1)[1])\n"
    "            except (ValueError, IndexError):\n"
    "                return False\n"
    "            return 1_000_000_000 < ts < now - keep_s      # alleen echte starttijden\n"
    "\n"
    "        for d in (self._windows, self._neg_until, self._refs, self._ref_try, self._last_poll):\n"
    "            for k in [k for k in d if old(k)]:\n"
    "                d.pop(k, None)\n"
    "        for k in [k for k, v in self._rest_books.items() if now - v.get(\"ts\", now) > keep_s]:\n"
    "            self._rest_books.pop(k, None)\n"
    "\n"
    "    async def _refresh_spot_rest(self):\n")
sub("bot/position_manager.py",
    "    def open_positions(self) -> List[Position]:\n"
    "        return [p for p in self.positions if p.status == \"open\"]\n",
    "    def open_positions(self) -> List[Position]:\n"
    "        if len(self.positions) > 200:     # geheugen: oude afgesloten posities vergeten (open blijven altijd)\n"
    "            done = [p for p in self.positions if p.status != \"open\"]\n"
    "            keep = {id(p) for p in done[-50:]}\n"
    "            self.positions = [p for p in self.positions if p.status == \"open\" or id(p) in keep]\n"
    "            if len(self.last_reason) > 500:\n"
    "                self.last_reason = dict(list(self.last_reason.items())[-200:])\n"
    "        return [p for p in self.positions if p.status == \"open\"]\n")

print("HFT-bot aangepast")
