"use client";
// OmenX meekijken: de bot koopt hier NIETS. Hij zet elke ±2 s de prijs die OmenX toont naast de echte verkoopprijs op
// Polymarket (en de laatst bekende op predict.fun), om te zien of de "gaten" echt bestaan.
import Link from "next/link";
import { useEffect, useState } from "react";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch { return null; }
}
type St = { asset: string; tf: number; checks: number; since: string; under_97: number; net_positive: number; best_pair: number | null; best_net: number | null; median_pair: number | null; not_trading: number };
type Tk = { id: number; ts: string; asset: string; tf: number; omx_status: string; omx_up: number | null; omx_down: number | null; pm_up_ask: number | null; pm_down_ask: number | null; pf_up_ask: number | null; pf_down_ask: number | null; c_pmup_omdown: number | null; c_pmdown_omup: number | null; net_pmup_omdown: number | null; net_pmdown_omup: number | null };
const ct = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? "–" : `${(Number(x) * 100).toFixed(d)}¢`);
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(2)}%` : "–");

export default function OmxView() {
  const [st, setSt] = useState<St[]>([]);
  const [tk, setTk] = useState<Tk[]>([]);
  useEffect(() => {
    const load = async () => {
      const [a, b] = await Promise.all([get<St[]>("pm_omx_stats?select=*&order=asset,tf.desc"), get<Tk[]>("pm_omx_ticks?select=*&order=id.desc&limit=36")]);
      if (a) setSt(a);
      if (b) setTk(b);
    };
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, []);
  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#c6ff3d", color: "#111" }}>O</span>
          <div><div className="w-title">OmenX meekijken</div><div className="w-sub">alleen prijzen vergelijken · de bot koopt hier niets</div></div>
        </div>
        <div className="w-right">
          <Link className="w-pill link" href="/predictfun">predict.fun-test</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: "0 0 12px" }}>
          OmenX kopieert de Polymarket-rondes (zelfde Chainlink-bron) als hefboomproduct. Er is geen openbaar orderboek: OmenX toont zelf een prijs
          voor Up en Down. Of je echt tegen die prijs kunt kopen, en hoeveel, is niet zeker. &quot;Paar&quot; = Polymarket-verkoopprijs + OmenX-prijs van de
          andere kant. &quot;Netto&quot; = geschatte winst per paar na de kosten van Polymarket en OmenX (0,4% + 5% van de winst als OmenX wint).
        </p>

        <section className="w-card" style={{ padding: 14, marginBottom: 14 }}>
          <h3 style={{ margin: "0 0 10px" }}>Afgelopen 24 uur</h3>
          <div style={{ overflowX: "auto" }}>
            <table className="omx-t">
              <thead><tr><th>Markt</th><th>Metingen</th><th>Paar ≤ 97¢</th><th>Netto &gt; 0,5¢</th><th>Beste paar</th><th>Beste netto</th><th>Meestal (paar)</th><th>OmenX dicht</th></tr></thead>
              <tbody>
                {st.length ? st.map((s) => (
                  <tr key={`${s.asset}${s.tf}`}>
                    <td><b>{s.asset.toUpperCase()}</b> {s.tf} min</td>
                    <td className="num">{s.checks.toLocaleString("nl-NL")}</td>
                    <td className="num">{s.under_97} <span className="muted">({pct(s.under_97, s.checks)})</span></td>
                    <td className={`num ${s.net_positive ? "pos" : ""}`}>{s.net_positive} <span className="muted">({pct(s.net_positive, s.checks)})</span></td>
                    <td className="num">{ct(s.best_pair)}</td>
                    <td className={`num ${Number(s.best_net) > 0 ? "pos" : "neg"}`}>{ct(s.best_net)}</td>
                    <td className="num">{ct(s.median_pair)}</td>
                    <td className="num">{pct(s.not_trading, s.checks)}</td>
                  </tr>
                )) : <tr><td colSpan={8} className="muted">Nog geen metingen — de eerste komen binnen een minuut.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>

        <section className="w-card" style={{ padding: 14 }}>
          <h3 style={{ margin: "0 0 10px" }}>Laatste prijzen</h3>
          <div style={{ overflowX: "auto" }}>
            <table className="omx-t">
              <thead><tr><th>Tijd</th><th>Markt</th><th>OmenX Up / Down</th><th>Polymarket Up / Down</th><th>predict.fun Up / Down</th><th>PM Up + OmenX Down</th><th>PM Down + OmenX Up</th><th>Status OmenX</th></tr></thead>
              <tbody>
                {tk.map((t) => (
                  <tr key={t.id}>
                    <td className="num">{new Date(t.ts).toLocaleTimeString("nl-NL")}</td>
                    <td><b>{t.asset.toUpperCase()}</b> {t.tf} min</td>
                    <td className="num">{ct(t.omx_up, 0)} / {ct(t.omx_down, 0)}</td>
                    <td className="num">{ct(t.pm_up_ask, 0)} / {ct(t.pm_down_ask, 0)}</td>
                    <td className="num">{t.pf_up_ask === null ? "–" : `${ct(t.pf_up_ask, 0)} / ${ct(t.pf_down_ask, 0)}`}</td>
                    <td className={`num ${Number(t.net_pmup_omdown) > 0 ? "pos" : ""}`}>{ct(t.c_pmup_omdown)} <span className="muted">({ct(t.net_pmup_omdown)})</span></td>
                    <td className={`num ${Number(t.net_pmdown_omup) > 0 ? "pos" : ""}`}>{ct(t.c_pmdown_omup)} <span className="muted">({ct(t.net_pmdown_omup)})</span></td>
                    <td className={t.omx_status === "TRADING" ? "" : "neg"}>{t.omx_status === "TRADING" ? "open" : t.omx_status.toLowerCase()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </>
  );
}
