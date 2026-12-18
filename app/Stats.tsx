"use client";
// Analyseblok voor strategie 6 en Bot 3: prestaties, daling vanaf de top, verdeling, trefkans over tijd, kalender,
// dag van de week en een overzicht per markt. Alles wordt in de browser uitgerekend uit de lijst afgeronde trades.
import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from "react";

export type Tr = { t: number; pnl: number; label: string; stake?: number };

const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pc = (x: number, d = 1) => `${x.toFixed(d)}%`;
const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const DAYS = ["ma", "di", "wo", "do", "vr", "za", "zo"];
const COIN_C: Record<string, string> = { BTC: "#f7931a", ETH: "#8c8cff", SOL: "#2fe0a8", XRP: "#c9d3de", BNB: "#f3ba2f", DOGE: "#c2a633" };

function Count({ v, fmt, ms = 1000 }: { v: number; fmt: (x: number) => string; ms?: number }) {
  const [shown, setShown] = useState(v);
  const from = useRef(v);
  useEffect(() => {
    if (reduced() || !Number.isFinite(v)) { setShown(v); from.current = v; return; }
    const a = Number.isFinite(from.current) ? from.current : v, b = v, t0 = performance.now();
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

/** Vloeiende lijn zonder doorschieten (monotoon). */
function smooth(p: { x: number; y: number }[]) {
  const n = p.length, f = (v: number) => v.toFixed(1);
  if (n < 2) return n ? `M${f(p[0].x)},${f(p[0].y)}` : "";
  const dx: number[] = [], m: number[] = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = p[i + 1].x - p[i].x || 0.01; m[i] = (p[i + 1].y - p[i].y) / dx[i]; }
  const t: number[] = [m[0]];
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) t[i] = 0;
    else { const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1]; t[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]); }
  }
  t[n - 1] = m[n - 2];
  let d = `M${f(p[0].x)},${f(p[0].y)}`;
  for (let i = 0; i < n - 1; i++) { const h = dx[i] / 3; d += `C${f(p[i].x + h)},${f(p[i].y + t[i] * h)} ${f(p[i + 1].x - h)},${f(p[i + 1].y - t[i + 1] * h)} ${f(p[i + 1].x)},${f(p[i + 1].y)}`; }
  return d;
}

/** Hooguit ~n punten, met behoud van pieken en dalen. */
function thin<T>(arr: T[], n: number, val: (x: T) => number): T[] {
  if (arr.length <= n) return arr;
  const out: T[] = [], size = arr.length / (n / 2);
  for (let s = 0; s < arr.length; s += size) {
    const seg = arr.slice(Math.floor(s), Math.floor(s + size));
    if (!seg.length) continue;
    let lo = seg[0], hi = seg[0];
    for (const x of seg) { if (val(x) < val(lo)) lo = x; if (val(x) > val(hi)) hi = x; }
    const a = seg.indexOf(lo), b = seg.indexOf(hi);
    if (a === b) out.push(lo); else if (a < b) out.push(lo, hi); else out.push(hi, lo);
  }
  out[out.length - 1] = arr[arr.length - 1];
  return out;
}

