// Dashboard: uitsluitend cross-platform arbitrage tussen Polymarket en Kalshi (paper trading).
// De oude nieuwsbot en interne arbitrage staan uit; hun historische data blijft in de database maar wordt hier niet getoond.
import Link from "next/link";
import { q, type CrossExec, type CrossMarket, type CrossOpp, type CrossStats, type Run, type Settings, type TrackStat } from "@/lib/db";
import AgentPanel from "./AgentPanel";
import AutoRefresh from "./AutoRefresh";
import {
  ago, cents, CAT_NL, cls, TrackCompare, type Discovery, Empty, HistoryTable, type MatchAi, type MatchStat, OpenTable, OppTable, PairsTable, Panel, pc, ReasonBars, usd, when,
} from "./cross";
import { Btc5Explain, Btc5Kpis, Btc5Rounds, lastRoundAgo, type Btc5Round, type Btc5Stats } from "./btc";

export const dynamic = "force-dynamic";

type Tab = "btc5" | "overzicht" | "kansen" | "posities" | "matching" | "systeem";
type Api = { platform: "polymarket" | "kalshi"; ok: boolean; error: string | null; checked_at: string; last_ok_at: string | null };
type AiToday = { spent: number; deep_spent: number; calls: number; deep_calls: number };
const X_JOBS = "btc5,xsync,xscan,xsettle,xdaily";
const JOB_NL: Record<string, string> = {
  btc5: "BTC 5-min volgen & kopen", xsync: "Kalshi scannen & koppelen", xscan: "Prijzen vergelijken", xsettle: "Posities controleren", xdaily: "Dagoverzicht",
};
const OPEN = ["detected", "validated", "ready", "leg_a_pending", "leg_a_filled", "leg_b_pending", "hedged", "partially_filled", "unhedged"];

/** Netto resultaat over tijd (alleen afgewikkelde groepen). */
function Equity({ settled }: { settled: CrossExec[] }) {
  const sorted = [...settled].sort((a, b) => Date.parse(a.settled_at ?? a.created_at) - Date.parse(b.settled_at ?? b.created_at));
  const pts = [0];
  for (const e of sorted) pts.push(pts[pts.length - 1] + Number(e.pnl ?? 0));
  const empty = pts.length < 2;
  if (empty) pts.push(0);
  const W = 600, H = 160, P = 10;
  const min = Math.min(...pts, 0), max = Math.max(...pts, 0);
  const span = Math.max(max - min, 5);
  const lo = min - span * 0.15, hi = max + span * 0.15;
  const x = (i: number) => P + (i / (pts.length - 1)) * (W - 2 * P);
  const y = (v: number) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  const line = pts.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const up = pts[pts.length - 1] >= 0;
  return (
    <div className="chart-wrap">
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" style={{ height: 160 }}>
        <defs>
          <linearGradient id="eq" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={up ? "#22d37a" : "#ff5c5c"} stopOpacity="0.22" />
            <stop offset="100%" stopColor={up ? "#22d37a" : "#ff5c5c"} stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={P} x2={W - P} y1={P + f * (H - 2 * P)} y2={P + f * (H - 2 * P)} stroke="#1a2026" strokeDasharray="3 5" />)}
        <line x1={P} x2={W - P} y1={y(0)} y2={y(0)} stroke="#3a4450" strokeDasharray="2 3" />
        <polygon points={`${x(0)},${y(0)} ${line} ${x(pts.length - 1)},${y(0)}`} fill="url(#eq)" />
        <polyline points={line} fill="none" stroke={up ? "var(--green)" : "var(--red)"} strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
      {empty ? <div className="chart-empty">Nog geen afgewikkelde arbitrages. De lijn beweegt zodra de eerste uitslag binnen is.</div> : null}
    </div>
  );
}

