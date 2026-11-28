// Onderdelen voor het cross-platform dashboard (Polymarket ↔ Kalshi). Alleen weergave; data komt van de pagina.
import type { ReactNode } from "react";
import type { CrossExec, CrossMarket, CrossOpp, TrackStat } from "@/lib/db";

export const usd = (v: number | null | undefined, sign = false) =>
  v === null || v === undefined ? "–" : `${Number(v) < 0 ? "−" : sign && Number(v) > 0 ? "+" : ""}$${Math.abs(Number(v)).toFixed(2)}`;
export const cents = (v: number | null | undefined) => (v === null || v === undefined ? "–" : `${(Number(v) * 100).toFixed(1)}¢`);
export const pc = (v: number | null | undefined) => (v === null || v === undefined ? "–" : `${(Number(v) * 100).toFixed(2)}%`);
export const cls = (v: number | null | undefined) => (v === null || v === undefined || Number(v) === 0 ? "" : Number(v) > 0 ? "pos" : "neg");
export const ago = (s: string | null | undefined) => {
  if (!s) return "–";
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(s)) / 1000));
  return sec < 90 ? `${sec}s` : sec < 5400 ? `${Math.round(sec / 60)} min` : sec < 172800 ? `${Math.round(sec / 3600)} uur` : `${Math.round(sec / 86400)} d`;
};
export const when = (s: string | null) =>
  s ? new Date(s).toLocaleString("nl-NL", { timeZone: "America/New_York", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "–";

export const STRAT_NL: Record<string, string> = {
  pm_yes_k_no: "JA Polymarket + NEE Kalshi", pm_no_k_yes: "NEE Polymarket + JA Kalshi",
  pm_yes_k_yes: "JA Polymarket + JA Kalshi", pm_no_k_no: "NEE Polymarket + NEE Kalshi",
  pm_internal: "JA + NEE op Polymarket", kalshi_internal: "JA + NEE op Kalshi",
};
export const MATCH_NL: Record<string, string> = {
  candidate: "kandidaat", ai_checked: "AI-gecontroleerd", approved: "door jou goedgekeurd", experimental: "🧪 experimenteel", rejected: "afgekeurd", expired: "verlopen",
};
export const EXEC_NL: Record<string, string> = {
  detected: "gevonden", validated: "gecontroleerd", ready: "klaar", leg_a_pending: "kant A bezig", leg_a_filled: "kant A gevuld",
  leg_b_pending: "kant B bezig", hedged: "afgedekt", partially_filled: "deels gevuld", unhedged: "ONGEDEKT", failed: "mislukt",
  expired: "verlopen", settled: "afgewikkeld",
};
const PF = (p: string | null) => (p === "polymarket" ? "Polymarket" : p === "kalshi" ? "Kalshi" : "–");
const CHECK_NL: Record<string, string> = {
  event: "gebeurtenis", outcome: "uitkomst", deadline: "deadline", measurement: "meetmethode", source: "bron", edge_cases: "uitzonderingen",
};

export function Panel({ title, hint, accent, count, children, className = "" }: {
  title: string; hint?: React.ReactNode; accent?: string; count?: number | string; children: React.ReactNode; className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      <div className="panel-head">
        <span className="ph-title">{accent ? <i className="acc" style={{ background: accent }} /> : null}{title}
          {count !== undefined ? <span className="badge">{count}</span> : null}</span>
        {hint ? <span className="hint">{hint}</span> : null}
      </div>
      {children}
    </section>
  );
}
export const Empty = ({ children }: { children: React.ReactNode }) => <div className="empty">{children}</div>;

// ---------------------------------------------------------------- kansen

export function OppTable({ opps, compact = false }: { opps: CrossOpp[]; compact?: boolean }) {
  if (!opps.length) {
    return <Empty>Nog geen kansen. Eerst moeten markten op beide platforms gekoppeld en gecontroleerd zijn; daarna vergelijkt BYTE elke 2 minuten de orderboeken.</Empty>;
  }
  return (
    <div className="wrap"><table className="table">
      <thead><tr>
        <th>Gebeurtenis</th><th>Wat kopen</th><th>Prijzen</th><th>Gecombineerd</th>
        {compact ? null : <><th>Bruto</th><th>Kosten</th><th>Slippage</th></>}
        <th>Netto</th><th>ROI</th>{compact ? null : <><th>Paren</th><th>Liquiditeit</th></>}<th>Update</th><th>Besluit</th>
      </tr></thead>
      <tbody>{opps.map((o) => {
        const m = o.pm_cross_markets;
        const over = o.combined_price !== null && o.max_combined !== null && Number(o.combined_price) > Number(o.max_combined);
        return (<tr key={o.id}>
          <td className="q small">
            {o.track === "experimental" ? <div><span className="tag exp">🧪 Experimental · niet gegarandeerd</span></div> : null}
            <div>{m?.pm_question ?? o.key}</div>
            {m?.kalshi_title ? <div className="reason">Kalshi: {m.kalshi_title}</div> : null}
            {m && !compact ? <div className="chips" style={{ marginTop: 4 }}>
              <span className={`tag ${m.matching_status === "approved" ? "ok" : ""}`}>{MATCH_NL[m.matching_status] ?? m.matching_status}</span>
              {m.contract_validation?.lenient ? <span className="tag bad">⚠ uitzonderingsregels verschillen</span> : null}
            </div> : null}
          </td>
          <td className="small">{STRAT_NL[o.strategy] ?? o.strategy}</td>
          <td className="num small">
            {o.best_polymarket_price !== null ? <div>PM {cents(o.best_polymarket_price)}</div> : null}
            {o.best_kalshi_price !== null ? <div>K {cents(o.best_kalshi_price)}</div> : null}
          </td>
          <td className={`num ${over ? "neg" : "pos"}`}>{cents(o.combined_price)}<div className="muted small">max {cents(o.max_combined)}</div></td>
          {compact ? null : <>
            <td className={`num ${cls(o.gross_profit)}`}>{usd(o.gross_profit, true)}</td>
            <td className="num">{o.estimated_fees === null ? <span className="neg">onbekend</span> : usd(o.estimated_fees)}</td>
            <td className="num">{cents(o.slippage)}</td>
          </>}
          <td className={`num ${cls(o.net_profit)}`}>{usd(o.net_profit, true)}<div className="muted small">{usd(o.net_profit_per_pair, true)}/paar</div></td>
          <td className={`num ${cls(o.net_roi)}`}>{pc(o.net_roi)}</td>
          {compact ? null : <>
            <td className="num">{o.executable_quantity ?? 0}</td>
            <td className="num small">
              {o.liquidity_polymarket !== null ? <div>PM {Math.round(Number(o.liquidity_polymarket))}</div> : null}
              {o.liquidity_kalshi !== null ? <div>K {Math.round(Number(o.liquidity_kalshi))}</div> : null}
            </td>
          </>}
          <td className="num small dim">{ago(o.last_seen)}</td>
          <td className="small" style={{ minWidth: 170 }}>
            {o.decision === "approved"
              ? <><span className="tag ok">goedgekeurd</span>{o.status === "acted" ? <span className="tag" style={{ marginLeft: 4 }}>uitgevoerd</span> : null}</>
              : <span className="tag bad">afgewezen</span>}
            {o.reasons?.length ? <div className="reason">{o.reasons.join(" · ")}</div> : <div className="reason">Alle regels gehaald.</div>}
          </td>
        </tr>);
      })}</tbody>
    </table></div>
  );
}

// ---------------------------------------------------------------- posities

const expNet = (e: CrossExec) => Number(e.expected_payout ?? 0) - Number(e.total_cost ?? 0) - Number(e.total_fees ?? 0);

function ExpTag({ e }: { e: CrossExec }) {
  if (e.track !== "experimental") return null;
  return (<div className="chips" style={{ marginBottom: 3 }}>
    <span className="tag exp" title={e.risk_label ?? ""}>🧪 Experimental · niet gegarandeerd</span>
    {e.outcome_mismatch ? <span className="tag bad">⚠ contracten wikkelden verschillend af</span> : null}
  </div>);
}

export function OpenTable({ list }: { list: CrossExec[] }) {
  if (!list.length) return <Empty>Geen open posities.</Empty>;
  return (
    <div className="wrap"><table className="table">
      <thead><tr><th>Gebeurtenis</th><th>Posities</th><th>Investering</th><th>Kosten</th><th>Status</th><th>Ongedekt</th><th>Verwachte uitbetaling</th><th>Verwacht netto</th></tr></thead>
      <tbody>{list.map((e) => (<tr key={e.group_id}>
        <td className="q small"><ExpTag e={e} />{e.pm_cross_markets?.pm_question ?? e.group_id}<div className="reason">geopend {when(e.created_at)} NY</div></td>
        <td className="num small">{e.pm_cross_trades.map((t) => (
          <div key={t.id}>{t.action === "sell" ? "verkocht " : ""}{t.side === "yes" ? "JA" : "NEE"} {PF(t.platform)}: {Number(t.shares)} @ {cents(t.entry_price)}</div>
        ))}</td>
        <td className="num">{usd(e.total_cost)}</td>
        <td className="num">{usd(e.total_fees)}</td>
        <td><span className={`tag ${e.execution_status === "hedged" ? "ok" : e.execution_status === "unhedged" ? "bad" : ""}`}>{EXEC_NL[e.execution_status] ?? e.execution_status}</span>
          {e.error_message ? <div className="reason">{e.error_message}</div> : null}</td>
        <td className={`num ${e.unhedged_shares ? "neg" : ""}`}>{e.unhedged_shares ? `${e.unhedged_shares} (${PF(e.unhedged_platform)})` : "0"}</td>
        <td className="num">{usd(e.expected_payout)}</td>
        <td className={`num ${cls(expNet(e))}`}>{usd(expNet(e), true)}<div className="muted small">nog niet zeker</div></td>
      </tr>))}</tbody>
    </table></div>
  );
}

export function HistoryTable({ list }: { list: CrossExec[] }) {
  if (!list.length) return <Empty>Nog geen afgeronde combinaties.</Empty>;
  return (
    <div className="wrap"><table className="table">
      <thead><tr><th>Gebeurtenis</th><th>Status</th><th>Geïnvesteerd</th><th>Resultaat</th><th>Afgerond</th><th>Bijzonderheden</th></tr></thead>
      <tbody>{list.map((e) => (<tr key={e.group_id}>
        <td className="q small"><ExpTag e={e} />{e.pm_cross_markets?.pm_question ?? e.group_id}</td>
        <td><span className={`tag ${e.execution_status === "settled" ? "ok" : "bad"}`}>{EXEC_NL[e.execution_status] ?? e.execution_status}</span></td>
        <td className="num">{usd(Number(e.total_cost ?? 0) + Number(e.total_fees ?? 0))}</td>
        <td className={`num ${cls(e.pnl)}`}>{usd(e.pnl, true)}</td>
        <td className="num small dim">{when(e.settled_at ?? e.created_at)}</td>
        <td className="small dim">{e.error_message ?? ""}</td>
      </tr>))}</tbody>
    </table></div>
  );
}

// ---------------------------------------------------------------- koppelingen

export function PairsTable({ list, showChecks = false }: { list: CrossMarket[]; showChecks?: boolean }) {
  if (!list.length) return <Empty>Nog niets in deze lijst.</Empty>;
  return (
    <div className="wrap"><table className="table"><tbody>{list.map((p) => {
      const checks = p.contract_validation?.checks;
      return (<tr key={p.id}>
        <td className="q small"><div>{p.pm_question}</div><div className="reason">Kalshi: {p.kalshi_title}</div>
          {showChecks && checks ? <div className="chips" style={{ marginTop: 5 }}>
            {Object.entries(checks).map(([k, v]) => (
              <span key={k} className={`tag ${v?.ok ? "ok" : "bad"}`} title={v?.note}>{v?.ok ? "✓" : "✗"} {CHECK_NL[k] ?? k}</span>
            ))}
          </div> : null}
        </td>
        <td style={{ width: 160 }}>
          <span className={`tag ${p.matching_status === "rejected" ? "bad" : p.matching_status === "approved" || p.matching_status === "ai_checked" ? "ok" : ""}`}>{MATCH_NL[p.matching_status]}</span>
          {p.matching_confidence !== null ? <div className="reason">zekerheid {Math.round(Number(p.matching_confidence) * 100)}%</div> : null}
          {p.contract_validation?.lenient ? <div className="reason neg">⚠ uitzonderingsregels verschillen</div> : null}
        </td>
        <td className="small dim">{p.matching_reason ?? "Nog niet gecontroleerd."}<div className="reason">{when(p.checked_at ?? p.updated_at)} NY</div></td>
      </tr>);
    })}</tbody></table></div>
  );
}

// ---------------------------------------------------------------- market discovery & matching

export const CAT_NL: Record<string, string> = {
  different_event: "Andere gebeurtenis", different_type: "Andere soort markt", different_threshold: "Ander drempelbedrag",
  different_deadline: "Andere deadline/dag", different_timezone: "Andere tijdzone", different_source: "Andere prijs-/resultaatbron",
  different_measurement: "Andere meetmethode/-moment", different_rules: "Uitzonderingsregels verschillen (uitstel, afgelasting)",
  no_complementary: "Geen complementaire uitkomsten", insufficient_info: "Onvoldoende informatie", low_confidence: "AI-zekerheid te laag",
  not_equivalent: "Contractvoorwaarden niet gelijk", onbekend: "Onbekend",
};

export type Discovery = { last: Record<string, number | string>; total: Record<string, number>; updated_at: string };
export type MatchStat = { status: string; stage: string; n: number; ai_cost: number };
export type MatchAi = { purpose: string; n: number; cost: number; n_today: number; cost_today: number };

export function ReasonBars({ rows, active }: { rows: { category: string; n: number }[]; active?: string }) {
  if (!rows.length) return <Empty>Nog geen afwijzingen.</Empty>;
  const max = Math.max(...rows.map((r) => r.n));
  return (
    <div className="reasons">
      {rows.sort((a, b) => b.n - a.n).map((r) => (
        <a key={r.category} className={`reason-row ${active === r.category ? "on" : ""}`} href={`/?tab=matching&cat=${r.category}#afgewezen`}>
          <span>{CAT_NL[r.category] ?? r.category}</span>
          <span className="rbar"><i style={{ width: `${(r.n / max) * 100}%` }} /></span>
          <b className="num">{r.n}</b>
        </a>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- strict vs experimental

export function TrackCompare({ rows }: { rows: TrackStat[] }) {
  const S = rows.find((r) => r.track === "strict"), E = rows.find((r) => r.track === "experimental");
  if (!S || !E) return <Empty>Nog geen gegevens.</Empty>;
  const roi = (r: TrackStat) => Number(r.invested_settled) > 0 ? `${((Number(r.net_realized) / Number(r.invested_settled)) * 100).toFixed(2)}%` : "–";
  const line: [string, (r: TrackStat) => ReactNode, string?][] = [
    ["Koppelingen", (r) => r.pairs],
    ["Kansen goedgekeurd", (r) => r.approved, "zelfde winst- en risicoregels"],
    ["Paper-groepen", (r) => `${r.groups} (${r.open_groups} open)`],
    ["Afgewikkeld", (r) => `${r.settled} (${r.wins} winst · ${r.losses} verlies)`],
    ["Winst", (r) => <span className="pos">{usd(r.profit)}</span>],
    ["Verlies", (r) => <span className="neg">{usd(r.loss)}</span>],
    ["Netto gerealiseerd", (r) => <span className={cls(r.net_realized)}>{usd(r.net_realized, true)}</span>],
    ["ROI (afgewikkeld)", roi],
    ["Verwacht netto (open)", (r) => usd(r.net_expected_open, true)],
    ["Verschillend afgewikkeld", (r) => r.mismatches ? <span className="neg">{r.mismatches}</span> : "0", "uitslagen kwamen niet overeen"],
  ];
  return (
    <div className="wrap"><table className="table">
      <thead><tr><th></th><th>Strict Arbitrage<div className="muted small">gegarandeerd, contracten gelijk</div></th>
        <th>🧪 Experimental<div className="muted small">alleen paper · uitzonderingsregels verschillen</div></th></tr></thead>
      <tbody>{line.map(([k, f, h]) => (<tr key={k}>
        <td className="small">{k}{h ? <div className="muted small">{h}</div> : null}</td>
        <td className="num">{f(S)}</td><td className="num">{f(E)}</td>
      </tr>))}
        <tr><td className="small">Extra kansen door Experimental</td><td className="num dim">–</td>
          <td className="num"><b>+{E.approved}</b>{S.approved ? <span className="muted small"> ({Math.round((E.approved / S.approved) * 100)}% van Strict)</span> : null}</td></tr>
      </tbody>
    </table></div>
  );
}
