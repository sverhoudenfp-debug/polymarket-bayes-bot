"use client";
// Strategie 3: Polymarket ↔ Kalshi. Koopt JA op het ene platform en NEE op het andere voor dezelfde gebeurtenis,
// alleen als beide samen ≤ 99¢ kosten én er na alle kosten winst overblijft. Geen sport/esports. Alleen-lezen weergave.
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

export type XaStats = {
  reset_at: string; bankroll: number; balance: number; cash_free: number; pairs_strict: number; pairs_experimental: number; candidates: number;
  opportunities_seen: number; opportunities_ok: number; groups: number; open_groups: number; settled: number; wins: number; losses: number;
  pnl: number; expected_open: number; invested_settled: number; avg_combined: number | null; best_combined_24h: number | null; fees_paid?: number;
};
export type XPair = {
  id: number; pm_question: string | null; kalshi_title: string | null; kalshi_market_id: string; polymarket_market_id: string;
  matching_status: string; market_type: string | null; best_combined: number | null; price_at: string | null; pm_end: string | null; kalshi_close: string | null;
};
export type XOpp = {
  id: number; cross_market_id: number | null; strategy: string; track: string; combined_price: number | null; max_combined: number | null;
  polymarket_price: number | null; kalshi_price: number | null; polymarket_side: string | null; kalshi_side: string | null;
  executable_quantity: number | null; net_profit: number | null; net_profit_per_pair: number | null; net_roi: number | null; estimated_fees: number | null;
  decision: string; reasons: string[] | null; first_seen: string; last_seen: string; times_seen: number | null;
};
type XTrade = { leg: string; platform: string; side: string; action: string; entry_price: number | null; shares: number; stake: number; fees: number; status: string; pnl: number | null };
export type XExec = {
  group_id: string; cross_market_id: number | null; execution_status: string; track: string; planned_pairs: number | null; hedged_pairs: number | null;
  total_cost: number | null; total_fees: number | null; expected_payout: number | null; pnl: number | null; created_at: string; settled_at: string | null;
  error_message: string | null; pm_cross_trades?: XTrade[];
};

const N = (x: unknown) => Number(x ?? 0);
const ct = (x: number | null | undefined) => (x === null || x === undefined ? "–" : `${(Number(x) * 100).toFixed(1)}¢`);
const usd = (x: number | null | undefined, sign = false) => {
  if (x === null || x === undefined) return "–";
  const v = Number(x), s = sign ? (v > 0 ? "+" : v < 0 ? "−" : "") : v < 0 ? "−" : "";
  return `${s}$${Math.abs(v).toFixed(2)}`;
};
const cls = (x: number | null | undefined) => (!x ? "" : Number(x) > 0 ? "pos" : "neg");
const ago = (iso: string | null, now: number) => {
  if (!iso) return "–";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 90 ? `${s} s geleden` : s < 5400 ? `${Math.round(s / 60)} min geleden` : s < 172800 ? `${Math.round(s / 3600)} uur geleden` : `${Math.round(s / 86400)} d geleden`;
};
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleString("nl-NL", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "–");
const px = (x: number | null) => (N(x) > 0 ? ct(x) : "geen aanbod");
const PF = (p: string | null) => (p === "polymarket" ? "Polymarket" : p === "kalshi" ? "Kalshi" : "–");
const SIDE = (s: string | null) => (s === "yes" ? "JA" : s === "no" ? "NEE" : "–");
const EXEC: Record<string, [string, string]> = {
  detected: ["gevonden", ""], validated: ["gecontroleerd", ""], ready: ["klaar", ""], leg_a_pending: ["kant A bezig", "warn"], leg_a_filled: ["kant A gevuld", "warn"],
  leg_b_pending: ["kant B bezig", "warn"], hedged: ["afgedekt · wacht op uitslag", "ok"], partially_filled: ["deels gevuld", "warn"], unhedged: ["ONGEDEKT", "bad"],
  failed: ["mislukt", "skip"], expired: ["verlopen", "skip"], settled: ["afgewikkeld", ""],
};
const PAIRS_Q = "pm_cross_markets?select=id,pm_question,kalshi_title,kalshi_market_id,polymarket_market_id,matching_status,market_type,best_combined,price_at,pm_end,kalshi_close"
  + "&matching_status=in.(approved,ai_checked,experimental)&order=best_combined.asc.nullslast&limit=80";

