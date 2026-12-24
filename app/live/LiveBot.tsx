"use client";
// Live-dashboard: alleen strategie 4 met echt geld (predict.fun + Polymarket). De testen staan op /live/tests.
// Alleen weergave: vanaf deze pagina kan niets aan de bot of het geld veranderd worden.
import Link from "next/link";
import { type CSSProperties, useMemo, useState } from "react";
import { Count, useNow } from "../Bot3";
import { PnlChart } from "../Hero";
import Radar from "./Radar";
import Toegang, { ago, Kop, usePoll } from "./Toegang";

/** Gemiddelde koopprijs per aandeel, met kosten: [Up op predict.fun?, predict.fun, Polymarket]. Ontbreekt bij oude berichten. */
type Koop = [boolean, number | null, number | null];
type S4 = {
  t: number; since: number; stop: boolean; note: string; low: string; warm: string[]; err: string; predict: number; poly: number; bnb: number;
  n: number; wins: number; pnl: number; today: number; staked: number; proef: number | null; curve: [number, number, number, string][];
  by: Record<string, [number, number]>; end: Record<string, [number, number]>;
  open: { title: string; up: boolean; yes: number; no: number; in: number; end: number; pairs: number; a?: Koop }[];
  last: { t: number; title: string; pnl: number; paid: number; reason: string; pair: number; k: number; g?: number; a?: Koop }[]; unclaimed: number; orders: number; misses: number;
  grow?: { since: number; start: number; n: number; won: number; staked: number; total: number; goal: number; by: number; pct: number; round: number; small: number; gap: number; shares: number; max: number; lost: number; lost_pct: number; brake: number };
  move?: { on: boolean; ok: boolean; busy: boolean; bad: string; say: string; low: number; last: { t: number; to: "predict" | "poly"; usd: number; got: number; s: string; test: boolean }[] };
};
type Reply = { ok: boolean; age?: number | null; pair?: S4 | null };
const COIN: Record<string, { c: string; g: string }> = { BTC: { c: "#f7931a", g: "₿" }, ETH: { c: "#8c8cff", g: "Ξ" }, BNB: { c: "#f3ba2f", g: "◆" } };
const num = (x: number) => Math.abs(x).toLocaleString("nl-NL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usd = (x: number) => `${x < -0.004 ? "−" : ""}$${num(x)}`;
const win = (x: number) => `${x > 0.004 ? "+" : x < -0.004 ? "−" : ""}$${num(x)}`;
const tone = (x: number) => (x > 0.004 ? "pos" : x < -0.004 ? "neg" : "");
const hm = (t: number) => new Date(t * 1000).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
const dag = (t: number) => new Date(t * 1000).toLocaleDateString("nl-NL", { day: "numeric", month: "short" });

export default function LiveBot() { return <Toegang>{(code, reject, lock) => <Bord code={code} reject={reject} lock={lock} />}</Toegang>; }

function Bord({ code, reject, lock }: { code: string; reject: () => void; lock: () => void }) {
  const { d, at, err } = usePoll<Reply>("pf_live_s4", code, reject), now = useNow(1000);
  const v = d?.pair ?? null, age = v && now ? Math.max(0, (now - at) / 1000) : null, s = stand(v, age, err, !!d);
  const pts = useMemo(() => (v?.curve ?? []).map(([t, c, p, l]) => ({ t: t * 1000, v: c, d: p, label: l })), [v]);
  return (
    <>
      <Kop titel="Strategie 4" sub={<>Polymarket + predict.fun · BTC, ETH, BNB · <strong className="lv-real">echt geld</strong></>} live={{ ok: s.c === "ok", t: s.kort }} now={now} lock={lock}>
        <Link href="/live/tests" className="cx-btn">Testen</Link>
        <Link href="/" className="cx-btn">Hoofddashboard</Link>
      </Kop>
      <section className={`cx-card lv-status ${s.c} cx-in`}>
        <div className="lv-say" role="status"><i aria-hidden /><div><b>{s.titel}</b><p>{s.tekst}</p></div></div>
        {v ? <Geld v={v} /> : null}
      </section>
      {v?.grow ? <Doel v={v} g={v.grow} now={now} /> : null}
      {v ? <Resultaat v={v} pts={pts} now={now} /> : null}
      {v ? <Radar code={code} stopped={v.stop} /> : null}
      {v ? <Details v={v} now={now} /> : null}
      {v ? <Rondes v={v} /> : null}
      <p className="b3-foot">Alleen kijken: vanaf deze pagina kan niemand de bot bedienen of geld verplaatsen.{age !== null ? ` Laatste bericht van de bot: ${ago(age)} geleden.` : ""}{v && now ? ` Draait ${ago(Math.max(0, now / 1000 - v.since))} zonder herstart.` : ""}</p>
    </>
  );
}

/** Eén duidelijke zin over hoe het gaat; het ernstigste punt wint. */
function stand(v: S4 | null, age: number | null, err: boolean, loaded: boolean): { c: "ok" | "warn" | "bad" | "idle"; kort: string; titel: string; tekst: string } {
  if (!v) return err ? { c: "bad", kort: "Geen verbinding", titel: "De gegevens kunnen niet opgehaald worden", tekst: "Dit wordt elke 10 seconden opnieuw geprobeerd. De bot zelf heeft hier geen last van." }
    : { c: "idle", kort: loaded ? "Geen gegevens" : "Laden", titel: loaded ? "De bot heeft nog niets gestuurd" : "Gegevens laden…", tekst: "Zodra er een bericht binnenkomt, verschijnt het hier vanzelf." };
  if (age !== null && age > 60) return { c: "bad", kort: "Geen signaal", titel: `Al ${ago(age)} geen bericht van de bot`, tekst: "De cijfers hieronder zijn oud. Je weet nu niet zeker of de bot nog werkt." };
  const open = v.open.length ? ` ${v.open.length === 1 ? "De open ronde wordt" : `De ${v.open.length} open rondes worden`} gewoon afgemaakt.` : "";
  if (v.stop) return { c: "warn", kort: "Noodstop", titel: "De noodstop staat aan", tekst: `De bot kijkt mee, maar koopt niets.${open}` };
  if (v.move?.busy) return { c: "warn", kort: "Verdeelt geld", titel: "Er wordt geld verdeeld over je twee wallets", tekst: "Dit duurt meestal ongeveer een minuut. Zolang koopt de bot niets. Daarna gaat hij vanzelf verder." };
  if (v.low) return { c: "warn", kort: "Let op", titel: "De bot kan minder of niets kopen", tekst: `${v.low[0].toUpperCase()}${v.low.slice(1)}.` };
  if (v.note) return { c: "bad", kort: "Koopt niet", titel: v.note.startsWith("rustpauze") ? "De bot neemt rust" : "De bot koopt nu niets", tekst: v.note.startsWith("rustpauze") ? `${v.note[0].toUpperCase()}${v.note.slice(1)}. Open rondes worden gewoon afgemaakt.` : `Reden: ${v.note}. Is het probleem weg, dan gaat hij vanzelf verder.` };
  if (v.warm.length) return { c: "warn", kort: "Start op", titel: "De bot start op", tekst: `Hij meet nog de startprijzen van ${v.warm.join(", ")}. Dit kan een kwartier duren.` };
  if (v.move?.bad) return { c: "warn", kort: "Let op", titel: "Geld verdelen is uitgezet", tekst: `${v.move.bad[0].toUpperCase()}${v.move.bad.slice(1)}. De bot handelt gewoon door.` };
  return { c: "ok", kort: "Live", titel: "De bot zoekt naar kansen", tekst: "Alles werkt. Hij koopt alleen als het voordeel groot genoeg is, dus soms gebeurt er een tijd niets." };
}

function Geld({ v }: { v: S4 }) {
  const vast = v.open.reduce((a, x) => a + x.in, 0);
  const items: [string, string, string, string?][] = [
    ["Totaal", usd(v.predict + v.poly + vast), v.unclaimed ? `+ ${v.unclaimed} ${v.unclaimed === 1 ? "uitbetaling" : "uitbetalingen"} onderweg` : "op beide platforms samen"],
    ["predict.fun", usd(v.predict), "vrij te gebruiken", v.predict < 16 ? "neg" : undefined],
    ["Polymarket", usd(v.poly), "vrij te gebruiken", v.poly < 16 ? "neg" : undefined],
    ["In open rondes", usd(vast), `${v.open.length} open · BNB ${v.bnb.toLocaleString("nl-NL", { maximumFractionDigits: 4 })}`],
  ];
  return <><dl className="lv-wal">{items.map(([k, x, sub, c]) => <div key={k}><dt>{k}</dt><dd className={c}>{x}</dd><em>{sub}</em></div>)}</dl>{v.move ? <Verdelen m={v.move} /> : null}</>;
}

/** Staat het automatisch gelijk maken aan, en wat was de laatste keer? */
function Verdelen({ m }: { m: NonNullable<S4["move"]> }) {
  const x = m.last[0], naar = x?.to === "predict" ? "predict.fun" : "Polymarket";
  return (
    <p className="r4-verdeel"><b className={m.on ? "aan" : ""}>Geld verdelen {m.on ? "aan" : "uit"}</b>
      <span>{m.on ? `Maakt beide kanten gelijk als er een onder $${m.low} komt.` : m.ok ? "Getest, maar nog niet aangezet." : "Nog niet getest."}{x ? ` Laatst: ${usd(x.usd)} naar ${naar}, ${dag(x.t)} ${hm(x.t)}${x.s === "DONE" ? "" : x.s === "SENT" ? " (onderweg)" : " (niet aangekomen)"}${x.test ? ", test" : ""}.` : ""}{m.on && m.say ? ` Nu: ${m.say}.` : ""}</span>
    </p>
  );
}

const heel = (x: number) => `$${Math.round(x).toLocaleString("nl-NL")}`;
const pct = (x: number, d = 0) => `${(Math.abs(x) * 100).toFixed(d).replace(".", ",")}%`;

/** Hoe ver zijn we van het doelsaldo, hoe snel gaat het, en hoeveel zet de bot nu in? */
function Doel({ v, g, now }: { v: S4; g: NonNullable<S4["grow"]>; now: number }) {
  const t = now / 1000, dagen = Math.max(0, (g.by - t) / 86400), deel = Math.min(1, g.total / g.goal), nog = Math.max(0, g.goal - g.total);
  const loopt = Math.max(0, (t - g.since) / 86400), genoeg = loopt >= 1 && g.n >= 20, perDag = genoeg ? g.won / loopt : 0;
  const nodig = nog > 0 && dagen > 0.5 && g.total > 1 ? Math.pow(g.goal / g.total, 1 / dagen) - 1 : 0;
  const stap = [200]; while (stap[stap.length - 1] * 2 < g.goal * 0.8) stap.push(stap[stap.length - 1] * 2); stap.push(g.goal);
  const kwijt = Math.max(0, -g.lost_pct), rem = Math.min(1, kwijt / g.brake);
  const tempo: [string, string, string, string?][] = [
    ["Nog te gaan", nog ? heel(nog) : "Bereikt", nog ? `${pct(deel)} van het doel` : "de inzet groeit niet verder"],
    ["Nodig per dag", nog ? (dagen > 0.5 ? `+${pct(nodig, 1)}` : "–") : "–", `om het op ${dag(g.by)} te halen`],
    ["Gemiddeld per dag nu", genoeg ? win(perDag) : "Nog meten", genoeg ? `sinds ${dag(g.since)}, ${g.n} rondes` : `${g.n} ${g.n === 1 ? "ronde" : "rondes"} met de nieuwe regels`, genoeg ? tone(perDag) : undefined],
    ["Met de nieuwe regels", g.n ? win(g.won) : "–", g.staked ? `${g.won < 0 ? "−" : "+"}${(Math.abs(g.won / g.staked) * 100).toFixed(1).replace(".", ",")}¢ per $1 inzet` : "nog geen rondes klaar", tone(g.won)],
  ];
  return (
    <section id="s4-doel" className="cx-card r4-doel cx-in">
      <div className="r4-doel-l">
        <span className="cx-k">Doelsaldo</span>
        <p className="r4-doel-som"><b>{usd(g.total)}</b><span>van {heel(g.goal)}</span></p>
        <div className="r4-balk" role="progressbar" aria-label="Voortgang naar het doelsaldo" aria-valuemin={0} aria-valuemax={g.goal} aria-valuenow={Math.round(g.total)}><i style={{ width: `${Math.max(1.5, deel * 100)}%` }} /></div>
        <ol className="r4-trap" aria-label="Tussenstappen">{stap.map((x) => <li key={x} className={g.total >= x ? "af" : stap.find((y) => g.total < y) === x ? "nu" : ""}><i aria-hidden />{heel(x)}</li>)}</ol>
        <dl className="r4-feit vier">{tempo.map(([k, x, sub, c]) => <div key={k}><dt>{k}</dt><dd className={c}>{x}</dd><em>{sub}</em></div>)}</dl>
        <p className="r4-klein">Bij {heel(g.goal)} is gemiddeld ongeveer $100 per dag mogelijk, als de resultaten blijven zoals op 20 tot 24 december. Voor $200 per dag is ongeveer $5.000 nodig. Dat is een berekening, geen garantie: ook dan zijn er dagen met verlies.</p>
      </div>
      <div className="r4-doel-r">
        <h3>Inzet en risico</h3>
        <ul>
          <li><span>Hoogstens per ronde<small>{pct(g.pct)} van het totaal, afgerond op hele kopen</small></span><b>{heel(g.round)}</b></li>
          <li><span>Bij een klein verschil in startprijs<small>onder {g.gap.toLocaleString("nl-NL")}%: halve inzet, want dan verliezen vaker beide kanten</small></span><b>{heel(g.small)}</b></li>
          <li><span>Aandelen per koop<small>groeit mee met het saldo, nu hoogstens {g.max}</small></span><b>{g.shares}</b></li>
          <li className="rem"><span>{g.lost < 0 ? "Verlies" : "Resultaat"} laatste 12 uur<small>bij {pct(g.brake)} verlies neemt de bot vanzelf rust</small></span><b className={tone(g.lost)}>{win(g.lost)}</b><div className="r4-balk smal" aria-hidden><i className={rem > 0.66 ? "bad" : rem > 0.33 ? "warn" : ""} style={{ width: `${rem * 100}%` }} /></div></li>
        </ul>
      </div>
    </section>
  );
}

function Resultaat({ v, pts, now }: { v: S4; pts: { t: number; v: number; d: number; label: string }[]; now: number }) {
  const feiten: [string, string, string?][] = [["Vandaag", win(v.today), tone(v.today)], ["Rondes klaar", String(v.n)], ["Met winst", v.n ? `${Math.round((v.wins / v.n) * 100)}%` : "–"], ["Per $1 inzet", v.staked ? `${v.pnl < 0 ? "−" : "+"}${(Math.abs(v.pnl / v.staked) * 100).toFixed(1).replace(".", ",")}¢` : "–", tone(v.pnl)]];
  return (
    <section id="s4-resultaat" className="cx-hero cx-in">
      <div className="cx-hero-l">
        <span className="cx-k">Resultaat van de strategie</span>
        <div className={`cx-bal r4-bal ${tone(v.pnl)}`}><Count v={v.pnl} fmt={win} ms={1200} /></div>
        <dl className="r4-feit">{feiten.map(([k, x, c]) => <div key={k}><dt>{k}</dt><dd className={c}>{x}</dd></div>)}</dl>
        {v.n < 200 ? <p className="r4-klein">Pas na ongeveer 200 rondes zegt dit echt iets. Tot die tijd kan het geluk of pech zijn.</p> : null}
        {v.proef !== null ? <p className="r4-klein">De testkoop vooraf ({win(v.proef)}) telt hier niet mee.</p> : null}
      </div>
      <div className="cx-hero-r">{now && pts.length ? <PnlChart pts={pts} accent="#7aa2ff" start={Math.max(1, v.predict + v.poly + v.open.reduce((a, x) => a + x.in, 0) - v.pnl)} /> : <div className="r4-leeg"><b>Nog geen afgeronde rondes</b><span>Na de eerste ronde begint hier de grafiek.</span></div>}</div>
    </section>
  );
}

const EIND: [string, string, string][] = [["gewoon", "Eén kant gewonnen", "zo hoort het"], ["beide gewonnen", "Beide kanten gewonnen", "meevaller"], ["beide verloren", "Beide kanten verloren", "het risico van deze strategie"], ["tweede koop mislukt", "Tweede koop mislukt", "eerste kant terugverkocht"]];

const ct = (x: number) => `${(x * 100).toFixed(1).replace(".", ",")}¢`;

/** Gemiddelde koopprijs van beide kanten en wat het paar samen kostte. */
function Kanten({ a, up, st }: { a?: Koop; up: boolean; st?: [number, number] }) {
  const rij: [string, string, number | null, number | undefined][] = [[a?.[0] ?? up ? "Up" : "Down", "predict.fun", a?.[1] ?? null, st?.[0]], [a?.[0] ?? up ? "Down" : "Up", "Polymarket", a?.[2] ?? null, st?.[1]]];
  return (
    <dl className="r4-kant">
      {rij.map(([k, w, p, n]) => <div key={w}><dt><b>{k}</b> {w}</dt><dd>{p === null ? "–" : ct(p)}{n !== undefined ? <small>{n.toLocaleString("nl-NL")} st</small> : null}</dd></div>)}
      <div className="som"><dt>Samen per paar</dt><dd>{a && a[1] !== null && a[2] !== null ? ct(a[1] + a[2]) : "–"}</dd></div>
    </dl>
  );
}

function Details({ v, now }: { v: S4; now: number }) {
  return (
    <section className="r4-drie cx-in" aria-label="Details">
      <article className="cx-card nw-c">
        <h3>Open rondes</h3>
        {v.open.length ? <ul>{v.open.map((x, i) => {
          const w = Math.min(x.yes, x.no) - x.in, left = x.end - now / 1000;
          return <li key={`${x.title}${x.end}${i}`} className="r4-open"><span>{x.title.replace("m", " min")}<small>gemiddelde koopprijs</small></span><time>{now ? (left > 0 ? `nog ${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, "0")}` : "wacht op uitslag") : ""}</time><b>{usd(x.in)}<small className={tone(w)}>{x.pairs ? `verwacht ${win(w)}` : "wordt verkocht"}</small></b><Kanten a={x.a} up={x.up} st={[x.yes, x.no]} /></li>;
        })}</ul> : <p className="nw-e">Er staat nu niets open.</p>}
      </article>
      <article className="cx-card nw-c">
        <h3>Hoe de rondes eindigden</h3>
        <ul>{EIND.map(([k, t, sub]) => { const [n, p] = v.end[k] ?? [0, 0]; return <li key={k}><span>{t}<small>{sub}</small></span><time>{n}×</time><b className={tone(p)}>{n ? win(p) : "–"}</b></li>; })}</ul>
      </article>
      <article className="cx-card nw-c">
        <h3>Per markt</h3>
        <ul>{["BTC 5m", "ETH 5m", "BNB 5m", "BTC 15m", "ETH 15m", "BNB 15m"].map((k) => { const [n, p] = v.by[k] ?? [0, 0]; return <li key={k}><span>{k.replace("m", " min")}</span><time>{n} {n === 1 ? "ronde" : "rondes"}</time><b className={tone(p)}>{n ? win(p) : "–"}</b></li>; })}</ul>
      </article>
    </section>
  );
}

function Rondes({ v }: { v: S4 }) {
  const [alles, setAlles] = useState(false), rij = alles ? v.last : v.last.slice(0, 10);
  return (
    <section id="s4-rondes" className="cx-feed cx-in">
      <div className="cx-h2"><span>Rondes</span><b>Laatste afgeronde rondes</b><em>nieuwste bovenaan · prijzen zijn gemiddelde koopprijzen, met kosten</em></div>
      {v.last.length ? (
        <ul className="r4-lijst">
          {rij.map((x, i) => {
            const proef = x.title === "Proef", C = COIN[x.title.split(" ")[0]] ?? { c: "#8a97ab", g: "•" };
            const [t, c] = x.reason === "beide verloren" ? ["beide verloren", "bad"] : x.reason === "beide gewonnen" ? ["beide gewonnen", "ok"] : x.pair > 1 ? ["één kant gewonnen", ""] : ["tweede koop mislukt", "warn"];
            return (
              <li key={`${x.t}${i}`} style={{ "--c": C.c } as CSSProperties}>
                <i>{C.g}</i><b>{proef ? "Testkoop" : x.title.replace("m", " min")}</b><time>{dag(x.t)} {hm(x.t)}</time>
                <span>{x.a ? <span className="r4-gem">{[[x.a[0] ? "Up" : "Down", "predict.fun", x.a[1]], [x.a[0] ? "Down" : "Up", "Polymarket", x.a[2]]].filter((y) => y[2] !== null).map((y) => <i key={String(y[1])}>{y[0]} {y[1]} <b>{ct(Number(y[2]))}</b></i>)}{x.a[1] !== null && x.a[2] !== null ? <i className="som">samen <b>{ct(x.a[1] + x.a[2])}</b></i> : null}</span> : null}<small>ingelegd {usd(x.paid)}{x.k > 1 ? ` · ${x.k} keer gekocht` : ""}{x.g && x.g < 2 ? " · klein verschil in startprijs" : ""}</small></span><em className={`cx-chip ${c}`}>{t}</em><strong className={tone(x.pnl)}>{win(x.pnl)}</strong>
              </li>
            );
          })}
        </ul>
      ) : <p className="nw-e">Nog niets afgerond.</p>}
      {v.last.length > 10 ? <button type="button" className="cx-btn r4-meer" onClick={() => setAlles(!alles)}>{alles ? "Minder tonen" : `Toon alle ${v.last.length}`}</button> : null}
    </section>
  );
}
