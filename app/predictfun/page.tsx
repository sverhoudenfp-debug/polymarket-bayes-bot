// Strategie 10+ (Polymarket internationaal <-> predict.fun, crypto 5 en 15 min, terugverkopen met winst) — papiertest op de eigen server.
// De server schrijft pf.json; deze pagina leest dat serverkant uit.
import Link from "next/link";
import AutoRefresh from "../AutoRefresh";
import LiveScope from "./LiveScope";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Strategie 10+ (Polymarket ↔ predict.fun)" };

const SRC = "http://142.93.39.46:8080/pf.json";

type G = { n: number; pnl: number; wins: number; losses: number };
type Row = {
  asset: string; tf: number; start: number; combo: string; pairs: number; raw: number; cost: number; status: string;
  pnl: number | null; why: string | null; held_s: number | null; best_gain: number | null; mismatch: boolean | null; note?: string;
};
type D = {
  updated: number; started: number; start: number; balance: number; pnl: number; trades: number; settled: number; open: number;
  flipped: G; forced: G; held: G; by_tf: Record<string, G>; by_asset: Record<string, G>; staked: number; markets: string[]; missed?: number; half?: number;
  recent: Row[]; curve: [number, number][];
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
  if (r.status === "entered") return "gekocht · wacht op kans om terug te verkopen";
  if (r.status === "exited") return "terugverkocht · wordt afgerekend";
  if (r.status === "forced") return "op tijd verkocht · rest wacht op uitslag";
  if (r.why?.startsWith("terugverkocht")) return `terugverkocht met winst${r.held_s != null ? ` na ${r.held_s} s` : ""}`;
  if (r.why?.includes("T-")) return "niet met winst terug te verkopen · op tijd verkocht";
  return r.mismatch ? "vastgehouden · platforms oneens" : "vastgehouden tot de uitslag";
}

