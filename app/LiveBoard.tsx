"use client";
// Live werkplek voor strategie 1 (5 min) en 2 (15 min): crypto Up/Down. Leest elke ±1,5 s de nieuwste koersen en rondes uit Supabase (alleen-lezen).
import { useEffect, useMemo, useRef, useState } from "react";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

type Side = "up" | "down";
export type Asset = "btc" | "eth" | "sol" | "xrp";
const ASSETS: Asset[] = ["btc", "eth", "sol", "xrp"];
const AS: Record<Asset, { n: string; full: string; icon: string; c: string }> = {
  btc: { n: "BTC", full: "Bitcoin", icon: "₿", c: "#f7931a" }, eth: { n: "ETH", full: "Ethereum", icon: "Ξ", c: "#8c8cff" },
  sol: { n: "SOL", full: "Solana", icon: "◎", c: "#14f195" }, xrp: { n: "XRP", full: "XRP", icon: "✕", c: "#9aa5b1" },
};
type Lv = { price: number; size: number };
type Check = { rule: string; ok: boolean; detail: string };
export type Round = {
  id: number; slug: string; asset: Asset; start_ts: string; end_ts: string; status: string; fee_rate: number | null;
  first_side: Side | null; first_shares: number | null; first_avg: number | null; first_cost: number | null; first_fees: number | null; first_at: string | null;
  second_side: Side | null; second_shares: number | null; second_avg: number | null; second_cost: number | null; second_fees: number | null; second_at: string | null;
  combined_avg: number | null; net_expected: number | null; best_opp_seen: number | null; target_price: number | null;
  fallback_price: number | null; hedge_mode: "target" | "fallback" | null; limit_used: number | null;
  first_levels: Lv[] | null; second_levels: Lv[] | null; min_net_used: number | null; safety_used: number | null;
  was_hedged: boolean | null; winner: Side | null; payout: number | null; pnl: number | null; resolution: string | null; settled_at: string | null;
  note: string | null; audit: Check[] | null; updated_at: string;
};
export type Tf = "5m" | "15m";
export type Stats = {
  tf: Tf; reset_at: string; bankroll: number; balance: number; cash_free: number;
  rounds: number; skipped: number; entered: number; hedged: number; unhedged: number; waiting_second: number; settled: number;
  pnl: number; pnl_hedged: number; pnl_unhedged: number; wins: number; losses: number; invested_settled: number;
  risk_open: number; avg_combined: number | null; fees_paid?: number;
};
type Tick = { id: number; slug: string; ts: string; up_ask: number | null; down_ask: number | null; up_bid: number | null; down_bid: number | null };
export type Cfg = {
  stake: number; minNet: number; safety: number; maxFirst: number; minFirst: number; entrySec: number; stopSec: number; enabled: boolean; kill: boolean;
  target: number; fallback: number; fallbackSec: number; resetAt: string; bankroll: number; tf: Tf; win: number;
};
export type AssetStat = { tf: Tf; asset: Asset; entered: number; hedged: number; unhedged: number; pnl: number };

