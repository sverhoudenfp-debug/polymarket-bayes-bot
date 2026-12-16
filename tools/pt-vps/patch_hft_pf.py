#!/usr/bin/env python3
"""Maakt van een KOPIE van Bot 2 (al aangepast met patch_hft.py) Bot 3: dezelfde strategie op predict.fun.

Gebruik: python3 patch_hft_pf.py <map-van-de-kopie> <pad-naar-pfvenue.py>
Verandert alleen de marktlaag (zie pfvenue.py). analyzer, risk_manager, executor en position_manager blijven gelijk.
Herhaalbaar: twee keer draaien geeft hetzelfde resultaat.
"""
import shutil
import sys
from pathlib import Path

root, venue = Path(sys.argv[1]), Path(sys.argv[2])


def sub(path, old, new):
    p = root / path
    s = p.read_text(encoding="utf-8")
    if new in s:
        return
    if old not in s:
        sys.exit(f"STOP: verwachte tekst niet gevonden in {path}")
    p.write_text(s.replace(old, new, 1), encoding="utf-8")


# 1. marktlaag
shutil.copy(venue, root / "bot" / "pfvenue.py")

# 2. kosten: predict.fun-formule voor predict.fun-markten
sub("bot/updown.py",
    "FEE_RATES: Dict[str, float] = {}     # markt-id -> tarief uit Polymarkets feeSchedule\n",
    "FEE_RATES: Dict[str, float] = {}     # markt-id -> tarief uit Polymarkets feeSchedule\n"
    "PF_FEE_BPS: Dict[str, float] = {}    # predict.fun markt-id -> feeRateBps\n")
sub("bot/updown.py",
    "def taker_fee_per_share(price: float, market=None) -> float:\n"
    "    rate = FEE_RATES.get(str(getattr(market, \"id\", \"\")), 0.05)\n",
    "def taker_fee_per_share(price: float, market=None) -> float:\n"
    "    mid = str(getattr(market, \"id\", \"\"))\n"
    "    if mid in PF_FEE_BPS:      # predict.fun: bps / 10000 x min(p, 1 - p)\n"
    "        return PF_FEE_BPS[mid] / 10000.0 * min(price, 1.0 - price)\n"
    "    rate = FEE_RATES.get(mid, 0.05)\n")

# 3. main.py gebruikt de predict.fun-marktlaag
sub("main.py", "from bot.updown import UpDownFeed\n", "from bot.pfvenue import PfUpDownFeed as UpDownFeed\n")
print("Bot 3 (predict.fun) aangepast")
