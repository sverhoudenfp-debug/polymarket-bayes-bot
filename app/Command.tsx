"use client";
// Het commandocentrum. Eén pagina met alles: saldo, live rondes, inzichten, trades, en onderaan de volledige detailweergave
// (grafieken per munt, bewijs per trade). Bovenaan wissel je tussen strategie 6 (hoofdstrategie) en strategie 10.
import Link from "next/link";
import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from "react";
import { PnlChart } from "./Hero";
import XcBoard, { type XcCfg, type XcStats, type XRound } from "./XcBoard";
import Agent from "./Agent";
import { type A, bestOf, useLive } from "./useLive";
import FreshBox from "./FreshBox";
import Bot3View, { B3_ACCENT, type B3, useBot3 } from "./Bot3";
import { Analysis, type Tr } from "./Stats";
import { COIN_INFO as COIN, PF_BUFFER_DEFAULT, PROFS, type Prof } from "./strategies";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch { return null; }
}

export type SRow = { id: number; asset: A; start_ts: string; settled_at: string | null; pnl: number | null; invested: number | null; pairs: number | null; mismatch: boolean | null; tf?: number };
type FeedRow = { id: number; asset: A; start_ts: string; status: string; pnl: number | null; net_expected: number | null; pairs: number | null; invested: number | null; updated_at: string; tf?: number };
export type SData = { stats: XcStats | null; cfg: XcCfg; cfg5?: XcCfg; initialRounds: XRound[]; initialSettled: SRow[] };

