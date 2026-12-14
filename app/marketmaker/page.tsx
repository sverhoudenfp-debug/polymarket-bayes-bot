// Market-maker-bot (dexorynlabs, papiertest) op de eigen server: versie A en B naast elkaar.
// De server (DigitalOcean) maakt elke minuut een statuspagina; deze pagina leest die uit, dus de bot zelf blijft ongewijzigd.
import Link from "next/link";
import AutoRefresh from "../AutoRefresh";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Market-maker-bot (A en B)" };

const SRC = "http://142.93.39.46:8080/";

type Mk = { nr: number; win: string; cost: number; pnl: number };
type V = { name: string; pnl: number; n: number; per: number; win: number; loss: number; flat: number; cost: number; reb: number; last: Mk[] };

const num = (s: string | undefined) => Number(String(s ?? "").replace(/[,$+]/g, "").replace("−", "-")) || 0;

function parse(html: string): { at: string | null; v: V[] } {
  const at = html.match(/Bijgewerkt ([0-9-]+ [0-9:]+) UTC/)?.[1] ?? null;
  const v = [...html.matchAll(/<section>([\s\S]*?)<\/section>/g)].map(([, s]) => {
    const name = (s.match(/<h2>(.*?)<\/h2>/)?.[1] ?? "").replace(/&amp;/g, "&");
    const big = s.match(/([+-]?[0-9.,]+) USD<\/b> over (\d+) markten \(([+-]?[0-9.,]+) per markt\)/);
    const line = s.match(/(\d+) gewonnen · (\d+) verloren · (\d+) gelijk · ingezet \$([0-9.,]+) · niet meegeteld: maker-vergoeding ±\$([0-9.,]+)/);
    const last = [...s.matchAll(/<tr><td>(\d+)<\/td><td>(UP|DOWN)<\/td><td>\$([0-9.,]+)<\/td><td[^>]*>([+-]?[0-9.,]+)<\/td><\/tr>/g)].map((m) => ({
      nr: num(m[1]), win: m[2], cost: num(m[3]), pnl: num(m[4]),
    }));
    return {
      name, pnl: num(big?.[1]), n: num(big?.[2]), per: num(big?.[3]),
      win: num(line?.[1]), loss: num(line?.[2]), flat: num(line?.[3]), cost: num(line?.[4]), reb: num(line?.[5]), last,
    };
  });
  return { at, v };
}

// Eerste test van vandaag (Vercel-testomgeving, 14:07–18:24 NL), vóór de eigen server draaide. Staat los van de servercijfers.
const EARLIER = [
  { k: "A", n: 50, pnl: -55.59, win: 16, loss: 25, flat: 9 },
  { k: "B", n: 50, pnl: 12.35, win: 17, loss: 30, flat: 3 },
];

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const cls = (x: number) => (x > 0 ? "pos" : x < 0 ? "neg" : "");

export default async function Page() {
  let data: { at: string | null; v: V[] } | null = null;
  try {
    const r = await fetch(SRC, { cache: "no-store", signal: AbortSignal.timeout(6000) });
    if (r.ok) data = parse(await r.text());
  } catch { data = null; }
  const ok = !!data && data.v.length > 0;
  const acc = ["#4cc9f0", "#b388ff", "#3ddc84", "#ffb454", "#ff6b9a", "#7aa2ff"];

  return (
    <>
      <AutoRefresh seconds={60} />
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#4cc9f0", color: "#0b0d12" }}>MM</span>
          <div><div className="w-title">Test · Market-maker-bot</div><div className="w-sub">Bitcoin Up/Down 5 min · biedt op UP en DOWN tegelijk · draait 24/7 op de eigen server · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/sniper">Sniper</Link>
          <Link className="w-pill link" href="/strategie4">Strategie 4+</Link>
          <Link className="w-pill link" href="/bijnazeker">Bijna zeker</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: 0 }}>
          De open-source bot van dexorynlabs, onveranderd. Per markt zet hij biedingen op UP én DOWN (10 aandelen per bod) en wacht tot iemand ze raakt.
          Krijgt hij beide kanten samen onder $1, dan is dat winst. A draait met de standaardinstellingen, B met de instellingen die de maker het beste noemt. C, D en E zijn eigen proefversies (zelfde bot, alleen andere instellingen) die proberen winstgevend te worden; elke versie telt vanaf het moment dat haar instellingen zijn ingesteld.
          Er is geen startsaldo: hieronder staat de opgetelde winst of verlies. De kleine maker-vergoeding van Polymarket telt niet mee.
        </p>

        {!ok && (
          <section className="am-p"><h3>Server niet bereikbaar</h3><p className="muted small">De statuspagina van de server antwoordde niet. Probeer het over een minuut opnieuw; de bot draait daar gewoon door.</p></section>
        )}

        {ok && (
          <div className="hp-grid">
            {data!.v.map((v, i) => (
              <section key={v.name} className="am-p" style={{ ["--acc" as string]: acc[i % acc.length] }}>
                <h3>{v.name}</h3>
                <div className="am-bal">
                  <div>
                    <span>Winst / verlies</span>
                    <b className={cls(v.pnl)}>{usd(v.pnl, true)}</b>
                    <em className={cls(v.per)}>{usd(v.per, true)} per markt · {v.n} markten</em>
                  </div>
                  <div className="am-k">
                    <span><b>{v.win}</b>/<b>{v.loss}</b>/<b>{v.flat}</b> winst/verlies/gelijk</span>
                    <span><b>{usd(v.cost)}</b> ingezet</span>
                    <span><b>±{usd(v.reb)}</b> maker-vergoeding (niet meegeteld)</span>
                  </div>
                </div>
                <table className="mm-t">
                  <thead><tr><th>#</th><th>Winnaar</th><th>Ingezet</th><th>Resultaat</th></tr></thead>
                  <tbody>
                    {v.last.map((m) => (
                      <tr key={m.nr}><td>{m.nr}</td><td>{m.win === "UP" ? "Omhoog" : "Omlaag"}</td><td>{usd(m.cost)}</td><td className={cls(m.pnl)}>{usd(m.pnl, true)}</td></tr>
                    ))}
                  </tbody>
                </table>
                <p className="am-foot">Laatste 15 markten.</p>
              </section>
            ))}
          </div>
        )}

        <section className="am-p">
          <h3>Eerste test van vandaag <em>14:07–18:24, los van de server hierboven</em></h3>
          <div className="am-k">
            {EARLIER.map((e) => (
              <span key={e.k}>{e.k}: <b className={cls(e.pnl)}>{usd(e.pnl, true)}</b> over {e.n} markten ({e.win}/{e.loss}/{e.flat})</span>
            ))}
          </div>
        </section>

        <p className="muted small">
          {ok && data!.at ? `Server bijgewerkt ${new Date(data!.at.replace(" ", "T") + ":00Z").toLocaleString("nl-NL", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Amsterdam" })} · ` : ""}
          ververst elke minuut · bron: <a href={SRC} target="_blank" rel="noreferrer">statuspagina van de server</a>
        </p>
      </main>
    </>
  );
}
