#!/usr/bin/env python3
"""Analyse strategie 4 (Polymarket <-> Kalshi 15 min): kunnen regels het 'andere prijsbron'-risico wegnemen?

Gegevens: alle rondes uit pm_xc15_rounds (Supabase, alleen-lezen) + Binance-koersen per seconde (openbaar).
Binance is een derde, onafhankelijke bron; we gebruiken hem alleen om AFSTANDEN tot de startprijs te meten
(binnen dezelfde bron: Binance-startprijs = gemiddelde van de minuut vóór de start, Binance-eindprijs = gemiddelde
van de laatste minuut, net zoals beide platforms met een 60-secondengemiddelde werken).

Regel 1 (instap): alleen kopen als de koers 'ver genoeg' van de startprijs staat, gegeven de resterende tijd
           (z = afstand / (beweeglijkheid x wortel(resterende seconden))).
Regel 2 (uitstap): staat de koers op T-60 s toch nog dicht bij de startprijs, dan het paar verkopen
           (kost: aanname van een paar cent per paar, getest met 3, 5 en 8 cent).
"""
import json, os, sys, time, math, statistics, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor

SB = "https://uunjggxjbrtmcfpxcxui.supabase.co/rest/v1"
KEY = os.environ["SB_ANON"]
SYM = {"btc": "BTCUSDT", "eth": "ETHUSDT", "sol": "SOLUSDT", "xrp": "XRPUSDT", "doge": "DOGEUSDT", "bnb": "BNBUSDT", "hype": "HYPEUSDT"}
CACHE = "/vercel/klines_cache.json"


def get(url, headers=None, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=headers or {"User-Agent": "analyse"})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except Exception as e:
            if i == tries - 1:
                raise
            time.sleep(1.5 * (i + 1))


def rounds():
    out, off = [], 0
    cols = "id,asset,start_ts,end_ts,status,pnl,mismatch,pm_winner,k_result,invested,pairs,fills,pm_open_price,k_target"
    while True:
        q = f"{SB}/pm_xc15_rounds?select={cols}&order=id&limit=1000&offset={off}"
        rows = get(q, {"apikey": KEY, "Authorization": f"Bearer {KEY}"})
        out += rows
        if len(rows) < 1000:
            return out
        off += 1000


def ts(s):
    from datetime import datetime
    return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())


try:
    KL = json.load(open(CACHE))
except Exception:
    KL = {}