const N = (x: unknown) => Number(x ?? 0);
const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ct = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(d)}¢`);
const W = 900_000;
const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Getal dat soepel naar de nieuwe waarde telt. */
function Count({ v, fmt, ms = 900 }: { v: number; fmt: (x: number) => string; ms?: number }) {
  const [shown, setShown] = useState(v);
  const from = useRef(v);
  useEffect(() => {
    if (reduced()) { setShown(v); from.current = v; return; }
    const a = from.current, b = v, t0 = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
      setShown(a + (b - a) * e);
      if (k < 1) raf = requestAnimationFrame(step); else from.current = b;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [v, ms]);
  return <>{fmt(shown)}</>;
}

function useNow(ms: number) {
  const [now, setNow] = useState(0);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

// ---------------------------------------------------------------- pagina

/** Bovenste laag: strategie 6 (hoofdstrategie) en, als apart venster, Bot 3 (HFT op predict.fun, papiertest).
 *  Strategie 10 is op 9 dec verwijderd (keuze eigenaar). */
type Sel = "6" | "b3";
export default function Command({ data, bot3 }: { data: Record<"6", SData>; bot3: B3 | null }) {
  const [sel, setSel] = useState<Sel>("6");
  const b3 = useBot3(bot3);
  useEffect(() => {
    try { if (location.hash === "#bot3" || localStorage.getItem("cx-sel") === "b3") setSel("b3"); } catch { /* geen opslag: standaard 6 */ }
  }, []);
  const pick = (k: Sel) => {
    setSel(k);
    try { localStorage.setItem("cx-sel", k); } catch { /* geen opslag */ }
    window.scrollTo({ top: 0, behavior: reduced() ? "auto" : "smooth" });
  };
  return (
    <main className={`cx ${sel === "6" ? "cx-s6" : "cx-b3"}`}>
      <div className="cx-bg" aria-hidden />
      <StratCard stats={data["6"].stats} sel={sel} onPick={pick} b3={b3.bot} />
      {sel === "6" ? <View prof={PROFS["6"]} {...data["6"]} /> : <Bot3View {...b3} nav={<NavLinks />} />}
    </main>
  );
}

function NavLinks() {
  return (
    <>
      <Link href="/live" className="cx-btn">Strategie 4 live</Link>
      <Link href="/polytutor" className="cx-btn">Polytutor</Link>
      <Link href="/sniper" className="cx-btn">Sniper</Link>
      <Link href="/strategie4" className="cx-btn">Strategie 4+</Link>
      <Link href="/instellingen" className="cx-btn">Instellingen</Link>
    </>
  );
}

/** Wisselkaarten: strategie 6 en Bot 3, elk met saldo en resultaat (ververst elke 10 s). */
function StratCard({ stats, sel, onPick, b3 }: { stats: XcStats | null; sel: Sel; onPick: (k: Sel) => void; b3: B3 | null }) {
  const [x0, setX] = useState<XcStats | null>(stats);
  useEffect(() => {
    const load = async () => { const a = await get<XcStats[]>("pm_xu15_stats?select=*"); if (a?.[0]) setX(a[0]); };
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);
  const P = PROFS["6"], x = x0 ?? ({} as XcStats), bank = N(x.bankroll ?? 100), bal = N(x.balance ?? bank), pnl = bal - bank;
  const b3ok = b3 && !b3.error;
  return (
    <div className="cx-sw" role="tablist" aria-label="Kies een strategie">
      <button type="button" role="tab" aria-selected={sel === "6"} className={`cx-sw-b ${sel === "6" ? "on" : ""}`} style={{ "--a": P.accent } as CSSProperties} onClick={() => onPick("6")}>
        <i className="cx-sw-n">6</i>
        <span className="cx-sw-t"><b>Hoofdstrategie · {P.pm} ⇄ {P.k}</b><em>15 min · zelfde prijsbron</em></span>
        <span className="cx-sw-v"><b>{usd(bal)}</b><em className={pnl >= 0 ? "pos" : "neg"}>{usd(pnl, true)}</em></span>
      </button>
      <button type="button" role="tab" aria-selected={sel === "b3"} className={`cx-sw-b ${sel === "b3" ? "on" : ""}`} style={{ "--a": B3_ACCENT } as CSSProperties} onClick={() => onPick("b3")}>
        <i className="cx-sw-n">B3</i>
        <span className="cx-sw-t"><b>Bot 3 · HFT op predict.fun</b><em>BTC, ETH, BNB · 5 en 15 min · papiertest</em></span>
        <span className="cx-sw-v"><b>{b3ok ? usd(b3!.balance) : "–"}</b><em className={b3ok && b3!.pnl < 0 ? "neg" : "pos"}>{b3ok ? usd(b3!.pnl, true) : "laden…"}</em></span>
      </button>
    </div>
  );
}

function View({ prof, stats: s0, cfg: cfg15, cfg5, initialRounds, initialSettled }: { prof: Prof } & SData) {
  const P = prof, T = P.table;
  const [tf, setTf] = useState<15 | 5>(P.tfs[0]);
  const cfg = tf === 5 && cfg5 ? cfg5 : cfg15;
  const [stats, setStats] = useState(s0);
  const [settled, setSettled] = useState<SRow[]>(initialSettled);
  const now = useNow(1000);
  useEffect(() => {
    const load = async () => {
      const [st, al] = await Promise.all([
        get<XcStats[]>(`${T}_stats?select=*`),
        get<SRow[]>(`${T}_rounds?select=id,asset,start_ts,settled_at,pnl,invested,pairs,mismatch${P.tfs.length > 1 ? ",tf" : ""}&status=eq.settled&start_ts=gte.${encodeURIComponent(cfg15.resetAt)}&order=settled_at.asc&limit=20000`),
      ]);
      if (st?.[0]) setStats(st[0]);
      if (al) setSettled(al);
    };
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [cfg15.resetAt, T, P.tfs.length]);

  const s = stats ?? ({} as XcStats);
  const bank = N(s.bankroll ?? 100), bal = N(s.balance ?? bank), pnl = N(s.pnl);
  const pts = useMemo(() => { let c = 0; return settled.filter((r) => r.settled_at).map((r) => ({ t: Date.parse(r.settled_at!), v: (c += N(r.pnl)), d: N(r.pnl), label: `${COIN[r.asset]?.n ?? r.asset}${r.tf ? ` ${r.tf}m` : ""} · ronde ${new Date(r.start_ts).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}` })); }, [settled]);
  const trades = useMemo<Tr[]>(() => settled.filter((r) => r.settled_at).map((r) => ({ t: Date.parse(r.settled_at!), pnl: N(r.pnl), label: `${COIN[r.asset]?.n ?? r.asset}${r.tf ? ` ${r.tf}m` : ""}`, stake: N(r.invested) })), [settled]);
  const stake = cfg.stake ? { mx: Math.max(5, Math.floor(bal * cfg.stake.pct * 100) / 100), big: Math.max(5, Math.floor(bal * cfg.stake.bigPct * 100) / 100) } : null;
  const live = cfg.enabled;
  const clock = now ? new Date(now).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";

  return (
    <>
      <header className="cx-top">
        <div className="cx-brand">
          <Mark />
          <div>
            <b>{P.title}</b>
            <span>{P.sub}</span>
          </div>
        </div>
        <div className="cx-top-r">
          <span className={`cx-live ${live ? "on" : ""}`}><i />{live ? "Live" : "Gepauzeerd"}</span>
          <span className="cx-clock">{clock}</span>
          <NavLinks />
        </div>
      </header>
      <Nav ready={!!now} />

      <section id="saldo" className="cx-hero cx-in" style={{ "--i": 0 } as CSSProperties}>
        <div className="cx-hero-l">
          <span className="cx-k">Saldo</span>
          <div className="cx-bal"><Count v={bal} fmt={(x) => usd(x)} ms={1400} /></div>
          <div className={`cx-delta ${pnl >= 0 ? "pos" : "neg"}`}>
            <Count v={pnl} fmt={(x) => usd(x, true)} ms={1400} />
            <span>{bank ? `${pnl >= 0 ? "+" : ""}${((pnl / bank) * 100).toFixed(1)}%` : ""} sinds start {usd(bank)}</span>
          </div>
          {stake ? (
            <div className="cx-stake">
              <span>Inzet groeit mee</span>
              <b><Count v={stake.mx} fmt={(x) => usd(x)} /></b><em>per munt per ronde</em>
              <b><Count v={stake.big} fmt={(x) => usd(x)} /></b><em>bij een grote kans</em>
            </div>
          ) : null}
          {P.id === "6" ? <FreshBox /> : null}
          {P.gapRule ? <p className="cx-rule">Extra regel: de bot koopt een combinatie alleen als de startprijzen minstens {((cfg.minBufferPct ?? PF_BUFFER_DEFAULT) * 100).toFixed(2)}% in haar voordeel uit elkaar liggen (± ${(47500 * (cfg.minBufferPct ?? PF_BUFFER_DEFAULT)).toFixed(2)} bij BTC). Liggen ze ongewoon dicht bij elkaar, dan slaat hij de ronde over.</p> : null}
        </div>
        {/* tijden hangen af van jouw tijdzone: pas tekenen in de browser (voorkomt verschil tussen server en browser) */}
        <div className="cx-hero-r">{now ? <PnlChart pts={pts} accent={P.accent} start={bank} /> : <div className="cx-ph" style={{ minHeight: 300 }} />}</div>
      </section>

      {P.tfs.length > 1 ? (
        <div className="cx-tf" role="tablist" aria-label="Venster">
          {P.tfs.map((x) => <button key={x} role="tab" aria-selected={tf === x} className={tf === x ? "on" : ""} onClick={() => setTf(x)}><b>{x} min</b><em>{x === 5 ? "elke 5 minuten een ronde" : "elke 15 minuten een ronde"}</em></button>)}
        </div>
      ) : null}

      <LiveRound key={tf} cfg={cfg} prof={P} tf={tf} />

      {now ? <Kpis s={s} settled={settled} now={now} prof={P} /> : <div id="cijfers" className="cx-ph" style={{ minHeight: 120 }} />}

      {now ? <Insights settled={settled} now={now} prof={P} /> : <div id="inzichten" className="cx-ph" style={{ minHeight: 420 }} />}

      {now ? <Analysis id="analyse" trades={trades} start={bank} now={now} unit="rondes" /> : <div id="analyse" className="cx-ph" style={{ minHeight: 600 }} />}

      <Feed prof={P} />

      <section id="diepte" className="cx-deep cx-in" style={{ "--i": 6 } as CSSProperties}>
        <div className="cx-h2"><span>Diepte</span><b>Grafieken per munt en bewijs per trade{P.tfs.length > 1 ? ` · ${tf} min` : ""}</b></div>
        <XcBoard key={`${P.id}-${tf}`} venue={P.venue} tf={tf} stats={stats} cfg={cfg} initialRounds={initialRounds} bare />
      </section>
    </>
  );
}

const NAV: [string, string][] = [["saldo", "Saldo"], ["live", "Live"], ["cijfers", "Cijfers"], ["inzichten", "Inzichten"], ["analyse", "Analyse"], ["trades", "Trades"], ["diepte", "Details"]];

/** Vaste menubalk: springt naar een onderdeel en licht op welk onderdeel je nu bekijkt. */
function Nav({ ready }: { ready: boolean }) {
  const [on, setOn] = useState("saldo");
  useEffect(() => {
    const els = NAV.map(([id]) => document.getElementById(id)).filter((x): x is HTMLElement => !!x);
    const io = new IntersectionObserver((es) => {
      const v = es.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (v) setOn(v.target.id);
    }, { rootMargin: "-30% 0px -60% 0px" });
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [ready]);
  return (
    <nav className="cx-nav" aria-label="Onderdelen">
      {NAV.map(([id, l]) => (
        <a key={id} href={`#${id}`} className={on === id ? "on" : ""} aria-current={on === id ? "true" : undefined}
          onClick={(e) => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }); history.replaceState(null, "", `#${id}`); }}>{l}</a>
      ))}
    </nav>
  );
}