async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- opmaak
const N = (x: unknown) => Number(x ?? 0);
const ct = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(d)}¢`);
const usd = (x: number | null | undefined, sign = false) => {
  if (x === null || x === undefined) return "–";
  const v = Number(x), s = sign ? (v > 0 ? "+" : v < 0 ? "−" : "") : v < 0 ? "−" : "";
  return `${s}$${Math.abs(v).toFixed(2)}`;
};
const cls = (x: number | null | undefined) => (!x ? "" : Number(x) > 0 ? "pos" : "neg");
const SIDE: Record<Side, string> = { up: "UP", down: "DOWN" };
const other = (s: Side): Side => (s === "up" ? "down" : "up");
const et = (iso: string) => new Date(iso).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" });
const local = (iso: string) => new Date(iso).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const mmss = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const feeOf = (rate: number, p: number) => rate * p * (1 - p);
// alleen een aparte "noodrem" als die grens hoger ligt dan de normale grens (nu allebei 98,5¢ → één regel)
const hasFb = (c: Cfg) => c.fallback > c.target + 1e-9;
const limitAt = (c: Cfg, secIn: number) => (hasFb(c) && secIn >= c.fallbackSec ? c.fallback : c.target);

// ---------------------------------------------------------------- hoofdcomponent
export default function LiveBoard({ initialRounds, stats, initialAssetStats, cfg }: { initialRounds: Round[]; stats: Stats | null; initialAssetStats: AssetStat[]; cfg: Cfg }) {
  const W = cfg.win * 1000, TF = `tf=eq.${cfg.tf}`;
  const [rounds, setRounds] = useState<Round[]>(initialRounds);
  const [astats, setAstats] = useState<AssetStat[]>(initialAssetStats);
  const [ticks, setTicks] = useState<Record<string, Tick[]>>({});
  // pas na het laden in de browser de klok starten (voorkomt hydration-verschillen en een "sprong" bij openen)
  const [now, setNow] = useState(0);
  const [sel, setSel] = useState<Asset>("btc");
  const [online, setOnline] = useState(true);
  const lastId = useRef(0);
  const slugs = useRef<string[]>([]);

  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, []);

  // per munt de lopende (of laatste) ronde
  const liveBy = useMemo(() => {
    const out = {} as Record<Asset, Round | undefined>;
    for (const a of ASSETS) {
      const mine = rounds.filter((r) => r.asset === a);
      out[a] = mine.find((r) => Date.parse(r.start_ts) <= now && now < Date.parse(r.end_ts)) ?? mine[0];
    }
    return out;
  }, [rounds, now]);

  // snel: lopende rondes + nieuwe koersen (één verzoek voor alle munten)
  useEffect(() => {
    let stop = false;
    const merge = (top: Round[]) => setRounds((prev) => {
      const map = new Map(prev.map((r) => [r.id, r]));
      for (const r of top) map.set(r.id, r);
      return [...map.values()].sort((a, b) => Date.parse(b.start_ts) - Date.parse(a.start_ts)).slice(0, 200);
    });
    const loop = async () => {
      while (!stop) {
        const top = await get<Round[]>(`pm_btc5_rounds?select=*&${TF}&order=start_ts.desc&limit=8`);
        if (top) {
          setOnline(true);
          merge(top);
          const t = Date.now();
          const cur = top.filter((r) => Date.parse(r.start_ts) <= t && t < Date.parse(r.end_ts)).map((r) => r.slug);
          if (cur.join() !== slugs.current.join()) { slugs.current = cur; lastId.current = 0; setTicks({}); }
          if (cur.length) {
            const nt = await get<Tick[]>(`pm_btc5_ticks?select=*&slug=in.(${cur.join(",")})&id=gt.${lastId.current}&order=id.asc&limit=1000`);
            if (nt?.length) {
              lastId.current = nt[nt.length - 1].id;
              setTicks((p) => {
                const n = { ...p };
                for (const x of nt) n[x.slug] = [...(n[x.slug] ?? []), x].slice(-200);
                return n;
              });
            }
          }
        } else setOnline(false);
        await new Promise((r) => setTimeout(r, 1500));
      }
    };
    loop();
    return () => { stop = true; };
  }, [TF]);

  // traag: geschiedenis + totalen
  useEffect(() => {
    const slow = async () => {
      const [rs, as] = await Promise.all([
        get<Round[]>(`pm_btc5_rounds?select=*&${TF}&start_ts=gte.${encodeURIComponent(cfg.resetAt)}&order=start_ts.desc&limit=200`),
        get<AssetStat[]>(`pm_updown_asset_stats?select=*&${TF}`),
      ]);
      if (rs) setRounds((prev) => {
        const map = new Map(rs.map((r) => [r.id, r]));
        for (const r of prev) if (!map.has(r.id) && Date.parse(r.end_ts) > Date.now() - 60_000) map.set(r.id, r);
        return [...map.values()].sort((a, b) => Date.parse(b.start_ts) - Date.parse(a.start_ts));
      });
      if (as) setAstats(as);
    };
    slow();
    const t = setInterval(slow, 8000);
    return () => clearInterval(t);
  }, [cfg.resetAt, TF]);

  const anyTick = Object.values(ticks).flat().reduce((m, t) => Math.max(m, Date.parse(t.ts)), 0);
  const botLive = cfg.enabled && !cfg.kill && anyTick > 0 && now - anyTick < 20_000;
  const history = rounds.filter((r) => Date.parse(r.start_ts) >= Date.parse(cfg.resetAt));
  const start = Math.floor(now / W) * W, left = start + W - now;

  if (!now) return <div className="w-boot"><span className="w-logo">{cfg.tf}</span> Strategie laden…</div>;
  const status = <span className={`w-pill fixed ${botLive ? "ok" : cfg.kill || !cfg.enabled ? "bad" : "warn"}`}>
    <i className={`w-dot ${botLive ? "live" : ""}`} />{!cfg.enabled ? "UIT" : cfg.kill ? "NOODSTOP" : botLive ? "LIVE" : online ? "WACHT" : "OFFLINE"}
  </span>;

  return (
    <>
      <div className="w-board">
        <Kpis st={stats} cfg={cfg} />
        <div className="w-timer">
          {status}
          <span>Ronde <b className="num">{et(new Date(start).toISOString())}–{et(new Date(start + W).toISOString())} ET</b> <span className="muted">({local(new Date(start).toISOString()).slice(0, 5)} jouw tijd)</span></span>
          <div className="w-tbar"><i style={{ width: `${((W - left) / W) * 100}%` }} /><em style={{ left: `${(cfg.entrySec * 1000 / W) * 100}%` }} />{hasFb(cfg) ? <em className="fb" style={{ left: `${(cfg.fallbackSec * 1000 / W) * 100}%` }} /> : null}<em className="stop" style={{ left: `${(1 - cfg.stopSec * 1000 / W) * 100}%` }} /></div>
          <b className="num w-left">{mmss(left)}</b>
        </div>
        <nav className="w-atabs" aria-label="Kies munt">
          {ASSETS.map((a) => {
            const r = liveBy[a], tk = r ? ticks[r.slug] ?? [] : [], t = tk[tk.length - 1];
            const st = r?.status === "hedged" || (r?.status === "settled" && r.was_hedged) ? "ok" : r?.status === "first_filled" ? "warn" : r?.status === "unhedged" ? "bad" : "";
            return (
              <button key={a} className={`w-atab ${sel === a ? "on" : ""}`} onClick={() => setSel(a)}>
                <span className="a-dot" style={{ background: AS[a].c }}>{AS[a].icon}</span>
                <span className="a-name">{AS[a].n}<i className={`a-st ${st}`} /></span>
                <span className="a-px num"><em className="pos">{t?.up_ask ? Math.round(Number(t.up_ask) * 100) : "–"}</em>/<em className="neg">{t?.down_ask ? Math.round(Number(t.down_ask) * 100) : "–"}</em></span>
              </button>
            );
          })}
        </nav>
        <section className="w-assets">
          {ASSETS.map((a) => {
            const r = liveBy[a];
            return r ? <LiveRound key={a} sel={sel === a} r={r} ticks={ticks[r.slug] ?? []} now={now} cfg={cfg} stat={astats.find((x) => x.asset === a)} />
              : <div key={a} className={`w-card w-empty ${sel === a ? "is-sel" : ""}`}>{AS[a].full}: nog geen ronde.</div>;
          })}
        </section>
        <section className="w-row3">
          <Feed rounds={history} now={now} />
          <div className="w-col"><Equity rounds={history} /><RulesSummary rounds={history} cfg={cfg} /></div>
        </section>
        <History rounds={history} now={now} />
        <p className="w-foot">
          Koersen: Polymarket CLOB-orderboek (beste vraagprijs), elke ±2 s. Kosten per markt volgens Polymarket: BTC 5% × p × (1 − p), ETH/SOL/XRP 1% × p × (1 − p) per aandeel.
          Uitslag: zoals Polymarket de markt afwikkelt (Chainlink). Alles is paper trading met een testsaldo; er worden geen echte orders geplaatst.
        </p>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- KPI's
function Kpis({ st, cfg }: { st: Stats | null; cfg: Cfg }) {
  const s = st ?? ({} as Stats);
  const roi = N(s.invested_settled) > 0 ? N(s.pnl) / N(s.invested_settled) : null;
  const items = [
    { l: "Testsaldo", v: usd(N(s.balance ?? cfg.bankroll)), c: cls(N(s.balance ?? cfg.bankroll) - N(s.bankroll ?? cfg.bankroll)), sub: `vrij ${usd(N(s.cash_free ?? cfg.bankroll))} · start ${usd(N(s.bankroll ?? cfg.bankroll))}` },
    { l: "Netto resultaat", v: usd(N(s.pnl), true), c: cls(N(s.pnl)), sub: `na ${usd(N(s.fees_paid))} kosten · ongedekt ${usd(N(s.pnl_unhedged), true)}` },
    { l: "Gedekt", v: N(s.entered) ? `${Math.round((N(s.hedged) / N(s.entered)) * 100)}%` : "–", c: "", sub: `${s.hedged ?? 0} van ${s.entered ?? 0} instappen` },
    { l: "Gem. paarprijs", v: ct(s.avg_combined), c: N(s.avg_combined) && N(s.avg_combined) <= cfg.target + 1e-9 ? "pos" : "", sub: `UP + DOWN · grens ≤ ${ct(cfg.target)}` },
    { l: "Open risico", v: usd(N(s.risk_open)), c: N(s.risk_open) > 0 ? "neg" : "", sub: `${s.unhedged ?? 0}× ongedekt in totaal` },
    { l: "ROI", v: roi === null ? "–" : `${(roi * 100).toFixed(2)}%`, c: cls(roi), sub: `${s.wins ?? 0} winst · ${s.losses ?? 0} verlies` },
  ];
  return (
    <section className="w-kpis">{items.map((k) => (
      <div className="w-kpi" key={k.l}><div className="k-l">{k.l}</div><div className={`k-v ${k.c}`}>{k.v}</div><div className="k-s">{k.sub}</div></div>
    ))}</section>
  );
}

// ---------------------------------------------------------------- de lopende ronde
function LiveRound({ r, ticks, now, cfg, stat, sel }: { r: Round; ticks: Tick[]; now: number; cfg: Cfg; stat?: AssetStat; sel: boolean }) {
  const start = Date.parse(r.start_ts);
  const t = ticks[ticks.length - 1];
  const rate = N(r.fee_rate ?? 0.05) || 0.05;
  const first = r.first_side, opp = first ? other(first) : null;
  const oppAsk = opp ? (opp === "up" ? t?.up_ask : t?.down_ask) : null;

  // wat zou het paar NU opleveren als de bot de andere kant koopt tegen de beste prijs?
  const fbPhase = hasFb(cfg) && now - start >= cfg.fallbackSec * 1000;
  const nowCalc = useMemo(() => {
    if (!first || r.second_side || oppAsk === null || oppAsk === undefined) return null;
    const n = N(r.first_shares), q = Number(oppAsk);
    const cost = N(r.first_cost) + N(r.first_fees) + n * q + n * feeOf(rate, q);
    const combined = N(r.first_avg) + q;
    return { q, combined, net: n - cost, limit: limitAt(cfg, (now - start) / 1000) };
  }, [first, r, oppAsk, rate, cfg, now, start]);

  const phase = r.status === "waiting" ? 0 : r.status === "first_filled" ? 1 : r.status === "hedged" ? 2 : r.status === "unhedged" ? 2 : r.status === "settled" ? 3 : r.status === "skipped" ? -1 : 0;
  const steps = ["Instap", `Wacht op ${opp ? SIDE[opp] : "2e kant"}`, r.status === "unhedged" || (r.status === "settled" && r.was_hedged === false) ? "Ongedekt" : "Gedekt", "Uitslag"];

  return (
    <div className={`w-card live st-${r.status} ${sel ? "is-sel" : ""}`}>
      <div className="lr-head">
        <div className="lr-asset">
          <span className="a-icon" style={{ background: AS[r.asset ?? "btc"].c }}>{AS[r.asset ?? "btc"].icon}</span>
          <div>
            <div className="lr-title">{AS[r.asset ?? "btc"].full} <span className="muted">Up or Down</span></div>
            <div className="lr-sub"><a href={`https://polymarket.com/event/${r.slug}`} target="_blank" rel="noreferrer">bekijk op Polymarket ↗</a> · fee {Math.round(rate * 100)}%</div>
          </div>
        </div>
        <div className="lr-stat">
          <b className={`num ${cls(stat?.pnl)}`}>{usd(N(stat?.pnl), true)}</b>
          <span className="muted small">{stat?.hedged ?? 0}/{stat?.entered ?? 0} gedekt</span>
        </div>
      </div>

      <ol className="w-steps">
        {phase === -1 ? <li className="on skip">Overgeslagen — {r.note ?? "geen goede instap"}</li> : steps.map((s, i) => (
          <li key={s} className={`${i < phase ? "done" : ""} ${i === phase ? "on" : ""} ${i === 2 && s === "Ongedekt" && phase >= 2 ? "bad" : ""}`}><span>{i + 1}</span>{s}</li>
        ))}
      </ol>

      <div className="w-tiles">
        {(["up", "down"] as Side[]).map((side) => {
          const ask = side === "up" ? t?.up_ask : t?.down_ask, bid = side === "up" ? t?.up_bid : t?.down_bid;
          const bought = r.first_side === side ? { n: r.first_shares, p: r.first_avg, at: r.first_at, k: "1e aankoop" } : r.second_side === side ? { n: r.second_shares, p: r.second_avg, at: r.second_at, k: "2e aankoop" } : null;
          const isTarget = opp === side && !r.second_side && r.status === "first_filled";
          return (
            <div key={side} className={`w-tile ${side} ${bought ? "bought" : ""} ${isTarget ? "target" : ""}`}>
              <div className="t-top"><span className="t-side">{side === "up" ? "▲ UP" : "▼ DOWN"}</span><span className="t-bid num">bied {ct(bid)}</span></div>
              <div className="t-ask num" key={`${ask}`}>{ct(ask)}</div>
              <div className="t-lbl">beste koopprijs nu</div>
              {bought ? <div className="t-badge">✓ {bought.k}: {bought.n} × {ct(bought.p)} <span className="muted">om {bought.at ? local(bought.at) : ""}</span></div> : null}
              {isTarget ? (() => {
                const lim = fbPhase ? N(r.fallback_price ?? cfg.fallback - N(r.first_avg)) : N(r.target_price ?? cfg.target - N(r.first_avg));
                return <div className={`t-badge tgt ${fbPhase ? "fb" : ""}`}>{fbPhase ? "🛟 noodrem" : "🎯 dekt"} direct bij ≤ {ct(lim)} {ask ? <span className="muted">· {Number(ask) <= lim + 1e-9 ? "nu binnen" : `nog ${((Number(ask) - lim) * 100).toFixed(1)}¢`}</span> : null}
                  {hasFb(cfg) && !fbPhase ? <div className="muted small">vanaf {mmss(cfg.fallbackSec * 1000)} noodrem ≤ {ct(r.fallback_price ?? cfg.fallback - N(r.first_avg))}</div> : <div className="muted small">zodat UP + DOWN ≤ {ct(cfg.target)}; lager is altijd goed</div>}</div>;
              })() : null}
            </div>
          );
        })}
      </div>

      <Chart ticks={ticks} r={r} now={now} cfg={cfg} />

      <div className="w-calc">
        {r.status === "waiting" ? <div className="w-note">Instap in de eerste {mmss(cfg.entrySec * 1000)} min: goedkoopste kant, {ct(cfg.minFirst, 0)}–{ct(cfg.maxFirst, 0)}, ±{usd(cfg.stake)}.{r.note ? <span className="muted"> Nu: {r.note}</span> : null}</div> : null}
        {r.status === "skipped" ? <div className="w-note muted">Overgeslagen: {r.note ?? "geen goede instap"}. Volgende ronde over {mmss(Date.parse(r.end_ts) - now)}.</div> : null}
        {nowCalc ? (
          <div className="w-calcgrid">
            <div><span className="muted">1e kant</span><b className="num">{ct(r.first_avg)}</b></div>
            <div className="op">+</div>
            <div><span className="muted">{SIDE[opp!]} nu</span><b className="num">{ct(nowCalc.q)}</b></div>
            <div className="op">=</div>
            <div><span className="muted">paar</span><b className="num">{ct(nowCalc.combined)}</b></div>
            <div className="op">→</div>
            <div><span className="muted">{fbPhase ? "grens (noodrem)" : "grens"}</span><b className={`num ${nowCalc.combined <= nowCalc.limit + 1e-9 ? "pos" : "neg"}`}>≤ {ct(nowCalc.limit)}</b></div>
            <div><span className="muted">netto na kosten als hij nu koopt</span><b className={`num ${cls(nowCalc.net)}`}>{usd(nowCalc.net, true)}</b></div>
            <div className="w-meter"><i style={{ width: `${Math.max(3, Math.min(100, (1 - (nowCalc.combined - nowCalc.limit) / 0.1) * 100))}%` }} className={nowCalc.combined <= nowCalc.limit + 1e-9 ? "ok" : ""} /><span>{nowCalc.combined <= nowCalc.limit + 1e-9 ? "binnen de grens — bot koopt" : `nog ${((nowCalc.combined - nowCalc.limit) * 100).toFixed(1)}¢ te duur`}</span></div>
          </div>
        ) : null}
        {r.second_side ? (
          <div className="w-calcgrid done">
            <div><span className="muted">{SIDE[r.first_side!]}</span><b className="num">{ct(r.first_avg)}</b></div><div className="op">+</div>
            <div><span className="muted">{SIDE[r.second_side]}</span><b className="num">{ct(r.second_avg)}</b></div><div className="op">=</div>
            <div><span className="muted">paar</span><b className="num">{ct(r.combined_avg)}</b></div><div className="op">→</div>
            {r.hedge_mode === "fallback" ? <div className="w-pill warn">noodrem</div> : null}
            <div><span className="muted">{r.status === "settled" ? "gerealiseerd" : "verwacht netto"}</span><b className={`num ${cls(r.status === "settled" ? r.pnl : r.net_expected)}`}>{usd(r.status === "settled" ? r.pnl : N(r.net_expected) + N(r.safety_used) * N(r.first_shares), true)}</b></div>
          </div>
        ) : null}
        {r.status === "unhedged" ? <div className="neg">⚠ Ongedekt: {r.first_shares} × {SIDE[r.first_side!]} blijft open tot de uitslag (risico {usd(N(r.first_cost) + N(r.first_fees))}). {r.note}</div> : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- grafiek
function Chart({ ticks, r, now, cfg }: { ticks: Tick[]; r: Round; now: number; cfg: Cfg }) {
  const start = Date.parse(r.start_ts);
  const W = cfg.win * 1000, Wd = 600, H = 190, P = { l: 34, r: 10, t: 12, b: 22 };
  const pts = ticks.filter((t) => t.up_ask !== null || t.down_ask !== null);
  const vals = pts.flatMap((t) => [t.up_ask, t.down_ask].filter((v): v is number => v !== null).map(Number));
  if (r.target_price) vals.push(Number(r.target_price));
  if (r.fallback_price) vals.push(Number(r.fallback_price));
  const lo = Math.max(0, Math.min(0.35, ...vals) - 0.03), hi = Math.min(1, Math.max(0.65, ...vals) + 0.03);
  const x = (ms: number) => P.l + ((ms - start) / W) * (Wd - P.l - P.r);
  const y = (p: number) => P.t + (1 - (p - lo) / (hi - lo)) * (H - P.t - P.b);
  const path = (k: "up_ask" | "down_ask") => pts.filter((t) => t[k] !== null).map((t, i) => `${i ? "L" : "M"}${x(Date.parse(t.ts)).toFixed(1)},${y(Number(t[k])).toFixed(1)}`).join(" ");
  const grid = [0.3, 0.4, 0.5, 0.6, 0.7].filter((g) => g > lo && g < hi);
  const nowX = Math.min(x(now), Wd - P.r);
  const mark = (at: string | null, p: number | null, side: Side | null, label: string) => {
    if (!at || p === null || !side) return null;
    const cx = x(Date.parse(at)), cy = y(Number(p));
    return (<g className={`mk ${side}`}>
      <circle cx={cx} cy={cy} r="11" className="pulse" /><circle cx={cx} cy={cy} r="5" className="dotc" />
      <text x={cx + 9} y={cy - 9} className="mk-t">{label} {SIDE[side]} {(Number(p) * 100).toFixed(1)}¢</text>
    </g>);
  };
  const opp = r.first_side ? other(r.first_side) : null;
  return (
    <div className="w-chart">
      <svg viewBox={`0 0 ${Wd} ${H}`} preserveAspectRatio="none">
        <rect x={x(start)} y={P.t} width={x(start + cfg.entrySec * 1000) - x(start)} height={H - P.t - P.b} className="zone entry" />
        {hasFb(cfg) ? <rect x={x(start + cfg.fallbackSec * 1000)} y={P.t} width={x(start + W - cfg.stopSec * 1000) - x(start + cfg.fallbackSec * 1000)} height={H - P.t - P.b} className="zone fb" /> : null}
        <rect x={x(start + W - cfg.stopSec * 1000)} y={P.t} width={x(start + W) - x(start + W - cfg.stopSec * 1000)} height={H - P.t - P.b} className="zone stop" />
        {grid.map((g) => (<g key={g}><line x1={P.l} x2={Wd - P.r} y1={y(g)} y2={y(g)} className="grid" /><text x={P.l - 6} y={y(g) + 3} className="ax" textAnchor="end">{Math.round(g * 100)}¢</text></g>))}
        {Array.from({ length: 6 }, (_, i) => (i * cfg.win) / 5).map((s) => <text key={s} x={x(start + s * 1000)} y={H - 6} className="ax" textAnchor={s === cfg.win ? "end" : "middle"}>{s === 0 ? "start" : `${s / 60}:00`}</text>)}
        {r.target_price && opp && !r.second_side ? (<g>
          <line x1={x(start)} x2={hasFb(cfg) ? x(start + cfg.fallbackSec * 1000) : Wd - P.r} y1={y(Number(r.target_price))} y2={y(Number(r.target_price))} className={`target ${opp}`} />
          <text x={x(start) + 4} y={y(Number(r.target_price)) - 5} className={`ax tgt ${opp}`}>dekt {SIDE[opp]} bij ≤ {(Number(r.target_price) * 100).toFixed(1)}¢</text>
          {hasFb(cfg) && r.fallback_price ? (<>
            <line x1={x(start + cfg.fallbackSec * 1000)} x2={Wd - P.r} y1={y(Number(r.fallback_price))} y2={y(Number(r.fallback_price))} className="target fb" />
            <text x={Wd - P.r - 4} y={y(Number(r.fallback_price)) - 5} textAnchor="end" className="ax tgt fb">noodrem ≤ {(Number(r.fallback_price) * 100).toFixed(1)}¢</text>
          </>) : null}
        </g>) : null}
        <path d={path("up_ask")} className="ln up" />
        <path d={path("down_ask")} className="ln down" />
        {now < start + W ? <line x1={nowX} x2={nowX} y1={P.t} y2={H - P.b} className="now" /> : null}
        {mark(r.first_at, r.first_avg, r.first_side, "①")}
        {mark(r.second_at, r.second_avg, r.second_side, "②")}
      </svg>
      <div className="w-legend"><span className="lg up">UP koopprijs</span><span className="lg down">DOWN koopprijs</span><span className="lg zone-e">instapvenster</span>{hasFb(cfg) ? <span className="lg zone-f">noodrem (≤ {ct(cfg.fallback)})</span> : null}<span className="lg zone-s">stopzone</span></div>
    </div>
  );
}

// ---------------------------------------------------------------- live gebeurtenissen
type Ev = { k: string; at: string; icon: string; cls: string; text: string; sub?: string };
function Feed({ rounds, now }: { rounds: Round[]; now: number }) {
  const evs: Ev[] = [];
  for (const r of rounds) {
    const tag = `${AS[r.asset ?? "btc"].n} ${et(r.start_ts)} ET`;
    if (r.first_at) evs.push({ k: `${r.id}a`, at: r.first_at, icon: "①", cls: r.first_side!, text: `${r.first_shares} × ${SIDE[r.first_side!]} gekocht à ${ct(r.first_avg)}`, sub: `${tag} · ${usd(N(r.first_cost))} + ${usd(N(r.first_fees))} kosten` });
    if (r.second_at) evs.push({ k: `${r.id}b`, at: r.second_at, icon: "②", cls: r.hedge_mode === "fallback" ? "warn" : "ok", text: `${r.hedge_mode === "fallback" ? "Gedekt via noodrem" : "Gedekt"}: ${SIDE[r.second_side!]} à ${ct(r.second_avg)} → paar ${ct(r.combined_avg)}`, sub: `${tag} · verwacht ${usd(N(r.net_expected) + N(r.safety_used) * N(r.first_shares), true)}` });
    if (r.status === "unhedged" || (r.status === "settled" && r.was_hedged === false)) evs.push({ k: `${r.id}u`, at: r.updated_at && r.status === "unhedged" ? r.updated_at : r.end_ts, icon: "⚠", cls: "bad", text: `Ongedekt: ${SIDE[r.first_side!]} blijft open`, sub: tag });
    if (r.status === "settled" && r.settled_at) evs.push({ k: `${r.id}s`, at: r.settled_at, icon: N(r.pnl) >= 0 ? "$" : "✕", cls: N(r.pnl) >= 0 ? "ok" : "bad", text: `Afgewikkeld: ${SIDE[r.winner!]} won → ${usd(r.pnl, true)}`, sub: `${tag} · ${r.resolution ?? ""}` });
    if (r.status === "skipped" && r.first_side === null) evs.push({ k: `${r.id}x`, at: r.updated_at, icon: "·", cls: "skip", text: "Ronde overgeslagen", sub: `${tag} · ${r.note ?? ""}` });
  }
  evs.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <div className="w-card w-feed">
      <div className="c-head"><span>Live gebeurtenissen</span><span className="muted small">nieuwste boven</span></div>
      <ul>{evs.slice(0, 30).map((e) => (
        <li key={e.k} className={`w-ev ${e.cls} ${now - Date.parse(e.at) < 15_000 ? "fresh" : ""}`}>
          <span className="w-ev-i">{e.icon}</span>
          <div><div className="w-ev-t">{e.text}</div><div className="w-ev-s">{local(e.at)} · {e.sub}</div></div>
        </li>
      ))}{!evs.length ? <li className="muted">Nog niets gebeurd.</li> : null}</ul>
    </div>
  );
}

