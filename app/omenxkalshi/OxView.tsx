"use client";
// Strategie 11 (TEST): OmenX ↔ Kalshi, 15 min. Eigen testsaldo van $100.
import Link from "next/link";
import { useEffect, useState } from "react";
import { ToastProvider } from "../Toasts";
import XcBoard, { type XcCfg, type XcStats, type XRound } from "../XcBoard";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

export default function OxView({ stats: st0, rounds, cfg }: { stats: XcStats | null; rounds: XRound[]; cfg: XcCfg }) {
  const [stats, setStats] = useState(st0);
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${URL}/rest/v1/pm_xo_stats?select=*`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
        if (r.ok) { const j = await r.json(); if (j?.[0]) setStats(j[0]); }
      } catch { /* volgende keer */ }
    };
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);
  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#4f8cff", color: "#fff" }}>11</span>
          <div><div className="w-title">Test · OmenX ↔ Kalshi</div><div className="w-sub">15 min Up/Down · BTC · ETH · SOL · zelfde regels als strategie 6 · andere prijsbron · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: "0 0 10px" }}>
          Let op: <b>andere prijsbron</b>. OmenX volgt Polymarket (Chainlink, 60 s-gemiddelde), Kalshi rekent af op CF Benchmarks.
          Liggen de startprijzen uit elkaar en eindigt de koers daartussen, dan kunnen <b>beide kanten verliezen</b>. Zoals gevraagd koopt de bot
          toch met precies de regels van strategie 6; bij elke ronde zie je of de uitslagen gelijk waren.
          OmenX-kosten: 0,4% van het orderbedrag + 5% van de winst als die kant wint (vooraf voorzichtig gerekend, komt terug als die kant verliest).
          Er wordt zonder hefboom gerekend. Staat OmenX op &quot;alleen sluiten&quot;, dan koopt de bot niet.
        </p>
        <ToastProvider key="ox">
          <XcBoard key="ox" venue="ox" tf={15} stats={stats} cfg={cfg} initialRounds={rounds} />
        </ToastProvider>
      </main>
    </>
  );
}
