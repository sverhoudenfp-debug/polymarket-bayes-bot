"use client";
// "Bot-brein": een radar die laat zien hoe strategie 6 werkt.
// - De twee platforms (Polymarket US en Kalshi) sturen elke seconde prijzen (lichtpuntjes) naar de vier munten.
// - Hoe dichter een munt bij het midden staat, hoe goedkoper het paar: binnen de groene cirkel = onder de koopgrens = kans.
// - De buitenste ring is de klok van de ronde (rood stuk = stopzone).
// - Rechts typt het logboek mee wat de bot ziet en doet. Alles komt uit de echte live gegevens.
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { type A, type LiveState, type LTick, bestOf, W15 } from "./useLive";

type Cfg = { maxCombined: number; stopBefore: number; entryAfter: number; enabled: boolean };
const COINS: A[] = ["btc", "eth", "sol", "xrp"];
const COIN: Record<A, { n: string; c: string; ang: number }> = {
  btc: { n: "BTC", c: "#f7931a", ang: -2.36 }, eth: { n: "ETH", c: "#8c8cff", ang: -0.79 },
  sol: { n: "SOL", c: "#2fe0a8", ang: 0.79 }, xrp: { n: "XRP", c: "#c9d3de", ang: 2.36 },
};
const PM = "#43e5ff", KA = "#a98bff", HIT = "#3ddc97", BUY = "#ff5fa2";
const cents = (x: number, d = 1) => `${(x * 100).toFixed(d).replace(".", ",")}¢`;
const usd = (x: number) => `${x >= 0 ? "+" : "−"}$${Math.abs(x).toFixed(2)}`;
const hhmmss = (t: number) => new Date(t).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const hhmm = (t: number) => new Date(t).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });

type Blip = { r: number; tr: number; best: number | null; hit: boolean; bought: boolean; confirm: boolean; ping: number; seen: boolean };
type Packet = { a: A; from: 0 | 1; t0: number; dur: number };
type Burst = { a: A; t0: number; color: string };
type Line = { id: number; t: number; kind: "cmp" | "hit" | "buy" | "sys" | "warn"; coin?: A; text: string };

/** Welke combinatie is het goedkoopst, en uit welke twee prijzen bestaat die? */
function legs(t: LTick) {
  const a = t.c_up_no, b = t.c_down_yes;
  if (a !== null && (b === null || Number(a) <= Number(b))) return { pm: "PM Omhoog", pmv: Number(t.pm_up_ask), k: "Kalshi Nee", kv: Number(t.k_no_ask), sum: Number(a) };
  if (b !== null) return { pm: "PM Omlaag", pmv: Number(t.pm_down_ask), k: "Kalshi Ja", kv: Number(t.k_yes_ask), sum: Number(b) };
  return null;
}

