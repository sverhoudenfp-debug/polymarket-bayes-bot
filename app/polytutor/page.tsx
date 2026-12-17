// Polytutor-papiertests op de eigen server: de HFT-bot op Polymarket (Bot 2) en dezelfde strategie op predict.fun (Bot 3) en Kalshi (Bot 4).
// Bot 1 (BTC 5 min Black-Scholes) is gestopt. De server schrijft polytutor.json; deze pagina leest dat serverkant.
import Link from "next/link";
import AutoRefresh from "../AutoRefresh";
import { PnlChart } from "../Hero";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Polytutor-bots" };

const SRC = "http://142.93.39.46:8080/polytutor.json";

type HRow = { t: number; asset: string; tf: string; slug: string; side: string; entry: number; exit?: number; cost: number; fee: number; pnl?: number; reason?: string; p_model?: number };
type Hft = {
  error?: string; name: string; start: number; balance: number; pnl: number; trades: number; wins: number; losses: number; open: number;
  staked: number; fees: number; reasons: Record<string, number>; by_asset: Record<string, { n: number; pnl: number }>;
  recent: HRow[]; open_rows: HRow[]; curve: [number, number, number?, string?][]; live: { t?: number; sources?: string };
};
type D = { updated: number; hft: Hft; hftpf?: Hft; hftk?: Hft };

