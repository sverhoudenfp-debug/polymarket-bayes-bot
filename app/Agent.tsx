"use client";
// "Bot-brein": een radar die laat zien hoe een strategie werkt (strategie 6 of 10, via `prof`).
// - De twee platforms sturen elke seconde prijzen (lichtpuntjes) naar de munten.
// - Hoe dichter een munt bij het midden staat, hoe goedkoper het paar: binnen de groene cirkel = onder de koopgrens = kans.
// - De buitenste ring is de klok van de ronde (rood stuk = stopzone).
// - Rechts typt het logboek mee wat de bot ziet en doet. Alles komt uit de echte live gegevens.
import { type CSSProperties, useEffect, useRef, useState } from "react";
import type { Prof } from "./strategies";
import { type A, type LiveState, type LTick, bestOf } from "./useLive";

type Cfg = { maxCombined: number; stopBefore: number; entryAfter: number; enabled: boolean };
const PM = "#43e5ff", KA = "#a98bff", HIT = "#3ddc97", BUY = "#ff5fa2";
const cents = (x: number, d = 1) => `${(x * 100).toFixed(d).replace(".", ",")}¢`;
const usd = (x: number) => `${x >= 0 ? "+" : "−"}$${Math.abs(x).toFixed(2)}`;
const hhmmss = (t: number) => new Date(t).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const hhmm = (t: number) => new Date(t).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });

type Blip = { r: number; tr: number; best: number | null; hit: boolean; bought: boolean; confirm: boolean; ping: number; seen: boolean; hold?: string; trail: [number, number][]; lastTrail: number };
type Packet = { a: A; from: 0 | 1; t0: number; dur: number; txt?: string; sum?: number; done?: boolean };
type Float = { a: A; t0: number; text: string; color: string };
type Burst = { a: A; t0: number; color: string };
type Line = { id: number; t: number; kind: "cmp" | "hit" | "buy" | "sys" | "warn"; coin?: A; text: string };

/** Afstand tot het midden: binnen 0,3 = onder de koopgrens; 0,3 → 0,95 = 0 tot 10¢ te duur. */
const radOf = (d: number | null) => d === null ? 1.1 : d <= 0 ? 0.1 + 0.2 * (1 - Math.min(1, -d / 0.04)) : 0.3 + 0.65 * Math.min(1, d / 0.1);
type Alert = { id: number; kind: "hit" | "buy" | "round"; title: string; sub: string; coin?: A };

/** Welke combinatie is het goedkoopst, en uit welke twee prijzen bestaat die? */
function legs(t: LTick, P: Prof) {
  const a = t.c_up_no, b = t.c_down_yes;
  if (a !== null && (b === null || Number(a) <= Number(b))) return { pm: "PM Omhoog", pmv: Number(t.pm_up_ask), k: `${P.k} ${P.kNo}`, kv: Number(t.k_no_ask), sum: Number(a) };
  if (b !== null) return { pm: "PM Omlaag", pmv: Number(t.pm_down_ask), k: `${P.k} ${P.kYes}`, kv: Number(t.k_yes_ask), sum: Number(b) };
  return null;
}

