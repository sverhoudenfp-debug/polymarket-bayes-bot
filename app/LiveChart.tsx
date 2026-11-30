"use client";
// Gedeelde live-grafiek: meet zijn eigen breedte (scherpe tekst, ook groot), vloeiende lijnen, een "kop" die elke frame
// met de tijd meeloopt, en een knop om de grafiek schermvullend te openen.
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

export type Pt = { t: number; v: number };
export type Series = { key: string; label: string; color: string; pts: Pt[]; fill?: boolean };
export type HLine = { v: number; label: string; color: string; from?: number; to?: number; align?: "start" | "end" };
export type Zone = { from: number; to: number; color: string };
export type Marker = { t: number; v: number; color: string; label: string };
export type ChartSpec = {
  start: number; win: number; series: Series[]; lines?: HLine[]; zones?: Zone[]; markers?: Marker[];
  domain?: [number, number]; minSpan?: number; fmt?: (v: number) => string; title?: ReactNode; legend?: ReactNode;
};

const fmtC = (v: number) => `${(v * 100).toFixed(v < 0.1 || v > 0.99 ? 1 : 0)}¢`;

function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

/** Klok die elke animatieframe bijwerkt (alleen zolang de grafiek in beeld is). */
function useFrameNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let id = 0, last = 0;
    const loop = (ts: number) => {
      if (ts - last > 33) { last = ts; setNow(Date.now()); } // ±30 fps is genoeg en zuinig
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(id);
  }, []);
  return now;
}

/** Vloeiende lijn door de punten (monotone kubische curve: geen overshoot boven/onder echte prijzen). */
function smoothPath(p: [number, number][]): string {
  if (p.length < 2) return p.length ? `M${p[0][0]},${p[0][1]}` : "";
  const n = p.length, dx: number[] = [], m: number[] = [], t: number[] = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = p[i + 1][0] - p[i][0] || 1e-6; m[i] = (p[i + 1][1] - p[i][1]) / dx[i]; }
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]);
  let d = `M${p[0][0].toFixed(1)},${p[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += ` C${(p[i][0] + h).toFixed(1)},${(p[i][1] + t[i] * h).toFixed(1)} ${(p[i + 1][0] - h).toFixed(1)},${(p[i + 1][1] - t[i + 1] * h).toFixed(1)} ${p[i + 1][0].toFixed(1)},${p[i + 1][1].toFixed(1)}`;
  }
  return d;
}

function Plot({ spec, width, height, big }: { spec: ChartSpec; width: number; height: number; big?: boolean }) {
  const now = useFrameNow();
  const { start, win } = spec, W = win * 1000, end = start + W;
  const fmt = spec.fmt ?? fmtC;
  const P = { l: big ? 52 : 40, r: big ? 70 : 58, t: 14, b: 24 };
  const head = Math.min(now, end);
  const all = spec.series.flatMap((s) => s.pts.map((p) => p.v));
  for (const l of spec.lines ?? []) all.push(l.v);
  let [lo, hi] = spec.domain ?? [Math.min(...all), Math.max(...all)];
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0.3; hi = 0.7; }
  const span = Math.max(spec.minSpan ?? 0.2, hi - lo), mid = (lo + hi) / 2;
  if (!spec.domain) { lo = Math.max(0, mid - span / 2 - 0.02); hi = Math.min(1.2, mid + span / 2 + 0.02); }
  const x = (ms: number) => P.l + ((ms - start) / W) * (width - P.l - P.r);
  const y = (v: number) => P.t + (1 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * (height - P.t - P.b);
  const step = (hi - lo) > 0.5 ? 0.1 : (hi - lo) > 0.2 ? 0.05 : 0.02;
  const grid: number[] = [];
  for (let g = Math.ceil(lo / step) * step; g <= hi + 1e-9; g += step) grid.push(Math.round(g * 1000) / 1000);
  const mins = win / 60, maxT = width < 450 ? 4 : 6, tickEvery = [1, 2, 3, 5, 10, 15].find((e) => mins / e <= maxT - 1) ?? 15;
  const xt: number[] = [];
  for (let m = 0; m <= mins; m += tickEvery) xt.push(m);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="lc-svg" role="img">
      <defs>
        {spec.series.map((s) => (
          <linearGradient key={s.key} id={`g-${s.key}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={s.color} stopOpacity="0.22" /><stop offset="100%" stopColor={s.color} stopOpacity="0" />
          </linearGradient>
        ))}
        <filter id="lc-glow"><feGaussianBlur stdDeviation="2.2" /></filter>
      </defs>
      {(spec.zones ?? []).map((z, i) => <rect key={i} x={x(z.from)} y={P.t} width={Math.max(0, x(z.to) - x(z.from))} height={height - P.t - P.b} fill={z.color} />)}
      {grid.map((g) => (<g key={g}><line x1={P.l} x2={width - P.r} y1={y(g)} y2={y(g)} className="lc-grid" /><text x={P.l - 6} y={y(g) + 3} className="lc-ax" textAnchor="end">{fmt(g)}</text></g>))}
      {xt.map((m) => <text key={m} x={x(start + m * 60_000)} y={height - 7} className="lc-ax" textAnchor={m === 0 ? "start" : m === mins ? "end" : "middle"}>{m === 0 ? "start" : `${m}:00`}</text>)}
      {(spec.lines ?? []).map((l, i) => (
        <g key={i}>
          <line x1={x(l.from ?? start)} x2={x(l.to ?? end)} y1={y(l.v)} y2={y(l.v)} stroke={l.color} strokeWidth="1.3" strokeDasharray="6 5" />
          <text x={l.align === "start" ? x(l.from ?? start) + 4 : x(l.to ?? end) - 4} y={y(l.v) - 5} textAnchor={l.align === "start" ? "start" : "end"} className="lc-lbl" fill={l.color}>{l.label}</text>
        </g>
      ))}
      {spec.series.map((s) => {
        const pts = s.pts.filter((p) => p.t >= start - 5_000 && p.t <= end + 5_000).sort((a, b) => a.t - b.t);
        if (!pts.length) return null;
        const xy: [number, number][] = pts.map((p) => [x(p.t), y(p.v)]);
        const last = pts[pts.length - 1];
        if (head > last.t) xy.push([x(head), y(last.v)]); // kop loopt elke frame mee met de tijd
        const d = smoothPath(xy);
        const [hx, hy] = xy[xy.length - 1];
        return (
          <g key={s.key}>
            {s.fill !== false ? <path d={`${d} L${hx.toFixed(1)},${height - P.b} L${xy[0][0].toFixed(1)},${height - P.b} Z`} fill={`url(#g-${s.key})`} /> : null}
            <path d={d} fill="none" stroke={s.color} strokeWidth={big ? 2.6 : 2.2} strokeLinejoin="round" strokeLinecap="round" />
            <circle cx={hx} cy={hy} r="6" fill={s.color} opacity=".35" filter="url(#lc-glow)" />
            <circle cx={hx} cy={hy} r="3.4" fill={s.color} stroke="#000" strokeWidth="1.2" />
            <g transform={`translate(${Math.min(hx + 8, width - P.r + 6)},${hy})`}>
              <rect x="0" y="-9" width={P.r - 10} height="18" rx="5" fill={s.color} opacity=".16" />
              <text x="6" y="4" className="lc-val" fill={s.color}>{fmt(last.v)}</text>
            </g>
          </g>
        );
      })}
      {now < end ? <line x1={x(head)} x2={x(head)} y1={P.t} y2={height - P.b} className="lc-now" /> : null}
      {(spec.markers ?? []).map((m, i) => (
        <g key={i}>
          <circle cx={x(m.t)} cy={y(m.v)} r="11" fill={m.color} className="lc-ping" />
          <circle cx={x(m.t)} cy={y(m.v)} r="5" fill={m.color} stroke="#000" strokeWidth="1.5" />
          <text x={x(m.t) + 9} y={y(m.v) - 9} className="lc-mk">{m.label}</text>
        </g>
      ))}
    </svg>
  );
}

