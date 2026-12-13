#!/usr/bin/env python3
"""Maakt de papiermodus van de Benj4minCup TWAP End-Cycle Sniper realistisch (alleen paper_exchange.py).

Origineel: een papier-aankoop wordt altijd geboekt tegen de limietprijs (0,99) en zonder kosten.
Na deze aanpassing:
  * KOPEN gebeurt tegen de echte beste verkoopprijs op dat moment + PAPER_SLIP (standaard 1¢ voor vertraging),
    nooit boven de limietprijs; zonder bekende verkoopprijs wordt er niets gekocht.
  * VERKOPEN die direct kunnen (bod >= limiet) gaan tegen het echte beste bod − PAPER_SLIP.
  * Kosten zoals Polymarket ze rekent voor deze markten: aandelen × tarief × p × (1 − p)  (PAPER_FEE_RATE).
  * Elke papier-vulling wordt weggeschreven naar PAPER_FILLS_JSONL, zodat de statuspagina winst/verlies
    per markt kan uitrekenen met de echte uitslag.
Gebruik: python3 patch_paper.py <pad naar paper_exchange.py>
"""
import sys, re
p = sys.argv[1]
s = open(p).read()
if "PAPER_FEE_RATE" in s:
    print("al aangepast"); sys.exit(0)

def rep(a, b, n=1):
    global s
    assert s.count(a) == n, f"patroon {n}x verwacht, {s.count(a)}x gevonden: {a[:70]!r}"
    s = s.replace(a, b)

rep("import random\n", "import json\nimport os\nimport random\n")
rep('''def _fee_on_notional(notional: float, fee_bps: float) -> float:''',
'''PAPER_FEE_RATE = float(os.environ.get("PAPER_FEE_RATE", "0.072"))
PAPER_SLIP = float(os.environ.get("PAPER_SLIP", "0.01"))
PAPER_FILLS_JSONL = os.environ.get("PAPER_FILLS_JSONL", "")


def _pm_fee(shares: float, price: float) -> float:
    """Polymarket-takerkosten: aandelen x tarief x p x (1 - p)."""
    p = min(max(float(price), 0.0), 1.0)
    return round(float(shares) * PAPER_FEE_RATE * p * (1.0 - p), 6)


def _log_fill(rec: dict) -> None:
    if not PAPER_FILLS_JSONL:
        return
    try:
        with open(PAPER_FILLS_JSONL, "a") as f:
            f.write(json.dumps(rec) + "\\n")
    except Exception:
        pass


def _fee_on_notional(notional: float, fee_bps: float) -> float:''')

# 1) uitvoerprijs bepalen bij het plaatsen (echte beste prijs, niet de limiet)
rep('''        ot = str(order_type or "GTC").upper()
        ticks_until_settle: int | None = None
        delay_s = 0.0
        if u == "SELL" and ot in ("GTC", "GTD"):''',
'''        ot = str(order_type or "GTC").upper()
        # realistische uitvoerprijs (aanpassing papiertest)
        if u == "BUY":
            if book_ask is None or float(book_ask) <= 0 or float(book_ask) > float(price) + 1e-9:
                return False, None
            price = round(min(float(price), float(book_ask) + PAPER_SLIP), 4)
        marketable_sell = u == "SELL" and book_bid is not None and float(book_bid) > 0 and float(book_bid) + 1e-9 >= float(price)
        if marketable_sell:
            price = round(max(0.001, min(float(book_bid), max(float(price), float(book_bid) - PAPER_SLIP))), 4)
        ticks_until_settle: int | None = None
        delay_s = 0.0
        if u == "SELL" and ot in ("GTC", "GTD") and not marketable_sell:''')
rep('''                est_cost = float(price) * fill_shares
                est_cost += _fee_on_notional(est_cost, self.fee_bps)''',
'''                est_cost = float(price) * fill_shares
                est_cost += _pm_fee(fill_shares, float(price))''')
# 2) kosten bij afrekenen
rep('''        notional = px * shares
        fee = _fee_on_notional(notional, self.fee_bps)''',
'''        notional = px * shares
        fee = _pm_fee(shares, px)''')
rep('''        gross = px * shares
        fee_s = _fee_on_notional(gross, self.fee_bps)''',
'''        gross = px * shares
        fee_s = _pm_fee(shares, px)''')
# 3) elke vulling wegschrijven
rep('''            self.fills.append(fill)
            return fill''',
'''            self.fills.append(fill)
            _log_fill({"t": now.timestamp(), "token": tid, "side": "BUY", "label": side_label, "px": px, "sh": shares, "fee": round(fee, 6), "cost": round(cost, 6)})
            return fill''')
open(p, "w").write(s)
# verkoop-vulling ook loggen (staat verderop, na 'self.usdc_cash += net')
s = open(p).read()
m = re.search(r"\n(\s+)self\.fills\.append\(fill\)\n\s+return fill\n", s[s.index("self.usdc_cash += net"):])
assert m, "verkoop-vulling niet gevonden"
i = s.index("self.usdc_cash += net") + m.start()
ind = m.group(1)
ins = (f"\n{ind}self.fills.append(fill)\n{ind}_log_fill({{\"t\": now.timestamp(), \"token\": tid, \"side\": \"SELL\", \"label\": side_label, "
       f"\"px\": px, \"sh\": shares, \"fee\": round(fee_s, 6), \"proceeds\": round(net, 6)}})\n{ind}return fill\n")
s = s[:i] + ins + s[i + len(m.group(0)):]
open(p, "w").write(s)
print("papiermodus realistisch gemaakt")
