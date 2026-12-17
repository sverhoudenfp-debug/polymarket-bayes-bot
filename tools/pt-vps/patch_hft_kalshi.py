#!/usr/bin/env python3
"""Maakt van een KOPIE van Bot 2 (al aangepast met patch_hft.py) Bot 4: dezelfde strategie op Kalshi.

Gebruik: python3 patch_hft_kalshi.py <map-van-de-kopie> <pad-naar-kalshivenue.py>
Verandert alleen de marktlaag (zie kalshivenue.py). Strategie en kansmodel blijven exact gelijk aan Bot 2.
"""
import shutil
import sys
from pathlib import Path

root, venue = Path(sys.argv[1]), Path(sys.argv[2])
shutil.copy(venue, root / "bot" / "kalshivenue.py")
p = root / "main.py"
s = p.read_text(encoding="utf-8")
new = "from bot.kalshivenue import KalshiUpDownFeed as UpDownFeed\n"
if new not in s:
    old = "from bot.updown import UpDownFeed\n"
    if old not in s:
        sys.exit("STOP: verwachte tekst niet gevonden in main.py")
    p.write_text(s.replace(old, new, 1), encoding="utf-8")
print("Bot 4 (Kalshi) aangepast")
