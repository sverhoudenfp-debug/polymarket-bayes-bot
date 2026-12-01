"use client";
// Drie losse strategieën, elk met een eigen testsaldo. Bovenaan kies je de strategie; daaronder alleen díe statistieken.
import { useEffect, useState } from "react";
import LiveBoard, { type AssetStat, type Cfg, type Round, type Stats } from "./LiveBoard";
import CrossBoard, { type XaStats, type XExec, type XOpp, type XPair } from "./CrossBoard";
import XcBoard, { type XcCfg, type XcStats, type XRound } from "./XcBoard";
import { ToastProvider } from "./Toasts";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

export type Sid = "5m" | "15m" | "xa" | "xc" | "xu";
export type Init = {
  sel: Sid;
  updown: Stats[]; xa: XaStats | null;
  cfg5: Cfg; cfg15: Cfg;
  rounds5: Round[]; rounds15: Round[]; astats: AssetStat[];
  cross: { pairs: XPair[]; opps: XOpp[]; execs: XExec[]; maxCombined: number; minProfit: number; minRoi: number; enabled: boolean; maxHours?: number };
  xc: XcStats | null; xcCfg: XcCfg; xcRounds: XRound[];
  xu: XcStats | null; xuCfg: XcCfg; xuRounds: XRound[];
};

const META: Record<Sid, { n: string; t: string; m: string; d: string; c: string }> = {
  "5m": { n: "1", t: "Up/Down 5 min", m: "5 min", d: "BTC · ETH · SOL · XRP — beide kanten ≤ 98,5¢", c: "#4aa8ff" },
  "15m": { n: "2", t: "Up/Down 15 min", m: "15 min", d: "zelfde regels, rondes van 15 minuten", c: "#a58bff" },
  xa: { n: "5", t: "Alle markten", m: "Alle mkt", d: "Polymarket ↔ Kalshi · geen sport/crypto · ≤ 97¢", c: "#22d37a" },
  xc: { n: "4", t: "Kruis 15 min", m: "Kruis 15m", d: "Up/Down PM ↔ Kalshi · 7 munten · ≥ 1¢ winst na kosten", c: "#f5b83d" },
  xu: { n: "6", t: "PM US 15 min", m: "PM US", d: "Up/Down Polymarket US ↔ Kalshi · zelfde bron · ≥ 1¢ winst na kosten", c: "#ff7ab6" },
};
const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;

export default function Workspace(init: Init) {
  const [sel, setSel] = useState<Sid>(init.sel);
  const [updown, setUpdown] = useState(init.updown);
  const [xa, setXa] = useState(init.xa);
  const [xc, setXc] = useState(init.xc);
  const [xu, setXu] = useState(init.xu);

  useEffect(() => {
    const t = setInterval(async () => {
      const [u, x, c, v] = await Promise.all([get<Stats[]>("pm_updown_stats?select=*"), get<XaStats[]>("pm_xa_stats?select=*"), get<XcStats[]>("pm_xc15_stats?select=*"), get<XcStats[]>("pm_xu15_stats?select=*")]);
      if (u) setUpdown(u);
      if (x?.[0]) setXa(x[0]);
      if (c?.[0]) setXc(c[0]);
      if (v?.[0]) setXu(v[0]);
    }, 8000);
    return () => clearInterval(t);
  }, []);

  const pick = (s: Sid) => {
    setSel(s);
    try { window.history.replaceState(null, "", s === "5m" ? "/" : `/?s=${s}`); } catch { /* niet erg */ }
  };
  const st = (tf: "5m" | "15m") => updown.find((u) => u.tf === tf) ?? null;
  const bal = (s: Sid) => {
    const r = s === "xa" ? xa : s === "xc" ? xc : s === "xu" ? xu : st(s);
    const b = Number(r?.balance ?? r?.bankroll ?? 1000), start = Number(r?.bankroll ?? 1000);
    return { b, d: b - start };
  };

  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo">5×</span>
          <div><div className="w-title">Trading bots</div><div className="w-sub">5 strategieën, elk met een eigen testsaldo</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER</span>
          <a className="w-pill link" href="/instellingen">⚙ instellingen</a>
        </div>
      </header>
      <main className="w-shell">
        <nav className="s-tabs" aria-label="Kies strategie">
          {(["5m", "15m", "xc", "xa", "xu"] as Sid[]).map((s) => {
            const m = META[s], { b, d } = bal(s);
            return (
              <button key={s} className={`s-tab ${sel === s ? "on" : ""}`} onClick={() => pick(s)} aria-pressed={sel === s}>
                <span className="s-n" style={{ background: m.c }}>{m.n}</span>
                <span className="s-t"><span className="s-long">{m.t}</span><span className="s-short">{m.m}</span></span>
                <span className="s-b num">{usd(b)}<small className={d > 0 ? "pos" : d < 0 ? "neg" : "muted"}>{usd(d, true)}</small></span>
              </button>
            );
          })}
        </nav>
        <ToastProvider key={sel}>
        {sel === "5m" ? <LiveBoard key="5m" cfg={init.cfg5} stats={st("5m")} initialRounds={init.rounds5} initialAssetStats={init.astats.filter((a) => a.tf === "5m")} /> : null}
        {sel === "15m" ? <LiveBoard key="15m" cfg={init.cfg15} stats={st("15m")} initialRounds={init.rounds15} initialAssetStats={init.astats.filter((a) => a.tf === "15m")} /> : null}
        {sel === "xa" ? <CrossBoard stats={xa} maxHours={init.cross.maxHours} maxCombined={init.cross.maxCombined} minProfit={init.cross.minProfit} minRoi={init.cross.minRoi} enabled={init.cross.enabled}
          init={{ pairs: init.cross.pairs, opps: init.cross.opps, execs: init.cross.execs }} /> : null}
        {sel === "xc" ? <XcBoard key="xc" stats={xc} cfg={init.xcCfg} initialRounds={init.xcRounds} /> : null}
        {sel === "xu" ? <XcBoard key="xu" venue="us" stats={xu} cfg={init.xuCfg} initialRounds={init.xuRounds} /> : null}
        </ToastProvider>
      </main>
    </>
  );
}
