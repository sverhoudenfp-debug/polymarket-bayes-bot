#!/usr/bin/env python3
"""Kan het bronverschil (Kalshi - Polymarket) vooraf voorspellen welke combinatie het risico draagt?"""
import json, statistics as st
from collections import defaultdict
R = [json.loads(l) for l in open("rounds.jsonl")]
R = [r for r in R if None not in (r["pm_s"], r["pm_f"], r["k_s"], r["k_f"], r["pm_up"]) and r["k_res"] in ("yes", "no")]
by = defaultdict(list)
for r in R:
    for k in ("pm_s", "pm_f", "k_s", "k_f"):
        r[k] = float(r[k])
    r["mis"] = r["pm_up"] != (r["k_res"] == "yes")
    r["bs"] = (r["k_s"] - r["pm_s"]) / r["pm_s"] * 100
    r["bf"] = (r["k_f"] - r["pm_f"]) / r["pm_s"] * 100
    r["db"] = r["bf"] - r["bs"]
    r["dist"] = abs(r["pm_f"] - r["pm_s"]) / r["pm_s"] * 100
    r["lose"] = "up_no" if (not r["pm_up"] and r["k_res"] == "yes") else ("down_yes" if (r["pm_up"] and r["k_res"] == "no") else None)
    r["win2"] = "up_no" if (r["pm_up"] and r["k_res"] == "no") else ("down_yes" if (not r["pm_up"] and r["k_res"] == "yes") else None)
    by[r["a"]].append(r)
print("rondes:", len(R))
print("\nper munt: rondes | oneens | % | |db| mediaan p90 (%) | gem. bronverschil (%)")
for a, rs in sorted(by.items()):
    d = sorted(abs(r["db"]) for r in rs)
    print(f"  {a:5} {len(rs):4} {sum(r['mis'] for r in rs):3} {100*sum(r['mis'] for r in rs)/len(rs):5.2f}%  {st.median(d):.4f} {d[int(.9*len(d))]:.4f}   {st.fmean(r['bs'] for r in rs):+.4f}")
for N in (4, 8, 16, 32):
    safe_l = risky_l = safe_w = risky_w = hit = tot = 0
    for a, rs in by.items():
        rs.sort(key=lambda r: r["s"])
        for i, r in enumerate(rs):
            prev = [x["bs"] for x in rs[max(0, i - N):i]]
            if len(prev) < N:
                continue
            pred = st.fmean(prev) - r["bs"]       # verwachte verandering (terugkeer naar gemiddelde)
            safe = "up_no" if pred < 0 else "down_yes"   # up_no verliest dubbel als db > 0
            tot += 1; hit += (pred > 0) == (r["db"] > 0)
            if r["lose"]: safe_l += r["lose"] == safe; risky_l += r["lose"] != safe
            if r["win2"]: safe_w += r["win2"] == safe; risky_w += r["win2"] != safe
    print(f"\nN={N}: richting db goed voorspeld {100*hit/tot:.1f}% | veilige kant: {safe_l} dubbel verlies / {safe_w} dubbele winst | riskante kant: {risky_l} / {risky_w}")
# afstand-filter: hoe vaak eindigt de koers dichtbij de startprijs?
print("\noneens-rondes naar eind-afstand:")
for lo, hi in ((0, .005), (.005, .01), (.01, .02), (.02, .03), (.03, 1)):
    rs = [r for r in R if lo <= r["dist"] < hi]
    print(f"  {lo:.3f}-{hi:.3f}%: {len(rs):4} rondes, {sum(r['mis'] for r in rs):3} oneens")
