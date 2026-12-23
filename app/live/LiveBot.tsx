"use client";
// Dashboard van Bot 3 live. Haalt elke 10 s de stand op via pf_live_get (Supabase) met de persoonlijke code.
// Alleen weergave: vanaf deze pagina kan niets aan de bot of het geld veranderd worden.
import Link from "next/link";
import { type CSSProperties, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type B3, B3Mark, type B3Row, Feed, Hero, Insights, Kpis, Live, useNow } from "../Bot3";
import { Analysis, SectionNav, type Tr } from "../Stats";
import Nieuw, { type Echt4, EchtKaart, type LabDoc } from "./Nieuw";
import Radar from "./Radar";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const STORE = "bot3-live-code";
const NAV: [string, string][] = [["lv-radar", "Strategie 4"], ["lv-echt4", "Resultaat"], ["lv-status", "Bot 3"], ["lv-lab", "Nieuwe strategieën"], ["b3-saldo", "Saldo"], ["b3-live", "Live"], ["b3-cijfers", "Cijfers"], ["b3-inzichten", "Inzichten"], ["b3-analyse", "Analyse"], ["b3-trades", "Trades"]];

type Now = {
  t: number; rev: string; running: boolean; stop: boolean; bot_t?: number | null; started?: number | null; usdt?: number | null; bnb?: number | null;
  blocked?: string; alert?: string; in_flight?: number; sources?: string; offsets?: Record<string, number>; open_rows: B3Row[];
};
type Full = Omit<B3, "open" | "open_rows" | "live"> & { rev: string };
type Reply = { ok: boolean; age?: number | null; now?: Now | null; full?: Full | null; lab?: LabDoc | null; pair?: Echt4 | null };

const usd = (x: number) => `${x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ago = (s: number) => (s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} u ${Math.round((s % 3600) / 60)} min` : `${Math.floor(s / 86400)} d ${Math.round((s % 86400) / 3600)} u`);

async function fetchLive(code: string, rev: string | null): Promise<Reply> {
  const r = await fetch(`${URL}/rest/v1/rpc/pf_live_get`, {
    method: "POST", cache: "no-store", headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ p_code: code, p_rev: rev }),
  });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