function Mark() {
  return (
    <svg className="cx-mark" viewBox="0 0 40 40" aria-hidden>
      <defs><linearGradient id="cxm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#ff5fa2" /><stop offset="1" stopColor="#43e5ff" /></linearGradient></defs>
      <rect x="1.5" y="1.5" width="37" height="37" rx="11" fill="none" stroke="url(#cxm)" strokeWidth="1.6" />
      <path d="M11 25 L17 19 L21 23 L29 14" fill="none" stroke="url(#cxm)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="29" cy="14" r="2.6" fill="#43e5ff" />
    </svg>
  );
}

// ---------------------------------------------------------------- kerncijfers

function Kpis({ s, settled, now, prof }: { s: XcStats; settled: SRow[]; now: number; prof: Prof }) {
  const dayStart = useMemo(() => { const d = new Date(now || Date.now()); d.setHours(0, 0, 0, 0); return d.getTime(); }, [now]);
  const today = settled.filter((r) => r.settled_at && Date.parse(r.settled_at) >= dayStart);
  const todayPnl = today.reduce((a, r) => a + N(r.pnl), 0);
  const wins = N(s.wins), losses = N(s.losses), wr = wins + losses ? (wins / (wins + losses)) * 100 : 0;
  const invested = settled.reduce((a, r) => a + N(r.invested), 0), roi = invested ? (N(s.pnl) / invested) * 100 : 0;
  let streak = 0;
  for (let i = settled.length - 1; i >= 0; i--) { if (N(settled[i].pnl) > 0) streak++; else break; }
  const items: { k: string; v: number; f: (x: number) => string; sub: string; c?: string; bar?: number }[] = [
    { k: "Vandaag", v: todayPnl, f: (x) => usd(x, true), sub: `${today.length} trades sinds 00:00`, c: todayPnl >= 0 ? "pos" : "neg" },
    { k: "Trefkans", v: wr, f: (x) => `${x.toFixed(1)}%`, sub: `${wins} winst · ${losses} verlies`, bar: wr / 100 },
    { k: "Rendement op inzet", v: roi, f: (x) => `${x.toFixed(2)}%`, sub: `over ${usd(invested)} ingezet`, c: roi >= 0 ? "pos" : "neg" },
    { k: "Trades", v: N(s.traded), f: (x) => Math.round(x).toLocaleString("nl-NL"), sub: `${Math.round(N(s.pairs)).toLocaleString("nl-NL")} paren` },
    { k: "Paar incl. kosten", v: N(s.avg_all_in) * 100, f: (x) => `${x.toFixed(2)}¢`, sub: "gemiddeld betaald voor $1", c: "pos" },
    { k: "Winstreeks", v: streak, f: (x) => `${Math.round(x)}×`, sub: "op rij in de plus" },
    { k: "Kosten betaald", v: N(s.fees_paid), f: (x) => usd(x), sub: prof.fees },
    { k: "Platforms oneens", v: N(s.mismatches), f: (x) => `${Math.round(x)}`, sub: `van ${N(s.compared).toLocaleString("nl-NL")} rondes`, c: N(s.mismatches_traded) ? "neg" : "" },
  ];
  return (
    <section id="cijfers" className="cx-kpis cx-in" style={{ "--i": 2 } as CSSProperties}>
      {items.map((x, i) => (
        <div key={x.k} className="cx-kpi" style={{ "--j": i } as CSSProperties}>
          <span>{x.k}</span>
          <b className={x.c ?? ""}><Count v={x.v} fmt={x.f} /></b>
          <em>{x.sub}</em>
          {x.bar !== undefined ? <i className="cx-kbar"><i style={{ width: `${Math.max(0, Math.min(1, x.bar)) * 100}%` }} /></i> : null}
        </div>
      ))}
    </section>
  );
}

