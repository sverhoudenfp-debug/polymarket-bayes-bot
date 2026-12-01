"use client";
// Strategie 6 · alle markten: Polymarket US ↔ Kalshi, geen sport, alleen markten die binnen 48 uur sluiten.
// Koppelingen worden met harde regels gecontroleerd (zelfde bron, station, meetmoment, afronding, voorwaarde).
import { useEffect, useMemo, useState } from "react";
import Hero from "./Hero";
import { useNewEvents } from "./Toasts";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

type Check = { rule: string; ok: boolean; detail: string };
type Lv = { price: number; size: number };
export type UsPair = {
  id: number; us_slug: string; k_ticker: string; kind: string; asset: string; label: string | null; us_question: string | null; k_title: string | null;
  us_end: string; relation: "same" | "opposite"; status: string; reject_reason: string | null; best_combined: number | null; price_at: string | null;
  quotes: { us_yes: number | null; us_no: number | null; k_yes: number | null; k_no: number | null } | null; note: string | null; checks: Check[] | null;
};
type Fill = {
  at: string; us_side: "yes" | "no"; k_side: "yes" | "no"; pairs: number; us_shares: number; us_avg: number; us_cost: number; us_fees: number; us_levels: Lv[];
  k_shares: number; k_avg: number; k_cost: number; k_fees: number; combined: number; net_expected: number; rehedge_note?: string;
};
export type UsGroup = {
  id: number; pair_id: number; status: string; fill: Fill; pairs: number; invested: number; fees: number; net_expected: number; label: string | null;
  us_end: string; us_result: string | null; k_result: string | null; payout: number | null; pnl: number | null; mismatch: boolean | null; audit: Check[] | null;
  created_at: string; settled_at: string | null; note: string | null;
};
export type XusStats = {
  reset_at: string; bankroll: number; balance: number; cash_free: number; groups: number; open_groups: number; settled: number; wins: number; losses: number;
  pnl: number; expected_open: number; fees_paid: number; pairs: number; avg_all_in: number | null; mismatches: number; pairs_active: number; pairs_rejected: number; best_now: number | null;
};
export type XusCfg = { maxCombined: number; minNet: number; maxHours: number; enabled: boolean; resetAt: string };
type Info = { at: string; crypto_above?: number; crypto_range?: number; temp?: number; other?: number; kalshi_events?: number };

