"use client";
// Strategie 7 — trap-arbitrage: JA op een lagere drempel + NEE op een hogere drempel (zelfde munt, zelfde moment).
// Er komt altijd minstens $1 per paar terug; eindigt de koers tussen de drempels, dan $2.
import { useEffect, useState } from "react";
import Hero from "./Hero";
import { useNewEvents } from "./Toasts";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

type Check = { rule: string; ok: boolean; detail: string };
type Lv = { price: number; size: number };
type Leg = { plat: "us" | "k"; market: string; side: "yes" | "no"; strike: number };
type LegFill = Leg & { shares: number; avg: number; cost: number; fees: number; levels: Lv[] };
export type LadScan = { id: string; asset: string; settle_at: string; rungs: number; best_combined: number | null; best_net: number | null; best: { a: Leg; b: Leg; a_ask: number; b_ask: number } | null; updated_at: string };
export type LadTrade = {
  id: number; asset: string; settle_at: string; a_strike: number; b_strike: number; status: string; pairs: number; invested: number; fees: number; net_expected: number;
  fill: { a: LegFill; b: LegFill; combined: number; rehedge_note?: string } | null; a_result: string | null; b_result: string | null; payout: number | null; pnl: number | null;
  bonus: boolean | null; mismatch: boolean | null; audit: Check[] | null; created_at: string; settled_at: string | null; note: string | null;
};
export type LadStats = {
  bankroll: number; balance: number; cash_free: number; trades: number; open_trades: number; settled: number; wins: number; losses: number; bonuses: number;
  pnl: number; expected_open: number; fees_paid: number; pairs: number; mismatches: number; best_now: number | null; groups_live: number;
};
export type LadCfg = { maxCombined: number; minNet: number; maxUsd: number; maxOpen: number; maxHours: number; enabled: boolean; resetAt: string };

