// Master Strategie — overzicht van alle modules (alleen papier) + detail van de nieuwe module Kalshi <-> predict.fun.
// Bronnen: Supabase (strategie 6 = kern) en de statusbestanden op de eigen server (Strategie 10+, 4+ D, Kalshi <-> predict.fun).
import Link from "next/link";
import AutoRefresh from "../AutoRefresh";
import LiveScope from "../predictfun/LiveScope";

export const dynamic = "force-dynamic";
export const metadata = { title: "Master Strategie · papier" };

const VPS = "http://142.93.39.46:8080";
type G = { n: number; pnl: number; wins: number; losses: number };
type KRow = {
  asset: string; start: number; combo: string; pairs: number; planned: number | null; raw: number; cost: number; status: string;
  pnl: number | null; why: string | null; note: string | null; held_s: number | null; exec_cost: number | null; mismatch: boolean | null; late: boolean | null;
};
type M = {
  updated: number; started: number; start: number; balance: number; pnl: number; trades: number; settled: number; open: number; chances: number;
  win_rate: number | null; profit_factor: number | null; max_dd: number; exec_cost_avg: number | null; fill_rate: number | null;
  leg_events: number; leg_cost: number; flipped: G; forced: G; held: G; by_asset: Record<string, G>; mismatches: number;
  block: string | null; skips: Record<string, number>; locked: number; recent: KRow[]; curve: [number, number][];
  collector: { files: string[]; mb: number };
};
type Mod = { name: string; role: string; where: string; start: number | null; balance: number | null; pnl: number | null; trades: number | null; note: string; href: string; acc: string };

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const pct = (x: number | null, d = 1) => (x == null ? "—" : `${(x * 100).toFixed(d).replace(".", ",")}%`);
const cents = (x: number | null) => (x == null ? "—" : `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(2).replace(".", ",")}¢`);
const cls = (x: number | null) => (x === null ? "" : x > 0 ? "pos" : x < 0 ? "neg" : "");
const tz = { timeZone: "Europe/Amsterdam" } as const;
const nl = (t: number) => new Date(t * 1000).toLocaleString("nl-NL", { ...tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const hm = (t: number) => new Date(t * 1000).toLocaleTimeString("nl-NL", { ...tz, hour: "2-digit", minute: "2-digit" });
const grp = (g: G | undefined) => (g && g.n ? `${g.n}× · ${usd(g.pnl, true)}` : "—");

async function get<T>(url: string, init?: RequestInit): Promise<T | null> {
  try {
    const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(6000), ...init });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

function Curve({ pts, start }: { pts: [number, number][]; start: number }) {
  if (pts.length < 2) return <p className="muted small">De saldolijn verschijnt na de eerste afgeronde trades.</p>;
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

function statusText(r: KRow) {
  if (r.status === "entered") return "gekocht · wacht op kans om terug te verkopen";
  if (r.status === "exited" || r.status === "forced") return "verkocht · wordt afgerekend";
  if (r.why?.startsWith("terugverkocht")) return `terugverkocht met winst${r.held_s != null ? ` na ${r.held_s} s` : ""}`;
  if (r.why?.includes("T-")) return "noodverkoop (geen winst mogelijk)";
  return r.mismatch ? "vastgehouden · platforms oneens" : "vastgehouden tot de uitslag";
}

export default async function Page() {
  const SB = process.env.NEXT_PUBLIC_SUPABASE_URL, KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const [s6rows, pf, s4, m] = await Promise.all([
    SB && KEY ? get<{ bankroll: number; balance: number; pnl: number; traded: number; wins: number; losses: number; mismatches_traded: number }[]>(
      `${SB}/rest/v1/pm_xu15_stats?select=bankroll,balance,pnl,traded,wins,losses,mismatches_traded`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } }) : null,
    get<{ start: number; balance: number; pnl: number; trades: number; flipped: G; forced: G }>(`${VPS}/pf.json`),
    get<{ versions: { id: string; balance: number; pnl: number; trades: number; wins: number; losses: number }[] }>(`${VPS}/s4.json`),
    get<M>(`${VPS}/master.json`),
  ]);
  const s6 = s6rows?.[0] ?? null;
  const d4 = s4?.versions?.find((v) => v.id === "d") ?? null;

  const mods: Mod[] = [
    { name: "Polymarket US ↔ Kalshi", role: "kern (= strategie 6, ongewijzigd)", where: "Supabase", start: s6?.bankroll ?? null, balance: s6?.balance ?? null, pnl: s6?.pnl ?? null, trades: s6?.traded ?? null,
      note: s6 ? `${s6.wins} winst / ${s6.losses} verlies · vasthouden tot de uitslag` : "geen gegevens", href: "/", acc: "#3ddc84" },
    { name: "Polymarket ↔ predict.fun", role: "module (= Strategie 10+)", where: "eigen server", start: pf?.start ?? null, balance: pf?.balance ?? null, pnl: pf?.pnl ?? null, trades: pf?.trades ?? null,
      note: pf ? `terugverkocht ${grp(pf.flipped)} · noodverkoop ${grp(pf.forced)}` : "geen gegevens", href: "/predictfun", acc: "#5ad1e6" },
    { name: "Kalshi ↔ predict.fun", role: "nieuwe module + prijsverzamelaar", where: "eigen server", start: m?.start ?? null, balance: m?.balance ?? null, pnl: m?.pnl ?? null, trades: m?.trades ?? null,
      note: m ? `terugverkocht ${grp(m.flipped)} · noodverkoop ${grp(m.forced)}` : "nog niet geïnstalleerd", href: "#kp", acc: "#ff9f43" },
    { name: "Kalshi ↔ Polymarket (internationaal)", role: "benchmark (= 4+ D)", where: "eigen server", start: d4 ? 200 : null, balance: d4?.balance ?? null, pnl: d4?.pnl ?? null, trades: d4?.trades ?? null,
      note: d4 ? `${d4.wins} winst / ${d4.losses} verlies · trendfilter` : "geen gegevens", href: "/strategie4", acc: "#c58cff" },
  ];

  return (
    <>
      <AutoRefresh seconds={30} />
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#ff9f43", color: "#0b0d12" }}>M</span>
          <div><div className="w-title">Master Strategie · papier</div><div className="w-sub">gedekte paren over twee platforms · kern Polymarket US ↔ Kalshi · predict.fun altijd terugverkopen · alleen nep-geld, live staat uit</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/predictfun">Strategie 10+</Link>
          <Link className="w-pill link" href="/strategie4">Strategie 4+</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <section className="am-p">
          <h3 style={{ marginTop: 0 }}>Alle modules</h3>
          <table className="mm-t">
            <thead><tr><th>Combinatie</th><th>Rol</th><th>Saldo</th><th>Resultaat</th><th>Trades</th><th>Details</th></tr></thead>
            <tbody>
              {mods.map((x) => (
                <tr key={x.name}>
                  <td><span className="ms-dot" style={{ background: x.acc }} /> <Link href={x.href}>{x.name}</Link></td>
                  <td>{x.role}<div className="muted small">{x.where}</div></td>
                  <td>{x.balance == null ? "—" : usd(x.balance)}{x.start != null && <div className="muted small">start {usd(x.start)}</div>}</td>
                  <td className={cls(x.pnl)}>{x.pnl == null ? "—" : usd(x.pnl, true)}{x.pnl != null && x.start ? <div className="muted small">{pct(x.pnl / x.start)}</div> : null}</td>
                  <td>{x.trades ?? "—"}</td>
                  <td className="small">{x.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="am-foot">Elke module heeft een eigen testsaldo, dus vergelijk vooral het percentage. Strategie 6 laat zijn inzet meegroeien met het saldo; de predict.fun-modules zetten maximaal $30 per trade in.</p>
        </section>

        <LiveScope src="/api/masterlive" title="Live: goedkoopste paar Kalshi ↔ predict.fun" what="Kalshi + predict.fun opgeteld (zonder kosten), 15 min" legend="Eén lijn per munt (BTC, ETH)." />

        <section className="am-p" id="kp" style={{ ["--acc" as string]: "#ff9f43" }}>
          <h3 style={{ marginTop: 0 }}>Nieuwe module: Kalshi ↔ predict.fun (15 min)</h3>
          <p className="muted small" style={{ marginTop: 0 }}>
            Koopt UP op het ene en DOWN op het andere platform als het paar 90¢ of minder kost (89–90¢ maximaal $10), en nooit meer paren dan de kopers op beide platforms binnen 5¢ kunnen opnemen. Verkoopt het terug zodra dat na alle kosten minstens 0,5¢ per paar oplevert.
            Lukt dat niet, dan noodverkoop 2 minuten voor het einde; nooit vasthouden tot de uitslag (predict.fun gaf in 6% van de rondes een andere uitslag).
            Max $30 per trade (15% van het saldo), na het eerste kwart de helft. Stopt vanzelf bij −5% op een dag of −15% vanaf de top.
          </p>
          {!m ? (
            <p className="am-foot">Nog geen gegevens: deze module draait pas na het installatiescript op de server.</p>
          ) : (
            <>
              {m.block && <p className="am-warn">Nieuwe trades staan stil: {m.block}</p>}
              <div className="am-bal">
                <div>
                  <span>Testsaldo</span>
                  <b>{usd(m.balance)}</b>
                  <em className={cls(m.pnl)}>{usd(m.pnl, true)} sinds start {usd(m.start)}</em>
                </div>
                <div className="am-k">
                  <span><b>{m.trades}</b> trades · <b>{m.open}</b> lopend · <b>{m.chances}</b> kansen gezien</span>
                  <span>met winst terugverkocht: <b>{grp(m.flipped)}</b> · noodverkoop: <b>{grp(m.forced)}</b></span>
                  <span>winrate <b>{pct(m.win_rate, 0)}</b> · winstfactor <b>{m.profit_factor ?? "—"}</b> · grootste daling <b>{pct(m.max_dd)}</b></span>
                  <span>uitvoering t.o.v. verwacht: <b>{cents(m.exec_cost_avg)}</b> per paar · vulgraad <b>{pct(m.fill_rate, 0)}</b></span>
                  <span>half paar teruggedraaid: <b>{m.leg_events}×</b> ({usd(m.leg_cost)}) · uitslag oneens: <b>{m.mismatches}</b></span>
                </div>
              </div>
              <Curve pts={m.curve} start={m.start} />
              {Object.keys(m.skips ?? {}).length > 0 && (
                <p className="am-foot">Overgeslagen kansen: {Object.entries(m.skips).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} (${n})`).join(" · ")}</p>
              )}
              <p className="am-foot">Prijsverzamelaar: {m.collector?.files?.length ? `${m.collector.files.join(", ")} · ${String(m.collector.mb).replace(".", ",")} MB` : "nog geen bestanden"} — 5 niveaus van alle drie platforms, voor de backtest over 2 weken.</p>
              {m.recent.length === 0 ? (
                <p className="am-foot">Nog geen trades. Hij koopt alleen als een paar 90¢ of minder kost en er na de koopkosten minstens 1,5¢ per paar overblijft.</p>
              ) : (
                <table className="mm-t">
                  <thead><tr><th>Ronde</th><th>Munt</th><th>Paar</th><th>Prijs</th><th>Inzet</th><th>Uitvoering</th><th>Status</th><th>Resultaat</th></tr></thead>
                  <tbody>
                    {m.recent.slice(0, 25).map((r, i) => (
                      <tr key={`${r.asset}-${r.start}-${i}`} title={[r.why, r.note].filter(Boolean).join(" · ")}>
                        <td title={nl(r.start)}>{hm(r.start)}–{hm(r.start + 900)}</td>
                        <td>{r.asset.toUpperCase()}{r.late ? " · laat" : ""}</td>
                        <td>{r.pairs}{r.planned && r.planned !== r.pairs ? `/${r.planned}` : ""}× {r.combo}</td>
                        <td>{(r.raw * 100).toFixed(1)}¢</td>
                        <td>{usd(r.cost)}</td>
                        <td>{cents(r.exec_cost)}</td>
                        <td>{statusText(r)}</td>
                        <td className={cls(r.pnl)}>{r.pnl == null ? "—" : usd(r.pnl, true)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </section>

        <section className="am-p">
          <h3 style={{ marginTop: 0 }}>Noodstop</h3>
          <p className="muted small" style={{ margin: 0 }}>
            Alle nieuwe trades van de predict.fun-modules stoppen direct met dit commando in de DigitalOcean-console: <code>touch /opt/mm/pf/master/STOP</code>.
            Weer aanzetten: <code>rm /opt/mm/pf/master/STOP</code>. Open posities worden gewoon netjes afgehandeld. Strategie 6 heeft een eigen pagina en wordt hier niet door geraakt.
          </p>
        </section>

        <p className="muted small">{m ? `Server bijgewerkt ${nl(m.updated)} · ` : ""}ververst elke 30 seconden · plan: Master Strategie-document</p>
      </main>
    </>
  );
}
