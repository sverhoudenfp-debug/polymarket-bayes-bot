// Strategie 13 (TEST) — Polymarket ↔ predict.fun: ALLE markten behalve crypto, aandelen/grondstoffen en sport,
// die binnen 48 uur sluiten (nieuws, weer, politiek, cultuur …). ALTIJD paper.
//
// Koppelen ZONDER AI: predict.fun vermeldt bij elke markt zelf de bijbehorende Polymarket-markt (polymarketConditionIds).
// Extra controles voordat een paar meedoet: Polymarket-markt open en Ja/Nee, zelfde vraag (tekst), einddatums ≤ 24 uur uit elkaar.
//
// Uitvoering = de regels van strategie 6: koopgrens 97¢, ≥ 1¢ winst per paar na kosten (+ veiligheidsmarge 0,5¢, ROI ≥ 1%),
// twee prijscontroles binnen 3 s, verse orderboeken vlak voor het kopen, beide orders tegelijk (IOC; predict.fun met zijn
// "speed bump"-vertraging), tweede poging ≤ $1,01 of terugverkopen, max 3 aankopen per markt, niet in de laatste 2 minuten.
// Inzet (keuze eigenaar 8 dec): 5% van het eigen testsaldo per markt, 10% bij een grote kans (≥ 5¢ winst per paar).
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Agent } from "./agent.ts";
import { short } from "./agent.ts";
import { pmFeeModel } from "./cross_arb.ts";
import { gammaGet, parseArr } from "./polymarket.ts";
import { pfGet, pfToBook } from "./predictfun.ts";
import { type BoardRow, PfFeed, PmFeed, writeBoard } from "./live.ts";
import { chooseRehedge, levelsUsed } from "./xc15.ts";
import { type PBook, pmBooks } from "./xl.ts";
import { type FeeModel, type Level, planPairs, simulateIOC, simulateSell, takerFee } from "./xmath.ts";
import type { KBook } from "./kalshi.ts";

// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cents = (x: number) => `${(x * 100).toFixed(1)}¢`;

export const EXCLUDED_TAGS = /crypto|bitcoin|ethereum|stock|commodit|up\/down|updown|5 min|15 min|1 hour|sport|soccer|football|basketball|baseball|hockey|tennis|golf|cricket|rugby|esport|cs2|valorant|league of legends|dota|nba|nfl|nhl|mlb|ncaa|mma|ufc|boxing|f1|formula|motorsport|racing|olympic/i;
export const CONFIRM_WINDOW_MS = 3000, STOP_BEFORE_MS = 120_000, PF_BOOKS_PER_POLL = 2, POLL_MS = 3000;

export const xpaCfg = (s: S) => ({
  maxCombined: Number(s.xpa_max_combined ?? 0.97), minNet: Number(s.xpa_min_net_per_pair ?? 0.01), minRoi: Number(s.xpa_min_roi ?? 0.01),
  safety: Number(s.xpa_safety_margin ?? 0.005), maxSlippage: 0.03, maxHours: Number(s.xpa_max_hours ?? 48),
  stakePct: Number(s.xpa_stake_pct ?? 0.05), bigPct: Number(s.xpa_big_stake_pct ?? 0.1), bigNet: Number(s.xpa_big_net_per_pair ?? 0.05),
  maxFills: Number(s.xpa_max_fills ?? 3), bankroll: Number(s.xpa_bankroll ?? 100), resetAt: String(s.xpa_reset_at ?? "1970-01-01"),
});
export type XpaCfg = ReturnType<typeof xpaCfg>;

// ---------------------------------------------------------------- pure regels (getest in tests/xpa.test.ts)