export default function CrossBoard({ stats, maxCombined, minProfit, minRoi, enabled, init, maxHours = 48 }: {
  stats: XaStats | null; maxCombined: number; minProfit: number; minRoi: number; enabled: boolean; maxHours?: number;
  init: { pairs: XPair[]; opps: XOpp[]; execs: XExec[] };
}) {
  const [pairs, setPairs] = useState(init.pairs);
  const [opps, setOpps] = useState(init.opps);
  const [execs, setExecs] = useState(init.execs);
  const [now, setNow] = useState(0);
  const resetAt = stats?.reset_at ?? "1970-01-01T00:00:00Z";

  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const load = async () => {
      const [p, o, e] = await Promise.all([
        get<XPair[]>(PAIRS_Q),
        get<XOpp[]>(`pm_cross_opportunities?select=*&last_seen=gte.${encodeURIComponent(resetAt)}&order=last_seen.desc&limit=60`),
        get<XExec[]>(`pm_cross_execution?select=*,pm_cross_trades(*)&created_at=gte.${encodeURIComponent(resetAt)}&order=created_at.desc&limit=200`),
      ]);
      if (p) setPairs(p); if (o) setOpps(o); if (e) setExecs(e);
    };
    load();
    const t = setInterval(load, 6000);
    return () => clearInterval(t);
  }, [resetAt]);

  useNewEvents(execs, (e) => {
    const out: [string, { kind: "buy" | "win" | "loss" | "warn"; title: string; sub?: string; value?: string }][] = [];
    const q = (e.cross_market_id ? pairs.find((p) => p.id === e.cross_market_id)?.pm_question : null) ?? `paar #${e.cross_market_id}`;
    out.push([`${e.group_id}n`, { kind: "buy", title: `Nep-trade: ${e.hedged_pairs ?? 0} paren gekocht`, sub: q.slice(0, 80), value: usd(N(e.expected_payout) - N(e.total_cost) - N(e.total_fees), true) }]);
    if (e.execution_status === "settled") out.push([`${e.group_id}s`, { kind: N(e.pnl) >= 0 ? "win" : "loss", title: N(e.pnl) >= 0 ? "Winst" : "Verlies", sub: q.slice(0, 80), value: usd(e.pnl, true) }]);
    return out;
  }, now > 0);
  if (!now) return <div className="w-boot"><span className="w-logo">PK</span> Strategie laden…</div>;

  const s = stats ?? ({} as XaStats);
  const bank = N(s.bankroll ?? 1000);
  const pairById = new Map(pairs.map((p) => [p.id, p]));
  const soon = (p: XPair) => { const e = Date.parse(p.pm_end ?? ""); return Number.isFinite(e) && e <= now + maxHours * 3600_000; };
  const active = pairs.filter(soon), later = pairs.filter((p) => !soon(p));
  const lastScan = active.reduce((m, p) => Math.max(m, p.price_at ? Date.parse(p.price_at) : 0), 0);
  const live = enabled && lastScan > 0 && now - lastScan < 10 * 60_000;
  const winRate = N(s.settled) ? Math.round((N(s.wins) / N(s.settled)) * 100) : null;
  const facts = [
    { l: "Verwacht (open)", v: usd(N(s.expected_open), true), c: cls(N(s.expected_open)) },
    { l: "Open trades", v: String(s.open_groups ?? 0) },
    { l: "Winst / verlies", v: `${s.wins ?? 0} / ${s.losses ?? 0}${winRate !== null ? ` (${winRate}%)` : ""}` },
    { l: `Gevolgd (sluit < ${maxHours} u)`, v: `${active.length} · later ${later.length}` },
    { l: "Goede kansen", v: `${s.opportunities_ok ?? 0} van ${s.opportunities_seen ?? 0}` },
    { l: "Beste paar 24 uur", v: ct(s.best_combined_24h), c: s.best_combined_24h !== null && N(s.best_combined_24h) <= maxCombined ? "pos" : "" },
  ];
  const settled = execs.filter((e) => e.execution_status === "settled" && e.settled_at).sort((a, b) => Date.parse(a.settled_at!) - Date.parse(b.settled_at!));

  return (
    <div className="w-board">
      <Hero name="Strategie 5 · alle markten Polymarket ↔ Kalshi (geen sport, geen crypto)" accent="#22d37a" balance={N(s.balance ?? bank)} start={bank} pnl={N(s.pnl)} facts={facts}
        pts={(() => { let c = 0; return settled.map((e) => ({ t: Date.parse(e.settled_at!), v: (c += N(e.pnl)), d: N(e.pnl), label: (e.cross_market_id ? pairById.get(e.cross_market_id)?.pm_question : null) ?? undefined })); })()} />

      <div className="w-timer">
        <span className={`w-pill fixed ${live ? "ok" : enabled ? "warn" : "bad"}`}><i className={`w-dot ${live ? "live" : ""}`} />{!enabled ? "UIT" : live ? "LIVE" : "WACHT"}</span>
        <span>Laatste prijscontrole <b className="num">{lastScan ? ago(new Date(lastScan).toISOString(), now) : "nog niet"}</b> <span className="muted hide-sm">· ±elke 2 s, alleen markten die binnen {maxHours} uur sluiten</span></span>
        <span />
        <span className="muted small">{s.candidates ?? 0} in de wachtrij</span>
      </div>

      <section className="x-grid">
        <div className="w-card">
          <div className="c-head"><span>Gevolgde paren — prijs nu ({active.length})</span><span className="muted small">goedkoopste eerst · lijn = {ct(maxCombined)}</span></div>
          <ul className="x-list">
            {[...active, ...later].map((p) => {
              const isLater = !soon(p);
              const c = p.best_combined === null ? null : Number(p.best_combined);
              const ok = c !== null && c <= maxCombined + 1e-9;
              const lo = 0.9, hi = 1.1, pos = (v: number) => Math.max(2, Math.min(100, ((v - lo) / (hi - lo)) * 100));
              return (
                <li key={p.id} className="x-item" style={isLater ? { opacity: 0.45 } : undefined}>
                  <div className="x-q">{p.pm_question ?? p.polymarket_market_id} <div className="muted">Kalshi: {p.kalshi_title ?? p.kalshi_market_id}</div></div>
                  {c !== null ? <div className="x-bar"><i className={ok ? "ok" : ""} style={{ width: `${pos(c)}%` }} /><em style={{ left: `${pos(maxCombined)}%` }} /></div> : null}
                  <div className="x-meta">
                    <span className={`w-pill ${p.matching_status === "experimental" ? "warn" : "ok"}`}>{p.matching_status === "experimental" ? "experimenteel" : "strikt"}</span>
                    <b className={`num ${ok ? "pos" : ""}`}>{c === null ? "nog geen prijs" : `paar ${ct(c)}`}</b>
                    {c !== null ? <span>{ok ? "binnen de grens" : `${((c - maxCombined) * 100).toFixed(1)}¢ te duur`}</span> : null}
                    <span className="muted">· {ago(p.price_at, now)} · sluit {day(p.kalshi_close ?? p.pm_end)}</span>
                  </div>
                </li>
              );
            })}
            {!pairs.length ? <li className="x-item muted">Nog geen goedgekeurde paren. De bot zoekt elke 10 minuten nieuwe (geen sport) en laat de AI ze controleren.</li> : null}
          </ul>
        </div>

        <div className="w-col">
          <div className="w-card">
            <div className="c-head"><span>Trechter sinds de reset</span><span className="muted small">{day(resetAt)}</span></div>
            <div className="x-funnel">
              <div><b>{s.candidates ?? 0}</b><span>kandidaten</span></div>
              <div><b>{N(s.pairs_strict) + N(s.pairs_experimental)}</b><span>paren</span></div>
              <div><b>{s.opportunities_ok ?? 0}</b><span>goede kansen</span></div>
              <div><b>{s.groups ?? 0}</b><span>nep-trades</span></div>
            </div>
          </div>
          <div className="w-card w-feed">
            <div className="c-head"><span>Laatst bekeken kansen</span><span className="muted small">nieuwste boven</span></div>
            <ul>{opps.slice(0, 30).map((o) => {
              const p = o.cross_market_id ? pairById.get(o.cross_market_id) : undefined;
              const ok = o.decision === "approved";
              return (
                <li key={o.id} className={`w-ev ${ok ? "ok" : "skip"} ${now - Date.parse(o.last_seen) < 15_000 ? "fresh" : ""}`}>
                  <span className="w-ev-i">{ok ? "✓" : "·"}</span>
                  <div>
                    <div className="w-ev-t">{ok ? "Goedgekeurd" : "Afgewezen"}: {SIDE(o.polymarket_side)} PM {px(o.polymarket_price)} + {SIDE(o.kalshi_side)} Kalshi {px(o.kalshi_price)}{N(o.combined_price) ? <> = <b>{ct(o.combined_price)}</b></> : null}
                      {ok ? <span className="pos"> · {usd(o.net_profit, true)}</span> : null}</div>
                    <div className="w-ev-s">{ago(o.last_seen, now)}{p?.pm_question ? ` · ${p.pm_question.slice(0, 70)}` : ""}{!ok && o.reasons?.length ? ` · ${o.reasons[0]}` : ""}</div>
                  </div>
                </li>
              );
            })}{!opps.length ? <li className="muted">Nog geen kansen bekeken sinds de reset.</li> : null}</ul>
          </div>
        </div>
      </section>

      <div className="w-card">
        <div className="c-head"><span>Nep-trades</span><span className="muted small">klik voor beide kanten</span></div>
        {execs.map((e) => {
          const [t, c] = e.execution_status === "settled" ? [N(e.pnl) >= 0 ? "afgewikkeld · winst" : "afgewikkeld · verlies", N(e.pnl) >= 0 ? "ok" : "bad"] : EXEC[e.execution_status] ?? [e.execution_status, ""];
          const p = e.cross_market_id ? pairById.get(e.cross_market_id) : undefined;
          const exp = N(e.expected_payout) - N(e.total_cost) - N(e.total_fees);
          return (
            <details key={e.group_id} className="x-exec">
              <summary>
                <span className="num small">{day(e.created_at)}</span>
                <span className="small" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p?.pm_question ?? `paar #${e.cross_market_id}`}</span>
                <span className={`w-pill ${c} hide-sm`}>{t}</span>
                <span className={`num ${cls(e.execution_status === "settled" ? e.pnl : exp)}`}>{e.execution_status === "settled" ? usd(e.pnl, true) : <span className="muted">≈ {usd(exp, true)}</span>}</span>
              </summary>
              <div className="x-legs">
                <div>{e.hedged_pairs ?? 0} van {e.planned_pairs ?? 0} paren · kosten {usd(N(e.total_cost))} + {usd(N(e.total_fees))} fees · uitbetaling {usd(e.expected_payout)} · {e.track === "experimental" ? "experimenteel" : "strikt"}</div>
                {(e.pm_cross_trades ?? []).map((x, i) => (
                  <div key={i}>{x.action === "sell" ? "Verkocht" : "Gekocht"} {x.shares} × {SIDE(x.side)} op {PF(x.platform)} à {ct(x.entry_price)} ({usd(N(x.stake))} + {usd(N(x.fees))} kosten){x.pnl !== null ? ` → ${usd(x.pnl, true)}` : ""}</div>
                ))}
                {e.error_message ? <div className="neg">{e.error_message}</div> : null}
              </div>
            </details>
          );
        })}
        {!execs.length ? <div className="pad muted small">Nog geen nep-trades sinds de reset. Zodra een paar onder {ct(maxCombined)} komt én na kosten winst geeft, koopt de bot beide kanten (paper).</div> : null}
      </div>

    </div>
  );
}
