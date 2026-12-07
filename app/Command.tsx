"use client";
// Strategie 6 · 15 min Up/Down — het commandocentrum. Eén pagina met alles: saldo, live rondes, inzichten, trades,
// en onderaan de volledige detailweergave (grafieken per munt, bewijs per trade, schaduwteller).
import Link from "next/link";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { PnlChart } from "./Hero";
import XcBoard, { type XcCfg, type XcStats, type XRound } from "./XcBoard";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch { return null; }
}

type A = "btc" | "eth" | "sol" | "xrp";
const COINS: A[] = ["btc", "eth", "sol", "xrp"];
const COIN: Record<A, { n: string; full: string; c: string; g: string }> = {
  btc: { n: "BTC", full: "Bitcoin", c: "#f7931a", g: "₿" },
  eth: { n: "ETH", full: "Ether", c: "#8c8cff", g: "Ξ" },
  sol: { n: "SOL", full: "Solana", c: "#2fe0a8", g: "◎" },
  xrp: { n: "XRP", full: "XRP", c: "#c9d3de", g: "✕" },
};
export type SRow = { id: number; asset: A; start_ts: string; settled_at: string | null; pnl: number | null; invested: number | null; pairs: number | null; mismatch: boolean | null };
type LiveRound = { id: number; asset: A; status: string; pairs: number | null; net_expected: number | null; note: string | null; fills: unknown[] | null };
type LTick = { round_id: number; ts: string; c_up_no: number | null; c_down_yes: number | null };
type FeedRow = { id: number; asset: A; start_ts: string; status: string; pnl: number | null; net_expected: number | null; pairs: number | null; invested: number | null; updated_at: string };
type Shadow = { seen: number; full_ok: number; partial: number; gone: number; b_pnl: number; b_open: number };