function Equity({ rounds }: { rounds: Round[] }) {
  const done = rounds.filter((r) => r.status === "settled" && r.settled_at).sort((a, b) => Date.parse(a.settled_at!) - Date.parse(b.settled_at!));
  let cum = 0; const pts = [0, ...done.map((r) => (cum += N(r.pnl)))];
  const Wd = 380, H = 90, lo = Math.min(0, ...pts), hi = Math.max(0.01, ...pts);
  const x = (i: number) => (i / Math.max(1, pts.length - 1)) * (Wd - 8) + 4, y = (v: number) => 6 + (1 - (v - lo) / (hi - lo)) * (H - 12);
  return (
    <div className="w-card">
      <div className="c-head"><span>Resultaat over tijd</span><span className={`num ${cls(cum)}`}>{usd(cum, true)}</span></div>
      {done.length ? (<svg viewBox={`0 0 ${Wd} ${H}`} className="w-eq" preserveAspectRatio="none">
        <line x1="0" x2={Wd} y1={y(0)} y2={y(0)} className="grid" />
        <path d={`M${x(0)},${y(0)} ` + pts.map((v, i) => `L${x(i)},${y(v)}`).join(" ") + ` L${x(pts.length - 1)},${y(0)} Z`} className={`w-eq-a ${cum >= 0 ? "pos" : "neg"}`} />
        <path d={pts.map((v, i) => `${i ? "L" : "M"}${x(i)},${y(v)}`).join(" ")} className={`w-eq-l ${cum >= 0 ? "pos" : "neg"}`} />
      </svg>) : <div className="muted small pad">Nog geen afgewikkelde rondes in beeld.</div>}
      <div className="muted small pad">laatste {done.length} afgewikkelde rondes</div>
    </div>
  );
}

