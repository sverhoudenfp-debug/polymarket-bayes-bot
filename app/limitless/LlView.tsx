"use client";
// Strategie 9 (TEST): Polymarket ↔ Limitless. Schakelaar 15 / 5 min; één gezamenlijk testsaldo van $100.
import Link from "next/link";
import { useEffect, useState } from "react";
import { ToastProvider } from "../Toasts";
import XcBoard, { type XcCfg, type XcStats, type XRound } from "../XcBoard";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

export default function LlView({ tf: tf0, stats: st0, rounds, cfg15, cfg5 }: { tf: 15 | 5; stats: XcStats | null; rounds: XRound[]; cfg15: XcCfg; cfg5: XcCfg }) {
  const [tf, setTf] = useState<15 | 5>(tf0);
  const [stats, setStats] = useState(st0);
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${URL}/rest/v1/pm_xl_stats?select=*`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
        if (r.ok) { const j = await r.json(); if (j?.[0]) setStats(j[0]); }
      } catch { /* volgende keer */ }
    };
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);
  const pick = (x: 15 | 5) => { setTf(x); try { window.history.replaceState(null, "", x === 5 ? "/limitless?t=5" : "/limitless"); } catch { /* niet erg */ } };
  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#9b8cff" }}>9</span>
          <div><div className="w-title">Test · Polymarket ↔ Limitless</div><div className="w-sub">15 en 5 min Up/Down · zelfde regels als strategie 6 · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: "0 0 10px" }}>
          Beide platforms gebruiken dezelfde bron (Chainlink 60 s-TWAP) en Limitless rekent af volgens de uitslag van Polymarket. De bot koopt alleen als de
          Limitless-ronde aan precies dezelfde Polymarket-ronde gekoppeld is. Kooporders op Limitless worden — net als echt — 250–500 ms vastgehouden.
        </p>
        <div className="s6-switch" role="tablist" aria-label="Venster">
          {([[15, "15 min Up/Down", "BTC · ETH"], [5, "5 min Up/Down", "BTC · ETH"]] as const).map(([k, t, d]) => (
            <button key={k} role="tab" aria-selected={tf === k} className={tf === k ? "on" : ""} onClick={() => pick(k)}>
              <span><b>{t}</b><em>{d}</em></span>
              <span className="muted small">één testsaldo</span>
            </button>
          ))}
        </div>
        <ToastProvider key={`ll${tf}`}>
          <XcBoard key={`ll${tf}`} venue="ll" tf={tf} stats={stats} cfg={tf === 5 ? cfg5 : cfg15} initialRounds={rounds} />
        </ToastProvider>
      </main>
    </>
  );
}
