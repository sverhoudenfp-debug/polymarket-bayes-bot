"use client";
// Strategie 4 (Polymarket ↔ Kalshi), 6 (Polymarket US ↔ Kalshi) en 8 (Polymarket US ↔ Gemini): kruis-arbitrage 15 min —
// UP/DOWN tegenover JA/NEE op het tweede platform, zelfde munt en zelfde 15 minuten.
// Alleen-lezen weergave; ververst zichzelf (live prijzen elke seconde, geschiedenis ±8 s).
import { useEffect, useMemo, useRef, useState } from "react";
import { PF_BUFFER_DEFAULT, pfBuffer } from "./strategies";
import Hero from "./Hero";
import LiveChart from "./LiveChart";
import { useNewEvents } from "./Toasts";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

const W15 = 900_000;
export const XA = ["btc", "eth", "sol", "xrp", "doge", "hype", "bnb"] as const;
type A = (typeof XA)[number];
const AS: Record<A, { n: string; full: string; icon: string; c: string }> = {
  btc: { n: "BTC", full: "Bitcoin", icon: "₿", c: "#f7931a" }, eth: { n: "ETH", full: "Ethereum", icon: "Ξ", c: "#8c8cff" },
  sol: { n: "SOL", full: "Solana", icon: "◎", c: "#14f195" }, xrp: { n: "XRP", full: "XRP", icon: "✕", c: "#9aa5b1" },
  doge: { n: "DOGE", full: "Dogecoin", icon: "Ð", c: "#c2a633" }, hype: { n: "HYPE", full: "Hyperliquid", icon: "H", c: "#5ee6c8" },
  bnb: { n: "BNB", full: "BNB", icon: "◆", c: "#f3ba2f" },
};
type Lv = { price: number; size: number };
type Check = { rule: string; ok: boolean; detail: string };
type Combo = "pm_up_k_no" | "pm_down_k_yes";
export type Venue = "pm" | "us" | "gm" | "ll" | "pf" | "ox";
const usLink = (r: XRound) => `https://polymarket.us/event/${String(r.pm_slug ?? "").replace(/^cpc[a-z]*-/, "")}`;
// k = het tweede platform: Kalshi (4 en 6) of Gemini (8). gap = andere prijsbron → startprijs-controle tonen.
const VEN = {
  pm: { n: "4", pm: "Polymarket", short: "PM", t: "pm_xc15", assets: XA, accent: "#f5b83d", link: (r: XRound) => `https://polymarket.com/event/${r.pm_slug}`,
    k: "Kalshi", ks: "K", kLink: (a: A) => `https://kalshi.com/markets/kx${a}15m`, gap: true, kTarget: "Doelprijs Kalshi" },
  us: { n: "6", pm: "Polymarket US", short: "PM US", t: "pm_xu15", assets: ["btc", "eth", "sol", "xrp"] as A[], accent: "#ff7ab6", link: usLink,
    k: "Kalshi", ks: "K", kLink: (a: A) => `https://kalshi.com/markets/kx${a}15m`, gap: false, kTarget: "Doelprijs Kalshi" },
  gm: { n: "8", pm: "Polymarket US", short: "PM US", t: "pm_xg15", assets: ["btc", "eth", "sol", "xrp"] as A[], accent: "#2fd3c6", link: usLink,
    k: "Gemini", ks: "G", kLink: () => "https://www.gemini.com/predictions/crypto", gap: true, kTarget: "Startprijs Gemini (Lukka)" },
  // strategie 9 (test): Limitless heeft Up/Down in plaats van Ja/Nee
  ll: { n: "9", pm: "Polymarket", short: "PM", t: "pm_xl", assets: ["btc", "eth"] as A[], accent: "#9b8cff", link: (r: XRound) => `https://polymarket.com/event/${r.pm_slug}`,
    k: "Limitless", ks: "L", kLink: () => "https://limitless.exchange/", gap: false, kTarget: "Startprijs Limitless (Chainlink)", kYes: "UP", kNo: "DOWN" },
  // strategie 10 (test): predict.fun — andere bron (Chainlink BTC/USDT, Binance)
  pf: { n: "10", pm: "Polymarket", short: "PM", t: "pm_xp", assets: ["btc", "eth", "bnb"] as A[], accent: "#f0b90b", link: (r: XRound) => `https://polymarket.com/event/${r.pm_slug}`,
    k: "predict.fun", ks: "P", kLink: () => "https://predict.fun/", gap: true, kTarget: "Startprijs predict.fun (Binance via Chainlink)", kYes: "UP", kNo: "DOWN" },
  // strategie 11 (test): OmenX (kant A, Up/Down) ↔ Kalshi (kant B, Ja/Nee) — andere bron (Chainlink vs CF Benchmarks)
  ox: { n: "11", pm: "OmenX", short: "OmenX", t: "pm_xo", assets: ["btc", "eth", "sol"] as A[], accent: "#4f8cff",
    link: (r: XRound) => `https://www.omenx.com/trade?series=${r.asset}-15m&side=yes`,
    k: "Kalshi", ks: "K", kLink: (a: A) => `https://kalshi.com/markets/kx${a}15m`, gap: true, kTarget: "Doelprijs Kalshi (CF Benchmarks)" },
};
const kYN = (V: (typeof VEN)[Venue], x: string | null | undefined) => { const v = String(x ?? "").toLowerCase(); return "kYes" in V && v === "yes" ? V.kYes : "kNo" in V && v === "no" ? V.kNo : v.toUpperCase(); };
type Fill = {
  at: string; combo: Combo; pairs: number; pm_side: string; k_side: string; pm_shares: number; pm_avg: number; pm_cost: number; pm_fees: number; pm_levels: Lv[];
  k_shares: number; k_avg: number; k_cost: number; k_fees: number; k_levels: Lv[]; unwind_shares: number; unwind_proceeds: number; unwind_fees: number;
  combined: number; net_expected: number; k_delay_ms: number; simultaneous?: boolean; k_unwind_shares?: number; k_unwind_proceeds?: number;
};
export type XRound = { tf?: number; min_buffer_pct?: number | null; max_gap_pct?: number | null;
  id: number; asset: A; start_ts: string; end_ts: string; pm_slug: string | null; pm_fee_rate: number | null; pm_open_price: number | null;
  k_ticker: string | null; k_target: number | null; status: string; fills: Fill[]; pairs: number | null; invested: number | null; fees: number | null;
  net_expected: number | null; best_combined_seen: number | null; pm_winner: string | null; k_result: string | null; mismatch: boolean | null;
  payout: number | null; pnl: number | null; settled_at: string | null; note: string | null; audit: Check[] | null; updated_at: string;
};
type Tick = { id: number; round_id: number; ts: string; pm_up_ask: number | null; pm_down_ask: number | null; k_yes_ask: number | null; k_no_ask: number | null; c_up_no: number | null; c_down_yes: number | null; spot?: number | null };
export type XcStats = {
  reset_at: string; bankroll: number; balance: number; cash_free: number; rounds: number; traded: number; open_rounds: number; settled: number;
  wins: number; losses: number; pnl: number; expected_open: number; invested_settled: number; fees_paid: number; pairs: number; avg_all_in: number | null;
  best_combined: number | null; compared: number; mismatches: number; mismatches_traded: number;
};
export type XcCfg = { minBufferPct?: number; maxCombined: number; minNet: number; safety: number; maxUsd: number; maxGapPct: number; entryAfter: number; stopBefore: number; enabled: boolean; resetAt: string; winMs?: number;
  /** meegroeiende inzet (strategie 6 · 15 min): percentage van het saldo */
  stake?: { pct: number; bigPct: number } };