const N = (x: unknown) => Number(x ?? 0);
const ct = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(d)}¢`);
const usd = (x: number | null | undefined, sign = false) => {
  if (x === null || x === undefined) return "–";
  const v = Number(x), s = sign ? (v > 0 ? "+" : v < 0 ? "−" : "") : v < 0 ? "−" : "";
  return `${s}$${Math.abs(v).toFixed(2)}`;
};
const cls = (x: number | null | undefined) => (!x ? "" : Number(x) > 0 ? "pos" : "neg");
const left = (iso: string, now: number) => {
  const m = Math.round((Date.parse(iso) - now) / 60_000);
  return m < 0 ? "gesloten" : m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} u ${m % 60 ? `${m % 60} m` : ""}` : `${Math.round(m / 1440)} d`;
};
const et = (iso: string) => new Date(iso).toLocaleString("nl-NL", { timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit" });
const KIND: Record<string, { n: string; i: string; c: string }> = {
  crypto_above: { n: "Crypto boven/onder", i: "≥", c: "#f7931a" }, crypto_range: { n: "Crypto bandbreedte", i: "↔", c: "#8c8cff" }, temp: { n: "Temperatuur", i: "°", c: "#3fd0e0" },
};

export default function UsAllBoard({ stats, cfg, initPairs, initGroups }: { stats: XusStats | null; cfg: XusCfg; initPairs: UsPair[]; initGroups: UsGroup[] }) {
  const [pairs, setPairs] = useState(initPairs);
  const [groups, setGroups] = useState(initGroups);
  const [info, setInfo] = useState<Info | null>(null);
  const [rej, setRej] = useState<UsPair[]>([]);
  const [kind, setKind] = useState<string>("alle");
  const [now, setNow] = useState(0);

  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const load = async () => {
      const [p, g, i] = await Promise.all([
        get<UsPair[]>(`pm_us_pairs?select=id,us_slug,k_ticker,kind,asset,label,us_question,k_title,us_end,relation,status,reject_reason,best_combined,price_at,quotes,note,checks&status=eq.active&us_end=gt.${encodeURIComponent(new Date().toISOString())}&order=best_combined.asc.nullslast&limit=300`),
        get<UsGroup[]>(`pm_us_groups?select=*&created_at=gte.${encodeURIComponent(cfg.resetAt)}&order=created_at.desc&limit=200`),
        get<{ info: Info }[]>("pm_us_info?select=info&id=eq.1"),
      ]);
      if (p) setPairs(p); if (g) setGroups(g); if (i?.[0]) setInfo(i[0].info);
    };
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [cfg.resetAt]);
  useEffect(() => {
    const t = setTimeout(async () => { const r = await get<UsPair[]>("pm_us_pairs?select=id,us_slug,k_ticker,kind,asset,label,us_question,k_title,us_end,relation,status,reject_reason,best_combined,price_at,quotes,note,checks&status=eq.rejected&order=updated_at.desc&limit=40"); if (r) setRej(r); }, 400);
    return () => clearTimeout(t);
  }, []);

  useNewEvents(groups, (g) => {
    const out: [string, { kind: "buy" | "win" | "loss" | "warn"; title: string; sub?: string; value?: string }][] = [];
    out.push([`${g.id}b`, g.pairs > 0
      ? { kind: "buy", title: `${g.pairs} paren gekocht`, sub: `${g.label ?? ""} · ${ct(g.fill?.combined)}`, value: usd(g.net_expected, true) }
      : { kind: "warn", title: "Andere kant niet gevuld", sub: "teruggedraaid tegen de echte biedprijs", value: usd(g.pnl, true) }]);
    if (g.status === "settled" && g.pairs > 0) out.push([`${g.id}s`, { kind: N(g.pnl) >= 0 ? "win" : "loss", title: N(g.pnl) >= 0 ? "Winst" : "Verlies", sub: g.label ?? "", value: usd(g.pnl, true) }]);
    return out;
  }, now > 0);

  const kinds = useMemo(() => [...new Set(pairs.map((p) => p.kind))], [pairs]);
  if (!now) return <div className="w-boot"><span className="w-logo">6</span> Strategie laden…</div>;
  const s = stats ?? ({} as XusStats);
  const bank = N(s.bankroll ?? 100);
  const lastPrice = pairs.reduce((m, p) => Math.max(m, p.price_at ? Date.parse(p.price_at) : 0), 0);
  const live = cfg.enabled && lastPrice > 0 && now - lastPrice < 60_000;
  const shown = pairs.filter((p) => kind === "alle" || p.kind === kind);
  const settled = groups.filter((g) => g.status === "settled" && g.settled_at).sort((a, b) => Date.parse(a.settled_at!) - Date.parse(b.settled_at!));
  const facts = [
    { l: "Verwacht (open)", v: usd(N(s.expected_open), true), c: cls(N(s.expected_open)) },
    { l: "Trades", v: `${s.groups ?? 0} · ${Math.round(N(s.pairs))} paren` },
    { l: "Winst / verlies", v: `${s.wins ?? 0} / ${s.losses ?? 0}` },
    { l: "Gekoppelde markten", v: `${s.pairs_active ?? pairs.length}` },
    { l: "Kosten betaald", v: usd(N(s.fees_paid)) },
    { l: "Beste paar nu", v: ct(s.best_now), c: s.best_now !== null && N(s.best_now) <= cfg.maxCombined ? "pos" : "" },
  ];
  const lo = 0.9, hi = 1.1, pos = (v: number) => Math.max(2, Math.min(100, ((v - lo) / (hi - lo)) * 100));

  return (
    <div className="w-board">
      <Hero name="Alle markten · Polymarket US ↔ Kalshi" accent="#ff7ab6" balance={N(s.balance ?? bank)} start={bank} pnl={N(s.pnl)} facts={facts}
        pts={(() => { let c = 0; return settled.map((g) => ({ t: Date.parse(g.settled_at!), v: (c += N(g.pnl)), d: N(g.pnl), label: g.label ?? undefined })); })()} />

      <div className="ua-status">
        <span className={`w-pill fixed ${live ? "ok" : cfg.enabled ? "warn" : "bad"}`}><i className={`w-dot ${live ? "live" : ""}`} />{!cfg.enabled ? "UIT" : live ? "LIVE" : "WACHT"}</span>
        <span>Laatste prijs <b className="num">{lastPrice ? `${Math.max(0, Math.round((now - lastPrice) / 1000))} s geleden` : "nog niet"}</b> <span className="muted">· ±elke 2 s · sluit binnen {cfg.maxHours} uur · geen sport</span></span>
        {info ? <span className="ua-mix">
          <span><b>{N(info.crypto_above) + N(info.crypto_range)}</b> crypto-prijs</span>
          <span><b>{N(info.temp)}</b> temperatuur <em className="muted">(Kalshi meet via een andere bron → niet gekocht)</em></span>
          <span><b>{N(info.other)}</b> zonder Kalshi-tegenhanger</span>
        </span> : null}
      </div>

      <div className="w-card">
        <div className="c-head">
          <span>Gekoppelde markten — dichtst bij een kans eerst</span>
          <span className="seg sm">
            {["alle", ...kinds].map((k) => <button key={k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>{k === "alle" ? `Alle (${pairs.length})` : `${KIND[k]?.n ?? k} (${pairs.filter((p) => p.kind === k).length})`}</button>)}
          </span>
        </div>
        <div className="ua-table">
          <div className="ua-tr ua-th"><span>Markt</span><span className="hide-sm">PM US JA / NEE</span><span className="hide-sm">Kalshi JA / NEE</span><span>Beste paar</span><span className="hide-sm">Sluit over</span></div>
          {shown.slice(0, 40).map((p) => {
            const c = p.best_combined === null ? null : Number(p.best_combined), ok = c !== null && c <= cfg.maxCombined + 1e-9;
            const q = p.quotes ?? { us_yes: null, us_no: null, k_yes: null, k_no: null };
            return (
              <details key={p.id} className="ua-row">
                <summary className="ua-tr">
                  <span className="ua-m"><i className="ua-k" style={{ color: KIND[p.kind]?.c, borderColor: KIND[p.kind]?.c }}>{KIND[p.kind]?.i ?? "?"}</i>
                    <span><b>{p.label ?? p.us_question}</b><em className="muted">{et(p.us_end)} ET · {p.relation === "opposite" ? "omgekeerde markt op Kalshi" : "zelfde markt op Kalshi"}{p.note ? ` · ${p.note}` : ""}</em></span></span>
                  <span className="num hide-sm">{ct(q.us_yes, 0)} / {ct(q.us_no, 0)}</span>
                  <span className="num hide-sm">{ct(q.k_yes, 0)} / {ct(q.k_no, 0)}</span>
                  <span className="ua-best">{c !== null ? <><b className={`num ${ok ? "pos" : ""}`}>{ct(c)}</b><span className="x-bar"><i className={ok ? "ok" : ""} style={{ width: `${pos(c)}%` }} /><em style={{ left: `${pos(cfg.maxCombined)}%` }} /></span></> : <span className="muted small">wacht op prijs</span>}</span>
                  <span className="small muted hide-sm">{left(p.us_end, now)}</span>
                </summary>
                <div className="h-detail">
                  <div className="small" style={{ marginBottom: 6 }}><b>PM US:</b> {p.us_question} <span className="muted">({p.us_slug})</span><br /><b>Kalshi:</b> {p.k_title} <span className="muted">({p.k_ticker})</span></div>
                  {p.checks?.length ? <ul className="w-checks">{p.checks.map((x, i) => <li key={i} className={x.ok ? "ok" : "bad"}><b>{x.ok ? "✓" : "✕"} {x.rule}</b><span>{x.detail}</span></li>)}</ul> : null}
                </div>
              </details>
            );
          })}
          {!shown.length ? <div className="pad muted small">{info ? "Nog geen gekoppelde markten met een prijs. De bot loopt elke paar minuten nieuwe Kalshi-markten na." : "De eerste koppelronde loopt nog…"}</div> : null}
        </div>
      </div>

      <div className="w-card">
        <div className="c-head"><span>Trades</span><span className="muted small">klik voor bewijs per regel</span></div>
        <div className="w-hist">
          {groups.map((g) => {
            const a = g.audit ?? [], bad = a.filter((x) => !x.ok).length, f = g.fill;
            const st = g.status === "settled" ? [N(g.pnl) >= 0 ? "afgewikkeld · winst" : "afgewikkeld · verlies", N(g.pnl) >= 0 ? "ok" : "bad"] : ["wacht op uitslag", "warn"];
            return (
              <details key={g.id} className="h-row">
                <summary>
                  <span className="num h-time">{new Date(g.created_at).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}</span>
                  <span className={`w-pill ${st[1]}`}>{st[0]}{g.mismatch ? " · ⚠ oneens" : ""}</span>
                  <span className="h-legs small">{g.label} · {g.pairs}× PM US {f?.us_side?.toUpperCase()} + Kalshi {f?.k_side?.toUpperCase()} = {ct(f?.combined)}</span>
                  <span className="num h-pair">{g.pairs ? ct(N(g.invested) / N(g.pairs)) : "–"}</span>
                  <span className="small h-win">{g.us_result ? `PM US ${g.us_result.toUpperCase()} · K ${String(g.k_result ?? "?").toUpperCase()}` : `sluit over ${left(g.us_end, now)}`}</span>
                  <span className={`num h-pnl ${cls(g.pnl ?? g.net_expected)}`}>{g.pnl !== null ? usd(g.pnl, true) : <span className="muted">≈ {usd(g.net_expected, true)}</span>}</span>
                  <span className={`small h-audit ${bad ? "neg" : a.length ? "pos" : "muted"}`}>{a.length ? (bad ? `✕ ${bad} fout` : `✓ ${a.length}/${a.length}`) : ""}</span>
                </summary>
                <div className="h-detail">
                  {f ? <div className="small" style={{ marginBottom: 6 }}>PM US {f.us_shares} × {ct(f.us_avg)} ({usd(f.us_cost)} + {usd(f.us_fees)} kosten) · Kalshi {f.k_shares} × {ct(f.k_avg)} ({usd(f.k_cost)} + {usd(f.k_fees)} kosten) · beide tegelijk verstuurd{f.rehedge_note ? ` · ${f.rehedge_note}` : ""} → verwacht {usd(f.net_expected, true)}</div> : null}
                  {a.length ? <ul className="w-checks">{a.map((x, i) => <li key={i} className={x.ok ? "ok" : "bad"}><b>{x.ok ? "✓" : "✕"} {x.rule}</b><span>{x.detail}</span></li>)}</ul> : null}
                </div>
              </details>
            );
          })}
          {!groups.length ? <div className="pad muted small">Nog geen trades. De bot koopt pas als een paar na alle kosten van beide platforms echt ≥ {ct(cfg.minNet, 0)} winst geeft.</div> : null}
        </div>
      </div>

      {rej.length ? (
        <details className="w-card ua-rej">
          <summary className="c-head"><span>Afgewezen koppelingen ({s.pairs_rejected ?? rej.length})</span><span className="muted small">zelfde vraag, maar een regel verschilt — nooit gekocht</span></summary>
          <ul className="x-list">{rej.map((p) => <li key={p.id} className="x-item"><div className="x-q">{p.label ?? p.us_question}<div className="muted">✕ {p.reject_reason}</div></div></li>)}</ul>
        </details>
      ) : null}
    </div>
  );
}
