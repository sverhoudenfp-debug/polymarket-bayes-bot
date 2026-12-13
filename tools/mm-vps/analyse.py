import json, glob, collections, sys
def load(v):
    W = {}; F = []
    for f in sorted(glob.glob(f'/vercel/d/{v}/*/windows.jsonl')):
        for l in open(f):
            try: r = json.loads(l)
            except: continue
            W[r['win']] = r
    for f in sorted(glob.glob(f'/vercel/d/{v}/*/fills.jsonl')):
        for l in open(f):
            try: F.append(json.loads(l))
            except: pass
    return W, F
def b(x, edges):
    for e in edges:
        if x < e: return f'<{e}'
    return f'>={edges[-1]}'
for v in ('a', 'b'):
    W, F = load(v)
    print(f'\n######## versie {v}: {len(W)} markten, {len(F)} vullingen, som pnl windows {sum(w["pnl"] for w in W.values()):.2f}')
    rows = []
    for f in F:
        w = W.get(f['win'])
        if not w or w.get('up') is None: continue
        won = (f['side'] == 'UP') == bool(w['up'])
        pnl = f['sh'] * ((100 if won else 0) - f['px']) / 100
        rows.append((f, pnl, won))
    print('vullingen met uitslag', len(rows), 'som fill-pnl', round(sum(p for _, p, _ in rows), 2))
    def table(name, key):
        g = collections.defaultdict(lambda: [0, 0.0, 0.0, 0])
        for f, p, won in rows:
            k = key(f)
            g[k][0] += 1; g[k][1] += p; g[k][2] += f['sh'] * f['px'] / 100; g[k][3] += won
        print(f'-- {name}: n  pnl$  pnl/100$ingezet  winst%')
        for k in sorted(g, key=lambda x: str(x)):
            n, p, c, wn = g[k]
            print(f'   {k!s:>10} {n:6d} {p:9.2f} {100*p/c if c else 0:7.2f} {100*wn/n:5.1f}')
    table('seconde in markt', lambda f: b(f['sec'], [150, 180, 210, 240, 270, 285]))
    table('prijs (¢)', lambda f: b(f['px'], [10, 20, 30, 40, 50, 60, 70, 80, 90]))
    table('fair - prijs (¢)', lambda f: b((f['fair'] or f['px']) - f['px'], [0, 1, 2, 3, 5, 8]))
    table('bs - mid (richting kant)', lambda f: b(((f['bs'] or 0) - (f['mid'] or 0)), [-10, -5, -2, 0, 2, 5, 10]))
    table('voorraad na vulling |net|', lambda f: b(abs(f.get('net', 0)), [5, 10, 15, 20, 30]))
    # tijd sinds vorige vulling zelfde markt (snelle opeenvolgende vullingen = eenrichtingsverkeer)
    last = {}; gap = []
    for f, p, won in rows:
        k = f['win']; g_ = f['t'] - last.get(k, -1e18); last[k] = f['t']; gap.append((f, p, won, g_ / 1000))
    g2 = collections.defaultdict(lambda: [0, 0.0])
    for f, p, won, s in gap:
        k = b(s, [1, 3, 10, 30]); g2[k][0] += 1; g2[k][1] += p
    print('-- seconden sinds vorige vulling (zelfde markt):', {k: (n, round(p, 2)) for k, (n, p) in sorted(g2.items())})
    # markt-niveau: paren vs scheefheid
    pair = imb = 0.0
    for w in W.values():
        if w.get('up') is None: continue
        qu, qd = w.get('qu', 0), w.get('qd', 0)
        imb_sh = qu - qd
    # per markt: pnl naar eind-scheefheid
    g3 = collections.defaultdict(lambda: [0, 0.0])
    for w in W.values():
        sk = 'UP-zwaar' if (w.get('qu', 0) - w.get('qd', 0)) > 0.5 else 'DOWN-zwaar' if (w.get('qd', 0) - w.get('qu', 0)) > 0.5 else 'gelijk'
        heavy_won = (sk == 'UP-zwaar' and w['up']) or (sk == 'DOWN-zwaar' and not w['up'])
        k = sk if sk == 'gelijk' else ('zware kant won' if heavy_won else 'zware kant verloor')
        g3[k][0] += 1; g3[k][1] += w['pnl']
    print('-- markt-uitslag naar scheefheid aan het eind:', {k: (n, round(p, 2)) for k, (n, p) in g3.items()})
    # wat als de bot alleen de favoriet (prijs >= X) had gekocht
    for X in (50, 60, 65, 70, 75, 80):
        sel = [(f, p) for f, p, _ in rows if f['px'] >= X]
        wins = collections.defaultdict(float)
        for f, p in sel: wins[f['win']] += p
        nw = len(wins); tot = sum(wins.values())
        pos = sum(1 for x in wins.values() if x > 0)
        print(f'-- alleen kopen vanaf {X}¢: {len(sel)} vullingen in {nw} markten, totaal {tot:+.2f} (per markt {tot/max(nw,1):+.3f}, winstmarkten {pos}/{nw})')
    # zelfde per dag (stabiliteit)
    days = collections.defaultdict(float)
    for f, p, _ in rows:
        if f['px'] >= 70: days[int(f['win']) // 86400] += p
    print('-- vanaf 70¢ per dag:', {k: round(v, 2) for k, v in sorted(days.items())})