/** compact: rustige versie voor twee radars naast elkaar (geen logboek, tellers of zwevende tekst). */
export default function Agent({ live, cfg, prof, compact = false }: { live: LiveState; cfg: Cfg; prof: Prof; compact?: boolean }) {
  // per strategie (het component wordt opnieuw opgebouwd als je van strategie of venster wisselt)
  const P = prof, COINS = P.coins, COIN = P.coinMap, W15 = live.win || 900_000;
  const wrap = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const S = useRef({
    blips: Object.fromEntries(COINS.map((a) => [a, { r: 1.1, tr: 1.1, best: null, hit: false, bought: false, confirm: false, ping: 0, seen: false, trail: [] as [number, number][], lastTrail: 0 } as Blip])) as unknown as Record<A, Blip>,
    packets: [] as Packet[], bursts: [] as Burst[], floats: [] as Float[], flash: [0, 0] as [number, number], beat: 0, sent: [0, 0] as [number, number],
    stars: Array.from({ length: 70 }, () => [Math.random(), Math.random(), Math.random() * 0.6 + 0.2, Math.random() * Math.PI * 2] as [number, number, number, number]),
    scope: {} as Record<A, { t: number; v: number }[]>,
    seenTick: {} as Record<number, number>, fills: {} as Record<number, number>, hit: {} as Record<number, boolean>,
    start: 0, rr: 0, cfg, visible: true, dirty: true,
    lastFloat: {} as Record<string, number>, ret: { x: 0, y: 0, on: false }, fx: { t: 0, kind: "" as "" | "hit" | "buy" | "round" },
  });
  S.current.cfg = cfg;

  // ---------------------------------------------------------------- logboek
  const [lines, setLines] = useState<Line[]>([]);
  const [alert, setAlert] = useState<Alert | null>(null);
  const aid = useRef(1);
  const fire = (kind: Alert["kind"], title: string, sub: string, coin?: A) => {
    const id = aid.current++;
    setAlert({ id, kind, title, sub, coin });
    S.current.fx = { t: Date.now(), kind };
    setTimeout(() => setAlert((x) => (x && x.id === id ? null : x)), kind === "buy" ? 4200 : 3000);
  };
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
    const idle = P.idle ? P.idle.map((x) => () => x) : [
      () => `orderboeken van ${P.pm} en ${P.k} ververst`,
      () => P.gapRule ? `startprijzen ${P.pm} ↔ ${P.k} vergeleken: combinatie met "allebei verlies"-gebied geblokkeerd` : `startprijs ${P.pm} ↔ ${P.k} vergeleken: zelfde ronde`,
      () => "kosten van beide platforms meegerekend in de prijs per paar",
      () => `koopgrens ${cents(S.current.cfg.maxCombined, 0)} voor beide kanten samen — daaronder is winst vast`,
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
      if (s.start) {
        push({ kind: "sys", text: `── nieuwe ronde ${hhmm(live.start)}–${hhmm(live.start + W15)} · ${live.rounds.length} munten gekoppeld ──` }, true);
        fire("round", "Nieuwe ronde", `${hhmm(live.start)}–${hhmm(live.start + W15)} · radar gereset`);
        for (const a of COINS) s.blips[a].trail = [];
      }
      s.start = live.start;
    }
    let cmpDone = false;
    const order = [...COINS.slice(rr.current % COINS.length), ...COINS.slice(0, rr.current % COINS.length)];
    rr.current++;
    for (const a of order) {
      const r = live.rounds.find((x) => x.asset === a), b = s.blips[a];
      const tk = r ? live.ticks[r.id] ?? [] : [];
      const last = tk[tk.length - 1];
      const best = bestOf(last);
      b.best = best; b.seen = best !== null;
      b.bought = !!r?.fills?.length;
      b.confirm = !!r?.note?.includes("bevestiging");
      b.hold = r ? live.hold?.[r.id] : undefined;
      const d0 = best === null ? null : best - s.cfg.maxCombined, d = b.hold && d0 !== null ? Math.max(0.004, d0) : d0;   // mag niet: nooit in de koopzone tekenen
      b.hit = d !== null && d <= 1e-9;
      b.tr = radOf(d);
      s.scope[a] = tk.slice(-200).map((t) => ({ t: t.t, v: bestOf(t) })).filter((p): p is { t: number; v: number } => p.v !== null);
      if (!r) continue;
      // nieuwe prijsregels: lichtpuntjes van beide platforms
      const prev = s.seenTick[r.id] ?? 0;
      const fresh = tk.filter((t) => t.id > prev);
      if (fresh.length) {
        s.seenTick[r.id] = fresh[fresh.length - 1].id;
        if (prev) {
          const n = Math.min(3, fresh.length);
          for (let i = 0; i < n; i++) {
            const L = legs(fresh[fresh.length - n + i], P);
            const t1 = now + i * 260 + Math.random() * 120;
            s.packets.push({ a, from: 0, t0: t1, dur: 820, txt: L ? cents(L.pmv, 0) : undefined });
            s.packets.push({ a, from: 1, t0: t1 + 70, dur: 820, txt: L ? cents(L.kv, 0) : undefined, sum: L?.sum });
            s.sent[0]++; s.sent[1]++;
          }
          s.flash = [now, now + 90];
          s.beat = now;
          if (!cmpDone && last) {
            const L = live.hold?.[r.id] ? null : legs(last, P);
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
      if (b.hit && !was && !b.bought) {
        push({ kind: "hit", coin: a, text: P.hitText ? `◆ kans: paar voor ${cents(best!)} — ${P.hitText}` : `◆ gat gevonden: paar voor ${cents(best!)} — tweede controle…` }, true);
        fire("hit", P.hitText ? "Kans" : "Gat gevonden", `${COIN[a].n} · paar voor ${cents(best!)} · ${P.hitText ?? "tweede controle…"}`, a);
      }
      if (!b.hit && was && !b.bought) push({ kind: "warn", coin: a, text: P.goneText ?? "gat weer dicht voordat het 2× gezien werd — niet gekocht" });
      s.hit[r.id] = b.hit;
      // gekocht
      const nf = r.fills?.length ?? 0, pf = s.fills[r.id];
      if (pf !== undefined && nf > pf) {
        const f = r.fills![nf - 1];
        s.bursts.push({ a, t0: now, color: BUY });
        push({ kind: "buy", coin: a, text: `✓ GEKOCHT ${Math.round(f.pairs)} paren à ${cents(f.combined)} · verwacht ${usd(Number(f.net_expected))}` }, true);
        fire("buy", "Gekocht", `${COIN[a].n} · ${Math.round(f.pairs)} paren à ${cents(f.combined)} · verwacht ${usd(Number(f.net_expected))}`, a);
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
      const narrow = compact || W < 560;
      const cx = W / 2, cy = compact ? H / 2 + (W < 420 ? -14 : 4) : narrow ? H / 2 - 4 : H / 2, R = compact ? Math.min(H * 0.385, W * (W < 420 ? 0.345 : 0.37)) : Math.min(narrow ? H * 0.34 : H * 0.42, narrow ? W * 0.34 : W * 0.26);
      // platformknooppunten
      ctx.font = font(11.5, 700);
      const nw = [ctx.measureText(P.pm).width + 26, ctx.measureText(P.k).width + 26];
      const nodes: [number, number][] = narrow
        ? [[nw[0] / 2 + 8, 22], [W - nw[1] / 2 - 8, 22]]
        : [[Math.max(nw[0] / 2 + 14, cx - R - 170), cy], [Math.min(W - nw[1] / 2 - 14, cx + R + 170), cy]];
      const pos = (a: A) => {
        const b = s.blips[a], ang = COIN[a].ang + Math.sin(ts / 5200 + COIN[a].ang * 3) * 0.06;
        return [cx + Math.cos(ang) * b.r * R, cy + Math.sin(ang) * b.r * R] as const;
      };

      // sterrenveld dat langzaam voorbij drijft
      if (!reduced && !compact) for (const st of s.stars) {
        const px = ((st[0] - ts / (160000 / st[2])) % 1 + 1) % 1 * W, py = st[1] * H;
        ctx.globalAlpha = 0.12 + 0.22 * (0.5 + 0.5 * Math.sin(ts / 700 + st[3]));
        ctx.fillStyle = st[2] > 0.6 ? PM : "#c9d3de";
        ctx.fillRect(px, py, st[2] > 0.6 ? 1.6 : 1, st[2] > 0.6 ? 1.6 : 1);
      }
      ctx.globalAlpha = 1;
      // scanlijn die langzaam over het scherm loopt
      if (!reduced && !compact) {
        const sy = ((ts / 6000) % 1) * (H + 80) - 40;
        const sg = ctx.createLinearGradient(0, sy - 30, 0, sy + 2);
        sg.addColorStop(0, "rgba(67,229,255,0)"); sg.addColorStop(1, "rgba(67,229,255,.07)");
        ctx.fillStyle = sg; ctx.fillRect(0, sy - 30, W, 32);
        ctx.fillStyle = "rgba(67,229,255,.18)"; ctx.fillRect(0, sy + 1, W, 1);
      }

      // ringen + kruis
      ctx.lineWidth = 1;
      // prijsringen: hoe ver van het midden = hoeveel te duur
      for (const dd of [0.02, 0.05, 0.1]) {
        const rr2 = radOf(dd) * R;
        ctx.beginPath(); ctx.arc(cx, cy, rr2, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(67,229,255,${dd === 0.1 ? 0.2 : 0.09})`; ctx.stroke();
        ctx.font = font(compact ? 10.5 : 9.5, 600); ctx.fillStyle = compact ? "rgba(150,190,225,.75)" : "rgba(120,170,210,.55)"; ctx.textAlign = compact ? "center" : "left";
        ctx.fillText(cents(s.cfg.maxCombined + dd, 0), compact ? cx : cx + 5, compact ? cy + rr2 - 5 : cy - rr2 + 11);      // compact: onderaan, waar nooit een munt staat
      }
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.strokeStyle = "rgba(67,229,255,.22)"; ctx.stroke();
      ctx.strokeStyle = "rgba(67,229,255,.06)";
      ctx.beginPath(); ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy); ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R); ctx.stroke();
      // koopzone
      const kz = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.3);
      kz.addColorStop(0, "rgba(61,220,151,.16)"); kz.addColorStop(1, "rgba(61,220,151,.03)");
      ctx.fillStyle = kz; ctx.beginPath(); ctx.arc(cx, cy, R * 0.3, 0, Math.PI * 2); ctx.fill();
      ctx.setLineDash([4, 5]); ctx.strokeStyle = "rgba(61,220,151,.55)"; ctx.beginPath(); ctx.arc(cx, cy, R * 0.3, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
      ctx.font = font(compact ? 10.5 : 9.5, 700); ctx.fillStyle = "rgba(61,220,151,.9)"; ctx.textAlign = compact ? "center" : "left";
      ctx.fillText(compact ? cents(s.cfg.maxCombined, 0) : `${cents(s.cfg.maxCombined, 0)} koopzone`, compact ? cx : cx + 5, compact ? cy + R * 0.3 - 6 : cy - R * 0.3 + 11);
      // draaiende ringen (de "motor" van de bot)
      if (!reduced) {
        ctx.save(); ctx.translate(cx, cy);
        ctx.rotate(ts / 9000); ctx.setLineDash([2, 10]); ctx.strokeStyle = "rgba(67,229,255,.28)";
        ctx.beginPath(); ctx.arc(0, 0, R * 0.52, 0, Math.PI * 2); ctx.stroke();
        ctx.rotate(-ts / 4500); ctx.setLineDash([R * 0.35, R * 0.18]); ctx.lineWidth = 2; ctx.strokeStyle = "rgba(169,139,255,.18)";
        ctx.beginPath(); ctx.arc(0, 0, R * 0.96, 0, Math.PI * 2); ctx.stroke();
        ctx.restore(); ctx.setLineDash([]); ctx.lineWidth = 1;
      }
      // hartslag: elke keer dat er nieuwe prijzen binnenkomen
      const hb = (now - s.beat) / 1300;
      if (hb < 1 && !reduced) {
        ctx.strokeStyle = `rgba(67,229,255,${0.32 * (1 - hb)})`; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(cx, cy, R * (0.3 + 0.7 * hb), 0, Math.PI * 2); ctx.stroke(); ctx.lineWidth = 1;
      }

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
      for (const p of s.packets) if (!p.done && p.sum !== undefined && now - p.t0 >= p.dur) {
        p.done = true;
        // alleen tonen als de prijs echt veranderde (anders staat er steeds hetzelfde)
        if (s.lastFloat[p.a] !== undefined && Math.abs(s.lastFloat[p.a] - p.sum) < 0.0005) continue;
        s.lastFloat[p.a] = p.sum;
        const ok = p.sum <= s.cfg.maxCombined + 1e-9;
        if (!compact) s.floats.push({ a: p.a, t0: now, text: `= ${cents(p.sum)}`, color: ok ? HIT : "rgba(200,212,230,.85)" });
      }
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
        if (p.txt && !compact && k > 0.12 && k < 0.88) {
          const [x, y] = at(k);
          ctx.globalAlpha = Math.min(1, (k - 0.12) * 6, (0.88 - k) * 6) * 0.7;
          ctx.font = font(9.5, 600); ctx.fillStyle = col; ctx.textAlign = "center";
          ctx.fillText(p.txt, x, y - 7);
        }
        ctx.globalAlpha = 1;
      }

      // munten
      for (const a of COINS) {
        const b = s.blips[a];
        b.r += (b.tr - b.r) * (reduced ? 1 : 0.05);
        const [x, y] = pos(a), col = COIN[a].c;
        // staart: waar de munt de laatste seconden was (beweegt hij naar het midden, dan wordt hij goedkoper)
        if (now - b.lastTrail > 90) { b.trail.push([x, y]); b.lastTrail = now; if (b.trail.length > 34) b.trail.shift(); }
        if (b.trail.length > 2 && !reduced) {
          ctx.lineCap = "round";
          for (let i = 1; i < b.trail.length; i++) {
            ctx.strokeStyle = col; ctx.globalAlpha = (i / b.trail.length) * 0.45; ctx.lineWidth = 1 + (i / b.trail.length) * 2.2;
            ctx.beginPath(); ctx.moveTo(b.trail[i - 1][0], b.trail[i - 1][1]); ctx.lineTo(b.trail[i][0], b.trail[i][1]); ctx.stroke();
          }
          ctx.globalAlpha = 1; ctx.lineWidth = 1; ctx.lineCap = "butt";
        }
        // vergrendel-lijn vanuit het midden
        if (b.hit || b.bought) {
          ctx.setLineDash([5, 6]); ctx.lineDashOffset = reduced ? 0 : -ts / 25;
          ctx.strokeStyle = b.bought ? BUY : HIT; ctx.globalAlpha = 0.8;
          ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(x, y); ctx.stroke();
          ctx.setLineDash([]); ctx.lineDashOffset = 0; ctx.globalAlpha = 1;
        }
        // sweep raakt de munt → ping
        const ang = Math.atan2(y - cy, x - cx), diff = ((sw - ang) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
        if (!reduced && diff < 0.08 && now - b.ping > 1500) b.ping = now;
        const pk = (now - b.ping) / 900;
        if (pk < 1) { ctx.strokeStyle = col; ctx.globalAlpha = 1 - pk; ctx.beginPath(); ctx.arc(x, y, 8 + pk * 22, 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1; }
        const glow = ctx.createRadialGradient(x, y, 0, x, y, 26);
        glow.addColorStop(0, b.hit ? "rgba(61,220,151,.55)" : b.bought ? "rgba(255,95,162,.5)" : `${col}66`); glow.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(x, y, 26, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = b.seen && !(compact && b.hold) ? 1 : 0.4;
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
        ctx.fillText(b.bought ? "gekocht" : compact && b.hold ? "mag nu niet" : b.best === null ? (below ? "–" : "wacht op prijs") : b.hold && !below ? `${cents(b.best)} · mag nu niet` : cents(b.best), lx, ly + 13);
        ctx.globalAlpha = 1;
      }

      // vizier: volgt de munt die het dichtst bij een kans zit
      let bestA: A | null = null;
      for (const a of COINS) { const b = s.blips[a]; if (b.best !== null && !b.bought && !b.hold && (bestA === null || b.best < (s.blips[bestA].best ?? 9))) bestA = a; }
      if (bestA) {
        const [tx, ty] = pos(bestA), rt = s.ret;
        if (!rt.on) { rt.x = tx; rt.y = ty; rt.on = true; }
        rt.x += (tx - rt.x) * (reduced ? 1 : 0.12); rt.y += (ty - rt.y) * (reduced ? 1 : 0.12);
        const b = s.blips[bestA], gap = (b.best ?? 0) - s.cfg.maxCombined, col = gap <= 0 ? HIT : "#f5b83d";
        const sz = 22 + (reduced ? 0 : Math.sin(ts / 260) * 2), rot = reduced ? 0 : ts / 1400;
        ctx.save(); ctx.translate(rt.x, rt.y); ctx.rotate(rot);
        ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.globalAlpha = 0.9;
        for (let q = 0; q < 4; q++) {
          ctx.rotate(Math.PI / 2);
          ctx.beginPath(); ctx.moveTo(sz, sz - 8); ctx.lineTo(sz, sz); ctx.lineTo(sz - 8, sz); ctx.stroke();
        }
        ctx.restore(); ctx.globalAlpha = 1; ctx.lineWidth = 1;
        // label onder het vizier
        ctx.font = font(9.5, 700); ctx.textAlign = "center"; ctx.fillStyle = col;
        const lbl = gap <= 0 ? `KANS · ${cents(-gap)} onder grens` : `DICHTSTBIJ · nog ${cents(gap)}`;
        const tw2 = ctx.measureText(lbl).width + 12, ly2 = rt.y + sz + 18;
        ctx.fillStyle = "rgba(5,8,16,.85)"; ctx.fillRect(rt.x - tw2 / 2, ly2 - 11, tw2, 15);
        ctx.strokeStyle = col; ctx.globalAlpha = 0.6; ctx.strokeRect(rt.x - tw2 / 2, ly2 - 11, tw2, 15); ctx.globalAlpha = 1;
        ctx.fillStyle = col; ctx.fillText(lbl, rt.x, ly2);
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

      // zwevende uitkomsten "= 98,5¢"
      s.floats = s.floats.filter((f) => now - f.t0 < 1300);
      for (const f of s.floats) {
        const k = (now - f.t0) / 1300, [x, y] = pos(f.a);
        // naar buiten zweven (weg van het midden), zodat het niet over andere munten valt
        const dx = x - cx, dy = y - cy, dl = Math.hypot(dx, dy) || 1, ux = dx / dl, uy = dy / dl, dd = 26 + k * 24;
        ctx.globalAlpha = (k < 0.15 ? k / 0.15 : 1 - (k - 0.15) / 0.85) * 0.9;
        ctx.font = font(11, 700); ctx.fillStyle = f.color; ctx.textAlign = "center";
        ctx.fillText(f.text, x + ux * dd, y + uy * dd + 4);
      }
      ctx.globalAlpha = 1;

      // platformknoppen
      nodes.forEach(([nx, ny], i) => {
        const col = i ? KA : PM, lbl = i ? P.k : P.pm, fl = Math.max(0, 1 - (now - s.flash[i]) / 400);
        // zendmast-golven als er prijzen vertrekken
        if (!reduced) for (let w2 = 0; w2 < 2; w2++) {
          const k2 = (now - s.flash[i] - w2 * 180) / 900;
          if (k2 < 0 || k2 > 1) continue;
          ctx.strokeStyle = col; ctx.globalAlpha = (1 - k2) * 0.5;
          ctx.beginPath(); ctx.ellipse(nx, ny, nw[i] / 2 + 6 + k2 * 26, 13 + 6 + k2 * 18, 0, 0, Math.PI * 2); ctx.stroke();
          ctx.globalAlpha = 1;
        }
        ctx.font = font(11.5, 700);
        const tw = nw[i], h = 26;
        ctx.fillStyle = "rgba(10,14,24,.92)"; ctx.strokeStyle = col; ctx.lineWidth = 1 + fl;
        ctx.shadowColor = col; ctx.shadowBlur = 6 + fl * 16;
        ctx.beginPath(); ctx.roundRect(nx - tw / 2, ny - h / 2, tw, h, 8); ctx.fill(); ctx.stroke();
        ctx.shadowBlur = 0; ctx.lineWidth = 1;
        ctx.fillStyle = col; ctx.beginPath(); ctx.arc(nx - tw / 2 + 11, ny, 3 + fl * 1.5, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#e8eef7"; ctx.textAlign = "left"; ctx.fillText(lbl, nx - tw / 2 + 19, ny + 4);
        if (!narrow) {
          ctx.font = font(10, 500); ctx.fillStyle = "rgba(160,175,200,.7)"; ctx.textAlign = "center";
          ctx.fillText(`${s.sent[i].toLocaleString("nl-NL")} prijzen verstuurd`, nx, ny + 28);
        }
      });

      // midden: de "kern" van de bot, klopt mee met binnenkomende prijzen
      const pulse = Math.max(0, 1 - (now - s.beat) / 600);
      const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.12);
      core.addColorStop(0, `rgba(255,255,255,${0.75 + pulse * 0.25})`); core.addColorStop(0.35, `rgba(67,229,255,${0.45 + pulse * 0.4})`); core.addColorStop(1, "rgba(67,229,255,0)");
      ctx.fillStyle = core; ctx.beginPath(); ctx.arc(cx, cy, R * (0.1 + pulse * 0.03), 0, Math.PI * 2); ctx.fill();
      ctx.font = font(10, 700); ctx.fillStyle = "#05070d"; ctx.textAlign = "center"; ctx.fillText(P.core, cx, cy + 3.5);
      if (!reduced) for (let o = 0; o < 3; o++) {
        const oa = ts / (900 + o * 380) + (o * Math.PI * 2) / 3, orr = R * (0.15 + o * 0.025);
        ctx.fillStyle = o === 1 ? KA : PM; ctx.globalAlpha = 0.85;
        ctx.beginPath(); ctx.arc(cx + Math.cos(oa) * orr, cy + Math.sin(oa) * orr, 1.8, 0, Math.PI * 2); ctx.fill();
      }
      ctx.globalAlpha = 1;

      // klok in de hoek (HUD)
      const sec = Math.max(0, Math.floor(left / 1000));
      const hx = compact ? 14 : 26, hy = H - (compact ? 34 : 46);
      ctx.textAlign = "left";
      ctx.font = font(10, 600); ctx.fillStyle = "rgba(140,155,180,.85)"; ctx.fillText("EINDE RONDE OVER", hx, hy - 22);
      ctx.font = font(30, 700); ctx.fillStyle = inStop ? "#ff8f8f" : "#fff";
      ctx.fillText(`${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`, hx, hy + 6);
      ctx.font = font(10.5, 600); ctx.fillStyle = !s.cfg.enabled ? "#8a97ab" : inStop ? "#ff8f8f" : "rgba(61,220,151,.9)";
      ctx.fillText(!s.cfg.enabled ? "gepauzeerd" : inStop ? "stopzone · koopt niet meer" : compact ? "zoekt naar kansen" : "zoekt naar gaten", hx, hy + 22);
      // schermflits bij een kans, een aankoop of een nieuwe ronde
      const fk = (now - s.fx.t) / 1100;
      if (s.fx.kind && fk < 1) {
        const fc = s.fx.kind === "buy" ? "255,95,162" : s.fx.kind === "hit" ? "61,220,151" : "67,229,255";
        const vg = ctx.createRadialGradient(cx, cy, R * 0.6, cx, cy, Math.max(W, H) * 0.75);
        vg.addColorStop(0, `rgba(${fc},0)`); vg.addColorStop(1, `rgba(${fc},${0.28 * (1 - fk)})`);
        ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
        ctx.strokeStyle = `rgba(${fc},${0.7 * (1 - fk)})`; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(cx, cy, R * (0.2 + fk * 1.4), 0, Math.PI * 2); ctx.stroke(); ctx.lineWidth = 1;
      }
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
  const bests = live.rounds.flatMap((r) => (live.hold?.[r.id] ? [] : live.ticks[r.id] ?? [])).map(bestOf).filter((x): x is number => x !== null);
  const lowest = bests.length ? Math.min(...bests) : null;
  const chances = live.rounds.filter((r) => r.fills?.length).length;

  return (
    <div className="ag">
      <div className="ag-radar">
        <div ref={wrap} className="ag-cv"><canvas ref={cv} aria-label={`Radar: de bot vergelijkt elke seconde de prijzen van ${P.pm} en ${P.k} voor ${COINS.map((a) => COIN[a].n).join(", ")}`} role="img" /></div>
        {compact ? null : <div className="ag-hud">
          <div><span>prijscontroles</span><b>{checks.toLocaleString("nl-NL")}</b></div>
          <div><span>goedkoopste paar</span><b className={lowest !== null && lowest <= cfg.maxCombined ? "pos" : ""}>{lowest === null ? "–" : cents(lowest)}</b></div>
          <div><span>gekocht deze ronde</span><b className={chances ? "pos" : ""}>{chances} / {COINS.length}</b></div>
        </div>}
        {alert ? (
          <div key={alert.id} className={`ag-alert k-${alert.kind}`} role="status" style={alert.coin ? ({ "--c": COIN[alert.coin].c } as CSSProperties) : undefined}>
            <b data-t={alert.title}>{alert.title}</b><span>{alert.sub}</span>
          </div>
        ) : null}
        {compact ? null : <div className="ag-legend">
          <span><i style={{ background: PM }} />{P.pm}</span>
          <span><i style={{ background: KA }} />{P.k}</span>
          <span><i className="ring" />koopzone: paar onder {cents(cfg.maxCombined, 0)}</span>
          <span>ringen = hoeveel te duur · dichter bij het midden = goedkoper</span>
        </div>}
      </div>
      <div className={compact ? "ag-row een" : "ag-row"}>
        <Scope src={S} prof={P} kort={compact} />
        {compact ? null : <div className="ag-term" aria-label="Logboek van de bot">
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
        </div>}
      </div>
    </div>
  );
}

/** Oscilloscoop: het goedkoopste paar per munt in de laatste 2 minuten, schuift live mee. Onder de groene lijn = kans. */
function Scope({ src, prof, kort = false }: { kort?: boolean; src: { current: { scope: Record<A, { t: number; v: number }[]>; cfg: Cfg; visible: boolean } }; prof: Prof }) {
  const COINS = prof.coins, COIN = prof.coinMap;
  const box = useRef<HTMLDivElement>(null), cv = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = cv.current, wrap = box.current;
    if (!el || !wrap) return;
    const ctx = el.getContext("2d");
    if (!ctx) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let W = 0, H = 0, dpr = 1, raf = 0, lo = 0.94, hi = 1.06, last = 0;
    const size = () => {
      const r = wrap.getBoundingClientRect(); dpr = Math.min(2, window.devicePixelRatio || 1);
      W = Math.max(200, r.width); H = Math.max(80, r.height);
      el.width = Math.round(W * dpr); el.height = Math.round(H * dpr); el.style.width = `${W}px`; el.style.height = `${H}px`;
    };
    size();
    const ro = new ResizeObserver(size); ro.observe(wrap);
    const SPAN = 120_000, PL = 8, PR = 58, PT = 22, PB = 16;
    const draw = () => {
      const s = src.current, now = Date.now(), line = s.cfg.maxCombined;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
      const all = COINS.flatMap((a) => (s.scope[a] ?? []).filter((p) => p.t > now - SPAN).map((p) => p.v));
      const tlo = Math.min(line - 0.02, ...all), thi = Math.max(line + 0.05, ...all);
      lo += (tlo - lo) * (reduced ? 1 : 0.08); hi += (thi - hi) * (reduced ? 1 : 0.08);
      const x = (t: number) => PL + (1 - (now - t) / SPAN) * (W - PL - PR);
      const y = (v: number) => PT + (1 - (v - lo) / (hi - lo || 1)) * (H - PT - PB);
      // tijdraster
      ctx.font = `500 9.5px ui-monospace, monospace`; ctx.textAlign = "center";
      for (let k = 0; k <= 120; k += 30) {
        const gx = x(now - k * 1000);
        ctx.strokeStyle = "rgba(140,170,255,.07)"; ctx.beginPath(); ctx.moveTo(gx, PT); ctx.lineTo(gx, H - PB); ctx.stroke();
        ctx.fillStyle = "rgba(111,124,145,.9)"; ctx.fillText(k ? `−${k}s` : "nu", gx, H - 4);
      }
      // kanszone + koopgrens
      const ly = y(line);
      ctx.fillStyle = "rgba(61,220,151,.07)"; ctx.fillRect(PL, ly, W - PL - PR, H - PB - ly);
      ctx.setLineDash([4, 4]); ctx.strokeStyle = "rgba(61,220,151,.6)"; ctx.beginPath(); ctx.moveTo(PL, ly); ctx.lineTo(W - PR, ly); ctx.stroke(); ctx.setLineDash([]);
      // lijnen per munt
      const tags: { y: number; c: string; t: string }[] = [];
      ctx.save(); ctx.beginPath(); ctx.rect(PL, 0, W - PL - PR, H); ctx.clip();
      for (const a of COINS) {
        const pts = (s.scope[a] ?? []).filter((p) => p.t > now - SPAN - 5000);
        if (!pts.length) continue;
        ctx.strokeStyle = COIN[a].c; ctx.lineWidth = 1.8; ctx.shadowColor = COIN[a].c; ctx.shadowBlur = 6;
        ctx.beginPath();
        pts.forEach((p, i) => { const px = x(p.t), py = y(p.v); if (i) { ctx.lineTo(px, y(pts[i - 1].v)); ctx.lineTo(px, py); } else ctx.moveTo(px, py); });
        const lp = pts[pts.length - 1];
        ctx.lineTo(x(now), y(lp.v)); ctx.stroke(); ctx.shadowBlur = 0;
        ctx.fillStyle = COIN[a].c; ctx.beginPath(); ctx.arc(x(now), y(lp.v), 2.6, 0, Math.PI * 2); ctx.fill();
        tags.push({ y: y(lp.v), c: COIN[a].c, t: `${COIN[a].n} ${cents(lp.v, 1)}` });
      }
      ctx.restore(); ctx.lineWidth = 1;
      // labels rechts, niet over elkaar
      tags.sort((p, q) => p.y - q.y);
      for (let i = 1; i < tags.length; i++) tags[i].y = Math.max(tags[i].y, tags[i - 1].y + 12);
      const over = tags.length ? tags[tags.length - 1].y - (H - PB - 3) : 0;
      if (over > 0) for (const t of tags) t.y -= over;
      ctx.font = `700 9.5px "Chakra Petch", ui-sans-serif`; ctx.textAlign = "left";
      for (const t of tags) { ctx.fillStyle = t.c; ctx.fillText(t.t, W - PR + 5, t.y + 3); }
      if (!all.length) { ctx.fillStyle = "rgba(111,124,145,.9)"; ctx.textAlign = "center"; ctx.font = "500 11px ui-sans-serif"; ctx.fillText("wacht op prijzen…", W / 2, H / 2); }
    };
    const loop = (ts: number) => {
      raf = requestAnimationFrame(loop);
      if (!src.current.visible || document.hidden) return;
      if (ts - last < (reduced ? 1000 : 33)) return;
      last = ts; draw();
    };
    raf = requestAnimationFrame(loop);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [src]);
  return (
    <div className="ag-scope">
      <span className="ag-scope-t">{kort ? "goedkoopste paar · onder de groene lijn = kans" : "goedkoopste paar per munt · laatste 2 minuten · onder de groene lijn = kans"}</span>
      <div ref={box} className="ag-scope-cv"><canvas ref={cv} aria-hidden /></div>
    </div>
  );
}
