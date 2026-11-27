import { q, type Market, type Trade, type Evaluation, type Run, type Settings } from "@/lib/db";

export const dynamic = "force-dynamic";

const pct = (p: number | null | undefined) => (p === null || p === undefined ? "–" : `${(Number(p) * 100).toFixed(1)}%`);
const usd = (v: number | null | undefined) =>
  v === null || v === undefined ? "–" : `${Number(v) < 0 ? "-" : ""}$${Math.abs(Number(v)).toFixed(2)}`;
const cls = (v: number | null | undefined) => (v === null || v === undefined ? "" : Number(v) >= 0 ? "pos" : "neg");
const when = (s: string | null) =>
  s ? new Date(s).toLocaleString("nl-NL", { timeZone: "America/New_York", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "–";
const pmUrl = (m?: Market) => (m?.event_slug ? `https://polymarket.com/event/${m.event_slug}` : m?.slug ? `https://polymarket.com/market/${m.slug}` : "#");

function sellPrice(t: Trade, m?: Market): number | null {
  if (!m || m.yes_price === null) return null;
  return t.side === "yes" ? Number(m.best_bid ?? m.yes_price) : 1 - Number(m.best_ask ?? m.yes_price);
}

export default async function Page() {
  const [settingsRows, markets, trades, evals, runs] = await Promise.all([
    q<Settings>("pm_settings", "select=*"),
    q<Market>("pm_markets", "select=*&order=liquidity.desc"),
    q<Trade>("pm_trades", "select=*&order=opened_at.desc&limit=200"),
    q<Evaluation>("pm_evaluations", "select=*,pm_news(title,url,source)&order=created_at.desc&limit=40"),
    q<Run>("pm_runs", "select=*&order=created_at.desc&limit=12"),
  ]);
  const s = settingsRows[0] ?? {};
  const byId = new Map(markets.map((m) => [m.id, m]));
  const open = trades.filter((t) => t.status === "open");
  const closed = trades.filter((t) => t.status !== "open");

  const realized = closed.reduce((a, t) => a + Number(t.pnl_usd ?? 0), 0);
  const unrealized = open.reduce((a, t) => {
    const p = sellPrice(t, byId.get(t.market_id));
    return p === null ? a : a + Number(t.shares) * p - Number(t.stake_usd);
  }, 0);
  const wins = closed.filter((t) => Number(t.pnl_usd ?? 0) > 0).length;
  const bankroll = Number(s.bankroll_usd ?? 0) + realized;
  const watching = markets.filter((m) => m.watching && !m.closed);
  const signals = evals.filter((e) => e.relevant && Math.abs(Number(e.edge)) >= Number(s.min_edge ?? 0.08));
  const lastRun = runs[0];

  return (
    <main>
      <div className="top">
        <div>
          <h1>Bayes Bot · Polymarket</h1>
          <div className="sub">Nieuws → nieuwe kans → handelen op het verschil met de marktprijs</div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span className={`badge ${s.mode === "live" ? "live" : "paper"}`}>{s.mode === "live" ? "LIVE" : "PAPER TRADING"}</span>
          {s.kill_switch ? <span className="badge bad">NOODSTOP AAN</span> : null}
          {lastRun ? (
            <span className={`badge ${lastRun.ok ? "ok" : "bad"}`}>laatste run {when(lastRun.created_at)}</span>
          ) : (
            <span className="badge">nog geen runs</span>
          )}
        </div>
      </div>

      <div className="cards">
        <div className="card"><div className="label">Kapitaal (nep)</div><div className="value">{usd(bankroll)}</div></div>
        <div className="card"><div className="label">Gerealiseerde winst</div><div className={`value ${cls(realized)}`}>{usd(realized)}</div></div>
        <div className="card"><div className="label">Open winst/verlies</div><div className={`value ${cls(unrealized)}`}>{usd(unrealized)}</div></div>
        <div className="card"><div className="label">Winrate</div><div className="value">{closed.length ? `${Math.round((wins / closed.length) * 100)}%` : "–"}</div><div className="small muted">{wins}/{closed.length} trades</div></div>
        <div className="card"><div className="label">Open trades</div><div className="value">{open.length}</div></div>
        <div className="card"><div className="label">Markten gevolgd</div><div className="value">{watching.length}</div></div>
      </div>

      <h2>Open trades</h2>
      {open.length ? (
        <div className="wrap"><table className="table">
          <thead><tr><th>Markt</th><th>Kant</th><th>Instap</th><th>Doel</th><th>Nu</th><th>Inzet</th><th>W/V</th><th>Geopend</th></tr></thead>
          <tbody>{open.map((t) => {
            const m = byId.get(t.market_id); const now = sellPrice(t, m);
            const pnl = now === null ? null : Number(t.shares) * now - Number(t.stake_usd);
            return (<tr key={t.id}>
              <td className="q"><a href={pmUrl(m)} target="_blank">{m?.question ?? t.market_id}</a></td>
              <td>{t.side.toUpperCase()}</td><td className="num">{pct(t.entry_price)}</td><td className="num">{pct(t.target_price)}</td>
              <td className="num">{pct(now)}</td><td className="num">{usd(t.stake_usd)}</td>
              <td className={`num ${cls(pnl)}`}>{usd(pnl)}</td><td className="num small">{when(t.opened_at)}</td>
            </tr>);
          })}</tbody>
        </table></div>
      ) : <div className="empty">Nog geen open trades. De bot opent er pas een als nieuws de kans duidelijk verschuift.</div>}

      <h2>Laatste inschattingen</h2>
      {evals.length ? (
        <div className="wrap"><table className="table">
          <thead><tr><th>Nieuws</th><th>Markt</th><th>Prijs</th><th>Bewijs (LR)</th><th>Onze kans</th><th>Verschil</th><th>Actie</th></tr></thead>
          <tbody>{evals.map((e) => {
            const m = byId.get(e.market_id);
            return (<tr key={e.id}>
              <td className="q">
                {e.pm_news ? <a href={e.pm_news.url} target="_blank">{e.pm_news.title}</a> : "–"}
                {e.reasoning ? <div className="small muted">{e.reasoning}</div> : null}
              </td>
              <td className="q small"><a href={pmUrl(m)} target="_blank">{m?.question ?? e.market_id}</a></td>
              <td className="num">{pct(e.prior)}</td>
              <td className="num">{e.relevant ? `×${Number(e.likelihood_ratio).toFixed(2)}` : <span className="muted">ruis</span>}</td>
              <td className="num">{pct(e.posterior)}</td>
              <td className={`num ${cls(e.edge)}`}>{(Number(e.edge) * 100).toFixed(1)} pt</td>
              <td className="small">{e.acted ? <span className="badge ok">trade</span> : e.priced_in ? <span className="muted">al ingeprijsd</span> : <span className="muted">–</span>}</td>
            </tr>);
          })}</tbody>
        </table></div>
      ) : <div className="empty">Nog geen inschattingen. Die verschijnen zodra er vers nieuws is en de AI-sleutel is ingesteld.</div>}
      <div className="small muted" style={{ marginTop: 8 }}>{signals.length} van de laatste {evals.length} inschattingen waren sterk genoeg voor een signaal.</div>

      <h2>Afgesloten trades</h2>
      {closed.length ? (
        <div className="wrap"><table className="table">
          <thead><tr><th>Markt</th><th>Kant</th><th>Instap</th><th>Uit</th><th>Inzet</th><th>W/V</th><th>Reden</th><th>Gesloten</th></tr></thead>
          <tbody>{closed.map((t) => {
            const m = byId.get(t.market_id);
            return (<tr key={t.id}>
              <td className="q"><a href={pmUrl(m)} target="_blank">{m?.question ?? t.market_id}</a></td>
              <td>{t.side.toUpperCase()}</td><td className="num">{pct(t.entry_price)}</td><td className="num">{pct(t.exit_price)}</td>
              <td className="num">{usd(t.stake_usd)}</td><td className={`num ${cls(t.pnl_usd)}`}>{usd(t.pnl_usd)}</td>
              <td className="small">{t.exit_reason}</td><td className="num small">{when(t.closed_at)}</td>
            </tr>);
          })}</tbody>
        </table></div>
      ) : <div className="empty">Nog geen afgesloten trades.</div>}

      <h2>Gevolgde markten</h2>
      {watching.length ? (
        <div className="wrap"><table className="table">
          <thead><tr><th>Markt</th><th>Kans (Yes)</th><th>Liquiditeit</th><th>Sluit</th></tr></thead>
          <tbody>{watching.map((m) => (<tr key={m.id}>
            <td className="q"><a href={pmUrl(m)} target="_blank">{m.question}</a></td>
            <td className="num">{pct(m.yes_price)}</td>
            <td className="num">{m.liquidity ? `$${Math.round(Number(m.liquidity)).toLocaleString("en-US")}` : "–"}</td>
            <td className="num small">{when(m.end_date)}</td>
          </tr>))}</tbody>
        </table></div>
      ) : <div className="empty">Nog geen markten. De eerste sync haalt ze binnen.</div>}

      <h2>Logboek</h2>
      {runs.length ? (
        <div className="wrap"><table className="table">
          <thead><tr><th>Tijd (NY)</th><th>Taak</th><th>Status</th><th>Bericht</th></tr></thead>
          <tbody>{runs.map((r) => (<tr key={r.id}>
            <td className="num small">{when(r.created_at)}</td><td>{r.job}</td>
            <td>{r.ok ? <span className="badge ok">ok</span> : <span className="badge bad">fout</span>}</td>
            <td className="small">{r.message}</td>
          </tr>))}</tbody>
        </table></div>
      ) : <div className="empty">Nog geen runs.</div>}
    </main>
  );
}