const N = (x: unknown) => Number(x ?? 0);
const ct = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(d)}¢`);
const usd = (x: number | null | undefined, sign = false) => {
  if (x === null || x === undefined) return "–";
  const v = Number(x), s = sign ? (v > 0 ? "+" : v < 0 ? "−" : "") : v < 0 ? "−" : "";
  return `${s}$${Math.abs(v).toFixed(2)}`;
};
const px = (v: number | null) => (v === null ? "–" : v >= 1000 ? `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : v >= 1 ? `$${v.toFixed(4)}` : `$${v.toFixed(6)}`);
const cls = (x: number | null | undefined) => (!x ? "" : Number(x) > 0 ? "pos" : "neg");
const et = (iso: string) => new Date(iso).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" });
const local = (iso: string) => new Date(iso).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const mmss = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

export default function XcBoard({ stats, cfg: cfg0, initialRounds, venue = "pm", tf = 15, bare = false }: { stats: XcStats | null; cfg: XcCfg; initialRounds: XRound[]; venue?: Venue; tf?: number; bare?: boolean }) {
  const V = VEN[venue], XA = V.assets;
  // vensterlengte: 15 min (standaard) of 5 min (strategie 8); alleen strategie 8 heeft een tf-kolom
  const W = tf * 60_000, cfg = useMemo(() => ({ ...cfg0, winMs: W }), [cfg0, W]);
  const hasTf = venue === "gm" || venue === "ll" || venue === "pf";
  const tfQ = hasTf ? `&tf=eq.${tf}` : "";
  const isTf = (r: XRound) => !hasTf || Number(r.tf ?? 15) === tf;
  const COMBO: Record<Combo, string> = { pm_up_k_no: `UP ${V.pm} + ${kYN(V, "no")} ${V.k}`, pm_down_k_yes: `DOWN ${V.pm} + ${kYN(V, "yes")} ${V.k}` };
  const [rounds, setRounds] = useState<XRound[]>(initialRounds);
  const [allSettled, setAllSettled] = useState<XRound[] | null>(null);
  const [ticks, setTicks] = useState<Record<number, Tick[]>>({});
  const [astat, setAstat] = useState<{ asset: A; traded: number; pnl: number; best_combined: number | null; mismatches: number; compared: number }[]>([]);
  const [now, setNow] = useState(0);
  const [sel, setSel] = useState<A>("btc");
  const lastId = useRef(0), ids = useRef<string>("");

  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, []);
  const merge = (top: XRound[]) => setRounds((prev) => {
    const m = new Map(prev.map((r) => [r.id, r]));
    for (const r of top) m.set(r.id, r);
    return [...m.values()].sort((a, b) => Date.parse(b.start_ts) - Date.parse(a.start_ts) || a.asset.localeCompare(b.asset)).slice(0, 400);
  });
  // snel: lopende rondes + koersen
  useEffect(() => {
    let stop = false;
    (async () => {
      while (!stop) {
        const start = new Date(Math.floor(Date.now() / W) * W).toISOString();
        const cur = await get<XRound[]>(`${V.t}_rounds?select=*&start_ts=eq.${encodeURIComponent(start)}${tfQ}`);
        if (cur) {
          merge(cur);
          const key = cur.map((r) => r.id).sort().join(",");
          if (key !== ids.current) { ids.current = key; lastId.current = 0; setTicks({}); }
          if (cur.length) {
            const nt = await get<Tick[]>(`${V.t}_ticks?select=*&round_id=in.(${key})&id=gt.${lastId.current}&order=id.asc&limit=2000`);
            if (nt?.length) {
              lastId.current = nt[nt.length - 1].id;
              setTicks((p) => { const n = { ...p }; for (const x of nt) n[x.round_id] = [...(n[x.round_id] ?? []), x].slice(-1100); return n; });
            }
          }
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    })();
    return () => { stop = true; };
  }, []);
  // traag: geschiedenis + per munt
  useEffect(() => {
    const slow = async () => {
      const [rs, as, al] = await Promise.all([
        get<XRound[]>(`${V.t}_rounds?select=*&start_ts=gte.${encodeURIComponent(cfg.resetAt)}&order=start_ts.desc&limit=400`),
        get<typeof astat>(`${V.t}_asset_stats?select=*`),
        // ALLE afgewikkelde trades sinds de start (alleen de velden voor de saldo-grafiek), zodat het saldo in het verleden exact klopt
        get<XRound[]>(`${V.t}_rounds?select=id,asset,start_ts,settled_at,pnl,mismatch${hasTf ? ",tf" : ""}&status=eq.settled&start_ts=gte.${encodeURIComponent(cfg.resetAt)}&order=settled_at.asc&limit=20000`),
      ]);
      if (rs) merge(rs);
      if (as) setAstat(as);
      if (al) setAllSettled(al);
    };
    slow();
    const t = setInterval(slow, 8000);
    return () => clearInterval(t);
  }, [cfg.resetAt]);

  const start = Math.floor(now / W) * W, left = start + W - now;
  const cur = useMemo(() => {
    const o = {} as Record<A, XRound | undefined>;
    for (const a of XA) o[a] = rounds.find((r) => r.asset === a && Date.parse(r.start_ts) === start && isTf(r));
    return o;
  }, [rounds, start]);
  const lastTick = Object.values(ticks).flat().reduce((m, t) => Math.max(m, Date.parse(t.ts)), 0);
  const live = cfg.enabled && lastTick > 0 && now - lastTick < 20_000;

  const evRounds = rounds.filter((r) => Date.parse(r.start_ts) >= Date.parse(cfg.resetAt));
  useNewEvents(evRounds, (r) => {
    const n = `${AS[r.asset].n} ${r.tf ?? 15} min`, out: [string, { kind: "buy" | "win" | "loss" | "warn"; title: string; sub?: string; value?: string }][] = [];
    (r.fills ?? []).forEach((f, i) => out.push([`${r.id}f${i}`, f.pairs > 0
      ? { kind: "buy", title: `${n}: ${f.pairs} paren gekocht`, sub: `${COMBO[f.combo]} · ${ct(f.pm_avg)} + ${ct(f.k_avg)} = ${ct(f.combined)}`, value: usd(f.net_expected, true) }
      : { kind: "warn", title: `${n}: andere kant niet gevuld`, sub: "teruggedraaid tegen de echte biedprijs", value: usd(f.net_expected, true) }]));
    if (r.status === "settled" && r.pnl !== null) out.push([`${r.id}s`, { kind: N(r.pnl) >= 0 ? "win" : "loss", title: `${n}: ${N(r.pnl) >= 0 ? "winst" : "verlies"}${r.mismatch ? " (platforms oneens)" : ""}`, sub: `${V.pm} ${String(r.pm_winner).toUpperCase()} · ${V.k} ${kYN(V, r.k_result)}`, value: usd(r.pnl, true) }]);
    return out;
  }, now > 0);
  if (!now) return <div className="w-boot"><span className="w-logo">{V.n}</span> Strategie laden…</div>;
  const s = stats ?? ({} as XcStats);
  const bank = N(s.bankroll ?? 1000);
  const roi = N(s.invested_settled) > 0 ? N(s.pnl) / N(s.invested_settled) : null;
  const facts = [
    { l: "Verwacht (open)", v: usd(N(s.expected_open), true), c: cls(N(s.expected_open)) },
    { l: "Trades", v: `${s.traded ?? 0} · ${Math.round(N(s.pairs))} paren` },
    { l: "Winst / verlies", v: `${s.wins ?? 0} / ${s.losses ?? 0}` },
    { l: "Paar incl. kosten", v: ct(s.avg_all_in, 2), c: s.avg_all_in !== null && N(s.avg_all_in) < 1 ? "pos" : "" },
    { l: "Kosten betaald", v: usd(N(s.fees_paid)) },
    { l: "Platforms oneens", v: N(s.compared) ? `${s.mismatches ?? 0} van ${s.compared}` : "–", c: N(s.mismatches_traded) ? "neg" : "" },
  ];
  void roi;
  const history = rounds.filter((r) => Date.parse(r.start_ts) >= Date.parse(cfg.resetAt) && (r.fills?.length || r.mismatch));
  // saldo-grafiek: alle afgewikkelde trades (volledige lijst); zolang die nog laadt, wat er al is
  const settled = (allSettled ? allSettled.filter((r) => r.settled_at) : rounds.filter((r) => r.status === "settled" && r.settled_at)).sort((a, b) => Date.parse(a.settled_at!) - Date.parse(b.settled_at!));

  return (
    <div className="w-board">
      {bare ? null : <Hero name={`${hasTf ? "Kruis 15 + 5 min" : "Kruis 15 min"} · ${V.pm} ↔ ${V.k}`} accent={V.accent} balance={N(s.balance ?? bank)} start={bank} pnl={N(s.pnl)} facts={facts}
        pts={(() => { let c = 0; return settled.map((r) => ({ t: Date.parse(r.settled_at!), v: (c += N(r.pnl)), d: N(r.pnl), label: `${AS[r.asset].n}${hasTf ? ` ${r.tf ?? 15}m` : ""} ${et(r.start_ts)} ET${r.mismatch ? " · platforms oneens" : ""}` })); })()} />}

      {cfg.stake && !bare ? (() => {
        const bal = N(s.balance ?? bank), mx = Math.max(5, Math.floor(bal * cfg.stake.pct * 100) / 100), big = Math.max(mx, Math.floor(bal * cfg.stake.bigPct * 100) / 100);
        return (
          <div className="ua-status stake-strip">
            <span><b>Inzet groeit mee</b> <span className="muted">met het saldo</span></span>
            <span>max <b className="num">{usd(mx)}</b> per munt per ronde <span className="muted">({Math.round(cfg.stake.pct * 100)}% van {usd(bal)})</span></span>
            <span>grote kans tot <b className="num">{usd(big)}</b> <span className="muted">({Math.round(cfg.stake.bigPct * 100)}%)</span></span>
          </div>
        );
      })() : null}

      {bare ? null : <div className="w-timer">
        <span className={`w-pill fixed ${live ? "ok" : cfg.enabled ? "warn" : "bad"}`}><i className={`w-dot ${live ? "live" : ""}`} />{!cfg.enabled ? "UIT" : live ? "LIVE" : "WACHT"}</span>
        <span>Venster <b className="num">{et(new Date(start).toISOString())}–{et(new Date(start + W).toISOString())} ET</b> <span className="muted">({local(new Date(start).toISOString()).slice(0, 5)} jouw tijd)</span></span>
        <div className="w-tbar"><i style={{ width: `${((W - left) / W) * 100}%` }} /><em style={{ left: `${(cfg.entryAfter / W) * 100}%` }} /><em className="stop" style={{ left: `${(1 - cfg.stopBefore / W) * 100}%` }} /></div>
        <b className="num w-left">{mmss(left)}</b>
      </div>}

      <div className="w-card">
        <div className="c-head"><span>Alle munten nu</span><span className="muted small">klik op een munt voor de grafiek</span></div>
        <div className="xc-table">
          <div className="xc-tr xc-th"><span>Munt</span><span className="hide-sm">{V.short} UP</span><span className="hide-sm">{V.short} DOWN</span><span className="hide-sm">{V.k} {kYN(V, "yes")}</span><span className="hide-sm">{V.k} {kYN(V, "no")}</span><span>UP + {kYN(V, "no")}</span><span>DOWN + {kYN(V, "yes")}</span><span className="hide-sm">{V.gap ? "Startprijzen" : "Bron"}</span><span className="hide-sm">Status</span></div>
          {XA.map((a) => {
            const r = cur[a], tk = r ? ticks[r.id] ?? [] : [], t = tk[tk.length - 1];
            const ok = (v: number | null | undefined) => (v !== null && v !== undefined && Number(v) <= cfg.maxCombined + 1e-9 ? "pos" : "");
            const gap = r?.pm_open_price && r.k_target ? ((Number(r.k_target) - Number(r.pm_open_price)) / Number(r.pm_open_price)) * 100 : null;
            return (
              <button key={a} className={`xc-tr ${sel === a ? "on" : ""}`} onClick={() => setSel(a)}>
                <span><i className="a-dot sm" style={{ background: AS[a].c }}>{AS[a].icon}</i> {AS[a].n}</span>
                <span className="num hide-sm">{ct(t?.pm_up_ask, 0)}</span><span className="num hide-sm">{ct(t?.pm_down_ask, 0)}</span>
                <span className="num hide-sm">{ct(t?.k_yes_ask, 0)}</span><span className="num hide-sm">{ct(t?.k_no_ask, 0)}</span>
                <b className={`num ${ok(t?.c_up_no)}`}>{ct(t?.c_up_no)}</b><b className={`num ${ok(t?.c_down_yes)}`}>{ct(t?.c_down_yes)}</b>
                <span className="small muted hide-sm">{!V.gap ? "zelfde (CF RTI)" : gap === null ? "–" : `${gap >= 0 ? "+" : ""}${gap.toFixed(3)}%`}</span>
                <span className="small hide-sm">{r?.fills?.length ? <span className="w-pill ok">{Math.round(N(r.pairs))} paren</span> : <span className="muted">{r ? "kijkt" : "–"}</span>}</span>
              </button>
            );
          })}
        </div>
      </div>

      <section className="x-grid">
        <Detail V={V} venue={venue} a={sel} r={cur[sel]} ticks={cur[sel] ? ticks[cur[sel]!.id] ?? [] : []} cfg={cfg} now={now} stat={astat.find((x) => x.asset === sel)} />
        <div className="w-col">
          <div className="w-card">
            <div className="c-head"><span>Per munt (sinds reset)</span></div>
            <div className="xc-mini">{XA.map((a) => { const x = astat.find((y) => y.asset === a); return (
              <div key={a}><b style={{ color: AS[a].c }}>{AS[a].n}</b><span className={`num ${cls(x?.pnl)}`}>{usd(N(x?.pnl), true)}</span><span className="muted small">{x?.traded ?? 0} trades · beste {ct(x?.best_combined)}</span><span className="muted small">oneens {x?.mismatches ?? 0}/{x?.compared ?? 0}</span></div>
            ); })}</div>
          </div>
        </div>
      </section>

      

      <div className="w-card">
        <div className="c-head"><span>Trades en afwijkingen</span><span className="muted small">klik voor bewijs per regel</span></div>
        <div className="w-hist">
          {history.map((r) => {
            const a = r.audit ?? [], bad = a.filter((x) => !x.ok).length;
            const st = r.status === "settled" ? [N(r.pnl) >= 0 ? "afgewikkeld · winst" : "afgewikkeld · verlies", N(r.pnl) >= 0 ? "ok" : "bad"] : r.status === "entered" ? ["wacht op uitslag", "warn"] : ["geen trade", "skip"];
            return (
              <details key={r.id} className="h-row">
                <summary>
                  <span className="num h-time"><i className="h-asset" style={{ color: AS[r.asset].c }}>{AS[r.asset].n}</i> {et(r.start_ts)}{hasTf ? <em className="h-tf">{r.tf ?? 15}m</em> : null}</span>
                  <span className={`w-pill ${st[1]}`}>{st[0]}{r.mismatch ? " · ⚠ oneens" : ""}</span>
                  <span className="h-legs small">{r.fills?.length ? r.fills.map((f) => f.pairs ? `${f.pairs}× ${f.combo === "pm_up_k_no" ? `UP+${kYN(V, "no")}` : `DOWN+${kYN(V, "yes")}`} ${ct(f.combined)}` : `${V.k} niet gevuld → teruggedraaid`).join(" · ") : "–"}</span>
                  <span className="num h-pair">{r.invested && r.pairs ? ct(N(r.invested) / N(r.pairs), 1) : "–"}</span>
                  <span className="small h-win">{r.pm_winner ? `${V.short} ${r.pm_winner.toUpperCase()} · ${V.ks} ${String(r.k_result ?? "?").toUpperCase()}` : ""}</span>
                  <span className={`num h-pnl ${cls(r.pnl ?? r.net_expected)}`}>{r.pnl !== null ? usd(r.pnl, true) : r.net_expected !== null ? <span className="muted">≈ {usd(r.net_expected, true)}</span> : ""}</span>
                  <span className={`small h-audit ${bad ? "neg" : a.length ? "pos" : "muted"}`}>{a.length ? (bad ? `✕ ${bad} fout` : `✓ ${a.length}/${a.length}`) : ""}</span>
                </summary>
                <div className="h-detail">
                  {(r.fills ?? []).map((f, i) => (
                    <div key={i} className="small" style={{ marginBottom: 6 }}>
                      <b>#{i + 1} {local(f.at)}</b> — {COMBO[f.combo]}: {V.short} {f.pm_shares} × {ct(f.pm_avg)} ({usd(f.pm_cost)} + {usd(f.pm_fees)} kosten) · {V.k} {f.k_shares} × {ct(f.k_avg)} ({usd(f.k_cost)} + {usd(f.k_fees)} kosten{f.simultaneous ? ", tegelijk verstuurd" : `, ${f.k_delay_ms} ms later`})
                      {f.unwind_shares ? <> · {f.unwind_shares} {V.short} terugverkocht voor {usd(f.unwind_proceeds)}</> : null}
                      {f.k_unwind_shares ? <> · {f.k_unwind_shares} {V.k} terugverkocht voor {usd(f.k_unwind_proceeds ?? 0)}</> : null} → verwacht {usd(f.net_expected, true)}
                    </div>
                  ))}
                  {a.length ? <ul className="w-checks">{a.map((x, i) => <li key={i} className={x.ok ? "ok" : "bad"}><b>{x.ok ? "✓" : "✕"} {x.rule}</b><span>{x.detail}</span></li>)}</ul> : null}
                  {r.mismatch && !r.fills?.length ? <div className="muted small">Geen trade, maar de platforms waren het oneens: {V.pm} {r.pm_winner?.toUpperCase()}, {V.k} {r.k_result?.toUpperCase()}.</div> : null}
                </div>
              </details>
            );
          })}
          {!history.length ? <div className="pad muted small">Nog geen trades sinds de reset. De bot koopt pas als een paar na alle kosten echt winst geeft.</div> : null}
        </div>
      </div>

    </div>
  );
}

function Detail({ V, venue, a, r, ticks, cfg, now, stat }: { V: (typeof VEN)[Venue]; venue: Venue; a: A; r?: XRound; ticks: Tick[]; cfg: XcCfg; now: number; stat?: { pnl: number; traded: number } }) {
  const t = ticks[ticks.length - 1];
  const start = r ? Date.parse(r.start_ts) : Math.floor(now / (cfg.winMs ?? W15)) * (cfg.winMs ?? W15);
  const gapPct = r?.pm_open_price && r.k_target ? ((Number(r.k_target) - Number(r.pm_open_price)) / Number(r.pm_open_price)) : null;
  const mbuf = r?.min_buffer_pct ?? cfg.minBufferPct ?? PF_BUFFER_DEFAULT;
  const comboOk = (c: Combo) => venue === "pf" ? (r?.pm_open_price && r?.k_target ? pfBuffer(c, r.pm_open_price, r.k_target, mbuf).ok : null) : !V.gap || venue === "ox" || gapPct === null ? null : c === "pm_up_k_no" ? -gapPct <= cfg.maxGapPct + 1e-12 : gapPct <= cfg.maxGapPct + 1e-12;
  return (
    <div className="w-card live">
      <div className="lr-head">
        <div className="lr-asset">
          <span className="a-icon" style={{ background: AS[a].c }}>{AS[a].icon}</span>
          <div>
            <div className="lr-title">{AS[a].full} <span className="muted">15 min · {V.pm} ↔ {V.k}</span></div>
            <div className="lr-sub">{r?.pm_slug ? <a href={V.link(r)} target="_blank" rel="noreferrer">{V.pm} ↗</a> : "–"} · {r?.k_ticker ? <a href={V.kLink(a)} target="_blank" rel="noreferrer">{V.k} ↗</a> : "–"} · {venue === "ox" ? "OmenX-kosten 0,4% + 5% van de winst" : venue !== "pm" ? `kosten Θ ${N(r?.pm_fee_rate)}` : `PM-kosten ${Math.round(N(r?.pm_fee_rate) * 100)}%`}</div>
          </div>
        </div>
        <div className="lr-stat"><b className={`num ${cls(stat?.pnl)}`}>{usd(N(stat?.pnl), true)}</b><span className="muted small">{stat?.traded ?? 0} trades</span></div>
      </div>

      <div className="xc-ref">
        <div><span className="muted small">Startprijs {V.pm}{venue === "gm" ? " (CF)" : ""}</span><b className="num">{px(r?.pm_open_price ?? null)}</b></div>
        <div><span className="muted small">{V.kTarget}</span><b className="num">{px(r?.k_target ?? null)}</b></div>
        {!V.gap ? <div><span className="muted small">Bron</span><b className="pos">zelfde index</b></div>
          : <div><span className="muted small">Verschil</span><b className={`num ${gapPct !== null && Math.abs(gapPct) <= cfg.maxGapPct ? "pos" : gapPct !== null ? "neg" : ""}`}>{gapPct === null ? "–" : `${gapPct >= 0 ? "+" : ""}${(gapPct * 100).toFixed(3)}%`}</b></div>}
      </div>

      <div className="w-tiles">
        {(["pm_up_k_no", "pm_down_k_yes"] as Combo[]).map((c) => {
          const pmP = c === "pm_up_k_no" ? t?.pm_up_ask : t?.pm_down_ask, kP = c === "pm_up_k_no" ? t?.k_no_ask : t?.k_yes_ask;
          const sum = c === "pm_up_k_no" ? t?.c_up_no : t?.c_down_yes;
          const inside = sum !== null && sum !== undefined && Number(sum) <= cfg.maxCombined + 1e-9;
          const allowed = comboOk(c);
          return (
            <div key={c} className={`w-tile ${c === "pm_up_k_no" ? "up" : "down"} ${inside && allowed !== false ? "target" : ""}`}>
              <div className="t-top"><span className="t-side">{c === "pm_up_k_no" ? `▲ UP ${V.short} + ▼ ${kYN(V, "no")} ${V.k}` : `▼ DOWN ${V.short} + ▲ ${kYN(V, "yes")} ${V.k}`}</span></div>
              <div className="t-ask num">{ct(sum)}</div>
              <div className="t-lbl">{ct(pmP)} + {ct(kP)} · grens ≤ {ct(cfg.maxCombined)}</div>
              <div className={`t-badge ${inside ? "" : "tgt"}`}>{allowed === false ? (venue === "pf" ? "⛔ overgeslagen: te weinig buffer tussen de startprijzen" : "⛔ startprijzen ongunstig voor deze combinatie (kan aan beide kanten verliezen)") : inside ? "✓ binnen de grens — bot rekent kosten na" : sum ? `nog ${((Number(sum) - cfg.maxCombined) * 100).toFixed(1)}¢ te duur` : "wacht op prijzen"}</div>
            </div>
          );
        })}
      </div>

      {venue === "pf" || venue === "ll" || venue === "ox"
        ? <StartGap r={r} pmName={V.pm} kn={V.k} minBuffer={venue === "pf" ? mbuf : null} />
        : <SpotChart ticks={ticks} start={start} cfg={cfg} r={r} a={a} pmName={V.pm} kn={V.k} cfFirst={venue === "gm"} />}
      <Chart blk={venue === "pf" ? (["pm_up_k_no", "pm_down_k_yes"] as Combo[]).filter((c) => comboOk(c) === false) : []} pmName={V.pm} kn={V.k} ky={kYN(V, "yes")} kno={kYN(V, "no")} ticks={ticks} start={start} cfg={cfg} now={now} fills={r?.fills ?? []} a={a} />
      <PlatformChart ticks={ticks} start={start} cfg={cfg} a={a} pmName={V.pm} kn={V.k} ky={kYN(V, "yes")} kno={kYN(V, "no")} short={V.short} fills={r?.fills ?? []} />
      <div className="w-calc">
        {r?.fills?.length ? r.fills.map((f, i) => (
          <div key={i} className="w-calcgrid done">
            <div><span className="muted">{V.short} {f.pm_side.toUpperCase()}</span><b className="num">{ct(f.pm_avg)}</b></div><div className="op">+</div>
            <div><span className="muted">{V.k} {f.k_side.toUpperCase()}</span><b className="num">{ct(f.k_avg)}</b></div><div className="op">=</div>
            <div><span className="muted">{f.pairs} paren</span><b className="num">{ct(f.combined)}</b></div><div className="op">→</div>
            <div><span className="muted">verwacht na kosten</span><b className={`num ${cls(f.net_expected)}`}>{usd(f.net_expected, true)}</b></div>
          </div>
        )) : <div className="w-note muted">{r?.note ?? "Kijkt mee. Koopt alleen als een paar na alle kosten echt winst geeft."}</div>}
        {r?.status === "settled" ? <div className={cls(r.pnl)}>Uitslag: {V.pm} {r.pm_winner?.toUpperCase()}, {V.k} {r.k_result?.toUpperCase()}{r.mismatch ? " (⚠ oneens)" : ""} → {usd(r.pnl, true)}</div> : null}
      </div>
    </div>
  );
}

const fmtUsd = (v: number) => v >= 1000 ? `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : v >= 10 ? `$${v.toFixed(3)}` : `$${v.toFixed(4)}`;

/**
 * Platforms met een andere prijsbron (geen live koers beschikbaar): de twee startprijzen naast elkaar, hoe groot het gat is,
 * en welke combinatie in dat gat aan beide kanten zou verliezen (bij strategie 10 wordt die geblokkeerd).
 */
function StartGap({ r, pmName, kn, minBuffer }: { r?: XRound; pmName: string; kn: string; minBuffer: number | null }) {
  const S = r?.pm_open_price ? Number(r.pm_open_price) : null, T = r?.k_target ? Number(r.k_target) : null;
  const gap = S && T ? T - S : null, pct = gap !== null && S ? (gap / S) * 100 : null;
  const upName = `UP ${pmName} + DOWN ${kn}`, dnName = `DOWN ${pmName} + UP ${kn}`;
  const lose = gap === null || gap === 0 ? null : gap > 0 ? dnName : upName;
  const win = gap === null || gap === 0 ? null : gap > 0 ? upName : dnName;
  const lo = S !== null && T !== null ? Math.min(S, T) : null, hi = S !== null && T !== null ? Math.max(S, T) : null;
  const need = minBuffer !== null && S ? minBuffer * S : null;
  const bU = minBuffer !== null && S && T ? pfBuffer("pm_up_k_no", S, T, minBuffer) : null, bD = minBuffer !== null && S && T ? pfBuffer("pm_down_k_yes", S, T, minBuffer) : null;
  const okName = bU?.ok ? upName : bD?.ok ? dnName : null;
  return (
    <div className="sg">
      <div className="sg-h"><b>Startprijzen</b> <span className="muted">· {pmName} en {kn} gebruiken een andere prijsbron</span></div>
      <div className="sg-row">
        <div><span className="muted small">{pmName}</span><b className="num">{S === null ? "–" : fmtUsd(S)}</b></div>
        <div><span className="muted small">{kn}</span><b className="num">{T === null ? "–" : fmtUsd(T)}</b></div>
        <div><span className="muted small">verschil{need !== null ? ` (nodig ≥ ${fmtUsd(need)})` : ""}</span><b className={`num ${minBuffer !== null ? (okName ? "pos" : "neg") : ""}`}>{gap === null ? "–" : `${gap >= 0 ? "+" : "−"}${fmtUsd(Math.abs(gap))} (${Math.abs(pct!).toFixed(4)}%)`}</b></div>
      </div>
      {lo !== null && hi !== null && gap !== 0 ? (
        <div className="sg-bar" aria-hidden><i className="sg-l" /><i className="sg-gap" /><i className="sg-r" /><em className="sg-a">{fmtUsd(lo)}</em><em className="sg-b">{fmtUsd(hi)}</em></div>
      ) : null}
      <p className="small">
        {gap === null ? "Wacht op de startprijs van beide platforms — tot die er zijn koopt de bot niets."
          : <>{gap !== 0 ? <>Eindigt de koers tussen deze twee prijzen, dan verliest <b className="neg">{lose}</b> aan beide kanten en wint <b className="pos">{win}</b> juist aan beide kanten. </> : null}
            {minBuffer !== null ? (okName
              ? <>Buffer voor <b className="pos">{okName}</b>: {fmtUsd(Math.abs(gap))} — genoeg (nodig ≥ {fmtUsd(need!)}), dus die mag. De andere combinatie wordt overgeslagen.</>
              : <>Het verschil is kleiner dan de nodige buffer van {fmtUsd(need!)}: <b className="neg">beide combinaties overgeslagen</b>. De prijzen liggen ongewoon dicht bij elkaar; dan kan het verschil tijdens de ronde terugspringen.</>) : null}</>}
      </p>
    </div>
  );
}

/** De echte koers (CF Benchmarks-index, per seconde) tegenover de startprijs: boven = UP wint, onder = DOWN wint. */
function SpotChart({ ticks, start, cfg, r, a, pmName, kn, cfFirst }: { ticks: Tick[]; start: number; cfg: XcCfg; r?: XRound; a: A; pmName: string; kn: string; cfFirst?: boolean }) {
  const pts = ticks.filter((t) => t.spot !== null && t.spot !== undefined && Number(t.spot) > 0).map((t) => ({ t: Date.parse(t.ts), v: Number(t.spot) }));
  const kT = r?.k_target !== null && r?.k_target !== undefined ? Number(r.k_target) : null;
  const pmT = r?.pm_open_price !== null && r?.pm_open_price !== undefined ? Number(r.pm_open_price) : null;
  // de koers is de CF-index: bij Gemini (andere bron) is de CF-startprijs de hoofdlijn en de Gemini-startprijs de tweede lijn
  const target = cfFirst ? pmT : kT, pmStart = cfFirst ? kT : pmT, otherName = cfFirst ? `${kn} (Lukka)` : pmName;
  const last = pts[pts.length - 1]?.v ?? null;
  const diff = last !== null && target !== null ? last - target : null;
  const lines = [] as { v: number; label: string; color: string; align?: "start" | "end" }[];
  if (target !== null) lines.push({ v: target, label: `startprijs ${fmtUsd(target)}`, color: "#f5b83d" });
  if (pmStart !== null && target !== null && Math.abs(pmStart - target) / target > 0.00002) lines.push({ v: pmStart, label: `start ${otherName} ${fmtUsd(pmStart)}`, color: "#8c8cff", align: "start" });
  const span = Math.max(...[...pts.map((p) => Math.abs(p.v - (target ?? p.v))), (target ?? last ?? 1) * 0.0004]) * 2.2;
  return (
    <LiveChart height={190} spec={{
      start, win: (cfg.winMs ?? W15) / 1000, free: true, minSpan: span, fmt: fmtUsd, series: [{ key: `sp${a}`, label: `koers ${AS[a].n}`, color: AS[a].c, pts, fill: false }],
      lines, zones: [{ from: start + (cfg.winMs ?? W15) - cfg.stopBefore, to: start + (cfg.winMs ?? W15), color: "rgba(255,92,92,.06)" }],
      empty: "Koers van deze munt is niet beschikbaar (alleen BTC, ETH, SOL en XRP)",
      title: <><b>Koers {AS[a].n}</b> <span className="muted">· CF Benchmarks-index tegenover de startprijs</span> <Live ticks={ticks} />{diff !== null ? <span className={`lc-chip ${diff >= 0 ? "up" : "down"}`}>{diff >= 0 ? "▲" : "▼"} ${Math.abs(diff).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: last !== null && last < 10 ? 4 : 2 })} · nu {diff >= 0 ? "UP" : "DOWN"}</span> : null}</>,
      legend: <><span className="lg" style={{ color: AS[a].c }}>koers per seconde</span><span className="lg zone-a">{cfFirst ? `startprijs ${pmName} (CF)` : `startprijs (${kn}-doelprijs)`}</span>{cfFirst ? <span className="lg" style={{ color: "#8c8cff" }}>startprijs {kn}</span> : null}<span className="muted small">boven de lijn = UP/JA wint · onder = DOWN/NEE wint</span></>,
    }} />
  );
}

/** Losse prijzen per platform (laagste verkoopprijs), zodat je ziet welk platform beweegt. */
function PlatformChart({ ticks, start, cfg, a, pmName, kn, ky, kno, short, fills }: { ticks: Tick[]; start: number; cfg: XcCfg; a: A; pmName: string; kn: string; ky: string; kno: string; short: string; fills: Fill[] }) {
  const pt = (k: "pm_up_ask" | "pm_down_ask" | "k_yes_ask" | "k_no_ask") => ticks.filter((t) => t[k] !== null).map((t) => ({ t: Date.parse(t.ts), v: Number(t[k]) }));
  return (
    <LiveChart height={220} spec={{
      start, win: (cfg.winMs ?? W15) / 1000, domain: [0, 1],
      zones: [{ from: start + (cfg.winMs ?? W15) - cfg.stopBefore, to: start + (cfg.winMs ?? W15), color: "rgba(255,92,92,.06)" }],
      markers: fills.filter((f) => f.pairs > 0).flatMap((f) => [
        { t: Date.parse(f.at), v: f.pm_avg, color: f.pm_side === "up" ? "#22d37a" : "#ff5c5c", label: `${short} ${f.pm_side.toUpperCase()} ${ct(f.pm_avg)}` },
        { t: Date.parse(f.at), v: f.k_avg, color: f.k_side === "yes" ? "#3fd0e0" : "#ff9d4d", label: `${kn} ${f.k_side === "yes" ? ky : kno} ${ct(f.k_avg)}` },
      ]),
      series: [
        { key: `ky${a}`, label: `${kn} ${ky}`, color: "#3fd0e0", pts: pt("k_yes_ask"), fill: false, dash: true, step: true },
        { key: `kn${a}`, label: `${kn} ${kno}`, color: "#ff9d4d", pts: pt("k_no_ask"), fill: false, dash: true, step: true },
        { key: `pu${a}`, label: `${short} UP`, color: "#22d37a", pts: pt("pm_up_ask"), fill: false, step: true },
        { key: `pd${a}`, label: `${short} DOWN`, color: "#ff5c5c", pts: pt("pm_down_ask"), fill: false, step: true },
      ],
      title: <><b>Prijs per platform</b> <span className="muted">· wat één aandeel nu kost op {pmName} en {kn}</span> <Live ticks={ticks} /></>,
      legend: <><span className="lg-grp"><span className="muted small">UP-kant:</span><span className="lg up">{short} UP</span><span className="lg dash" style={{ color: "#3fd0e0" }}>{kn} {ky}</span></span><span className="lg-grp"><span className="muted small">DOWN-kant:</span><span className="lg down">{short} DOWN</span><span className="lg dash" style={{ color: "#ff9d4d" }}>{kn} {kno}</span></span><span className="muted small">liggen de lijnen van één kant op elkaar, dan zijn beide platforms het eens</span></>,
    }} />
  );
}

function Chart({ blk = [], pmName, kn, ky, kno, ticks, start, cfg, fills, a }: { blk?: Combo[]; pmName: string; kn: string; ky: string; kno: string; ticks: Tick[]; start: number; cfg: XcCfg; now: number; fills: Fill[]; a: A }) {
  const bU = blk.includes("pm_up_k_no"), bD = blk.includes("pm_down_k_yes"), GREY = "#5b6472";
  const pt = (k: "c_up_no" | "c_down_yes") => ticks.filter((t) => t[k] !== null).map((t) => ({ t: Date.parse(t.ts), v: Number(t[k]) }));
  return (
    <LiveChart height={290} spec={{
      start, win: (cfg.winMs ?? W15) / 1000, minSpan: 0.14, clamp: [0.4, 1.1],
      zones: [{ from: start + (cfg.winMs ?? W15) - cfg.stopBefore, to: start + (cfg.winMs ?? W15), color: "rgba(255,92,92,.08)" }],
      bands: [{ lo: 0, hi: cfg.maxCombined, color: "rgba(34,211,122,.07)", label: "kanszone · hier kan de bot kopen" }, { lo: 1, hi: 2, color: "rgba(255,255,255,.015)" }],
      lines: [{ v: cfg.maxCombined, label: `koopgrens ≤ ${ct(cfg.maxCombined, 0)}`, color: "#f5b83d" }, { v: 1, label: "$1 = uitbetaling", color: "#7d8996" }],
      markers: fills.filter((f) => f.pairs > 0).map((f) => ({ t: Date.parse(f.at), v: f.combined, color: f.combo === "pm_up_k_no" ? "#22d37a" : "#ff5c5c",
        label: `✓ ${f.pairs} paren à ${ct(f.combined)}`, sub: `verwacht ${usd(f.net_expected, true)} na kosten` })),
      series: [{ key: `xn${a}`, label: `UP+${kno}${bU ? " ⛔" : ""}`, color: bU ? GREY : "#22d37a", pts: pt("c_up_no"), step: true, fill: false }, { key: `xy${a}`, label: `DOWN+${ky}${bD ? " ⛔" : ""}`, color: bD ? GREY : "#ff5c5c", pts: pt("c_down_yes"), step: true, fill: false }],
      title: <><b>{AS[a].full}</b> <span className="muted">· prijs van een paar ({pmName} + {kn})</span> <Live ticks={ticks} /></>,
      legend: <><span className="lg up" style={bU ? { color: GREY } : undefined}>UP {pmName} + {kno} {kn}{bU ? " (geblokkeerd)" : ""}</span><span className="lg down" style={bD ? { color: GREY } : undefined}>DOWN {pmName} + {ky} {kn}{bD ? " (geblokkeerd)" : ""}</span><span className="lg zone-k">kanszone (≤ {ct(cfg.maxCombined, 0)})</span><span className="lg zone-s">stopzone</span><span className="muted small">uitschieters boven 110¢ worden aan de rand afgekapt</span></>,
    }} />
  );
}

function Live({ ticks }: { ticks: Tick[] }) {
  const last = ticks.length ? Date.parse(ticks[ticks.length - 1].ts) : 0;
  const [now, setNow] = useState(0);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const age = now && last ? Math.max(0, Math.round((now - last) / 1000)) : null;
  const ok = age !== null && age <= 5;
  return <span className={`lc-live ${ok ? "on" : ""}`}><i />{ok ? "live · elke seconde" : age === null ? "wacht" : `${age} s geleden`}</span>;
}
