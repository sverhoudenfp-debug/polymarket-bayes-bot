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

/** Vloeiende lijn door de punten die nooit voorbij een punt doorschiet (monotone kubische interpolatie). */
function smoothPath(p: { x: number; y: number }[]) {
  const n = p.length;
  if (!n) return "";
  if (n === 1) return `M${p[0].x},${p[0].y}`;
  const f = (v: number) => v.toFixed(1);
  if (n === 2) return `M${f(p[0].x)},${f(p[0].y)}L${f(p[1].x)},${f(p[1].y)}`;
  const dx: number[] = [], m: number[] = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = p[i + 1].x - p[i].x; m[i] = dx[i] ? (p[i + 1].y - p[i].y) / dx[i] : 0; }
  const t: number[] = [m[0]];
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) t[i] = 0;
    else { const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1]; t[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]); }
  }
  t[n - 1] = m[n - 2];
  let d = `M${f(p[0].x)},${f(p[0].y)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${f(p[i].x + h)},${f(p[i].y + t[i] * h)} ${f(p[i + 1].x - h)},${f(p[i + 1].y - t[i + 1] * h)} ${f(p[i + 1].x)},${f(p[i + 1].y)}`;
  }
  return d;
}

/** Getal dat soepel naar de nieuwe waarde telt. */
function Roll({ v, fmt, ms = 900 }: { v: number; fmt: (x: number) => string; ms?: number }) {
  const [shown, setShown] = useState(v);
  const from = useRef(v);
  useEffect(() => {
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) { setShown(v); from.current = v; return; }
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

/**
 * Saldo over tijd. Elke afgewikkelde trade verandert het saldo; de lijn loopt vloeiend van trade naar trade.
 * Het saldo op elk moment = startbedrag + alle afgewikkelde winst/verlies tot dat moment — ook trades vóór de gekozen periode
 * tellen mee, zodat het bedrag aan het begin van de periode exact klopt. Met de muis spring je naar de dichtstbijzijnde trade.
 */
export function PnlChart({ pts, accent, start }: { pts: PnlPoint[]; accent: string; start: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  const [range, setRange] = useState<Range>("24h");
  const [pill, setPill] = useState<{ l: number; w: number } | null>(null);
  const [now, setNow] = useState(0);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(220, Math.round(e.contentRect.width))));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const b = tabs.current?.querySelector<HTMLButtonElement>("button.on");
    if (b) setPill({ l: b.offsetLeft, w: b.offsetWidth });
  }, [range, w]);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const H = w < 500 ? 210 : 280, P = { l: 6, r: w < 500 ? 56 : 66, t: 18, b: 26 };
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
    const data: (PnlPoint & { b: number; trade?: boolean })[] = [
      { t: t0, v: base, b: start + base },
      ...inside.map((p) => ({ ...p, b: start + p.v, trade: true })),
      { t: tNow, v: last, b: start + last },
    ];
    let best = -Infinity, hi = -Infinity, lo = Infinity;
    for (const p of data) { hi = Math.max(hi, p.b); lo = Math.min(lo, p.b); if (p.trade && (p.d ?? 0) > best) best = p.d ?? 0; }
    return { data, t0, tNow, base, last, n: inside.length, best: Number.isFinite(best) ? best : 0, hi, lo };
  }, [pts, range, now, start]);
  const { data, t0, tNow, base, last, n } = view;
  const span = Math.max(1, tNow - t0);
  const lo0 = Math.min(view.lo, start + base), hi0 = Math.max(view.hi, start + base);
  const pad = (hi0 - lo0) * 0.16 || Math.max(1, Math.abs(start + base) * 0.01);
  const lo = lo0 - pad, hi = hi0 + pad;
  const iw = w - P.l - P.r;
  const x = (t: number) => P.l + ((t - t0) / span) * iw;
  const y = (b: number) => P.t + (1 - (b - lo) / (hi - lo)) * (H - P.t - P.b);
  // scherm-punten: per pixelkolom alleen de laagste, hoogste en laatste waarde (houdt pieken en dalen, ook bij duizenden trades)
  const screen = useMemo(() => {
    const out: { x: number; y: number; i: number }[] = [];
    let col = -1, grp: { x: number; y: number; i: number }[] = [];
    const flush = () => {
      if (!grp.length) return;
      if (grp.length <= 3) { out.push(...grp); return; }
      const mn = grp.reduce((a, b) => (b.y > a.y ? b : a)), mx = grp.reduce((a, b) => (b.y < a.y ? b : a)), ls = grp[grp.length - 1];
      const keep = [...new Set([mn, mx, ls])].sort((a, b) => a.i - b.i);
      out.push(...keep);
    };
    data.forEach((p, i) => {
      const px = x(p.t), c = Math.round(px / 2);
      if (c !== col) { flush(); grp = []; col = c; }
      grp.push({ x: px, y: y(p.b), i });
    });
    flush();
    // gelijke x-waarden licht uit elkaar, zodat de vloeiende lijn niet knikt
    for (let k = 1; k < out.length; k++) if (out[k].x <= out[k - 1].x) out[k].x = out[k - 1].x + 0.01;
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, w, H, lo, hi, t0, span]);
  const line = smoothPath(screen);
  const ref0 = y(start + base), up = last >= base;
  const chg = last - base, chgPct = start + base ? (chg / (start + base)) * 100 : 0;
  const area = `${line} L${x(tNow).toFixed(1)},${ref0.toFixed(1)} L${x(t0).toFixed(1)},${ref0.toFixed(1)} Z`;
  const trades = data.map((p, i) => ({ ...p, i })).filter((p) => p.trade);
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect(), px = Math.max(P.l, Math.min(w - P.r, e.clientX - r.left));
    setHover(t0 + ((px - P.l) / iw) * span);
  };
  // muis/vinger: spring naar de dichtstbijzijnde trade (die ligt altijd precies op de lijn)
  const h = (() => {
    if (hover === null) return null;
    let near = data[0], nd = Infinity;
    for (const p of data) { const d = Math.abs(p.t - hover); if (d < nd) { nd = d; near = p; } }
    return near;
  })();
  const hx = h ? x(h.t) : 0, hy = h ? y(h.b) : 0;
  const ticks = [0, 1 / 3, 2 / 3, 1].map((f) => t0 + f * span);
  const rawStep = (hi - lo) / 4, mag = 10 ** Math.floor(Math.log10(rawStep || 1)), fr = rawStep / mag;
  const gStep = (fr <= 1 ? 1 : fr <= 2 ? 2 : fr <= 2.5 ? 2.5 : fr <= 5 ? 5 : 10) * mag;
  const grid: number[] = [];
  for (let g = Math.ceil(lo / gStep) * gStep; g <= hi; g += gStep) grid.push(g);
  const dots = trades.length <= 120 ? trades : [];
  const gfmt = (v: number) => `$${v.toLocaleString("en-US", { maximumFractionDigits: gStep < 1 ? 2 : 0, minimumFractionDigits: gStep < 1 ? 2 : 0 })}`;
  const tagY = Math.max(P.t, Math.min(H - P.b, y(start + last)));
  const col = up ? "#3ddc97" : "#ff6b6b";
  return (
    <div ref={ref} className="hp hp2" style={{ ["--hp-acc" as string]: accent }}>
      <div className="hp-head">
        <div ref={tabs} className="hp-range" role="tablist" aria-label="Periode">
          {pill ? <i className="hp-pill" style={{ transform: `translateX(${pill.l - 3}px)`, width: pill.w }} aria-hidden /> : null}
          {RANGES.map((r) => <button key={r.k} role="tab" aria-selected={range === r.k} className={range === r.k ? "on" : ""} onClick={() => { setRange(r.k); setHover(null); }}>{r.l}</button>)}
        </div>
        <div className="hp-chg">
          <b className={chg > 0 ? "pos" : chg < 0 ? "neg" : ""}><Roll v={chg} fmt={(v) => usd(v, true)} /></b>
          <span>{chgPct >= 0 ? "+" : ""}{chgPct.toFixed(2)}% · {range === "all" ? "sinds de start" : `afgelopen ${RANGES.find((r) => r.k === range)!.l}`}</span>
        </div>
      </div>
      <svg width={w} height={H} viewBox={`0 0 ${w} ${H}`} onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)} style={{ touchAction: "pan-y" }} role="img" aria-label="Saldo over tijd">
        <defs>
          <linearGradient id={`${uid}su`} x1="0" x2="1" y1="0" y2="0"><stop offset="0" stopColor="#2fd49a" /><stop offset=".65" stopColor="#3ddc97" /><stop offset="1" stopColor="#43e5ff" /></linearGradient>
          <linearGradient id={`${uid}sd`} x1="0" x2="1" y1="0" y2="0"><stop offset="0" stopColor="#ff9a5a" /><stop offset="1" stopColor="#ff5f7a" /></linearGradient>
          <linearGradient id={`${uid}u`} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#3ddc97" stopOpacity=".38" /><stop offset=".55" stopColor="#3ddc97" stopOpacity=".08" /><stop offset="1" stopColor="#3ddc97" stopOpacity="0" /></linearGradient>
          <linearGradient id={`${uid}d`} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#ff6b6b" stopOpacity="0" /><stop offset="1" stopColor="#ff6b6b" stopOpacity=".32" /></linearGradient>
          <linearGradient id={`${uid}sh`} x1="0" x2="1" y1="0" y2="0"><stop offset="0" stopColor="#fff" stopOpacity="0" /><stop offset=".5" stopColor="#fff" stopOpacity=".16" /><stop offset="1" stopColor="#fff" stopOpacity="0" /></linearGradient>
          <linearGradient id={`${uid}bm`} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={col} stopOpacity="0" /><stop offset=".5" stopColor={col} stopOpacity=".55" /><stop offset="1" stopColor={col} stopOpacity="0" /></linearGradient>
          <clipPath id={`${uid}a`}><rect x="0" y="0" width={w} height={Math.max(0, ref0)} /></clipPath>
          <clipPath id={`${uid}b`}><rect x="0" y={ref0} width={w} height={Math.max(0, H - ref0)} /></clipPath>
          <clipPath id={`${uid}ar`}><path d={area} /></clipPath>
          <filter id={`${uid}g`} x="-5%" y="-30%" width="110%" height="160%"><feGaussianBlur stdDeviation="5" /></filter>
        </defs>
        {grid.map((g) => (
          <g key={g}>
            <line x1={P.l} x2={w - P.r} y1={y(g)} y2={y(g)} className="hp-grid" />
            {Math.abs(y(g) - tagY) > 15 ? <text x={w - P.r + 10} y={y(g) + 4} className="hp-yl">{gfmt(g)}</text> : null}
          </g>
        ))}
        <line x1={P.l} x2={w - P.r} y1={ref0} y2={ref0} className="hp-zero" />
        <text x={P.l + 2} y={up ? ref0 + 15 : ref0 - 7} className="hp-zl">{range === "all" ? `start ${usd(start + base)}` : `begin periode ${usd(start + base)}`}</text>
        <g key={range} className="hp-anim">
          <path d={area} fill={`url(#${uid}u)`} clipPath={`url(#${uid}a)`} className="hp-area" />
          <path d={area} fill={`url(#${uid}d)`} clipPath={`url(#${uid}b)`} className="hp-area" />
          <g clipPath={`url(#${uid}ar)`}><rect x={-w * 0.4} y="0" width={w * 0.4} height={H} fill={`url(#${uid}sh)`} className="hp-sheen" style={{ ["--sw" as string]: `${w * 1.4}px` }} /></g>
          <path d={line} fill="none" stroke={`url(#${uid}su)`} strokeWidth="7" opacity=".5" filter={`url(#${uid}g)`} clipPath={`url(#${uid}a)`} className="hp-glow" />
          <path d={line} fill="none" stroke={`url(#${uid}sd)`} strokeWidth="7" opacity=".5" filter={`url(#${uid}g)`} clipPath={`url(#${uid}b)`} className="hp-glow" />
          <path d={line} fill="none" stroke={`url(#${uid}su)`} strokeWidth="2.4" clipPath={`url(#${uid}a)`} strokeLinejoin="round" strokeLinecap="round" pathLength={1} className="hp-line" />
          <path d={line} fill="none" stroke={`url(#${uid}sd)`} strokeWidth="2.4" clipPath={`url(#${uid}b)`} strokeLinejoin="round" strokeLinecap="round" pathLength={1} className="hp-line" />
          {dots.map((p, k) => <circle key={k} cx={x(p.t)} cy={y(p.b)} r="2.4" className={`hp-dot ${(p.d ?? 0) >= 0 ? "pos" : "neg"}`} style={{ ["--k" as string]: k / Math.max(1, dots.length) }} />)}
        </g>
        <circle cx={x(tNow)} cy={y(start + last)} r="10" fill={col} className="hp-pulse" />
        <circle cx={x(tNow)} cy={y(start + last)} r="10" fill={col} className="hp-pulse hp-pulse2" />
        <circle cx={x(tNow)} cy={y(start + last)} r="4.8" fill={col} stroke="#05070d" strokeWidth="2" className="hp-head-dot" />
        <g transform={`translate(${w - P.r + 5},${tagY})`} className="hp-tag">
          <rect x="0" y="-11" width={P.r - 7} height="22" rx="7" fill={col} />
          <text x={(P.r - 7) / 2} y="4" textAnchor="middle" className="hp-now">{gfmt(start + last).replace(/\.\d+$/, "")}</text>
        </g>
        {ticks.map((t, i) => <text key={i} x={x(t)} y={H - 7} textAnchor={i === 0 ? "start" : i === 3 ? "end" : "middle"} className="hp-zl">{i === 3 ? "nu" : tickFmt(t, span)}</text>)}
        {h ? (<g className="hp-hover">
          <rect x={hx - 14} y={P.t - 6} width="28" height={H - P.b - P.t + 6} fill={`url(#${uid}bm)`} opacity=".25" />
          <line x1={hx} x2={hx} y1={P.t - 6} y2={H - P.b} className="hp-cross" />
          <line x1={P.l} x2={w - P.r} y1={hy} y2={hy} className="hp-cross hp-cross-h" />
          <circle cx={hx} cy={hy} r="12" fill={h.b >= start + base ? "#3ddc97" : "#ff6b6b"} opacity=".22" className="hp-ring" />
          <circle cx={hx} cy={hy} r="5" fill={h.b >= start + base ? "#3ddc97" : "#ff6b6b"} stroke="#05070d" strokeWidth="2" />
        </g>) : null}
        <rect x="0" y="0" width={w} height={H} fill="transparent" />
      </svg>
      {h ? (
        <div className="hp-tip" style={{ left: Math.min(Math.max(hx, 110), w - 110), top: Math.max(0, hy - 86) }}>
          <b>{usd(h.b)}</b>
          <span>{when(h.t)}{h.trade && h.d !== undefined ? <> · deze trade <em className={h.d >= 0 ? "pos" : "neg"}>{usd(h.d, true)}</em></> : <> · <em className={h.b - (start + base) >= 0 ? "pos" : "neg"}>{usd(h.b - (start + base), true)}</em> t.o.v. begin</>}</span>
          {h.label ? <span className="hp-tl">{h.label}</span> : null}
        </div>
      ) : null}
      <div className="hp-stats">
        <div><span>Hoogste</span><b><Roll v={view.hi} fmt={(v) => usd(v)} /></b></div>
        <div><span>Laagste</span><b><Roll v={view.lo} fmt={(v) => usd(v)} /></b></div>
        <div><span>Beste trade</span><b className="pos"><Roll v={view.best} fmt={(v) => usd(v, true)} /></b></div>
        <div><span>Trades</span><b><Roll v={n} fmt={(v) => Math.round(v).toLocaleString("nl-NL")} /></b></div>
      </div>
      <div className="hp-foot"><span style={{ color: accent }}>●</span> beweeg over de grafiek: de stip springt naar de dichtstbijzijnde trade</div>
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
