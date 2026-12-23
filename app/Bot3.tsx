"use client";
// Bot 3 op de hoofdpagina: dezelfde HFT-strategie als Bot 2, op predict.fun (BTC, ETH, BNB · 5 en 15 min), papiertest.
// Gegevens: polytutor.json op de eigen server (via /api/bot3), elke 10 s ververst. Alleen weergave; de bot draait op de server.
import Link from "next/link";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { PnlChart } from "./Hero";
import { Analysis, SectionNav, type Tr } from "./Stats";

const NAV_B3: [string, string][] = [["b3-saldo", "Saldo"], ["b3-live", "Live"], ["b3-cijfers", "Cijfers"], ["b3-inzichten", "Inzichten"], ["b3-analyse", "Analyse"], ["b3-trades", "Trades"]];

export type B3Row = {
  t: number; id?: string; asset: string; tf: string; slug?: string; side: string; entry: number; exit?: number;
  cost: number; fee: number; pnl?: number; reason?: string; p_model?: number; left_s?: number;
};
export type B3 = {
  error?: string; name: string; start: number; balance: number; pnl: number; trades: number; wins: number; losses: number; open: number;
  staked: number; fees: number; reasons: Record<string, number>; by_asset: Record<string, { n: number; pnl: number }>;
  recent: B3Row[]; open_rows: B3Row[]; curve: [number, number, number?, string?][];
  live: { t?: number; sources?: string; offsets?: Record<string, number> };
};

export const B3_ACCENT = "#7aa2ff";
const COINS: Record<string, { n: string; c: string; g: string }> = {
  BTC: { n: "BTC", c: "#f7931a", g: "₿" }, ETH: { n: "ETH", c: "#8c8cff", g: "Ξ" }, BNB: { n: "BNB", c: "#f3ba2f", g: "◆" },
};
const REASON: Record<string, { l: string; c: string; win: boolean }> = {
  LOCK_PROFIT: { l: "Vroeg verkocht (+30%)", c: "#3ddc97", win: true },
  TAKE_PROFIT: { l: "Verkocht met winst", c: "#43e5ff", win: true },
  SETTLED_WIN: { l: "Uitslag: gewonnen", c: "#2fe0a8", win: true },
  BASKET: { l: "Winst ingepakt (+3% totaal)", c: "#c58cff", win: true },
  CUT_LOSS: { l: "Verkocht met verlies", c: "#f5b83d", win: false },
  SETTLED_LOSS: { l: "Uitslag: verloren", c: "#ff6b6b", win: false },
};
const ORDER = ["LOCK_PROFIT", "TAKE_PROFIT", "SETTLED_WIN", "BASKET", "CUT_LOSS", "SETTLED_LOSS"];

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ct = (x?: number) => (x === undefined || x === null || !Number.isFinite(x) ? "–" : `${Math.round(x * 100)}¢`);
const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Haalt Bot 3 elke 10 s op. */
export function useBot3(initial: B3 | null) {
  const [bot, setBot] = useState<B3 | null>(initial);
  const [at, setAt] = useState<number>(0);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    const load = async () => {
      try {
        const r = await fetch("/api/bot3", { cache: "no-store" });
        const j = (await r.json()) as { bot?: B3 | null; updated?: number; error?: string };
        if (dead) return;
        if (j.bot) { setBot(j.bot); setAt(j.updated ?? 0); setErr(null); } else setErr(j.error ?? "geen gegevens");
      } catch { if (!dead) setErr("server onbereikbaar"); }
    };
    load();
    const t = setInterval(load, 10_000);
    return () => { dead = true; clearInterval(t); };
  }, []);
  return { bot, at, err };
}

