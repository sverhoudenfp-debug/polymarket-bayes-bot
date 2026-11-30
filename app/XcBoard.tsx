"use client";
// Strategie 4: kruis-arbitrage 15 min — UP/DOWN op Polymarket tegenover YES/NO op Kalshi, zelfde munt en zelfde 15 minuten.
// Alleen-lezen weergave; ververst zichzelf (live prijzen ±2 s, geschiedenis ±8 s).
import { useEffect, useMemo, useRef, useState } from "react";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

const W = 900_000;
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
const COMBO: Record<Combo, string> = { pm_up_k_no: "UP Polymarket + NO Kalshi", pm_down_k_yes: "DOWN Polymarket + YES Kalshi" };
type Fill = {
  at: string; combo: Combo; pairs: number; pm_side: string; k_side: string; pm_shares: number; pm_avg: number; pm_cost: number; pm_fees: number; pm_levels: Lv[];
  k_shares: number; k_avg: number; k_cost: number; k_fees: number; k_levels: Lv[]; unwind_shares: number; unwind_proceeds: number; unwind_fees: number;
  combined: number; net_expected: number; k_delay_ms: number; simultaneous?: boolean; k_unwind_shares?: number; k_unwind_proceeds?: number;
};
export type XRound = {
  id: number; asset: A; start_ts: string; end_ts: string; pm_slug: string | null; pm_fee_rate: number | null; pm_open_price: number | null;
  k_ticker: string | null; k_target: number | null; status: string; fills: Fill[]; pairs: number | null; invested: number | null; fees: number | null;
  net_expected: number | null; best_combined_seen: number | null; pm_winner: string | null; k_result: string | null; mismatch: boolean | null;
  payout: number | null; pnl: number | null; settled_at: string | null; note: string | null; audit: Check[] | null; updated_at: string;
};
type Tick = { id: number; round_id: number; ts: string; pm_up_ask: number | null; pm_down_ask: number | null; k_yes_ask: number | null; k_no_ask: number | null; c_up_no: number | null; c_down_yes: number | null };
export type XcStats = {
  reset_at: string; bankroll: number; balance: number; cash_free: number; rounds: number; traded: number; open_rounds: number; settled: number;
  wins: number; losses: number; pnl: number; expected_open: number; invested_settled: number; fees_paid: number; pairs: number; avg_all_in: number | null;
  best_combined: number | null; compared: number; mismatches: number; mismatches_traded: number;
};
export type XcCfg = { maxCombined: number; minNet: number; safety: number; maxUsd: number; maxGapPct: number; entryAfter: number; stopBefore: number; enabled: boolean; resetAt: string };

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

