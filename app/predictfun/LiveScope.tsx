"use client";
// Live grafiek: goedkoopste paar (Polymarket + predict.fun opgeteld, zonder kosten) per markt, laatste 2 minuten.
import { useEffect, useState } from "react";

type Live = { updated: number; line: number; series: Record<string, [number, number][]> };
const COL: Record<string, string> = {
  "BTC K↔pf": "#f7931a", "ETH K↔pf": "#8c8cff", BTC: "#f7931a", ETH: "#8c8cff", BNB: "#f3ba2f", SOL: "#3ddc97", XRP: "#d7dde8", DOGE: "#c2a633", HYPE: "#5ad1e6" };
const SPAN = 120;
const c1 = (v: number) => `${(v * 100).toFixed(1).replace(".", ",")}¢`;

export default function LiveScope({ src = "/api/pflive", title = "Live: goedkoopste paar per markt", what = "Polymarket + predict.fun opgeteld (zonder kosten)", legend = "Doorgetrokken lijn = 5 min, gestreept = 15 min." }: { src?: string; title?: string; what?: string; legend?: string }) {
  const [d, setD] = useState<Live | null>(null);
  const [err, setErr] = useState(false);
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    let on = true;
    const get = async () => {
      if (document.hidden) return;
      try {
        const r = await fetch(src, { cache: "no-store" });
        if (!r.ok) throw new Error();
        const j = (await r.json()) as Live;
        if (on) { setD(j); setErr(false); }
      } catch { if (on) setErr(true); }
    };
    get();
    const a = setInterval(get, 2000), b = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => { on = false; clearInterval(a); clearInterval(b); };
  }, [src]);

  const W = 760, H = 230, PL = 8, PR = 92, PT = 12, PB = 22;
  const line = d?.line ?? 0.95;
  const names = d ? Object.keys(d.series).sort() : [];
  const pts = names.map((n) => ({ n, p: d!.series[n].filter((q) => q[0] > now - SPAN - 4) }));
  const vals = pts.flatMap((s) => s.p.map((q) => q[1]));
  const lo = Math.min(line - 0.02, ...vals), hi = Math.max(line + 0.06, ...vals);
  const x = (t: number) => PL + (1 - (now - t) / SPAN) * (W - PL - PR);
  const y = (v: number) => PT + (1 - (v - lo) / (hi - lo || 1)) * (H - PT - PB);
  const stale = d ? now - d.updated > 15 : false;

  const tags = pts.filter((s) => s.p.length).map((s) => {
    const v = s.p[s.p.length - 1][1];
    return { n: s.n, v, y: y(v), c: COL[s.n] ?? COL[s.n.split(" ")[0]] ?? "#fff" };
  }).sort((a, b) => a.y - b.y);
  for (let i = 1; i < tags.length; i++) tags[i].y = Math.max(tags[i].y, tags[i - 1].y + 13);

  return (
    <section className="am-p pf-live">
      <div className="pf-live-h">
        <b>{title}</b>
        <span className="muted small">{what} · laatste 2 minuten · onder de groene lijn ({c1(line)}) mag de bot kopen</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="pf-live-svg" role="img" aria-label="Live prijzen van het goedkoopste paar per markt">
        {[0, 30, 60, 90, 120].map((k) => (
          <g key={k}>
            <line x1={x(now - k)} x2={x(now - k)} y1={PT} y2={H - PB} className="pf-grid" />
            <text x={x(now - k)} y={H - 6} className="pf-tick" textAnchor="middle">{k ? `−${k}s` : "nu"}</text>
          </g>
        ))}
        <rect x={PL} y={y(line)} width={W - PL - PR} height={Math.max(0, H - PB - y(line))} className="pf-zone" />
        <line x1={PL} x2={W - PR} y1={y(line)} y2={y(line)} className="pf-line" />
        <line x1={PL} x2={W - PR} y1={y(1)} y2={y(1)} className="pf-one" />
        <text x={PL + 4} y={y(1) - 4} className="pf-tick">$1</text>
        {pts.map((s) => {
          if (!s.p.length) return null;
          const c = COL[s.n] ?? COL[s.n.split(" ")[0]] ?? "#fff", dash = s.n.endsWith("15m") ? "5 3" : undefined;
          let dd = "";
          s.p.forEach((q, i) => { dd += i ? `H${x(q[0]).toFixed(1)}V${y(q[1]).toFixed(1)}` : `M${Math.max(PL, x(q[0])).toFixed(1)},${y(q[1]).toFixed(1)}`; });
          dd += `H${x(now).toFixed(1)}`;
          return <path key={s.n} d={dd} stroke={c} strokeDasharray={dash} className="pf-path" />;
        })}
        {tags.map((t) => (
          <text key={t.n} x={W - PR + 6} y={t.y + 4} fill={t.c} className="pf-tag">{t.n} {c1(t.v)}</text>
        ))}
        {!vals.length && <text x={W / 2} y={H / 2} textAnchor="middle" className="pf-tick">{err ? "server antwoordt niet…" : "wacht op prijzen…"}</text>}
      </svg>
      <div className="pf-chips">
        {tags.slice().sort((a, b) => a.v - b.v).map((t) => (
          <span key={t.n} className={`pf-chip ${t.v <= line ? "hit" : ""}`} style={{ ["--c" as string]: t.c }}>
            <b>{t.n}</b> {c1(t.v)} <em>{t.v <= line ? "koopzone" : `nog ${((t.v - line) * 100).toFixed(1).replace(".", ",")}¢ te duur`}</em>
          </span>
        ))}
      </div>
      <p className="muted small" style={{ margin: "6px 0 0" }}>{legend} {stale ? "Let op: de server heeft al even geen nieuwe prijzen gestuurd." : "Ververst elke 2 seconden."}</p>
    </section>
  );
}
