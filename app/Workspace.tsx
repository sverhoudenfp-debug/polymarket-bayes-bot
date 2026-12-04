"use client";
// Vijf strategieën, elk met een eigen testsaldo. Strategie 6 (Polymarket US ↔ Kalshi) is het hoofdvenster en heeft twee
// delen: de 15-minuten Up/Down en alle overige markten. Bovenaan kies je de strategie; daaronder alleen díe gegevens.
import { useEffect, useState } from "react";
import CrossBoard, { type XaStats, type XExec, type XOpp, type XPair } from "./CrossBoard";
import XcBoard, { type XcCfg, type XcStats, type XRound } from "./XcBoard";
import UsAllBoard, { type UsGroup, type UsPair, type XusCfg, type XusStats } from "./UsAllBoard";
import LadBoard, { type LadCfg, type LadScan, type LadStats, type LadTrade } from "./LadBoard";
import { ToastProvider } from "./Toasts";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

export type Sid = "xu" | "xg" | "xl" | "xc" | "xa";
export type Sub = "15m" | "all";
export type Init = {
  sel: Sid; sub: Sub; gtf?: 15 | 5;
  xa: XaStats | null;
  cross: { pairs: XPair[]; opps: XOpp[]; execs: XExec[]; maxCombined: number; minProfit: number; minRoi: number; enabled: boolean; maxHours?: number };
  xc: XcStats | null; xcCfg: XcCfg; xcRounds: XRound[];
  xu: XcStats | null; xuCfg: XcCfg; xuRounds: XRound[];
  xg: XcStats | null; xgCfg: XcCfg; xgRounds: XRound[];
  xus: XusStats | null; xusCfg: XusCfg; usPairs: UsPair[]; usGroups: UsGroup[];
  lad: LadStats | null; ladCfg: LadCfg; ladScan: LadScan[]; ladTrades: LadTrade[];
};

const META: Record<Sid, { n: string; t: string; m: string; c: string }> = {
  xu: { n: "6", t: "Polymarket US ↔ Kalshi", m: "PM US", c: "#ff7ab6" },
  xg: { n: "8", t: "PM US ↔ Gemini", m: "Gemini", c: "#2fd3c6" },
  xl: { n: "7", t: "Trap-arbitrage", m: "Trap", c: "#7aa2ff" },
  xc: { n: "4", t: "Kruis 15 min", m: "Kruis 15m", c: "#f5b83d" },
  xa: { n: "5", t: "Alle markten", m: "Alle mkt", c: "#22d37a" },
};
const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;