export default function XcBoard({ stats, cfg, initialRounds }: { stats: XcStats | null; cfg: XcCfg; initialRounds: XRound[] }) {
  const [rounds, setRounds] = useState<XRound[]>(initialRounds);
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
        const cur = await get<XRound[]>(`pm_xc15_rounds?select=*&start_ts=eq.${encodeURIComponent(start)}`);
        if (cur) {
          merge(cur);
          const key = cur.map((r) => r.id).sort().join(",");
          if (key !== ids.current) { ids.current = key; lastId.current = 0; setTicks({}); }
          if (cur.length) {
            const nt = await get<Tick[]>(`pm_xc15_ticks?select=*&round_id=in.(${key})&id=gt.${lastId.current}&order=id.asc&limit=2000`);
            if (nt?.length) {
              lastId.current = nt[nt.length - 1].id;
              setTicks((p) => { const n = { ...p }; for (const x of nt) n[x.round_id] = [...(n[x.round_id] ?? []), x].slice(-500); return n; });
            }
          }
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    })();
    return () => { stop = true; };
  }, []);
  // traag: geschiedenis + per munt
  useEffect(() => {
    const slow = async () => {
      const [rs, as] = await Promise.all([
        get<XRound[]>(`pm_xc15_rounds?select=*&start_ts=gte.${encodeURIComponent(cfg.resetAt)}&order=start_ts.desc&limit=400`),
        get<typeof astat>("pm_xc15_asset_stats?select=*"),
      ]);
      if (rs) merge(rs);
      if (as) setAstat(as);
    };
    slow();
    const t = setInterval(slow, 8000);
    return () => clearInterval(t);
  }, [cfg.resetAt]);

  const start = Math.floor(now / W) * W, left = start + W - now;
  const cur = useMemo(() => {
    const o = {} as Record<A, XRound | undefined>;
    for (const a of XA) o[a] = rounds.find((r) => r.asset === a && Date.parse(r.start_ts) === start);
    return o;
  }, [rounds, start]);
  const lastTick = Object.values(ticks).flat().reduce((m, t) => Math.max(m, Date.parse(t.ts)), 0);
  const live = cfg.enabled && lastTick > 0 && now - lastTick < 20_000;

  if (!now) return <div className="w-boot"><span className="w-logo">4</span> Strategie laden…</div>;
  const s = stats ?? ({} as XcStats);
  const bank = N(s.bankroll ?? 1000);
  const roi = N(s.invested_settled) > 0 ? N(s.pnl) / N(s.invested_settled) : null;
  const kpis = [
    { l: "Testsaldo", v: usd(N(s.balance ?? bank)), c: cls(N(s.balance ?? bank) - bank), sub: `vrij ${usd(N(s.cash_free ?? bank))} · start ${usd(bank)}` },
    { l: "Netto resultaat", v: usd(N(s.pnl), true), c: cls(N(s.pnl)), sub: `na ${usd(N(s.fees_paid))} kosten · ${s.wins ?? 0} winst · ${s.losses ?? 0} verlies` },
    { l: "Verwacht (open)", v: usd(N(s.expected_open), true), c: cls(N(s.expected_open)), sub: `${s.open_rounds ?? 0} ronde(s) wacht op uitslag` },
    { l: "Trades", v: String(s.traded ?? 0), c: "", sub: `van ${s.rounds ?? 0} rondes bekeken · ${Math.round(N(s.pairs))} paren` },
    { l: "Paar incl. kosten", v: ct(s.avg_all_in, 2), c: s.avg_all_in !== null && N(s.avg_all_in) < 1 ? "pos" : "", sub: `kosten betaald ${usd(N(s.fees_paid))}` },
    { l: "Platforms oneens", v: N(s.compared) ? `${s.mismatches ?? 0}×` : "–", c: N(s.mismatches_traded) ? "neg" : "", sub: N(s.compared) ? `van ${s.compared} rondes (${((N(s.mismatches) / N(s.compared)) * 100).toFixed(1)}%) · ${s.mismatches_traded ?? 0}× met trade` : "wordt gemeten per ronde" },
  ];
  const history = rounds.filter((r) => Date.parse(r.start_ts) >= Date.parse(cfg.resetAt) && (r.fills?.length || r.mismatch));
  const settled = rounds.filter((r) => r.status === "settled" && r.settled_at).sort((a, b) => Date.parse(a.settled_at!) - Date.parse(b.settled_at!));

  return (
    <div className="w-board">
      <section className="w-kpis">{kpis.map((k) => (
        <div className="w-kpi" key={k.l}><div className="k-l">{k.l}</div><div className={`k-v ${k.c}`}>{k.v}</div><div className="k-s">{k.sub}</div></div>
      ))}</section>

      <div className="w-timer">
        <span className={`w-pill fixed ${live ? "ok" : cfg.enabled ? "warn" : "bad"}`}><i className={`w-dot ${live ? "live" : ""}`} />{!cfg.enabled ? "UIT" : live ? "LIVE" : "WACHT"}</span>
        <span>Venster <b className="num">{et(new Date(start).toISOString())}–{et(new Date(start + W).toISOString())} ET</b> <span className="muted">({local(new Date(start).toISOString()).slice(0, 5)} jouw tijd)</span></span>
        <div className="w-tbar"><i style={{ width: `${((W - left) / W) * 100}%` }} /><em style={{ left: `${(cfg.entryAfter / W) * 100}%` }} /><em className="stop" style={{ left: `${(1 - cfg.stopBefore / W) * 100}%` }} /></div>
        <b className="num w-left">{mmss(left)}</b>
      </div>

      <section className="x-rules x4">
        <div className="x-rule"><b>✓ Paar ≤ {ct(cfg.maxCombined)}</b><span>UP op het ene + NO/YES op het andere platform, vóór kosten. Lager is beter.</span></div>
        <div className="x-rule"><b>✓ ≥ {ct(cfg.minNet)} winst per paar</b><span>Ná kosten van Polymarket én Kalshi, plus {ct(cfg.safety)} veiligheidsmarge.</span></div>
        <div className="x-rule"><b>✓ Startprijzen gelijk</b><span>Max {(cfg.maxGapPct * 100).toFixed(2)}% verschil in het nadeel; anders wordt die combinatie overgeslagen.</span></div>
        <div className="x-rule"><b>✓ Echt uitvoerbaar</b><span>Max {usd(cfg.maxUsd)} per munt per ronde. Beide orders tegelijk verstuurd; lukt één kant maar deels, dan wordt het overschot direct terugverkocht.</span></div>
      </section>

      <div className="w-card">
        <div className="c-head"><span>Alle munten nu</span><span className="muted small">klik op een munt voor de grafiek</span></div>
        <div className="xc-table">
          <div className="xc-tr xc-th"><span>Munt</span><span className="hide-sm">PM UP</span><span className="hide-sm">PM DOWN</span><span className="hide-sm">Kalshi YES</span><span className="hide-sm">Kalshi NO</span><span>UP + NO</span><span>DOWN + YES</span><span className="hide-sm">Startprijzen</span><span className="hide-sm">Status</span></div>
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
                <span className="small muted hide-sm">{gap === null ? "–" : `${gap >= 0 ? "+" : ""}${gap.toFixed(3)}%`}</span>
                <span className="small hide-sm">{r?.fills?.length ? <span className="w-pill ok">{Math.round(N(r.pairs))} paren</span> : <span className="muted">{r ? "kijkt" : "–"}</span>}</span>
              </button>
            );
          })}
        </div>
      </div>

      <section className="x-grid">
        <Detail a={sel} r={cur[sel]} ticks={cur[sel] ? ticks[cur[sel]!.id] ?? [] : []} cfg={cfg} now={now} stat={astat.find((x) => x.asset === sel)} />
        <div className="w-col">
          <Equity rows={settled} />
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
                  <span className="num h-time"><i className="h-asset" style={{ color: AS[r.asset].c }}>{AS[r.asset].n}</i> {et(r.start_ts)}</span>
                  <span className={`w-pill ${st[1]}`}>{st[0]}{r.mismatch ? " · ⚠ oneens" : ""}</span>
                  <span className="h-legs small">{r.fills?.length ? r.fills.map((f) => f.pairs ? `${f.pairs}× ${f.combo === "pm_up_k_no" ? "UP+NO" : "DOWN+YES"} ${ct(f.combined)}` : "Kalshi niet gevuld → teruggedraaid").join(" · ") : "–"}</span>
                  <span className="num h-pair">{r.invested && r.pairs ? ct(N(r.invested) / N(r.pairs), 1) : "–"}</span>
                  <span className="small h-win">{r.pm_winner ? `PM ${r.pm_winner.toUpperCase()} · K ${String(r.k_result ?? "?").toUpperCase()}` : ""}</span>
                  <span className={`num h-pnl ${cls(r.pnl ?? r.net_expected)}`}>{r.pnl !== null ? usd(r.pnl, true) : r.net_expected !== null ? <span className="muted">≈ {usd(r.net_expected, true)}</span> : ""}</span>
                  <span className={`small h-audit ${bad ? "neg" : a.length ? "pos" : "muted"}`}>{a.length ? (bad ? `✕ ${bad} fout` : `✓ ${a.length}/${a.length}`) : ""}</span>
                </summary>
                <div className="h-detail">
                  {(r.fills ?? []).map((f, i) => (
                    <div key={i} className="small" style={{ marginBottom: 6 }}>
                      <b>#{i + 1} {local(f.at)}</b> — {COMBO[f.combo]}: PM {f.pm_shares} × {ct(f.pm_avg)} ({usd(f.pm_cost)} + {usd(f.pm_fees)} kosten) · Kalshi {f.k_shares} × {ct(f.k_avg)} ({usd(f.k_cost)} + {usd(f.k_fees)} kosten{f.simultaneous ? ", tegelijk verstuurd" : `, ${f.k_delay_ms} ms later`})
                      {f.unwind_shares ? <> · {f.unwind_shares} PM terugverkocht voor {usd(f.unwind_proceeds)}</> : null}
                      {f.k_unwind_shares ? <> · {f.k_unwind_shares} Kalshi terugverkocht voor {usd(f.k_unwind_proceeds ?? 0)}</> : null} → verwacht {usd(f.net_expected, true)}
                    </div>
                  ))}
                  {a.length ? <ul className="w-checks">{a.map((x, i) => <li key={i} className={x.ok ? "ok" : "bad"}><b>{x.ok ? "✓" : "✕"} {x.rule}</b><span>{x.detail}</span></li>)}</ul> : null}
                  {r.mismatch && !r.fills?.length ? <div className="muted small">Geen trade, maar de platforms waren het oneens: Polymarket {r.pm_winner?.toUpperCase()}, Kalshi {r.k_result?.toUpperCase()}.</div> : null}
                </div>
              </details>
            );
          })}
          {!history.length ? <div className="pad muted small">Nog geen trades sinds de reset. De bot koopt pas als een paar na alle kosten echt winst geeft.</div> : null}
        </div>
      </div>

      <p className="w-foot">
        Prijzen: echte orderboeken van Polymarket (CLOB) en Kalshi, elke ±2 s. Kosten per uitgevoerde transactie (kopen én terugverkopen apart): Polymarket aandelen × tarief van die markt × p × (1 − p), afgerond op 5 decimalen;
        Kalshi 0,07 × multiplier van de serie × contracten × P × (1 − P), naar boven afgerond op hele centen. Alleen over wat echt gevuld is. Uitslag: Polymarket via Chainlink (60-s TWAP), Kalshi via CF Benchmarks (60-s gemiddelde).
        Alles is paper trading met een testsaldo; er worden geen echte orders geplaatst.
      </p>
    </div>
  );
}

