// Polytutor-papiertests op de eigen server: de BTC 5-min Black-Scholes-bot (1 koop-versie + 3 bied-versies,
// plus een snelheidstest) en de HFT-bot (6 munten). De server schrijft polytutor.json; deze pagina leest dat serverkant.
import Link from "next/link";
import AutoRefresh from "../AutoRefresh";
import { PnlChart } from "../Hero";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Polytutor-bots" };

const SRC = "http://142.93.39.46:8080/polytutor.json";

type BsV = {
  id: string; name: string; how: string; rounds: number; traded: number; fills: number; wins: number; losses: number;
  pnl: number; balance: number; start: number; staked: number; fees: number; waiting: number;
  recent: { w: number; pnl: number }[]; curve: [number, number][];
};
type Ladder = { kind: string; cells: { ms: number; pnl: number; fills: number; rounds: number }[] };
type HRow = { t: number; asset: string; tf: string; slug: string; side: string; entry: number; exit?: number; cost: number; fee: number; pnl?: number; reason?: string; p_model?: number };
type Hft = {
  error?: string; name: string; start: number; balance: number; pnl: number; trades: number; wins: number; losses: number; open: number;
  staked: number; fees: number; reasons: Record<string, number>; by_asset: Record<string, { n: number; pnl: number }>;
  recent: HRow[]; open_rows: HRow[]; curve: [number, number, number?, string?][]; live: { t?: number; sources?: string };
};
type D = { updated: number; bs5: { error?: string; versions: BsV[]; ladder: Ladder[] }; hft: Hft };

