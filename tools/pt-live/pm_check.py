#!/usr/bin/env python3
"""Controle van het Polymarket-deel. Plaatst NOOIT een order.

  python pm_check.py --proef
      Zonder account: haalt de echte rondes van nu op en maakt met een weggooisleutel orders die niet worden verstuurd.
  python pm_check.py --sleutel /pad/naar/bestand --wallet 0x...
      Met account, alleen lezen: land, saldo, toestemmingen en open orders. De sleutel blijft in het bestand en wordt niet getoond.
"""
import argparse
import asyncio
import json
import sys
import tempfile
import time
from decimal import Decimal as D
from pathlib import Path

import httpx
from loguru import logger

import pm_live as P


async def rounds():
    now = time.time(); out = []
    async with httpx.AsyncClient(timeout=15, headers={"user-agent": "Mozilla/5.0"}) as h:
        for a in ("btc", "eth", "bnb"):
            for name, sec in (("5m", 300), ("15m", 900)):
                r = await h.get("https://gamma-api.polymarket.com/events", params={"slug": f"{a}-updown-{name}-{int(now // sec * sec)}"}); e = r.json()
                if e: m = e[0]["markets"][0]; out.append((e[0]["slug"], m, json.loads(m["clobTokenIds"])))
    return out


async def offline():
    """Software met een weggooisleutel en verzonnen inloggegevens; maakt zelf geen verbinding en kan dus geen order plaatsen."""
    from eth_account import Account
    from polymarket import PRODUCTION, AsyncSecureClient
    from polymarket._internal.environment import PRODUCTION_CONFIG
    from polymarket._internal.wallet import derive_beacon_deposit_wallet_address
    from polymarket.models.clob import ApiKeyCreds
    k = Account.create(); w = derive_beacon_deposit_wallet_address(k.address, PRODUCTION_CONFIG.wallet_derivation)
    c = AsyncSecureClient._construct_for_wallet(signer=k, wallet=w, wallet_type="DEPOSIT_WALLET", signer_type="OWNER", environment=PRODUCTION, config=PRODUCTION_CONFIG,
                                                credentials=ApiKeyCreds.model_validate({"apiKey": "geen", "secret": "Z2Vlbg==", "passphrase": "geen"}), api_key=None, logger=None, on_rate_limit_update=None)
    x = P.Sdk(c)
    async def nee(*_): raise RuntimeError("proef: orders versturen staat uit")
    x.post = nee
    return x


async def proef():
    good = True
    def line(ok, t):
        nonlocal good; good &= bool(ok); print("  OK " if ok else "  NEE", t)
    async with httpx.AsyncClient(timeout=10) as h: g = P.geo_verdict((await h.get(P.GEO_URL)).json())
    print("Landcontrole:", "mag" if g[0] else "mag niet", "-", g[1])
    x = await offline()
    try:
        for slug, m, toks in await rounds():
            t0 = time.perf_counter(); meta = await x.meta(toks[0]); ms = (time.perf_counter() - t0) * 1000
            want = D(str((m.get("feeSchedule") or {}).get("rate", 0))) if m.get("feesEnabled", True) else D(0)
            line(meta.fee_info.rate == want and meta.fee_info.exponent == 1 and D(str(m["orderPriceMinTickSize"])) >= meta.tick_size and float(m.get("orderMinSize") or 5) <= 5, f"{slug}: kosten {meta.fee_info.rate}, prijsstap {meta.tick_size}, kleinste order {m.get('orderMinSize')} ({ms:.0f} ms)")
            for tk in toks:
                b = await x.c.get_order_book(token_id=tk); asks = sorted(D(str(a.price)) for a in b.asks)
                if not asks or not D("0.05") < asks[0] < D("0.9"): continue
                lim = asks[0] + meta.tick_size; amt = P.PolyLive.amount_for(type("L", (), {"l": P.Limits()}), D(5), asks[0], lim)
                t0 = time.perf_counter(); o = await x.sign(tk, "BUY", amt, lim, "FOK"); oid = await x.order_id(o); ms = (time.perf_counter() - t0) * 1000
                eff = D(o.maker_amount) / D(o.taker_amount)
                line(o.taker_amount >= 5 * P.E6 - 1000 and eff < lim + D("0.0001") and len(oid) == 66 and o.order_type == "FOK", f"   order gemaakt, niet verstuurd: ${amt} voor hoogstens {lim} per aandeel ({ms:.0f} ms)")
    finally: await x.close()
    return good


async def account(a):
    x = await P.Sdk.connect(P.read_key(a.sleutel), a.wallet)
    try:
        with tempfile.TemporaryDirectory() as t:
            b = P.PolyLive(x, Path(a.db) if a.db else Path(t) / "o.db", a.stop)
            print(f"Soort account: {x.c.wallet_type}, sleutel: {x.c._ctx.signer_type}")
            for ok, txt in await b.start(): print("  OK " if ok else "  NEE", txt)
            b.s.db.close(); return b.ready
    finally: await x.close()


if __name__ == "__main__":
    p = argparse.ArgumentParser(); p.add_argument("--proef", action="store_true"); p.add_argument("--sleutel"); p.add_argument("--wallet"); p.add_argument("--db"); p.add_argument("--stop", default="STOP")
    a = p.parse_args(); logger.remove(); logger.add(sys.stderr, level="WARNING")
    if not a.proef and not (a.sleutel and a.wallet): p.error("kies --proef, of geef --sleutel en --wallet")
    sys.exit(0 if asyncio.run(proef() if a.proef else account(a)) else 1)
