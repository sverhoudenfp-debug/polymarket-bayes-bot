// BTC 5-minuten Up/Down — dashboardblokken
import { ago, cls, Empty, Panel, usd, when } from "./cross";

export type Btc5Round = {
  id: number; slug: string; start_ts: string; end_ts: string; question: string | null; status: string;
  first_side: "up" | "down" | null; first_shares: number | null; first_avg: number | null; first_cost: number | null; first_fees: number | null; first_at: string | null;
  second_side: "up" | "down" | null; second_avg: number | null; second_cost: number | null; second_fees: number | null; second_at: string | null;
  combined_avg: number | null; net_expected: number | null; best_opp_seen: number | null;
  was_hedged: boolean | null; winner: "up" | "down" | null; payout: number | null; pnl: number | null; note: string | null;
};
export type Btc5Stats = {
  rounds: number; skipped: number; entered: number; hedged: number; unhedged: number; waiting_second: number; settled: number;
  pnl: number; pnl_hedged: number; pnl_unhedged: number; wins: number; losses: number; invested_settled: number;
  expected_open: number; risk_open: number; avg_combined: number | null; rounds_24h: number; hedged_24h: number; pnl_24h: number;
};

const SIDE = (s: string | null) => (s === "up" ? "UP" : s === "down" ? "DOWN" : "–");
const c1 = (x: number | null | undefined) => (x === null || x === undefined ? "–" : `${(Number(x) * 100).toFixed(1)}¢`);
const STATUS: Record<string, { t: string; c: string }> = {
  waiting: { t: "zoekt instap", c: "" }, first_filled: { t: "wacht op 2e kant", c: "warn" }, hedged: { t: "gedekt", c: "ok" },
  unhedged: { t: "ONGEDEKT", c: "bad" }, skipped: { t: "overgeslagen", c: "" }, settled: { t: "afgewikkeld", c: "" },
};
const etTime = (iso: string) => new Date(iso).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" });

export function Btc5Kpis({ st }: { st?: Btc5Stats }) {
  const s = st ?? ({} as Btc5Stats);
  const entered = Number(s.entered ?? 0), hedged = Number(s.hedged ?? 0);
  const roi = Number(s.invested_settled) > 0 ? Number(s.pnl) / Number(s.invested_settled) : null;
  return (
    <section className="kpis">
      <div className="kpi"><div className="label">Netto resultaat</div><div className={`value ${cls(Number(s.pnl ?? 0))}`}>{usd(Number(s.pnl ?? 0), true)}</div>
        <div className="sub">gedekt {usd(Number(s.pnl_hedged ?? 0), true)} · ongedekt {usd(Number(s.pnl_unhedged ?? 0), true)}</div></div>
      <div className="kpi"><div className="label">Laatste 24 uur</div><div className={`value ${cls(Number(s.pnl_24h ?? 0))}`}>{usd(Number(s.pnl_24h ?? 0), true)}</div>
        <div className="sub">{s.rounds_24h ?? 0} rondes · {s.hedged_24h ?? 0} gedekt</div></div>
      <div className="kpi"><div className="label">Gedekt</div><div className="value">{entered ? `${Math.round((hedged / entered) * 100)}%` : "–"}</div>
        <div className="sub">{hedged} van {entered} instappen kregen beide kanten</div></div>
      <div className="kpi"><div className="label">Gem. paarprijs</div><div className="value">{c1(s.avg_combined)}</div><div className="sub">UP + DOWN samen (gedekte rondes)</div></div>
      <div className="kpi"><div className="label">Open risico</div><div className={`value ${Number(s.risk_open) > 0 ? "neg" : ""}`}>{usd(Number(s.risk_open ?? 0))}</div>
        <div className="sub">{s.waiting_second ?? 0} wacht op 2e kant · {s.unhedged ?? 0} ongedekt totaal</div></div>
      <div className="kpi"><div className="label">ROI</div><div className={`value ${roi === null ? "" : cls(roi)}`}>{roi === null ? "–" : `${(roi * 100).toFixed(2)}%`}</div>
        <div className="sub">{s.wins ?? 0} winst · {s.losses ?? 0} verlies · {s.settled ?? 0} afgewikkeld</div></div>
    </section>
  );
}

