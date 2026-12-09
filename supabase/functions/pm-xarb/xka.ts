// Strategie 14 (TEST) — Kalshi ↔ predict.fun: ALLE markten behalve crypto, aandelen/grondstoffen en sport,
// die binnen 48 uur sluiten (nieuws, weer, politiek, cultuur …). ALTIJD paper.
//
// Koppelen via een gecontroleerde keten (geen extra AI-kosten):
//   predict.fun → Polymarket: door predict.fun zelf vermeld, en door strategie 13 gecontroleerd (zelfde vraag, einddatum).
//   Polymarket → Kalshi: door de AI van strategie 12 goedgekeurd (zelfde vraag, datum, meetbron en regels).
// Bijna elke predict.fun-markt (buiten crypto/sport) is een kopie van een Polymarket-markt, dus zo wordt elke
// predict.fun-markt tegen heel Kalshi gelegd zonder alles twee keer door de AI te halen.
//
// Uitvoering = de regels van strategie 6 (zelfde als strategie 13): koopgrens 97¢, ≥ 1¢ winst per paar na kosten
// (+ veiligheidsmarge 0,5¢, ROI ≥ 1%), twee prijscontroles binnen 3 s, verse orderboeken, beide orders tegelijk (IOC;
// predict.fun met zijn vertraging), tweede poging ≤ $1,01 of terugverkopen, max 3 aankopen per markt, niet in de
// laatste 2 minuten. Inzet: 5% van het eigen testsaldo per markt, 10% bij ≥ 5¢ winst per paar.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Agent } from "./agent.ts";
import { short } from "./agent.ts";
import { kalshiBook, kalshiBooks, kalshiFeeModel, kalshiMarket, kalshiMarketsByTicker, kalshiSeries, type KBook } from "./kalshi.ts";
import { pfGet, pfToBook } from "./predictfun.ts";
import { type BoardRow, PfFeed, writeBoard } from "./live.ts";
import { chooseRehedge, levelsUsed } from "./xc15.ts";
import { CONFIRM_WINDOW_MS, EXCLUDED_TAGS, pfFeeModel, STOP_BEFORE_MS } from "./xpa.ts";
import { type FeeModel, type Level, planPairs, simulateIOC, simulateSell, takerFee } from "./xmath.ts";

// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cents = (x: number) => `${(x * 100).toFixed(1)}¢`;
const flip = (s: "yes" | "no"): "yes" | "no" => (s === "yes" ? "no" : "yes");
export const PF_BOOKS_PER_POLL = 1, POLL_MS = 3000;

export const xkaCfg = (s: S) => ({
  maxCombined: Number(s.xka_max_combined ?? 0.97), minNet: Number(s.xka_min_net_per_pair ?? 0.01), minRoi: Number(s.xka_min_roi ?? 0.01),
  safety: Number(s.xka_safety_margin ?? 0.005), maxSlippage: 0.03, maxHours: Number(s.xka_max_hours ?? s.xpa_max_hours ?? 48),
  stakePct: Number(s.xka_stake_pct ?? 0.05), bigPct: Number(s.xka_big_stake_pct ?? 0.1), bigNet: Number(s.xka_big_net_per_pair ?? 0.05),
  maxFills: Number(s.xka_max_fills ?? 3), bankroll: Number(s.xka_bankroll ?? 100), resetAt: String(s.xka_reset_at ?? "1970-01-01"),
});
export type XkaCfg = ReturnType<typeof xkaCfg>;

// ---------------------------------------------------------------- pure regels (getest in tests/xka.test.ts)

/** Welke predict.fun-kant hoort bij een Kalshi-kant, zodat er altijd precies één kant uitbetaalt. */
export const pfSideFor = (kSide: "yes" | "no", relation: "same" | "opposite"): "yes" | "no" => (relation === "same" ? flip(kSide) : kSide);