export default function LiveBot() {
  const [code, setCode] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [wrong, setWrong] = useState(false);
  const save = useCallback((c: string | null) => {
    setCode(c);
    try { if (c) localStorage.setItem(STORE, c); else localStorage.removeItem(STORE); } catch { /* geen opslag: code geldt tot het tabblad sluit */ }
  }, []);
  useEffect(() => {
    const m = location.hash.match(/^#code=([\w-]+)$/);           // persoonlijke link; de code meteen uit de adresbalk halen
    if (m) { history.replaceState(null, "", location.pathname); save(m[1]); }
    else { try { setCode(localStorage.getItem(STORE)); } catch { /* geen opslag */ } }
    setReady(true);
  }, [save]);
  const reject = useCallback(() => { setWrong(true); save(null); }, [save]);
  return (
    <main className="cx cx-b3">
      <div className="cx-bg" aria-hidden />
      {!ready ? null : code ? <Board code={code} onReject={reject} onLock={() => { setWrong(false); save(null); }} /> : <Gate wrong={wrong} onCode={(c) => { setWrong(false); save(c); }} />}
    </main>
  );
}

function Gate({ wrong, onCode }: { wrong: boolean; onCode: (c: string) => void }) {
  const [v, setV] = useState("");
  const submit = (e: FormEvent) => { e.preventDefault(); const c = v.trim().replace(/^.*#code=/, ""); if (c) onCode(c); };
  return (
    <section className="cx-card lv-gate cx-in">
      <B3Mark />
      <h1>Bot 3 live</h1>
      <p>Deze cijfers zijn privé. Vul je dashboardcode in; daarna onthoudt dit apparaat hem.</p>
      <form onSubmit={submit}>
        <label htmlFor="lv-code">Dashboardcode</label>
        <input id="lv-code" type="password" autoComplete="current-password" value={v} onChange={(e) => setV(e.target.value)} autoFocus />
        <button type="submit" className="cx-btn" disabled={!v.trim()}>Openen</button>
      </form>
      {wrong ? <p className="neg" role="alert">Deze code klopt niet. Kopieer hem opnieuw, zonder spaties.</p> : null}
      <Link href="/">Terug naar het hoofddashboard</Link>
    </section>
  );
}

function Board({ code, onReject, onLock }: { code: string; onReject: () => void; onLock: () => void }) {
  const [now_, setNow] = useState<Now | null>(null);
  const [full, setFull] = useState<Full | null>(null);
  const [seen, setSeen] = useState<{ at: number; age: number } | null>(null);   // wanneer opgehaald, en hoe oud het toen was
  const [lab, setLab] = useState<LabDoc | null>(null);
  const [pair, setPair] = useState<Echt4 | null>(null);
  const [err, setErr] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const rev = useRef<string | null>(null);
  const now = useNow(1000);
  useEffect(() => {
    let dead = false, busy = false;
    const load = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const r = await fetchLive(code, rev.current);
        if (dead) return;
        if (!r.ok) { onReject(); return; }
        if (r.full) { rev.current = r.full.rev; setFull(r.full); }
        if (r.now) { setNow(r.now); setSeen({ at: Date.now(), age: Number(r.age ?? 0) }); }
        if (r.lab) setLab(r.lab);
        if (r.pair) setPair(r.pair);
        setErr(false); setLoaded(true);
      } catch { if (!dead) setErr(true); } finally { busy = false; }
    };
    load();
    const t = setInterval(load, 10_000);
    document.addEventListener("visibilitychange", load);
    return () => { dead = true; clearInterval(t); document.removeEventListener("visibilitychange", load); };
  }, [code, onReject]);

  const age = seen && now ? Math.max(0, (now - seen.at) / 1000 + seen.age) : null;
  const n = now_;
  const b = useMemo<B3 | null>(() => (n && full ? { ...full, open: n.open_rows.length, open_rows: n.open_rows, live: { t: n.bot_t ?? undefined, sources: n.sources, offsets: n.offsets } } : null), [n, full]);
  const pts = useMemo(() => (b?.curve ?? []).map(([t, bal, d, label]) => ({ t: t * 1000, v: bal - (b?.start ?? 0), d: d ?? 0, label: label ?? "" })), [b]);
  const trades = useMemo<Tr[]>(() => (b?.curve ?? []).map(([t, , d, label]) => ({ t: t * 1000, pnl: d ?? 0, label: label ?? "" })), [b]);
  const s = state(n, age, err);
  const started = !!b && b.start > 0;
  const nav = useMemo(() => NAV.filter(([id]) => id === "lv-status" || (id === "lv-lab" && !!lab) || ((id === "lv-echt4" || id === "lv-radar") && !!pair) || (id !== "lv-lab" && id !== "lv-echt4" && id !== "lv-radar" && started && (b!.trades > 0 || !["b3-cijfers", "b3-inzichten", "b3-analyse"].includes(id)) && (n?.running || id !== "b3-live"))), [started, b, n?.running, lab, pair]);

  return (
    <>
      <header className="cx-top">
        <div className="cx-brand">
          <B3Mark />
          <div><b>{pair ? "Live met echt geld" : "Bot 3 live · predict.fun"}</b><span>BTC, ETH, BNB · 5 en 15 min Up/Down · <strong className="lv-real">echt geld</strong></span></div>
        </div>
        <div className="cx-top-r">
          <span className={`cx-live ${s.c === "ok" ? "on" : ""}`}><i />{s.short}</span>
          <span className="cx-clock">{now ? new Date(now).toLocaleTimeString("nl-NL") : ""}</span>
          <Link href="/" className="cx-btn">Hoofddashboard</Link>
          <button type="button" className="cx-btn" onClick={onLock}>Vergrendelen</button>
        </div>
      </header>
      {started ? <SectionNav items={nav} ready={!!now} /> : null}

      {pair ? <Radar code={code} stopped={pair.stop} /> : null}
      {pair ? <EchtKaart v={pair} now={now} /> : null}

      {!loaded && !err ? <section className="cx-card cx-in"><p className="b3-muted">Gegevens laden…</p></section> : (
        <section id="lv-status" className={`cx-card lv-status ${s.c} cx-in`}>
          <div className="lv-say" role="status"><i aria-hidden /><div><b>{s.title}</b><p>{s.text}</p></div></div>
          {n ? <Wallet n={n} now={now} /> : null}
        </section>
      )}

      {lab ? <Nieuw d={lab} now={now} /> : null}

      {b && started ? (
        <>
          <Hero b={b} pts={pts} now={now} label="Saldo van de bot" />
          {now && n?.running ? <Live b={b} now={now} fresh={age === null ? null : Math.round(age)} /> : null}
          {now && b.trades ? <Kpis b={b} now={now} /> : null}
          {now && b.trades ? <Insights b={b} now={now} /> : null}
          {now && b.trades ? <Analysis id="b3-analyse" trades={trades} start={b.start} now={now} /> : null}
          <Feed b={b} />
        </>
      ) : null}
      <p className="b3-foot">Alleen kijken: vanaf deze pagina kan niemand de bot bedienen of geld verplaatsen. {age !== null ? `Laatste bericht van de server: ${ago(age)} geleden.` : ""}</p>
    </>
  );
}

/** Eén duidelijke zin over hoe het gaat; het ernstigste punt wint. */
function state(n: Now | null, age: number | null, err: boolean): { c: "ok" | "warn" | "bad" | "idle"; short: string; title: string; text: string } {
  if (!n) return err ? { c: "bad", short: "Geen verbinding", title: "De gegevens kunnen niet opgehaald worden", text: "Dit wordt elke 10 seconden opnieuw geprobeerd. De bot zelf heeft hier geen last van." }
    : { c: "idle", short: "Geen gegevens", title: "De server heeft nog niets gestuurd", text: "Zodra de server het eerste bericht stuurt, verschijnt het hier vanzelf." };
  if (age !== null && age > 90) return { c: "bad", short: "Geen signaal", title: `Al ${ago(age)} geen bericht van de server`, text: "De cijfers hieronder zijn oud. Je weet nu niet zeker of de bot nog werkt: kijk op de server met ./live.sh status" };
  const open = n.open_rows.length;
  if (!n.running) return open
    ? { c: "bad", short: "Uit", title: `De bot staat uit met ${open} open ${open === 1 ? "positie" : "posities"}`, text: "Open posities worden nu niet beheerd en gewonnen geld wordt niet opgehaald. Zet de bot weer aan om ze af te handelen." }
    : { c: "idle", short: "Uit", title: "De bot staat uit", text: "Er wordt niet gehandeld en er staat niets open." };
  if (!n.bot_t || n.t - n.bot_t > 90) return n.started && n.t - n.started < 90 || !n.bot_t
    ? { c: "warn", short: "Start op", title: "De bot start op", text: "Hij maakt verbinding en stelt zich af. Dit duurt meestal een paar minuten." }
    : { c: "bad", short: "Hangt", title: "De bot staat aan, maar geeft geen teken van leven", text: `Zijn laatste bericht is ${ago(n.t - n.bot_t)} oud. Kijk op de server met ./live.sh log` };
  if (n.stop) return { c: "warn", short: "Noodstop", title: "De noodstop staat aan", text: "Er wordt niets nieuws gekocht. Open posities worden nog wel netjes afgehandeld." };
  if (n.blocked) return { c: "bad", short: "Koopt niet", title: "De bot koopt nu niets", text: `Reden: ${n.blocked}.` };
  if (n.alert) return { c: "warn", short: "Let op", title: "De bot werkt, met één melding", text: `${n.alert}.` };
  return { c: "ok", short: "Live", title: "De bot handelt", text: "Alles werkt. Hij koopt alleen als het voordeel groot genoeg is, dus soms gebeurt er een tijd niets." };
}

function Wallet({ n, now }: { n: Now; now: number }) {
  const inTrades = n.open_rows.reduce((a, r) => a + r.cost, 0);
  const low = n.bnb !== null && n.bnb !== undefined && n.bnb < 0.003;
  const items: [string, string, string, string?][] = [
    ["Vrij op predict.fun", n.usdt === null || n.usdt === undefined ? "–" : usd(n.usdt), "USDT, direct beschikbaar"],
    ["In open trades", usd(inTrades), `${n.open_rows.length} open${n.in_flight ? ` · ${n.in_flight} order onderweg` : ""}`],
    ["BNB voor kosten", n.bnb === null || n.bnb === undefined ? "–" : n.bnb.toFixed(4), low ? "bijna op: vul bij" : "nodig om winst op te halen", low ? "neg" : undefined],
    ["Draait sinds", n.started && now ? ago(Math.max(0, now / 1000 - n.started)) : "–", n.started ? "zonder herstart" : "staat uit"],
  ];
  return (
    <dl className="lv-wal">
      {items.map(([k, v, sub, c], i) => <div key={k} style={{ "--j": i } as CSSProperties}><dt>{k}</dt><dd className={c}>{v}</dd><em className={c}>{sub}</em></div>)}
    </dl>
  );
}
