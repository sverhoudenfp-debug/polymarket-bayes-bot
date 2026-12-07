"use client";
// Bovenste blok van elk strategievenster: saldo groot, en het saldo over tijd (1 uur / 24 uur / 7 dagen / alles) waar je met
// de muis (of je vinger) overheen gaat om per moment het bedrag te zien.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

export type PnlPoint = { t: number; v: number; d?: number; label?: string }; // v = cumulatief, d = deze trade
export type Fact = { l: string; v: string; c?: string };

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (t: number) => new Date(t).toLocaleString("nl-NL", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

type Range = "1h" | "24h" | "7d" | "all";
const RANGES: { k: Range; l: string; ms: number }[] = [
  { k: "1h", l: "1 uur", ms: 3600_000 }, { k: "24h", l: "24 uur", ms: 86400_000 }, { k: "7d", l: "7 dagen", ms: 7 * 86400_000 }, { k: "all", l: "Alles", ms: Infinity },
];
const tickFmt = (t: number, span: number) => span <= 2 * 86400_000
  ? new Date(t).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })
  : new Date(t).toLocaleDateString("nl-NL", { weekday: "short", day: "numeric", month: "short" });

/**
 * Saldo over tijd. Elke afgewikkelde trade verandert het saldo (trap: vlak tot de volgende trade).
 * Het saldo op elk moment = startbedrag + alle afgewikkelde winst/verlies tot dat moment — ook trades vóór de gekozen periode
 * tellen mee, zodat het bedrag aan het begin van de periode exact klopt.
 */
