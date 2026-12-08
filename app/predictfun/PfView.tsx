"use client";
// Strategie 10 (TEST): Polymarket ↔ predict.fun. Schakelaar 15 / 5 min; één gezamenlijk testsaldo van $100.
import Link from "next/link";
import { useEffect, useState } from "react";
import { ToastProvider } from "../Toasts";
import XcBoard, { type XcCfg, type XcStats, type XRound } from "../XcBoard";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

export default function PfView({ tf: tf0, stats: st0, rounds, cfg15, cfg5 }: { tf: 15 | 5; stats: XcStats | null; rounds: XRound[]; cfg15: XcCfg; cfg5: XcCfg }) {
  const [tf, setTf] = useState<15 | 5>(tf0);
  const [stats, setStats] = useState(st0);
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${URL}/rest/v1/pm_xp_stats?select=*`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
        if (r.ok) { const j = await r.json(); if (j?.[0]) setStats(j[0]); }
      } catch { /* volgende keer */ }
    };
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);
  const pick = (x: 15 | 5) => { setTf(x); try { window.history.replaceState(null, "", x === 5 ? "/predictfun?t=5" : "/predictfun"); } catch { /* niet erg */ } };
  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#f0b90b", color: "#111" }}>10</span>
          <div><div className="w-title">Test · Polymarket ↔ predict.fun</div><div className="w-sub">15 en 5 min Up/Down · regels van strategie 6 + startprijs-controle · andere prijsbron · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: "0 0 10px" }}>
          Let op: <b>andere prijsbron</b>. Polymarket gebruikt Chainlink BTC/USD (60 s-gemiddelde), predict.fun Chainlink BTC/USDT (middenprijs van Binance).
          Liggen de startprijzen uit elkaar en eindigt de koers daartussen, dan kunnen <b>beide kanten verliezen</b>. Daarom één extra regel bovenop
          strategie 6: de bot koopt een combinatie alleen als de startprijzen minstens <b>{((cfg15.minBufferPct ?? 0.0002) * 100).toFixed(2)}%</b> in haar
          voordeel uit elkaar liggen (± ${(47500 * (cfg15.minBufferPct ?? 0.0002)).toFixed(2)} bij BTC). Die buffer vangt het schommelen tussen de twee
          prijsbronnen op; liggen de startprijzen ongewoon dicht bij elkaar, dan slaat hij de ronde over. Bij elke ronde zie je of de uitslagen gelijk waren. Gelijke prijs op predict.fun = 50/50 uitbetaling.
          Kosten predict.fun worden voorzichtig gerekend (ingehouden aandelen tellen als $1).
        </p>
        {!stats || !Number((stats as { rounds?: number }).rounds ?? 0) ? (
          <p className="small" style={{ margin: "0 0 10px", padding: "10px 12px", border: "1px solid #f0b90b66", borderRadius: 10, background: "#f0b90b14" }}>
            Nog geen gegevens. predict.fun geeft prijzen alleen met een API-sleutel: vraag die aan via developers.predict.fun en vul hem in Supabase in
            (Edge Functions → Secrets) onder de naam <code>PREDICT_API_KEY</code>. Binnen een minuut daarna begint de bot vanzelf.
          </p>
        ) : null}
        <div className="s6-switch" role="tablist" aria-label="Venster">
          {([[15, "15 min Up/Down", "BTC · ETH · BNB"], [5, "5 min Up/Down", "BTC · ETH · BNB"]] as const).map(([k, t, d]) => (
            <button key={k} role="tab" aria-selected={tf === k} className={tf === k ? "on" : ""} onClick={() => pick(k)}>
              <span><b>{t}</b><em>{d}</em></span>
              <span className="muted small">één testsaldo</span>
            </button>
          ))}
        </div>
        <ToastProvider key={`pf${tf}`}>
          <XcBoard key={`pf${tf}`} venue="pf" tf={tf} stats={stats} cfg={tf === 5 ? cfg5 : cfg15} initialRounds={rounds} />
        </ToastProvider>
      </main>
    </>
  );
}