const N = (x: unknown) => Number(x ?? 0);
const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ct = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(d)}¢`);
const W = 900_000;
const reduced = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** Getal dat soepel naar de nieuwe waarde telt. */
function Count({ v, fmt, ms = 900 }: { v: number; fmt: (x: number) => string; ms?: number }) {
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

function useNow(ms: number) {
  const [now, setNow] = useState(0);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

// ---------------------------------------------------------------- pagina

export default function Command({ stats: s0, cfg, initialRounds, initialSettled }: { stats: XcStats | null; cfg: XcCfg; initialRounds: XRound[]; initialSettled: SRow[] }) {
  const [stats, setStats] = useState(s0);
  const [settled, setSettled] = useState<SRow[]>(initialSettled);
  const [shadow, setShadow] = useState<Shadow | null>(null);
  const now = useNow(1000);
  useEffect(() => {
    const load = async () => {
      const [st, al, sh] = await Promise.all([
        get<XcStats[]>("pm_xu15_stats?select=*"),
        get<SRow[]>(`pm_xu15_rounds?select=id,asset,start_ts,settled_at,pnl,invested,pairs,mismatch&status=eq.settled&start_ts=gte.${encodeURIComponent(cfg.resetAt)}&order=settled_at.asc&limit=20000`),
        get<Shadow[]>("pm_xu15_shadow_stats?select=*"),
      ]);
      if (st?.[0]) setStats(st[0]);
      if (al) setSettled(al);
      if (sh?.[0]) setShadow(sh[0]);
    };
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [cfg.resetAt]);

  const s = stats ?? ({} as XcStats);
  const bank = N(s.bankroll ?? 100), bal = N(s.balance ?? bank), pnl = N(s.pnl);
  const pts = useMemo(() => { let c = 0; return settled.filter((r) => r.settled_at).map((r) => ({ t: Date.parse(r.settled_at!), v: (c += N(r.pnl)), d: N(r.pnl), label: `${COIN[r.asset]?.n ?? r.asset} · ronde ${new Date(r.start_ts).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}` })); }, [settled]);
  const stake = cfg.stake ? { mx: Math.max(5, Math.floor(bal * cfg.stake.pct * 100) / 100), big: Math.max(5, Math.floor(bal * cfg.stake.bigPct * 100) / 100) } : null;
  const live = cfg.enabled;
  const clock = now ? new Date(now).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";

  return (
    <main className="cx">
      <div className="cx-bg" aria-hidden />
      <header className="cx-top">
        <div className="cx-brand">
          <Mark />
          <div>
            <b>Strategie 6</b>
            <span>Polymarket US ⇄ Kalshi · 15 min Up/Down · nep-geld</span>
          </div>
        </div>
        <div className="cx-top-r">
          <span className={`cx-live ${live ? "on" : ""}`}><i />{live ? "Live" : "Gepauzeerd"}</span>
          <span className="cx-clock">{clock}</span>
          <Link href="/instellingen" className="cx-btn">Instellingen</Link>
        </div>
      </header>

      <section className="cx-hero cx-in" style={{ "--i": 0 } as CSSProperties}>
        <div className="cx-hero-l">
          <span className="cx-k">Saldo</span>
          <div className="cx-bal"><Count v={bal} fmt={(x) => usd(x)} ms={1400} /></div>
          <div className={`cx-delta ${pnl >= 0 ? "pos" : "neg"}`}>
            <Count v={pnl} fmt={(x) => usd(x, true)} ms={1400} />
            <span>{bank ? `${pnl >= 0 ? "+" : ""}${((pnl / bank) * 100).toFixed(1)}%` : ""} sinds start {usd(bank)}</span>
          </div>
          {stake ? (
            <div className="cx-stake">
              <span>Inzet groeit mee</span>
              <b><Count v={stake.mx} fmt={(x) => usd(x)} /></b><em>per munt per ronde</em>
              <b><Count v={stake.big} fmt={(x) => usd(x)} /></b><em>bij een grote kans</em>
            </div>
          ) : null}
        </div>
        <div className="cx-hero-r"><PnlChart pts={pts} accent="#ff5fa2" start={bank} /></div>
      </section>

      <Kpis s={s} settled={settled} now={now} />

      <LiveRound cfg={cfg} now={now} />

      <Insights settled={settled} now={now} shadow={shadow} />

      <Feed />

      <section className="cx-deep cx-in" style={{ "--i": 6 } as CSSProperties}>
        <div className="cx-h2"><span>Diepte</span><b>Grafieken per munt, bewijs per trade en de schaduwteller</b></div>
        <XcBoard venue="us" stats={stats} cfg={cfg} initialRounds={initialRounds} bare />
      </section>
    </main>
  );
}

function Mark() {
  return (
    <svg className="cx-mark" viewBox="0 0 40 40" aria-hidden>
      <defs><linearGradient id="cxm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#ff5fa2" /><stop offset="1" stopColor="#43e5ff" /></linearGradient></defs>
      <rect x="1.5" y="1.5" width="37" height="37" rx="11" fill="none" stroke="url(#cxm)" strokeWidth="1.6" />
      <path d="M11 25 L17 19 L21 23 L29 14" fill="none" stroke="url(#cxm)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="29" cy="14" r="2.6" fill="#43e5ff" />
    </svg>
  );
}

// ---------------------------------------------------------------- kerncijfers

function Kpis({ s, settled, now }: { s: XcStats; settled: SRow[]; now: number }) {
  const dayStart = useMemo(() => { const d = new Date(now || Date.now()); d.setHours(0, 0, 0, 0); return d.getTime(); }, [now]);
  const today = settled.filter((r) => r.settled_at && Date.parse(r.settled_at) >= dayStart);
  const todayPnl = today.reduce((a, r) => a + N(r.pnl), 0);
  const wins = N(s.wins), losses = N(s.losses), wr = wins + losses ? (wins / (wins + losses)) * 100 : 0;
  const invested = settled.reduce((a, r) => a + N(r.invested), 0), roi = invested ? (N(s.pnl) / invested) * 100 : 0;
  let streak = 0;
  for (let i = settled.length - 1; i >= 0; i--) { if (N(settled[i].pnl) > 0) streak++; else break; }
  const items: { k: string; v: number; f: (x: number) => string; sub: string; c?: string; bar?: number }[] = [
    { k: "Vandaag", v: todayPnl, f: (x) => usd(x, true), sub: `${today.length} trades sinds 00:00`, c: todayPnl >= 0 ? "pos" : "neg" },
    { k: "Trefkans", v: wr, f: (x) => `${x.toFixed(1)}%`, sub: `${wins} winst · ${losses} verlies`, bar: wr / 100 },
    { k: "Rendement op inzet", v: roi, f: (x) => `${x.toFixed(2)}%`, sub: `over ${usd(invested)} ingezet`, c: roi >= 0 ? "pos" : "neg" },
    { k: "Trades", v: N(s.traded), f: (x) => Math.round(x).toLocaleString("nl-NL"), sub: `${Math.round(N(s.pairs)).toLocaleString("nl-NL")} paren` },
    { k: "Paar incl. kosten", v: N(s.avg_all_in) * 100, f: (x) => `${x.toFixed(2)}¢`, sub: "gemiddeld betaald voor $1", c: "pos" },
    { k: "Winstreeks", v: streak, f: (x) => `${Math.round(x)}×`, sub: "op rij in de plus" },
    { k: "Kosten betaald", v: N(s.fees_paid), f: (x) => usd(x), sub: "Polymarket US + Kalshi" },
    { k: "Platforms oneens", v: N(s.mismatches), f: (x) => `${Math.round(x)}`, sub: `van ${N(s.compared).toLocaleString("nl-NL")} rondes`, c: N(s.mismatches_traded) ? "neg" : "" },
  ];
  return (
    <section className="cx-kpis cx-in" style={{ "--i": 1 } as CSSProperties}>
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

// ---------------------------------------------------------------- live ronde

function LiveRound({ cfg, now }: { cfg: XcCfg; now: number }) {
  const start = now ? Math.floor(now / W) * W : 0, left = start + W - now, done = now ? (now - start) / W : 0;
  const [rounds, setRounds] = useState<LiveRound[]>([]);
  const [ticks, setTicks] = useState<Record<number, LTick[]>>({});
  useEffect(() => {
    let stop = false;
    (async () => {
      while (!stop) {
        const st = new Date(Math.floor(Date.now() / W) * W).toISOString();
        const rs = await get<LiveRound[]>(`pm_xu15_rounds?select=id,asset,status,pairs,net_expected,note,fills&start_ts=eq.${encodeURIComponent(st)}`);
        if (rs) {
          setRounds(rs);
          if (rs.length) {
            const tk = await get<LTick[]>(`pm_xu15_ticks?select=round_id,ts,c_up_no,c_down_yes&round_id=in.(${rs.map((r) => r.id).join(",")})&order=id.desc&limit=${rs.length * 90}`);
            if (tk) {
              const g: Record<number, LTick[]> = {};
              for (const t of tk.reverse()) (g[t.round_id] ??= []).push(t);
              setTicks(g);
            }
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    })();
    return () => { stop = true; };
  }, []);
  const R = 46, C = 2 * Math.PI * R;
  const inStop = now && left <= cfg.stopBefore, beforeEntry = now && now - start < cfg.entryAfter;
  const phase = !cfg.enabled ? "Gepauzeerd" : inStop ? "Stopzone · niet meer kopen" : beforeEntry ? "Opstarten" : "Zoekt naar gaten";
  return (
    <section className="cx-live-p cx-in" style={{ "--i": 2 } as CSSProperties}>
      <div className="cx-scan" aria-hidden />
      <div className="cx-ring">
        <svg viewBox="0 0 120 120" aria-label="Tijd in deze ronde">
          <circle cx="60" cy="60" r={R} className="cx-ring-bg" />
          <circle cx="60" cy="60" r={R} className="cx-ring-stop" strokeDasharray={`${(cfg.stopBefore / W) * C} ${C}`} transform={`rotate(${-90 + (1 - cfg.stopBefore / W) * 360} 60 60)`} />
          <circle cx="60" cy="60" r={R} className={`cx-ring-fg ${inStop ? "stop" : ""}`} strokeDasharray={`${C}`} strokeDashoffset={`${C * (1 - done)}`} transform="rotate(-90 60 60)" />
        </svg>
        <div className="cx-ring-t">
          <b>{now ? `${Math.floor(Math.max(0, left) / 60000)}:${String(Math.floor((Math.max(0, left) % 60000) / 1000)).padStart(2, "0")}` : "–"}</b>
          <span>{start ? `${new Date(start).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}–${new Date(start + W).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}` : ""}</span>
        </div>
      </div>
      <div className="cx-live-r">
        <div className="cx-h2"><span>Nu live</span><b>{phase}</b><em>koopgrens ≤ {ct(cfg.maxCombined, 0)} voor een paar · elke seconde gecontroleerd</em></div>
        <div className="cx-pods">
          {COINS.map((a, i) => {
            const r = rounds.find((x) => x.asset === a), tk = r ? ticks[r.id] ?? [] : [];
            const best = (t?: LTick) => { const v = [t?.c_up_no, t?.c_down_yes].filter((x): x is number => x !== null && x !== undefined).map(Number); return v.length ? Math.min(...v) : null; };
            const last = best(tk[tk.length - 1]);
            const series = tk.map(best).filter((x): x is number => x !== null);
            const hit = last !== null && last <= cfg.maxCombined + 1e-9;
            const bought = !!r?.fills?.length;
            const waiting = r?.note?.includes("bevestiging");
            return (
              <div key={a} className={`cx-pod ${hit ? "hit" : ""} ${bought ? "bought" : ""}`} style={{ "--c": COIN[a].c, "--j": i } as CSSProperties}>
                <div className="cx-pod-h"><i>{COIN[a].g}</i><b>{COIN[a].n}</b><span className={`cx-chip ${bought ? "ok" : waiting ? "warn" : hit ? "ok" : ""}`}>{bought ? `${Math.round(N(r?.pairs))} paren` : waiting ? "bevestigen…" : hit ? "kans" : r ? "kijkt" : "–"}</span></div>
                <div className="cx-pod-v"><b>{ct(last)}</b><span>beste paar</span></div>
                <Spark vals={series} line={cfg.maxCombined} color={COIN[a].c} />
                <div className="cx-pod-f">{last === null ? "nog geen prijzen" : hit ? "onder de koopgrens" : `nog ${((last - cfg.maxCombined) * 100).toFixed(1)}¢ te duur`}{bought && r?.net_expected !== null ? ` · verwacht ${usd(N(r?.net_expected), true)}` : ""}</div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function Spark({ vals, line, color }: { vals: number[]; line: number; color: string }) {
  const w = 220, h = 46;
  if (vals.length < 2) return <svg className="cx-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden><line x1="0" x2={w} y1={h / 2} y2={h / 2} className="cx-spark-l" /></svg>;
  const lo = Math.min(line - 0.01, ...vals), hi = Math.max(line + 0.03, ...vals);
  const x = (i: number) => (i / (vals.length - 1)) * w, y = (v: number) => h - 3 - ((v - lo) / (hi - lo || 1)) * (h - 6);
  const d = vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return (
    <svg className="cx-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden>
      <rect x="0" y={y(line)} width={w} height={h - y(line)} className="cx-spark-zone" />
      <line x1="0" x2={w} y1={y(line)} y2={y(line)} className="cx-spark-l" />
      <path d={d} fill="none" stroke={color} strokeWidth="1.8" vectorEffect="non-scaling-stroke" />
      <circle cx={x(vals.length - 1)} cy={y(vals[vals.length - 1])} r="2.6" fill={color} />
    </svg>
  );
}

// ---------------------------------------------------------------- inzichten

function Insights({ settled, now, shadow }: { settled: SRow[]; now: number; shadow: Shadow | null }) {
  const hours = useMemo(() => {
    const h = Array.from({ length: 24 }, () => ({ pnl: 0, n: 0 }));
    for (const r of settled) { const k = new Date(r.start_ts).getHours(); h[k].pnl += N(r.pnl); h[k].n++; }
    return h;
  }, [settled]);
  const maxH = Math.max(0.01, ...hours.map((x) => Math.abs(x.pnl)));
  const bestHour = hours.reduce((b, x, i) => (x.pnl > hours[b].pnl ? i : b), 0);
  const days = useMemo(() => {
    const out: { d: number; pnl: number; n: number }[] = [];
    const base = new Date(now || Date.now()); base.setHours(0, 0, 0, 0);
    for (let i = 13; i >= 0; i--) out.push({ d: base.getTime() - i * 86400_000, pnl: 0, n: 0 });
    for (const r of settled) {
      if (!r.settled_at) continue;
      const t = new Date(r.settled_at); t.setHours(0, 0, 0, 0);
      const x = out.find((o) => o.d === t.getTime());
      if (x) { x.pnl += N(r.pnl); x.n++; }
    }
    return out;
  }, [settled, now]);
  const maxD = Math.max(0.01, ...days.map((x) => Math.abs(x.pnl)));
  const coins = COINS.map((a) => {
    const rs = settled.filter((r) => r.asset === a), w = rs.filter((r) => N(r.pnl) > 0).length;
    return { a, pnl: rs.reduce((s, r) => s + N(r.pnl), 0), n: rs.length, wr: rs.length ? w / rs.length : 0 };
  });
  const maxC = Math.max(0.01, ...coins.map((x) => Math.abs(x.pnl)));
  const top = [...settled].sort((a, b) => N(b.pnl) - N(a.pnl)).slice(0, 5);
  const worst = [...settled].sort((a, b) => N(a.pnl) - N(b.pnl)).slice(0, 3).filter((r) => N(r.pnl) < 0);
  const fmtT = (iso: string) => new Date(iso).toLocaleString("nl-NL", { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return (
    <section className="cx-ins cx-in" style={{ "--i": 3 } as CSSProperties}>
      <div className="cx-card cx-hours">
        <div className="cx-h2"><span>Uren van de dag</span><b>Beste uur: {String(bestHour).padStart(2, "0")}:00 – {String((bestHour + 1) % 24).padStart(2, "0")}:00</b><em>winst per uur waarin de ronde startte (jouw tijd)</em></div>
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

      <div className="cx-card cx-days">
        <div className="cx-h2"><span>Per dag</span><b>Laatste 14 dagen</b></div>
        <div className="cx-bars">
          {days.map((x) => (
            <div key={x.d} className="cx-bar" title={`${new Date(x.d).toLocaleDateString("nl-NL", { weekday: "long", day: "numeric", month: "short" })} · ${x.n} trades · ${usd(x.pnl, true)}`}>
              <i className={x.pnl >= 0 ? "pos" : "neg"} style={{ height: `${Math.max(x.n ? 4 : 0, (Math.abs(x.pnl) / maxD) * 100)}%` }} />
              <span>{new Date(x.d).toLocaleDateString("nl-NL", { day: "numeric" })}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="cx-card cx-coins">
        <div className="cx-h2"><span>Per munt</span><b>Waar komt de winst vandaan</b></div>
        {coins.map((c) => (
          <div key={c.a} className="cx-coin" style={{ "--c": COIN[c.a].c } as CSSProperties}>
            <b>{COIN[c.a].n}</b>
            <div className="cx-coin-bar"><i style={{ width: `${(Math.max(0, c.pnl) / maxC) * 100}%` }} /></div>
            <span className={c.pnl >= 0 ? "pos" : "neg"}>{usd(c.pnl, true)}</span>
            <em>{c.n} trades · {(c.wr * 100).toFixed(0)}% winst</em>
          </div>
        ))}
      </div>

      <div className="cx-card cx-best">
        <div className="cx-h2"><span>Toppers</span><b>Grootste winsten</b></div>
        <ol>{top.map((r) => <li key={r.id}><i style={{ color: COIN[r.asset]?.c }}>{COIN[r.asset]?.n}</i><span>{fmtT(r.start_ts)}</span><b className="pos">{usd(N(r.pnl), true)}</b></li>)}</ol>
        {worst.length ? <><div className="cx-h3">Grootste verliezen</div><ol>{worst.map((r) => <li key={r.id}><i style={{ color: COIN[r.asset]?.c }}>{COIN[r.asset]?.n}</i><span>{fmtT(r.start_ts)}</span><b className="neg">{usd(N(r.pnl), true)}</b></li>)}</ol></> : null}
      </div>

      <div className="cx-card cx-miss">
        <div className="cx-h2"><span>Gemiste flitsen</span><b>Gaten die maar 1 seconde bestonden</b></div>
        {shadow ? (
          <div className="cx-miss-g">
            <div><b><Count v={N(shadow.seen)} fmt={(x) => Math.round(x).toLocaleString("nl-NL")} /></b><span>keer 1× gezien</span></div>
            <div><b>{N(shadow.full_ok) + N(shadow.partial)}</b><span>na 1 s nog te krijgen</span></div>
            <div><b className={N(shadow.b_pnl) + N(shadow.b_open) >= 0 ? "pos" : "neg"}>{usd(N(shadow.b_pnl) + N(shadow.b_open), true)}</b><span>als je ze wél had gekocht</span></div>
          </div>
        ) : <div className="cx-muted">laden…</div>}
        <p className="cx-muted">De bot koopt pas als hij een gat 2× ziet. Deze teller laat zien wat die regel je bespaart.</p>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- trade-feed

function Feed() {
  const [rows, setRows] = useState<FeedRow[]>([]);
  const seen = useRef<Set<number> | null>(null);
  const [fresh, setFresh] = useState<Set<number>>(new Set());
  useEffect(() => {
    const load = async () => {
      const r = await get<FeedRow[]>("pm_xu15_rounds?select=id,asset,start_ts,status,pnl,net_expected,pairs,invested,updated_at&status=in.(entered,settled)&order=start_ts.desc,id.desc&limit=14");
      if (!r) return;
      if (seen.current) {
        const nw = new Set(r.filter((x) => !seen.current!.has(x.id)).map((x) => x.id));
        if (nw.size) { setFresh(nw); setTimeout(() => setFresh(new Set()), 4000); }
      }
      seen.current = new Set(r.map((x) => x.id));
      setRows(r);
    };
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);
  return (
    <section className="cx-feed cx-in" style={{ "--i": 4 } as CSSProperties}>
      <div className="cx-h2"><span>Trade-feed</span><b>Nieuwste trades</b><em>ververst elke 5 seconden</em></div>
      <ul>
        {rows.map((r) => {
          const v = r.status === "settled" ? N(r.pnl) : N(r.net_expected);
          return (
            <li key={r.id} className={`${fresh.has(r.id) ? "new" : ""} ${r.status}`} style={{ "--c": COIN[r.asset]?.c } as CSSProperties}>
              <i>{COIN[r.asset]?.g}</i>
              <b>{COIN[r.asset]?.n}</b>
              <span className="cx-f-t">{new Date(r.start_ts).toLocaleString("nl-NL", { weekday: "short", hour: "2-digit", minute: "2-digit" })}</span>
              <span className="cx-f-p">{Math.round(N(r.pairs))} paren · {r.invested && r.pairs ? ct(N(r.invested) / N(r.pairs), 1) : "–"} per paar</span>
              <span className={`cx-chip ${r.status === "settled" ? (v >= 0 ? "ok" : "bad") : "warn"}`}>{r.status === "settled" ? "afgewikkeld" : "wacht op uitslag"}</span>
              <b className={`cx-f-v ${v >= 0 ? "pos" : "neg"}`}>{r.status === "settled" ? "" : "≈ "}{usd(v, true)}</b>
            </li>
          );
        })}
        {!rows.length ? <li className="cx-muted">Nog geen trades.</li> : null}
      </ul>
    </section>
  );
}