export function PnlChart({ pts, accent, start }: { pts: PnlPoint[]; accent: string; start: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  const [range, setRange] = useState<Range>("24h");
  const [now, setNow] = useState(0);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(220, Math.round(e.contentRect.width))));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const H = w < 500 ? 190 : 250, P = { l: 8, r: w < 500 ? 52 : 62, t: 16, b: 24 };
  const view = useMemo(() => {
    const sorted = [...pts].sort((a, b) => a.t - b.t);
    const tNow = Math.max(now || 0, sorted.length ? sorted[sorted.length - 1].t : 0);
    const R = RANGES.find((r) => r.k === range)!;
    const first = sorted.length ? sorted[0].t : tNow;
    const t0 = R.ms === Infinity ? Math.min(first - 60_000, tNow - 3600_000) : tNow - R.ms;
    let base = 0;
    for (const p of sorted) if (p.t < t0) base = p.v; else break;
    const inside = sorted.filter((p) => p.t >= t0 && p.t <= tNow);
    const last = inside.length ? inside[inside.length - 1].v : base;
    // saldo-punten: begin van de periode, elke trade, en nu
    const data: (PnlPoint & { b: number; trade?: boolean })[] = [
      { t: t0, v: base, b: start + base },
      ...inside.map((p) => ({ ...p, b: start + p.v, trade: true })),
      { t: tNow, v: last, b: start + last },
    ];
    return { data, t0, tNow, base, last, n: inside.length };
  }, [pts, range, now, start]);
  const { data, t0, tNow, base, last, n } = view;
  const span = Math.max(1, tNow - t0);
  const vals = data.map((p) => p.b), lo0 = Math.min(...vals, start + base), hi0 = Math.max(...vals, start + base);
  const pad = (hi0 - lo0) * 0.15 || Math.max(1, Math.abs(start + base) * 0.01);
  const lo = lo0 - pad, hi = hi0 + pad;
  const x = (t: number) => P.l + ((t - t0) / span) * (w - P.l - P.r);
  const y = (b: number) => P.t + (1 - (b - lo) / (hi - lo)) * (H - P.t - P.b);
  // trap: het saldo blijft gelijk tot de volgende afgewikkelde trade
  const line = data.map((p, i) => i ? `H${x(p.t).toFixed(1)} V${y(p.b).toFixed(1)}` : `M${x(p.t).toFixed(1)},${y(p.b).toFixed(1)}`).join(" ");
  const ref0 = y(start + base), up = last >= base;
  const chg = last - base, chgPct = start + base ? (chg / (start + base)) * 100 : 0;
  const trades = data.filter((p) => p.trade);
  // muis/vinger overal op de lijn: het saldo op precies dat moment (de laatste afgewikkelde trade ervoor telt)
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect(), px = Math.max(P.l, Math.min(w - P.r, e.clientX - r.left));
    setHover(t0 + ((px - P.l) / (w - P.l - P.r)) * span);
  };
  const h = (() => {
    if (hover === null) return null;
    let cur = data[0];
    for (const p of data) { if (p.t <= hover) cur = p; else break; }
    // een trade binnen ±8 pixels? dan laten we die trade ook zien
    const tol = (8 / (w - P.l - P.r)) * span;
    let near: (typeof trades)[number] | null = null, nd = Infinity;
    for (const p of trades) { const d = Math.abs(p.t - hover); if (d <= tol && d < nd) { nd = d; near = p; } }
    return near ? { t: near.t, b: near.b, d: near.d, label: near.label, snap: true } : { t: hover, b: cur.b, d: undefined as number | undefined, label: undefined as string | undefined, snap: false };
  })();
  const hx = h ? x(h.t) : 0;
  const ticks = [0, 1 / 3, 2 / 3, 1].map((f) => t0 + f * span);
  // nette stappen voor de bedragen rechts
  const rawStep = (hi - lo) / 4, mag = 10 ** Math.floor(Math.log10(rawStep || 1)), fr = rawStep / mag;
  const gStep = (fr <= 1 ? 1 : fr <= 2 ? 2 : fr <= 2.5 ? 2.5 : fr <= 5 ? 5 : 10) * mag;
  const grid: number[] = [];
  for (let g = Math.ceil(lo / gStep) * gStep; g <= hi; g += gStep) grid.push(g);
  const dots = trades.length <= 160 ? trades : [];
  const gfmt = (v: number) => `$${v.toLocaleString("en-US", { maximumFractionDigits: gStep < 1 ? 2 : 0, minimumFractionDigits: gStep < 1 ? 2 : 0 })}`;
  return (
    <div ref={ref} className="hp">
      <div className="hp-head">
        <div className="hp-range" role="tablist" aria-label="Periode">
          {RANGES.map((r) => <button key={r.k} role="tab" aria-selected={range === r.k} className={range === r.k ? "on" : ""} onClick={() => { setRange(r.k); setHover(null); }}>{r.l}</button>)}
        </div>
        <div className="hp-chg">
          <b className={chg > 0 ? "pos" : chg < 0 ? "neg" : ""}>{usd(chg, true)}</b>
          <span>{chgPct >= 0 ? "+" : ""}{chgPct.toFixed(2)}% · {range === "all" ? "sinds de start" : `afgelopen ${RANGES.find((r) => r.k === range)!.l}`}</span>
        </div>
      </div>
      <svg width={w} height={H} viewBox={`0 0 ${w} ${H}`} onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)} style={{ touchAction: "pan-y" }} role="img" aria-label="Saldo over tijd">
        <defs>
          <linearGradient id={`${uid}u`} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#3ddc97" stopOpacity=".34" /><stop offset="1" stopColor="#3ddc97" stopOpacity="0" /></linearGradient>
          <linearGradient id={`${uid}d`} x1="0" x2="0" y1="1" y2="0"><stop offset="0" stopColor="#ff6b6b" stopOpacity=".3" /><stop offset="1" stopColor="#ff6b6b" stopOpacity="0" /></linearGradient>
          <clipPath id={`${uid}a`}><rect x="0" y="0" width={w} height={ref0} /></clipPath>
          <clipPath id={`${uid}b`}><rect x="0" y={ref0} width={w} height={H} /></clipPath>
          <filter id={`${uid}g`} x="-5%" y="-20%" width="110%" height="140%"><feGaussianBlur stdDeviation="4" /></filter>
        </defs>
        {grid.map((g) => (
          <g key={g}>
            <line x1={P.l} x2={w - P.r} y1={y(g)} y2={y(g)} className="hp-grid" />
            <text x={w - P.r + 8} y={y(g) + 4} className="hp-yl">{gfmt(g)}</text>
          </g>
        ))}
        <line x1={P.l} x2={w - P.r} y1={ref0} y2={ref0} className="hp-zero" />
        <text x={P.l + 2} y={ref0 - 5} className="hp-zl">{range === "all" ? `start ${usd(start + base)}` : `begin periode ${usd(start + base)}`}</text>
        <g key={range} className="hp-anim">
          <path d={`${line} L${x(tNow)},${ref0} L${x(t0)},${ref0} Z`} fill={`url(#${uid}u)`} clipPath={`url(#${uid}a)`} className="hp-area" />
          <path d={`${line} L${x(tNow)},${ref0} L${x(t0)},${ref0} Z`} fill={`url(#${uid}d)`} clipPath={`url(#${uid}b)`} className="hp-area" />
          <path d={line} fill="none" stroke="#3ddc97" strokeWidth="5" opacity=".45" filter={`url(#${uid}g)`} clipPath={`url(#${uid}a)`} />
          <path d={line} fill="none" stroke="#ff6b6b" strokeWidth="5" opacity=".45" filter={`url(#${uid}g)`} clipPath={`url(#${uid}b)`} />
          <path d={line} fill="none" stroke="#3ddc97" strokeWidth="2.2" clipPath={`url(#${uid}a)`} strokeLinejoin="round" pathLength={1} className="hp-line" />
          <path d={line} fill="none" stroke="#ff6b6b" strokeWidth="2.2" clipPath={`url(#${uid}b)`} strokeLinejoin="round" pathLength={1} className="hp-line" />
          {dots.map((p, i) => <circle key={i} cx={x(p.t)} cy={y(p.b)} r="2.2" className={`hp-dot ${(p.d ?? 0) >= 0 ? "pos" : "neg"}`} />)}
        </g>
        <circle cx={x(tNow)} cy={y(start + last)} r="9" fill={up ? "#3ddc97" : "#ff6b6b"} className="hp-pulse" />
        <circle cx={x(tNow)} cy={y(start + last)} r="4.5" fill={up ? "#3ddc97" : "#ff6b6b"} stroke="#05070d" strokeWidth="2" />
        <g transform={`translate(${w - P.r + 4},${y(start + last)})`}>
          <rect x="0" y="-10" width={P.r - 6} height="20" rx="6" fill={up ? "#3ddc97" : "#ff6b6b"} />
          <text x="6" y="4" className="hp-now">{gfmt(start + last).replace(/\.\d+$/, "")}</text>
        </g>
        {ticks.map((t, i) => <text key={i} x={x(t)} y={H - 6} textAnchor={i === 0 ? "start" : i === 3 ? "end" : "middle"} className="hp-zl">{i === 3 ? "nu" : tickFmt(t, span)}</text>)}
        {h ? (<g>
          <line x1={hx} x2={hx} y1={P.t - 6} y2={H - P.b} className="hp-cross" />
          <line x1={P.l} x2={w - P.r} y1={y(h.b)} y2={y(h.b)} className="hp-cross" />
          <circle cx={hx} cy={y(h.b)} r="10" fill={h.b >= start + base ? "#3ddc97" : "#ff6b6b"} opacity=".25" />
          <circle cx={hx} cy={y(h.b)} r="5" fill={h.b >= start + base ? "#3ddc97" : "#ff6b6b"} stroke="#05070d" strokeWidth="2" />
        </g>) : null}
        <rect x="0" y="0" width={w} height={H} fill="transparent" />
      </svg>
      {h ? (
        <div className="hp-tip" style={{ left: Math.min(Math.max(hx, 100), w - 100) }}>
          <b>{usd(h.b)}</b>
          <span>{when(h.t)}{h.d !== undefined ? <> · deze trade <em className={h.d >= 0 ? "pos" : "neg"}>{usd(h.d, true)}</em></> : <> · <em className={h.b - (start + base) >= 0 ? "pos" : "neg"}>{usd(h.b - (start + base), true)}</em> t.o.v. begin</>}</span>
          {h.label ? <span className="hp-tl">{h.label}</span> : null}
        </div>
      ) : null}
      <div className="hp-foot"><span style={{ color: accent }}>●</span> {n} afgewikkelde {n === 1 ? "trade" : "trades"} in deze periode · beweeg ergens over de grafiek voor het saldo op dat moment</div>
    </div>
  );
}

export default function Hero({ name, accent, balance, start, pnl, facts, pts }: { name: string; accent: string; balance: number; start: number; pnl: number; facts: Fact[]; pts: PnlPoint[] }) {
  const pct = start ? (pnl / start) * 100 : 0;
  return (
    <section className="hero" style={{ ["--acc" as string]: accent }}>
      <div className="hero-l">
        <div className="hero-name">{name}</div>
        <div className="hero-bal">{usd(balance)}</div>
        <div className={`hero-pnl ${pnl > 0 ? "pos" : pnl < 0 ? "neg" : ""}`}>{usd(pnl, true)} <span>({pct >= 0 ? "+" : ""}{pct.toFixed(2)}%) sinds start {usd(start)}</span></div>
        <dl className="hero-facts">{facts.map((f) => (<div key={f.l}><dt>{f.l}</dt><dd className={f.c ?? ""}>{f.v}</dd></div>))}</dl>
      </div>
      <div className="hero-r"><PnlChart pts={pts} accent={accent} start={start} /></div>
    </section>
  );
}
