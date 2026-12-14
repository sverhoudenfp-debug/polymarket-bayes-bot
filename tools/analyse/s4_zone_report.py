#!/usr/bin/env python3
"""Rapport over rounds.jsonl: waar ontstaan de 'oneens'-rondes en welke regel had ze vooraf kunnen vermijden?"""
import json, statistics as st
from collections import defaultdict
R = [json.loads(l) for l in open("rounds.jsonl")]
R = [r for r in R if None not in (r["pm_s"], r["pm_f"], r["k_s"], r["k_f"], r["pm_up"]) and r["k_res"] in ("yes", "no")]
for r in R:
    for k in ("pm_s", "pm_f", "k_s", "k_f"):
        r[k] = float(r[k])
print("rondes compleet:", len(R))
for r in R:
    r["mis"] = r["pm_up"] != (r["k_res"] == "yes")
    r["zone"] = (r["pm_s"] - r["k_s"]) / r["pm_s"] * 100          # PM-start boven Kalshi-start, in %
    r["db"] = ((r["k_f"] - r["pm_f"]) - (r["k_s"] - r["pm_s"])) / r["pm_s"] * 100   # verandering bronverschil
    r["dist"] = abs(r["pm_f"] - r["pm_s"]) / r["pm_s"] * 100
    # welke combinatie verloor dubbel?  up+no verliest als PM down & K yes; down+yes als PM up & K no
    r["lose"] = "up_no" if (not r["pm_up"] and r["k_res"] == "yes") else ("down_yes" if (r["pm_up"] and r["k_res"] == "no") else None)
by = defaultdict(list)
for r in R: by[r["a"]].append(r)
print("\nper munt: rondes, oneens, %, mediaan|bronverschil-verandering| (%), p90")
for a, rs in sorted(by.items()):
    d = sorted(abs(r["db"]) for r in rs)
    print(f"  {a:5} {len(rs):4} {sum(r['mis'] for r in rs):3} {100*sum(r['mis'] for r in rs)/len(rs):5.2f}%  {st.median(d):.4f}  {d[int(.9*len(d))]:.4f}")
print("\nalle oneens-rondes:")
for r in R:
    if r["mis"]:
        print(f"  {r['a']:5} {r['s']}  zone {r['zone']:+.4f}%  db {r['db']:+.4f}%  eind-afstand {r['dist']:.4f}%  dubbel verlies voor {r['lose']}")
# 1. voorspelt het startverschil (zone) de kant van het dubbele verlies?
print("\nzone-teken vs kant van dubbel verlies:")
c = defaultdict(int)
for r in R:
    if r["mis"]:
        c[(r["zone"] > 0, r["lose"])] += 1
print(" ", dict(c))
# 2. regel: alleen de combinatie waarbij het startverschil gunstig is (dubbele winst mogelijk) -> verlies-kans
print("\nals we ALTIJD de gunstige kant kiezen (up+no als PM-start <= Kalshi-start, anders down+yes):")
lose = sum(1 for r in R if r["lose"] == ("up_no" if r["zone"] <= 0 else "down_yes"))
win2 = sum(1 for r in R if r["mis"] and r["lose"] != ("up_no" if r["zone"] <= 0 else "down_yes"))
print(f"  dubbel verlies {lose} / dubbele winst {win2} van {len(R)} rondes")
print("als we ALTIJD de ongunstige kant kiezen:")
lose = sum(1 for r in R if r["lose"] == ("down_yes" if r["zone"] <= 0 else "up_no"))
print(f"  dubbel verlies {lose}")
# 3. correlatie zone en db (keert het bronverschil terug?)
z = [r["zone"] for r in R]; d = [r["db"] for r in R]
mz, md = st.fmean(z), st.fmean(d)
cov = sum((a - mz) * (b - md) for a, b in zip(z, d)) / len(z)
print(f"\ncorrelatie zone ~ db: {cov / (st.pstdev(z) * st.pstdev(d)):+.3f}")
