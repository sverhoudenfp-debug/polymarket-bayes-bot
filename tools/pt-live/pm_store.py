"""Logboek van Polymarket-orders. Los van pm_live, zodat de generale repetitie het ook zonder de Polymarket-software kan gebruiken."""
import sqlite3
import time
from dataclasses import dataclass
from decimal import Decimal as D

NEW, SENT, UNKNOWN, FILLED, EMPTY = "NEW", "SENT", "UNKNOWN", "FILLED", "EMPTY"
E6 = D(1_000_000)
CENT = D("0.01")


class PmError(Exception): """Order niet verstuurd; er is zeker niets gekocht of verkocht."""


@dataclass(frozen=True)
class Fill:
    ok: bool                                                          # True = er is iets gekocht/verkocht
    shares: D = D(0)
    usd: D = D(0)                                                     # zonder kosten
    fee: D = D(0)
    why: str = ""
    row: int = 0
    unsure: bool = False                                              # True = nog niet zeker; eerst uitzoeken

    @property
    def price(self): return self.usd / self.shares if self.shares else D(0)


class Store:
    """Logboek van alle orders. Wordt op schijf gezet voordat een order de deur uit gaat."""

    def __init__(self, path):
        self.db = sqlite3.connect(str(path)); self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL"); self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
        CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY, t REAL, tag TEXT, token TEXT, side TEXT, kind TEXT, qty TEXT, lim TEXT, oid TEXT UNIQUE,
          state TEXT, shares TEXT DEFAULT '0', usd TEXT DEFAULT '0', fee TEXT DEFAULT '0', trades TEXT DEFAULT '[]', settled TEXT DEFAULT '', why TEXT DEFAULT '', held TEXT DEFAULT '0');
        CREATE TABLE IF NOT EXISTS done(token TEXT PRIMARY KEY, t REAL, payout TEXT, shares TEXT);""")
        self.db.commit()

    def add(self, **k):
        c = self.db.execute(f"INSERT INTO orders({','.join(k)}) VALUES({','.join('?' * len(k))})", [str(v) if isinstance(v, D) else v for v in k.values()])
        self.db.commit(); return c.lastrowid

    def set(self, i, **k):
        self.db.execute(f"UPDATE orders SET {','.join(x + '=?' for x in k)} WHERE id=?", [str(v) if isinstance(v, D) else v for v in k.values()] + [i]); self.db.commit()

    def row(self, i): return self.db.execute("SELECT * FROM orders WHERE id=?", (i,)).fetchone()
    def loose(self): return self.db.execute("SELECT * FROM orders WHERE state IN (?,?,?) ORDER BY id", (NEW, SENT, UNKNOWN)).fetchall()
    def unsettled(self): return self.db.execute("SELECT * FROM orders WHERE state=? AND settled='' ORDER BY id", (FILLED,)).fetchall()

    def positions(self):
        """{token: (aandelen, wat ze gekostten inclusief kosten)}, zonder afgeronde markten."""
        out = {}
        for r in self.db.execute("SELECT * FROM orders WHERE state=? AND token NOT IN (SELECT token FROM done) ORDER BY id", (FILLED,)):
            n, c = out.get(r["token"], (D(0), D(0))); s = D(r["shares"])
            if r["side"] == "BUY": n, c = n + s, c + D(r["usd"]) + D(r["fee"])
            elif n > 0: c -= c * min(s, n) / n; n = max(D(0), n - s)
            out[r["token"]] = (n, c)
        return {k: v for k, v in out.items() if v[0] > 0}

    def by_tag(self, tag):
        """(aandelen, geldstroom, betaald) van alle gelukte orders met dit label."""
        n = flow = paid = D(0)
        for r in self.db.execute("SELECT * FROM orders WHERE state=? AND tag=?", (FILLED, tag)):
            s, u, f = D(r["shares"]), D(r["usd"]), D(r["fee"])
            if r["side"] == "BUY": n, flow, paid = n + s, flow - u - f, paid + u + f
            else: n, flow = n - s, flow + u - f
        return n, flow, paid

    def finish(self, token, payout, shares):
        self.db.execute("INSERT OR IGNORE INTO done VALUES(?,?,?,?)", (token, time.time(), str(payout), str(shares))); self.db.commit()

    def result(self):
        """Echte winst of verlies van alles wat helemaal klaar is, inclusief kosten."""
        s = D(0)
        for r in self.db.execute("SELECT * FROM orders WHERE state=?", (FILLED,)): s += (-1 if r["side"] == "BUY" else 1) * D(r["usd"]) - D(r["fee"])
        return s + sum((D(r["payout"]) for r in self.db.execute("SELECT payout FROM done")), D(0)) + sum((c for _, c in self.positions().values()), D(0))