function RulesSummary({ rounds, cfg }: { rounds: Round[]; cfg: Cfg }) {
  const checked = rounds.filter((r) => r.audit?.length);
  const all = checked.flatMap((r) => r.audit!);
  const bad = all.filter((c) => !c.ok);
  const legacy = rounds.filter((r) => r.first_side && !r.audit?.length && ["hedged", "settled", "unhedged"].includes(r.status)).length;
  return (
    <div className={`w-card w-rules ${bad.length ? "bad" : "ok"}`}>
      <div className="c-head"><span>Regelcontrole</span><span className={`w-pill ${bad.length ? "bad" : "ok"}`}>{bad.length ? `${bad.length} afwijking(en)` : "alles klopt"}</span></div>
      <div className="pad small">
        <b>{all.length - bad.length}/{all.length}</b> controles geslaagd over <b>{checked.length}</b> rondes: echte orderboekprijzen, kosten volgens de formule van Polymarket,
        zelfde markt, andere kant, exact evenveel aandelen, paar ≤ {ct(cfg.target)} (lager mag altijd){hasFb(cfg) ? ` of noodrem ≤ ${ct(cfg.fallback)} pas na ${mmss(cfg.fallbackSec * 1000)}` : ""}, uitslag van Polymarket en het resultaat tot op de cent.
        {legacy ? <div className="muted">{legacy} oudere ronde(s) van vóór deze controle hebben geen orderboekbewijs opgeslagen.</div> : null}
        {bad.slice(0, 5).map((c, i) => <div key={i} className="neg">✕ {c.rule}: {c.detail}</div>)}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- geschiedenis
const ST: Record<string, [string, string]> = {
  waiting: ["zoekt instap", ""], first_filled: ["wacht op 2e kant", "warn"], hedged: ["gedekt", "ok"], unhedged: ["ONGEDEKT", "bad"], skipped: ["overgeslagen", "skip"], settled: ["afgewikkeld", ""],
};
function History({ rounds, now }: { rounds: Round[]; now: number }) {
  return (
    <div className="w-card">
      <div className="c-head"><span>Alle rondes</span><span className="muted small">klik op een ronde voor het bewijs per regel</span></div>
      <div className="w-hist">
        {rounds.map((r) => {
          const [t0, c] = r.status === "settled" ? (r.was_hedged ? ["gedekt · afgewikkeld", "ok"] : ["ongedekt · afgewikkeld", "bad"]) : ST[r.status] ?? [r.status, ""];
          const t = r.hedge_mode === "fallback" ? `${t0} · noodrem` : t0;
          const a = r.audit ?? [], bad = a.filter((x) => !x.ok).length;
          const liveNow = Date.parse(r.start_ts) <= now && now < Date.parse(r.end_ts);
          return (
            <details key={r.id} className={`h-row ${liveNow ? "now" : ""}`}>
              <summary>
                <span className="num h-time"><i className="h-asset" style={{ color: AS[r.asset ?? "btc"].c }}>{AS[r.asset ?? "btc"].n}</i> {et(r.start_ts)}</span>
                <span className={`w-pill ${c}`}>{liveNow ? "● " : ""}{t}</span>
                <span className="h-legs small">{r.first_side ? `${r.first_shares} × ${SIDE[r.first_side]} ${ct(r.first_avg)}` : "–"}{r.second_side ? ` + ${SIDE[r.second_side]} ${ct(r.second_avg)}` : ""}</span>
                <span className="num h-pair">{ct(r.combined_avg)}</span>
                <span className="small h-win">{r.winner ? `${SIDE[r.winner]} won` : ""}</span>
                <span className={`num h-pnl ${cls(r.pnl)}`}>{r.pnl !== null ? usd(r.pnl, true) : r.net_expected !== null ? <span className="muted">≈ {usd(N(r.net_expected) + N(r.safety_used) * N(r.first_shares), true)}</span> : ""}</span>
                <span className={`small h-audit ${bad ? "neg" : a.length ? "pos" : "muted"}`}>{a.length ? (bad ? `✕ ${bad} fout` : `✓ ${a.length}/${a.length}`) : ""}</span>
              </summary>
              <div className="h-detail">
                {r.note ? <div className="muted small">{r.note}</div> : null}
                {a.length ? <ul className="w-checks">{a.map((x, i) => <li key={i} className={x.ok ? "ok" : "bad"}><b>{x.ok ? "✓" : "✕"} {x.rule}</b><span>{x.detail}</span></li>)}</ul>
                  : <div className="muted small">{r.first_side ? "Nog geen regelcontrole (wordt gedaan bij gedekt / ongedekt / afgewikkeld)." : "Geen aankoop in deze ronde."}</div>}
              </div>
            </details>
          );
        })}
      </div>
    </div>
  );
}
