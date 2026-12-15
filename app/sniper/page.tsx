// Sniper-papiertest (Benj4minCup "TWAP End-Cycle Sniper") op de eigen server: Buy1 en Buy3 naast elkaar.
// De server schrijft elke minuut sniper.json; deze pagina leest dat uit (serverkant, dus geen gemengde http/https).
import Link from "next/link";
import AutoRefresh from "../AutoRefresh";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Sniper (laatste minuut)" };

const SRC = "http://142.93.39.46:8080/sniper.json";

type Row = { slug: string; t: number; side: string | null; shares: number; avg: number; cost: number; fees: number; sold: number; status: string; pnl: number | null };
type V = {
  id: string; name: string; how: string; error?: string;
  trades: number; settled: number; open: number; wins: number; losses: number;
  pnl: number; balance: number; start: number; fees: number; staked: number;
  recent: Row[]; curve: [number, number][];
};
type Data = { updated: number; versions: V[] };

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const cls = (x: number | null) => (x === null ? "" : x > 0 ? "pos" : x < 0 ? "neg" : "");
const nl = (t: number) => new Date(t * 1000).toLocaleString("nl-NL", { timeZone: "Europe/Amsterdam", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const windowOf = (slug: string) => {
  const ts = Number(slug.split("-").pop());
  if (!Number.isFinite(ts)) return slug;
  const f = (s: number) => new Date(s * 1000).toLocaleTimeString("nl-NL", { timeZone: "Europe/Amsterdam", hour: "2-digit", minute: "2-digit" });
  return `${f(ts)}–${f(ts + 300)}`;
};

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

export default async function Page() {
  let data: Data | null = null;
  try {
    const r = await fetch(SRC, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (r.ok) data = (await r.json()) as Data;
  } catch { data = null; }
  const acc = ["#ffb454", "#3ddc84"];

  return (
    <>
      <AutoRefresh seconds={60} />
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#ffb454", color: "#0b0d12" }}>SN</span>
          <div><div className="w-title">Test · Sniper (laatste minuut)</div><div className="w-sub">Bitcoin Up/Down 5 min · koopt alleen in de laatste 60 seconden · draait 24/7 op de eigen server · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/master">Master</Link>
          <Link className="w-pill link" href="/predictfun">Strategie 10+</Link>
          <Link className="w-pill link" href="/polytutor">Polytutor</Link>
          <Link className="w-pill link" href="/strategie4">Strategie 4+</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: 0 }}>
          Gebaseerd op de open-source &quot;TWAP End-Cycle Sniper&quot; van Benj4minCup. Deze markten worden afgerekend op het gemiddelde van de
          Bitcoin-koers over de laatste 60 seconden (TWAP). In de laatste minuut ligt een deel van dat gemiddelde dus al vast; daar probeert de bot
          op in te spelen. Elke trade is 10 aandelen, gekocht tegen de echte beste prijs op dat moment + 1¢ (voor vertraging) en met de echte
          Polymarket-kosten. Startsaldo per versie: $100 nepgeld. De uitslag van elke markt komt rechtstreeks van Polymarket.
        </p>

        {!data && (
          <section className="am-p"><h3>Server niet bereikbaar</h3><p className="muted small">Het statusbestand van de server antwoordde niet. Probeer het over een minuut opnieuw; de bot draait daar gewoon door.</p></section>
        )}

        {data && (
          <div className="hp-grid">
            {data.versions.map((v, i) => (
              <section key={v.id} className="am-p" style={{ ["--acc" as string]: acc[i % acc.length] }}>
                <h3>{v.name}</h3>
                <p className="muted small" style={{ marginTop: 0 }}>{v.how}</p>
                {v.error ? <p className="neg small">Fout bij uitrekenen: {v.error}</p> : (
                  <>
                    <div className="am-bal">
                      <div>
                        <span>Testsaldo</span>
                        <b>{usd(v.balance)}</b>
                        <em className={cls(v.pnl)}>{usd(v.pnl, true)} sinds start {usd(v.start)}</em>
                      </div>
                      <div className="am-k">
                        <span><b>{v.trades}</b> trades · <b>{v.open}</b> wacht op uitslag</span>
                        <span><b>{v.wins}</b>/<b>{v.losses}</b> winst/verlies</span>
                        <span><b>{usd(v.staked)}</b> ingezet · <b>{usd(v.fees)}</b> kosten</span>
                      </div>
                    </div>
                    <Curve pts={v.curve} start={v.start} />
                    {v.recent.length === 0 ? (
                      <p className="am-foot">Nog geen trades. De bot koopt alleen in de laatste minuut, en alleen als de voorwaarden kloppen; dat kan even duren.</p>
                    ) : (
                      <>
                        <table className="mm-t">
                          <thead><tr><th>Markt</th><th>Kant</th><th>Prijs</th><th>Inzet</th><th>Resultaat</th></tr></thead>
                          <tbody>
                            {v.recent.slice(0, 20).map((r) => (
                              <tr key={r.slug}>
                                <td title={nl(r.t)}>{windowOf(r.slug)}</td>
                                <td>{r.side === "Up" ? "Omhoog" : r.side === "Down" ? "Omlaag" : (r.side ?? "?")}</td>
                                <td>{(r.avg * 100).toFixed(0)}¢</td>
                                <td>{usd(r.cost)}</td>
                                <td className={cls(r.pnl)}>{r.pnl === null ? "wacht…" : usd(r.pnl, true)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        <p className="am-foot">Laatste {Math.min(20, v.recent.length)} markten met een trade (tijd = Nederlandse tijd).</p>
                      </>
                    )}
                  </>
                )}
              </section>
            ))}
          </div>
        )}

        <section className="am-p">
          <h3>Hoe realistisch is dit?</h3>
          <ul className="muted small" style={{ margin: 0, paddingLeft: 18 }}>
            <li>Kopen gebeurt tegen de echte beste verkoopprijs van dat moment + 1¢, nooit tegen een betere prijs. Is er geen aanbod, dan geen trade.</li>
            <li>Kosten zoals Polymarket ze rekent voor deze markten (aandelen × 0,05 × prijs × (1 − prijs)).</li>
            <li>De koers komt van Coinbase en het 60-secondengemiddelde wordt zelf berekend; Polymarket rekent af op Chainlink, dat enkele dollars kan afwijken. De echte uitslag komt wel van Polymarket.</li>
            <li>Alleen nep-geld: er staan geen sleutels of wallet op de server. Polymarket internationaal is vanuit de VS niet echt te gebruiken.</li>
          </ul>
        </section>

        <p className="muted small">
          {data ? `Server bijgewerkt ${nl(data.updated)} · ` : ""}ververst elke minuut
        </p>
      </main>
    </>
  );
}
