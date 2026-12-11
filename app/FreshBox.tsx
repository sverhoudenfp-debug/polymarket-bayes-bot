"use client";
// Strategie 6: tweede saldo met alleen trades waarbij de Polymarket-prijs hooguit 1 s oud was, plus de gecorrigeerde winst.
import { useEffect, useState } from "react";

type F = { bankroll: number; fresh_balance: number; fresh_trades: number; all_trades: number; corrected_usd: number; corrected_trades: number };
const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function FreshBox() {
  const [f, setF] = useState<F | null>(null);
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const r = await fetch(`${URL}/rest/v1/pm_xu15_fresh_stats?select=*`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
        const j = r.ok ? ((await r.json()) as F[]) : null;
        if (!stop && j?.[0]) setF(j[0]);
      } catch { /* volgende keer */ }
    };
    load();
    const t = setInterval(load, 30_000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  if (!f) return null;
  const bank = Number(f.bankroll), fresh = Number(f.fresh_balance), d = fresh - bank;
  return (
    <div className="cx-stake cx-fresh">
      <span>Met een verse prijs (≤ 1 s oud)</span>
      <b className={d >= 0 ? "pos" : "neg"}>{usd(fresh)}</b>
      <em>{usd(d, true)} · alleen de {f.fresh_trades} van {f.all_trades} trades waarbij de Polymarket-prijs hooguit 1 seconde oud was (zonder meegroeiende inzet)</em>
      {Number(f.corrected_trades) > 0 ? (
        <>
          <b className="neg">−{usd(Number(f.corrected_usd))}</b>
          <em>al van het saldo afgehaald: winst van {f.corrected_trades} trades met een bewezen verouderde prijs</em>
        </>
      ) : null}
    </div>
  );
}
