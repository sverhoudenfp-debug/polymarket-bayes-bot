import { q, type Market, type Trade, type Evaluation, type Run, type Settings, type Calibration, type Lesson, type Arb } from "@/lib/db";
import AgentPanel, { type Today } from "./AgentPanel";
import AutoRefresh from "./AutoRefresh";
import CrossSection from "./CrossSection";

export const dynamic = "force-dynamic";

const CAT_NL: Record<string, string> = {
  all: "Alles samen", sports: "Sport", crypto: "Crypto", politics: "Politiek", economy: "Economie",
  tech: "Tech", entertainment: "Entertainment", other: "Overig", general: "Algemeen",
};
const cat = (c: string | null | undefined) => CAT_NL[c ?? "other"] ?? c ?? "Overig";
const SRC_NL: Record<string, string> = { google: "Google", bing: "Bing", hn: "Hacker News" };

const pct = (p: number | null | undefined) => (p === null || p === undefined ? "–" : `${(Number(p) * 100).toFixed(1)}%`);
const usd = (v: number | null | undefined, sign = false) =>
  v === null || v === undefined ? "–" : `${Number(v) < 0 ? "−" : sign && Number(v) > 0 ? "+" : ""}$${Math.abs(Number(v)).toFixed(2)}`;
const cls = (v: number | null | undefined) => (v === null || v === undefined || Number(v) === 0 ? "" : Number(v) > 0 ? "pos" : "neg");
const when = (s: string | null) =>
  s ? new Date(s).toLocaleString("nl-NL", { timeZone: "America/New_York", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "–";
const pmUrl = (m?: Market) => (m?.event_slug ? `https://polymarket.com/event/${m.event_slug}` : m?.slug ? `https://polymarket.com/market/${m.slug}` : "#");

/** Kant van een trade in gewone taal: YES/NO, of de teamnaam bij markten met namen als uitkomst. */
function sideOf(t: Trade, m?: Market): string {
  const yesNo = (m?.outcome_yes ?? "Yes").toLowerCase() === "yes" && (m?.outcome_no ?? "No").toLowerCase() === "no";
  if (yesNo || !m) return t.side.toUpperCase();
  return String(t.side === "yes" ? m.outcome_yes : m.outcome_no);
}

function sellPrice(t: Trade, m?: Market): number | null {
  if (!m || m.yes_price === null) return null;
  return t.side === "yes" ? Number(m.best_bid ?? m.yes_price) : 1 - Number(m.best_ask ?? m.yes_price);
}

type Funnel = Today & { learn_total: number; learn_backtest: number };
type AiToday = { spent: number; deep_spent: number; calls: number; deep_calls: number };
type Spark = { market_id: string; prices: number[] };

function Sparkline({ data, w = 90, h = 22 }: { data: number[]; w?: number; h?: number }) {
  if (!data || data.length < 2) return <span className="muted small mono">—</span>;
  const min = Math.min(...data), max = Math.max(...data);
  const span = Math.max(max - min, 0.01);
  const pts = data.map((v, i) => `${((i / (data.length - 1)) * w).toFixed(1)},${(h - 2 - ((v - min) / span) * (h - 4)).toFixed(1)}`).join(" ");
  const up = data[data.length - 1] >= data[0];
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="spark">
      <polyline points={pts} fill="none" stroke={up ? "var(--green)" : "var(--red)"} strokeWidth="1.5" />
    </svg>
  );
}

function Equity({ start, closed }: { start: number; closed: Trade[] }) {
  const sorted = [...closed].filter((t) => t.closed_at).sort((a, b) => Date.parse(a.closed_at!) - Date.parse(b.closed_at!));
  const pts = [start];
  for (const t of sorted) pts.push(pts[pts.length - 1] + Number(t.pnl_usd ?? 0));
  if (pts.length < 2) pts.push(start);
  const W = 600, H = 170, P = 10;
  const min = Math.min(...pts), max = Math.max(...pts);
  const span = Math.max(max - min, start * 0.02);
  const lo = (min + max) / 2 - span / 2 - span * 0.1, hi = (min + max) / 2 + span / 2 + span * 0.1;
  const x = (i: number) => P + (i / (pts.length - 1)) * (W - 2 * P);
  const y = (v: number) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  const line = pts.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const up = pts[pts.length - 1] >= start;
  const color = up ? "var(--green)" : "var(--red)";
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      <defs>
        <linearGradient id="eq" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={up ? "#22d37a" : "#ff5c5c"} stopOpacity="0.25" />
          <stop offset="100%" stopColor={up ? "#22d37a" : "#ff5c5c"} stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0.25, 0.5, 0.75].map((f) => (
        <line key={f} x1={P} x2={W - P} y1={P + f * (H - 2 * P)} y2={P + f * (H - 2 * P)} stroke="#1d232a" strokeDasharray="3 4" />
      ))}
      <line x1={P} x2={W - P} y1={y(start)} y2={y(start)} stroke="#5f6b78" strokeDasharray="2 3" />
      <polygon points={`${x(0)},${H - P} ${line} ${x(pts.length - 1)},${H - P}`} fill="url(#eq)" />
      <polyline points={line} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" />
      <circle cx={x(pts.length - 1)} cy={y(pts[pts.length - 1])} r="3.5" fill={color} />
    </svg>
  );
}