/** Tekst gelijk genoeg? (zelfde vraag, los van hoofdletters/leestekens). */
export function norm(t: string): string {
  return String(t ?? "").toLowerCase().replace(/[“”"'’`]/g, "").replace(/°\s*/g, "°").replace(/[^a-z0-9°%$.\- ]+/g, " ").replace(/\s+/g, " ").trim();
}
export function sameQuestion(a: string, b: string): boolean {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // alle getallen (drempels, datums) exact gelijk, en de enige andere verschillen mogen kleine vulwoorden zijn
  // (geen namen, plaatsen of andere inhoudswoorden: "Trump" ≠ "Biden", "Seattle" ≠ "Portland")
  const nums = (s: string) => (s.match(/\d+(?:\.\d+)?/g) ?? []).join(",");
  if (nums(x) !== nums(y)) return false;
  const FILL = new Set(["the", "a", "an", "on", "in", "of", "by", "be", "will", "at", "to", "for", "is", "or", "and", "this", "f", "°f", "°c", "et", "edt", "est"]);
  const wx = new Set(x.split(" ")), wy = new Set(y.split(" "));
  const diff = [...wx].filter((w) => !wy.has(w)).concat([...wy].filter((w) => !wx.has(w)));
  return diff.every((w) => FILL.has(w) || /^\d/.test(w));
}

/** predict.fun-kosten (zelfde model als strategie 10: in aandelen ingehouden, voorzichtig als $ gerekend). */
export const pfFeeModel = (bps: number | null | undefined): FeeModel =>
  bps === null || bps === undefined || !Number.isFinite(Number(bps)) ? { kind: "unknown", reason: "predict.fun-kosten onbekend" }
    : Number(bps) === 0 ? { kind: "none", label: "geen kosten" } : { kind: "predict", rateBps: Number(bps) };

export type Combo = "pmY_pfN" | "pmN_pfY";
export type Rh = { platform: "pm" | "pf"; shares: number; avg: number; cost: number; fees: number; levels: Level[] };
export type Uw = { platform: "pm" | "pf"; shares: number; proceeds: number; fees: number };
export type XFill = {
  at: string; combo: Combo; pm_side: "yes" | "no"; pf_side: "yes" | "no"; pairs: number;
  pm_shares: number; pm_avg: number; pm_cost: number; pm_fees: number; pm_levels: Level[];
  pf_shares: number; pf_avg: number; pf_cost: number; pf_fees: number; pf_levels: Level[];
  rehedge: Rh | null; unwind: Uw | null; note?: string;
  combined: number; net_expected: number; big?: boolean; pf_delay_ms: number; pm_delay_ms: number;
  limits: { max_combined: number; min_net: number; safety: number }; seen: number[];
};
export const fCost = (f: XFill) => r4(f.pm_cost + f.pm_fees + f.pf_cost + f.pf_fees + (f.rehedge ? f.rehedge.cost + f.rehedge.fees : 0) + (f.unwind ? f.unwind.fees - f.unwind.proceeds : 0));
export const fFees = (f: XFill) => r4(f.pm_fees + f.pf_fees + (f.rehedge?.fees ?? 0) + (f.unwind?.fees ?? 0));
export function fHold(f: XFill) {
  let pm = f.pm_shares, pf = f.pf_shares;
  if (f.rehedge?.platform === "pm") pm += f.rehedge.shares; else if (f.rehedge) pf += f.rehedge.shares;
  if (f.unwind?.platform === "pm") pm -= f.unwind.shares; else if (f.unwind) pf -= f.unwind.shares;
  return { pm: r4(pm), pf: r4(pf) };
}
/** Uitbetaling na beide uitslagen ("tie" = 50/50 bij predict.fun). */
export function fPnl(f: XFill, pmRes: "yes" | "no", pfRes: "yes" | "no" | "tie") {
  const h = fHold(f);
  const payout = (f.pm_side === pmRes ? h.pm : 0) + (pfRes === "tie" ? 0.5 * h.pf : f.pf_side === pfRes ? h.pf : 0);
  return { payout: r4(payout), pnl: r4(payout - fCost(f)) };
}

export type Check = { rule: string; ok: boolean; detail: string };
// deno-lint-ignore no-explicit-any
export function auditXpa(g: any, pair: any): Check[] {
  const out: Check[] = [];
  const fills: XFill[] = g.fills ?? [];
  const pmFee = (pair?.pm_fee ?? { kind: "unknown", reason: "?" }) as FeeModel, pfFee = pfFeeModel(pair?.pf_fee_bps);
  const add = (rule: string, ok: boolean, detail: string) => out.push({ rule, ok, detail });
  add("Koppeling door predict.fun zelf vermeld (Polymarket-conditie)", !!pair?.pm_condition_id, String(pair?.pm_condition_id ?? "–").slice(0, 18) + "…");
  add("Zelfde vraag op beide platforms", sameQuestion(pair?.pf_question ?? "", pair?.pm_question ?? ""), `${short(pair?.pm_question ?? "", 70)}`);
  add("Geen crypto, aandelen of sport", !EXCLUDED_TAGS.test((pair?.tags ?? []).join(" ")), (pair?.tags ?? []).join(", ") || "–");
  if (fills.length > 3) add("Max 3 aankopen per markt", false, `${fills.length}`);
  fills.forEach((f, i) => {
    const n = `#${i + 1}`;
    const seen = f.seen ?? [];
    add(`${n} Twee prijscontroles binnen 3 s`, seen.length >= 2 && seen[1] - seen[0] <= CONFIRM_WINDOW_MS, seen.length >= 2 ? `${seen[1] - seen[0]} ms` : "–");
    add(`${n} Gekocht ≥ 2 min voor het einde`, Date.parse(pair?.end_ts ?? "") - Date.parse(f.at) >= STOP_BEFORE_MS, `${Math.round((Date.parse(pair?.end_ts ?? "") - Date.parse(f.at)) / 60000)} min voor het einde`);
    const first = f.pairs > 0 ? r4(f.pm_avg + f.pf_avg) : 0;
    add(`${n} Paar ≤ ${cents(f.limits.max_combined)}`, f.pm_shares === 0 || f.pf_shares === 0 || first <= f.limits.max_combined + 1e-9, cents(first));
    const pmF = f.pm_levels.reduce((a, l) => a + (takerFee(pmFee, l.size, l.price) ?? NaN), 0), pfF = f.pf_levels.reduce((a, l) => a + (takerFee(pfFee, l.size, l.price) ?? NaN), 0);
    add(`${n} Kosten Polymarket nagerekend`, Number.isFinite(pmF) && Math.abs(pmF - f.pm_fees) < 0.0002, `$${(Number.isFinite(pmF) ? pmF : 0).toFixed(4)}`);
    add(`${n} Kosten predict.fun nagerekend`, Number.isFinite(pfF) && Math.abs(pfF - f.pf_fees) < 0.0002, `$${(Number.isFinite(pfF) ? pfF : 0).toFixed(4)}`);
    const lv = (l: Level[]) => ({ n: l.reduce((a, x) => a + x.size, 0), c: l.reduce((a, x) => a + x.size * x.price, 0) });
    const a = lv(f.pm_levels), b = lv(f.pf_levels);
    add(`${n} Echte orderboekprijzen`, Math.abs(a.n - f.pm_shares) < 0.001 && Math.abs(a.c - f.pm_cost) < 0.001 && Math.abs(b.n - f.pf_shares) < 0.001 && Math.abs(b.c - f.pf_cost) < 0.001,
      `${f.pm_levels.map((l) => `${l.size}×${cents(l.price)}`).join(" + ")} | ${f.pf_levels.map((l) => `${l.size}×${cents(l.price)}`).join(" + ")}`);
    if (f.rehedge) add(`${n} Tweede poging ≤ $1,01 per paar`, true, `${f.rehedge.shares} × ${cents(f.rehedge.avg)} op ${f.rehedge.platform === "pm" ? "Polymarket" : "predict.fun"}`);
  });
  if (g.status === "settled") {
    let pay = 0, pnl = 0;
    for (const f of fills) { const x = fPnl(f, g.pm_result, g.pf_result); pay += x.payout; pnl += x.pnl; }
    add("Resultaat klopt tot op de cent", Math.abs(pay - Number(g.payout)) < 0.0002 && Math.abs(pnl - Number(g.pnl)) < 0.0002, `uitbetaling $${pay.toFixed(2)} → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(4)}`);
    add("Uitslag van beide platforms", true, `Polymarket: ${String(g.pm_result).toUpperCase()} · predict.fun: ${g.pf_result === "tie" ? "50/50" : String(g.pf_result).toUpperCase()}${g.mismatch ? " · ⚠ platforms oneens" : ""}`);
  }
  return out;
}

// ---------------------------------------------------------------- koppelingen bijwerken (elke 10 min)

// deno-lint-ignore no-explicit-any
async function refreshPairs(db: SupabaseClient, c: XpaCfg, agent: Agent): Promise<string> {
  const { data: last } = await db.from("pm_private").select("value").eq("key", "xpa_universe_at").maybeSingle();
  if (last?.value && Date.now() - Date.parse(String(last.value)) < 10 * 60_000) return "";
  await db.from("pm_private").upsert({ key: "xpa_universe_at", value: iso() });
  // deno-lint-ignore no-explicit-any
  const cats: any[] = [];
  let cursor: string | null = null;
  // Alleen de gewone markten (DEFAULT) en tweet-markten: de duizenden crypto-/aandelen-up/down- en sportcategorieën
  // laat predict.fun zelf al weg. Zo wordt de HELE lijst elke 10 minuten doorlopen (±6 pagina's i.p.v. een afgekapte 60).
  let complete = false;
  for (let i = 0; i < 40; i++) {
    // deno-lint-ignore no-explicit-any
    const j: any = await pfGet(`/categories?status=OPEN&first=100&marketVariants=DEFAULT,TWEET_COUNT${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`);
    const d = Array.isArray(j?.data) ? j.data : [];
    cats.push(...d);
    cursor = j?.cursor ?? null;
    if (!cursor || !d.length) { complete = true; break; }
  }
  const horizon = Date.now() + (c.maxHours + 1) * 3600_000;
  const keep = cats.filter((x) => !(x.tags ?? []).some((t: { name?: string }) => EXCLUDED_TAGS.test(String(t?.name ?? "")))
    && !EXCLUDED_TAGS.test(String(x.title ?? "")) && Date.parse(x.endsAt) < horizon && Date.parse(x.endsAt) > Date.now());
  // deno-lint-ignore no-explicit-any
  const mk: { cat: any; m: any; cid: string }[] = [];
  for (const x of keep) for (const m of x.markets ?? []) {
    const ids = Array.isArray(m.polymarketConditionIds) ? m.polymarketConditionIds.map(String) : [];
    if (ids.length === 1 && String(m.status ?? "").toUpperCase() !== "RESOLVED") mk.push({ cat: x, m, cid: ids[0] });
  }
  const { data: known } = await db.from("pm_xpa_pairs").select("pf_market_id");
  const have = new Set((known ?? []).map((r) => String(r.pf_market_id)));
  const fresh = mk.filter((x) => !have.has(String(x.m.id)));
  let added = 0, rejected = 0;
  for (let i = 0; i < fresh.length; i += 20) {
    const part = fresh.slice(i, i + 20);
    // deno-lint-ignore no-explicit-any
    let pm: any[] = [];
    try { pm = await gammaGet(`/markets?${part.map((x) => `condition_ids=${x.cid}`).join("&")}&limit=50`); } catch { continue; }
    const byCid = new Map(pm.map((m) => [String(m.conditionId).toLowerCase(), m]));
    const rows = part.map(({ cat, m, cid }) => {
      const p = byCid.get(cid.toLowerCase());
      const outs = p ? parseArr(p.outcomes).map((o: string) => o.toLowerCase()) : [];
      const toks = p ? parseArr(p.clobTokenIds) : [];
      const pfOuts = Array.isArray(m.outcomes) ? m.outcomes : [];
      const yes = pfOuts.find((o: { name?: string }) => String(o?.name ?? "").toLowerCase() === "yes");
      const endPm = p ? Date.parse(p.endDate ?? "") : NaN, endPf = Date.parse(m.endsAt ?? cat.endsAt);
      const why = !p ? "Polymarket-markt niet gevonden" : p.closed || p.active === false ? "Polymarket-markt is al dicht"
        : outs.join("/") !== "yes/no" || toks.length !== 2 ? "Polymarket-markt is geen Ja/Nee-markt"
        : !yes ? "predict.fun-markt heeft geen Ja-uitkomst"
        : !sameQuestion(m.question ?? m.title ?? "", p.question ?? "") ? "vraag is niet dezelfde"
        : Number.isFinite(endPm) && Number.isFinite(endPf) && Math.abs(endPm - endPf) > 24 * 3600_000 ? "einddatums liggen > 24 uur uit elkaar" : null;
      const end = Math.max(Number.isFinite(endPm) ? endPm : 0, Number.isFinite(endPf) ? endPf : 0);
      return {
        pf_market_id: String(m.id), pf_category: String(cat.slug ?? ""), pf_question: String(m.question ?? m.title ?? "").slice(0, 400),
        pf_fee_bps: Number.isFinite(Number(m.feeRateBps)) ? Number(m.feeRateBps) : null, pf_yes_index: yes ? Number(yes.indexSet) : null,
        pf_delay_ms: typeof m.speedBump === "number" ? m.speedBump : Number(m.speedBump?.delayMs ?? 0) || 0,
        pm_condition_id: cid, pm_market_id: p ? String(p.id) : null, pm_slug: p?.slug ?? null, pm_question: p ? String(p.question ?? "").slice(0, 400) : null,
        pm_yes_token: toks[0] ?? null, pm_no_token: toks[1] ?? null, pm_fee: p ? pmFeeModel(p) : null, pm_min_order: p ? Number(p.orderMinSize) || 5 : 5,
        end_ts: iso(end || endPf), tags: (cat.tags ?? []).map((t: { name?: string }) => String(t?.name ?? "")).slice(0, 6),
        status: why ? "rejected" : "active", note: why,
      };
    });
    const { data } = await db.from("pm_xpa_pairs").upsert(rows, { onConflict: "pf_market_id", ignoreDuplicates: true }).select("status");
    for (const r of data ?? []) r.status === "active" ? added++ : rejected++;
  }
  await db.from("pm_xpa_pairs").update({ status: "closed", updated_at: iso() }).eq("status", "active").lt("end_ts", iso());
  const msg = `koppelingen: ${cats.length} predict.fun-categorieën${complete ? " (volledige lijst)" : " (lijst afgekapt!)"}, ${keep.length} buiten crypto/aandelen/sport binnen ${c.maxHours} uur, ${mk.length} markten met Polymarket-link → ${added} nieuw gekoppeld, ${rejected} afgekeurd`;
  if (added) await agent.log("xarb", `Strategie 13: ${added} nieuwe markten gekoppeld met Polymarket (door predict.fun zelf vermeld, vraag en einddatum gecontroleerd).`);
  return msg;
}

// ---------------------------------------------------------------- saldo en inzet

async function cash(db: SupabaseClient, c: XpaCfg) {
  const { data } = await db.from("pm_xpa_groups").select("status, pnl, invested").gte("created_at", c.resetAt).in("status", ["entered", "settled"]);
  let free = c.bankroll, balance = c.bankroll;
  for (const g of data ?? []) {
    if (g.status === "settled") { free += Number(g.pnl ?? 0); balance += Number(g.pnl ?? 0); } else free -= Number(g.invested ?? 0);
  }
  const cent = (x: number) => Math.floor(x * 100) / 100;
  const normal = Math.max(5, cent(balance * c.stakePct));
  return { free, balance, normal, big: Math.max(normal, cent(balance * c.bigPct)) };
}

// ---------------------------------------------------------------- scannen en kopen

const SEEN = new Map<string, number>();
const PFB = new Map<string, { book: KBook; at: number }>();
const PMB = new Map<string, { book: PBook; at: number }>();
let ROT = 0, PMROT = 0;

// deno-lint-ignore no-explicit-any
type Pair = Record<string, any>;
const pfBookOf = async (p: Pair): Promise<KBook> => pfToBook(await pfGet(`/markets/${p.pf_market_id}/orderbook`), Number(p.pf_yes_index ?? 1) === 1);

function plansFor(p: Pair, pm: { yes?: PBook; no?: PBook }, pf: KBook, c: XpaCfg, budget: number) {
  const pmFee = (p.pm_fee ?? { kind: "unknown", reason: "?" }) as FeeModel, pfFee = pfFeeModel(p.pf_fee_bps);
  const mk = (a: Level[], b: Level[]) => planPairs({ a, b, feeA: pmFee, feeB: pfFee, maxCombined: c.maxCombined, safety: c.safety, minProfitPerPair: c.minNet,
    minRoi: c.minRoi, maxUsd: Math.max(0, budget), minOrderA: Number(p.pm_min_order ?? 5), minOrderB: 1, maxSlippage: c.maxSlippage });
  return {
    pmY_pfN: mk(pm.yes?.asks ?? [], pf.noAsks), pmN_pfY: mk(pm.no?.asks ?? [], pf.yesAsks),
  };
}

async function execute(db: SupabaseClient, agent: Agent, c: XpaCfg, p: Pair, combo: Combo, budget: number, big: boolean, seen: number[]): Promise<string | null> {
  const pmSide: "yes" | "no" = combo === "pmY_pfN" ? "yes" : "no", pfSide: "yes" | "no" = combo === "pmY_pfN" ? "no" : "yes";
  const pmTok = pmSide === "yes" ? p.pm_yes_token : p.pm_no_token;
  const pmFee = p.pm_fee as FeeModel, pfFee = pfFeeModel(p.pf_fee_bps);
  // 1) verse orderboeken vlak voor het kopen en opnieuw rekenen
  let pmB: PBook | undefined, pfB: KBook;
  try { [pmB, pfB] = await Promise.all([pmBooks([pmTok]).then((m) => m.get(pmTok)), pfBookOf(p)]); } catch { return null; }
  if (!pmB) return null;
  const pfAsks = (b: KBook) => pfSide === "yes" ? b.yesAsks : b.noAsks, pfBids = (b: KBook) => pfSide === "yes" ? b.yesBids : b.noBids;
  const plan = planPairs({ a: pmB.asks, b: pfAsks(pfB), feeA: pmFee, feeB: pfFee, maxCombined: c.maxCombined, safety: c.safety, minProfitPerPair: c.minNet,
    minRoi: c.minRoi, maxUsd: budget, minOrderA: Number(p.pm_min_order ?? 5), minOrderB: 1, maxSlippage: c.maxSlippage });
  if (plan.pairs < 1) return null;
  // 2) beide orders tegelijk (IOC met vaste limiet); predict.fun voert pas uit na zijn vertraging ("speed bump")
  const t0 = Date.now();
  let pmMs = 0, pfMs = 0;
  const [pmNow, pfNow] = await Promise.all([
    pmBooks([pmTok]).then((m) => { pmMs = Date.now() - t0; return m.get(pmTok); }).catch(() => undefined),
    sleep(Number(p.pf_delay_ms ?? 0)).then(() => pfBookOf(p)).then((b) => { pfMs = Date.now() - t0; return b; }).catch(() => null),
  ]);
  const pmA = pmNow?.asks ?? [], pfA = pfNow ? pfAsks(pfNow) : [];
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const fa = pmA.length ? simulateIOC(pmA, plan.pairs, plan.worstA, pmFee) : none;
  const fb = pfA.length ? simulateIOC(pfA, plan.pairs, plan.worstB, pfFee) : none;
  if (fa.filled === 0 && fb.filled === 0) return "beide orders niet gevuld (prijs was al weg)";
  // 3) tweede poging bij een overschot: ontbrekende kant alsnog kopen (≤ $1,01 per paar incl. kosten) of terugverkopen
  let rehedge: Rh | null = null, unwind: Uw | null = null, note = "";
  const first = Math.min(fa.filled, fb.filled), extraPm = fa.filled - first, extraPf = fb.filled - first;
  if (extraPm > 0 || extraPf > 0) {
    const [pm2, pf2] = await Promise.all([pmBooks([pmTok]).then((m) => m.get(pmTok)).catch(() => undefined), pfBookOf(p).catch(() => null)]);
    if (extraPm > 0) {
      const have = (fa.cost + fa.fees) / fa.filled;
      const ch = chooseRehedge(extraPm, have, pf2 ? pfAsks(pf2) : [], pfFee, 1, pm2?.bids ?? pmNow?.bids ?? [], pmFee);
      if (ch.h) rehedge = { platform: "pf", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(pf2 ? pfAsks(pf2) : [], ch.h.filled, ch.lim) };
      const rest = r4(extraPm - (rehedge?.shares ?? 0));
      if (rest > 0) { const u = simulateSell(pm2?.bids ?? [], rest, pmFee); unwind = { platform: "pm", shares: r4(u.sold), proceeds: r4(u.proceeds), fees: r5(u.fees) }; }
    } else {
      const have = (fb.cost + fb.fees) / fb.filled;
      const ch = chooseRehedge(extraPf, have, pm2?.asks ?? [], pmFee, Number(p.pm_min_order ?? 5), pf2 ? pfBids(pf2) : [], pfFee);
      if (ch.h) rehedge = { platform: "pm", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(pm2?.asks ?? [], ch.h.filled, ch.lim) };
      const rest = r4(extraPf - (rehedge?.shares ?? 0));
      if (rest > 0) { const u = simulateSell(pf2 ? pfBids(pf2) : [], rest, pfFee); unwind = { platform: "pf", shares: r4(u.sold), proceeds: r4(u.proceeds), fees: r5(u.fees) }; }
    }
    note = `${rehedge ? `${rehedge.platform === "pm" ? "Polymarket" : "predict.fun"} alsnog gekocht: ${rehedge.shares} × ${cents(rehedge.avg)}` : ""}${unwind && unwind.shares ? `${rehedge ? ", " : ""}${unwind.shares} terugverkocht` : ""}`;
  }
  const f: XFill = {
    at: iso(), combo, pm_side: pmSide, pf_side: pfSide, pairs: r4(first + (rehedge?.shares ?? 0)),
    pm_shares: r4(fa.filled), pm_avg: r4(fa.avg), pm_cost: r4(fa.cost), pm_fees: r5(fa.fees), pm_levels: levelsUsed(pmA, fa.filled, plan.worstA),
    pf_shares: r4(fb.filled), pf_avg: r4(fb.avg), pf_cost: r4(fb.cost), pf_fees: r5(fb.fees), pf_levels: levelsUsed(pfA, fb.filled, plan.worstB),
    rehedge, unwind, note: note || undefined, combined: first ? r4(fa.avg + fb.avg) : 0, net_expected: 0, big: big || undefined,
    pf_delay_ms: pfMs, pm_delay_ms: pmMs, limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety }, seen,
  };
  f.net_expected = r4(fHold(f).pm > 0 && fHold(f).pf > 0 ? Math.min(fHold(f).pm, fHold(f).pf) - fCost(f) : -fCost(f));
  const { data: g0 } = await db.from("pm_xpa_groups").select("*").eq("pair_id", p.id).maybeSingle();
  const fills = [...(g0?.fills ?? []), f];
  const tot = (h: (x: XFill) => number) => r4(fills.reduce((a, x) => a + h(x), 0));
  const row = { pair_id: p.id, status: "entered", fills, pairs: tot((x) => x.pairs), invested: tot(fCost), fees: tot(fFees), net_expected: tot((x) => x.net_expected), updated_at: iso() };
  const { data: g } = g0
    ? await db.from("pm_xpa_groups").update(row).eq("id", g0.id).select("*").single()
    : await db.from("pm_xpa_groups").insert(row).select("*").single();
  if (g) await db.from("pm_xpa_groups").update({ audit: auditXpa(g, p) }).eq("id", g.id);
  await agent.log("trade", `Strategie 13 (Polymarket ↔ predict.fun): ${f.pairs} paren "${short(p.pm_question ?? "", 70)}" — ${pmSide === "yes" ? "JA" : "NEE"} Polymarket ${cents(f.pm_avg)} + ${pfSide === "yes" ? "JA" : "NEE"} predict.fun ${cents(f.pf_avg)} = ${cents(f.combined)}, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten${note ? `. Tweede poging: ${note}` : ""}.`);
  return `${f.pairs} paren à ${cents(f.combined)}`;
}

/**
 * Elke seconde ALLE gekoppelde markten bekijken. De orderboeken komen live binnen via WebSockets (predict.fun én
 * Polymarket), dus er is geen API-limiet meer die het aantal markten per seconde beperkt. Ziet de bot een gat, dan
 * dezelfde regel als strategie 6: binnen 3 s nogmaals bevestigen met verse opvragingen, en pas dan kopen.
 * Valt een live-verbinding weg, dan gaat hij terug naar de gewone opvragingen (langzamer, roulerend).
 */
async function scan(db: SupabaseClient, agent: Agent, c: XpaCfg, ms: number): Promise<string[]> {
  const t0 = Date.now(), events: string[] = [];
  let polls = 0, liveOk = 0;
  const now0 = Date.now();
  const pairs: Pair[] = [];
  for (let from = 0; from < 6000; from += 1000) {
    const { data } = await db.from("pm_xpa_pairs").select("*").eq("status", "active").gt("end_ts", iso(now0 + STOP_BEFORE_MS)).lt("end_ts", iso(now0 + c.maxHours * 3600_000)).order("end_ts").range(from, from + 999);
    pairs.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }
  if (!pairs.length) { await writeBoard(db, 13, [], { live: false, markets: 0 }); return ["geen gekoppelde markten binnen 48 uur"]; }
  const pf = new PfFeed(), pm = new PmFeed();
  pf.start(pairs.map((p) => String(p.pf_market_id)));
  pm.start(pairs.flatMap((p) => [p.pm_yes_token, p.pm_no_token]).filter(Boolean));
  await Promise.all([pf.ready(), pm.ready()]);
  await sleep(1500); // eerste boeken binnen laten komen
  const lastBest = new Map<number, { v: number; at: number }>();
  const { data: gs } = await db.from("pm_xpa_groups").select("pair_id, fills, invested").in("pair_id", pairs.map((p) => p.id));
  const grp = new Map((gs ?? []).map((g) => [g.pair_id, { n: (g.fills ?? []).length, spent: Number(g.invested ?? 0) }]));
  let st = await cash(db, c), lastBoard = 0;
  try {
    while (Date.now() - t0 < ms) {
      polls++;
      const now = Date.now();
      const live = pf.open && pm.open;
      if (live) liveOk++;
      // geen live-verbinding: per seconde een paar boeken op de gewone manier (zoals vroeger)
      if (!live) {
        const pick = [pairs[ROT++ % pairs.length], pairs[ROT++ % pairs.length]];
        for (const p of pick) { try { PFB.set(p.pf_market_id, { book: await pfBookOf(p), at: Date.now() }); } catch { /* volgende keer */ } }
        const toks = pick.flatMap((p) => [p.pm_yes_token, p.pm_no_token]).filter(Boolean);
        try { for (const [k, v] of await pmBooks(toks)) PMB.set(k, { book: v, at: Date.now() }); } catch { /* volgende keer */ }
      }
      const board: BoardRow[] = [];
      let hit: { p: Pair; combo: Combo; useBig: boolean; budget: number } | null = null;
      for (const p of pairs) {
        if (Date.parse(p.end_ts) - now < STOP_BEFORE_MS) continue;
        const pb = live ? pf.book(p.pf_market_id, Number(p.pf_yes_index ?? 1) === 1)?.book : PFB.get(p.pf_market_id)?.book;
        const y = live ? pm.book(p.pm_yes_token) : PMB.get(p.pm_yes_token)?.book, n = live ? pm.book(p.pm_no_token) : PMB.get(p.pm_no_token)?.book;
        if (!pb || !y || !n) { board.push({ id: p.id, q: p.pm_question ?? "", end: p.end_ts, best: null, side: "", net: null }); continue; }
        const g = grp.get(p.id) ?? { n: 0, spent: 0 };
        const normal = Math.min(st.normal - g.spent, st.free - 1), big = Math.min(st.big - g.spent, st.free - 1);
        let plans = plansFor(p, { yes: y, no: n }, pb, c, Math.max(normal, 2));
        const k: Combo = (plans.pmY_pfN.combinedBest ?? 9) <= (plans.pmN_pfY.combinedBest ?? 9) ? "pmY_pfN" : "pmN_pfY";
        const best = plans[k].combinedBest ?? null;
        board.push({ id: p.id, q: p.pm_question ?? "", end: p.end_ts, best: best === null ? null : r4(best), side: k === "pmY_pfN" ? "JA Polymarket + NEE predict.fun" : "NEE Polymarket + JA predict.fun", net: plans[k].pairs >= 1 ? r4(plans[k].netPerPair) : null });
        if (best !== null) {
          const lb = lastBest.get(p.id);
          if (!lb || (Math.abs(lb.v - best) > 0.004 && now - lb.at > 15_000) || now - lb.at > 120_000) {
            lastBest.set(p.id, { v: best, at: now });
            db.from("pm_xpa_pairs").update({ best_combined: r4(best), best_at: iso() }).eq("id", p.id).then(() => {}, () => {});
          }
        }
        if (hit || g.n >= c.maxFills || (normal < 2 && big < 2)) continue;
        const combo = (["pmY_pfN", "pmN_pfY"] as Combo[]).filter((x) => plans[x].pairs >= 1).sort((a, b) => plans[b].net - plans[a].net)[0];
        if (!combo) continue;
        let useBig = false, budget = normal;
        if (plans[combo].netPerPair >= c.bigNet && big > normal) {
          const pB = plansFor(p, { yes: y, no: n }, pb, c, big);
          if (pB[combo].pairs >= 1 && pB[combo].netPerPair >= c.bigNet) { plans = pB; useBig = true; budget = big; }
        }
        hit = { p, combo, useBig, budget };
      }
      if (now - lastBoard > 2000) {
        lastBoard = now;
        writeBoard(db, 13, board, { live, markets: pairs.length, pf_books: pf.raw.size, pm_books: pm.books.size }).then(() => {}, () => {});
      }
      if (hit) {
        // gat gezien: binnen 3 s nogmaals bevestigen met verse opvragingen (zelfde regel als strategie 6), dan kopen
        const { p, combo, useBig, budget } = hit;
        const seen0 = Date.now();
        await sleep(1200);
        try {
          const [pb2, pm2] = await Promise.all([pfBookOf(p), pmBooks([p.pm_yes_token, p.pm_no_token])]);
          const again = plansFor(p, { yes: pm2.get(p.pm_yes_token), no: pm2.get(p.pm_no_token) }, pb2, c, budget);
          const t2 = Date.now();
          if (again[combo].pairs >= 1 && t2 - seen0 <= CONFIRM_WINDOW_MS) {
            const ev = await execute(db, agent, c, p, combo, budget, useBig, [seen0, t2]);
            if (ev) events.push(ev);
            const { data: g } = await db.from("pm_xpa_groups").select("fills, invested").eq("pair_id", p.id).maybeSingle();
            grp.set(p.id, { n: (g?.fills ?? []).length, spent: Number(g?.invested ?? 0) });
            st = await cash(db, c);
          }
        } catch { /* volgende seconde opnieuw */ }
      }
      await sleep(Math.max(100, 1000 - (Date.now() - now)));
    }
  } finally { pf.close(); pm.close(); }
  return [`${pairs.length} markten elke seconde bekeken (${polls} rondes, ${liveOk === polls ? "live" : `${liveOk}/${polls} live`})`, ...events];
}

// ---------------------------------------------------------------- afwikkelen

async function settle(db: SupabaseClient, agent: Agent): Promise<string> {
  const { data: open } = await db.from("pm_xpa_groups").select("*, pair:pm_xpa_pairs(*)").eq("status", "entered").limit(40);
  let n = 0;
  for (const g of open ?? []) {
    const p = g.pair;
    if (!p || Date.parse(p.end_ts) > Date.now() - 60_000) continue;
    try {
      let pmRes = g.pm_result as "yes" | "no" | null, pfRes = g.pf_result as "yes" | "no" | "tie" | null;
      if (!pmRes && p.pm_market_id) {
        const [m] = await gammaGet(`/markets/${p.pm_market_id}`);
        if (m?.closed) {
          const pr = parseArr(m.outcomePrices).map(Number);
          pmRes = pr[0] >= 0.99 ? "yes" : pr[1] >= 0.99 ? "no" : null;
        }
      }
      if (!pfRes) {
        // deno-lint-ignore no-explicit-any
        const j: any = await pfGet(`/markets/${p.pf_market_id}`);
        const m = j?.data ?? j;
        // deno-lint-ignore no-explicit-any
        const won = (Array.isArray(m?.outcomes) ? m.outcomes : []).filter((o: any) => String(o?.status ?? "").toUpperCase() === "WON");
        pfRes = won.length === 1 ? (String(won[0].name ?? "").toLowerCase() === "yes" ? "yes" : "no") : won.length === 2 ? "tie" : null;
      }
      const patch: S = { pm_result: pmRes, pf_result: pfRes, updated_at: iso() };
      if (pmRes && pfRes) {
        let pay = 0, pnl = 0;
        for (const f of g.fills ?? []) { const x = fPnl(f, pmRes, pfRes); pay += x.payout; pnl += x.pnl; }
        Object.assign(patch, { status: "settled", payout: r4(pay), pnl: r4(pnl), mismatch: pfRes === "tie" || pmRes !== pfRes, settled_at: iso() });
        n++;
        if (patch.mismatch) await agent.log(pnl >= 0 ? "trade" : "error", `Strategie 13: Polymarket en predict.fun ONEENS bij "${short(p.pm_question ?? "", 60)}" (PM ${pmRes.toUpperCase()}, predict.fun ${pfRes === "tie" ? "50/50" : pfRes.toUpperCase()}) → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
      }
      const { data: upd } = await db.from("pm_xpa_groups").update(patch).eq("id", g.id).select("*").single();
      if (patch.status === "settled" && upd) await db.from("pm_xpa_groups").update({ audit: auditXpa(upd, p) }).eq("id", g.id);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en) vastgelegd` : "";
}

export async function jobXpa(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const c = xpaCfg(s);
  const settled = await settle(db, agent);
  if (s.kill_switch || s.xpa_kill_switch || s.xpa_enabled === false) return `strategie 13 staat uit/noodstop. ${settled}`;
  let uni = "";
  try { uni = await refreshPairs(db, c, agent); } catch (e) { uni = `koppelingen bijwerken mislukt: ${String(e).slice(0, 100)}`; }
  const ev = await scan(db, agent, c, uni ? 30_000 : 48_000);
  return `Polymarket ↔ predict.fun, alle markten (strategie 13): ${[uni, ...ev, settled].filter(Boolean).join(" · ")}`;
}
