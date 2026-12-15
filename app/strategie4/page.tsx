// Strategie 4+ (Polymarket internationaal <-> Kalshi 15 min, met verkoopregel) — papiertest op de eigen server.
// De server schrijft s4.json; deze pagina leest dat serverkant uit.
import Link from "next/link";
import AutoRefresh from "../AutoRefresh";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Strategie 4+ (Polymarket ↔ Kalshi)" };

const SRC = "http://142.93.39.46:8080/s4.json";
const NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP", doge: "DOGE", hype: "HYPE", bnb: "BNB" };

type Row = { asset: string; start: number; combo: string; pairs: number; price: number; cost: number; status: string; pnl: number | null; exited?: boolean; exit: string | null; hold_pnl?: number | null; mismatch: boolean | null; pm: string | null; k: string | null; note?: string };
type V = {
  id: string; name: string; start: number; balance: number; pnl: number; trades: number; settled: number; open: number;
  wins: number; losses: number; exits: number; exits_pnl: number; exits_vs_hold?: number; mismatch_trades: number; mismatch_hit: number; mismatch_avoided: number;
  staked: number; recent: Row[]; curve: [number, number][];
};
type D = { updated: number; started: number; compared: number; mismatches: number; versions: V[] };
const HOW: Record<string, string> = {
  a: "Kijkt één keer, precies 60 seconden voor het einde: staat de koers dan binnen 0,03% van de startprijs, dan verkoopt hij het paar.",
  b: "Bewaakt de hele laatste 2 minuten (elke ±2 s). Rekent steeds uit hoe groot de kans is dat de platforms het oneens worden en wat dat zou kosten, en vergelijkt dat met wat verkopen nú echt oplevert; alleen als het risico duurder is, verkoopt hij. Controleert ook direct na elke aankoop of de prijs op beide platforms nog echt te krijgen was.",
  c: "Als B, plus: geen nieuwe aankopen in de laatste 6 minuten als de koers binnen 0,05% van de startprijs staat. Alle 7 dure verliezen van de oude strategie 4 waren precies zulke late instappen.",
  d: "Nieuw (14 dec): het prijsverschil tussen Kalshi en Polymarket schommelt rond een vast gemiddelde. Daarmee is vooraf te zien welk van de twee paren het risico op 'allebei verliezen' draagt; D koopt alleen het andere paar. In 7 dagen data (4.174 rondes) ging het op die veilige kant 5 keer mis, op de riskante kant 25 keer. Houdt altijd vast tot de uitslag: op de veilige kant levert 'oneens' vaker dubbele winst op dan dubbel verlies.",
  e: "Als D, maar koopt alleen als de richting duidelijk is (verwachte verschuiving minstens 0,005%). Minder trades; in de 7 dagen data ging het op die rondes 2 keer mis van de 1.431.",
  f: "Nieuw idee (15 dec): koopt het paar onder $1 net als B, tot minuut 10. Wacht dan niet op de uitslag, maar verkoopt het paar terug zodra dat na alle kosten minstens 0,5c per paar winst oplevert (elke ±2 s gecontroleerd, met verse orderboeken). Dan maakt het niet uit of de platforms het oneens worden. Lukt terugverkopen niet op tijd, dan in de laatste 2 minuten de slimme regel van B.",
  g: "Als F, maar koopt alleen tot minuut 6, zodat er meer tijd is om met winst terug te verkopen. F en G naast elkaar laten zien wat het beste laatste moment om te kopen is."
};
const ACC: Record<string, string> = { a: "#7aa2ff", b: "#3ddc84", c: "#ffb454", d: "#c58cff", e: "#ff7ab6", f: "#5ad1e6", g: "#e6d35a" };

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
  const pre = r.exited ? "vooraf verkocht · " : "";
  if (r.status === "settled") return pre + (r.mismatch ? `platforms oneens (PM ${r.pm}, Kalshi ${r.k})` : "afgerekend");
  if (r.status === "exited") return "vooraf verkocht, wacht op uitslag";
  return "wacht op uitslag";
}