export function Btc5Rounds({ list }: { list: Btc5Round[] }) {
  if (!list.length) return <Empty>Nog geen rondes. De bot begint bij de eerstvolgende 5-minutenmarkt.</Empty>;
  return (
    <div className="wrap"><table className="table">
      <thead><tr><th>Ronde (ET)</th><th>Status</th><th>1e kant</th><th>2e kant</th><th>Paar</th><th>Uitslag</th><th>Resultaat</th><th>Toelichting</th></tr></thead>
      <tbody>{list.map((r) => {
        const st = STATUS[r.status] ?? { t: r.status, c: "" };
        const hedgedView = r.status === "settled" ? (r.was_hedged ? { t: "afgewikkeld · gedekt", c: "ok" } : { t: "afgewikkeld · ongedekt", c: "bad" }) : st;
        return (<tr key={r.id}>
          <td className="num small">{etTime(r.start_ts)}–{etTime(r.end_ts)}</td>
          <td><span className={`tag ${hedgedView.c}`}>{hedgedView.t}</span></td>
          <td className="small">{r.first_side ? <>{r.first_shares} × {SIDE(r.first_side)} à {c1(r.first_avg)}</> : "–"}</td>
          <td className="small">{r.second_side ? <>{SIDE(r.second_side)} à {c1(r.second_avg)}</> : r.first_side ? <span className="dim">laagste {SIDE(r.first_side === "up" ? "down" : "up")}: {c1(r.best_opp_seen)}</span> : "–"}</td>
          <td className="num small">{c1(r.combined_avg)}</td>
          <td className="small">{r.winner ? SIDE(r.winner) : "–"}</td>
          <td className={`num ${r.pnl === null ? "" : cls(Number(r.pnl))}`}>{r.pnl === null ? (r.net_expected !== null ? <span className="dim">verwacht {usd(Number(r.net_expected), true)}</span> : "–") : usd(Number(r.pnl), true)}</td>
          <td className="small dim">{r.note ?? ""}</td>
        </tr>);
      })}</tbody>
    </table></div>
  );
}

export function Btc5Explain({ s }: { s: Record<string, unknown> }) {
  const stake = Number(s.btc5_stake_usd ?? 10), net = Number(s.btc5_min_net_per_pair ?? 0.02), margin = Number(s.btc5_safety_margin ?? 0.005);
  return (
    <div className="explain small">
      <p><b>Zo werkt het.</b> Elke 5 minuten start een nieuwe markt &ldquo;Bitcoin Up or Down&rdquo;. In de eerste {String(s.btc5_entry_window_sec ?? 60)} seconden koopt de bot de
        goedkoopste kant voor ±{usd(stake)} (max {Math.round(Number(s.btc5_max_first_price ?? 0.6) * 100)}¢). Daarna volgt hij elke ±2 seconden het orderboek van de andere kant en koopt
        <b> precies evenveel aandelen</b> zodra het paar na kosten (5% × p × (1 − p) per aandeel) en {Math.round(margin * 1000) / 10}¢ veiligheidsmarge minstens
        <b> {Math.round(net * 1000) / 10}¢ per paar</b> oplevert. Dan betaalt één kant hoe dan ook $1.</p>
      <p><b>Risico.</b> Lukt de tweede kant niet vóór {String(s.btc5_stop_before_end_sec ?? 10)} s voor het einde, dan blijft de eerste aankoop <span className="neg">ongedekt</span> open tot de
        uitslag: dan win je de hele inzet terug óf verlies je hem. Dit is dus géén gegarandeerde winst zolang de tweede kant niet gekocht is. Alles is nep-geld (paper).</p>
    </div>
  );
}

export const lastRoundAgo = (list: Btc5Round[]) => (list[0] ? `${ago(list[0].start_ts)} geleden gestart (${when(list[0].start_ts)} NY)` : "nog geen ronde");