export type Combo = "kY" | "kN"; // Kalshi JA of Kalshi NEE (de predict.fun-kant volgt uit de relatie)
export type Rh = { platform: "k" | "pf"; shares: number; avg: number; cost: number; fees: number; levels: Level[] };
export type Uw = { platform: "k" | "pf"; shares: number; proceeds: number; fees: number };
export type XFill = {
  at: string; combo: Combo; k_side: "yes" | "no"; pf_side: "yes" | "no"; pairs: number;
  k_shares: number; k_avg: number; k_cost: number; k_fees: number; k_levels: Level[];
  pf_shares: number; pf_avg: number; pf_cost: number; pf_fees: number; pf_levels: Level[];
  rehedge: Rh | null; unwind: Uw | null; note?: string;
  combined: number; net_expected: number; big?: boolean; pf_delay_ms: number; k_delay_ms: number;
  limits: { max_combined: number; min_net: number; safety: number }; seen: number[];
};
export const fCost = (f: XFill) => r4(f.k_cost + f.k_fees + f.pf_cost + f.pf_fees + (f.rehedge ? f.rehedge.cost + f.rehedge.fees : 0) + (f.unwind ? f.unwind.fees - f.unwind.proceeds : 0));
export const fFees = (f: XFill) => r4(f.k_fees + f.pf_fees + (f.rehedge?.fees ?? 0) + (f.unwind?.fees ?? 0));
export function fHold(f: XFill) {
  let k = f.k_shares, pf = f.pf_shares;
  if (f.rehedge?.platform === "k") k += f.rehedge.shares; else if (f.rehedge) pf += f.rehedge.shares;
  if (f.unwind?.platform === "k") k -= f.unwind.shares; else if (f.unwind) pf -= f.unwind.shares;
  return { k: r4(k), pf: r4(pf) };
}
/** Uitbetaling na beide uitslagen ("tie" = 50/50 bij predict.fun). */
export function fPnl(f: XFill, kRes: "yes" | "no", pfRes: "yes" | "no" | "tie") {
  const h = fHold(f);
  const payout = (f.k_side === kRes ? h.k : 0) + (pfRes === "tie" ? 0.5 * h.pf : f.pf_side === pfRes ? h.pf : 0);
  return { payout: r4(payout), pnl: r4(payout - fCost(f)) };
}
/** Zijn de platforms het oneens (dan betaalt niet precies één kant uit)? */
export const isMismatch = (rel: "same" | "opposite", kRes: "yes" | "no", pfRes: "yes" | "no" | "tie") =>
  pfRes === "tie" || (rel === "same" ? kRes !== pfRes : kRes === pfRes);

export type Check = { rule: string; ok: boolean; detail: string };
// deno-lint-ignore no-explicit-any
export function auditXka(g: any, pair: any): Check[] {
  const out: Check[] = [];
  const fills: XFill[] = g.fills ?? [];
  const kFee = (pair?.k_fee ?? { kind: "unknown", reason: "?" }) as FeeModel, pfFee = pfFeeModel(pair?.pf_fee_bps);
  const rel = (pair?.relation ?? "same") as "same" | "opposite";
  const add = (rule: string, ok: boolean, detail: string) => out.push({ rule, ok, detail });
  add("Koppeling predict.fun → Polymarket (door predict.fun zelf vermeld)", !!pair?.xpa_pair_id, `strategie 13-koppeling #${pair?.xpa_pair_id ?? "–"}`);
  add("Koppeling Polymarket → Kalshi door AI goedgekeurd", !!pair?.cross_market_id, `${pair?.kalshi_ticker ?? "–"} (${rel === "same" ? "zelfde vraag" : "omgekeerde vraag"})`);
  add("Geen crypto, aandelen of sport", !EXCLUDED_TAGS.test((pair?.tags ?? []).join(" ")), (pair?.tags ?? []).join(", ") || "–");
  if (fills.length > 3) add("Max 3 aankopen per markt", false, `${fills.length}`);
  fills.forEach((f, i) => {
    const n = `#${i + 1}`;
    const seen = f.seen ?? [];
    add(`${n} Twee prijscontroles binnen 3 s`, seen.length >= 2 && seen[1] - seen[0] <= CONFIRM_WINDOW_MS, seen.length >= 2 ? `${seen[1] - seen[0]} ms` : "–");
    add(`${n} Gekocht ≥ 2 min voor het einde`, Date.parse(pair?.end_ts ?? "") - Date.parse(f.at) >= STOP_BEFORE_MS, `${Math.round((Date.parse(pair?.end_ts ?? "") - Date.parse(f.at)) / 60000)} min voor het einde`);
    add(`${n} Kanten dekken elkaar af`, f.pf_side === pfSideFor(f.k_side, rel), `Kalshi ${f.k_side.toUpperCase()} + predict.fun ${f.pf_side.toUpperCase()}`);
    const first = f.pairs > 0 ? r4(f.k_avg + f.pf_avg) : 0;
    add(`${n} Paar ≤ ${cents(f.limits.max_combined)}`, f.k_shares === 0 || f.pf_shares === 0 || first <= f.limits.max_combined + 1e-9, cents(first));
    const kF = f.k_levels.reduce((a, l) => a + (takerFee(kFee, l.size, l.price) ?? NaN), 0);
    const pfF = f.pf_levels.reduce((a, l) => a + (takerFee(pfFee, l.size, l.price) ?? NaN), 0);
    add(`${n} Kosten Kalshi nagerekend`, Number.isFinite(kF) && Math.abs(kF - f.k_fees) < 0.0002, `$${(Number.isFinite(kF) ? kF : 0).toFixed(4)}`);
    add(`${n} Kosten predict.fun nagerekend`, Number.isFinite(pfF) && Math.abs(pfF - f.pf_fees) < 0.0002, `$${(Number.isFinite(pfF) ? pfF : 0).toFixed(4)}`);
    const lv = (l: Level[]) => ({ n: l.reduce((a, x) => a + x.size, 0), c: l.reduce((a, x) => a + x.size * x.price, 0) });
    const a = lv(f.k_levels), b = lv(f.pf_levels);
    add(`${n} Echte orderboekprijzen`, Math.abs(a.n - f.k_shares) < 0.001 && Math.abs(a.c - f.k_cost) < 0.001 && Math.abs(b.n - f.pf_shares) < 0.001 && Math.abs(b.c - f.pf_cost) < 0.001,
      `${f.k_levels.map((l) => `${l.size}×${cents(l.price)}`).join(" + ")} | ${f.pf_levels.map((l) => `${l.size}×${cents(l.price)}`).join(" + ")}`);
    if (f.rehedge) add(`${n} Tweede poging ≤ $1,01 per paar`, true, `${f.rehedge.shares} × ${cents(f.rehedge.avg)} op ${f.rehedge.platform === "k" ? "Kalshi" : "predict.fun"}`);
  });
  if (g.status === "settled") {
    let pay = 0, pnl = 0;
    for (const f of fills) { const x = fPnl(f, g.k_result, g.pf_result); pay += x.payout; pnl += x.pnl; }
    add("Resultaat klopt tot op de cent", Math.abs(pay - Number(g.payout)) < 0.0002 && Math.abs(pnl - Number(g.pnl)) < 0.0002, `uitbetaling $${pay.toFixed(2)} → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(4)}`);
    add("Uitslag van beide platforms", true, `Kalshi: ${String(g.k_result).toUpperCase()} · predict.fun: ${g.pf_result === "tie" ? "50/50" : String(g.pf_result).toUpperCase()}${g.mismatch ? " · ⚠ platforms oneens" : ""}`);
  }
  return out;
}

