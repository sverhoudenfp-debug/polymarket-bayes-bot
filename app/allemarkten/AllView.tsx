"use client";
// Strategie 12 (Polymarket ↔ Kalshi), 13 (Polymarket ↔ predict.fun) en 14 (Kalshi ↔ predict.fun) naast elkaar: saldo, gevolgde markten en trades.
import Link from "next/link";
import { useEffect, useState } from "react";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch { return null; }
}
const N = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const ct = (x: unknown) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(1)}¢`);
const when = (t: string | null | undefined) => (t ? new Date(t).toLocaleString("nl-NL", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "–");
const left = (t: string | null | undefined, now: number) => {
  const ms = Date.parse(t ?? "") - now;
  if (!Number.isFinite(ms)) return "–";
  if (ms <= 0) return "afgelopen";
  const h = Math.floor(ms / 3600_000), m = Math.floor((ms % 3600_000) / 60_000);
  return h ? `nog ${h} u ${m} min` : `nog ${m} min`;
};

type Stats = Record<string, number | string | null>;
type Watch = { id: number; q: string; end: string; best: number | null; at: string | null };
type Trade = { id: string; q: string; at: string; status: string; pairs: number; cost: number; pnl: number | null; exp: number | null; note: string | null; audit?: { rule: string; ok: boolean; detail: string }[] };

function useData() {
  const [d, setD] = useState<{ s12: Stats | null; s13: Stats | null; s14: Stats | null; w12: Watch[]; w13: Watch[]; w14: Watch[]; t12: Trade[]; t13: Trade[]; t14: Trade[]; disc: Record<string, unknown> | null } | null>(null);
  useEffect(() => {
    let stop = false;
    const load = async () => {
      const [s12, s13, w12, w13, g12, g13, s14, w14, g14, disc] = await Promise.all([
        get<Stats[]>("pm_xa12_stats?select=*"),
        get<Stats[]>("pm_xpa_stats?select=*"),
        get<Record<string, unknown>[]>(`pm_cross_markets?select=id,pm_question,pm_end,best_combined,price_at&matching_status=in.(ai_checked,approved)&pm_end=gt.${new Date().toISOString()}&order=best_combined.asc.nullslast&limit=40`),
        get<Record<string, unknown>[]>(`pm_xpa_pairs?select=id,pm_question,end_ts,best_combined,best_at&status=eq.active&end_ts=gt.${new Date().toISOString()}&order=best_combined.asc.nullslast&limit=40`),
        get<Record<string, unknown>[]>("pm_cross_execution?select=group_id,execution_status,hedged_pairs,total_cost,total_fees,pnl,expected_payout,created_at,error_message,track,cross:pm_cross_markets(pm_question)&track=eq.strict&order=created_at.desc&limit=40"),
        get<Record<string, unknown>[]>("pm_xpa_groups?select=id,status,pairs,invested,pnl,net_expected,created_at,audit,fills,pair:pm_xpa_pairs(pm_question)&order=created_at.desc&limit=40"),
        get<Stats[]>("pm_xka_stats?select=*"),
        get<Record<string, unknown>[]>(`pm_xka_pairs?select=id,pf_question,end_ts,best_combined,best_at&status=eq.active&end_ts=gt.${new Date().toISOString()}&order=best_combined.asc.nullslast&limit=40`),
        get<Record<string, unknown>[]>("pm_xka_groups?select=id,status,pairs,invested,pnl,net_expected,created_at,audit,pair:pm_xka_pairs(pf_question)&order=created_at.desc&limit=40"),
        get<Record<string, unknown>[]>("pm_xa_discovery?select=last&id=eq.1"),
      ]);
      if (stop) return;
      setD({
        s12: s12?.[0] ?? null, s13: s13?.[0] ?? null, s14: s14?.[0] ?? null,
        disc: ((disc?.[0]?.last as Record<string, unknown>) ?? null),
        w14: (w14 ?? []).map((r) => ({ id: N(r.id), q: String(r.pf_question ?? ""), end: String(r.end_ts ?? ""), best: r.best_combined === null ? null : N(r.best_combined), at: r.best_at as string | null })),
        t14: (g14 ?? []).map((g) => ({ id: String(g.id), q: String((g.pair as { pf_question?: string } | null)?.pf_question ?? ""), at: String(g.created_at), status: String(g.status),
          pairs: N(g.pairs), cost: N(g.invested), pnl: g.pnl === null ? null : N(g.pnl), exp: g.net_expected === null ? null : N(g.net_expected), note: null, audit: (g.audit as Trade["audit"]) ?? undefined })),
        w12: (w12 ?? []).map((r) => ({ id: N(r.id), q: String(r.pm_question ?? ""), end: String(r.pm_end ?? ""), best: r.best_combined === null ? null : N(r.best_combined), at: r.price_at as string | null })),
        w13: (w13 ?? []).map((r) => ({ id: N(r.id), q: String(r.pm_question ?? ""), end: String(r.end_ts ?? ""), best: r.best_combined === null ? null : N(r.best_combined), at: r.best_at as string | null })),
        t12: (g12 ?? []).map((g) => ({ id: String(g.group_id), q: String((g.cross as { pm_question?: string } | null)?.pm_question ?? "interne combinatie"), at: String(g.created_at), status: String(g.execution_status),
          pairs: N(g.hedged_pairs), cost: N(g.total_cost) + N(g.total_fees), pnl: g.pnl === null ? null : N(g.pnl), exp: g.expected_payout === null ? null : N(g.expected_payout) - N(g.total_cost) - N(g.total_fees), note: (g.error_message as string) ?? null })),
        t13: (g13 ?? []).map((g) => ({ id: String(g.id), q: String((g.pair as { pm_question?: string } | null)?.pm_question ?? ""), at: String(g.created_at), status: String(g.status),
          pairs: N(g.pairs), cost: N(g.invested), pnl: g.pnl === null ? null : N(g.pnl), exp: g.net_expected === null ? null : N(g.net_expected), note: null, audit: (g.audit as Trade["audit"]) ?? undefined })),
      });
    };
    load();
    const t = setInterval(load, 10_000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  return d;
}

type Board = { rows: { id: number; q: string; end: string; best: number | null; side: string; net: number | null }[]; meta: Record<string, unknown>; updated_at: string };
function useBoards() {
  const [b, setB] = useState<Record<number, Board>>({});
  useEffect(() => {
    let stop = false;
    const load = async () => {
      const r = await get<(Board & { strategy: number })[]>("pm_live_board?select=*");
      if (!stop && r) setB(Object.fromEntries(r.map((x) => [x.strategy, x])));
    };
    load();
    const t = setInterval(load, 2000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  return b;
}

function Panel({ n, title, sub, accent, s, watch, trades, now, ai, scope, empty, board }: { n: string; title: string; sub: string; accent: string; s: Stats | null; watch: Watch[]; trades: Trade[]; now: number; ai?: boolean; scope?: string; empty?: string; board?: Board }) {
  const [open, setOpen] = useState<string | null>(null);
  const bank = N(s?.bankroll ?? 100), bal = N(s?.balance ?? bank), pnl = bal - bank;
  const liveAge = board && now ? Math.max(0, Math.round((now - Date.parse(board.updated_at)) / 1000)) : null;
  const rows = board && liveAge !== null && liveAge < 120 ? board.rows : watch.map((w) => ({ id: w.id, q: w.q, end: w.end, best: w.at && now - Date.parse(w.at) < 10 * 60_000 ? w.best : null, side: "", net: null }));
  return (
    <section className="am-panel" style={{ "--a": accent } as React.CSSProperties}>
      <header className="am-h">
        <span className="am-n">{n}</span>
        <div><b>{title}</b><em>{sub}</em></div>
      </header>
      {scope ? <p className="am-scope">{scope}</p> : null}
      <div className="am-bal">
        <div><span>Testsaldo</span><b>{usd(bal)}</b><em className={pnl >= 0 ? "pos" : "neg"}>{usd(pnl, true)} sinds start {usd(bank)}</em></div>
        <div className="am-k">
          <span><b>{N(s?.traded)}</b> trades</span>
          <span><b>{N(s?.wins)}</b>/<b>{N(s?.losses)}</b> winst/verlies</span>
          <span><b>{N(s?.open_groups)}</b> wacht op uitslag</span>
          <span><b>{N(s?.pairs_active)}</b> gekoppelde markten</span>
          {ai ? <span><b>{N(s?.pairs_queue)}</b> in de AI-wachtrij · AI {usd(N(s?.ai_cost))}</span> : <span><b>{N(s?.pairs_rejected)}</b> koppelingen afgekeurd</span>}
          <span className={N(s?.mismatches) ? "neg" : ""}><b>{N(s?.mismatches)}</b> keer platforms oneens</span>
        </div>
      </div>

      <h3>Alle gevolgde markten <em>{liveAge !== null && liveAge < 15 ? <span className="am-live">● live, elke seconde bekeken</span> : "goedkoopste paar (koopgrens 97¢)"}</em></h3>
      {rows.length ? (
        <ul className="am-w am-scroll">
          {rows.map((w, i) => {
            const v = w.best;
            const pct = v === null ? 0 : Math.max(0, Math.min(1, (1.15 - v) / 0.25));
            return (
              <li key={w.id} className={v !== null && v <= 0.97 ? "hit" : ""} title={w.side || undefined}>
                <span className="am-rank num">{i + 1}</span>
                <span className="am-q" title={w.q}>{w.q}</span>
                <span className="am-bar" aria-hidden><i style={{ width: `${pct * 100}%` }} /><s /></span>
                <b className="num">{ct(v)}</b>
                <em>{left(w.end, now)}</em>
              </li>
            );
          })}
        </ul>
      ) : <p className="am-empty">{empty ?? (ai ? "Nog geen markten waarvan de AI heeft bevestigd dat ze op beide platforms exact gelijk zijn. De bot zoekt elke 10 minuten verder." : "Nog geen gekoppelde markten die binnen 48 uur sluiten. De bot kijkt elke 10 minuten opnieuw.")}</p>}
      {rows.length ? <p className="am-foot">{rows.length} markten · bovenaan het goedkoopste paar · gekocht wordt pas bij ≤ 97¢ én ≥ 1¢ winst per paar na kosten{liveAge !== null ? ` · bijgewerkt ${liveAge} s geleden` : ""}</p> : null}

      <h3>Trades</h3>
      {trades.length ? (
        <ul className="am-t">
          {trades.map((t) => {
            const settled = t.status === "settled", v = settled ? t.pnl : t.exp;
            return (
              <li key={t.id}>
                <button onClick={() => setOpen(open === t.id ? null : t.id)} aria-expanded={open === t.id}>
                  <span className="am-q">{t.q}</span>
                  <em>{when(t.at)} · {t.pairs} paren · {usd(t.cost)}</em>
                  <span className={`am-st ${settled ? "done" : t.status === "failed" ? "fail" : "wait"}`}>{settled ? "afgewikkeld" : t.status === "failed" ? "niet gelukt" : "wacht op uitslag"}</span>
                  <b className={`num ${N(v) >= 0 ? "pos" : "neg"}`}>{v === null ? "–" : `${settled ? "" : "≈ "}${usd(N(v), true)}`}</b>
                </button>
                {open === t.id ? (
                  <div className="am-d">
                    {t.note ? <p>{t.note}</p> : null}
                    {t.audit?.length ? <ul>{t.audit.map((c, i) => <li key={i} className={c.ok ? "ok" : "bad"}><span>{c.ok ? "✓" : "✗"}</span><b>{c.rule}</b><em>{c.detail}</em></li>)}</ul> : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : <p className="am-empty">Nog geen trades. De bot koopt alleen als een paar ≤ 97¢ kost en er na alle kosten ≥ 1¢ per paar overblijft.</p>}
    </section>
  );
}

export default function AllView() {
  const d = useData();
  const boards = useBoards();
  const [now, setNow] = useState(0);
  useEffect(() => { setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#7c5cff", color: "#fff" }}>12–14</span>
          <div><div className="w-title">Test · Alle markten</div><div className="w-sub">Nieuws, weer, politiek, cultuur … (geen crypto, geen sport) · sluit binnen 48 uur · regels van strategie 6 · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: 0 }}>
          Alle drie de strategieën kopen JA op het ene platform en NEE op het andere voor <b>exact dezelfde vraag</b>, zodat er altijd precies één kant uitbetaalt.
          Alleen als beide samen ≤ 97¢ kosten en er na alle kosten ≥ 1¢ per paar overblijft. Daarna dezelfde stappen als strategie 6: twee prijscontroles binnen 3 s,
          verse orderboeken, beide orders tegelijk, tweede poging ≤ $1,01 of terugverkopen, max 3 aankopen per markt, niet in de laatste 2 minuten.
          Inzet: 5% van het eigen testsaldo per markt (10% bij ≥ 5¢ winst per paar).
        </p>
        {!d ? <p className="am-empty">Laden…</p> : (
          <div className="am-grid">
            <Panel n="12" title="Polymarket ↔ Kalshi" sub="Koppelen met AI-controle: zelfde vraag, datum, meetbron en regels" accent="#2fb8ff" s={d.s12} watch={d.w12} trades={d.t12} now={now} board={boards[12]} ai
              scope={`Zoekt koppelingen door álle Polymarket-markten die binnen 48 uur sluiten te vergelijken met ${N(d.disc?.now_kalshi_total).toLocaleString("nl-NL")} Kalshi-markten (±400 per 10 min, rondgaand). Gekoppelde markten worden elke seconde bekeken.`} />
            <Panel n="13" title="Polymarket ↔ predict.fun" sub="Koppeling vermeld door predict.fun zelf; vraag en einddatum gecontroleerd" accent="#f0b90b" s={d.s13} watch={d.w13} trades={d.t13} now={now} board={boards[13]}
              scope={`Bekijkt elke seconde alle ${N(d.s13?.pairs_active).toLocaleString("nl-NL")} gekoppelde markten (buiten crypto, aandelen, sport) die binnen 48 uur sluiten; prijzen komen live binnen. De lijst van predict.fun wordt elke 10 min volledig ververst.`} />
            <Panel n="14" title="Kalshi ↔ predict.fun" sub="Keten: predict.fun → Polymarket (door predict.fun vermeld) → Kalshi (door de AI goedgekeurd)" accent="#21c07a" s={d.s14} watch={d.w14} trades={d.t14} now={now} board={boards[14]}
              scope={`Legt alle ${N(d.s14?.pf_watched).toLocaleString("nl-NL")} predict.fun-markten van strategie 13 naast Kalshi, via de Kalshi-koppelingen die de AI van strategie 12 heeft goedgekeurd. Gekoppelde markten worden elke seconde bekeken.`}
              empty="Nog geen predict.fun-markt waarvoor de AI een exact gelijke Kalshi-markt heeft gevonden. Zodra strategie 12 er een goedkeurt die ook op predict.fun staat, verschijnt hij hier." />
          </div>
        )}
      </main>
    </>
  );
}