function Detail({ a, r, ticks, cfg, now, stat }: { a: A; r?: XRound; ticks: Tick[]; cfg: XcCfg; now: number; stat?: { pnl: number; traded: number } }) {
  const t = ticks[ticks.length - 1];
  const start = r ? Date.parse(r.start_ts) : Math.floor(now / W) * W;
  const gapPct = r?.pm_open_price && r.k_target ? ((Number(r.k_target) - Number(r.pm_open_price)) / Number(r.pm_open_price)) : null;
  const comboOk = (c: Combo) => gapPct === null ? null : c === "pm_up_k_no" ? -gapPct <= cfg.maxGapPct + 1e-12 : gapPct <= cfg.maxGapPct + 1e-12;
  return (
    <div className="w-card live">
      <div className="lr-head">
        <div className="lr-asset">
          <span className="a-icon" style={{ background: AS[a].c }}>{AS[a].icon}</span>
          <div>
            <div className="lr-title">{AS[a].full} <span className="muted">15 min · Polymarket ↔ Kalshi</span></div>
            <div className="lr-sub">{r?.pm_slug ? <a href={`https://polymarket.com/event/${r.pm_slug}`} target="_blank" rel="noreferrer">Polymarket ↗</a> : "–"} · {r?.k_ticker ? <a href={`https://kalshi.com/markets/kx${a}15m`} target="_blank" rel="noreferrer">Kalshi ↗</a> : "–"} · PM-kosten {Math.round(N(r?.pm_fee_rate) * 100)}%</div>
          </div>
        </div>
        <div className="lr-stat"><b className={`num ${cls(stat?.pnl)}`}>{usd(N(stat?.pnl), true)}</b><span className="muted small">{stat?.traded ?? 0} trades</span></div>
      </div>

      <div className="xc-ref">
        <div><span className="muted small">Startprijs Polymarket</span><b className="num">{px(r?.pm_open_price ?? null)}</b></div>
        <div><span className="muted small">Doelprijs Kalshi</span><b className="num">{px(r?.k_target ?? null)}</b></div>
        <div><span className="muted small">Verschil</span><b className={`num ${gapPct !== null && Math.abs(gapPct) <= cfg.maxGapPct ? "pos" : gapPct !== null ? "neg" : ""}`}>{gapPct === null ? "–" : `${gapPct >= 0 ? "+" : ""}${(gapPct * 100).toFixed(3)}%`}</b></div>
      </div>

      <div className="w-tiles">
        {(["pm_up_k_no", "pm_down_k_yes"] as Combo[]).map((c) => {
          const pmP = c === "pm_up_k_no" ? t?.pm_up_ask : t?.pm_down_ask, kP = c === "pm_up_k_no" ? t?.k_no_ask : t?.k_yes_ask;
          const sum = c === "pm_up_k_no" ? t?.c_up_no : t?.c_down_yes;
          const inside = sum !== null && sum !== undefined && Number(sum) <= cfg.maxCombined + 1e-9;
          const allowed = comboOk(c);
          return (
            <div key={c} className={`w-tile ${c === "pm_up_k_no" ? "up" : "down"} ${inside && allowed !== false ? "target" : ""}`}>
              <div className="t-top"><span className="t-side">{c === "pm_up_k_no" ? "▲ UP PM + ▼ NO Kalshi" : "▼ DOWN PM + ▲ YES Kalshi"}</span></div>
              <div className="t-ask num">{ct(sum)}</div>
              <div className="t-lbl">{ct(pmP)} + {ct(kP)} · grens ≤ {ct(cfg.maxCombined)}</div>
              <div className={`t-badge ${inside ? "" : "tgt"}`}>{allowed === false ? "⛔ startprijzen ongunstig voor deze combinatie" : inside ? "✓ binnen de grens — bot rekent kosten na" : sum ? `nog ${((Number(sum) - cfg.maxCombined) * 100).toFixed(1)}¢ te duur` : "wacht op prijzen"}</div>
            </div>
          );
        })}
      </div>

      <Chart ticks={ticks} start={start} cfg={cfg} now={now} fills={r?.fills ?? []} />
      <div className="w-calc">
        {r?.fills?.length ? r.fills.map((f, i) => (
          <div key={i} className="w-calcgrid done">
            <div><span className="muted">PM {f.pm_side.toUpperCase()}</span><b className="num">{ct(f.pm_avg)}</b></div><div className="op">+</div>
            <div><span className="muted">Kalshi {f.k_side.toUpperCase()}</span><b className="num">{ct(f.k_avg)}</b></div><div className="op">=</div>
            <div><span className="muted">{f.pairs} paren</span><b className="num">{ct(f.combined)}</b></div><div className="op">→</div>
            <div><span className="muted">verwacht na kosten</span><b className={`num ${cls(f.net_expected)}`}>{usd(f.net_expected, true)}</b></div>
          </div>
        )) : <div className="w-note muted">{r?.note ?? "Kijkt mee. Koopt alleen als een paar na alle kosten echt winst geeft."}</div>}
        {r?.status === "settled" ? <div className={cls(r.pnl)}>Uitslag: Polymarket {r.pm_winner?.toUpperCase()}, Kalshi {r.k_result?.toUpperCase()}{r.mismatch ? " (⚠ oneens)" : ""} → {usd(r.pnl, true)}</div> : null}
      </div>
    </div>
  );
}

