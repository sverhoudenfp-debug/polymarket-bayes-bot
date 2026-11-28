// Dashboard-sectie: cross-platform arbitrage (Polymarket ↔ Kalshi). Alleen lezen; aanpassen via /instellingen.
import { q, type CrossExec, type CrossMarket, type CrossOpp, type CrossStats, type CrossTrade, type Settings } from "@/lib/db";

const usd = (v: number | null | undefined, sign = false) =>
  v === null || v === undefined ? "–" : `${Number(v) < 0 ? "−" : sign && Number(v) > 0 ? "+" : ""}$${Math.abs(Number(v)).toFixed(2)}`;
const c = (v: number | null | undefined) => (v === null || v === undefined ? "–" : `${(Number(v) * 100).toFixed(1)}¢`);
const pc = (v: number | null | undefined) => (v === null || v === undefined ? "–" : `${(Number(v) * 100).toFixed(2)}%`);
const cls = (v: number | null | undefined) => (v === null || v === undefined || Number(v) === 0 ? "" : Number(v) > 0 ? "pos" : "neg");
const ago = (s: string) => {
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(s)) / 1000));
  return sec < 90 ? `${sec}s` : sec < 5400 ? `${Math.round(sec / 60)}m` : `${Math.round(sec / 3600)}u`;
};
const when = (s: string | null) =>
  s ? new Date(s).toLocaleString("nl-NL", { timeZone: "America/New_York", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "–";

const STRAT_NL: Record<string, string> = {
  pm_yes_k_no: "JA Polymarket + NEE Kalshi", pm_no_k_yes: "NEE Polymarket + JA Kalshi",
  pm_yes_k_yes: "JA Polymarket + JA Kalshi", pm_no_k_no: "NEE Polymarket + NEE Kalshi",
  pm_internal: "JA + NEE op Polymarket", kalshi_internal: "JA + NEE op Kalshi",
};
const MATCH_NL: Record<string, string> = {
  candidate: "kandidaat", ai_checked: "AI-gecontroleerd", approved: "door jou goedgekeurd", rejected: "afgekeurd", expired: "verlopen",
};
const EXEC_NL: Record<string, string> = {
  detected: "gevonden", validated: "gecontroleerd", ready: "klaar", leg_a_pending: "kant A bezig", leg_a_filled: "kant A gevuld",
  leg_b_pending: "kant B bezig", hedged: "afgedekt", partially_filled: "deels gevuld", unhedged: "ONGEDEKT", failed: "mislukt",
  expired: "verlopen", settled: "afgewikkeld",
};
const PF = (p: string | null) => (p === "polymarket" ? "Polymarket" : p === "kalshi" ? "Kalshi" : "–");

export default async function CrossSection() {
  const since = new Date(Date.now() - 30 * 60_000).toISOString();
  const [settingsRows, statsRows, opps, execs, pairs, settledTrades] = await Promise.all([
    q<Settings>("pm_settings", "select=xa_enabled,xa_kill_switch,xa_max_combined,xa_min_roi,xa_min_profit_per_pair,xa_paper_allow_ai_checked,xa_allow_edge_case_diff"),
    q<CrossStats>("pm_cross_stats", "select=*"),
    q<CrossOpp>("pm_cross_opportunities", `select=*,pm_cross_markets(pm_question,kalshi_title,matching_status,relation,contract_validation)&last_seen=gte.${since}&order=decision.asc,combined_price.asc.nullslast&limit=25`),
    q<CrossExec>("pm_cross_execution", "select=*,pm_cross_trades(*),pm_cross_markets(pm_question,kalshi_title)&order=created_at.desc&limit=20"),
    q<CrossMarket>("pm_cross_markets", "select=*&matching_status=in.(ai_checked,approved,rejected)&order=updated_at.desc&limit=15"),
    q<CrossTrade>("pm_cross_trades", "select=platform,pnl,status&status=eq.settled&limit=1000"),
  ]);
  const s = settingsRows[0] ?? {};
  const st = statsRows[0];
  const openEx = execs.filter((e) => !["settled", "failed", "expired"].includes(e.execution_status));
  const doneEx = execs.filter((e) => ["settled", "failed", "expired"].includes(e.execution_status));
  const perPf = (p: string) => settledTrades.filter((t) => t.platform === p).reduce((a, t) => a + Number(t.pnl ?? 0), 0);
  const roiSettled = st && Number(st.invested_settled) > 0 ? Number(st.net_realized) / Number(st.invested_settled) : null;

  return (
    <section className="panel xarb">
      <div className="panel-head">
        <span className="ph-title"><i className="acc" style={{ background: "#ff7ad9" }} />Polymarket ↔ Kalshi arbitrage</span>
        <span className="hint">
          {!s.xa_enabled ? <span className="tag bad">UIT</span> : s.xa_kill_switch ? <span className="tag bad">NOODSTOP</span> : <span className="tag ok">AAN · PAPER</span>}
          {" "}max {usd(Number(s.xa_max_combined ?? 0.97))} per paar · min ROI {pc(Number(s.xa_min_roi ?? 0.015))} · min {usd(Number(s.xa_min_profit_per_pair ?? 0.02))}/paar
          {" · "}<a href="/instellingen">instellingen →</a>
        </span>
      </div>

      {/* prestaties */}
      <div className="kpis flat">
        <div className="kpi"><div className="label">Kalshi-markten</div><div className="value">{st?.kalshi_markets ?? 0}</div><div className="sub">met handel, binnen horizon</div></div>
        <div className="kpi"><div className="label">Koppelingen</div><div className="value">{st?.matched ?? 0}</div><div className="sub">{st?.candidates ?? 0} nog te controleren</div></div>
        <div className="kpi"><div className="label">Kansen gezien</div><div className="value">{st?.opportunities ?? 0}</div><div className="sub">{st?.approved ?? 0} goedgekeurd · {st?.missed ?? 0} gemist</div></div>
        <div className="kpi"><div className="label">Nep-groepen</div><div className="value">{st?.groups ?? 0}</div><div className="sub">{st?.success ?? 0} gelukt · {st?.failed ?? 0} mislukt/deels</div></div>
        <div className="kpi"><div className="label">Verwacht netto</div><div className={`value ${cls(st?.net_expected)}`}>{usd(st?.net_expected, true)}</div><div className="sub">bruto {usd(st?.gross_expected, true)} · nog niet zeker</div></div>
        <div className="kpi"><div className="label">Gerealiseerd</div><div className={`value ${cls(st?.net_realized)}`}>{usd(st?.net_realized, true)}</div><div className="sub">ROI {pc(roiSettled)} · PM {usd(perPf("polymarket"), true)} · K {usd(perPf("kalshi"), true)}</div></div>
      </div>

      {/* live kansen */}
      <div className="subhead">Live kansen <span className="muted">(laatste 30 min · goedgekeurd eerst · per paar = 1 aandeel aan elke kant)</span></div>
      {opps.length ? (
        <div className="wrap"><table className="table">
          <thead><tr>
            <th>Gebeurtenis</th><th>Wat kopen</th><th>Prijzen</th><th>Gecombineerd</th><th>Bruto</th><th>Kosten</th><th>Slippage</th>
            <th>Netto</th><th>ROI</th><th>Paren</th><th>Liquiditeit</th><th>Update</th><th>Besluit</th>
          </tr></thead>
          <tbody>{opps.map((o) => {
            const m = o.pm_cross_markets;
            const over = o.combined_price !== null && o.max_combined !== null && Number(o.combined_price) > Number(o.max_combined);
            return (<tr key={o.id}>
              <td className="q small">
                <div>{m?.pm_question ?? o.key}</div>
                {m?.kalshi_title ? <div className="reason">Kalshi: {m.kalshi_title}</div> : null}
                {m ? <div className="chips" style={{ marginTop: 4 }}>
                  <span className={`tag ${m.matching_status === "approved" ? "ok" : ""}`}>{MATCH_NL[m.matching_status] ?? m.matching_status}</span>
                  {m.contract_validation?.lenient ? <span className="tag bad">⚠ uitzonderingsregels verschillen</span> : null}
                </div> : null}
              </td>
              <td className="small">{STRAT_NL[o.strategy] ?? o.strategy}</td>
              <td className="num small">
                {o.best_polymarket_price !== null ? <div>PM {c(o.best_polymarket_price)}</div> : null}
                {o.best_kalshi_price !== null ? <div>K {c(o.best_kalshi_price)}</div> : null}
              </td>
              <td className={`num ${over ? "neg" : "pos"}`}>{c(o.combined_price)}<div className="muted small">max {c(o.max_combined)}</div></td>
              <td className={`num ${cls(o.gross_profit)}`}>{usd(o.gross_profit, true)}</td>
              <td className="num">{o.estimated_fees === null ? <span className="neg">onbekend</span> : usd(o.estimated_fees)}</td>
              <td className="num">{c(o.slippage)}</td>
              <td className={`num ${cls(o.net_profit)}`}>{usd(o.net_profit, true)}<div className="muted small">{usd(o.net_profit_per_pair, true)}/paar</div></td>
              <td className={`num ${cls(o.net_roi)}`}>{pc(o.net_roi)}</td>
              <td className="num">{o.executable_quantity ?? 0}</td>
              <td className="num small">
                {o.liquidity_polymarket !== null ? <div>PM {Math.round(Number(o.liquidity_polymarket))}</div> : null}
                {o.liquidity_kalshi !== null ? <div>K {Math.round(Number(o.liquidity_kalshi))}</div> : null}
              </td>
              <td className="num small dim">{ago(o.last_seen)}</td>
              <td className="small" style={{ minWidth: 180 }}>
                {o.decision === "approved"
                  ? <><span className="tag ok">goedgekeurd</span>{o.status === "acted" ? <span className="tag" style={{ marginLeft: 4 }}>uitgevoerd</span> : null}</>
                  : <span className="tag bad">afgewezen</span>}
                {o.reasons?.length ? <div className="reason">{o.reasons.join(" · ")}</div> : <div className="reason">Alle regels gehaald.</div>}
              </td>
            </tr>);
          })}</tbody>
        </table></div>
      ) : <div className="empty">Nog geen kansen. Eerst moeten markten op beide platforms gekoppeld en gecontroleerd zijn; daarna vergelijkt BYTE elke 2 minuten de orderboeken.</div>}

      {/* open groepen */}
      <div className="subhead">Open cross-platform posities</div>
      {openEx.length ? (
        <div className="wrap"><table className="table">
          <thead><tr><th>Gebeurtenis</th><th>Posities</th><th>Investering</th><th>Kosten</th><th>Status</th><th>Ongedekt</th><th>Verwachte uitbetaling</th><th>Verwacht netto</th></tr></thead>
          <tbody>{openEx.map((e) => (<tr key={e.group_id}>
            <td className="q small">{e.pm_cross_markets?.pm_question ?? e.group_id}<div className="reason">{when(e.created_at)} NY</div></td>
            <td className="num small">{e.pm_cross_trades.map((t) => (
              <div key={t.id}>{t.action === "sell" ? "verkocht " : ""}{t.side === "yes" ? "JA" : "NEE"} {PF(t.platform)}: {Number(t.shares)} @ {c(t.entry_price)}</div>
            ))}</td>
            <td className="num">{usd(e.total_cost)}</td>
            <td className="num">{usd(e.total_fees)}</td>
            <td><span className={`tag ${e.execution_status === "hedged" ? "ok" : e.execution_status === "unhedged" ? "bad" : ""}`}>{EXEC_NL[e.execution_status] ?? e.execution_status}</span>
              {e.error_message ? <div className="reason">{e.error_message}</div> : null}</td>
            <td className={`num ${e.unhedged_shares ? "neg" : ""}`}>{e.unhedged_shares ? `${e.unhedged_shares} (${PF(e.unhedged_platform)})` : "0"}</td>
            <td className="num">{usd(e.expected_payout)}</td>
            <td className={`num ${cls(Number(e.expected_payout ?? 0) - Number(e.total_cost ?? 0) - Number(e.total_fees ?? 0))}`}>
              {usd(Number(e.expected_payout ?? 0) - Number(e.total_cost ?? 0) - Number(e.total_fees ?? 0), true)}</td>
          </tr>))}</tbody>
        </table></div>
      ) : <div className="empty">Geen open posities.</div>}

      {doneEx.length ? (<>
        <div className="subhead">Afgerond</div>
        <div className="wrap"><table className="table"><tbody>{doneEx.slice(0, 10).map((e) => (<tr key={e.group_id}>
          <td className="q small">{e.pm_cross_markets?.pm_question ?? e.group_id}</td>
          <td><span className={`tag ${e.execution_status === "settled" ? "ok" : "bad"}`}>{EXEC_NL[e.execution_status] ?? e.execution_status}</span></td>
          <td className={`num ${cls(e.pnl)}`}>{usd(e.pnl, true)}</td>
          <td className="small dim">{e.error_message ?? ""}</td>
        </tr>))}</tbody></table></div>
      </>) : null}

      {/* koppelingen */}
      <div className="subhead">Laatst gecontroleerde koppelingen <span className="muted">(AI stelt voor; alleen jij kunt "goedkeuren" via instellingen)</span></div>
      {pairs.length ? (
        <div className="wrap"><table className="table"><tbody>{pairs.map((p) => (<tr key={p.id}>
          <td className="q small"><div>{p.pm_question}</div><div className="reason">Kalshi: {p.kalshi_title}</div></td>
          <td style={{ width: 150 }}><span className={`tag ${p.matching_status === "rejected" ? "bad" : p.matching_status === "approved" ? "ok" : ""}`}>{MATCH_NL[p.matching_status]}</span>
            {p.matching_confidence !== null ? <div className="reason">zekerheid {Math.round(Number(p.matching_confidence) * 100)}%</div> : null}</td>
          <td className="small dim">{p.matching_reason}</td>
        </tr>))}</tbody></table></div>
      ) : <div className="empty">Nog geen koppelingen gecontroleerd.</div>}
    </section>
  );
}