// ---------------------------------------------------------------- koppelingen bijwerken (elke 10 min)

async function refreshPairs(db: SupabaseClient, c: XkaCfg, agent: Agent): Promise<string> {
  const { data: last } = await db.from("pm_private").select("value").eq("key", "xka_universe_at").maybeSingle();
  if (last?.value && Date.now() - Date.parse(String(last.value)) < 10 * 60_000) return "";
  await db.from("pm_private").upsert({ key: "xka_universe_at", value: iso() });
  const now = Date.now();
  // alle predict.fun ↔ Polymarket-koppelingen van strategie 13 die binnen de looptijd sluiten
  const { data: xp } = await db.from("pm_xpa_pairs").select("*").eq("status", "active").gt("end_ts", iso(now)).lt("end_ts", iso(now + (c.maxHours + 1) * 3600_000)).limit(5000);
  const byPm = new Map<string, S[]>();
  for (const p of xp ?? []) if (p.pm_market_id) byPm.set(String(p.pm_market_id), [...(byPm.get(String(p.pm_market_id)) ?? []), p]);
  // de Polymarket → Kalshi-koppelingen die de AI (strategie 12) heeft goedgekeurd
  const ids = [...byPm.keys()];
  const cms: S[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await db.from("pm_cross_markets").select("id, polymarket_market_id, kalshi_market_id, relation, matching_status, kalshi_title, contract_validation, kalshi_close")
      .in("polymarket_market_id", ids.slice(i, i + 200)).in("matching_status", ["approved", "ai_checked"]).in("relation", ["same", "opposite"]);
    cms.push(...(data ?? []));
  }
  const { data: known } = await db.from("pm_xka_pairs").select("pf_market_id, kalshi_ticker");
  const have = new Set((known ?? []).map((r) => `${r.pf_market_id}|${r.kalshi_ticker}`));
  const todo = cms.flatMap((cm) => (byPm.get(String(cm.polymarket_market_id)) ?? []).map((p) => ({ p, cm })))
    .filter(({ p, cm }) => !have.has(`${p.pf_market_id}|${cm.kalshi_market_id}`));
  let added = 0, rejected = 0;
  if (todo.length) {
    const tick = [...new Set(todo.map((x) => String(x.cm.kalshi_market_id)))];
    const km = new Map<string, S>();
    for (let i = 0; i < tick.length; i += 40) for (const m of await kalshiMarketsByTicker(tick.slice(i, i + 40))) km.set(String(m.ticker), m);
    const fees = new Map<string, FeeModel>();
    for (const ser of new Set([...km.values()].map((m) => String(m.series_ticker ?? m.event_ticker?.split("-")[0] ?? "")).filter(Boolean))) {
      let { data: row } = await db.from("pm_kalshi_series").select("fee_type, fee_multiplier").eq("ticker", ser).maybeSingle();
      if (!row) { const r = await kalshiSeries(ser).catch(() => null); if (r) { await db.from("pm_kalshi_series").upsert(r, { onConflict: "ticker" }); row = r; } }
      fees.set(ser, row ? kalshiFeeModel(row.fee_type, row.fee_multiplier === null ? null : Number(row.fee_multiplier)) : { kind: "unknown", reason: "Kalshi-series niet gevonden" });
    }
    const rows = todo.map(({ p, cm }) => {
      const k = km.get(String(cm.kalshi_market_id));
      const ser = k ? String(k.series_ticker ?? k.event_ticker?.split("-")[0] ?? "") : "";
      const kEnd = k ? Date.parse(k.expected_expiration_time ?? k.close_time ?? "") : NaN, pfEnd = Date.parse(p.end_ts);
      const aiDeadlineOk = (cm.contract_validation as { checks?: { deadline?: { ok?: boolean } } } | null)?.checks?.deadline?.ok === true;
      const fee = fees.get(ser) ?? { kind: "unknown", reason: "?" } as FeeModel;
      const why = !k ? "Kalshi-markt niet gevonden"
        : !["active", "open"].includes(String(k.status ?? "").toLowerCase()) ? `Kalshi-markt is niet open (${k.status})`
        : fee.kind === "unknown" ? "Kalshi-kosten onbekend"
        : !aiDeadlineOk && Number.isFinite(kEnd) && Number.isFinite(pfEnd) && Math.abs(kEnd - pfEnd) > 24 * 3600_000 ? "einddatums liggen > 24 uur uit elkaar"
        : null;
      return {
        pf_market_id: String(p.pf_market_id), kalshi_ticker: String(cm.kalshi_market_id), xpa_pair_id: p.id, cross_market_id: cm.id, relation: cm.relation,
        pf_question: p.pf_question, pm_question: p.pm_question, k_title: String(cm.kalshi_title ?? "").slice(0, 400),
        pf_fee_bps: p.pf_fee_bps, pf_yes_index: p.pf_yes_index, pf_delay_ms: p.pf_delay_ms, k_fee: fee,
        end_ts: iso(Math.max(pfEnd || 0, Number.isFinite(kEnd) ? kEnd : 0)), tags: p.tags, status: why ? "rejected" : "active", note: why,
      };
    });
    const { data } = await db.from("pm_xka_pairs").upsert(rows, { onConflict: "pf_market_id,kalshi_ticker", ignoreDuplicates: true }).select("status");
    for (const r of data ?? []) r.status === "active" ? added++ : rejected++;
  }
  // koppeling vervalt als strategie 12 of 13 hem intussen heeft afgekeurd of gesloten
  const { data: act } = await db.from("pm_xka_pairs").select("id, xpa_pair_id, cross_market_id").eq("status", "active");
  if (act?.length) {
    const { data: okXp } = await db.from("pm_xpa_pairs").select("id").in("id", act.map((a) => a.xpa_pair_id).filter(Boolean)).eq("status", "active");
    const { data: okCm } = await db.from("pm_cross_markets").select("id").in("id", act.map((a) => a.cross_market_id).filter(Boolean)).in("matching_status", ["approved", "ai_checked"]);
    const a = new Set((okXp ?? []).map((r) => r.id)), b = new Set((okCm ?? []).map((r) => r.id));
    const gone = act.filter((r) => !a.has(r.xpa_pair_id) || !b.has(r.cross_market_id)).map((r) => r.id);
    if (gone.length) await db.from("pm_xka_pairs").update({ status: "rejected", note: "koppeling vervallen bij strategie 12 of 13", updated_at: iso() }).in("id", gone);
  }
  await db.from("pm_xka_pairs").update({ status: "closed", updated_at: iso() }).eq("status", "active").lt("end_ts", iso());
  if (added) await agent.log("xarb", `Strategie 14: ${added} nieuwe markten gekoppeld tussen Kalshi en predict.fun (via de gecontroleerde Polymarket-koppelingen).`);
  return `koppelingen: ${(xp ?? []).length} predict.fun-markten, ${cms.length} met door de AI goedgekeurde Kalshi-markt → ${added} nieuw, ${rejected} afgekeurd`;
}

