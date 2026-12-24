"""Kijkt alleen: hoeveel aandelen zijn er te koop op de momenten dat strategie 4 mag kopen, en hoe lang blijft zo'n kans staan?
Heeft geen sleutels van de wallets, kan niets kopen. Schrijft per kans een regel in diepte.jsonl."""
import asyncio, json, os, signal, sys, time
from pathlib import Path

from loguru import logger

OUT = Path(os.environ.get("DIEPTE_OUT", ".")); SUMS = (0.98, 0.985, 0.99, 1.0)


def room(pf, pm, f1, f2, top):
    """Aandelen (na kosten) die je kunt kopen zolang het laatste paar samen hoogstens `top` kost, en wat dat kost."""
    i = j = 0; n = cost = 0.0; a = [[p, s * (1 - f1(p) / p), p / (1 - f1(p) / p)] for p, s in pf if p > f1(p)]; b = [[p, s * (1 - f2(p) / p), p / (1 - f2(p) / p)] for p, s in pm if p > f2(p)]
    while i < len(a) and j < len(b) and a[i][2] + b[j][2] <= top + 1e-9:
        x = min(a[i][1], b[j][1]); n += x; cost += x * (a[i][2] + b[j][2]); a[i][1] -= x; b[j][1] -= x
        if a[i][1] <= 1e-9: i += 1
        if b[j][1] <= 1e-9: j += 1
    return round(n, 1), round(cost, 2)


async def main():
    import nieuw as N
    from bot.models import Side
    from bot.pfvenue import PfUpDownFeed
    from bot.updown import UpDownFeed
    from config import Config
    logger.remove(); logger.add(str(OUT / "diepte.log"), level="WARNING", rotation="2 MB", retention=1)
    N.OUT = OUT; cfg = Config(fast_journal=False); feed = PfUpDownFeed(cfg); poly = N.polymarket_feed(UpDownFeed)(cfg.model_copy(update={"fast_assets": "BTC,ETH,BNB"})); http = N.Http(cfg.predict_api_key)
    s = N.PairStrategy(N.Account("diepte", "", "", OUT), http, None, None, None); quit_ = asyncio.Event(); live = {}; fh = open(OUT / "diepte.jsonl", "a", buffering=1)
    for k in (signal.SIGINT, signal.SIGTERM): asyncio.get_running_loop().add_signal_handler(k, quit_.set)

    async def learn():
        while True:
            try: await s.learn()
            except Exception as x: logger.warning(f"learn {type(x).__name__}")
            await asyncio.sleep(300 if len(s.base) == 3 else 20)
    t = asyncio.create_task(learn())
    while not quit_.is_set():
        await feed.wait_update(0.25); now = time.time(); q = {m.slug: m for m in await poly.snapshot()}; seen = set()
        for m in await feed.snapshot():
            if not feed._poly.up_is_yes.get(str(m.id), True): continue
            slug = m.slug.removeprefix("pf-"); p = q.get(slug); left = m.start_ts + m.window_s - now
            if p is None or left < 60 or now - m.start_ts < 5: continue
            g = s.gap(m, p, now)
            if g is None: continue
            up = g > 0; o = feed.orderbook(m, Side.YES if up else Side.NO); tok = p.token_id_no if up else p.token_id_yes; h = poly._poly
            if not o or not o["asks"] or not (h and h.healthy) or not h.asks.get(tok): continue
            pm = sorted((k, v) for k, v in h.asks[tok].items() if v > 0)
            pf = sorted((float(k), float(v)) for k, v in o["asks"]); 
            if not pm or not pf or not .02 < pf[0][0] < .98 or not .02 < pm[0][0] < .98: continue
            r = [room(pf, pm, N.fee, N.fee_pm, x) for x in SUMS]
            if r[0][0] < 5: continue
            seen.add(slug); e = live.get(slug)
            if e is None: live[slug] = {"t": now, "slug": slug, "gap": round(g, 2), "left": round(left), "p": [pf[0][0], pm[0][0]], "first": r, "best": r, "last": now, "k": 1}
            else: e["last"] = now; e["k"] += 1; e["best"] = [max(a, b) for a, b in zip(e["best"], r)]
        for k in [k for k, e in live.items() if k not in seen and now - e["last"] > 1.0]:
            e = live.pop(k); e["duur"] = round(e.pop("last") - e["t"], 2); e["t"] = round(e["t"], 1); fh.write(json.dumps(e) + "\n")
        await asyncio.sleep(0.05)
    t.cancel(); await feed.close(); await poly.close()
    if http.s: await http.s.close()


if __name__ == "__main__": asyncio.run(main())