export default function Workspace(init: Init) {
  const [sel, setSel] = useState<Sid>(init.sel);
  const [sub, setSub] = useState<Sub>(init.sub);
  const [gtf, setGtf] = useState<15 | 5>(init.gtf ?? 15);
  const [xa, setXa] = useState(init.xa);
  const [xc, setXc] = useState(init.xc);
  const [xu, setXu] = useState(init.xu);
  const [xg, setXg] = useState(init.xg);
  const [xus, setXus] = useState(init.xus);
  const [lad, setLad] = useState(init.lad);

  useEffect(() => {
    const t = setInterval(async () => {
      const [x, c, v, a, l, g] = await Promise.all([get<XaStats[]>("pm_xa_stats?select=*"), get<XcStats[]>("pm_xc15_stats?select=*"), get<XcStats[]>("pm_xu15_stats?select=*"), get<XusStats[]>("pm_xus_stats?select=*"), get<LadStats[]>("pm_lad_stats?select=*"), get<XcStats[]>("pm_xg15_stats?select=*")]);
      if (x?.[0]) setXa(x[0]);
      if (c?.[0]) setXc(c[0]);
      if (v?.[0]) setXu(v[0]);
      if (a?.[0]) setXus(a[0]);
      if (l?.[0]) setLad(l[0]);
      if (g?.[0]) setXg(g[0]);
    }, 6000);
    return () => clearInterval(t);
  }, []);

  const url = (s: Sid, d: Sub, g: 15 | 5 = gtf) => (s === "xu" ? (d === "all" ? "/?d=all" : "/") : s === "xg" && g === 5 ? "/?s=xg&t=5" : `/?s=${s}`);
  const pick = (s: Sid) => { setSel(s); try { window.history.replaceState(null, "", url(s, sub)); } catch { /* niet erg */ } };
  const pickTf = (g: 15 | 5) => { setGtf(g); try { window.history.replaceState(null, "", url("xg", sub, g)); } catch { /* niet erg */ } };
  const pickSub = (d: Sub) => { setSub(d); try { window.history.replaceState(null, "", url("xu", d)); } catch { /* niet erg */ } };
  const bal = (r: { balance?: number | null; bankroll?: number | null } | null, def: number) => {
    const b = Number(r?.balance ?? r?.bankroll ?? def), start = Number(r?.bankroll ?? def);
    return { b, d: b - start };
  };
  const b6a = bal(xu, 100), b6b = bal(xus, 100);
  const tab = (s: Sid) => s === "xu" ? { b: b6a.b + b6b.b, d: b6a.d + b6b.d } : s === "xg" ? bal(xg, 100) : s === "xl" ? bal(lad, 100) : s === "xc" ? bal(xc, 1000) : bal(xa, 1000);

  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo">PK</span>
          <div><div className="w-title">Trading bots</div><div className="w-sub">Polymarket ↔ Kalshi ↔ Gemini · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER</span>
          <a className="w-pill link" href="/instellingen">⚙ instellingen</a>
        </div>
      </header>
      <main className="w-shell">
        <nav className="s-tabs s5" aria-label="Kies strategie">
          {(["xu", "xg", "xl", "xc", "xa"] as Sid[]).map((s) => {
            const m = META[s], { b, d } = tab(s);
            return (
              <button key={s} className={`s-tab ${sel === s ? "on" : ""} ${s === "xu" ? "main" : ""}`} onClick={() => pick(s)} aria-pressed={sel === s}>
                <span className="s-n" style={{ background: m.c }}>{m.n}</span>
                <span className="s-t"><span className="s-long">{m.t}</span><span className="s-short">{m.m}</span></span>
                <span className="s-b num">{usd(b)}<small className={d > 0 ? "pos" : d < 0 ? "neg" : "muted"}>{usd(d, true)}</small></span>
              </button>
            );
          })}
        </nav>

        {sel === "xu" ? (
          <div className="s6-switch" role="tablist" aria-label="Deel van strategie 6">
            {([["15m", "15 min Up/Down", "BTC · ETH · SOL · XRP", b6a], ["all", "Alle markten", "crypto-prijzen · temperatuur · geen sport", b6b]] as const).map(([k, t, d, b]) => (
              <button key={k} role="tab" aria-selected={sub === k} className={sub === k ? "on" : ""} onClick={() => pickSub(k)}>
                <span><b>{t}</b><em>{d}</em></span>
                <span className="num">{usd(b.b)}<small className={b.d > 0 ? "pos" : b.d < 0 ? "neg" : "muted"}>{usd(b.d, true)}</small></span>
              </button>
            ))}
          </div>
        ) : null}

        {sel === "xg" ? (
          <div className="s6-switch" role="tablist" aria-label="Venster van strategie 8">
            {([[15, "15 min Up/Down", "BTC · ETH · SOL · XRP"], [5, "5 min Up/Down", "BTC · ETH · SOL · XRP"]] as const).map(([k, t, d]) => (
              <button key={k} role="tab" aria-selected={gtf === k} className={gtf === k ? "on" : ""} onClick={() => pickTf(k)}>
                <span><b>{t}</b><em>{d}</em></span>
                <span className="muted small">één testsaldo</span>
              </button>
            ))}
          </div>
        ) : null}

        <ToastProvider key={`${sel}-${sub}-${gtf}`}>
          {sel === "xu" && sub === "15m" ? <XcBoard key="xu" venue="us" stats={xu} cfg={init.xuCfg} initialRounds={init.xuRounds} /> : null}
          {sel === "xu" && sub === "all" ? <UsAllBoard stats={xus} cfg={init.xusCfg} initPairs={init.usPairs} initGroups={init.usGroups} /> : null}
          {sel === "xg" ? <XcBoard key={`xg${gtf}`} venue="gm" tf={gtf} stats={xg} cfg={init.xgCfg} initialRounds={init.xgRounds} /> : null}
          {sel === "xl" ? <LadBoard stats={lad} cfg={init.ladCfg} initScan={init.ladScan} initTrades={init.ladTrades} /> : null}
          {sel === "xc" ? <XcBoard key="xc" stats={xc} cfg={init.xcCfg} initialRounds={init.xcRounds} /> : null}
          {sel === "xa" ? <CrossBoard stats={xa} maxHours={init.cross.maxHours} maxCombined={init.cross.maxCombined} minProfit={init.cross.minProfit} minRoi={init.cross.minRoi} enabled={init.cross.enabled}
            init={{ pairs: init.cross.pairs, opps: init.cross.opps, execs: init.cross.execs }} /> : null}
        </ToastProvider>
      </main>
    </>
  );
}