const N = (x: unknown) => Number(x ?? 0);
const ct = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(d)}¢`);
const usd = (x: number | null | undefined, sign = false) => {
  if (x === null || x === undefined) return "–";
  const v = Number(x), s = sign ? (v > 0 ? "+" : v < 0 ? "−" : "") : v < 0 ? "−" : "";
  return `${s}$${Math.abs(v).toFixed(2)}`;
};
const money = (v: number) => `$${Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const cls = (x: number | null | undefined) => (!x ? "" : Number(x) > 0 ? "pos" : "neg");
const PN = { us: "PM US", k: "Kalshi" } as const;
const et = (iso: string) => new Date(iso).toLocaleString("nl-NL", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit" });
const left = (iso: string, now: number) => {
  const m = Math.round((Date.parse(iso) - now) / 60_000);
  return m < 0 ? "afgelopen" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} u ${m % 60 ? `${m % 60} m` : ""}`;
};
const COIN: Record<string, { c: string; n: string }> = { btc: { c: "#f7931a", n: "BTC" }, eth: { c: "#8c8cff", n: "ETH" }, sol: { c: "#22d37a", n: "SOL" }, xrp: { c: "#c8d0da", n: "XRP" } };

export default function LadBoard({ stats, cfg, initScan, initTrades }: { stats: LadStats | null; cfg: LadCfg; initScan: LadScan[]; initTrades: LadTrade[] }) {
  const [scan, setScan] = useState(initScan);
  const [trades, setTrades] = useState(initTrades);
  const [now, setNow] = useState(0);

  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const load = async () => {
      const [s, t] = await Promise.all([
        get<LadScan[]>(`pm_lad_scan?select=*&settle_at=gt.${encodeURIComponent(new Date().toISOString())}&order=settle_at.asc&limit=80`),
        get<LadTrade[]>(`pm_lad_trades?select=*&created_at=gte.${encodeURIComponent(cfg.resetAt)}&order=created_at.desc&limit=200`),
      ]);
      if (s) setScan(s); if (t) setTrades(t);
    };
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [cfg.resetAt]);

  useNewEvents(trades, (t) => {
    const out: [string, { kind: "buy" | "win" | "loss" | "warn"; title: string; sub?: string; value?: string }][] = [];
    out.push([`${t.id}b`, t.pairs > 0
      ? { kind: "buy", title: `${t.pairs} paren gekocht`, sub: `${COIN[t.asset]?.n ?? t.asset} ${money(t.a_strike)} / ${money(t.b_strike)} · ${ct(t.fill?.combined)}`, value: usd(t.net_expected, true) }
      : { kind: "warn", title: "Andere kant niet gevuld", sub: "teruggedraaid tegen de echte biedprijs", value: usd(t.pnl, true) }]);
    if (t.status === "settled" && t.pairs > 0) out.push([`${t.id}s`, { kind: N(t.pnl) >= 0 ? "win" : "loss", title: t.bonus ? "Bonus! Beide kanten wonnen" : N(t.pnl) >= 0 ? "Winst" : "Verlies", sub: `${COIN[t.asset]?.n ?? t.asset} ${money(t.a_strike)} / ${money(t.b_strike)}`, value: usd(t.pnl, true) }]);
    return out;
  }, now > 0);

  if (!now) return <div className="w-boot"><span className="w-logo">7</span> Strategie laden…</div>;
  const s = stats ?? ({} as LadStats);
  const bank = N(s.bankroll ?? 100);
  const lastScan = scan.reduce((m, x) => Math.max(m, Date.parse(x.updated_at)), 0);
  const live = cfg.enabled && lastScan > 0 && now - lastScan < 60_000;
  const settled = trades.filter((t) => t.status === "settled" && t.settled_at).sort((a, b) => Date.parse(a.settled_at!) - Date.parse(b.settled_at!));
  const facts = [
    { l: "Verwacht (open)", v: usd(N(s.expected_open), true), c: cls(N(s.expected_open)) },
    { l: "Trades", v: `${s.trades ?? 0} · ${Math.round(N(s.pairs))} paren` },
    { l: "Winst / verlies", v: `${s.wins ?? 0} / ${s.losses ?? 0}` },
    { l: "Bonussen (allebei raak)", v: `${s.bonuses ?? 0}`, c: N(s.bonuses) ? "pos" : "" },
    { l: "Kosten betaald", v: usd(N(s.fees_paid)) },
    { l: "Beste paar nu", v: ct(s.best_now), c: s.best_now !== null && N(s.best_now) <= cfg.maxCombined ? "pos" : "" },
  ];
  const lo = 0.9, hi = 1.1, pos = (v: number) => Math.max(2, Math.min(100, ((v - lo) / (hi - lo)) * 100));

  return (
    <div className="w-board">
      <Hero name="Trap-arbitrage · JA lage drempel + NEE hoge drempel" accent="#7aa2ff" balance={N(s.balance ?? bank)} start={bank} pnl={N(s.pnl)} facts={facts}
        pts={(() => { let c = 0; return settled.map((t) => ({ t: Date.parse(t.settled_at!), v: (c += N(t.pnl)), d: N(t.pnl), label: `${COIN[t.asset]?.n ?? t.asset} ${money(t.a_strike)}/${money(t.b_strike)}` })); })()} />

      <div className="ua-status">
        <span className={`w-pill fixed ${live ? "ok" : cfg.enabled ? "warn" : "bad"}`}><i className={`w-dot ${live ? "live" : ""}`} />{!cfg.enabled ? "UIT" : live ? "LIVE" : "WACHT"}</span>
        <span>Laatste controle <b className="num">{lastScan ? `${Math.max(0, Math.round((now - lastScan) / 1000))} s geleden` : "nog niet"}</b> <span className="muted">· {s.groups_live ?? scan.length} momenten gevolgd</span></span>
        <span className="ua-mix">
          <span>paar ≤ <b>{ct(cfg.maxCombined, 0)}</b></span>
          <span>≥ <b>{ct(cfg.minNet)}</b> winst na kosten</span>
          <span><b>2</b> controles achter elkaar</span>
          <span>max <b>${cfg.maxUsd}</b> per trade · <b>{cfg.maxOpen}</b> open</span>
          <span>afrekenen binnen <b>{cfg.maxHours} u</b></span>
        </span>
      </div>

      <div className="w-card">
        <div className="c-head"><span>Beste combinatie per munt en moment</span><span className="muted small">klik voor wat je terugkrijgt</span></div>
        <div className="ua-table">
          <div className="ua-tr ld-tr ua-th"><span>Munt · moment</span><span className="hide-sm">JA (lage drempel)</span><span className="hide-sm">NEE (hoge drempel)</span><span>Paar</span><span className="hide-sm">Afrekenen</span></div>
          {scan.map((g) => {
            const c = g.best_combined === null ? null : Number(g.best_combined), ok = g.best_net !== null && N(g.best_net) > 0;
            const b = g.best;
            return (
              <details key={g.id} className="ua-row">
                <summary className="ua-tr ld-tr">
                  <span className="ua-m"><i className="ua-k" style={{ color: COIN[g.asset]?.c, borderColor: COIN[g.asset]?.c }}>{(COIN[g.asset]?.n ?? g.asset)[0]}</i>
                    <span><b>{COIN[g.asset]?.n ?? g.asset} · {et(g.settle_at)} ET</b><em className="muted">{g.rungs} drempels gevolgd{ok ? " · koopt na 2e controle" : ""}</em></span></span>
                  <span className="hide-sm small">{b ? <><b>≥ {money(b.a.strike)}</b> <span className="muted">{PN[b.a.plat]}</span> <b className="num">{ct(b.a_ask, 0)}</b></> : "–"}</span>
                  <span className="hide-sm small">{b ? <><b>≥ {money(b.b.strike)}</b> <span className="muted">{PN[b.b.plat]}</span> <b className="num">{ct(b.b_ask, 0)}</b></> : "–"}</span>
                  <span className="ua-best">{c !== null ? <><b className={`num ${ok ? "pos" : ""}`}>{ct(c)}</b><span className="x-bar"><i className={ok ? "ok" : ""} style={{ width: `${pos(c)}%` }} /><em style={{ left: `${pos(cfg.maxCombined)}%` }} /></span></> : <span className="muted small">–</span>}</span>
                  <span className="small muted hide-sm">{left(g.settle_at, now)}</span>
                </summary>
                {b ? (
                  <div className="h-detail">
                    <div className="ld-out">
                      <div><span>{COIN[g.asset]?.n} onder {money(b.a.strike)}</span><b>$1</b><em>NEE wint</em></div>
                      <div className="mid"><span>tussen {money(b.a.strike)} en {money(b.b.strike)}</span><b>$2</b><em>allebei raak</em></div>
                      <div><span>{money(b.b.strike)} of hoger</span><b>$1</b><em>JA wint</em></div>
                    </div>
                    <div className="small muted" style={{ marginTop: 6 }}>Per paar betaal je nu {ct(c)} vóór kosten{g.best_net !== null ? ` · ${ct(g.best_net)} winst na kosten` : " · na kosten nog te duur"}.</div>
                  </div>
                ) : null}
              </details>
            );
          })}
          {!scan.length ? <div className="pad muted small">De eerste controle loopt nog…</div> : null}
        </div>
      </div>

      <div className="w-card">
        <div className="c-head"><span>Trades</span><span className="muted small">klik voor bewijs per regel</span></div>
        <div className="w-hist">
          {trades.map((t) => {
            const a = t.audit ?? [], bad = a.filter((x) => !x.ok).length, f = t.fill;
            const st = t.status === "settled" ? [t.bonus ? "bonus · beide raak" : N(t.pnl) >= 0 ? "afgewikkeld · winst" : "afgewikkeld · verlies", N(t.pnl) >= 0 ? "ok" : "bad"] : ["wacht op uitslag", "warn"];
            return (
              <details key={t.id} className="h-row">
                <summary>
                  <span className="num h-time">{new Date(t.created_at).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}</span>
                  <span className={`w-pill ${st[1]}`}>{st[0]}{t.mismatch ? " · ⚠" : ""}</span>
                  <span className="h-legs small">{COIN[t.asset]?.n} {t.pairs}× JA ≥ {money(t.a_strike)} ({f ? PN[f.a.plat] : ""}) + NEE ≥ {money(t.b_strike)} ({f ? PN[f.b.plat] : ""}) = {ct(f?.combined)}</span>
                  <span className="num h-pair">{t.pairs ? ct(N(t.invested) / N(t.pairs)) : "–"}</span>
                  <span className="small h-win">{t.a_result ? `JA ${t.a_result === "yes" ? "✓" : "✕"} · NEE ${t.b_result === "no" ? "✓" : "✕"}` : `over ${left(t.settle_at, now)}`}</span>
                  <span className={`num h-pnl ${cls(t.pnl ?? t.net_expected)}`}>{t.pnl !== null ? usd(t.pnl, true) : <span className="muted">≥ {usd(t.net_expected, true)}</span>}</span>
                  <span className={`small h-audit ${bad ? "neg" : a.length ? "pos" : "muted"}`}>{a.length ? (bad ? `✕ ${bad} fout` : `✓ ${a.length}/${a.length}`) : ""}</span>
                </summary>
                <div className="h-detail">
                  {f ? <div className="small" style={{ marginBottom: 6 }}>JA {f.a.shares} × {ct(f.a.avg)} op {PN[f.a.plat]} ({usd(f.a.cost)} + {usd(f.a.fees)} kosten) · NEE {f.b.shares} × {ct(f.b.avg)} op {PN[f.b.plat]} ({usd(f.b.cost)} + {usd(f.b.fees)} kosten) · beide tegelijk verstuurd{f.rehedge_note ? ` · ${f.rehedge_note}` : ""}</div> : null}
                  {a.length ? <ul className="w-checks">{a.map((x, i) => <li key={i} className={x.ok ? "ok" : "bad"}><b>{x.ok ? "✓" : "✕"} {x.rule}</b><span>{x.detail}</span></li>)}</ul> : null}
                </div>
              </details>
            );
          })}
          {!trades.length ? <div className="pad muted small">Nog geen trades. De bot koopt pas als JA (laag) + NEE (hoog) samen ≤ {ct(cfg.maxCombined, 0)} is én na alle kosten ≥ {ct(cfg.minNet)} winst per paar geeft.</div> : null}
        </div>
      </div>
    </div>
  );
}
