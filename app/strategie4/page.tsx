// Strategie 4+ (Polymarket internationaal <-> Kalshi 15 min, met verkoopregel) — papiertest op de eigen server.
// De server schrijft s4.json; deze pagina leest dat serverkant uit.
import Link from "next/link";
import AutoRefresh from "../AutoRefresh";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Strategie 4+ (Polymarket ↔ Kalshi)" };

const SRC = "http://142.93.39.46:8080/s4.json";
const NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP", doge: "DOGE", hype: "HYPE", bnb: "BNB" };

type Row = { asset: string; start: number; combo: string; pairs: number; price: number; cost: number; status: string; pnl: number | null; exit: string | null; mismatch: boolean | null; pm: string | null; k: string | null };
type D = {
  updated: number; started: number; start: number; balance: number; pnl: number; trades: number; settled: number; open: number;
  wins: number; losses: number; exits: number; exits_pnl: number; mismatch_trades: number; mismatch_hit: number; mismatch_avoided: number;
  compared: number; mismatches: number; staked: number; recent: Row[]; curve: [number, number][];
};

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const cls = (x: number | null) => (x === null ? "" : x > 0 ? "pos" : x < 0 ? "neg" : "");
const tz = { timeZone: "Europe/Amsterdam" } as const;
const nl = (t: number) => new Date(t * 1000).toLocaleString("nl-NL", { ...tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const hm = (t: number) => new Date(t * 1000).toLocaleTimeString("nl-NL", { ...tz, hour: "2-digit", minute: "2-digit" });

function Curve({ pts, start }: { pts: [number, number][]; start: number }) {
  if (pts.length < 2) return <p className="muted small">Grafiek verschijnt na de eerste afgeronde trades.</p>;
  const W = 600, H = 120, P = 6;
  const all = [start, ...pts.map((p) => p[1])];
  const lo = Math.min(...all), hi = Math.max(...all), span = hi - lo || 1;
  const x = (i: number) => P + (i / (pts.length - 1)) * (W - 2 * P);
  const y = (v: number) => H - P - ((v - lo) / span) * (H - 2 * P);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1][1];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="sn-curve" role="img" aria-label={`Saldoverloop, nu ${usd(last)}`}>
      <line x1={P} x2={W - P} y1={y(start)} y2={y(start)} className="sn-base" />
      <path d={d} className={last >= start ? "sn-up" : "sn-down"} />
    </svg>
  );
}

function statusText(r: Row) {
  if (r.status === "settled") return r.mismatch ? `uitslag: oneens (PM ${r.pm}, Kalshi ${r.k})` : "afgerekend";
  if (r.status === "exited") return "verkocht, wacht op uitslag";
  return "wacht op uitslag";
}

export default async function Page() {
  let d: D | null = null;
  try {
    const r = await fetch(SRC, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (r.ok) d = (await r.json()) as D;
  } catch { d = null; }

  return (
    <>
      <AutoRefresh seconds={60} />
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#7aa2ff", color: "#0b0d12" }}>4+</span>
          <div><div className="w-title">Test · Strategie 4+ (Polymarket ↔ Kalshi)</div><div className="w-sub">15 min Up/Down · 7 munten · met verkoopregel tegen het prijsbronverschil · draait 24/7 op de eigen server · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/sniper">Sniper</Link>
          <Link className="w-pill link" href="/marketmaker">Market-maker</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: 0 }}>
          Zelfde methode als strategie 6, maar met Polymarket internationaal: koop UP aan de ene kant en NEE aan de andere als het paar na alle kosten minder dan $1 kost.
          Polymarket rekent af op Chainlink, Kalshi op CF Benchmarks; eindigt de koers vlak bij de startprijs, dan kunnen ze het oneens zijn. In de oude strategie 4 kostte
          dat 7 keer bijna de hele inzet. Nieuw: staat de koers 60 seconden voor het einde nog binnen 0,03% van de startprijs, dan verkoopt de bot het paar tegen de echte
          biedingen. Startsaldo $1.000 nepgeld, max $30 per ronde, echte orderboeken en kosten, uitslag rechtstreeks van beide platforms.
        </p>

        {!d && (
          <section className="am-p"><h3>Server niet bereikbaar</h3><p className="muted small">Het statusbestand van de server antwoordde niet. Probeer het over een minuut opnieuw; de bot draait daar gewoon door.</p></section>
        )}

        {d && (
          <>
            <section className="am-p" style={{ ["--acc" as string]: "#7aa2ff" }}>
              <h3>Testsaldo</h3>
              <div className="am-bal">
                <div>
                  <span>Saldo</span>
                  <b>{usd(d.balance)}</b>
                  <em className={cls(d.pnl)}>{usd(d.pnl, true)} sinds start {usd(d.start)} ({nl(d.started)})</em>
                </div>
                <div className="am-k">
                  <span><b>{d.trades}</b> trades · <b>{d.open}</b> wacht op uitslag · <b>{d.wins}</b>/<b>{d.losses}</b> winst/verlies</span>
                  <span><b>{d.exits}</b> keer vooraf verkocht (resultaat {usd(d.exits_pnl, true)})</span>
                  <span>platforms oneens: <b>{d.mismatches}</b> van {d.compared} rondes · bij onze trades {d.mismatch_trades}, waarvan <b>{d.mismatch_avoided}</b> vooraf verkocht en <b>{d.mismatch_hit}</b> geraakt</span>
                  <span><b>{usd(d.staked)}</b> ingezet</span>
                </div>
              </div>
              <Curve pts={d.curve} start={d.start} />
            </section>

            <section className="am-p">
              <h3>Trades</h3>
              {d.recent.length === 0 ? (
                <p className="am-foot">Nog geen trades. De bot koopt alleen als een paar na alle kosten minstens 1¢ winst geeft; dat komt niet elke ronde voor.</p>
              ) : (
                <table className="mm-t">
                  <thead><tr><th>Ronde</th><th>Munt</th><th>Paar</th><th>Prijs</th><th>Inzet</th><th>Status</th><th>Resultaat</th></tr></thead>
                  <tbody>
                    {d.recent.slice(0, 30).map((r) => (
                      <tr key={`${r.asset}${r.start}`} title={r.exit ?? ""}>
                        <td>{hm(r.start)}–{hm(r.start + 900)}</td>
                        <td>{NL[r.asset] ?? r.asset}</td>
                        <td>{r.pairs}× {r.combo}</td>
                        <td>{(r.price * 100).toFixed(1)}¢</td>
                        <td>{usd(r.cost)}</td>
                        <td>{r.exit && r.status !== "entered" && r.exit.includes("verkocht") ? "vooraf verkocht · " : ""}{statusText(r)}</td>
                        <td className={cls(r.pnl)}>{r.pnl === null || r.pnl === undefined ? "wacht…" : usd(r.pnl, true)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          </>
        )}

        <p className="muted small">{d ? `Server bijgewerkt ${nl(d.updated)} · ` : ""}ververst elke minuut</p>
      </main>
    </>
  );
}