// ---------------------------------------------------------------- saldo en inzet

async function cash(db: SupabaseClient, c: XkaCfg) {
  const { data } = await db.from("pm_xka_groups").select("status, pnl, invested").gte("created_at", c.resetAt).in("status", ["entered", "settled"]);
  let free = c.bankroll, balance = c.bankroll;
  for (const g of data ?? []) {
    if (g.status === "settled") { free += Number(g.pnl ?? 0); balance += Number(g.pnl ?? 0); } else free -= Number(g.invested ?? 0);
  }
  const cent = (x: number) => Math.floor(x * 100) / 100;
  const normal = Math.max(5, cent(balance * c.stakePct));
  return { free, balance, normal, big: Math.max(normal, cent(balance * c.bigPct)) };
}

// ---------------------------------------------------------------- scannen en kopen

const PFB = new Map<string, { book: KBook; at: number }>();
let ROT = 0;

// deno-lint-ignore no-explicit-any
type Pair = Record<string, any>;
const pfBookOf = async (p: Pair): Promise<KBook> => pfToBook(await pfGet(`/markets/${p.pf_market_id}/orderbook`), Number(p.pf_yes_index ?? 1) === 1);
const kAsks = (b: KBook | undefined, side: "yes" | "no") => (b ? (side === "yes" ? b.yesAsks : b.noAsks) : []);
const kBids = (b: KBook | undefined, side: "yes" | "no") => (b ? (side === "yes" ? b.yesBids : b.noBids) : []);