function Version({ v }: { v: V }) {
  return (
    <section className="am-p" style={{ ["--acc" as string]: ACC[v.id] ?? "#7aa2ff" }}>
      <h3>{v.name}</h3>
      <p className="muted small" style={{ marginTop: 0 }}>{HOW[v.id]}</p>
      <div className="am-bal">
        <div>
          <span>Testsaldo</span>
          <b>{usd(v.balance)}</b>
          <em className={cls(v.pnl)}>{usd(v.pnl, true)} sinds start {usd(v.start)}</em>
        </div>
        <div className="am-k">
          <span><b>{v.trades}</b> trades · <b>{v.open}</b> wacht · <b>{v.wins}</b>/<b>{v.losses}</b> winst/verlies</span>
          <span><b>{v.exits}</b> keer vooraf verkocht{v.exits_vs_hold !== undefined && v.exits ? <> · t.o.v. vasthouden {" "}<b className={cls(v.exits_vs_hold)}>{usd(v.exits_vs_hold, true)}</b></> : null}</span>
          <span>oneens bij onze trades: <b>{v.mismatch_trades}</b> ({v.mismatch_avoided} vooraf verkocht, {v.mismatch_hit} geraakt)</span>
          <span><b>{usd(v.staked)}</b> ingezet</span>
        </div>
      </div>
      <Curve pts={v.curve} start={v.start} />
      {v.recent.length === 0 ? (
        <p className="am-foot">Nog geen trades. De bot koopt alleen als een paar na alle kosten minstens 1¢ winst geeft; dat komt niet elke ronde voor.</p>
      ) : (
        <table className="mm-t">
          <thead><tr><th>Ronde</th><th>Munt</th><th>Paar</th><th>Prijs</th><th>Inzet</th><th>Status</th><th>Resultaat</th></tr></thead>
          <tbody>
            {v.recent.slice(0, 15).map((r) => (
              <tr key={`${r.asset}${r.start}`} title={[r.exit, r.note].filter(Boolean).join(" · ")}>
                <td>{hm(r.start)}–{hm(r.start + 900)}</td>
                <td>{NL[r.asset] ?? r.asset}</td>
                <td>{r.pairs}× {r.combo}</td>
                <td>{(r.price * 100).toFixed(1)}¢</td>
                <td>{usd(r.cost)}</td>
                <td>{statusText(r)}</td>
                <td className={cls(r.pnl)}>{r.pnl === null || r.pnl === undefined ? "wacht…" : usd(r.pnl, true)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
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
          <Link className="w-pill link" href="/master">Master</Link>
          <Link className="w-pill link" href="/predictfun">Strategie 10+</Link>
          <Link className="w-pill link" href="/polytutor">Polytutor</Link>
          <Link className="w-pill link" href="/sniper">Sniper</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: 0 }}>
          Zelfde methode als strategie 6, maar met Polymarket internationaal: koop UP aan de ene kant en NEE aan de andere als het paar na alle kosten minder dan $1 kost.
          Polymarket rekent af op Chainlink, Kalshi op CF Benchmarks; eindigt de koers vlak bij de startprijs, dan kunnen ze het oneens zijn. In de oude strategie 4 kostte
          dat 7 keer bijna de hele inzet. Nieuw: staat de koers 60 seconden voor het einde nog binnen 0,03% van de startprijs, dan verkoopt de bot het paar tegen de echte
          biedingen. Zeven versies met elk een ander veiligheidsplan draaien naast elkaar. Per versie $200 nepgeld, max $30 per ronde, echte orderboeken en kosten,
          uitslag rechtstreeks van beide platforms. Tip: beweeg over een trade voor de uitleg waarom hij verkocht of vasthield.
        </p>

        {!d && (
          <section className="am-p"><h3>Server niet bereikbaar</h3><p className="muted small">Het statusbestand van de server antwoordde niet. Probeer het over een minuut opnieuw; de bot draait daar gewoon door.</p></section>
        )}

        {d && (
          <>
            <p className="muted small" style={{ margin: 0 }}>
              Sinds de start van deze test: platforms oneens in <b>{d.mismatches}</b> van {d.compared} afgeronde rondes (alle munten, ook zonder trade).
              Elke versie heeft een eigen testsaldo en eigen trades; ze kijken naar dezelfde markten.
            </p>
            {(d.versions ?? []).map((v) => <Version key={v.id} v={v} />)}
          </>
        )}

        <p className="muted small">{d ? `Server bijgewerkt ${nl(d.updated)} · ` : ""}ververst elke minuut</p>
      </main>
    </>
  );
}