function ApiCard({ a, name }: { a?: Api; name: string }) {
  const stale = a ? Date.now() - Date.parse(a.checked_at) > 15 * 60_000 : true;
  const ok = !!a?.ok && !stale;
  return (
    <div className={`hcard ${ok ? "" : "bad"}`}>
      <div className="h-top"><span>{name} API</span><i className={`hdot ${ok ? "ok" : "bad"}`} /></div>
      <div className="h-mid">{!a ? "nog niet gecontroleerd" : ok ? "bereikbaar" : stale ? "geen recente controle" : "storing"}</div>
      <div className="h-sub">{a ? `gecontroleerd ${ago(a.checked_at)} geleden` : "–"}{a && !a.ok && a.error ? ` · ${a.error.slice(0, 60)}` : ""}</div>
    </div>
  );
}

export default async function Page({ searchParams }: { searchParams: Promise<{ tab?: string; cat?: string }> }) {
  const sp = await searchParams;
  const tab: Tab = (["btc5", "overzicht", "kansen", "posities", "matching", "systeem"] as const).includes(sp.tab as Tab) ? (sp.tab as Tab) : "btc5";
  const cat = sp.cat && /^[a-z_]+$/.test(sp.cat) ? sp.cat : undefined;
  const since = new Date(Date.now() - 30 * 60_000).toISOString();

  const [settingsRows, statRows, apiRows, opps, execs, matched, rejected, runs, aiRows, discRows, matchStats, matchAi, reasons, tracks, expPairs, queueTop, btcStats, btcRounds] = await Promise.all([
    q<Settings>("pm_settings", "select=*"),
    q<CrossStats>("pm_cross_stats", "select=*"),
    q<Api>("pm_api_status", "select=*"),
    q<CrossOpp>("pm_cross_opportunities", `select=*,pm_cross_markets(pm_question,kalshi_title,matching_status,relation,contract_validation)&last_seen=gte.${since}&order=decision.asc,combined_price.asc.nullslast&limit=40`),
    q<CrossExec>("pm_cross_execution", "select=*,pm_cross_trades(*),pm_cross_markets(pm_question,kalshi_title)&order=created_at.desc&limit=200"),
    q<CrossMarket>("pm_cross_markets", "select=*&matching_status=in.(ai_checked,approved)&order=updated_at.desc&limit=50"),
    q<CrossMarket>("pm_cross_markets", `select=*&matching_status=eq.rejected${cat ? `&reject_category=eq.${cat}` : ""}&order=checked_at.desc.nullslast&limit=${tab === "matching" ? 60 : 30}`),
    q<Run>("pm_runs", `select=*&job=in.(${X_JOBS})&order=created_at.desc&limit=${tab === "systeem" ? 300 : 20}`),
    q<AiToday>("pm_ai_today", "select=*"),
    q<Discovery>("pm_xa_discovery", "select=*"),
    q<MatchStat>("pm_cross_match_stats", "select=*"),
    q<MatchAi>("pm_match_ai", "select=*"),
    q<{ category: string; n: number }>("pm_cross_reject_stats", "select=*"),
    q<TrackStat>("pm_cross_track_stats", "select=*"),
    q<CrossMarket>("pm_cross_markets", "select=*&matching_status=eq.experimental&order=updated_at.desc&limit=50"),
    q<CrossMarket>("pm_cross_markets", "select=id,pm_question,kalshi_title,stage,best_combined,price_at,pm_end&matching_status=eq.candidate&stage=in.(gated,screened)&order=queue_prio.asc.nullslast&limit=15"),
    q<Btc5Stats>("pm_btc5_stats", "select=*"),
    q<Btc5Round>("pm_btc5_rounds", `select=*&order=start_ts.desc&limit=${tab === "btc5" ? 60 : 1}`),
  ]);
  const s0 = () => settingsRows[0] ?? {};
  const disc = discRows[0];
  const ms = (status?: string, stage?: string) => matchStats.filter((x) => (!status || x.status === status) && (!stage || x.stage === stage)).reduce((a, x) => a + x.n, 0);
  const aiScreen = matchAi.find((a) => a.purpose === "match_screen"), aiVal = matchAi.find((a) => a.purpose === "match");
  const avgScreen = aiScreen && aiScreen.n ? Number(aiScreen.cost) / aiScreen.n : 0.0006;
  const avgVal = aiVal && aiVal.n ? Number(aiVal.cost) / aiVal.n : 0.01;
  const qNew = ms("candidate", "new"), qGated = ms("candidate", "gated"), qScreened = ms("candidate", "screened");
  const tot = disc?.total ?? {};
  const gatePass = (tot.gate_ok ?? 0) + (tot.gate_rej ?? 0) > 0 ? (tot.gate_ok ?? 0) / ((tot.gate_ok ?? 0) + (tot.gate_rej ?? 0)) : 0.3;
  const screenPass = (tot.screen_ok ?? 0) + (tot.screen_rej ?? 0) > 0 ? (tot.screen_ok ?? 0) / ((tot.screen_ok ?? 0) + (tot.screen_rej ?? 0)) : 0.3;
  const costLeft = (qNew * gatePass + qGated) * avgScreen + ((qNew * gatePass + qGated) * screenPass + qScreened) * avgVal;
  const aiCap = Number(s0().xa_ai_daily_usd ?? 0.5);
  const aiToday = Number(aiScreen?.cost_today ?? 0) + Number(aiVal?.cost_today ?? 0);
  const s = settingsRows[0] ?? {};
  const st = statRows[0];
  const ai = aiRows[0] ?? { spent: 0, deep_spent: 0, calls: 0, deep_calls: 0 };
  const apiPm = apiRows.find((a) => a.platform === "polymarket"), apiK = apiRows.find((a) => a.platform === "kalshi");
  const open = execs.filter((e) => OPEN.includes(e.execution_status));
  const done = execs.filter((e) => !OPEN.includes(e.execution_status));
  // equity-lijn en totalen op het overzicht = alleen Strict; Experimental staat apart in de vergelijking
  const settled = execs.filter((e) => e.execution_status === "settled" && e.track !== "experimental");
  const problems = execs.filter((e) => ["failed", "partially_filled", "unhedged"].includes(e.execution_status) || !!e.error_message);
  const unhedged = open.filter((e) => Number(e.unhedged_shares) > 0);
  const invested = execs.filter((e) => e.execution_status !== "failed" && e.track !== "experimental").reduce((a, e) => a + Number(e.total_cost ?? 0) + Number(e.total_fees ?? 0), 0);
  const realized = Number(st?.net_realized ?? 0);
  const roi = Number(st?.invested_settled ?? 0) > 0 ? realized / Number(st?.invested_settled) : null;
  const expected = open.reduce((a, e) => a + Number(e.expected_payout ?? 0) - Number(e.total_cost ?? 0) - Number(e.total_fees ?? 0), 0);
  const approvedNow = opps.filter((o) => o.decision === "approved");
  const budget = Number(s.daily_ai_budget_usd ?? 2);
  const lastRun = runs[0];
  const recentFails = runs.filter((r) => !r.ok && Date.now() - Date.parse(r.created_at) < 3600_000).length;
  const apiDown = (apiPm && !apiPm.ok) || (apiK && !apiK.ok);
  const state = !s.btc5_enabled ? { t: "BTC 5-MIN UIT", c: "bad" } : s.btc5_kill_switch || s.kill_switch ? { t: "NOODSTOP", c: "bad" } : { t: "BTC 5-MIN ACTIEF", c: "ok" };
  const bst = btcStats[0];

  const TABS: { id: Tab; label: string; badge?: string | number; warn?: boolean }[] = [
    { id: "btc5", label: "BTC 5 min", badge: Number(bst?.waiting_second ?? 0) || undefined, warn: Number(bst?.risk_open ?? 0) > 0 },
    { id: "overzicht", label: s.xa_enabled ? "Cross-platform" : "Cross-platform (uit)" },
    { id: "kansen", label: "Live kansen", badge: approvedNow.length || opps.length || undefined },
    { id: "posities", label: "Posities", badge: open.length || undefined, warn: unhedged.length > 0 },
    { id: "matching", label: "Matching", badge: (qNew + qGated + qScreened) || undefined },
    { id: "systeem", label: "Systeem", badge: recentFails || (apiDown ? "!" : undefined), warn: recentFails > 0 || !!apiDown },
  ];

  // trechter: waar verliest de bot kansen?
  const funnel = [
    { label: "Markten gevonden", n: Number(disc?.last?.now_kalshi_total ?? st?.kalshi_markets ?? 0) + Number(disc?.last?.pm_scanned ?? 0), c: "var(--blue)", sub: `${disc?.last?.now_kalshi_total ?? st?.kalshi_markets ?? 0} Kalshi + ${disc?.last?.pm_scanned ?? 0} Polymarket/ronde` },
    { label: "Kandidaten", n: ms(), c: "var(--text-2)", sub: `${tot.combos ?? 0} combinaties bekeken` },
    { label: "Gecontroleerd", n: ms("rejected") + ms("ai_checked") + ms("approved"), c: "var(--cyan)", sub: `${qNew + qGated + qScreened} wachten` },
    { label: "Goedgekeurd", n: ms("ai_checked") + ms("approved"), c: "var(--green)", sub: `${ms("approved")} door jou` },
    { label: "Arbitragekans", n: Number(st?.approved ?? 0), c: "var(--violet)", sub: `${st?.opportunities ?? 0} combinaties doorgerekend` },
    { label: "Paper trade", n: Number(st?.groups ?? 0), c: "var(--amber)", sub: `${st?.success ?? 0} gelukt` },
  ];


  let content: React.ReactNode;
  if (tab === "btc5") {
    content = (<>
      <Panel title="BTC 5-minuten Up/Down" accent="var(--amber)" hint={lastRoundAgo(btcRounds)}>
        <Btc5Explain s={s} />
      </Panel>
      <Panel title="Rondes" accent="var(--blue)" count={btcRounds.length} hint="nieuwste eerst · tijden in ET (zoals op Polymarket)">
        <Btc5Rounds list={btcRounds} />
      </Panel>
    </>);
  } else if (tab === "overzicht") {
    content = (<>
      <section className="health">
        <ApiCard a={apiPm} name="Polymarket" />
        <ApiCard a={apiK} name="Kalshi" />
        <div className={`hcard ${state.c === "ok" ? "" : "bad"}`}>
          <div className="h-top"><span>Strategie</span><i className={`hdot ${state.c === "ok" ? "ok" : "bad"}`} /></div>
          <div className="h-mid">{state.t === "ACTIEF" ? "actief · paper" : state.t.toLowerCase()}</div>
          <div className="h-sub">max {cents(Number(s.xa_max_combined ?? 0.97))}/paar · min ROI {pc(Number(s.xa_min_roi ?? 0.015))} · min {usd(Number(s.xa_min_profit_per_pair ?? 0.02))}/paar</div>
        </div>
        <div className={`hcard ${problems.length ? "bad" : ""}`}>
          <div className="h-top"><span>Uitvoering</span><i className={`hdot ${problems.length ? "bad" : "ok"}`} /></div>
          <div className="h-mid">{problems.length ? `${problems.length} probleem${problems.length === 1 ? "" : "en"}` : "geen problemen"}</div>
          <div className="h-sub">{unhedged.length ? <span className="neg">{unhedged.length} ongedekte positie(s)</span> : "geen ongedekte posities"}</div>
        </div>
      </section>

      <Panel title="Van markt naar trade" accent="var(--blue)" hint={<Link href="/?tab=matching">details per stap →</Link>}>
        <div className="funnel f6">
          {funnel.map((f, i, arr) => (
            <div className="funnel-step" key={f.label}>
              <div className="funnel-top"><span>{f.label}</span><b className="num" style={{ color: f.c }}>{f.n}</b></div>
              <div className="funnel-bar"><span style={{ width: `${Math.max(f.n ? 2 : 0, (f.n / Math.max(1, arr[0].n)) * 100)}%`, background: f.c }} /></div>
              <div className="funnel-rate">{f.sub}{i > 0 && arr[i - 1].n > 0 ? ` · ${Math.round((f.n / arr[i - 1].n) * 100)}% door` : ""}</div>
            </div>
          ))}
        </div>
      </Panel>

      <Panel title="Strict vs Experimental" accent="var(--violet)" hint="volledig gescheiden bijgehouden · Experimental is nooit gegarandeerd en nooit live">
        <TrackCompare rows={tracks} />
      </Panel>

      <section className="two">
        <Panel title="Netto resultaat" accent="var(--green)" hint="na afwikkeling van elke combinatie">
          <div className="panel-body" style={{ paddingBottom: 6 }}>
            <Equity settled={settled} />
            <div className="small muted mono" style={{ display: "flex", justifyContent: "space-between", marginTop: 4 }}>
              <span>{settled.length} afgewikkeld</span><span>totaal <b className={cls(realized)}>{usd(realized, true)}</b> · nog verwacht {usd(expected, true)}</span>
            </div>
          </div>
        </Panel>
        <Panel title="Beste kansen nu" accent="var(--violet)" hint={<Link href="/?tab=kansen">alle kansen →</Link>} count={opps.length}>
          {opps.length ? (
            <div className="wrap"><table className="table"><tbody>{opps.slice(0, 6).map((o) => (
              <tr key={o.id}>
                <td className="q small">{o.pm_cross_markets?.pm_question ?? o.key}</td>
                <td className={`num ${Number(o.combined_price) <= Number(o.max_combined) ? "pos" : "neg"}`}>{cents(o.combined_price)}</td>
                <td>{o.decision === "approved" ? <span className="tag ok">goed</span> : <span className="tag bad" title={o.reasons.join(" · ")}>nee</span>}</td>
              </tr>
            ))}</tbody></table></div>
          ) : <Empty>Nog geen kansen in de laatste 30 minuten.</Empty>}
        </Panel>
      </section>

      {open.length ? <Panel title="Open posities" accent="var(--amber)" count={open.length}><OpenTable list={open} /></Panel> : null}
    </>);
  } else if (tab === "kansen") {
    content = (
      <Panel title="Live arbitragekansen" accent="var(--violet)" count={opps.length}
        hint="laatste 30 min · goedgekeurd eerst · 1 paar = 1 aandeel aan elke kant">
        <div className="panel-note">
          BYTE koopt alleen als ALLES klopt: gecombineerde prijs ≤ {cents(Number(s.xa_max_combined ?? 0.97))}, na kosten en veiligheidsmarge minstens
          {" "}{pc(Number(s.xa_min_roi ?? 0.015))} netto ROI en {usd(Number(s.xa_min_profit_per_pair ?? 0.02))} per paar, genoeg liquiditeit, verse prijzen en een gevalideerde koppeling.
        </div>
        <OppTable opps={opps} />
      </Panel>
    );
  } else if (tab === "posities") {
    content = (<>
      <Panel title="Open paper-posities" accent="var(--amber)" count={open.length} className={open.length ? "" : "quiet"}><OpenTable list={open} /></Panel>
      {problems.length ? (
        <Panel title="Uitvoeringsproblemen" accent="var(--red)" count={problems.length}><HistoryTable list={problems} /></Panel>
      ) : null}
      <Panel title="Historie" accent="var(--text-2)" count={done.length} className={done.length ? "" : "quiet"}><HistoryTable list={done} /></Panel>
    </>);
  } else if (tab === "matching") {
    const L = disc?.last ?? {};
    const steps = [
      { k: "Voorselectie (geen AI)", d: `${tot.combos ?? 0} combinaties bekeken`, ok: tot.candidates_new ?? 0,
        rej: (tot.pre_type ?? 0) + (tot.pre_date ?? 0) + (tot.pre_words ?? 0) + (tot.pre_number ?? 0),
        note: `afgevallen: ${tot.pre_type ?? 0} andere soort · ${tot.pre_date ?? 0} andere dag · ${(tot.pre_words ?? 0) + (tot.pre_number ?? 0)} woorden/bedragen` },
      { k: "Poort (geen AI)", d: "volledige Kalshi-regels: ploegen, stad, bedrag, datum", ok: tot.gate_ok ?? 0, rej: tot.gate_rej ?? 0, note: `${qNew} wachten` },
      { k: "Snelle AI-check (Haiku)", d: `± $${avgScreen.toFixed(4)} per check`, ok: tot.screen_ok ?? 0, rej: tot.screen_rej ?? 0, note: `${qGated} wachten` },
      { k: "Contractcontrole (Sonnet)", d: `± $${avgVal.toFixed(3)} per check`, ok: tot.validate_ok ?? 0, rej: tot.validate_rej ?? 0, note: `${qScreened} wachten · +${tot.validate_exp ?? 0} experimenteel` },
    ];
    content = (<>
      <Panel title="Market discovery & matching" accent="var(--cyan)" hint={disc?.updated_at ? `laatste ronde ${ago(disc.updated_at)} geleden` : "nog geen ronde"}>
        <section className="kpis flat">
          <div className="kpi"><div className="label">Polymarket per ronde</div><div className="value">{L.pm_scanned ?? 0}</div><div className="sub">roulerend venster · positie {L.now_pm_offset ?? "–"}</div></div>
          <div className="kpi"><div className="label">Kalshi-markten</div><div className="value">{L.now_kalshi_total ?? st?.kalshi_markets ?? 0}</div><div className="sub">met prijzen aan beide kanten</div></div>
          <div className="kpi"><div className="label">Combinaties bekeken</div><div className="value">{tot.combos ?? 0}</div><div className="sub">{L.combos ?? 0} in de laatste ronde</div></div>
          <div className="kpi"><div className="label">AI-controles</div><div className="value">{(aiScreen?.n ?? 0) + (aiVal?.n ?? 0)}</div><div className="sub">vandaag {(aiScreen?.n_today ?? 0) + (aiVal?.n_today ?? 0)} ({aiScreen?.n_today ?? 0} snel · {aiVal?.n_today ?? 0} contract)</div></div>
          <div className="kpi"><div className="label">AI-budget vandaag</div><div className="value">${aiToday.toFixed(2)}</div><div className="sub">van ${aiCap.toFixed(2)} voor koppelen</div>
            <div className={`bar ${aiToday / aiCap > 0.8 ? "warn" : ""}`}><span style={{ width: `${Math.min(100, (aiToday / Math.max(0.01, aiCap)) * 100)}%` }} /></div></div>
          <div className="kpi"><div className="label">Wachtrij</div><div className="value">{qNew + qGated + qScreened}</div>
            <div className="sub">nog ± ${costLeft.toFixed(2)} AI · ± {costLeft <= 0 ? "0" : Math.max(1, Math.ceil(costLeft / Math.max(0.01, aiCap)))} dag(en)</div></div>
        </section>
        <div className="wrap"><table className="table">
          <thead><tr><th>Stap</th><th>Wat</th><th>Door</th><th>Afgewezen</th><th>Stand</th></tr></thead>
          <tbody>{steps.map((x) => (<tr key={x.k}>
            <td className="mono small">{x.k}</td><td className="small dim">{x.d}</td>
            <td className="num pos">{x.ok}</td><td className="num neg">{x.rej}</td><td className="small dim">{x.note}</td>
          </tr>))}
            <tr><td className="mono small">Eindstand</td><td className="small dim">gekoppeld (AI) · door jou goedgekeurd · afgekeurd</td>
              <td className="num pos">{ms("ai_checked")} · {ms("approved")}</td><td className="num neg">{ms("rejected")}</td><td className="small dim">{ms("expired")} verlopen</td></tr>
          </tbody>
        </table></div>
      </Panel>

      <Panel title="Wachtrij voor de AI-controle" accent="var(--amber)" count={qGated + qScreened}
        hint="realistisch prijsverschil eerst (verdacht lage prijzen achteraan) · alleen de volgorde, de regels blijven gelijk">
        {queueTop.length ? (<div className="wrap"><table className="table">
          <thead><tr><th>Polymarket ↔ Kalshi</th><th>Stap</th><th>Beste combinatie nu</th><th>Prijs gecheckt</th></tr></thead>
          <tbody>{queueTop.map((m) => (<tr key={m.id}>
            <td className="q small"><div>{m.pm_question}</div><div className="reason">Kalshi: {m.kalshi_title}</div></td>
            <td className="small">{m.stage === "screened" ? "wacht op contractcontrole" : "wacht op snelle AI-check"}</td>
            <td className={`num ${m.best_combined !== null && m.best_combined !== undefined && Number(m.best_combined) <= 0.97 ? "pos" : ""}`}>{m.best_combined === null || m.best_combined === undefined ? "–" : cents(Number(m.best_combined))}</td>
            <td className="small dim">{m.price_at ? `${ago(m.price_at)} geleden` : "–"}</td>
          </tr>))}</tbody>
        </table></div>) : <Empty>Wachtrij is leeg.</Empty>}
      </Panel>

      <section className="two">
        <Panel title="Waarom worden koppelingen afgewezen?" accent="var(--red)" hint="klik voor de voorbeelden">
          <ReasonBars rows={reasons} active={cat} />
        </Panel>
        <Panel title="Gekoppelde markten" accent="var(--green)" count={matched.length}
          hint={<>alleen jij keurt goed via <Link href="/instellingen">instellingen</Link></>}>
          <PairsTable list={matched} showChecks />
        </Panel>
      </section>

      <Panel title="🧪 Experimentele koppelingen" accent="var(--violet)" count={expPairs.length}
        hint={s0().xa_allow_edge_case_diff ? "alleen uitstel-/afgelastingsregels verschillen · alleen paper" : "Experimental staat uit"}>
        <PairsTable list={expPairs} showChecks />
      </Panel>

      <div id="afgewezen" />
      <Panel title={cat ? `Afgewezen: ${CAT_NL[cat] ?? cat}` : "Afgewezen kandidaten"} accent="var(--red)" count={rejected.length}
        hint={cat ? <Link href="/?tab=matching#afgewezen">alle categorieën →</Link> : "controleer of de matching fouten maakt"}>
        <PairsTable list={rejected} showChecks />
      </Panel>
    </>);
  } else {
    const jobs = ["btc5", "xsync", "xscan", "xsettle", "xdaily"];
    const health = jobs.map((j) => {
      const list = runs.filter((r) => r.job === j);
      return { j, last: list[0], fails: list.filter((r) => !r.ok).length, total: list.length };
    });
    content = (<>
      <section className="health">
        <ApiCard a={apiPm} name="Polymarket" />
        <ApiCard a={apiK} name="Kalshi" />
        {health.map((h) => (
          <div className={`hcard ${!h.last || h.last.ok ? "" : "bad"}`} key={h.j}>
            <div className="h-top"><span>{JOB_NL[h.j]}</span><i className={`hdot ${!h.last ? "" : h.last.ok ? "ok" : "bad"}`} /></div>
            <div className="h-mid num">{h.last ? `${ago(h.last.created_at)} geleden` : "nog niet gedraaid"}</div>
            <div className="h-sub">{h.fails ? <span className="neg">{h.fails} fout(en)</span> : "geen fouten"} in {h.total} rondes</div>
          </div>
        ))}
      </section>
      <Panel title="Systeemlog" accent="var(--text-2)" hint={`laatste ${Math.min(80, runs.length)} rondes`}>
        <div className="wrap"><table className="table">
          <tbody>{runs.slice(0, 80).map((r) => (<tr key={r.id}>
            <td className="num small dim" style={{ width: 120 }}>{when(r.created_at)}</td>
            <td className="mono small" style={{ width: 170 }}>{JOB_NL[r.job] ?? r.job}</td>
            <td style={{ width: 50 }}>{r.ok ? <span className="tag ok">ok</span> : <span className="tag bad">fout</span>}</td>
            <td className="small dim">{r.message}</td>
          </tr>))}</tbody>
        </table></div>
      </Panel>
    </>);
  }

  // koersticker: recente kansen, anders de nieuwste koppelingen
  const tickItems = opps.length
    ? opps.map((o) => ({ k: `o${o.id}`, q: o.pm_cross_markets?.pm_question ?? o.key, v: cents(o.combined_price), good: o.decision === "approved", sub: o.decision === "approved" ? "goed" : "nee" }))
    : [...matched, ...rejected].slice(0, 30).map((p) => ({ k: `p${p.id}`, q: p.pm_question ?? "", v: p.matching_status === "rejected" ? "afgekeurd" : "gekoppeld", good: p.matching_status !== "rejected", sub: "" }));

  return (
    <>
      <AutoRefresh seconds={30} />
      <header className="topbar">
        <div className="brand">
          <span className="logo">▲</span><span>BAYES</span><span className="slash">//</span><span>BOT</span>
          <span className="muted brand-sub">polymarket · btc 5-min up/down</span>
        </div>
        <div className="right">
          <span className="tag paper">PAPER</span>
          <span className={`tag ${state.c}`}>{state.t}</span>
          <span className="tag" title="AI-kosten vandaag (koppelcontroles)">AI ${Number(ai.spent).toFixed(2)} / ${budget.toFixed(2)}</span>
          {lastRun ? <span className={`tag ${lastRun.ok ? "ok" : "bad"}`}>laatste run {when(lastRun.created_at)} NY</span> : null}
          <a className="tag" href="/instellingen">⚙ instellingen</a>
        </div>
      </header>

      <div className="ticker">
        <div className="ticker-track">
          {tickItems.length ? [0, 1].map((dup) => (
            <div className="ticker-set" key={dup} aria-hidden={dup === 1}>
              {tickItems.map((t) => (
                <span key={`${dup}${t.k}`} className="tick">
                  <span className="tick-q">{t.q.slice(0, 50)}</span>
                  <span className="tick-p">{t.v}</span>
                  {t.sub ? <span className={t.good ? "pos" : "neg"}>{t.good ? "▲" : "■"} {t.sub}</span> : null}
                </span>
              ))}
            </div>
          )) : <span className="tick">BYTE vergelijkt Polymarket en Kalshi…</span>}
        </div>
      </div>

      <div className="shell">
        <main className="main">
          {tab === "btc5" ? <Btc5Kpis st={bst} /> : <section className="kpis">
            <div className="kpi"><div className="label">Netto resultaat</div><div className={`value ${cls(realized)}`}>{usd(realized, true)}</div><div className="sub">gerealiseerd · nog verwacht {usd(expected, true)}</div></div>
            <div className="kpi"><div className="label">Geïnvesteerd</div><div className="value">{usd(invested)}</div><div className="sub">totaal, incl. kosten</div></div>
            <div className="kpi"><div className="label">Netto ROI</div><div className={`value ${cls(roi)}`}>{roi === null ? "–" : pc(roi)}</div><div className="sub">over afgewikkelde combinaties</div></div>
            <div className="kpi"><div className="label">Uitgevoerd</div><div className="value">{st?.groups ?? 0}</div><div className="sub">{st?.success ?? 0} gelukt · {st?.failed ?? 0} mislukt/deels</div></div>
            <div className="kpi"><div className="label">Open posities</div><div className={`value ${unhedged.length ? "neg" : ""}`}>{open.length}</div><div className="sub">{unhedged.length ? `${unhedged.length} ongedekt` : "allemaal afgedekt"}</div></div>
            <div className="kpi"><div className="label">Gekoppeld</div><div className="value">{st?.matched ?? 0}</div><div className="sub">{st?.kalshi_markets ?? 0} Kalshi-markten · {st?.candidates ?? 0} te controleren</div></div>
          </section>}

          <nav className="tabs">
            {TABS.map((t) => (
              <Link key={t.id} href={t.id === "btc5" ? "/" : `/?tab=${t.id}`} className={`tab ${tab === t.id ? "on" : ""} ${t.warn ? "warn" : ""}`}>
                {t.label}{t.badge !== undefined ? <span className="tbadge">{t.badge}</span> : null}
              </Link>
            ))}
          </nav>

          {content}
        </main>

        <aside className="side">
          <AgentPanel today={{
            kalshi: Number(st?.kalshi_markets ?? 0), matched: Number(st?.matched ?? 0), opps: opps.length,
            approved: approvedNow.length, groups: Number(st?.groups ?? 0),
          }} />
        </aside>
      </div>
    </>
  );
}