export default async function Page() {
  const [settingsRows, watchedRows, trades, evals, runs, calib, lessons, aiRows, funnelRows, sparks, statRows, arbs] = await Promise.all([
    q<Settings>("pm_settings", "select=*"),
    q<Market>("pm_markets", "select=*&watching=eq.true&order=liquidity.desc"),
    q<Trade>("pm_trades", "select=*&order=opened_at.desc&limit=300"),
    q<Evaluation>("pm_evaluations", "select=*,pm_news(title,url,source,source_type)&backtest=eq.false&order=created_at.desc&limit=40"),
    q<Run>("pm_runs", "select=*&order=created_at.desc&limit=10"),
    q<Calibration>("pm_calibration", "select=*&order=n.desc"),
    q<Lesson>("pm_lessons", "select=*&active=eq.true&order=created_at.desc&limit=30"),
    q<AiToday>("pm_ai_today", "select=*"),
    q<Funnel>("pm_funnel_today", "select=*"),
    q<Spark>("pm_spark", "select=*"),
    q<{ realized: number; closed: number; wins: number; open: number; realized_arb: number; realized_news: number }>("pm_trade_stats", "select=*"),
    q<Arb>("pm_arb", "select=*&order=last_seen.desc&limit=12"),
  ]);
  // markten die we niet meer volgen maar wel in trades/inschattingen voorkomen, los ophalen
  const known = new Set(watchedRows.map((m) => m.id));
  const extraIds = [...new Set([...trades.map((t) => t.market_id), ...evals.map((e) => e.market_id)])].filter((id) => !known.has(id));
  const extra = extraIds.length ? await q<Market>("pm_markets", `select=*&id=in.(${extraIds.map((i) => `"${i}"`).join(",")})`) : [];
  const markets = [...watchedRows, ...extra];
  const sparkBy = new Map(sparks.map((x) => [x.market_id, (x.prices ?? []).map(Number)]));
  const funnel: Funnel = funnelRows[0] ?? { news: 0, checked: 0, relevant: 0, deep: 0, trades: 0, learn_total: 0, learn_backtest: 0 };
  const ai: AiToday = aiRows[0] ?? { spent: 0, deep_spent: 0, calls: 0, deep_calls: 0 };

  const s = settingsRows[0] ?? {};
  const byId = new Map(markets.map((m) => [m.id, m]));
  const open = trades.filter((t) => t.status === "open");
  const closed = trades.filter((t) => t.status !== "open");
  const start = Number(s.bankroll_usd ?? 1000);
  // totalen uit de database (niet beperkt tot de laatste 300 trades); terugval op eigen telling
  const stats = statRows[0];
  const realized = stats ? Number(stats.realized) : closed.reduce((a, t) => a + Number(t.pnl_usd ?? 0), 0);
  const closedCount = stats ? Number(stats.closed) : closed.length;
  const unrealized = open.reduce((a, t) => {
    const p = sellPrice(t, byId.get(t.market_id));
    return p === null ? a : a + Number(t.shares) * p - Number(t.stake_usd);
  }, 0);
  const wins = stats ? Number(stats.wins) : closed.filter((t) => Number(t.pnl_usd ?? 0) > 0).length;
  const watching = markets.filter((m) => m.watching && !m.closed);

  const budget = Number(s.daily_ai_budget_usd ?? 2);
  const aiToday = Number(ai.spent);
  const deepToday = Number(ai.deep_calls);
  const finishedCount = Number(funnel.learn_total);
  const fromBacktest = Number(funnel.learn_backtest);
  const learnTarget = 150;
  const calibCats = calib.filter((c) => c.category !== "all");
  const calibAll = calib.find((c) => c.category === "all");
  const lastRun = runs[0];

  return (
    <>
      <AutoRefresh seconds={30} />
      <header className="topbar">
        <div className="brand">
          <span className="logo">▲</span><span>BAYES</span><span className="slash">//</span><span>BOT</span>
          <span className="muted" style={{ fontWeight: 400, letterSpacing: 0 }}>polymarket terminal</span>
        </div>
        <div className="right">
          <span className={`tag ${s.mode === "live" ? "live" : "paper"}`}>{s.mode === "live" ? "LIVE" : "PAPER"}</span>
          {s.kill_switch ? <span className="tag bad">NOODSTOP</span> : null}
          <span className="tag">AI ${aiToday.toFixed(2)} / ${budget.toFixed(2)}</span>
          {lastRun ? <span className={`tag ${lastRun.ok ? "ok" : "bad"}`}>laatste run {when(lastRun.created_at)} NY</span> : null}
          <a className="tag" href="/instellingen">⚙ instellingen</a>
        </div>
      </header>

      {/* koersticker */}
      <div className="ticker">
        <div className="ticker-track">
          {[0, 1].map((dup) => (
            <div className="ticker-set" key={dup} aria-hidden={dup === 1}>
              {watching.map((m) => {
                const sp = sparkBy.get(m.id) ?? [];
                const ch = sp.length >= 2 ? Number(m.yes_price ?? 0) - sp[0] : 0;
                return (
                  <a key={m.id} className="tick" href={pmUrl(m)} target="_blank">
                    <span className="tick-q">{m.question.replace(/^Will /, "").replace(/\?$/, "").slice(0, 46)}</span>
                    <span className="tick-p">{pct(m.yes_price)}</span>
                    <span className={ch > 0.0005 ? "pos" : ch < -0.0005 ? "neg" : "muted"}>
                      {ch > 0.0005 ? "▲" : ch < -0.0005 ? "▼" : "■"} {Math.abs(ch * 100).toFixed(1)}
                    </span>
                  </a>
                );
              })}
            </div>
          ))}
        </div>
      </div>

      <div className="shell">
        <main className="main">
          {/* ---- kerncijfers */}
          <section className="kpis">
            <div className="kpi"><div className="label">Kapitaal (nep)</div><div className="value">{usd(start + realized)}</div><div className="sub">start {usd(start)}</div></div>
            <div className="kpi"><div className="label">Gerealiseerd</div><div className={`value ${cls(realized)}`}>{usd(realized, true)}</div><div className="sub">{closedCount} gesloten{stats && Number(stats.realized_arb) ? ` · arb ${usd(Number(stats.realized_arb), true)}` : ""}</div></div>
            <div className="kpi"><div className="label">Open W/V</div><div className={`value ${cls(unrealized)}`}>{usd(unrealized, true)}</div><div className="sub">{open.length} open trades</div></div>
            <div className="kpi"><div className="label">Winrate</div><div className="value">{closedCount ? `${Math.round((wins / closedCount) * 100)}%` : "–"}</div><div className="sub">{wins}/{closedCount}</div></div>
            <div className="kpi"><div className="label">Markten</div><div className="value">{watching.length}</div><div className="sub">gevolgd</div></div>
            <div className="kpi">
              <div className="label">AI vandaag</div><div className="value">${aiToday.toFixed(2)}</div>
              <div className="sub">{ai.calls} vragen · {deepToday} diep</div>
              <div className={`bar ${aiToday / budget > 0.8 ? "warn" : ""}`}><span style={{ width: `${Math.min(100, (aiToday / budget) * 100)}%` }} /></div>
            </div>
            <div className="kpi">
              <div className="label">Leervoorbeelden</div><div className="value">{finishedCount}</div>
              <div className="sub">{fromBacktest} uit terugblik</div>
              <div className="bar"><span style={{ width: `${Math.min(100, (finishedCount / learnTarget) * 100)}%` }} /></div>
            </div>
          </section>

          {/* ---- grafiek + leren */}
          <section className="two">
            <div className="panel">
              <div className="panel-head"><span>Kapitaal</span><span className="hint">na elke gesloten trade</span></div>
              <div className="panel-body" style={{ paddingBottom: 6 }}>
                <Equity start={start} closed={closed} />
                <div className="small muted mono" style={{ display: "flex", justifyContent: "space-between", marginTop: 4 }}>
                  <span>start {usd(start)}</span><span>nu {usd(start + realized)}</span>
                </div>
              </div>
            </div>

            <div className="panel">
              <div className="panel-head">
                <span>Wat de bot geleerd heeft</span>
                <span className="hint">{calibAll?.hit_rate != null ? `goede richting ${Math.round(Number(calibAll.hit_rate) * 100)}%` : "leert nog"}</span>
              </div>
              {calibCats.length ? (
                <>
                  <div className="panel-note">Balk = hoeveel de bot de AI gelooft. Het streepje is 100%. Links daarvan dempt hij de AI, rechts versterkt hij.</div>
                  {calibCats.map((c) => {
                    const k = Number(c.k);
                    const ready = c.n >= 6;
                    return (
                      <div className="learn-row" key={c.category}>
                        <span>{cat(c.category)}</span>
                        <div className="kbar" title={`${c.n} voorbeelden`}>
                          <span className="fill" style={{ width: `${Math.min(100, (k / 1.5) * 100)}%`, opacity: ready ? 1 : 0.35 }} />
                          <span className="mid" />
                        </div>
                        <span className="num" style={{ textAlign: "right" }}>
                          {ready ? `${Math.round(k * 100)}%` : <span className="muted">{c.n}/6</span>}
                        </span>
                      </div>
                    );
                  })}
                </>
              ) : <div className="empty">Nog niets geleerd. De terugblik verzamelt nu voorbeelden; de eerste leerronde volgt binnen 15 minuten.</div>}
            </div>
          </section>

          {/* ---- trechter */}
          <section className="panel">
            <div className="panel-head"><span>Nieuwstrechter vandaag</span><span className="hint">van alles wat binnenkomt naar een trade</span></div>
            <div className="funnel">
              {[
                { label: "Berichten verzameld", n: funnel.news, c: "var(--blue)" },
                { label: "Snel gecheckt", n: funnel.checked, c: "var(--text-2)" },
                { label: "Echt relevant", n: funnel.relevant, c: "var(--cyan)" },
                { label: "Diep geanalyseerd", n: funnel.deep, c: "var(--violet)" },
                { label: "Trades", n: funnel.trades, c: "var(--amber)" },
              ].map((f, i, arr) => {
                const max = Math.max(1, arr[0].n);
                return (
                  <div className="funnel-step" key={f.label}>
                    <div className="funnel-top"><span>{f.label}</span><b className="num" style={{ color: f.c }}>{f.n}</b></div>
                    <div className="funnel-bar"><span style={{ width: `${Math.max(f.n ? 2 : 0, (f.n / max) * 100)}%`, background: f.c }} /></div>
                    {i > 0 && arr[i - 1].n > 0 && <div className="funnel-rate">{Math.round((f.n / arr[i - 1].n) * 100)}% door</div>}
                  </div>
                );
              })}
            </div>
          </section>

          {/* ---- open trades */}
          <section className="panel">
            <div className="panel-head"><span>Open trades</span><span className="hint">{open.length} open</span></div>
            {open.length ? (
              <div className="wrap"><table className="table">
                <thead><tr><th>Markt</th><th>Kant</th><th>Instap</th><th>Doel</th><th>Nu</th><th>Inzet</th><th>W/V</th><th>Geopend</th></tr></thead>
                <tbody>{open.map((t) => {
                  const m = byId.get(t.market_id); const now = sellPrice(t, m);
                  const pnl = now === null ? null : Number(t.shares) * now - Number(t.stake_usd);
                  return (<tr key={t.id}>
                    <td className="q"><a href={pmUrl(m)} target="_blank">{m?.question ?? t.market_id}</a></td>
                    <td className={t.side === "yes" ? "side-yes" : "side-no"}>{sideOf(t, m)}{t.strategy === "arb" ? <span className="tag arb" style={{ marginLeft: 6 }}>arb</span> : null}</td>
                    <td className="num">{pct(t.entry_price)}</td><td className="num">{pct(t.target_price)}</td>
                    <td className="num">{pct(now)}</td><td className="num">{usd(t.stake_usd)}</td>
                    <td className={`num ${cls(pnl)}`}>{usd(pnl, true)}</td><td className="num small dim">{when(t.opened_at)}</td>
                  </tr>);
                })}</tbody>
              </table></div>
            ) : <div className="empty">Geen open trades. De bot opent er pas een als nieuws de kans duidelijk verschuift.</div>}
          </section>

          {/* ---- rekenfouten */}
          <section className="panel">
            <div className="panel-head"><span>Rekenfouten tussen markten</span><span className="hint">gegarandeerde winst als prijzen niet kloppen</span></div>
            {arbs.length ? (
              <div className="wrap"><table className="table">
                <thead><tr><th>Wat klopt er niet</th><th>Winst</th><th>Laatst gezien</th><th></th></tr></thead>
                <tbody>{arbs.map((a) => (<tr key={a.key}>
                  <td className="q">
                    <div className="chips"><span className="tag arb">{a.kind === "sum" ? "som ≠ 100%" : "drempel-ladder"}</span></div>
                    <a href={`https://polymarket.com/event/${a.event_slug}`} target="_blank">{a.description}</a>
                    <div className="reason">{a.legs.map((l) => `${l.side.toUpperCase()} ${l.q} @ ${(l.price * 100).toFixed(1)}¢`).join(" · ")}</div>
                  </td>
                  <td className="num pos">+{(Number(a.edge) * 100).toFixed(1)}%</td>
                  <td className="num small dim">{when(a.last_seen)}</td>
                  <td className="small">{a.acted ? <span className="tag ok">benut</span> : null}</td>
                </tr>))}</tbody>
              </table></div>
            ) : <div className="empty">Nog geen rekenfouten gevonden. De bot controleert elke 5 minuten of gekoppelde markten samen kloppen.</div>}
          </section>

          {/* ---- cross-platform arbitrage */}
          <CrossSection />

          {/* ---- signalen */}
          <section className="panel">
            <div className="panel-head"><span>Live inschattingen</span><span className="hint">nieuws → bewijs → nieuwe kans</span></div>
            {evals.length ? (
              <div className="wrap"><table className="table">
                <thead><tr><th>Nieuws</th><th>Markt</th><th>Prijs</th><th>Bewijs</th><th>Bot</th><th>Verschil</th><th></th></tr></thead>
                <tbody>{evals.map((e) => {
                  const m = byId.get(e.market_id);
                  return (<tr key={e.id}>
                    <td className="q">
                      <div className="chips">
                        <span className={`tag ${e.stage === "deep" ? "deep" : ""}`}>{e.stage === "deep" ? "diep" : "snel"}</span>
                        <span className="tag">{cat(e.category)}</span>
                        {e.pm_news ? <span className="tag">{SRC_NL[e.pm_news.source_type] ?? e.pm_news.source_type}</span> : null}
                      </div>
                      {e.pm_news ? <a href={e.pm_news.url} target="_blank">{e.pm_news.title}</a> : "–"}
                      {e.reasoning ? <div className="reason">{e.reasoning}</div> : null}
                    </td>
                    <td className="q small"><a href={pmUrl(m)} target="_blank" className="dim">{m?.question ?? e.market_id}</a></td>
                    <td className="num">{pct(e.prior)}</td>
                    <td className="num">{e.relevant ? `×${Number(e.likelihood_ratio).toFixed(2)}` : <span className="muted">ruis</span>}</td>
                    <td className="num">{pct(e.posterior)}</td>
                    <td className={`num ${cls(e.edge)}`}>{Number(e.edge) > 0 ? "+" : ""}{(Number(e.edge) * 100).toFixed(1)}pt</td>
                    <td className="small">{e.acted ? <span className="tag ok">trade</span> : e.priced_in ? <span className="muted">ingeprijsd</span> : null}</td>
                  </tr>);
                })}</tbody>
              </table></div>
            ) : <div className="empty">Nog geen inschattingen.</div>}
          </section>

          {/* ---- lessen + gesloten trades */}
          <section className="two">
            <div className="panel">
              <div className="panel-head"><span>Lessen uit eigen fouten</span><span className="hint">gaan mee in elke inschatting</span></div>
              {lessons.length ? (
                <div className="wrap"><table className="table"><tbody>{lessons.map((l) => (
                  <tr key={l.id}><td style={{ width: 110 }}><span className="tag">{cat(l.category)}</span></td><td>{l.lesson}</td></tr>
                ))}</tbody></table></div>
              ) : <div className="empty">Nog geen lessen. Ze verschijnen zodra er genoeg afgeronde voorbeelden zijn.</div>}
            </div>
            <div className="panel">
              <div className="panel-head"><span>Gesloten trades</span><span className="hint">{closedCount} totaal</span></div>
              {closed.length ? (
                <div className="wrap"><table className="table">
                  <thead><tr><th>Markt</th><th>Kant</th><th>W/V</th><th>Reden</th></tr></thead>
                  <tbody>{closed.slice(0, 25).map((t) => {
                    const m = byId.get(t.market_id);
                    return (<tr key={t.id}>
                      <td className="q small"><a href={pmUrl(m)} target="_blank">{m?.question ?? t.market_id}</a></td>
                      <td className={t.side === "yes" ? "side-yes" : "side-no"}>{sideOf(t, m)}{t.strategy === "arb" ? <span className="tag arb" style={{ marginLeft: 6 }}>arb</span> : null}</td>
                      <td className={`num ${cls(t.pnl_usd)}`}>{usd(t.pnl_usd, true)}</td>
                      <td className="small dim">{t.exit_reason}</td>
                    </tr>);
                  })}</tbody>
                </table></div>
              ) : <div className="empty">Nog geen gesloten trades.</div>}
            </div>
          </section>

          {/* ---- markten */}
          <section className="panel">
            <div className="panel-head"><span>Gevolgde markten</span><span className="hint">{watching.length} markten</span></div>
            {watching.length ? (
              <div className="wrap"><table className="table">
                <thead><tr><th>Markt</th><th>Categorie</th><th>Kans</th><th>24 uur</th><th>Liquiditeit</th><th>Sluit (NY)</th></tr></thead>
                <tbody>{watching.map((m) => (<tr key={m.id}>
                  <td className="q"><a href={pmUrl(m)} target="_blank">{m.question}</a></td>
                  <td><span className="tag">{cat(m.category)}</span></td>
                  <td className="num">{pct(m.yes_price)}{m.outcome_yes && m.outcome_yes.toLowerCase() !== "yes" ? <span className="small dim"> {m.outcome_yes}</span> : null}{m.jump_at && Date.now() - Date.parse(m.jump_at) < 3600_000 ? <span className="tag arb" style={{ marginLeft: 6 }}>sprong</span> : null}</td>
                  <td><Sparkline data={sparkBy.get(m.id) ?? []} /></td>
                  <td className="num dim">{m.liquidity ? `$${Math.round(Number(m.liquidity)).toLocaleString("en-US")}` : "–"}</td>
                  <td className="num small dim">{when(m.end_date)}</td>
                </tr>))}</tbody>
              </table></div>
            ) : <div className="empty">Nog geen markten.</div>}
          </section>

          {/* ---- runs */}
          <section className="panel">
            <div className="panel-head"><span>Systeemlog</span><span className="hint">laatste 10 rondes</span></div>
            <div className="wrap"><table className="table">
              <tbody>{runs.map((r) => (<tr key={r.id}>
                <td className="num small dim" style={{ width: 120 }}>{when(r.created_at)}</td>
                <td className="mono small" style={{ width: 80 }}>{r.job}</td>
                <td style={{ width: 50 }}>{r.ok ? <span className="tag ok">ok</span> : <span className="tag bad">fout</span>}</td>
                <td className="small dim">{r.message}</td>
              </tr>))}</tbody>
            </table></div>
          </section>
        </main>

        <aside className="side"><AgentPanel today={{ news: funnel.news, checked: funnel.checked, relevant: funnel.relevant, deep: funnel.deep, trades: funnel.trades }} /></aside>
      </div>
    </>
  );
}