function compute(trades: Tr[], start: number, now: number) {
  const tr = [...trades].sort((a, b) => a.t - b.t);
  const n = tr.length, p = tr.map((x) => x.pnl);
  const W = p.filter((x) => x > 0), L = p.filter((x) => x < 0);
  const sumW = W.reduce((a, b) => a + b, 0), sumL = -L.reduce((a, b) => a + b, 0), net = sumW - sumL;
  const avg = n ? net / n : 0, avgW = W.length ? sumW / W.length : 0, avgL = L.length ? sumL / L.length : 0;
  const srt = [...p].sort((a, b) => a - b), med = n ? (n % 2 ? srt[(n - 1) / 2] : (srt[n / 2 - 1] + srt[n / 2]) / 2) : 0;
  const sd = n > 1 ? Math.sqrt(p.reduce((a, x) => a + (x - avg) ** 2, 0) / (n - 1)) : 0;
  // saldo, top en daling
  let bal = start, peak = start, maxDD = 0, maxDDp = 0, ddAt = 0;
  const eq: { t: number; dd: number; ddp: number }[] = [];
  for (const x of tr) {
    bal += x.pnl;
    if (bal > peak) peak = bal;
    const dd = peak - bal, ddp = peak ? (dd / peak) * 100 : 0;
    if (dd > maxDD) { maxDD = dd; ddAt = x.t; }
    maxDDp = Math.max(maxDDp, ddp);
    eq.push({ t: x.t, dd, ddp });
  }
  const curDD = peak - bal, curDDp = peak ? (curDD / peak) * 100 : 0;
  // reeksen
  let run = 0, bestRun = 0, worstRun = 0, cur = 0;
  for (const x of p) {
    if (x > 0) { run = run > 0 ? run + 1 : 1; bestRun = Math.max(bestRun, run); }
    else if (x < 0) { run = run < 0 ? run - 1 : -1; worstRun = Math.max(worstRun, -run); }
  }
  cur = run;
  // tijd
  const hours = n > 1 ? Math.max(1 / 60, (tr[n - 1].t - tr[0].t) / 3.6e6) : 1;
  // dagen
  const dayMap = new Map<number, { pnl: number; n: number }>();
  for (const x of tr) { const d = new Date(x.t); d.setHours(0, 0, 0, 0); const k = d.getTime(); const o = dayMap.get(k) ?? { pnl: 0, n: 0 }; o.pnl += x.pnl; o.n++; dayMap.set(k, o); }
  const dayVals = [...dayMap.entries()].sort((a, b) => a[0] - b[0]);
  const green = dayVals.filter(([, v]) => v.pnl > 0).length;
  const bestDay = dayVals.reduce<[number, { pnl: number; n: number }] | null>((b, x) => (!b || x[1].pnl > b[1].pnl ? x : b), null);
  const worstDay = dayVals.reduce<[number, { pnl: number; n: number }] | null>((b, x) => (!b || x[1].pnl < b[1].pnl ? x : b), null);
  const last50 = p.slice(-50), wr50 = last50.length ? (last50.filter((x) => x > 0).length / last50.length) * 100 : 0;
  const wr = W.length + L.length ? (W.length / (W.length + L.length)) * 100 : 0;
  const staked = tr.reduce((a, x) => a + (x.stake ?? 0), 0);
  // laatste 24 uur
  const d24 = tr.filter((x) => x.t >= now - 86400_000), pnl24 = d24.reduce((a, x) => a + x.pnl, 0);
  return {
    tr, n, net, avg, avgW, avgL, med, sd, best: n ? srt[n - 1] : 0, worst: n ? srt[0] : 0, pf: sumL ? sumW / sumL : sumW ? Infinity : 0,
    payoff: avgL ? avgW / avgL : 0, wr, wr50, maxDD, maxDDp, ddAt, curDD, curDDp, recovery: maxDD ? net / maxDD : 0, eq,
    bestRun, worstRun, cur, perHour: n / hours, pnlHour: net / hours, hours, dayVals, green, days: dayVals.length, bestDay, worstDay,
    quality: sd ? avg / sd : 0, staked, roi: staked ? (net / staked) * 100 : null, n24: d24.length, pnl24,
  };
}

// ---------------------------------------------------------------- hoofdblok