export function useNow(ms: number) {
  const [now, setNow] = useState(0);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

/** Getal dat soepel naar de nieuwe waarde telt. */
export function Count({ v, fmt, ms = 900 }: { v: number; fmt: (x: number) => string; ms?: number }) {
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

// ---------------------------------------------------------------- pagina

export default function Bot3View({ bot, at, err, nav }: { bot: B3 | null; at: number; err: string | null; nav: React.ReactNode }) {
  const now = useNow(1000);
  const b = bot;
  const fresh = b?.live?.t && now ? Math.round(now / 1000 - b.live.t) : null;
  const live = fresh !== null && fresh < 90;
  const clock = now ? new Date(now).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
  const pts = useMemo(() => (b?.curve ?? []).map(([t, bal, d, label]) => ({ t: t * 1000, v: bal - (b?.start ?? 200), d: d ?? 0, label: label ?? "" })), [b]);
  const trades = useMemo<Tr[]>(() => (b?.curve ?? []).map(([t, , d, label]) => ({ t: t * 1000, pnl: d ?? 0, label: label ?? "" })), [b]);

  return (
    <>
      <header className="cx-top">
        <div className="cx-brand">
          <B3Mark />
          <div>
            <b>Bot 3 · HFT op predict.fun</b>
            <span>BTC, ETH, BNB · 5 en 15 min Up/Down · nep-geld (papiertest)</span>
          </div>
        </div>
        <div className="cx-top-r">
          <span className={`cx-live ${live ? "on" : ""}`}><i />{live ? "Live" : fresh === null ? "Laden…" : "Geen signaal"}</span>
          <span className="cx-clock">{clock}</span>
          {nav}
        </div>
      </header>
      {b && !b.error ? <SectionNav items={NAV_B3} ready={!!now} /> : null}

      {!b ? (
        <section className="cx-hero cx-in"><div><span className="cx-k">Bot 3</span><p className="b3-muted">{err ? `Geen gegevens: ${err}. Probeert het elke 10 seconden opnieuw.` : "Gegevens laden…"}</p></div></section>
      ) : b.error ? (
        <section className="cx-hero cx-in"><p className="neg">Fout op de server bij het uitrekenen: {b.error}</p></section>
      ) : (
        <>
          <Hero b={b} pts={pts} now={now} />
          {now ? <Live b={b} now={now} fresh={fresh} /> : <div className="cx-ph" style={{ minHeight: 300 }} />}
          <Pipeline />
          {now ? <Kpis b={b} now={now} /> : <div className="cx-ph" style={{ minHeight: 120 }} />}
          {now ? <Insights b={b} now={now} /> : <div className="cx-ph" style={{ minHeight: 420 }} />}
          {now ? <Analysis id="b3-analyse" trades={trades} start={b.start} now={now} /> : <div className="cx-ph" style={{ minHeight: 600 }} />}
          <Feed b={b} />
          <p className="b3-foot">
            Papiertest: geen echte orders. Gegevens van de eigen server{at ? `, bijgewerkt ${new Date(at * 1000).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}` : ""}.
            Kosten = instapkosten; uitstapkosten zitten al in de winst per trade. <Link href="/polytutor">Alle Polytutor-bots</Link>
          </p>
        </>
      )}
    </>
  );
}

export function B3Mark() {
  return (
    <svg className="cx-mark b3-mark" viewBox="0 0 40 40" aria-hidden>
      <defs><linearGradient id="b3m" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#7aa2ff" /><stop offset="1" stopColor="#43e5ff" /></linearGradient></defs>
      <rect x="1.5" y="1.5" width="37" height="37" rx="11" fill="none" stroke="url(#b3m)" strokeWidth="1.6" />
      <path d="M9 22 h5 l3 -8 l5 14 l3 -9 l2 3 h4" fill="none" stroke="url(#b3m)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="b3-mark-p" />
    </svg>
  );
}

// ---------------------------------------------------------------- saldo

export function Hero({ b, pts, now, label = "Testsaldo" }: { b: B3; pts: { t: number; v: number; d: number; label: string }[]; now: number; label?: string }) {
  const wr = b.wins + b.losses ? b.wins / (b.wins + b.losses) : 0;
  const pct = b.start ? (b.pnl / b.start) * 100 : 0;
  return (
    <section id="b3-saldo" className="cx-hero b3-hero cx-in" style={{ "--i": 0 } as CSSProperties}>
      <div className="cx-hero-l">
        <span className="cx-k">{label}</span>
        <div className="cx-bal"><Count v={b.balance} fmt={(x) => usd(x)} ms={1400} /></div>
        <div className={`cx-delta ${b.pnl >= 0 ? "pos" : "neg"}`}>
          <Count v={b.pnl} fmt={(x) => usd(x, true)} ms={1400} />
          <span>{pct >= 0 ? "+" : ""}{pct.toFixed(1)}% sinds start {usd(b.start)}</span>
        </div>
        <div className="b3-ringrow">
          <Ring k={wr} label="trefkans" value={`${(wr * 100).toFixed(0)}%`} color="#3ddc97" />
          <div className="b3-facts">
            <div><b><Count v={b.trades} fmt={(x) => Math.round(x).toLocaleString("nl-NL")} /></b><span>trades afgerond</span></div>
            <div><b className="pos"><Count v={b.wins} fmt={(x) => `${Math.round(x)}`} /></b><span>winst</span></div>
            <div><b className="neg"><Count v={b.losses} fmt={(x) => `${Math.round(x)}`} /></b><span>verlies</span></div>
            <div><b className={b.open ? "b3-blink" : ""}>{b.open}</b><span>nu open</span></div>
          </div>
        </div>
      </div>
      <div className="cx-hero-r">{now ? <PnlChart pts={pts} accent={B3_ACCENT} start={b.start} /> : <div className="cx-ph" style={{ minHeight: 300 }} />}</div>
    </section>
  );
}

/** Ronde voortgangsring (0..1) met tekst in het midden. */
function Ring({ k, label, value, color, size = 96 }: { k: number; label: string; value: string; color: string; size?: number }) {
  const r = 40, C = 2 * Math.PI * r;
  return (
    <svg className="b3-ring" width={size} height={size} viewBox="0 0 100 100" role="img" aria-label={`${label} ${value}`}>
      <circle cx="50" cy="50" r={r} className="b3-ring-bg" />
      <circle cx="50" cy="50" r={r} className="b3-ring-fg" stroke={color} strokeDasharray={`${C * Math.max(0, Math.min(1, k))} ${C}`} transform="rotate(-90 50 50)" />
      <text x="50" y="50" className="b3-ring-v">{value}</text>
      <text x="50" y="66" className="b3-ring-l">{label}</text>
    </svg>
  );
}

// ---------------------------------------------------------------- live

const TFS = [5, 15];

function phase(e: number, W: number) {
  const left = W - e;
  if (e < 30) return { t: "opstarten", c: "warn", k: 0 };
  if (left > 20) return { t: "zoekt kansen", c: "ok", k: 1 };
  if (left > 5) return { t: "geen nieuwe aankopen", c: "warn", k: 2 };
  return { t: "wacht op uitslag", c: "", k: 3 };
}

export function Live({ b, now, fresh }: { b: B3; now: number; fresh: number | null }) {
  const s = now / 1000;
  const src = b.live?.sources ?? "";
  const exch = src.match(/(\d+)\/(\d+) exch/);
  const nMk = src.match(/(\d+) markten/);
  return (
    <section id="b3-live" className="cx-live-p b3-live cx-in" style={{ "--i": 1 } as CSSProperties}>
      <div className="cx-scan" aria-hidden />
      <div className="cx-h2">
        <span>Nu live</span>
        <b>{nMk ? `${nMk[1]} markten bewaakt` : "markten laden…"}</b>
        <em>{exch ? `prijzen van ${exch[1]} van de ${exch[2]} beurzen` : ""}{fresh !== null ? ` · server ${fresh <= 20 ? "net bijgewerkt" : `${fresh} s geleden`}` : ""}</em>
      </div>
      <div className="b3-pods">
        {Object.keys(COINS).map((a, i) => {
          const C = COINS[a];
          const off = b.live?.offsets?.[a];
          const mine = b.open_rows.filter((r) => r.asset === a);
          return (
            <div key={a} className={`b3-pod ${mine.length ? "has" : ""}`} style={{ "--c": C.c, "--j": i } as CSSProperties}>
              <div className="cx-pod-h"><i>{C.g}</i><b>{C.n}</b>
                <span className={`cx-chip ${off ? "ok" : "warn"}`} title="Afstelling van onze prijs op de startprijs van predict.fun">{off ? `afgesteld ${(off * 100).toFixed(3)}%` : "afstellen…"}</span>
              </div>
              <div className="b3-tfs">
                {TFS.map((tf) => {
                  const W = tf * 60, e = s % W, ph = phase(e, W), left = Math.ceil(W - e);
                  const pos = mine.find((r) => r.tf === `${tf}m`);
                  return (
                    <div key={tf} className={`b3-tf ${pos ? "pos-open" : ""}`}>
                      <Clock k={e / W} tf={tf} color={C.c} />
                      <div className="b3-tf-t">
                        <b>{tf} min · {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</b>
                        <span className={`b3-ph ${ph.c}`}><i />{ph.t}</span>
                        {pos ? <OpenPos r={pos} now={s} /> : <em>geen positie</em>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      <ol className="b3-steps" aria-label="Fases van een ronde">
        <li><i className="warn" />0–30 s: opstarten, startprijs ophalen en afstellen</li>
        <li><i className="ok" />daarna: kopen als het voordeel ≥ 8% is</li>
        <li><i className="warn" />laatste 20 s: geen nieuwe aankopen</li>
        <li><i />laatste 5 s: niets verkopen, wachten op de uitslag</li>
      </ol>
    </section>
  );
}

/** Klokje dat rondloopt over de ronde. */
function Clock({ k, tf, color }: { k: number; tf: number; color: string }) {
  const r = 17, C = 2 * Math.PI * r, W = tf * 60;
  const mark = (sec: number) => { const a = (sec / W) * 2 * Math.PI - Math.PI / 2; return { x: 22 + Math.cos(a) * 21, y: 22 + Math.sin(a) * 21 }; };
  const m1 = mark(30), m2 = mark(W - 20);
  return (
    <svg className="b3-clock" width="44" height="44" viewBox="0 0 44 44" aria-hidden>
      <circle cx="22" cy="22" r={r} className="b3-ring-bg" />
      <circle cx="22" cy="22" r={r} className="b3-clock-fg" stroke={color} strokeDasharray={`${C * k} ${C}`} transform="rotate(-90 22 22)" />
      <circle cx={m1.x} cy={m1.y} r="1.8" fill="#f5b83d" />
      <circle cx={m2.x} cy={m2.y} r="1.8" fill="#f5b83d" />
      <text x="22" y="26" className="b3-clock-t">{tf}m</text>
    </svg>
  );
}

function OpenPos({ r, now }: { r: B3Row; now: number }) {
  const end = r.t + (r.left_s ?? 0), left = Math.max(0, Math.round(end - now));
  const up = r.side === "Up";
  return (
    <span className={`b3-open ${up ? "up" : "dn"}`}>
      <i>{up ? "▲" : "▼"}</i>{up ? "Omhoog" : "Omlaag"} @ {ct(r.entry)} · {usd(r.cost)} · {left ? `nog ${left}s` : "uitslag komt"}
    </span>
  );
}

// ---------------------------------------------------------------- zo beslist hij

const PIPE = [
  { k: "Prijs", v: "midden van 6 beurzen, afgesteld op predict.fun" },
  { k: "Kans", v: "kans dat de eindprijs boven de start ligt" },
  { k: "−2%", v: "veiligheidsmarge eraf" },
  { k: "≥ 8%", v: "voordeel na prijs + kosten" },
  { k: "Koop", v: "na 150 ms, alleen als ≤ 1¢ duurder" },
  { k: "Uit", v: "+30% · boek betaalt meer · uitslag" },
];

function Pipeline() {
  return (
    <section className="cx-card b3-pipe cx-in" style={{ "--i": 2 } as CSSProperties}>
      <div className="cx-h2"><span>Zo beslist hij</span><b>Van prijs tot trade, elke 50 ms opnieuw</b></div>
      <ol>
        {PIPE.map((p, i) => (
          <li key={p.k} style={{ "--j": i } as CSSProperties}>
            <b>{p.k}</b><span>{p.v}</span>
            {i < PIPE.length - 1 ? <i className="b3-flow" aria-hidden><em /></i> : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

// ---------------------------------------------------------------- kerncijfers

function stats(b: B3, now: number) {
  const day0 = new Date(now); day0.setHours(0, 0, 0, 0);
  const t0 = day0.getTime() / 1000;
  let today = 0, todayN = 0, gain = 0, loss = 0, peak = b.start, dd = 0, streak = 0, best = 0, run = 0;
  for (const [t, bal, d] of b.curve) {
    const p = d ?? 0;
    if (t >= t0) { today += p; todayN++; }
    if (p > 0) { gain += p; run++; best = Math.max(best, run); } else { loss += -p; run = 0; }
    peak = Math.max(peak, bal); dd = Math.max(dd, peak - bal);
  }
  for (let i = b.curve.length - 1; i >= 0; i--) { if ((b.curve[i][2] ?? 0) > 0) streak++; else break; }
  return { today, todayN, pf: loss ? gain / loss : gain ? Infinity : 0, dd, streak, best };
}

export function Kpis({ b, now }: { b: B3; now: number }) {
  const s = stats(b, now);
  const wr = b.wins + b.losses ? (b.wins / (b.wins + b.losses)) * 100 : 0;
  const roi = b.staked ? (b.pnl / b.staked) * 100 : 0;
  const items: { k: string; v: number; f: (x: number) => string; sub: string; c?: string; bar?: number }[] = [
    { k: "Vandaag", v: s.today, f: (x) => usd(x, true), sub: `${s.todayN} trades sinds 00:00`, c: s.today >= 0 ? "pos" : "neg" },
    { k: "Trefkans", v: wr, f: (x) => `${x.toFixed(1)}%`, sub: `${b.wins} winst · ${b.losses} verlies`, bar: wr / 100 },
    { k: "Rendement op inzet", v: roi, f: (x) => `${x.toFixed(1)}%`, sub: `over ${usd(b.staked)} ingezet`, c: roi >= 0 ? "pos" : "neg" },
    { k: "Winstfactor", v: Number.isFinite(s.pf) ? s.pf : 99, f: (x) => `${x.toFixed(2)}×`, sub: "winst ÷ verlies", c: s.pf >= 1 ? "pos" : "neg" },
    { k: "Gemiddelde inzet", v: b.trades ? b.staked / b.trades : 0, f: (x) => usd(x), sub: "max $10 per trade" },
    { k: "Grootste daling", v: -s.dd, f: (x) => usd(x, true), sub: "van hoogste punt tot dal", c: s.dd ? "neg" : "" },
    { k: "Winstreeks", v: s.streak, f: (x) => `${Math.round(x)}×`, sub: `langste ooit: ${s.best}×` },
    { k: "Kosten", v: b.fees, f: (x) => usd(x), sub: "instapkosten predict.fun" },
  ];
  return (
    <section id="b3-cijfers" className="cx-kpis cx-in" style={{ "--i": 3 } as CSSProperties}>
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

// ---------------------------------------------------------------- inzichten

export function Insights({ b, now }: { b: B3; now: number }) {
  const markets = Object.entries(b.by_asset).map(([k, v]) => ({ k, a: k.split(" ")[0], tf: k.split(" ")[1] ?? "", ...v }))
    .sort((x, y) => y.pnl - x.pnl);
  const maxM = Math.max(0.01, ...markets.map((m) => Math.abs(m.pnl)));
  const hours = useMemo(() => {
    const h = Array.from({ length: 24 }, () => ({ pnl: 0, n: 0 }));
    for (const [t, , d] of b.curve) { const k = new Date(t * 1000).getHours(); h[k].pnl += d ?? 0; h[k].n++; }
    return h;
  }, [b.curve]);
  const maxH = Math.max(0.01, ...hours.map((x) => Math.abs(x.pnl)));
  const bestHour = hours.reduce((bi, x, i) => (x.pnl > hours[bi].pnl ? i : bi), 0);
  const days = useMemo(() => {
    const out: { d: number; pnl: number; n: number }[] = [];
    const base = new Date(now); base.setHours(0, 0, 0, 0);
    for (let i = 6; i >= 0; i--) out.push({ d: base.getTime() - i * 86400_000, pnl: 0, n: 0 });
    for (const [t, , d] of b.curve) {
      const x = new Date(t * 1000); x.setHours(0, 0, 0, 0);
      const o = out.find((y) => y.d === x.getTime());
      if (o) { o.pnl += d ?? 0; o.n++; }
    }
    return out;
  }, [b.curve, now]);
  const maxD = Math.max(0.01, ...days.map((x) => Math.abs(x.pnl)));
  const sorted = [...b.curve].sort((x, y) => (y[2] ?? 0) - (x[2] ?? 0));
  const top = sorted.slice(0, 5), worst = sorted.slice(-3).reverse().filter((x) => (x[2] ?? 0) < 0);
  const fmtT = (t: number) => new Date(t * 1000).toLocaleString("nl-NL", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <section id="b3-inzichten" className="cx-ins b3-ins cx-in" style={{ "--i": 4 } as CSSProperties}>
      <div className="cx-card b3-markets">
        <div className="cx-h2"><span>Per markt</span><b>Waar komt de winst vandaan</b></div>
        {markets.map((m, i) => (
          <div key={m.k} className="b3-mrow" style={{ "--c": COINS[m.a]?.c ?? "#7aa2ff", "--j": i } as CSSProperties}>
            <b>{m.a}<em>{m.tf}</em></b>
            <div className="b3-mbar">
              <i className={m.pnl >= 0 ? "pos" : "neg"} style={{ width: `${(Math.abs(m.pnl) / maxM) * 100}%` }} />
            </div>
            <span className={m.pnl >= 0 ? "pos" : "neg"}><Count v={m.pnl} fmt={(x) => usd(x, true)} /></span>
            <small>{m.n} trades · gem. {usd(m.n ? m.pnl / m.n : 0, true)}</small>
          </div>
        ))}
      </div>

      <div className="cx-card b3-reasons">
        <div className="cx-h2"><span>Hoe trades eindigen</span><b>Uitstapredenen</b></div>
        <Donut reasons={b.reasons} total={b.trades} />
      </div>

      <div className="cx-card cx-hours b3-hours">
        <div className="cx-h2"><span>Uren van de dag</span><b>Beste uur: {String(bestHour).padStart(2, "0")}:00 – {String((bestHour + 1) % 24).padStart(2, "0")}:00</b><em>winst per uur van afsluiten (jouw tijd)</em></div>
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

      <div className="cx-card cx-days b3-days">
        <div className="cx-h2"><span>Per dag</span><b>Laatste 7 dagen</b></div>
        <div className="cx-bars b3-bars">
          {days.map((x) => (
            <div key={x.d} className="cx-bar" title={`${new Date(x.d).toLocaleDateString("nl-NL", { weekday: "long", day: "numeric", month: "short" })} · ${x.n} trades · ${usd(x.pnl, true)}`}>
              <b className={x.pnl >= 0 ? "pos" : "neg"}>{x.n ? usd(x.pnl, true) : ""}</b>
              <i className={x.pnl >= 0 ? "pos" : "neg"} style={{ height: `${Math.max(x.n ? 4 : 0, (Math.abs(x.pnl) / maxD) * 100)}%` }} />
              <span>{new Date(x.d).toLocaleDateString("nl-NL", { weekday: "short" })}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="cx-card cx-best b3-best">
        <div className="cx-h2"><span>Toppers</span><b>Grootste winsten</b></div>
        <ol>{top.map(([t, , d, l], i) => <li key={i}><i style={{ color: COINS[(l ?? "").split(" ")[0]]?.c }}>{l}</i><span>{fmtT(t)}</span><b className="pos">{usd(d ?? 0, true)}</b></li>)}</ol>
        {worst.length ? <><div className="cx-h3">Grootste verliezen</div><ol>{worst.map(([t, , d, l], i) => <li key={i}><i style={{ color: COINS[(l ?? "").split(" ")[0]]?.c }}>{l}</i><span>{fmtT(t)}</span><b className="neg">{usd(d ?? 0, true)}</b></li>)}</ol></> : null}
      </div>
    </section>
  );
}

function Donut({ reasons, total }: { reasons: Record<string, number>; total: number }) {
  const [on, setOn] = useState<string | null>(null);
  const r = 42, C = 2 * Math.PI * r;
  const keys = [...ORDER.filter((k) => reasons[k]), ...Object.keys(reasons).filter((k) => !ORDER.includes(k))];
  let acc = 0;
  const segs = keys.map((k) => {
    const n = reasons[k] ?? 0, len = total ? (n / total) * C : 0, off = acc;
    acc += len;
    return { k, n, len, off, ...(REASON[k] ?? { l: k, c: "#8a97ab", win: false }) };
  });
  const wins = segs.filter((s) => s.win).reduce((a, s) => a + s.n, 0);
  const cur = segs.find((s) => s.k === on);
  return (
    <div className="b3-donut">
      <svg viewBox="0 0 120 120" role="img" aria-label="Verdeling van uitstapredenen">
        <circle cx="60" cy="60" r={r} className="b3-ring-bg" />
        {segs.map((s, i) => (
          <circle key={s.k} cx="60" cy="60" r={r} fill="none" stroke={s.c} strokeWidth={on === s.k ? 15 : 11}
            strokeDasharray={`${Math.max(0, s.len - 1.2)} ${C}`} strokeDashoffset={-s.off} transform="rotate(-90 60 60)"
            className="b3-seg" style={{ "--j": i } as CSSProperties} onMouseEnter={() => setOn(s.k)} onMouseLeave={() => setOn(null)} />
        ))}
        <text x="60" y="58" className="b3-donut-v">{cur ? cur.n : total}</text>
        <text x="60" y="73" className="b3-donut-l">{cur ? `${total ? Math.round((cur.n / total) * 100) : 0}% van alle` : `${total ? Math.round((wins / total) * 100) : 0}% in de plus`}</text>
      </svg>
      <ul>
        {segs.map((s) => (
          <li key={s.k} className={on === s.k ? "on" : ""} onMouseEnter={() => setOn(s.k)} onMouseLeave={() => setOn(null)}>
            <i style={{ background: s.c }} /><span>{s.l}</span><b>{s.n}</b>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------- trades

export function Feed({ b }: { b: B3 }) {
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const key = (r: B3Row) => r.id ?? `${r.t}-${r.asset}-${r.tf}`;
  useEffect(() => {
    const ids = b.recent.map(key);
    if (seen.current) {
      const nw = new Set(ids.filter((x) => !seen.current!.has(x)));
      if (nw.size) { setFresh(nw); const t = setTimeout(() => setFresh(new Set()), 4500); seen.current = new Set(ids); return () => clearTimeout(t); }
    }
    seen.current = new Set(ids);
  }, [b.recent]);
  return (
    <section id="b3-trades" className="cx-feed b3-feed cx-in" style={{ "--i": 5 } as CSSProperties}>
      <div className="cx-h2"><span>Trade-feed</span><b>Laatste {b.recent.length} afgeronde trades</b><em>ververst elke 10 seconden · nieuwe trades lichten op</em></div>
      <ul>
        {b.recent.map((r) => {
          const C = COINS[r.asset] ?? { n: r.asset, c: "#7aa2ff", g: "•" };
          const p = r.pnl ?? 0, R = REASON[r.reason ?? ""];
          const up = r.side === "Up";
          const lo = Math.min(r.entry, r.exit ?? r.entry), hi = Math.max(r.entry, r.exit ?? r.entry);
          return (
            <li key={key(r)} className={fresh.has(key(r)) ? "new" : ""} style={{ "--c": C.c } as CSSProperties}>
              <i>{C.g}</i>
              <b>{C.n}<em className="cx-f-tf">{r.tf}</em></b>
              <span className="cx-f-t">{new Date(r.t * 1000).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })} · <span className={up ? "pos" : "neg"}>{up ? "▲ omhoog" : "▼ omlaag"}</span></span>
              <span className="b3-move" title={`gekocht ${ct(r.entry)}, uit ${ct(r.exit)}`}>
                <span className="b3-move-l">{ct(r.entry)}</span>
                <span className="b3-track"><i className={p >= 0 ? "pos" : "neg"} style={{ left: `${lo * 100}%`, width: `${Math.max(1.5, (hi - lo) * 100)}%` }} /><em style={{ left: `${r.entry * 100}%` }} /></span>
                <span className="b3-move-r">{ct(r.exit)}</span>
              </span>
              <span className="cx-chip" style={{ color: R?.c, borderColor: R ? `${R.c}66` : undefined }}>{R?.l ?? r.reason}</span>
              <b className={`cx-f-v ${p >= 0 ? "pos" : "neg"}`}>{usd(p, true)}</b>
            </li>
          );
        })}
        {!b.recent.length ? <li className="cx-muted">Nog geen trades.</li> : null}
      </ul>
    </section>
  );
}