function Chart({ ticks, start, cfg, now, fills }: { ticks: Tick[]; start: number; cfg: XcCfg; now: number; fills: Fill[] }) {
  const Wd = 600, H = 200, P = { l: 36, r: 10, t: 12, b: 22 };
  const lo = 0.85, hi = 1.15;
  const x = (ms: number) => P.l + ((ms - start) / W) * (Wd - P.l - P.r);
  const y = (p: number) => P.t + (1 - (Math.max(lo, Math.min(hi, p)) - lo) / (hi - lo)) * (H - P.t - P.b);
  const path = (k: "c_up_no" | "c_down_yes") => ticks.filter((t) => t[k] !== null).map((t, i) => `${i ? "L" : "M"}${x(Date.parse(t.ts)).toFixed(1)},${y(Number(t[k])).toFixed(1)}`).join(" ");
  return (
    <div className="w-chart">
      <svg viewBox={`0 0 ${Wd} ${H}`} preserveAspectRatio="none">
        <rect x={x(start + W - cfg.stopBefore)} y={P.t} width={x(start + W) - x(start + W - cfg.stopBefore)} height={H - P.t - P.b} className="zone stop" />
        <rect x={P.l} y={y(cfg.maxCombined)} width={Wd - P.l - P.r} height={y(lo) - y(cfg.maxCombined)} className="zone entry" />
        {[0.9, 0.95, 1, 1.05, 1.1].map((g) => (<g key={g}><line x1={P.l} x2={Wd - P.r} y1={y(g)} y2={y(g)} className="grid" /><text x={P.l - 6} y={y(g) + 3} className="ax" textAnchor="end">{Math.round(g * 100)}¢</text></g>))}
        <line x1={P.l} x2={Wd - P.r} y1={y(cfg.maxCombined)} y2={y(cfg.maxCombined)} className="target fb" />
        <text x={Wd - P.r - 4} y={y(cfg.maxCombined) - 5} textAnchor="end" className="ax tgt fb">koopgrens ≤ {(cfg.maxCombined * 100).toFixed(0)}¢</text>
        {[0, 3, 6, 9, 12, 15].map((m) => <text key={m} x={x(start + m * 60_000)} y={H - 6} className="ax" textAnchor={m === 15 ? "end" : "middle"}>{m === 0 ? "start" : `${m}:00`}</text>)}
        <path d={path("c_up_no")} className="ln up" />
        <path d={path("c_down_yes")} className="ln down" />
        {now < start + W ? <line x1={Math.min(x(now), Wd - P.r)} x2={Math.min(x(now), Wd - P.r)} y1={P.t} y2={H - P.b} className="now" /> : null}
        {fills.map((f, i) => (<g key={i} className={`mk ${f.combo === "pm_up_k_no" ? "up" : "down"}`}>
          <circle cx={x(Date.parse(f.at))} cy={y(f.combined)} r="11" className="pulse" /><circle cx={x(Date.parse(f.at))} cy={y(f.combined)} r="5" className="dotc" />
          <text x={x(Date.parse(f.at)) + 9} y={y(f.combined) - 9} className="mk-t">{f.pairs}× {(f.combined * 100).toFixed(1)}¢</text>
        </g>))}
      </svg>
      <div className="w-legend"><span className="lg up">UP PM + NO Kalshi</span><span className="lg down">DOWN PM + YES Kalshi</span><span className="lg zone-e">koopzone</span><span className="lg zone-s">stopzone</span></div>
    </div>
  );
}

