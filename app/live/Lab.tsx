"use client";
// Compact overzicht van de versies die met nepgeld vergeleken worden (lab.py op de server).
export type LabRow = { k: string; name: string; n: number; wins: number; pnl: number; staked: number; open: number; tries: number; misses: number; margin: number; curve: number[] };
export type LabDoc = { t: number; started: number; markets: number; rows: LabRow[] };

const ENOUGH = 200;
const usd = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const tone = (x: number) => (x > 0 ? "pos" : x < 0 ? "neg" : "");

function verdict(r: LabRow): [string, string] {
  if (r.n < ENOUGH) return [`te vroeg (${r.n}/${ENOUGH})`, ""];
  if (r.pnl > r.margin) return ["lijkt winst", "pos"];
  if (r.pnl < -r.margin) return ["lijkt verlies", "neg"];
  return ["kan toeval zijn", "warn"];
}

function Spark({ v }: { v: number[] }) {
  if (v.length < 2) return <svg className="lb-sp" viewBox="0 0 100 26" aria-hidden />;
  const lo = Math.min(0, ...v), hi = Math.max(0, ...v), s = hi - lo || 1, y = (x: number) => 24 - ((x - lo) / s) * 22;
  return (
    <svg className={`lb-sp ${tone(v[v.length - 1])}`} viewBox="0 0 100 26" preserveAspectRatio="none" aria-hidden>
      <line x1="0" x2="100" y1={y(0)} y2={y(0)} />
      <polyline points={v.map((x, i) => `${((i / (v.length - 1)) * 100).toFixed(1)},${y(x).toFixed(1)}`).join(" ")} />
    </svg>
  );
}

export default function Lab({ d, now }: { d: LabDoc; now: number }) {
  const old = now ? now / 1000 - d.t : 0, hours = (d.t - d.started) / 3600;
  const run = hours < 1 ? `${Math.max(0, Math.round(hours * 60))} min` : hours < 48 ? `${Math.floor(hours)} uur` : `${Math.floor(hours / 24)} dagen`;
  return (
    <section id="lv-lab" className="cx-card lb cx-in">
      <div className="cx-h2"><span>Versies met nepgeld</span><b>Welke strategie doet het het best?</b><em>{old > 180 ? "geen nieuwe gegevens: de test staat stil" : `loopt ${run} · elke versie begon met $200`}</em></div>
      <div className="lb-wrap">
        <table>
          <thead><tr><th scope="col">Versie</th><th scope="col">Resultaat</th><th scope="col">Trades</th><th scope="col">Met winst</th><th scope="col">Per $1 inzet</th><th scope="col">Verloop</th><th scope="col">Oordeel</th></tr></thead>
          <tbody>
            {d.rows.map((r) => {
              const [t, c] = verdict(r), roi = r.staked ? r.pnl / r.staked : 0;
              return (
                <tr key={r.k}>
                  <th scope="row"><i>{r.k}</i>{r.name}</th>
                  <td className={tone(r.pnl)}><b>{usd(r.pnl)}</b></td>
                  <td>{r.n}{r.open ? <small> +{r.open} open</small> : null}</td>
                  <td>{r.n ? `${Math.round((r.wins / r.n) * 100)}%` : "–"}</td>
                  <td className={tone(roi)}>{r.n ? `${roi > 0 ? "+" : roi < 0 ? "−" : ""}${Math.abs(roi * 100).toFixed(0)}¢` : "–"}</td>
                  <td><Spark v={r.curve} /></td>
                  <td className={c}>{t}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