const grp = (g: G | undefined) => (g && g.n ? `${g.n}× · ${usd(g.pnl, true)}` : "—");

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
          <span className="w-logo" style={{ background: "#5ad1e6", color: "#0b0d12" }}>10+</span>
          <div><div className="w-title">Test · Strategie 10+ (Polymarket ↔ predict.fun)</div><div className="w-sub">crypto Up/Down 5 en 15 min · paar kopen onder $1 en met winst terugverkopen · draait 24/7 op de eigen server · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/master">Master</Link>
          <Link className="w-pill link" href="/strategie4">Strategie 4+</Link>
          <Link className="w-pill link" href="/polytutor">Polytutor</Link>
          <Link className="w-pill link" href="/sniper">Sniper</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: 0 }}>
          De oude strategie 10 kocht Up op het ene en Down op het andere platform als het paar onder $1 kostte, en wachtte op de uitslag. Maar Polymarket en predict.fun
          rekenen af op een iets andere prijs en waren het in 10,5% van de rondes oneens, waardoor beide kanten verloren. Nieuw: de bot wacht niet op de uitslag, maar
          verkoopt het paar terug zodra dat na alle kosten minstens 0,5¢ per paar winst oplevert (elke ±2 s gecontroleerd tegen de echte biedingen). Lukt dat niet,
          dan verkoopt hij op 2 minuten (15 min) of 1 minuut (5 min) voor het einde. Kopen tot minuut 13 (15 min) of minuut 4 (5 min): paren van 88¢ of minder met max $30 (na het eerste kwart van de ronde $15), paren van 89–90¢ met max $10. Nooit meer paren dan de kopers op beide platforms binnen 5¢ van het beste bod kunnen opnemen, zodat een noodverkoop niet diep door het boek zakt. Volgorde: eerst predict.fun (dunne kant); alleen als dat lukt Polymarket (diep boek, max 1¢ duurder dan gepland). Verdwijnt de predict.fun-prijs, dan wordt er niets gekocht. Hij verkoopt zodra het bod ±2¢ boven de koopprijs ligt (kosten + 0,5¢ winst). In de geschiedenis: gemiddeld kopen op 87¢, verkopen op 92¢. Saldo op 15 dec 16:05 opnieuw op $200 gezet voor deze versie (eerder getest: 97¢, 95¢ en 90¢ zonder verkoopbuffer).
          In de opgeslagen prijzen van 8–9 december lukte terugverkopen met winst bij 95% van de paren onder 90¢, met minder grote verliezen dan bij 95¢.
        </p>

        <LiveScope />

        {!d && (
          <section className="am-p"><h3>Nog geen gegevens</h3><p className="muted small">Het statusbestand van de server antwoordde niet. Is de bot net geïnstalleerd, wacht dan een minuut. Anders: draai het installatiescript opnieuw.</p></section>
        )}

        {d && (
          <section className="am-p" style={{ ["--acc" as string]: "#5ad1e6" }}>
            <div className="am-bal">
              <div>
                <span>Testsaldo</span>
                <b>{usd(d.balance)}</b>
                <em className={cls(d.pnl)}>{usd(d.pnl, true)} sinds start {usd(d.start)}</em>
              </div>
              <div className="am-k">
                <span><b>{d.trades}</b> trades · <b>{d.open}</b> lopend · <b>{usd(d.staked)}</b> ingezet</span>
                <span>met winst terugverkocht: <b>{grp(d.flipped)}</b></span>
                <span>op tijd verkocht zonder winst: <b>{grp(d.forced)}</b></span>
                <span>vastgehouden tot de uitslag: <b>{grp(d.held)}</b></span>
                <span>kans al weg vóór het kopen (niets gekocht): <b>{d.missed ?? 0}×</b> · half paar teruggedraaid: <b>{d.half ?? 0}×</b></span>
                <span>5 min: <b>{grp(d.by_tf?.["5"])}</b> · 15 min: <b>{grp(d.by_tf?.["15"])}</b></span>
              </div>
            </div>
            <Curve pts={d.curve} start={d.start} />
            {Object.keys(d.by_asset ?? {}).length > 0 && (
              <p className="am-foot">Per munt: {Object.entries(d.by_asset).map(([a, g]) => `${a.toUpperCase()} ${usd(g.pnl, true)} (${g.n})`).join(" · ")}</p>
            )}
            <p className="am-foot">Markten die nu bekeken worden: {d.markets?.length ? d.markets.join(", ") : "nog geen (wacht op de volgende ronde)"}</p>
            {d.recent.length === 0 ? (
              <p className="am-foot">Nog geen trades. De bot koopt alleen als een paar na alle kosten echt onder $1 kost.</p>
            ) : (
              <table className="mm-t">
                <thead><tr><th>Ronde</th><th>Munt</th><th>Paar</th><th>Prijs</th><th>Inzet</th><th>Status</th><th>Resultaat</th></tr></thead>
                <tbody>
                  {d.recent.slice(0, 25).map((r, i) => (
                    <tr key={`${r.asset}-${r.start}-${i}`} title={[r.why, r.note, r.best_gain != null ? `beste terugverkoop: ${usd(r.best_gain, true)}` : ""].filter(Boolean).join(" · ")}>
                      <td title={nl(r.start)}>{hm(r.start)}–{hm(r.start + r.tf * 60)}</td>
                      <td>{r.asset.toUpperCase()} {r.tf}m</td>
                      <td>{r.pairs}× {r.combo}</td>
                      <td>{(r.raw * 100).toFixed(1)}¢</td>
                      <td>{usd(r.cost)}</td>
                      <td>{statusText(r)}</td>
                      <td className={cls(r.pnl)}>{r.pnl == null ? "—" : usd(r.pnl, true)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}

        <p className="muted small">{d ? `Server bijgewerkt ${nl(d.updated)} · ` : ""}ververst elke minuut</p>
      </main>
    </>
  );
}