function Equity({ rows }: { rows: XRound[] }) {
  let cum = 0; const pts = [0, ...rows.map((r) => (cum += N(r.pnl)))];
  const Wd = 380, H = 90, lo = Math.min(0, ...pts), hi = Math.max(0.01, ...pts);
  const x = (i: number) => (i / Math.max(1, pts.length - 1)) * (Wd - 8) + 4, y = (v: number) => 6 + (1 - (v - lo) / (hi - lo)) * (H - 12);
  return (
    <div className="w-card">
      <div className="c-head"><span>Resultaat over tijd</span><span className={`num ${cls(cum)}`}>{usd(cum, true)}</span></div>
      {rows.length ? (<svg viewBox={`0 0 ${Wd} ${H}`} className="w-eq" preserveAspectRatio="none">
        <line x1="0" x2={Wd} y1={y(0)} y2={y(0)} className="grid" />
        <path d={`M${x(0)},${y(0)} ` + pts.map((v, i) => `L${x(i)},${y(v)}`).join(" ") + ` L${x(pts.length - 1)},${y(0)} Z`} className={`w-eq-a ${cum >= 0 ? "pos" : "neg"}`} />
        <path d={pts.map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`).join(" ")} className={`w-eq-l ${cum >= 0 ? "pos" : "neg"}`} />
      </svg>) : <div className="muted small pad">Nog geen afgewikkelde trades.</div>}
    </div>
  );
}