def k1s(asset, t0, t1):
    """closes per seconde [t0, t1) als dict sec->prijs (Binance 1s-klines)."""
    key = f"{asset}:{t0}:{t1}"
    if key in KL:
        return {int(k): v for k, v in KL[key].items()}
    sym = SYM.get(asset)
    if not sym:
        return {}
    try:
        rows = get(f"https://data-api.binance.vision/api/v3/klines?symbol={sym}&interval=1s&startTime={t0*1000}&endTime={(t1-1)*1000}&limit=1000")
    except Exception:
        rows = []
    d = {int(r[0] // 1000): float(r[4]) for r in rows}
    KL[key] = d
    return d


def avg(d, a, b):
    v = [d[s] for s in range(a, b) if s in d]
    return statistics.fmean(v) if len(v) >= 40 else None


def main():
    R = rounds()
    print(f"rondes: {len(R)}  afgerekend (trades): {sum(r['status']=='settled' for r in R)}")
    comp = [r for r in R if r["pm_winner"] and r["k_result"]]
    # 1) per 15-min-grens de Binance-minuut ervoor ophalen (start- en eindprijs), plus de 2 min vóór het einde
    jobs = set()
    for r in comp:
        s, e = ts(r["start_ts"]), ts(r["end_ts"])
        jobs.add((r["asset"], s - 60, s))
        jobs.add((r["asset"], e - 180, e))
    trades = [r for r in R if r["status"] == "settled" and r["fills"]]
    for r in trades:
        s, e = ts(r["start_ts"]), ts(r["end_ts"])
        jobs.add((r["asset"], s, s + 900))  # hele venster voor instapmoment + beweeglijkheid
    jobs = sorted(jobs)
    print("koers-opvragingen:", len(jobs), file=sys.stderr)
    with ThreadPoolExecutor(8) as ex:
        list(ex.map(lambda j: k1s(*j), jobs))
    json.dump({k: v for k, v in KL.items()}, open(CACHE, "w"))

    # 2) hoe vaak zijn de platforms het oneens, naar afstand eindprijs <-> startprijs (Binance)
    rows = []
    for r in comp:
        s, e = ts(r["start_ts"]), ts(r["end_ts"])
        a = k1s(r["asset"], s - 60, s); b = k1s(r["asset"], e - 180, e)
        S, E = avg(a, s - 60, s), avg(b, e - 60, e)
        if not S or not E:
            continue
        rows.append((abs(E - S) / S * 100, bool(r["mismatch"]), r["asset"]))
    print(f"\n== Oneens naar afstand eindprijs-startprijs (Binance, {len(rows)} rondes met koersdata) ==")
    edges = [0.005, 0.01, 0.02, 0.03, 0.05, 0.1, 1e9]
    lo = 0
    for hi in edges:
        g = [m for d, m, _ in rows if lo <= d < hi]
        if g:
            print(f"  {lo:>6.3f}% – {('∞' if hi > 1e8 else f'{hi:.3f}%'):>7}: {len(g):5d} rondes, oneens {sum(g):3d} ({100*sum(g)/len(g):5.1f}%)")
        lo = hi
    mm = sorted(d for d, m, _ in rows if m)
    print("  afstanden bij 'oneens' (%):", [round(x, 4) for x in mm])

    # 3) trades: afstand bij instap + regels testen
    T = []
    for r in trades:
        s, e = ts(r["start_ts"]), ts(r["end_ts"])
        win = k1s(r["asset"], s, s + 900); pre = k1s(r["asset"], s - 60, s); end = k1s(r["asset"], e - 180, e)
        S = avg(pre, s - 60, s)
        t_in = min(int(ts(f["at"].replace("Z", "+00:00")) if isinstance(f["at"], str) else f["at"]) for f in r["fills"])
        px = next((win.get(t) for t in range(t_in, t_in - 10, -1) if win.get(t)), None)
        if not S or not px:
            continue
        rets = [math.log(win[t] / win[t - 1]) for t in range(s + 1, t_in) if t in win and t - 1 in win and win[t - 1] > 0]
        vol = statistics.pstdev(rets) if len(rets) > 30 else None
        left = max(1, e - t_in)
        dist = abs(px - S) / S
        z = dist / (vol * math.sqrt(left)) if vol else None
        p60 = next((end.get(t) for t in range(e - 60, e - 70, -1) if end.get(t)), None)
        d60 = abs(p60 - S) / S * 100 if p60 else None
        T.append(dict(id=r["id"], asset=r["asset"], pnl=float(r["pnl"] or 0), mm=bool(r["mismatch"]), pairs=float(r["pairs"] or 0),
                      inv=float(r["invested"] or 0), dist=dist * 100, left=left, z=z, d60=d60))
    print(f"\n== Trades met koersdata: {len(T)} van {len(trades)}; totaal {sum(t['pnl'] for t in T):+.2f} "
          f"(waarvan oneens: {sum(t['mm'] for t in T)} trades, {sum(t['pnl'] for t in T if t['mm']):+.2f}) ==")
    for t in sorted([t for t in T if t["mm"]], key=lambda x: x["pnl"]):
        print(f"  oneens: #{t['id']} {t['asset']} pnl {t['pnl']:+.2f}  instap-afstand {t['dist']:.4f}%  nog {t['left']}s  z={t['z'] and round(t['z'],2)}  afstand T-60 {t['d60'] and round(t['d60'],4)}%")

    def show(name, keep):
        k = [t for t in T if keep(t)]
        print(f"  {name:<44} {len(k):4d} trades  {sum(t['pnl'] for t in k):+8.2f}  oneens-trades {sum(t['mm'] for t in k)} ({sum(t['pnl'] for t in k if t['mm']):+.2f})")

    print("\n== Regel 1: alleen kopen als z (afstand t.o.v. verwachte beweging) groot genoeg is ==")
    show("geen regel (zoals het was)", lambda t: True)
    for Z in (0.25, 0.5, 0.75, 1.0, 1.5, 2.0):
        show(f"z >= {Z}", lambda t, Z=Z: t["z"] is not None and t["z"] >= Z)
    print("\n== Regel 1b: vaste minimale afstand bij instap ==")
    for D in (0.01, 0.02, 0.03, 0.05, 0.1):
        show(f"afstand >= {D}%", lambda t, D=D: t["dist"] >= D)

    print("\n== Regel 2: op T-60 s nog dicht bij de startprijs -> paar verkopen (kost per paar) ==")
    for D in (0.01, 0.02, 0.03, 0.05):
        for cost in (0.03, 0.05, 0.08):
            tot = n_exit = mm_left = 0
            for t in T:
                if t["d60"] is not None and t["d60"] < D:
                    n_exit += 1
                    tot += t["pairs"] * (1 - cost) - t["inv"]  # verkopen ipv afwachten
                else:
                    tot += t["pnl"]; mm_left += t["mm"]
            print(f"  dichterbij dan {D:.2f}%, kost {cost*100:.0f}¢/paar: {n_exit:3d} keer verkocht, totaal {tot:+8.2f}, oneens nog geraakt: {mm_left}")

    print("\n== Regel 1 + 2 samen (z >= 0.5, verkopen onder 0.02% op T-60, kost 5¢) ==")
    for Z in (0.5, 1.0):
        tot = n = n_exit = mm_left = 0
        for t in T:
            if t["z"] is None or t["z"] < Z:
                continue
            n += 1
            if t["d60"] is not None and t["d60"] < 0.02:
                n_exit += 1; tot += t["pairs"] * 0.95 - t["inv"]
            else:
                tot += t["pnl"]; mm_left += t["mm"]
        print(f"  z >= {Z}: {n} trades, {n_exit} verkocht, totaal {tot:+.2f}, oneens nog geraakt: {mm_left}")


if __name__ == "__main__":
    main()
