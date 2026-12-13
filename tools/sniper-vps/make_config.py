#!/usr/bin/env python3
"""Maakt een papier-configuratie voor de sniper uit config/default.yaml.
Gebruik: make_config.py <default.yaml> <uit.yaml> <variant: buy1|buy3>
Altijd papier; geen sleutels; de ingebakken Chainlink-/Alchemy-gegevens van de maker worden leeggemaakt (niet van ons)."""
import sys, yaml
src, dst, variant = sys.argv[1], sys.argv[2], sys.argv[3]
c = yaml.safe_load(open(src))
b = c["bot"]
b.update(dry_run=True, paper_trading=True, paper_starting_usdc=1000, log_file="logs/polybot5m.log", log_append=True)
c["execution"]["rpc_url"] = "https://polygon-rpc.com"
cl = c.get("price_feed", {}).get("chainlink", {})
for k in ("streams_user_id", "streams_secret", "candlestick_api_key"):
    if k in cl: cl[k] = ""
c["price_feed"]["spot_provider"] = "polymarket_rtds"
lm = c["liquidity_maker"]
for k in ("split_enabled", "merge_enabled", "redeem_enabled", "redeem_async_enabled", "buy1_presign_enabled"):
    lm[k] = False
if variant == "buy1":
    lm.update(buy1_enabled=True, buy3_enabled=False, buy1_size_shares=10.0)
elif variant == "buy3":
    lm.update(buy1_enabled=False, buy3_enabled=True, buy3_size_shares=10.0)
else:
    raise SystemExit("onbekende variant")
yaml.safe_dump(c, open(dst, "w"), sort_keys=False, allow_unicode=True)
print("config", variant, "->", dst)