function planFor(p: Pair, kb: KBook | undefined, pf: KBook, combo: Combo, c: XkaCfg, budget: number) {
  const kSide: "yes" | "no" = combo === "kY" ? "yes" : "no", pfSide = pfSideFor(kSide, p.relation);
  return planPairs({ a: kAsks(kb, kSide), b: kAsks(pf, pfSide), feeA: p.k_fee as FeeModel, feeB: pfFeeModel(p.pf_fee_bps), maxCombined: c.maxCombined, safety: c.safety,
    minProfitPerPair: c.minNet, minRoi: c.minRoi, maxUsd: Math.max(0, budget), minOrderA: 1, minOrderB: 1, maxSlippage: c.maxSlippage });
}
const plansFor = (p: Pair, kb: KBook | undefined, pf: KBook, c: XkaCfg, budget: number) => ({ kY: planFor(p, kb, pf, "kY", c, budget), kN: planFor(p, kb, pf, "kN", c, budget) });

async function execute(db: SupabaseClient, agent: Agent, c: XkaCfg, p: Pair, combo: Combo, budget: number, big: boolean, seen: number[]): Promise<string | null> {
  const kSide: "yes" | "no" = combo === "kY" ? "yes" : "no", pfSide = pfSideFor(kSide, p.relation);
  const kFee = p.k_fee as FeeModel, pfFee = pfFeeModel(p.pf_fee_bps);
  // 1) verse orderboeken vlak voor het kopen en opnieuw rekenen
  let kB: KBook, pfB: KBook;
  try { [kB, pfB] = await Promise.all([kalshiBook(p.kalshi_ticker), pfBookOf(p)]); } catch { return null; }
  const plan = planFor(p, kB, pfB, combo, c, budget);
  if (plan.pairs < 1) return null;
  // 2) beide orders tegelijk (IOC met vaste limiet); predict.fun voert pas uit na zijn vertraging ("speed bump")
  const t0 = Date.now();
  let kMs = 0, pfMs = 0;
  const [kNow, pfNow] = await Promise.all([
    kalshiBook(p.kalshi_ticker).then((b) => { kMs = Date.now() - t0; return b; }).catch(() => null),
    sleep(Number(p.pf_delay_ms ?? 0)).then(() => pfBookOf(p)).then((b) => { pfMs = Date.now() - t0; return b; }).catch(() => null),
  ]);
  const kA = kNow ? kAsks(kNow, kSide) : [], pfA = pfNow ? kAsks(pfNow, pfSide) : [];
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const fa = kA.length ? simulateIOC(kA, plan.pairs, plan.worstA, kFee) : none;
  const fb = pfA.length ? simulateIOC(pfA, plan.pairs, plan.worstB, pfFee) : none;
  if (fa.filled === 0 && fb.filled === 0) return "beide orders niet gevuld (prijs was al weg)";
  // 3) tweede poging bij een overschot: ontbrekende kant alsnog kopen (≤ $1,01 per paar incl. kosten) of terugverkopen
  let rehedge: Rh | null = null, unwind: Uw | null = null, note = "";
  const first = Math.min(fa.filled, fb.filled), extraK = fa.filled - first, extraPf = fb.filled - first;
  if (extraK > 0 || extraPf > 0) {
    const [k2, pf2] = await Promise.all([kalshiBook(p.kalshi_ticker).catch(() => null), pfBookOf(p).catch(() => null)]);
    if (extraK > 0) {
      const have = (fa.cost + fa.fees) / fa.filled;
      const ch = chooseRehedge(extraK, have, pf2 ? kAsks(pf2, pfSide) : [], pfFee, 1, kBids(k2 ?? kNow ?? undefined, kSide), kFee);
      if (ch.h) rehedge = { platform: "pf", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(pf2 ? kAsks(pf2, pfSide) : [], ch.h.filled, ch.lim) };
      const rest = r4(extraK - (rehedge?.shares ?? 0));
      if (rest > 0) { const u = simulateSell(kBids(k2 ?? kNow ?? undefined, kSide), rest, kFee); unwind = { platform: "k", shares: r4(u.sold), proceeds: r4(u.proceeds), fees: r5(u.fees) }; }
    } else {
      const have = (fb.cost + fb.fees) / fb.filled;
      const ch = chooseRehedge(extraPf, have, k2 ? kAsks(k2, kSide) : [], kFee, 1, pf2 ? kBids(pf2, pfSide) : [], pfFee);
      if (ch.h) rehedge = { platform: "k", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(k2 ? kAsks(k2, kSide) : [], ch.h.filled, ch.lim) };
      const rest = r4(extraPf - (rehedge?.shares ?? 0));
      if (rest > 0) { const u = simulateSell(pf2 ? kBids(pf2, pfSide) : [], rest, pfFee); unwind = { platform: "pf", shares: r4(u.sold), proceeds: r4(u.proceeds), fees: r5(u.fees) }; }
    }
    note = `${rehedge ? `${rehedge.platform === "k" ? "Kalshi" : "predict.fun"} alsnog gekocht: ${rehedge.shares} × ${cents(rehedge.avg)}` : ""}${unwind && unwind.shares ? `${rehedge ? ", " : ""}${unwind.shares} terugverkocht` : ""}`;
  }
  const f: XFill = {
    at: iso(), combo, k_side: kSide, pf_side: pfSide, pairs: r4(first + (rehedge?.shares ?? 0)),
    k_shares: r4(fa.filled), k_avg: r4(fa.avg), k_cost: r4(fa.cost), k_fees: r5(fa.fees), k_levels: levelsUsed(kA, fa.filled, plan.worstA),
    pf_shares: r4(fb.filled), pf_avg: r4(fb.avg), pf_cost: r4(fb.cost), pf_fees: r5(fb.fees), pf_levels: levelsUsed(pfA, fb.filled, plan.worstB),
    rehedge, unwind, note: note || undefined, combined: first ? r4(fa.avg + fb.avg) : 0, net_expected: 0, big: big || undefined,
    pf_delay_ms: pfMs, k_delay_ms: kMs, limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety }, seen,
  };
  const h = fHold(f);
  f.net_expected = r4(h.k > 0 && h.pf > 0 ? Math.min(h.k, h.pf) - fCost(f) : -fCost(f));
  const { data: g0 } = await db.from("pm_xka_groups").select("*").eq("pair_id", p.id).maybeSingle();
  const fills = [...(g0?.fills ?? []), f];
  const tot = (fn: (x: XFill) => number) => r4(fills.reduce((a, x) => a + fn(x), 0));
  const row = { pair_id: p.id, status: "entered", fills, pairs: tot((x) => x.pairs), invested: tot(fCost), fees: tot(fFees), net_expected: tot((x) => x.net_expected), updated_at: iso() };
  const { data: g } = g0
    ? await db.from("pm_xka_groups").update(row).eq("id", g0.id).select("*").single()
    : await db.from("pm_xka_groups").insert(row).select("*").single();
  if (g) await db.from("pm_xka_groups").update({ audit: auditXka(g, p) }).eq("id", g.id);
  await agent.log("trade", `Strategie 14 (Kalshi ↔ predict.fun): ${f.pairs} paren "${short(p.pf_question ?? "", 70)}" — ${kSide === "yes" ? "JA" : "NEE"} Kalshi ${cents(f.k_avg)} + ${pfSide === "yes" ? "JA" : "NEE"} predict.fun ${cents(f.pf_avg)} = ${cents(f.combined)}, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten${note ? `. Tweede poging: ${note}` : ""}.`);
  return `${f.pairs} paren à ${cents(f.combined)}`;
}

