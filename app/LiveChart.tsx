"use client";
// Gedeelde live-grafiek: meet zijn eigen breedte (scherpe tekst, ook groot), vloeiende lijnen, een "kop" die elke frame
// met de tijd meeloopt, en een knop om de grafiek schermvullend te openen.
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

export type Pt = { t: number; v: number };
export type Series = { key: string; label: string; color: string; pts: Pt[]; fill?: boolean; dash?: boolean; step?: boolean };
export type HLine = { v: number; label: string; color: string; from?: number; to?: number; align?: "start" | "end" };
export type Zone = { from: number; to: number; color: string };
export type Marker = { t: number; v: number; color: string; label: string; sub?: string };
/** horizontale band tussen twee waarden (bv. de "kanszone" onder de koopgrens) */
export type Band = { lo: number; hi: number; color: string; label?: string };
export type ChartSpec = {
  start: number; win: number; series: Series[]; lines?: HLine[]; zones?: Zone[]; markers?: Marker[];
  domain?: [number, number]; minSpan?: number; fmt?: (v: number) => string; title?: ReactNode; legend?: ReactNode;
  /** vrije schaal (bv. een koers in dollars) i.p.v. 0–1 voor prijzen in centen */
  free?: boolean; empty?: string;
  bands?: Band[];
  /** automatische schaal nooit buiten deze grenzen (uitschieters worden aan de rand afgekapt) */
  clamp?: [number, number];
};
const niceStep = (span: number) => { const raw = span / 5, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p; };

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

/** Labels verticaal uit elkaar duwen zodat ze nooit overlappen (volgorde blijft gelijk). */
export function spreadLabels<T extends { y: number }>(items: T[], top: number, bottom: number, gap: number): T[] {
  const a = [...items].sort((p, q) => p.y - q.y).map((it) => ({ ...it }));
  for (let i = 0; i < a.length; i++) a[i].y = Math.max(a[i].y, i ? a[i - 1].y + gap : top);
  const over = a.length ? a[a.length - 1].y - bottom : 0;
  if (over > 0) for (let i = a.length - 1; i >= 0; i--) a[i].y = Math.min(a[i].y, i < a.length - 1 ? a[i + 1].y - gap : bottom);
  for (let i = 0; i < a.length; i++) a[i].y = Math.max(a[i].y, top);
  return a;
}