const ACC = ["#7aa2ff", "#3ddc84", "#ffb454", "#c58cff"];
const REASON: Record<string, string> = {
  SETTLED_WIN: "uitslag: gewonnen", SETTLED_LOSS: "uitslag: verloren", LOCK_PROFIT: "vroeg verkocht (+30%)",
  TAKE_PROFIT: "verkocht met winst", CUT_LOSS: "verkocht met verlies", BASKET: "winst ingepakt (+3% totaal)",
};

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const cls = (x: number | null | undefined) => (x == null ? "" : x > 0 ? "pos" : x < 0 ? "neg" : "");
const tz = { timeZone: "Europe/Amsterdam" } as const;
const nl = (t: number) => new Date(t * 1000).toLocaleString("nl-NL", { ...tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const hm = (t: number) => new Date(t * 1000).toLocaleTimeString("nl-NL", { ...tz, hour: "2-digit", minute: "2-digit" });
const win = (w: number, len = 300) => `${hm(w)}–${hm(w + len)}`;

function Curve({ pts, start }: { pts: [number, number][]; start: number }) {
  if (pts.length < 2) return <p className="muted small">Grafiek verschijnt na de eerste afgeronde rondes.</p>;
  const W = 600, H = 110, P = 6;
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

function BsVersion({ v, acc }: { v: BsV; acc: string }) {
  return (
    <section className="am-p" style={{ ["--acc" as string]: acc }}>
      <h3>{v.name}</h3>
      <p className="muted small" style={{ marginTop: 0 }}>{v.how}</p>
      <div className="am-bal">
        <div>
          <span>Testsaldo</span>
          <b>{usd(v.balance)}</b>
          <em className={cls(v.pnl)}>{usd(v.pnl, true)} sinds start {usd(v.start)}</em>
        </div>
        <div className="am-k">
          <span><b>{v.rounds}</b> rondes bekeken · in <b>{v.traded}</b> gehandeld</span>
          <span><b>{v.wins}</b>/<b>{v.losses}</b> rondes winst/verlies</span>
          <span><b>{v.fills}</b> {v.id === "taker_v1" ? "aankopen" : "gevulde biedingen"} · <b>{usd(v.staked)}</b> ingezet{v.fees ? <> · <b>{usd(v.fees)}</b> kosten</> : null}</span>
          {v.waiting > 0 && <span><b>{v.waiting}</b> ronde(s) wacht op uitslag</span>}
        </div>
      </div>
      <Curve pts={v.curve} start={v.start} />
      {v.recent.length === 0 ? (
        <p className="am-foot">Nog geen afgerekende rondes met een trade. Polymarket rekent 4–9 minuten na het einde van een ronde af.</p>
      ) : (
        <>
          <table className="mm-t">
            <thead><tr><th>Ronde</th><th>Resultaat</th></tr></thead>
            <tbody>
              {v.recent.slice(0, 12).map((r) => (
                <tr key={r.w}><td title={nl(r.w)}>{win(r.w)}</td><td className={cls(r.pnl)}>{usd(r.pnl, true)}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="am-foot">Laatste {Math.min(12, v.recent.length)} rondes met een trade (Nederlandse tijd).</p>
        </>
      )}
    </section>
  );
}

export default async function Page() {
  let data: D | null = null;
  try {
    const r = await fetch(SRC, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (r.ok) data = (await r.json()) as D;
  } catch { data = null; }
  const bs = data?.bs5;
  const h = data?.hft;

  return (
    <>
      <AutoRefresh seconds={60} />
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#c58cff", color: "#0b0d12" }}>PT</span>
          <div><div className="w-title">Test · Polytutor-bots</div><div className="w-sub">Twee open-source bots van Polytutor AI Labs · draaien 24/7 op de eigen server · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/master">Master</Link>
          <Link className="w-pill link" href="/predictfun">Strategie 10+</Link>
          <Link className="w-pill link" href="/sniper">Sniper</Link>
          <Link className="w-pill link" href="/strategie4">Strategie 4+</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        {!data && (
          <section className="am-p"><h3>Server niet bereikbaar</h3><p className="muted small">Het statusbestand van de server antwoordde niet. Probeer het over een minuut opnieuw; de bots draaien daar gewoon door.</p></section>
        )}

        <h2 style={{ margin: "8px 0 0" }}>Bot 1 · BTC 5 min Black-Scholes</h2>
        <p className="muted small" style={{ margin: 0 }}>
          De maker vond zelf dat <i>kopen</i> met dit rekenmodel geen voordeel heeft. Daarom draaien vier versies naast elkaar in dezelfde
          rondes: de originele koper, en drie versies die in plaats daarvan biedingen neerzetten (wie biedt, betaalt geen kosten). Een bod
          telt pas als gevuld als een echte trade op Polymarket die prijs bereikt, en het staat achteraan in de rij. Bod en annuleren duren
          0,4 s. Biedingen zijn 5 aandelen. Elke versie start met $100 nepgeld; de uitslag komt van Polymarket.
        </p>
        {bs?.error && <p className="neg small">Fout bij uitrekenen: {bs.error}</p>}
        {bs && !bs.error && (
          <>
            <div className="hp-grid">
              {bs.versions.map((v, i) => <BsVersion key={v.id} v={v} acc={ACC[i % ACC.length]} />)}
            </div>
            <section className="am-p">
              <h3>Snelheidstest: wat is snelheid waard?</h3>
              <p className="muted small" style={{ marginTop: 0 }}>
                Dezelfde drie bied-versies, elk vijf keer, met 0 tot 400 ms vertraging per bod. Ze passen hun bod elke 0,05 s aan.
                Wint de 0 ms-versie ook niet, dan ligt het aan de strategie zelf. Het verschil tussen 0 en 400 ms laat zien wat snelheid waard is.
              </p>
              <table className="mm-t">
                <thead><tr><th>Bieden rond</th>{bs.ladder[0]?.cells.map((c) => <th key={c.ms}>{c.ms} ms</th>)}</tr></thead>
                <tbody>
                  {bs.ladder.map((row) => (
                    <tr key={row.kind}>
                      <td>{row.kind}</td>
                      {row.cells.map((c) => <td key={c.ms} className={cls(c.pnl)} title={`${c.fills} gevulde biedingen in ${c.rounds} rondes`}>{usd(c.pnl, true)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </>
        )}

        <h2 style={{ margin: "18px 0 0" }}>Bot 2 · HFT-bot (BTC, ETH, SOL, XRP, DOGE, BNB · 5 en 15 min)</h2>
        <p className="muted small" style={{ margin: 0 }}>
          Rekent per ronde de kans uit dat de munt eindigt boven de startprijs, op basis van 6 beurzen. Koopt alleen als die kans minstens
          8% hoger is dan prijs + kosten (na een veiligheidsmarge van 2%). Elke aankoop duurt 150 ms, net als bij Polymarket zelf, en gaat
          alleen door als de prijs intussen niet meer dan 1¢ is opgelopen. Verkoopt eerder bij +30% winst of als het boek beter betaalt dan
          het model. Inzet: maximaal 5% van het saldo per trade. Start: $200 nepgeld.
        </p>
        {h?.error && <p className="neg small">Fout bij uitrekenen: {h.error}</p>}
        {h && !h.error && (
          <section className="am-p" style={{ ["--acc" as string]: "#c58cff" }}>
            <div className="am-bal">
              <div>
                <span>Testsaldo</span>
                <b>{usd(h.balance)}</b>
                <em className={cls(h.pnl)}>{usd(h.pnl, true)} sinds start {usd(h.start)}</em>
              </div>
              <div className="am-k">
                <span><b>{h.trades}</b> trades afgerond · <b>{h.open}</b> open</span>
                <span><b>{h.wins}</b>/<b>{h.losses}</b> winst/verlies</span>
                <span><b>{usd(h.staked)}</b> ingezet · <b>{usd(h.fees)}</b> kosten</span>
                {Object.keys(h.reasons).length > 0 && (
                  <span>{Object.entries(h.reasons).map(([k, n]) => `${REASON[k] ?? k}: ${n}`).join(" · ")}</span>
                )}
              </div>
            </div>
            <PnlChart
              accent="#3ddc84"
              start={h.start}
              pts={h.curve.map((c) => ({ t: c[0] * 1000, v: c[1] - h.start, d: c[2], label: c[3] }))}
            />
            {Object.keys(h.by_asset).length > 0 && (
              <p className="am-foot">
                Per markt: {Object.entries(h.by_asset).map(([k, v]) => `${k} ${usd(v.pnl, true)} (${v.n})`).join(" · ")}
              </p>
            )}
            {h.open_rows.length > 0 && (
              <p className="am-foot">Open: {h.open_rows.map((r) => `${r.asset} ${r.tf} ${r.side === "Up" ? "omhoog" : "omlaag"} @ ${(r.entry * 100).toFixed(0)}¢`).join(" · ")}</p>
            )}
            {h.recent.length === 0 ? (
              <p className="am-foot">Nog geen afgeronde trades.</p>
            ) : (
              <>
                <table className="mm-t">
                  <thead><tr><th>Markt</th><th>Kant</th><th>Prijs</th><th>Inzet</th><th>Hoe</th><th>Resultaat</th></tr></thead>
                  <tbody>
                    {h.recent.slice(0, 20).map((r, i) => (
                      <tr key={`${r.slug}-${i}`}>
                        <td title={nl(r.t)}>{r.asset} {r.tf} · {hm(r.t)}</td>
                        <td>{r.side === "Up" ? "Omhoog" : "Omlaag"}</td>
                        <td>{(r.entry * 100).toFixed(0)}¢{r.exit != null ? ` → ${(r.exit * 100).toFixed(0)}¢` : ""}</td>
                        <td>{usd(r.cost)}</td>
                        <td className="muted">{REASON[r.reason ?? ""] ?? r.reason}</td>
                        <td className={cls(r.pnl)}>{r.pnl == null ? "—" : usd(r.pnl, true)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="am-foot">Laatste {Math.min(20, h.recent.length)} afgeronde trades (tijd = Nederlandse tijd van afsluiten).</p>
              </>
            )}
          </section>
        )}

        <section className="am-p">
          <h3>Hoe realistisch is dit?</h3>
          <ul className="muted small" style={{ margin: 0, paddingLeft: 18 }}>
            <li>Bot 1 draait precies zoals de maker hem schreef, inclusief zijn strenge nep-handel. De koop-versie koopt 1 aandeel per keer; echt kan dat niet (minimaal 5), dus die is iets te gunstig.</li>
            <li>Bot 2: Polymarket heeft de Chainlink-prijsstroom verhuisd naar een versie met inlog. De bot gebruikt nu het midden van 6 beurzen, afgesteld op Polymarkets eigen startprijs, die wel exact is. Dat kan iets afwijken van Chainlink; de uitslag komt wel van Polymarket.</li>
            <li>Kosten zoals Polymarket ze nu rekent: 0,05 voor BTC 5/15 min, 0,01 voor de andere munten (aandelen × tarief × prijs × (1 − prijs)). Biedingen betalen niets; de maker-vergoeding telt niet mee.</li>
            <li>Alleen nep-geld: er staan geen sleutels of wallet op de server, en echt handelen is in de code uitgezet.</li>
          </ul>
        </section>

        <p className="muted small">
          {data ? `Server bijgewerkt ${nl(data.updated)} · ` : ""}ververst elke minuut
        </p>
      </main>
    </>
  );
}