function Big({ spec, onClose }: { spec: ChartSpec; onClose: () => void }) {
  const [ref, w] = useSize<HTMLDivElement>();
  const [vh, setVh] = useState(700);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    const onRes = () => setVh(window.innerHeight);
    onRes();
    window.addEventListener("keydown", onKey); window.addEventListener("resize", onRes);
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("resize", onRes); document.body.style.overflow = ""; };
  }, [onClose]);
  return (
    <div className="lc-modal" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="lc-modal-in">
        <div className="lc-bar"><div className="lc-title big">{spec.title}</div><button className="lc-btn" onClick={onClose} aria-label="Sluiten">✕ sluiten</button></div>
        <div ref={ref} className="lc-box"><Plot spec={spec} width={w} height={Math.max(280, vh - 190)} big /></div>
        {spec.legend ? <div className="w-legend">{spec.legend}</div> : null}
      </div>
    </div>
  );
}

export default function LiveChart({ spec, height = 250 }: { spec: ChartSpec; height?: number }) {
  const [ref, w] = useSize<HTMLDivElement>();
  const [big, setBig] = useState(false);
  const h = w < 500 ? Math.round(height * 0.8) : height;
  return (
    <div className="lc">
      <div className="lc-bar">
        <div className="lc-title">{spec.title}</div>
        <button className="lc-btn" onClick={() => setBig(true)} title="Grafiek groot bekijken" aria-label="Grafiek groot bekijken">⤢ groot</button>
      </div>
      <div ref={ref} className="lc-box"><Plot spec={spec} width={w} height={h} /></div>
      {spec.legend ? <div className="w-legend">{spec.legend}</div> : null}
      {big ? <Big spec={spec} onClose={() => setBig(false)} /> : null}
    </div>
  );
}