/** Elke seconde ALLE gekoppelde markten: predict.fun live via WebSocket, Kalshi per seconde in één keer (per 100). */
async function scan(db: SupabaseClient, agent: Agent, c: XkaCfg, ms: number): Promise<string[]> {
  const t0 = Date.now(), events: string[] = [];
  let polls = 0;
  const { data: pairs } = await db.from("pm_xka_pairs").select("*").eq("status", "active").gt("end_ts", iso(t0 + STOP_BEFORE_MS)).lt("end_ts", iso(t0 + (c.maxHours + 6) * 3600_000)).order("end_ts").limit(2000);
  if (!pairs?.length) { await writeBoard(db, 14, [], { live: false, markets: 0 }); return ["nog geen gekoppelde markten"]; }
  const pf = new PfFeed();
  pf.start(pairs.map((p) => String(p.pf_market_id)));
  await pf.ready();
  await sleep(1000);
  const { data: gs } = await db.from("pm_xka_groups").select("pair_id, fills, invested").in("pair_id", pairs.map((p) => p.id));
  const grp = new Map((gs ?? []).map((g) => [g.pair_id, { n: (g.fills ?? []).length, spent: Number(g.invested ?? 0) }]));
  const lastBest = new Map<number, { v: number; at: number }>();
  let st = await cash(db, c), lastBoard = 0;
  try {
    while (Date.now() - t0 < ms) {
      polls++;
      const now = Date.now();
      let kb = new Map<string, KBook>();
      try { kb = await kalshiBooks([...new Set(pairs.map((p) => String(p.kalshi_ticker)))]); } catch { /* volgende seconde */ }
      if (!pf.open) { const p = pairs[ROT++ % pairs.length]; try { PFB.set(p.pf_market_id, { book: await pfBookOf(p), at: Date.now() }); } catch { /* */ } }
      const board: BoardRow[] = [];
      let hit: { p: Pair; combo: Combo; useBig: boolean; budget: number } | null = null;
      for (const p of pairs) {
        if (Date.parse(p.end_ts) - now < STOP_BEFORE_MS) continue;
        const pb = pf.open ? pf.book(p.pf_market_id, Number(p.pf_yes_index ?? 1) === 1)?.book : PFB.get(p.pf_market_id)?.book;
        const k = kb.get(p.kalshi_ticker);
        if (!pb || !k) { board.push({ id: p.id, q: p.pf_question ?? "", end: p.end_ts, best: null, side: "", net: null, k: p.kalshi_ticker }); continue; }
        const g = grp.get(p.id) ?? { n: 0, spent: 0 };
        const normal = Math.min(st.normal - g.spent, st.free - 1), big = Math.min(st.big - g.spent, st.free - 1);
        let plans = plansFor(p, k, pb, c, Math.max(normal, 2));
        const kk: Combo = (plans.kY.combinedBest ?? 9) <= (plans.kN.combinedBest ?? 9) ? "kY" : "kN";
        const best = plans[kk].combinedBest ?? null, ks = kk === "kY" ? "yes" : "no", ps = pfSideFor(ks, p.relation);
        board.push({ id: p.id, q: p.pf_question ?? "", end: p.end_ts, best: best === null ? null : r4(best), side: `${ks === "yes" ? "JA" : "NEE"} Kalshi + ${ps === "yes" ? "JA" : "NEE"} predict.fun`, net: plans[kk].pairs >= 1 ? r4(plans[kk].netPerPair) : null, k: p.kalshi_ticker });
        if (best !== null) {
          const lb = lastBest.get(p.id);
          if (!lb || (Math.abs(lb.v - best) > 0.004 && now - lb.at > 15_000) || now - lb.at > 120_000) {
            lastBest.set(p.id, { v: best, at: now });
            db.from("pm_xka_pairs").update({ best_combined: r4(best), best_at: iso() }).eq("id", p.id).then(() => {}, () => {});
          }
        }
        if (hit || g.n >= c.maxFills || (normal < 2 && big < 2)) continue;
        const combo = (["kY", "kN"] as Combo[]).filter((x) => plans[x].pairs >= 1).sort((a, b) => plans[b].net - plans[a].net)[0];
        if (!combo) continue;
        let useBig = false, budget = normal;
        if (plans[combo].netPerPair >= c.bigNet && big > normal) {
          const pB = plansFor(p, k, pb, c, big);
          if (pB[combo].pairs >= 1 && pB[combo].netPerPair >= c.bigNet) { plans = pB; useBig = true; budget = big; }
        }
        hit = { p, combo, useBig, budget };
      }
      if (now - lastBoard > 2000) { lastBoard = now; writeBoard(db, 14, board, { live: pf.open, markets: pairs.length }).then(() => {}, () => {}); }
      if (hit) {
        const { p, combo, useBig, budget } = hit;
        const seen0 = Date.now();
        await sleep(1200);
        try {
          const [pb2, k2] = await Promise.all([pfBookOf(p), kalshiBook(p.kalshi_ticker)]);
          const again = planFor(p, k2, pb2, combo, c, budget), t2 = Date.now();
          if (again.pairs >= 1 && t2 - seen0 <= CONFIRM_WINDOW_MS) {
            const ev = await execute(db, agent, c, p, combo, budget, useBig, [seen0, t2]);
            if (ev) events.push(ev);
            const { data: g } = await db.from("pm_xka_groups").select("fills, invested").eq("pair_id", p.id).maybeSingle();
            grp.set(p.id, { n: (g?.fills ?? []).length, spent: Number(g?.invested ?? 0) });
            st = await cash(db, c);
          }
        } catch { /* volgende seconde */ }
      }
      await sleep(Math.max(100, 1000 - (Date.now() - now)));
    }
  } finally { pf.close(); }
  return [`${pairs.length} markten elke seconde bekeken (${polls} rondes)`, ...events];
}

