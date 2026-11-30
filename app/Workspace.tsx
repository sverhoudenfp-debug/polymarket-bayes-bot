"use client";
// Drie losse strategieën, elk met een eigen testsaldo. Bovenaan kies je de strategie; daaronder alleen díe statistieken.
import { useEffect, useState } from "react";
import LiveBoard, { type AssetStat, type Cfg, type Round, type Stats } from "./LiveBoard";
import CrossBoard, { type XaStats, type XExec, type XOpp, type XPair } from "./CrossBoard";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

export type Sid = "5m" | "15m" | "xa";
export type Init = {
  sel: Sid;
  updown: Stats[]; xa: XaStats | null;
  cfg5: Cfg; cfg15: Cfg;
  rounds5: Round[]; rounds15: Round[]; astats: AssetStat[];
  cross: { pairs: XPair[]; opps: XOpp[]; execs: XExec[]; maxCombined: number; minProfit: number; minRoi: number; enabled: boolean };
};

const META: Record<Sid, { n: string; t: string; d: string; c: string }> = {
  "5m": { n: "1", t: "Up/Down 5 min", d: "BTC · ETH · SOL · XRP — beide kanten ≤ 98,5¢", c: "#4aa8ff" },
  "15m": { n: "2", t: "Up/Down 15 min", d: "zelfde regels, rondes van 15 minuten", c: "#a58bff" },
  xa: { n: "3", t: "Poly ↔ Kalshi", d: "JA + NEE ≤ 99¢ · winst na kosten · geen sport", c: "#22d37a" },
};
const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;

export default function Workspace(init: Init) {
  const [sel, setSel] = useState<Sid>(init.sel);
  const [updown, setUpdown] = useState(init.updown);
  const [xa, setXa] = useState(init.xa);

  useEffect(() => {
    const t = setInterval(async () => {
      const [u, x] = await Promise.all([get<Stats[]>("pm_updown_stats?select=*"), get<XaStats[]>("pm_xa_stats?select=*")]);
      if (u) setUpdown(u);
      if (x?.[0]) setXa(x[0]);
    }, 8000);
    return () => clearInterval(t);
  }, []);

  const pick = (s: Sid) => {
    setSel(s);
    try { window.history.replaceState(null, "", s === "5m" ? "/" : `/?s=${s}`); } catch { /* niet erg */ }
  };
  const st = (tf: "5m" | "15m") => updown.find((u) => u.tf === tf) ?? null;
  const bal = (s: Sid) => {
    const r = s === "xa" ? xa : st(s);
    const b = Number(r?.balance ?? r?.bankroll ?? 1000), start = Number(r?.bankroll ?? 1000);
    return { b, d: b - start };
  };

  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo">3×</span>
          <div><div className="w-title">STRATEGIE WORKSPACE</div><div className="w-sub">3 aparte bots · elk eigen testsaldo van $1.000</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER</span>
          <a className="w-pill link" href="/instellingen">⚙ instellingen</a>
        </div>
      </header>
      <main className="w-shell">
        <nav className="s-tabs" aria-label="Kies strategie">
          {(["5m", "15m", "xa"] as Sid[]).map((s) => {
            const m = META[s], { b, d } = bal(s);
            return (
              <button key={s} className={`s-tab ${sel === s ? "on" : ""}`} onClick={() => pick(s)} aria-pressed={sel === s}>
                <span className="s-n" style={{ background: m.c }}>{m.n}</span>
                <span className="s-t">{m.t}</span>
                <span className="s-b num">{usd(b)}<small className={d > 0 ? "pos" : d < 0 ? "neg" : "muted"}>{usd(d, true)}</small></span>
                <span className="s-d">{m.d}</span>
              </button>
            );
          })}
        </nav>
        {sel === "5m" ? <LiveBoard key="5m" cfg={init.cfg5} stats={st("5m")} initialRounds={init.rounds5} initialAssetStats={init.astats.filter((a) => a.tf === "5m")} /> : null}
        {sel === "15m" ? <LiveBoard key="15m" cfg={init.cfg15} stats={st("15m")} initialRounds={init.rounds15} initialAssetStats={init.astats.filter((a) => a.tf === "15m")} /> : null}
        {sel === "xa" ? <CrossBoard stats={xa} maxCombined={init.cross.maxCombined} minProfit={init.cross.minProfit} minRoi={init.cross.minRoi} enabled={init.cross.enabled}
          init={{ pairs: init.cross.pairs, opps: init.cross.opps, execs: init.cross.execs }} /> : null}
      </main>
    </>
  );
}
