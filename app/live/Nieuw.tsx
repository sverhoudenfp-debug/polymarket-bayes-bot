"use client";
// De nieuwe strategieën met nepgeld (nieuw.py op de server).
type Last = { t: number; title: string; pnl: number; paid: number; reason: string };
export type StratRow = {
  k: string; name: string; about: string; n: number; wins: number; pnl: number; staked: number; open: number; open_pnl: number;
  orders: number; fills: number; misses: number; margin: number; curve: number[]; last: Last[];
};
export type LabDoc = { t: number; started: number; rows: StratRow[]; slow?: { bekeken?: number; kansen?: number }; side6?: { k: string; n: number; wins: number; pnl: number }[] };

const enough = (k: string) => (k === "6" ? 500 : 200);
const usd = (x: number) => `${x >= 0.005 ? "+" : x <= -0.005 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const tone = (x: number) => (x >= 0.005 ? "pos" : x <= -0.005 ? "neg" : "");

function verdict(r: StratRow): [string, string] {
  if (r.n < enough(r.k)) return [`Te vroeg voor een oordeel: ${r.n} van ${enough(r.k)}`, ""];
  if (r.pnl > r.margin) return ["Lijkt echt winst te maken", "pos"];
  if (r.pnl < -r.margin) return ["Lijkt echt verlies te maken", "neg"];
  return ["Kan nog toeval zijn", "warn"];
}

function Chart({ v }: { v: number[] }) {
  const lo = Math.min(0, ...v), hi = Math.max(0, ...v), s = hi - lo || 1, y = (x: number) => 54 - ((x - lo) / s) * 48;
  return (
    <svg className={`nw-ch ${tone(v[v.length - 1] ?? 0)}`} viewBox="0 0 100 60" preserveAspectRatio="none" aria-hidden>
      <line x1="0" x2="100" y1={y(0)} y2={y(0)} />
      {v.length > 1 ? <polyline points={v.map((x, i) => `${((i / (v.length - 1)) * 100).toFixed(1)},${y(x).toFixed(1)}`).join(" ")} /> : null}
    </svg>
  );
}

export default function Nieuw({ d, now }: { d: LabDoc; now: number }) {
  const rows = d.rows.filter((r) => r.about);
  if (!rows.length) return null;
  const old = now ? now / 1000 - d.t : 0, h = (d.t - d.started) / 3600;
  const run = h < 1 ? `${Math.max(0, Math.round(h * 60))} min` : h < 48 ? `${Math.floor(h)} uur` : `${Math.floor(h / 24)} dagen`;
  return (
    <section id="lv-lab" className="nw cx-in">
      <div className="cx-h2"><span>Nieuwe strategieën</span><b>Testen met nepgeld</b><em>{old > 180 ? "Geen nieuwe gegevens: de test staat stil" : `Loopt ${run} · elk begonnen met $200`}</em></div>
      <div className="nw-grid">
        {rows.map((r) => {
          const [t, c] = verdict(r), what = r.k === "3" ? "Markten" : "Rondes";
          return (
            <article key={r.k} className="cx-card nw-c">
              <h3><i>{r.k}</i>{r.name}</h3>
              <p className="nw-a">{r.about}</p>
              <div className="nw-big"><b className={tone(r.pnl)}>{usd(r.pnl)}</b><span>resultaat{r.open ? <> · <em className={tone(r.open_pnl)}>{usd(r.open_pnl)}</em> in {r.open} open</> : null}</span></div>
              <Chart v={r.curve} />
              <dl>
                <div><dt>{what} klaar</dt><dd>{r.n}</dd></div>
                <div><dt>Met winst</dt><dd>{r.n ? `${Math.round((r.wins / r.n) * 100)}%` : "–"}</dd></div>
                <div><dt>Per $1 inzet</dt><dd className={tone(r.staked ? r.pnl / r.staked : 0)}>{r.staked ? `${r.pnl < 0 ? "−" : "+"}${Math.abs((r.pnl / r.staked) * 100).toFixed(1)}¢` : "–"}</dd></div>
                <div><dt>Orders gevuld</dt><dd>{r.fills}<small> van {r.orders}</small></dd></div>
              </dl>
              <p className={`nw-v ${c}`}>{t}</p>
              {r.k === "6" && d.side6 ? (
                <p className="nw-m">Meting, telt niet mee: {d.side6.map((x, i) => <span key={x.k}>{i ? " · " : ""}{x.k} <b className={tone(x.pnl)}>{x.n ? usd(x.pnl) : "–"}</b> ({x.n})</span>)}</p>
              ) : null}
              {r.last.length ? (
                <ul>
                  {r.last.slice(0, 4).map((x) => (
                    <li key={`${x.t}${x.title}`}><span title={x.title}>{x.title}</span><time>{new Date(x.t * 1000).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}</time><b className={tone(x.pnl)}>{usd(x.pnl)}</b></li>
                  ))}
                </ul>
              ) : <p className="nw-e">{r.k === "3" && d.slow?.bekeken ? `Volgt ${d.slow.bekeken} markten. Nog niets afgerond.` : "Nog niets afgerond."}</p>}
            </article>
          );
        })}
      </div>
    </section>
  );
}