// ---------------------------------------------------------------- afwikkelen

async function settle(db: SupabaseClient, agent: Agent): Promise<string> {
  const { data: open } = await db.from("pm_xka_groups").select("*, pair:pm_xka_pairs(*)").eq("status", "entered").limit(40);
  let n = 0;
  for (const g of open ?? []) {
    const p = g.pair;
    if (!p || Date.parse(p.end_ts) > Date.now() - 60_000) continue;
    try {
      let kRes = g.k_result as "yes" | "no" | null, pfRes = g.pf_result as "yes" | "no" | "tie" | null;
      if (!kRes) { const km = await kalshiMarket(p.kalshi_ticker); if (km && ["yes", "no"].includes(km.result)) kRes = km.result; }
      if (!pfRes) {
        // deno-lint-ignore no-explicit-any
        const j: any = await pfGet(`/markets/${p.pf_market_id}`);
        const m = j?.data ?? j;
        // deno-lint-ignore no-explicit-any
        const won = (Array.isArray(m?.outcomes) ? m.outcomes : []).filter((o: any) => String(o?.status ?? "").toUpperCase() === "WON");
        pfRes = won.length === 1 ? (String(won[0].name ?? "").toLowerCase() === "yes" ? "yes" : "no") : won.length === 2 ? "tie" : null;
      }
      const patch: S = { k_result: kRes, pf_result: pfRes, updated_at: iso() };
      if (kRes && pfRes) {
        let pay = 0, pnl = 0;
        for (const f of g.fills ?? []) { const x = fPnl(f, kRes, pfRes); pay += x.payout; pnl += x.pnl; }
        Object.assign(patch, { status: "settled", payout: r4(pay), pnl: r4(pnl), mismatch: isMismatch(p.relation, kRes, pfRes), settled_at: iso() });
        n++;
        if (patch.mismatch) await agent.log(pnl >= 0 ? "trade" : "error", `Strategie 14: Kalshi en predict.fun ONEENS bij "${short(p.pf_question ?? "", 60)}" (Kalshi ${kRes.toUpperCase()}, predict.fun ${pfRes === "tie" ? "50/50" : pfRes.toUpperCase()}) → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
      }
      const { data: upd } = await db.from("pm_xka_groups").update(patch).eq("id", g.id).select("*").single();
      if (patch.status === "settled" && upd) await db.from("pm_xka_groups").update({ audit: auditXka(upd, p) }).eq("id", g.id);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en) vastgelegd` : "";
}

export async function jobXka(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const c = xkaCfg(s);
  const settled = await settle(db, agent);
  if (s.kill_switch || s.xka_kill_switch || s.xka_enabled === false) return `strategie 14 staat uit/noodstop. ${settled}`;
  let uni = "";
  try { uni = await refreshPairs(db, c, agent); } catch (e) { uni = `koppelingen bijwerken mislukt: ${String(e).slice(0, 100)}`; }
  const ev = await scan(db, agent, c, 48_000);
  return `Kalshi ↔ predict.fun, alle markten (strategie 14): ${[uni, ...ev, settled].filter(Boolean).join(" · ")}`;
}