const REASON: Record<string, string> = {
  SETTLED_WIN: "uitslag: gewonnen", SETTLED_LOSS: "uitslag: verloren", LOCK_PROFIT: "vroeg verkocht (+30%)",
  TAKE_PROFIT: "verkocht met winst", CUT_LOSS: "verkocht met verlies", BASKET: "winst ingepakt (+3% totaal)",
};

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const cls = (x: number | null | undefined) => (x == null ? "" : x > 0 ? "pos" : x < 0 ? "neg" : "");
const tz = { timeZone: "Europe/Amsterdam" } as const;
const nl = (t: number) => new Date(t * 1000).toLocaleString("nl-NL", { ...tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const hm = (t: number) => new Date(t * 1000).toLocaleTimeString("nl-NL", { ...tz, hour: "2-digit", minute: "2-digit" });

function HftSection({ h, accent, empty }: { h?: Hft; accent: string; empty: string }) {
  return (
    <>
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
            accent={accent}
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
            <p className="am-foot">{empty}</p>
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
    </>
  );
}

export default async function Page() {
  let data: D | null = null;
  try {
    const r = await fetch(SRC, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (r.ok) data = (await r.json()) as D;
  } catch { data = null; }
  const h = data?.hft;
  const pf = data?.hftpf;
  const k = data?.hftk;

  return (
    <>
      <AutoRefresh seconds={60} />
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#c58cff", color: "#0b0d12" }}>PT</span>
          <div><div className="w-title">Test · Polytutor-bots</div><div className="w-sub">De HFT-bot van Polytutor AI Labs op Polymarket, predict.fun en Kalshi · draait 24/7 op de eigen server · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/sniper">Sniper</Link>
          <Link className="w-pill link" href="/strategie4">Strategie 4+</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        {!data && (
          <section className="am-p"><h3>Server niet bereikbaar</h3><p className="muted small">Het statusbestand van de server antwoordde niet. Probeer het over een minuut opnieuw; de bots draaien daar gewoon door.</p></section>
        )}

        <h2 style={{ margin: "18px 0 0" }}>Bot 4 · zelfde HFT-strategie op Kalshi (BTC, ETH, SOL, XRP, DOGE, BNB · 15 min)</h2>
        <p className="muted small" style={{ margin: 0 }}>
          Precies dezelfde regels én hetzelfde kansmodel als Bot 2 (Polymarket, nu gestopt; eindstand onderaan), maar op Kalshi. Kalshi rekent net als dat model af op het gemiddelde van
          de laatste 60 seconden (CF Benchmarks), vergeleken met het gemiddelde van de 60 seconden voor de start. Verschillen: Kalshi heeft
          alleen rondes van 15 minuten (5 minuten alleen bij BTC, als die open zijn); de startprijs, kosten en uitslag komen van Kalshi; de
          orderboeken worden elke 0,25 s opgehaald in plaats van live doorgestuurd. Start: $200 nepgeld.
        </p>
        {!k && data && <p className="muted small">Bot 4 wordt nog geïnstalleerd op de server.</p>}
        {k && !k.error && k.trades === 0 && k.live?.sources && <p className="muted small">Status: {k.live.sources}</p>}
        <HftSection h={k} accent="#ffb454" empty="Nog geen afgeronde trades. De bot handelt pas nadat hij zijn prijs één keer heeft afgesteld op een Kalshi-startprijs." />

        <h2 style={{ margin: "18px 0 0" }}>Bot 3 · zelfde HFT-strategie op predict.fun (BTC, ETH, BNB · 5 en 15 min)</h2>
        <p className="muted small" style={{ margin: 0 }}>
          Precies dezelfde regels als Bot 2 en 4 (8% voordeel na 2% veiligheidsmarge, 1¢ prijsgrens, +30% vroeg verkopen, verkopen als het boek
          beter betaalt dan het model, zelfde inzet), maar op predict.fun. Verschillen: predict.fun heeft alleen BTC, ETH en BNB; het rekent
          af op de prijs op het eindmoment in plaats van het gemiddelde van de laatste minuut, dus de kansberekening volgt dat; kosten en
          startprijs komen van predict.fun zelf; een aankoop duurt 150 ms of de wachttijd van predict.fun als die langer is. Start: $200 nepgeld.
        </p>
        {!pf && data && <p className="muted small">Bot 3 wordt nog geïnstalleerd op de server.</p>}
        {pf && !pf.error && pf.trades === 0 && pf.live?.sources && <p className="muted small">Status: {pf.live.sources}</p>}
        <HftSection h={pf} accent="#7aa2ff" empty="Nog geen afgeronde trades. De bot handelt pas nadat hij zijn prijs één keer heeft afgesteld op een predict.fun-startprijs." />

        <h2 style={{ margin: "18px 0 0" }}>Bot 2 · HFT-bot op Polymarket · gestopt op 17 dec (eindstand)</h2>
        <p className="muted small" style={{ margin: 0 }}>
          Gestopt op 17 december om plaats te maken voor Bot 4 (zelfde strategie op Kalshi). Dit is de eindstand; de bot handelt niet meer.
          Rekent per ronde de kans uit dat de munt eindigt boven de startprijs, op basis van 6 beurzen. Koopt alleen als die kans minstens
          8% hoger is dan prijs + kosten (na een veiligheidsmarge van 2%). Elke aankoop duurt 150 ms, net als bij Polymarket zelf, en gaat
          alleen door als de prijs intussen niet meer dan 1¢ is opgelopen. Verkoopt eerder bij +30% winst of als het boek beter betaalt dan
          het model. Inzet: maximaal 5% van het saldo per trade. Start: $200 nepgeld.
        </p>
        <HftSection h={h} accent="#3ddc84" empty="Nog geen afgeronde trades." />

        <section className="am-p">
          <h3>Hoe realistisch is dit?</h3>
          <ul className="muted small" style={{ margin: 0, paddingLeft: 18 }}>
            <li>Bot 2: Polymarket heeft de Chainlink-prijsstroom verhuisd naar een versie met inlog. De bot gebruikt nu het midden van 6 beurzen, afgesteld op Polymarkets eigen startprijs, die wel exact is. Dat kan iets afwijken van Chainlink; de uitslag komt wel van Polymarket.</li>
            <li>Kosten bij Bot 2 zoals Polymarket ze nu rekent: 0,05 voor BTC 5/15 min, 0,01 voor de andere munten (aandelen × tarief × prijs × (1 − prijs)).</li>
            <li>Bot 4: kosten zoals Kalshi ze rekent: contracten × 0,07 × prijs × (1 − prijs). Kalshi rondt dat per order af naar boven op hele centen; dat doet de test niet, dus bij kleine orders zijn de echte kosten iets hoger.</li>
            <li>Bot 3: predict.fun rekent af met Chainlink (USDT) op het eind- tegenover het startmoment. De bot gebruikt hetzelfde midden van 6 beurzen, afgesteld op predict.fun&apos;s eigen startprijs. Kosten zoals predict.fun ze rekent: aandelen × tarief × de kleinste van prijs en (1 − prijs), tarief per markt van predict.fun.</li>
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
