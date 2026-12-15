#!/usr/bin/env python3
"""Paar kopen onder $1 (Polymarket + Kalshi, 15 min crypto) en vóór het einde weer verkopen: werkt dat?
Leest minutes.jsonl (s4_exit_collect.py). Per minuut: Kalshi JA bied/vraag (slot van de minuut) en Polymarket
middenprijs; Polymarket vraag/bied = midden ± H (aanname, twee varianten). Kosten: Polymarket rate x p(1-p),
Kalshi 0,07 x p(1-p), bij kopen én verkopen. Per ronde en per paar alleen de eerste kans.
"""
import json, statistics as st, sys
from collections import defaultdict

R = [json.loads(l) for l in open("minutes.jsonl")]
DEF_RATE = {"btc": 0.05}


def pm_fee(rate, p):
    return rate * p * (1 - p)


def k_fee(p):
    return 0.07 * p * (1 - p)


def series(r, H):
    """minuut -> dict met vraag/bied van beide paren"""
    s = r["s"]
    pm = {(t - s) // 60: p for t, p in r["pm"] if 0 <= t - s < 900}
    kk = {}
    for end, bid, ask in r["k"]:
        m = (end - s) // 60 - 1
        if 0 <= m < 15 and bid.get("close") is not None and ask.get("close") is not None:
            kk[m] = (bid["close"], ask["close"])
    rate = r["pm_rate"] if r.get("pm_rate") is not None else DEF_RATE.get(r["a"], 0.01)
    out = {}
    for m in range(15):
        if m not in pm or m not in kk:
            continue
        mid = pm[m]; kb, ka = kk[m]
        if not (0.02 < mid < 0.98) or not (0 < kb < ka < 1):
            continue
        up_a, up_b = min(0.99, mid + H), max(0.01, mid - H)
        dn_a, dn_b = 1 - up_b, 1 - up_a
        no_a, no_b = 1 - kb, 1 - ka
        out[m] = {
            "up_no": dict(cost=up_a + no_a + pm_fee(rate, up_a) + k_fee(no_a),
                          exit=up_b + no_b - pm_fee(rate, up_b) - k_fee(no_b), raw=up_a + no_a),
            "down_yes": dict(cost=dn_a + ka + pm_fee(rate, dn_a) + k_fee(ka),
                             exit=dn_b + kb - pm_fee(rate, dn_b) - k_fee(kb), raw=dn_a + ka),
        }
    return out


def payout(r, combo):
    if r["pm_up_won"] is None or r["k_res"] not in ("yes", "no"):
        return None
    if combo == "up_no":
        return (1 if r["pm_up_won"] else 0) + (1 if r["k_res"] == "no" else 0)
    return (0 if r["pm_up_won"] else 1) + (1 if r["k_res"] == "yes" else 0)


def run(H, entry_max, max_cost=0.985, target=0.0, last_exit=13):
    res = dict(n=0, exited=0, pnl_exit=[], fb_hold=[], fb_force=[], hold_all=[], dbl_loss=0, dbl_loss_after_exit_fail=0, minutes_to_exit=[])
    for r in R:
        ser = series(r, H)
        for combo in ("up_no", "down_yes"):
            ent = next((m for m in range(1, entry_max + 1) if m in ser and ser[m][combo]["cost"] <= max_cost), None)
            if ent is None:
                continue
            cost = ser[ent][combo]["cost"]
            pay = payout(r, combo)
            res["n"] += 1
            if pay is not None:
                res["hold_all"].append(pay - cost)
                if pay == 0:
                    res["dbl_loss"] += 1
            ex = next((m for m in range(ent + 1, last_exit + 1) if m in ser and ser[m][combo]["exit"] >= cost + target), None)
            if ex is not None:
                res["exited"] += 1; res["pnl_exit"].append(ser[ex][combo]["exit"] - cost); res["minutes_to_exit"].append(ex - ent)
                continue
            if pay is not None:
                res["fb_hold"].append(pay - cost)
                res["dbl_loss_after_exit_fail"] += pay == 0
            lm = max((m for m in ser if m <= last_exit), default=None)
            if lm is not None and lm > ent:
                res["fb_force"].append(ser[lm][combo]["exit"] - cost)
    return res


def fmt(x):
    return f"{sum(x):+8.2f} ({len(x)})" if x else "      -     "


print("rondes:", len(R))
for H in (0.005, 0.01):
    print(f"\n=== Polymarket halve spread {H*100:.1f}c — kopen als paar incl. kosten <= 98,5c; verkopen zodra opbrengst >= inkoop ===")
    print("laatste instapminuut | paren | verkocht % | winst bij verkopen | rest vasthouden | rest gedwongen verkopen op min 13 | ALLEEN vasthouden | dubbel verlies (alles / niet verkocht)")
    for M in (3, 5, 7, 8, 9, 10, 11, 12):
        x = run(H, M)
        if not x["n"]:
            continue
        print(f"  min {M:2d}  {x['n']:5d}  {100*x['exited']/x['n']:5.1f}%  {fmt(x['pnl_exit'])}  {fmt(x['fb_hold'])}  {fmt(x['fb_force'])}  {fmt(x['hold_all'])}  {x['dbl_loss']}/{x['dbl_loss_after_exit_fail']}")
    x = run(H, 10)
    if x["minutes_to_exit"]:
        print("  (min 10) mediaan minuten tot verkoop:", st.median(x["minutes_to_exit"]))
    for tgt in (0.005, 0.01):
        y = run(H, 10, target=tgt)
        print(f"  (min 10) met doelwinst {tgt*100:.1f}c/paar: verkocht {100*y['exited']/max(1,y['n']):.1f}%, winst verkopen {fmt(y['pnl_exit'])}, rest vasthouden {fmt(y['fb_hold'])}")
# per munt (H=0,005, instap tot min 10)
print("\nper munt (halve spread 0,5c, instap t/m min 10): paren, verkocht %, totaal (verkopen + rest vasthouden), alleen vasthouden")
by = defaultdict(list)
for r in R:
    by[r["a"]].append(r)
allR = R
for a, rs in sorted(by.items()):
    R = rs
    x = run(0.005, 10)
    if x["n"]:
        print(f"  {a:5} {x['n']:4d} {100*x['exited']/x['n']:5.1f}%  {sum(x['pnl_exit'])+sum(x['fb_hold']):+7.2f}  {sum(x['hold_all']):+7.2f}")
R = allR