// ---------------------------------------------------------------- live ronde

const STAGES = ["Zoeken", "Gat", "Check", "Koop"];

function LiveRound({ cfg, prof, tf }: { cfg: XcCfg; prof: Prof; tf: number }) {
  const minBuf = cfg.minBufferPct ?? PF_BUFFER_DEFAULT;
  const live = useLive({ table: prof.table, tf, gapRule: prof.gapRule, minBuffer: minBuf });
  const now = useNow(1000);
  const W = tf * 60_000;
  const start = live.start || (now ? Math.floor(now / W) * W : 0), left = start + W - now;
  const inStop = now && left <= cfg.stopBefore, beforeEntry = now && now - start < cfg.entryAfter;
  const phase = !cfg.enabled ? "Gepauzeerd" : inStop ? "Stopzone · niet meer kopen" : beforeEntry ? "Opstarten" : "Zoekt naar gaten";
  const fresh = live.last && now ? Math.round((now - live.last) / 1000) : null;
  return (
    <section id="live" className="cx-live-p cx-in" style={{ "--i": 1 } as CSSProperties}>
      <div className="cx-scan" aria-hidden />
      <div className="cx-h2"><span>Nu live</span><b>{phase}</b><em>ronde {start ? `${new Date(start).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}–${new Date(start + W).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}` : "–"} · prijzen {fresh === null ? "laden…" : fresh <= 3 ? "live" : `${fresh} s oud`}</em></div>
      <Agent live={live} cfg={cfg} prof={prof} />
      <div className="cx-pods">
        {prof.coins.map((a, i) => {
          const r = live.rounds.find((x) => x.asset === a), tk = r ? live.ticks[r.id] ?? [] : [];
          const blk = r ? live.blocked[r.id] ?? [] : [];
          const gap = r && Number(r.pm_open_price) > 0 && Number(r.k_target) > 0 ? Number(r.k_target) - Number(r.pm_open_price) : null;
          const last = bestOf(tk[tk.length - 1]);
          const series = tk.map((t) => ({ t: t.t, v: bestOf(t) })).filter((p): p is { t: number; v: number } => p.v !== null);
          const lowest = series.length ? Math.min(...series.map((p) => p.v)) : null;
          const hit = last !== null && last <= cfg.maxCombined + 1e-9;
          const bought = !!r?.fills?.length;
          const confirm = !!r?.note?.includes("bevestiging");
          const stage = bought ? 3 : confirm ? 2 : hit ? 1 : 0;
          return (
            <div key={a} className={`cx-pod ${hit ? "hit" : ""} ${bought ? "bought" : ""}`} style={{ "--c": COIN[a].c, "--j": i } as CSSProperties}>
              <div className="cx-pod-h"><i>{COIN[a].g}</i><b>{COIN[a].n}</b><span className={`cx-chip ${bought ? "ok" : confirm ? "warn" : hit ? "ok" : ""}`}>{bought ? `${Math.round(N(r?.pairs))} paren` : confirm ? "controleren…" : hit ? "kans" : r ? "kijkt" : "–"}</span></div>
              <div className="cx-pod-v"><b>{ct(last)}</b><span>goedkoopste paar nu</span></div>
              <Spark pts={series} line={cfg.maxCombined} color={COIN[a].c} start={start} win={W} />
              {prof.gapRule ? (
                <div className={`cx-gap ${gap === null ? "wait" : blk.length === 2 ? "blk" : "ok"}`}>
                  {gap === null ? "wacht op beide startprijzen" : <>
                    <span>buffer {`${gap >= 0 ? "+" : "−"}$${Math.abs(gap) < 1 ? Math.abs(gap).toFixed(4) : Math.abs(gap).toFixed(2)}`} · nodig ${(minBuf * Number(r!.pm_open_price)) < 1 ? (minBuf * Number(r!.pm_open_price)).toFixed(4) : (minBuf * Number(r!.pm_open_price)).toFixed(2)}</span>
                    <b>{blk.length === 2 ? "⛔ te dicht bij elkaar · ronde overgeslagen" : blk.length ? `✓ alleen ${blk[0] === "c_up_no" ? "DOWN PM + UP P" : "UP PM + DOWN P"}` : "✓ beide combinaties mogen"}</b>
                  </>}
                </div>
              ) : null}
              <ol className="cx-steps" aria-label={`Stap: ${STAGES[stage]}`}>
                {STAGES.map((x, k) => <li key={x} className={k < stage ? "done" : k === stage ? "on" : ""}><i />{x}</li>)}
              </ol>
              <div className="cx-pod-f">{last === null ? "nog geen prijzen" : hit ? "onder de koopgrens" : `nog ${((last - cfg.maxCombined) * 100).toFixed(1)}¢ te duur`}{lowest !== null ? ` · laagste ${ct(lowest)}` : ""}{bought && r?.net_expected !== null ? ` · verwacht ${usd(N(r?.net_expected), true)}` : ""}</div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** Mini-grafiek over de hele ronde (tijd van links naar rechts), met de koopgrens en de kanszone eronder. */
function Spark({ pts, line, color, start, win = W }: { pts: { t: number; v: number }[]; line: number; color: string; start: number; win?: number }) {
  const w = 240, h = 58, id = `sp${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const vals = pts.map((p) => p.v);
  const lo = Math.min(line - 0.015, ...vals), hi = Math.max(line + 0.05, ...vals);
  const x = (t: number) => Math.max(0, Math.min(w, ((t - start) / win) * w)), y = (v: number) => h - 4 - ((v - lo) / (hi - lo || 1)) * (h - 10);
  const ly = y(line);
  if (pts.length < 2) return (
    <svg className="cx-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
      <rect x="0" y={ly} width={w} height={h - ly} className="cx-spark-zone" />
      <line x1="0" x2={w} y1={ly} y2={ly} className="cx-spark-l" />
    </svg>
  );
  const d = pts.map((p, i) => `${i ? "H" + x(p.t).toFixed(1) + " V" : "M" + x(p.t).toFixed(1) + ","}${y(p.v).toFixed(1)}`).join(" ");
  const lx = x(pts[pts.length - 1].t), lyv = y(pts[pts.length - 1].v);
  return (
    <svg className="cx-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={color} stopOpacity=".35" /><stop offset="1" stopColor={color} stopOpacity="0" /></linearGradient>
        <clipPath id={`${id}c`}><rect x="0" y={ly} width={w} height={h} /></clipPath>
      </defs>
      <rect x="0" y={ly} width={w} height={h - ly} className="cx-spark-zone" />
      <path d={`${d} V${h} H${x(pts[0].t).toFixed(1)} Z`} fill={`url(#${id})`} />
      <path d={d} fill="none" stroke={color} strokeWidth="1.8" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      <path d={d} fill="none" stroke="#3ddc97" strokeWidth="2.4" vectorEffect="non-scaling-stroke" clipPath={`url(#${id}c)`} />
      <line x1="0" x2={w} y1={ly} y2={ly} className="cx-spark-l" />
      <line x1={lx} x2={lx} y1="0" y2={h} className="cx-spark-now" />
      <circle cx={lx} cy={lyv} r="3" fill={color} className="cx-spark-dot" />
    </svg>
  );
}

// ---------------------------------------------------------------- inzichten

function Insights({ settled, now, prof }: { settled: SRow[]; now: number; prof: Prof }) {
  const hours = useMemo(() => {
    const h = Array.from({ length: 24 }, () => ({ pnl: 0, n: 0 }));
    for (const r of settled) { const k = new Date(r.start_ts).getHours(); h[k].pnl += N(r.pnl); h[k].n++; }
    return h;
  }, [settled]);
  const maxH = Math.max(0.01, ...hours.map((x) => Math.abs(x.pnl)));
  const bestHour = hours.reduce((b, x, i) => (x.pnl > hours[b].pnl ? i : b), 0);
  const days = useMemo(() => {
    const out: { d: number; pnl: number; n: number }[] = [];
    const base = new Date(now || Date.now()); base.setHours(0, 0, 0, 0);
    for (let i = 13; i >= 0; i--) out.push({ d: base.getTime() - i * 86400_000, pnl: 0, n: 0 });
    for (const r of settled) {
      if (!r.settled_at) continue;
      const t = new Date(r.settled_at); t.setHours(0, 0, 0, 0);
      const x = out.find((o) => o.d === t.getTime());
      if (x) { x.pnl += N(r.pnl); x.n++; }
    }
    return out;
  }, [settled, now]);
  const maxD = Math.max(0.01, ...days.map((x) => Math.abs(x.pnl)));
  const coins = prof.coins.map((a) => {
    const rs = settled.filter((r) => r.asset === a), w = rs.filter((r) => N(r.pnl) > 0).length;
    return { a, pnl: rs.reduce((s, r) => s + N(r.pnl), 0), n: rs.length, wr: rs.length ? w / rs.length : 0 };
  });
  const maxC = Math.max(0.01, ...coins.map((x) => Math.abs(x.pnl)));
  const top = [...settled].sort((a, b) => N(b.pnl) - N(a.pnl)).slice(0, 5);
  const worst = [...settled].sort((a, b) => N(a.pnl) - N(b.pnl)).slice(0, 3).filter((r) => N(r.pnl) < 0);
  const fmtT = (iso: string) => new Date(iso).toLocaleString("nl-NL", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <section id="inzichten" className="cx-ins cx-in" style={{ "--i": 3 } as CSSProperties}>
      <div className="cx-card cx-hours">
        <div className="cx-h2"><span>Uren van de dag</span><b>Beste uur: {String(bestHour).padStart(2, "0")}:00 – {String((bestHour + 1) % 24).padStart(2, "0")}:00</b><em>winst per uur waarin de ronde startte (jouw tijd)</em></div>
        <div className="cx-heat">
          {hours.map((x, i) => {
            const k = x.pnl / maxH;
            return (
              <div key={i} className="cx-hc" title={`${String(i).padStart(2, "0")}:00 · ${x.n} trades · ${usd(x.pnl, true)}`}
                style={{ "--k": Math.abs(k), "--hc": k >= 0 ? "61,220,151" : "255,107,107" } as CSSProperties}>
                <span>{i % 3 === 0 ? String(i).padStart(2, "0") : ""}</span>
              </div>
            );
          })}
        </div>
      </div>

      <div className="cx-card cx-days">
        <div className="cx-h2"><span>Per dag</span><b>Laatste 14 dagen</b></div>
        <div className="cx-bars">
          {days.map((x) => (
            <div key={x.d} className="cx-bar" title={`${new Date(x.d).toLocaleDateString("nl-NL", { weekday: "long", day: "numeric", month: "short" })} · ${x.n} trades · ${usd(x.pnl, true)}`}>
              <i className={x.pnl >= 0 ? "pos" : "neg"} style={{ height: `${Math.max(x.n ? 4 : 0, (Math.abs(x.pnl) / maxD) * 100)}%` }} />
              <span>{new Date(x.d).toLocaleDateString("nl-NL", { day: "numeric" })}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="cx-card cx-coins">
        <div className="cx-h2"><span>Per munt</span><b>Waar komt de winst vandaan</b></div>
        {coins.map((c) => (
          <div key={c.a} className="cx-coin" style={{ "--c": COIN[c.a].c } as CSSProperties}>
            <b>{COIN[c.a].n}</b>
            <div className="cx-coin-bar"><i style={{ width: `${(Math.max(0, c.pnl) / maxC) * 100}%` }} /></div>
            <span className={c.pnl >= 0 ? "pos" : "neg"}>{usd(c.pnl, true)}</span>
            <em>{c.n} trades · {(c.wr * 100).toFixed(0)}% winst</em>
          </div>
        ))}
      </div>

      <div className="cx-card cx-best">
        <div className="cx-h2"><span>Toppers</span><b>Grootste winsten</b></div>
        <ol>{top.map((r) => <li key={r.id}><i style={{ color: COIN[r.asset]?.c }}>{COIN[r.asset]?.n}</i><span>{fmtT(r.start_ts)}</span><b className="pos">{usd(N(r.pnl), true)}</b></li>)}</ol>
        {worst.length ? <><div className="cx-h3">Grootste verliezen</div><ol>{worst.map((r) => <li key={r.id}><i style={{ color: COIN[r.asset]?.c }}>{COIN[r.asset]?.n}</i><span>{fmtT(r.start_ts)}</span><b className="neg">{usd(N(r.pnl), true)}</b></li>)}</ol></> : null}
      </div>

    </section>
  );
}

// ---------------------------------------------------------------- trade-feed

function Feed({ prof }: { prof: Prof }) {
  const [rows, setRows] = useState<FeedRow[]>([]);
  const seen = useRef<Set<number> | null>(null);
  const [fresh, setFresh] = useState<Set<number>>(new Set());
  useEffect(() => {
    const load = async () => {
      const r = await get<FeedRow[]>(`${prof.table}_rounds?select=id,asset,start_ts,status,pnl,net_expected,pairs,invested,updated_at${prof.tfs.length > 1 ? ",tf" : ""}&status=in.(entered,settled)&order=start_ts.desc,id.desc&limit=14`);
      if (!r) return;
      if (seen.current) {
        const nw = new Set(r.filter((x) => !seen.current!.has(x.id)).map((x) => x.id));
        if (nw.size) { setFresh(nw); setTimeout(() => setFresh(new Set()), 4000); }
      }
      seen.current = new Set(r.map((x) => x.id));
      setRows(r);
    };
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [prof.table, prof.tfs.length]);
  return (
    <section id="trades" className="cx-feed cx-in" style={{ "--i": 4 } as CSSProperties}>
      <div className="cx-h2"><span>Trade-feed</span><b>Nieuwste trades</b><em>ververst elke 5 seconden</em></div>
      <ul>
        {rows.map((r) => {
          const v = r.status === "settled" ? N(r.pnl) : N(r.net_expected);
          return (
            <li key={r.id} className={`${fresh.has(r.id) ? "new" : ""} ${r.status}`} style={{ "--c": COIN[r.asset]?.c } as CSSProperties}>
              <i>{COIN[r.asset]?.g}</i>
              <b>{COIN[r.asset]?.n}{r.tf ? <em className="cx-f-tf">{r.tf}m</em> : null}</b>
              <span className="cx-f-t">{new Date(r.start_ts).toLocaleString("nl-NL", { weekday: "short", hour: "2-digit", minute: "2-digit" })}</span>
              <span className="cx-f-p">{Math.round(N(r.pairs))} paren · {r.invested && r.pairs ? ct(N(r.invested) / N(r.pairs), 1) : "–"} per paar</span>
              <span className={`cx-chip ${r.status === "settled" ? (v >= 0 ? "ok" : "bad") : "warn"}`}>{r.status === "settled" ? "afgewikkeld" : "wacht op uitslag"}</span>
              <b className={`cx-f-v ${v >= 0 ? "pos" : "neg"}`}>{r.status === "settled" ? "" : "≈ "}{usd(v, true)}</b>
            </li>
          );
        })}
        {!rows.length ? <li className="cx-muted">Nog geen trades.</li> : null}
      </ul>
    </section>
  );
}