export default function Agent({ live, cfg }: { live: LiveState; cfg: Cfg }) {
  const wrap = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const S = useRef({
    blips: Object.fromEntries(COINS.map((a) => [a, { r: 1.1, tr: 1.1, best: null, hit: false, bought: false, confirm: false, ping: 0, seen: false }])) as Record<A, Blip>,
    packets: [] as Packet[], bursts: [] as Burst[], flash: [0, 0] as [number, number],
    seenTick: {} as Record<number, number>, fills: {} as Record<number, number>, hit: {} as Record<number, boolean>,
    start: 0, rr: 0, cfg, visible: true, dirty: true,
  });
  S.current.cfg = cfg;

  // ---------------------------------------------------------------- logboek
  const [lines, setLines] = useState<Line[]>([]);
  const queue = useRef<Line[]>([]);
  const nid = useRef(1);
  const push = (l: Omit<Line, "id" | "t">, front = false) => {
    const x = { ...l, id: nid.current++, t: Date.now() };
    if (front) queue.current.unshift(x); else queue.current.push(x);
    // nooit achterlopen: oude vergelijkingsregels vallen weg als er te veel wachten
    while (queue.current.length > 6) {
      const i = queue.current.findIndex((q) => q.kind === "cmp");
      if (i < 0) break;
      queue.current.splice(i, 1);
    }
  };
  useEffect(() => {
    const t = setInterval(() => {
      const x = queue.current.shift();
      if (x) setLines((p) => [...p.slice(-8), { ...x, t: Date.now() }]);
    }, 420);
    return () => clearInterval(t);
  }, []);
  // rustige momenten: laat zien welke controles de bot steeds doet (deze doet hij echt)
  useEffect(() => {
    const idle = [
      () => "orderboeken van Polymarket US en Kalshi ververst",
      () => "startprijs Polymarket US ↔ Kalshi vergeleken: zelfde ronde",
      () => "kosten van beide platforms meegerekend in de prijs per paar",
      () => `koopgrens ${cents(S.current.cfg.maxCombined, 0)} voor Ja + Nee samen — daaronder is winst vast`,
      () => "beide kanten tegelijk kopen: welke kant ook wint, één paar betaalt $1 uit",
      () => `laatste ${Math.round(S.current.cfg.stopBefore / 60000)} min van een ronde: niet meer kopen`,
    ];
    let i = 0;
    const t = setInterval(() => { if (queue.current.length === 0) push({ kind: "sys", text: idle[i++ % idle.length]() }); }, 5200);
    return () => clearInterval(t);
  }, []);

  // ---------------------------------------------------------------- live gegevens → radar + logboek
  const rr = useRef(0);
  useEffect(() => {
    const s = S.current, now = Date.now();
    if (live.start && s.start !== live.start) {
      if (s.start) push({ kind: "sys", text: `── nieuwe ronde ${hhmm(live.start)}–${hhmm(live.start + W15)} · ${live.rounds.length} munten gekoppeld ──` }, true);
      s.start = live.start;
    }
    let cmpDone = false;
    const order = [...COINS.slice(rr.current % 4), ...COINS.slice(0, rr.current % 4)];
    rr.current++;
    for (const a of order) {
      const r = live.rounds.find((x) => x.asset === a), b = s.blips[a];
      const tk = r ? live.ticks[r.id] ?? [] : [];
      const last = tk[tk.length - 1];
      const best = bestOf(last);
      b.best = best; b.seen = best !== null;
      b.bought = !!r?.fills?.length;
      b.confirm = !!r?.note?.includes("bevestiging");
      const d = best === null ? null : best - s.cfg.maxCombined;
      b.hit = d !== null && d <= 1e-9;
      b.tr = d === null ? 1.1 : d <= 0 ? 0.1 + 0.2 * (1 - Math.min(1, -d / 0.04)) : 0.3 + 0.65 * Math.min(1, d / 0.1);
      if (!r) continue;
      // nieuwe prijsregels: lichtpuntjes van beide platforms
      const prev = s.seenTick[r.id] ?? 0;
      const fresh = tk.filter((t) => t.id > prev);
      if (fresh.length) {
        s.seenTick[r.id] = fresh[fresh.length - 1].id;
        if (prev) {
          const n = Math.min(3, fresh.length);
          for (let i = 0; i < n; i++) {
            s.packets.push({ a, from: 0, t0: now + i * 220 + Math.random() * 120, dur: 750 });
            s.packets.push({ a, from: 1, t0: now + i * 220 + 90 + Math.random() * 120, dur: 750 });
          }
          s.flash = [now, now + 90];
          if (!cmpDone && last) {
            const L = legs(last);
            if (L) {
              const diff = L.sum - s.cfg.maxCombined;
              push({ kind: "cmp", coin: a, text: `${L.pm} ${cents(L.pmv, 0)} + ${L.k} ${cents(L.kv, 0)} = ${cents(L.sum)}  ${diff > 0 ? `· ${cents(diff)} te duur` : "· ONDER DE GRENS"}` });
              cmpDone = true;
            }
          }
        }
      }
      // kans gevonden / verdwenen
      const was = s.hit[r.id] ?? false;
      if (b.hit && !was && !b.bought) push({ kind: "hit", coin: a, text: `◆ gat gevonden: paar voor ${cents(best!)} — tweede controle…` }, true);
      if (!b.hit && was && !b.bought) push({ kind: "warn", coin: a, text: "gat weer dicht voordat het 2× gezien werd — niet gekocht" });
      s.hit[r.id] = b.hit;
      // gekocht
      const nf = r.fills?.length ?? 0, pf = s.fills[r.id];
      if (pf !== undefined && nf > pf) {
        const f = r.fills![nf - 1];
        s.bursts.push({ a, t0: now, color: BUY });
        push({ kind: "buy", coin: a, text: `✓ GEKOCHT ${Math.round(f.pairs)} paren à ${cents(f.combined)} · verwacht ${usd(Number(f.net_expected))}` }, true);
      }
      s.fills[r.id] = nf;
    }
    s.dirty = true;
  }, [live]);

  // ---------------------------------------------------------------- tekenen
  useEffect(() => {
    const el = cv.current, box = wrap.current;
    if (!el || !box) return;
    const ctx = el.getContext("2d");
    if (!ctx) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let W = 0, H = 0, dpr = 1, raf = 0, lastDraw = 0;
    const size = () => {
      const r = box.getBoundingClientRect();
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = Math.max(280, r.width); H = Math.max(260, r.height);
      el.width = Math.round(W * dpr); el.height = Math.round(H * dpr);
      el.style.width = `${W}px`; el.style.height = `${H}px`;
      S.current.dirty = true;
    };
    size();
    const ro = new ResizeObserver(size); ro.observe(box);
    const io = new IntersectionObserver(([e]) => { S.current.visible = e.isIntersecting; }, { threshold: 0 });
    io.observe(box);
    const font = (px: number, w = 600) => `${w} ${px}px "Chakra Petch", ui-sans-serif, system-ui`;

    const draw = (ts: number) => {
      const s = S.current, now = Date.now();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const narrow = W < 560;
      const cx = W / 2, cy = narrow ? H / 2 + 16 : H / 2, R = Math.min(H * 0.4, narrow ? W * 0.34 : W * 0.3);
      // platformknooppunten
      ctx.font = font(11.5, 700);
      const nw = [ctx.measureText("Polymarket US").width + 26, ctx.measureText("Kalshi").width + 26];
      const nodes: [number, number][] = narrow
        ? [[nw[0] / 2 + 8, 22], [W - nw[1] / 2 - 8, 22]]
        : [[Math.max(nw[0] / 2 + 10, cx - R - 120), cy], [Math.min(W - nw[1] / 2 - 10, cx + R + 120), cy]];
      const pos = (a: A) => {
        const b = s.blips[a], ang = COIN[a].ang + Math.sin(ts / 5200 + COIN[a].ang * 3) * 0.06;
        return [cx + Math.cos(ang) * b.r * R, cy + Math.sin(ang) * b.r * R] as const;
      };

      // ringen + kruis
      ctx.lineWidth = 1;
      for (let i = 1; i <= 4; i++) {
        ctx.beginPath(); ctx.arc(cx, cy, (R * i) / 4, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(67,229,255,${i === 4 ? 0.22 : 0.08})`; ctx.stroke();
      }
      ctx.strokeStyle = "rgba(67,229,255,.06)";
      ctx.beginPath(); ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy); ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R); ctx.stroke();
      // koopzone
      const kz = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.3);
      kz.addColorStop(0, "rgba(61,220,151,.16)"); kz.addColorStop(1, "rgba(61,220,151,.03)");
      ctx.fillStyle = kz; ctx.beginPath(); ctx.arc(cx, cy, R * 0.3, 0, Math.PI * 2); ctx.fill();
      ctx.setLineDash([4, 5]); ctx.strokeStyle = "rgba(61,220,151,.55)"; ctx.beginPath(); ctx.arc(cx, cy, R * 0.3, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);

      // rondeklok rondom
      const start = s.start || Math.floor(now / W15) * W15, done = Math.min(1, (now - start) / W15), left = start + W15 - now;
      const RO = R + 14, a0 = -Math.PI / 2;
      for (let i = 0; i < 60; i++) {
        const ang = a0 + (i / 60) * Math.PI * 2, l = i % 5 === 0 ? 7 : 3;
        ctx.strokeStyle = i / 60 < done ? "rgba(67,229,255,.55)" : "rgba(140,170,255,.16)";
        ctx.beginPath(); ctx.moveTo(cx + Math.cos(ang) * (RO + 6), cy + Math.sin(ang) * (RO + 6)); ctx.lineTo(cx + Math.cos(ang) * (RO + 6 + l), cy + Math.sin(ang) * (RO + 6 + l)); ctx.stroke();
      }
      const stopF = s.cfg.stopBefore / W15;
      ctx.lineWidth = 3; ctx.lineCap = "round";
      ctx.strokeStyle = "rgba(255,107,107,.45)"; ctx.beginPath(); ctx.arc(cx, cy, RO, a0 + (1 - stopF) * Math.PI * 2, a0 + Math.PI * 2); ctx.stroke();
      const inStop = left <= s.cfg.stopBefore;
      ctx.strokeStyle = inStop ? "#ff6b6b" : PM; ctx.shadowColor = ctx.strokeStyle; ctx.shadowBlur = 10;
      ctx.beginPath(); ctx.arc(cx, cy, RO, a0, a0 + done * Math.PI * 2); ctx.stroke();
      ctx.shadowBlur = 0; ctx.lineWidth = 1; ctx.lineCap = "butt";

      // sweep
      const sw = reduced ? -0.6 : (ts / 3600) * Math.PI * 2;
      const wedge = 0.9;
      const anyCtx = ctx as CanvasRenderingContext2D & { createConicGradient?: (a: number, x: number, y: number) => CanvasGradient };
      if (anyCtx.createConicGradient && !reduced) {
        const g = anyCtx.createConicGradient(sw - wedge, cx, cy), f = wedge / (Math.PI * 2);
        g.addColorStop(0, "rgba(67,229,255,0)"); g.addColorStop(f * 0.98, "rgba(67,229,255,.20)"); g.addColorStop(f, "rgba(67,229,255,0)"); g.addColorStop(1, "rgba(67,229,255,0)");
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
      }
      if (!reduced) {
        ctx.strokeStyle = "rgba(67,229,255,.6)"; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(sw) * R, cy + Math.sin(sw) * R); ctx.stroke();
      }

      // verbindingen platform → radar
      ctx.setLineDash([2, 6]);
      nodes.forEach(([nx, ny], i) => { ctx.strokeStyle = i ? "rgba(169,139,255,.25)" : "rgba(67,229,255,.25)"; ctx.beginPath(); ctx.moveTo(nx, ny); ctx.lineTo(cx, cy); ctx.stroke(); });
      ctx.setLineDash([]);

      // lichtpuntjes (prijzen onderweg)
      s.packets = s.packets.filter((p) => now - p.t0 < p.dur);
      for (const p of s.packets) {
        const k = (now - p.t0) / p.dur;
        if (k < 0) continue;
        const [sx, sy] = nodes[p.from], [ex, ey] = pos(p.a);
        const mx = (sx + ex) / 2, my = Math.min(sy, ey) - 50;
        const at = (u: number) => [(1 - u) ** 2 * sx + 2 * (1 - u) * u * mx + u * u * ex, (1 - u) ** 2 * sy + 2 * (1 - u) * u * my + u * u * ey];
        const col = p.from ? KA : PM;
        for (let j = 5; j >= 0; j--) {
          const u = Math.max(0, k - j * 0.035), [x, y] = at(u);
          ctx.globalAlpha = (1 - j / 6) * 0.9; ctx.fillStyle = col;
          ctx.beginPath(); ctx.arc(x, y, j ? 1.6 : 2.6, 0, Math.PI * 2); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }

      // munten
      for (const a of COINS) {
        const b = s.blips[a];
        b.r += (b.tr - b.r) * (reduced ? 1 : 0.05);
        const [x, y] = pos(a), col = COIN[a].c;
        // sweep raakt de munt → ping
        const ang = Math.atan2(y - cy, x - cx), diff = ((sw - ang) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
        if (!reduced && diff < 0.08 && now - b.ping > 1500) b.ping = now;
        const pk = (now - b.ping) / 900;
        if (pk < 1) { ctx.strokeStyle = col; ctx.globalAlpha = 1 - pk; ctx.beginPath(); ctx.arc(x, y, 8 + pk * 22, 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1; }
        const glow = ctx.createRadialGradient(x, y, 0, x, y, 26);
        glow.addColorStop(0, b.hit ? "rgba(61,220,151,.55)" : b.bought ? "rgba(255,95,162,.5)" : `${col}66`); glow.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(x, y, 26, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = b.seen ? 1 : 0.35;
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = "#05070d"; ctx.lineWidth = 2; ctx.stroke(); ctx.lineWidth = 1;
        // vergrendeling bij een kans
        if (b.hit || b.bought) {
          const c2 = b.bought ? BUY : HIT, s2 = 15 + (reduced ? 0 : Math.sin(ts / 180) * 2), rot = reduced ? 0 : ts / 900;
          ctx.strokeStyle = c2; ctx.lineWidth = 2;
          for (let q = 0; q < 4; q++) {
            const aa = rot + (q * Math.PI) / 2;
            ctx.beginPath(); ctx.arc(x, y, s2, aa, aa + 0.6); ctx.stroke();
          }
          ctx.lineWidth = 1;
        }
        // label
        ctx.font = font(12, 700); ctx.fillStyle = "#fff";
        const below = narrow;
        ctx.textAlign = below ? "center" : x < cx ? "right" : "left";
        const lx = below ? Math.max(30, Math.min(W - 30, x)) : x + (x < cx ? -20 : 20), ly = below ? y + 24 : y - 2;
        ctx.fillText(COIN[a].n, lx, ly);
        ctx.font = font(11, 500); ctx.fillStyle = b.hit ? HIT : b.bought ? BUY : "rgba(200,212,230,.75)";
        ctx.fillText(b.bought ? "gekocht" : b.best === null ? (below ? "–" : "wacht op prijs") : cents(b.best), lx, ly + 13);
        ctx.globalAlpha = 1;
      }

      // koop-explosie
      s.bursts = s.bursts.filter((u) => now - u.t0 < 1600);
      for (const u of s.bursts) {
        const k = (now - u.t0) / 1600, [x, y] = pos(u.a);
        ctx.strokeStyle = u.color; ctx.globalAlpha = 1 - k; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(x, y, 10 + k * 70, 0, Math.PI * 2); ctx.stroke();
        for (let i = 0; i < 18; i++) {
          const aa = (i / 18) * Math.PI * 2, d = 12 + k * 60;
          ctx.fillStyle = u.color; ctx.beginPath(); ctx.arc(x + Math.cos(aa) * d, y + Math.sin(aa) * d, 2 * (1 - k) + 0.5, 0, Math.PI * 2); ctx.fill();
        }
        ctx.globalAlpha = 1; ctx.lineWidth = 1;
      }

      // platformknoppen
      nodes.forEach(([nx, ny], i) => {
        const col = i ? KA : PM, lbl = i ? "Kalshi" : "Polymarket US", fl = Math.max(0, 1 - (now - s.flash[i]) / 400);
        ctx.font = font(11.5, 700);
        const tw = nw[i], h = 26;
        ctx.fillStyle = "rgba(10,14,24,.92)"; ctx.strokeStyle = col; ctx.lineWidth = 1 + fl;
        ctx.shadowColor = col; ctx.shadowBlur = 6 + fl * 16;
        ctx.beginPath(); ctx.roundRect(nx - tw / 2, ny - h / 2, tw, h, 8); ctx.fill(); ctx.stroke();
        ctx.shadowBlur = 0; ctx.lineWidth = 1;
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(nx - tw / 2 + 11, ny, 3 + fl * 1.5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#e8eef7"; ctx.textAlign = "left"; ctx.fillText(lbl, nx - tw / 2 + 19, ny + 4);
      });

      // midden: klok
      ctx.textAlign = "center";
      ctx.font = font(Math.round(R * 0.2), 700); ctx.fillStyle = "#fff";
      const sec = Math.max(0, Math.floor(left / 1000));
      ctx.fillText(`${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`, cx, cy + R * 0.06);
      ctx.font = font(10.5, 600); ctx.fillStyle = inStop ? "#ff8f8f" : "rgba(61,220,151,.85)";
      ctx.fillText(!s.cfg.enabled ? "gepauzeerd" : inStop ? "stopzone" : "tot einde ronde", cx, cy + R * 0.06 + 16);
      s.dirty = false;
    };

    const loop = (ts: number) => {
      raf = requestAnimationFrame(loop);
      const s = S.current;
      if (!s.visible || document.hidden) return;
      if (reduced) { if (s.dirty || ts - lastDraw > 1000) { lastDraw = ts; draw(ts); } return; }
      draw(ts);
    };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); };
  }, []);

  // tellers voor onder de radar
  const all = live.rounds.flatMap((r) => live.ticks[r.id] ?? []);
  const checks = all.length;
  const bests = all.map(bestOf).filter((x): x is number => x !== null);
  const lowest = bests.length ? Math.min(...bests) : null;
  const chances = live.rounds.filter((r) => r.fills?.length).length;

  return (
    <div className="ag">
      <div className="ag-radar">
        <div ref={wrap} className="ag-cv"><canvas ref={cv} aria-label="Radar: de bot vergelijkt elke seconde de prijzen van Polymarket US en Kalshi voor BTC, ETH, SOL en XRP" role="img" /></div>
        <div className="ag-legend">
          <span><i style={{ background: PM }} />Polymarket US</span>
          <span><i style={{ background: KA }} />Kalshi</span>
          <span><i className="ring" />koopzone: paar onder {cents(cfg.maxCombined, 0)}</span>
          <span>dichter bij het midden = goedkoper</span>
        </div>
      </div>
      <div className="ag-side">
        <div className="ag-stats">
          <div><b>{checks.toLocaleString("nl-NL")}</b><span>prijscontroles deze ronde</span></div>
          <div><b className={lowest !== null && lowest <= cfg.maxCombined ? "pos" : ""}>{lowest === null ? "–" : cents(lowest)}</b><span>goedkoopste paar gezien</span></div>
          <div><b className={chances ? "pos" : ""}>{chances}</b><span>munten gekocht deze ronde</span></div>
        </div>
        <div className="ag-term" aria-label="Logboek van de bot">
          <div className="ag-term-h"><i /><i /><i /><span>bot-logboek · live</span></div>
          <ol>
            {lines.map((l, i) => (
              <li key={l.id} className={`k-${l.kind} ${i === lines.length - 1 ? "last" : ""}`} style={l.coin ? ({ "--c": COIN[l.coin].c } as CSSProperties) : undefined}>
                <time>{hhmmss(l.t)}</time>
                {l.coin ? <b>{COIN[l.coin].n}</b> : <b className="sys">SYS</b>}
                <span>{l.text}</span>
              </li>
            ))}
            {!lines.length ? <li className="k-sys last"><time>--:--:--</time><b className="sys">SYS</b><span>verbinden met de live prijzen…</span></li> : null}
          </ol>
        </div>
      </div>
    </div>
  );
}