export function Analysis({ trades, start, id, now, unit = "trades" }: { trades: Tr[]; start: number; id: string; now: number; unit?: string }) {
  const s = useMemo(() => compute(trades, start, now), [trades, start, now]);
  if (!s.n) return <section id={id} className="cx-card st-empty cx-in">Nog geen afgeronde {unit} om te analyseren.</section>;
  const fmtDay = (t: number) => new Date(t).toLocaleDateString("nl-NL", { weekday: "short", day: "numeric", month: "short" });
  const tiles: { k: string; v: number; f: (x: number) => string; sub: string; c?: string; tip: string }[] = [
    { k: "Verwachting per trade", v: s.avg, f: (x) => usd(x, true), sub: `mediaan ${usd(s.med, true)}`, c: s.avg >= 0 ? "pos" : "neg", tip: "Gemiddelde winst of verlies per afgeronde trade." },
    { k: "Gem. winst / verlies", v: s.payoff, f: (x) => `${x.toFixed(2)}×`, sub: `${usd(s.avgW)} tegen ${usd(s.avgL)}`, tip: "Hoeveel groter een gemiddelde winst is dan een gemiddeld verlies." },
    { k: "Winstfactor", v: Number.isFinite(s.pf) ? s.pf : 99, f: (x) => `${x.toFixed(2)}×`, sub: "alle winst ÷ alle verlies", c: s.pf >= 1 ? "pos" : "neg", tip: "Boven de 1 = meer verdiend dan verloren." },
    { k: "Trefkans laatste 50", v: s.wr50, f: (x) => pc(x), sub: `totaal ${pc(s.wr)}`, c: s.wr50 >= s.wr ? "pos" : "neg", tip: "Hoe vaak de laatste 50 trades winst gaven, vergeleken met alles." },
    { k: "Grootste daling", v: -s.maxDD, f: (x) => usd(x, true), sub: `${pc(s.maxDDp)} van de top`, c: "neg", tip: "Het grootste verschil tussen een hoogste punt en het dal erna." },
    { k: "Nu onder de top", v: -s.curDD, f: (x) => usd(x, true), sub: s.curDD < 0.005 ? "op het hoogste punt ooit" : `${pc(s.curDDp)} onder de top`, c: s.curDD < 0.005 ? "pos" : "neg", tip: "Hoe ver het saldo nu onder het hoogste punt ooit staat." },
    { k: "Herstelfactor", v: s.recovery, f: (x) => `${x.toFixed(1)}×`, sub: "winst ÷ grootste daling", c: s.recovery >= 1 ? "pos" : "", tip: "Hoeveel keer de totale winst de grootste daling terugverdiende." },
    { k: "Tempo", v: s.perHour, f: (x) => `${x.toFixed(1)} /u`, sub: `${usd(s.pnlHour, true)} per uur`, tip: "Gemiddeld aantal afgeronde trades en winst per uur sinds de eerste trade." },
    { k: "Laatste 24 uur", v: s.pnl24, f: (x) => usd(x, true), sub: `${s.n24} trades`, c: s.pnl24 >= 0 ? "pos" : "neg", tip: "Winst of verlies van de afgelopen 24 uur." },
    { k: "Groene dagen", v: s.days ? (s.green / s.days) * 100 : 0, f: (x) => pc(x, 0), sub: `${s.green} van ${s.days} dagen in de plus`, tip: "Op hoeveel dagen het resultaat positief was." },
    { k: "Langste reeksen", v: s.bestRun, f: (x) => `${Math.round(x)}× winst`, sub: `${s.worstRun}× verlies op rij · nu ${s.cur > 0 ? `${s.cur}× winst` : s.cur < 0 ? `${-s.cur}× verlies` : "–"}`, tip: "Meeste winsten en verliezen achter elkaar." },
  ];
  if (s.roi !== null) tiles.splice(3, 0, { k: "Rendement op inzet", v: s.roi, f: (x) => pc(x, 2), sub: `over ${usd(s.staked)} ingezet`, c: s.roi >= 0 ? "pos" : "neg", tip: "Totale winst gedeeld door alles wat is ingezet." });
  else tiles.splice(3, 0, { k: "Beste trade", v: s.best, f: (x) => usd(x, true), sub: `slechtste ${usd(s.worst, true)}`, c: "pos", tip: "De grootste winst en het grootste verlies op één trade." });
  return (
    <section id={id} className="st cx-in" style={{ "--i": 5 } as CSSProperties}>
      <div className="st-head">
        <div className="cx-h2"><span>Analyse</span><b>Hoe goed presteert de strategie echt?</b><em>{s.n.toLocaleString("nl-NL")} {unit} · {s.days} {s.days === 1 ? "dag" : "dagen"} · {s.hours < 48 ? `${s.hours.toFixed(1)} uur` : `${(s.hours / 24).toFixed(1)} dagen`} handel</em></div>
      </div>
      <div className="st-tiles">
        {tiles.map((x, i) => (
          <div key={x.k} className="st-tile" style={{ "--j": i } as CSSProperties} title={x.tip}>
            <span>{x.k}</span>
            <b className={x.c ?? ""}><Count v={x.v} fmt={x.f} /></b>
            <em>{x.sub}</em>
          </div>
        ))}
      </div>
      <div className="st-grid">
        <div className="cx-card st-card st-dd"><Drawdown s={s} /></div>
        <div className="cx-card st-card st-hist"><Histogram p={s.tr.map((x) => x.pnl)} /></div>
        <div className="cx-card st-card st-roll"><Rolling p={s.tr.map((x) => x.pnl)} total={s.wr} /></div>
        <div className="cx-card st-card st-cal"><Calendar days={s.dayVals} now={now} bestDay={s.bestDay} worstDay={s.worstDay} fmtDay={fmtDay} /></div>
        <div className="cx-card st-card st-wd"><Weekdays tr={s.tr} /></div>
        <div className="cx-card st-card st-mx"><Matrix tr={s.tr} /></div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- daling vanaf de top

function Drawdown({ s }: { s: ReturnType<typeof compute> }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const W = 600, H = 150;
  const pts = thin(s.eq, 300, (e) => -e.dd);
  const maxD = Math.max(0.01, ...pts.map((e) => e.dd));
  const t0 = pts[0]?.t ?? 0, t1 = pts[pts.length - 1]?.t ?? 1;
  const xy = pts.map((e) => ({ x: ((e.t - t0) / Math.max(1, t1 - t0)) * W, y: 6 + (e.dd / maxD) * (H - 12) }));
  const d = smooth(xy);
  const mi = s.eq.findIndex((e) => e.t === s.ddAt), mp = mi >= 0 ? { x: ((s.ddAt - t0) / Math.max(1, t1 - t0)) * W, y: H - 6 } : null;
  return (
    <>
      <div className="cx-h2"><span>Daling vanaf de top</span><b>Hoe diep het saldo onder zijn hoogste punt zakte</b></div>
      <svg className="st-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Daling vanaf de top over tijd">
        <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#ff6b6b" stopOpacity=".05" /><stop offset="1" stopColor="#ff6b6b" stopOpacity=".45" /></linearGradient></defs>
        <line x1="0" x2={W} y1="6" y2="6" className="st-base" />
        {xy.length > 1 ? <>
          <path d={`${d} L${W},6 L0,6 Z`} fill={`url(#${id})`} className="st-area" />
          <path d={d} fill="none" stroke="#ff6b6b" strokeWidth="1.8" vectorEffect="non-scaling-stroke" className="st-line" />
        </> : null}
        {mp ? <circle cx={mp.x} cy={mp.y} r="4" className="st-mark" /> : null}
      </svg>
      <div className="st-legend"><span>0 = op het hoogste punt</span><b className="neg">diepste: {usd(-s.maxDD, true)} ({pc(s.maxDDp)})</b></div>
    </>
  );
}

// ---------------------------------------------------------------- verdeling

function Histogram({ p }: { p: number[] }) {
  const [on, setOn] = useState<number | null>(null);
  const B = 22;
  const mx = Math.max(0.01, ...p.map((x) => Math.abs(x)));
  const w = (2 * mx) / B;
  const bins = Array.from({ length: B }, (_, i) => ({ lo: -mx + i * w, hi: -mx + (i + 1) * w, n: 0 }));
  for (const x of p) bins[Math.min(B - 1, Math.max(0, Math.floor((x + mx) / w)))].n++;
  const top = Math.max(1, ...bins.map((b) => b.n));
  const cur = on !== null ? bins[on] : null;
  return (
    <>
      <div className="cx-h2"><span>Verdeling</span><b>Hoe groot zijn de winsten en verliezen</b></div>
      <div className="st-hbars" onMouseLeave={() => setOn(null)}>
        {bins.map((b, i) => (
          <div key={i} className={`st-hb ${on === i ? "on" : ""}`} onMouseEnter={() => setOn(i)}>
            <i className={b.hi <= 0 ? "neg" : b.lo >= 0 ? "pos" : "mid"} style={{ height: `${(b.n / top) * 100}%`, "--j": i } as CSSProperties} />
          </div>
        ))}
        <span className="st-zero" aria-hidden />
      </div>
      <div className="st-legend">
        {cur ? <><span>{usd(cur.lo, true)} tot {usd(cur.hi, true)}</span><b>{cur.n} {cur.n === 1 ? "trade" : "trades"}</b></>
          : <><span className="neg">{usd(-mx, true)}</span><span>0</span><span className="pos">{usd(mx, true)}</span></>}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- trefkans over tijd

function Rolling({ p, total }: { p: number[]; total: number }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const W = 600, H = 150, win = Math.min(50, Math.max(10, Math.floor(p.length / 4)));
  const vals: { i: number; v: number }[] = [];
  let w = 0;
  for (let i = 0; i < p.length; i++) {
    if (p[i] > 0) w++;
    if (i >= win && p[i - win] > 0) w--;
    if (i >= win - 1) vals.push({ i, v: (w / win) * 100 });
  }
  const pts = thin(vals, 240, (x) => x.v);
  // schaal rond de echte waarden (met 50% en het gemiddelde altijd in beeld), anders wordt de lijn plat
  const lo = Math.max(0, Math.min(50, total, ...vals.map((x) => x.v)) - 6), hi = Math.min(100, Math.max(50, total, ...vals.map((x) => x.v)) + 6);
  const y = (v: number) => H - 8 - ((v - lo) / Math.max(1, hi - lo)) * (H - 16);
  const xy = pts.map((x) => ({ x: ((x.i - (vals[0]?.i ?? 0)) / Math.max(1, (vals[vals.length - 1]?.i ?? 1) - (vals[0]?.i ?? 0))) * W, y: y(x.v) }));
  const d = smooth(xy);
  const last = vals[vals.length - 1]?.v ?? 0;
  return (
    <>
      <div className="cx-h2"><span>Trefkans over tijd</span><b>Winstpercentage per {win} trades</b></div>
      <svg className="st-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Trefkans over tijd">
        <defs><linearGradient id={id} x1="0" x2="1" y1="0" y2="0"><stop offset="0" stopColor="#7aa2ff" /><stop offset="1" stopColor="#43e5ff" /></linearGradient></defs>
        <line x1="0" x2={W} y1={y(50)} y2={y(50)} className="st-base" />
        <line x1="0" x2={W} y1={y(total)} y2={y(total)} className="st-avg" />
        {xy.length > 1 ? <path d={d} fill="none" stroke={`url(#${id})`} strokeWidth="2.2" vectorEffect="non-scaling-stroke" className="st-line" /> : null}
      </svg>
      <div className="st-legend"><span>stippellijn = 50% · volle lijn = gemiddelde {pc(total)} · schaal {Math.round(lo)}–{Math.round(hi)}%</span><b className={last >= total ? "pos" : "neg"}>nu {pc(last, 0)}</b></div>
    </>
  );
}

// ---------------------------------------------------------------- kalender

function Calendar({ days, now, bestDay, worstDay, fmtDay }: { days: [number, { pnl: number; n: number }][]; now: number; bestDay: [number, { pnl: number; n: number }] | null; worstDay: [number, { pnl: number; n: number }] | null; fmtDay: (t: number) => string }) {
  const map = new Map(days);
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const dow = (today.getDay() + 6) % 7; // ma = 0
  const first = today.getTime() - (4 * 7 + dow) * 86400_000; // maandag 4 weken terug: 5 weken, de laatste met vandaag
  const cells = Array.from({ length: 35 }, (_, i) => {
    const t = first + i * 86400_000, d = new Date(t); d.setHours(0, 0, 0, 0);
    return { t: d.getTime(), v: map.get(d.getTime()), future: d.getTime() > today.getTime() };
  });
  const mx = Math.max(0.01, ...days.map(([, v]) => Math.abs(v.pnl)));
  return (
    <>
      <div className="cx-h2"><span>Kalender</span><b>Resultaat per dag · 5 weken</b></div>
      <div className="st-cal-g">
        {DAYS.map((d) => <span key={d} className="st-cal-d">{d}</span>)}
        {cells.map((c, i) => {
          const k = c.v ? c.v.pnl / mx : 0;
          return (
            <div key={c.t} className={`st-cal-c ${c.future ? "fut" : ""} ${c.t === today.getTime() ? "today" : ""}`} style={{ "--j": i, "--k": Math.abs(k), "--hc": k >= 0 ? "61,220,151" : "255,107,107" } as CSSProperties}
              title={`${fmtDay(c.t)}${c.v ? ` · ${c.v.n} trades · ${usd(c.v.pnl, true)}` : " · geen trades"}`}>
              <span>{new Date(c.t).getDate()}</span>
            </div>
          );
        })}
      </div>
      <div className="st-legend">
        {bestDay ? <span>beste: {fmtDay(bestDay[0])} <b className="pos">{usd(bestDay[1].pnl, true)}</b></span> : null}
        {worstDay && worstDay[1].pnl < 0 ? <span>slechtste: {fmtDay(worstDay[0])} <b className="neg">{usd(worstDay[1].pnl, true)}</b></span> : null}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- dag van de week

function Weekdays({ tr }: { tr: Tr[] }) {
  const v = DAYS.map(() => ({ pnl: 0, n: 0, w: 0 }));
  for (const x of tr) { const k = (new Date(x.t).getDay() + 6) % 7; v[k].pnl += x.pnl; v[k].n++; if (x.pnl > 0) v[k].w++; }
  const mx = Math.max(0.01, ...v.map((x) => Math.abs(x.pnl)));
  return (
    <>
      <div className="cx-h2"><span>Dag van de week</span><b>Welke dagen leveren het meest op</b></div>
      <div className="st-wd-g">
        {v.map((x, i) => (
          <div key={DAYS[i]} className="st-wd-r" title={`${x.n} trades · trefkans ${x.n ? Math.round((x.w / x.n) * 100) : 0}%`}>
            <span>{DAYS[i]}</span>
            <div className="st-wd-bar"><i className={x.pnl >= 0 ? "pos" : "neg"} style={{ width: `${(Math.abs(x.pnl) / mx) * 100}%`, "--j": i } as CSSProperties} /></div>
            <b className={x.pnl > 0 ? "pos" : x.pnl < 0 ? "neg" : ""}>{x.n ? usd(x.pnl, true) : "–"}</b>
          </div>
        ))}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- per markt

function Matrix({ tr }: { tr: Tr[] }) {
  const g = new Map<string, { pnl: number; n: number; w: number; best: number; worst: number }>();
  for (const x of tr) {
    const o = g.get(x.label) ?? { pnl: 0, n: 0, w: 0, best: -Infinity, worst: Infinity };
    o.pnl += x.pnl; o.n++; if (x.pnl > 0) o.w++; o.best = Math.max(o.best, x.pnl); o.worst = Math.min(o.worst, x.pnl);
    g.set(x.label, o);
  }
  const rows = [...g.entries()].sort((a, b) => b[1].pnl - a[1].pnl);
  const mx = Math.max(0.01, ...rows.map(([, v]) => Math.abs(v.pnl)));
  return (
    <>
      <div className="cx-h2"><span>Per markt</span><b>Resultaat, trefkans en uitschieters</b></div>
      <div className="st-mx-g" style={{ "--n": rows.length <= 4 ? rows.length : 3 } as CSSProperties}>
        {rows.map(([k, v], i) => {
          const coin = k.split(" ")[0];
          return (
            <div key={k} className="st-mx-c" style={{ "--c": COIN_C[coin] ?? "#7aa2ff", "--j": i, "--k": Math.abs(v.pnl) / mx, "--hc": v.pnl >= 0 ? "61,220,151" : "255,107,107" } as CSSProperties}>
              <div className="st-mx-h"><b>{k}</b><em>{v.n} trades</em></div>
              <strong className={v.pnl >= 0 ? "pos" : "neg"}><Count v={v.pnl} fmt={(x) => usd(x, true)} /></strong>
              <div className="st-mx-wr"><i style={{ width: `${(v.w / v.n) * 100}%` }} /></div>
              <div className="st-mx-f"><span>trefkans {Math.round((v.w / v.n) * 100)}%</span><span>gem. {usd(v.pnl / v.n, true)}</span></div>
              <div className="st-mx-f"><span className="pos">top {usd(v.best, true)}</span><span className="neg">dal {usd(v.worst, true)}</span></div>
            </div>
          );
        })}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- menubalk

/** Vaste menubalk: springt naar een onderdeel en licht op welk onderdeel je nu bekijkt. */
export function SectionNav({ items, ready }: { items: [string, string][]; ready: boolean }) {
  const [on, setOn] = useState(items[0]?.[0] ?? "");
  useEffect(() => {
    const els = items.map(([id]) => document.getElementById(id)).filter((x): x is HTMLElement => !!x);
    const io = new IntersectionObserver((es) => {
      const v = es.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (v) setOn(v.target.id);
    }, { rootMargin: "-30% 0px -60% 0px" });
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, [ready, items]);
  return (
    <nav className="cx-nav" aria-label="Onderdelen">
      {items.map(([id, l]) => (
        <a key={id} href={`#${id}`} className={on === id ? "on" : ""} aria-current={on === id ? "true" : undefined}
          onClick={(e) => { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "start" }); history.replaceState(null, "", `#${id}`); }}>{l}</a>
      ))}
    </nav>
  );
}
