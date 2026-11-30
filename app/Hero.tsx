"use client";
// Bovenste blok van elk strategievenster: saldo groot, en de resultaatlijn (cumulatieve winst/verlies) waar je met de muis
// (of je vinger) overheen gaat om per moment het bedrag te zien.
import { useLayoutEffect, useMemo, useRef, useState } from "react";

export type PnlPoint = { t: number; v: number; d?: number; label?: string }; // v = cumulatief, d = deze trade
export type Fact = { l: string; v: string; c?: string };

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (t: number) => new Date(t).toLocaleString("nl-NL", { weekday: "short", hour: "2-digit", minute: "2-digit" });

function PnlChart({ pts, accent }: { pts: PnlPoint[]; accent: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(220, Math.round(e.contentRect.width))));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  const H = w < 500 ? 150 : 190, P = { l: 8, r: 8, t: 14, b: 18 };
  const data = useMemo(() => (pts.length ? [{ t: pts[0].t - 1, v: 0 }, ...pts] : []), [pts]);
  if (data.length < 2) return <div ref={ref} className="hp-empty">Zodra de eerste trade is afgewikkeld, verschijnt hier het resultaat over tijd.</div>;
  const vals = data.map((p) => p.v), lo = Math.min(0, ...vals), hi = Math.max(0, ...vals), pad = (hi - lo) * 0.12 || 1;
  const x = (i: number) => P.l + (i / (data.length - 1)) * (w - P.l - P.r);
  const y = (v: number) => P.t + (1 - (v - (lo - pad)) / (hi + pad - (lo - pad))) * (H - P.t - P.b);
  const line = data.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(" ");
  const last = data[data.length - 1].v, col = last >= 0 ? "#3ddc97" : "#ff6b6b";
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left - P.l) / (w - P.l - P.r)) * (data.length - 1));
    setHover(Math.max(1, Math.min(data.length - 1, i)));
  };
  const h = hover !== null ? data[hover] as PnlPoint : null;
  const hx = hover !== null ? x(hover) : 0;
  return (
    <div ref={ref} className="hp">
      <svg width={w} height={H} viewBox={`0 0 ${w} ${H}`} onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)} style={{ touchAction: "pan-y" }} role="img" aria-label="Resultaat over tijd">
        <defs>
          <linearGradient id="hp-up" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#3ddc97" stopOpacity=".28" /><stop offset="1" stopColor="#3ddc97" stopOpacity="0" /></linearGradient>
          <linearGradient id="hp-dn" x1="0" x2="0" y1="1" y2="0"><stop offset="0" stopColor="#ff6b6b" stopOpacity=".28" /><stop offset="1" stopColor="#ff6b6b" stopOpacity="0" /></linearGradient>
          <clipPath id="hp-above"><rect x="0" y="0" width={w} height={y(0)} /></clipPath>
          <clipPath id="hp-below"><rect x="0" y={y(0)} width={w} height={H} /></clipPath>
        </defs>
        <line x1={P.l} x2={w - P.r} y1={y(0)} y2={y(0)} className="hp-zero" />
        <text x={w - P.r} y={y(0) - 4} textAnchor="end" className="hp-zl">$0</text>
        <path d={`${line} L${x(data.length - 1)},${y(0)} L${x(0)},${y(0)} Z`} fill="url(#hp-up)" clipPath="url(#hp-above)" />
        <path d={`${line} L${x(data.length - 1)},${y(0)} L${x(0)},${y(0)} Z`} fill="url(#hp-dn)" clipPath="url(#hp-below)" />
        <path d={line} fill="none" stroke="#3ddc97" strokeWidth="2" clipPath="url(#hp-above)" strokeLinejoin="round" />
        <path d={line} fill="none" stroke="#ff6b6b" strokeWidth="2" clipPath="url(#hp-below)" strokeLinejoin="round" />
        <circle cx={x(data.length - 1)} cy={y(last)} r="4" fill={col} stroke="#0d1117" strokeWidth="2" />
        {h ? (<g>
          <line x1={hx} x2={hx} y1={P.t - 6} y2={H - P.b} className="hp-cross" />
          <circle cx={hx} cy={y(h.v)} r="5" fill={h.v >= 0 ? "#3ddc97" : "#ff6b6b"} stroke="#0d1117" strokeWidth="2" />
        </g>) : null}
        <rect x="0" y="0" width={w} height={H} fill="transparent" />
      </svg>
      {h ? (
        <div className="hp-tip" style={{ left: Math.min(Math.max(hx, 90), w - 90) }}>
          <b className={h.v >= 0 ? "pos" : "neg"}>{usd(h.v, true)}</b>
          <span>{when(h.t)}{h.d !== undefined ? <> · deze trade <em className={h.d >= 0 ? "pos" : "neg"}>{usd(h.d, true)}</em></> : null}</span>
          {h.label ? <span className="hp-tl">{h.label}</span> : null}
        </div>
      ) : null}
      <div className="hp-foot"><span style={{ color: accent }}>●</span> {data.length - 1} afgewikkelde trades · beweeg over de lijn voor het bedrag</div>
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
      <div className="hero-r"><PnlChart pts={pts} accent={accent} /></div>
    </section>
  );
}