function Plot({ spec, width, height, big }: { spec: ChartSpec; width: number; height: number; big?: boolean }) {
  const now = useFrameNow();
  const [hx, setHx] = useState<number | null>(null);
  const { start, win } = spec, W = win * 1000, end = start + W;
  const fmt = spec.fmt ?? fmtC;
  const P = { l: big ? 52 : 40, r: big ? 70 : 58, t: 14, b: 24 };
  const head = Math.min(now, end);
  const all = spec.series.flatMap((s) => s.pts.map((p) => p.v));
  for (const l of spec.lines ?? []) all.push(l.v);
  let [lo, hi] = spec.domain ?? [Math.min(...all), Math.max(...all)];
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = spec.free ? 0 : 0.3; hi = spec.free ? 1 : 0.7; }
  const span = Math.max(spec.minSpan ?? 0.2, hi - lo), mid = (lo + hi) / 2;
  if (!spec.domain) {
    if (spec.free) { lo = mid - span * 0.6; hi = mid + span * 0.6; }
    else { lo = Math.max(0, mid - span / 2 - 0.02); hi = Math.min(1.2, mid + span / 2 + 0.02); }
    if (spec.clamp) {
      const [cl, ch] = spec.clamp, want = Math.max(spec.minSpan ?? 0.2, 0.05);
      if (hi > ch) { hi = ch; lo = Math.min(lo, ch - want); }
      if (lo < cl) { lo = cl; hi = Math.max(hi, cl + want); }
    }
  }
  const x = (ms: number) => P.l + ((ms - start) / W) * (width - P.l - P.r);
  const y = (v: number) => P.t + (1 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * (height - P.t - P.b);
  const step = spec.free ? niceStep(hi - lo) : (hi - lo) > 0.5 ? 0.1 : (hi - lo) > 0.2 ? 0.05 : 0.02;
  const grid: number[] = [];
  for (let g = Math.ceil(lo / step) * step; g <= hi + 1e-9; g += step) grid.push(Math.round(g * 1e6) / 1e6);
  // lijnen één keer per nieuwe data/maat berekenen (niet elke frame): blijft vlot, ook met een punt per seconde
  const paths = useMemo(() => spec.series.flatMap((s) => {
    const pts = s.pts.filter((p) => p.t >= start - 5_000 && p.t <= end + 5_000).sort((a, b) => a.t - b.t);
    if (!pts.length) return [];
    const xy: [number, number][] = pts.map((p) => [x(p.t), y(p.v)]);
    // prijzen springen per cent: als trap tekenen (echt verloop); koersen vloeiend
    const d = s.step ? xy.map(([px, py], i) => i ? `H${px.toFixed(1)} V${py.toFixed(1)}` : `M${px.toFixed(1)},${py.toFixed(1)}`).join(" ") : smoothPath(xy);
    const [lx, ly] = xy[xy.length - 1];
    return [{ s, d, last: pts[pts.length - 1], lx, ly, x0: xy[0][0] }];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [spec.series, width, height, lo, hi, start, W]);
  // muis/vinger: waarde van elke lijn op dat moment
  const hoverT = hx === null ? null : start + ((hx - P.l) / (width - P.l - P.r)) * W;
  const at = (pts: Pt[], t: number) => { let v: Pt | null = null; for (const p of pts) { if (p.t <= t) v = p; else break; } return v; };
  const hasData = spec.series.some((s) => s.pts.length);
  const mins = win / 60, maxT = width < 450 ? 4 : 6, tickEvery = [1, 2, 3, 5, 10, 15].find((e) => mins / e <= maxT - 1) ?? 15;
  const xt: number[] = [];
  for (let m = 0; m <= mins; m += tickEvery) xt.push(m);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="lc-svg" role="img"
      onPointerMove={(e) => { const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect(); const px = e.clientX - r.left; setHx(px >= P.l && px <= width - P.r ? px : null); }}
      onPointerDown={(e) => { const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect(); const px = e.clientX - r.left; setHx(px >= P.l && px <= width - P.r ? px : null); }}
      onPointerLeave={() => setHx(null)}>
      <defs>
        {spec.series.map((s) => (
          <linearGradient key={s.key} id={`g-${s.key}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={s.color} stopOpacity="0.22" /><stop offset="100%" stopColor={s.color} stopOpacity="0" />
          </linearGradient>
        ))}
        <filter id="lc-glow"><feGaussianBlur stdDeviation="2.2" /></filter>
      </defs>
      {(spec.zones ?? []).map((z, i) => <rect key={i} x={x(z.from)} y={P.t} width={Math.max(0, x(z.to) - x(z.from))} height={height - P.t - P.b} fill={z.color} />)}
      {(spec.bands ?? []).map((b, i) => {
        const y1 = y(Math.min(hi, b.hi)), y2 = y(Math.max(lo, b.lo));
        if (b.hi <= lo || b.lo >= hi || y2 - y1 < 1) return null;
        return <g key={`b${i}`}><rect x={P.l} y={y1} width={width - P.l - P.r} height={y2 - y1} fill={b.color} />{b.label && y2 - y1 > 16 ? <text x={P.l + 6} y={y2 - 6} className="lc-band">{b.label}</text> : null}</g>;
      })}
      {grid.map((g) => (<g key={g}><line x1={P.l} x2={width - P.r} y1={y(g)} y2={y(g)} className="lc-grid" /><text x={P.l - 6} y={y(g) + 3} className="lc-ax" textAnchor="end">{fmt(g)}</text></g>))}
      {xt.map((m) => <text key={m} x={x(start + m * 60_000)} y={height - 7} className="lc-ax" textAnchor={m === 0 ? "start" : m === mins ? "end" : "middle"}>{m === 0 ? "start" : `${m}:00`}</text>)}
      {(spec.lines ?? []).map((l, i) => (
        <g key={i}>
          <line x1={x(l.from ?? start)} x2={x(l.to ?? end)} y1={y(l.v)} y2={y(l.v)} stroke={l.color} strokeWidth="1.3" strokeDasharray="6 5" />
          <text x={l.align === "start" ? x(l.from ?? start) + 4 : x(l.to ?? end) - 4} y={y(l.v) - 5} textAnchor={l.align === "start" ? "start" : "end"} className="lc-lbl" fill={l.color}>{l.label}</text>
        </g>
      ))}
      {paths.map(({ s, d, last, lx, ly, x0 }) => {
        // kop: vanaf het laatste punt elke frame meelopen met de tijd (vlak, want de prijs is sindsdien niet veranderd)
        const hx2 = head > last.t ? x(head) : lx;
        return (
          <g key={s.key}>
            {s.fill !== false ? <path d={`${d} L${hx2.toFixed(1)},${ly.toFixed(1)} L${hx2.toFixed(1)},${height - P.b} L${x0.toFixed(1)},${height - P.b} Z`} fill={`url(#g-${s.key})`} /> : null}
            <path d={`${d} L${hx2.toFixed(1)},${ly.toFixed(1)}`} fill="none" stroke={s.color} strokeWidth={big ? 2.6 : s.dash ? 1.7 : 2.1} strokeLinejoin="round" strokeLinecap="round" strokeDasharray={s.dash ? "5 4" : undefined} opacity={s.dash ? 0.9 : 1} />
            <circle cx={hx2} cy={ly} r="6" fill={s.color} opacity=".35" filter="url(#lc-glow)" />
            <circle cx={hx2} cy={ly} r="3.4" fill={s.color} stroke="#000" strokeWidth="1.2" />
          </g>
        );
      })}
      {/* waardelabels rechts: nooit over elkaar heen */}
      {spreadLabels(paths.map(({ s, last, ly }) => ({ key: s.key, color: s.color, text: fmt(last.v), y: ly })), P.t + 9, height - P.b - 9, 19).map((l) => (
        <g key={`lb-${l.key}`} transform={`translate(${width - P.r + 6},${l.y})`}>
          <rect x="0" y="-9" width={P.r - 10} height="18" rx="5" fill={l.color} opacity=".16" />
          <text x="6" y="4" className="lc-val" fill={l.color}>{l.text}</text>
        </g>
      ))}
      {now < end ? <line x1={x(head)} x2={x(head)} y1={P.t} y2={height - P.b} className="lc-now" /> : null}
      {(spec.markers ?? []).map((m, i) => {
        // koopmoment: verticale lijn + label met bedrag (klapt naar links bij de rechterrand)
        const mx = x(m.t), my = y(m.v), bw = Math.max(m.label.length, (m.sub ?? "").length) * (big ? 7.4 : 6.6) + 16, bh = m.sub ? 36 : 22;
        const left = mx + bw + 14 > width - P.r, bx = left ? mx - bw - 10 : mx + 10, by = Math.max(P.t + 2, Math.min(my - bh - 10, height - P.b - bh - 2));
        return (
          <g key={i} className="lc-buy">
            <line x1={mx} x2={mx} y1={P.t} y2={height - P.b} stroke={m.color} strokeWidth="1.2" strokeDasharray="3 4" opacity=".7" />
            <circle cx={mx} cy={my} r="12" fill={m.color} className="lc-ping" />
            <circle cx={mx} cy={my} r="6" fill={m.color} stroke="#000" strokeWidth="1.6" />
            <rect x={bx} y={by} width={bw} height={bh} rx="7" fill="#0c0f14" stroke={m.color} strokeWidth="1.2" />
            <text x={bx + 8} y={by + 15} className="lc-mk" fill={m.color}>{m.label}</text>
            {m.sub ? <text x={bx + 8} y={by + 30} className="lc-mk2">{m.sub}</text> : null}
          </g>
        );
      })}
      {hoverT !== null && hasData ? (() => {
        const rows = spec.series.map((s) => ({ s, p: at([...s.pts].sort((a, b) => a.t - b.t), hoverT) })).filter((r) => r.p);
        if (!rows.length) return null;
        const sec = Math.max(0, Math.round((hoverT - start) / 1000));
        const tw = 150, th = 22 + rows.length * 17, tx = hx! + tw + 16 > width ? hx! - tw - 10 : hx! + 10;
        return (
          <g pointerEvents="none">
            <line x1={hx!} x2={hx!} y1={P.t} y2={height - P.b} className="lc-hover" />
            {rows.map((r) => <circle key={r.s.key} cx={hx!} cy={y(r.p!.v)} r="3.5" fill={r.s.color} stroke="#000" />)}
            <rect x={tx} y={P.t + 4} width={tw} height={th} rx="8" className="lc-tip" />
            <text x={tx + 10} y={P.t + 19} className="lc-tip-h">{`${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")} na de start`}</text>
            {rows.map((r, i) => (
              <g key={r.s.key}>
                <circle cx={tx + 13} cy={P.t + 33 + i * 17} r="3.5" fill={r.s.color} />
                <text x={tx + 22} y={P.t + 37 + i * 17} className="lc-tip-t">{r.s.label}</text>
                <text x={tx + tw - 10} y={P.t + 37 + i * 17} className="lc-tip-v" textAnchor="end">{fmt(r.p!.v)}</text>
              </g>
            ))}
          </g>
        );
      })() : null}
      {!hasData && spec.empty ? <text x={width / 2} y={height / 2} textAnchor="middle" className="lc-empty">{spec.empty}</text> : null}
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
