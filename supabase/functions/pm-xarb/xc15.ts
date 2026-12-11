// Strategie 4 — Kruis-arbitrage 15 min: Polymarket Up/Down ↔ Kalshi "price up in next 15 mins?" (ALTIJD paper).
//
// Beide platforms hebben elke 15 minuten dezelfde vraag voor BTC, ETH, SOL, XRP, DOGE, HYPE en BNB:
//   Polymarket  "Up"  = 60-s TWAP (Chainlink) aan het einde  ≥ prijs aan het begin
//   Kalshi      "Yes" = 60-s gemiddelde (CF Benchmarks) aan het einde ≥ 60-s gemiddelde vóór de start ("Target Price")
// Koop je UP op Polymarket + NO op Kalshi (of DOWN op Polymarket + YES op Kalshi), dan betaalt normaal precies één kant $1.
// Kost dat paar inclusief ALLE kosten minder dan $1, dan is het verschil winst.
//
// Restrisico: de twee platforms gebruiken een andere prijsbron. Eindigt de koers vlak bij de startprijs, dan kunnen ze
// het oneens zijn: dan winnen óf allebei (+$1 extra) óf verliezen allebei. Daarom:
//   - alleen als de startprijzen van beide platforms bijna gelijk zijn (instelbaar, standaard ≤ 0,03% verschil), en
//     alleen de combinatie waarbij een verschil in startprijs in ons voordeel uitvalt;
//   - een ruime winstmarge (paar ≤ 97¢ vóór kosten én ≥ 1¢ netto per paar na kosten en veiligheidsmarge);
//   - en we registreren bij ELKE ronde beide uitslagen, zodat het dashboard laat zien hoe vaak ze het oneens zijn.
// Uitvoering zo echt mogelijk: beide orders worden TEGELIJK verstuurd (IOC, vaste limietprijzen) en gevuld tegen de
// orderboeken zoals die op dat moment zijn; lukt één kant maar deels, dan wordt het overschot aan de andere kant meteen
// terugverkocht tegen de echte biedingen (met kosten).
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { Agent } from "./agent.ts";
import { gammaGet, parseArr } from "./polymarket.ts";
import { kalshiBook, kalshiFeeModel, kalshiMarket, type KBook } from "./kalshi.ts";
import { spotPrices } from "./xu15.ts";
import { bankersCent, type FeeModel, type Level, planPairs, simulateIOC, simulateSell, takerFee, unitFee } from "./xmath.ts";

const K = "https://api.elections.kalshi.com/trade-api/v2";
const CLOB = "https://clob.polymarket.com";
const WIN = 900_000;
export const XC_ASSETS = ["btc", "eth", "sol", "xrp", "doge", "hype", "bnb"] as const;
export const XC_NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP", doge: "DOGE", hype: "HYPE", bnb: "BNB" };
// Kalshi-kosten komen per munt uit de series-gegevens (fee_type + fee_multiplier van KX<MUNT>15M); nooit aangenomen.
const kFeeOf = (mult: number | null | undefined): FeeModel => ({ kind: "kalshi", rate: 0.07, multiplier: mult === null || mult === undefined ? 1 : Number(mult) });
// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
type Combo = "pm_up_k_no" | "pm_down_k_yes";
export const COMBO_NL: Record<Combo, string> = { pm_up_k_no: "UP Polymarket + NO Kalshi", pm_down_k_yes: "DOWN Polymarket + YES Kalshi" };
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type XcCfg = {
  maxCombined: number; minNet: number; minRoi: number; safety: number; maxUsd: number; maxFills: number;
  maxGapPct: number; entryAfter: number; stopBefore: number; maxSlippage: number;
};
export const xcCfg = (s: S): XcCfg => ({
  maxCombined: Number(s.xc15_max_combined ?? 0.97), minNet: Number(s.xc15_min_net_per_pair ?? 0.01), minRoi: Number(s.xc15_min_roi ?? 0.01),
  safety: Number(s.xc15_safety_margin ?? 0.005), maxUsd: Number(s.xc15_max_usd_per_round ?? 30), maxFills: Number(s.xc15_max_fills ?? 3),
  maxGapPct: Number(s.xc15_max_ref_gap_pct ?? 0.0003), entryAfter: Number(s.xc15_entry_after_sec ?? 15) * 1000,
  stopBefore: Number(s.xc15_stop_before_end_sec ?? 120) * 1000, maxSlippage: 0.03,
});

/** Kalshi event-ticker voor een venster dat eindigt op endMs: KX<ASSET>15M-<YY><MON><DD><HHMM ET>. */
export function kalshiEvent(asset: string, endMs: number): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "2-digit", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(endMs)).map((x) => [x.type, x.value]));
  return `KX${asset.toUpperCase()}15M-${p.year}${String(p.month).toUpperCase()}${p.day}${p.hour}${p.minute}`;
}

// ---------------------------------------------------------------- pure beslislogica (getest in tests/xc15.test.ts)

/**
 * Welke combinatie(s) zijn veilig gezien de twee startprijzen?
 * S = Polymarket-startprijs, T = Kalshi-doelprijs. Met (bijna) dezelfde eindprijs E:
 *   UP-PM + NO-K verliest allebei als T ≤ E < S  (alleen mogelijk als T < S)
 *   DOWN-PM + YES-K verliest allebei als S ≤ E < T (alleen mogelijk als S < T)
 * Een combinatie mag als dat "allebei verlies"-gebied niet bestaat of kleiner is dan maxGapPct van de prijs.
 */
export function comboAllowed(combo: Combo, S: number | null, T: number | null, maxGapPct: number): { ok: boolean; zone: number | null; why: string } {
  if (!S || !T) return { ok: false, zone: null, why: "startprijs van een van beide platforms nog onbekend" };
  const zone = combo === "pm_up_k_no" ? Math.max(0, S - T) : Math.max(0, T - S);
  const ok = zone <= maxGapPct * S + 1e-12;
  return { ok, zone, why: ok ? "" : `startprijzen verschillen ${((zone / S) * 100).toFixed(3)}% in het nadeel van deze combinatie` };
}

export type Legs = { pm: Level[]; k: Level[]; pmFee: FeeModel; kFee?: FeeModel };
/** Beste plan voor één combinatie (gelijke aantallen, alle drempels, budget). */
export function planCombo(l: Legs, c: XcCfg, budget: number, pmMinOrder: number) {
  return planPairs({
    a: l.pm, b: l.k, feeA: l.pmFee, feeB: l.kFee ?? kFeeOf(1), maxCombined: c.maxCombined, safety: c.safety, minProfitPerPair: c.minNet, minRoi: c.minRoi,
    maxUsd: budget, minOrderA: pmMinOrder, minOrderB: 1, maxSlippage: c.maxSlippage,
  });
}

/** Welke orderboekniveaus `qty` aandelen tot `limit` raken (bewijs voor het dashboard). */
export function levelsUsed(asks: Level[], qty: number, limit = 1): Level[] {
  const out: Level[] = [];
  let left = qty;
  for (const l of [...asks].filter((x) => x.price <= limit + 1e-12).sort((a, b) => a.price - b.price)) {
    if (left <= 1e-9) break;
    const q = Math.min(left, l.size);
    out.push({ price: l.price, size: r4(q) });
    left -= q;
  }
  return out;
}

/**
 * Hoogste Kalshi-prijs (limiet) voor de tweede kant, gegeven wat de Polymarket-kant per aandeel kostte:
 * het paar blijft ≤ maxCombined vóór kosten én levert na alle kosten nog ≥ 0 op. Nooit hoger dan het plan.
 */
export function kalshiLimit(pmAvg: number, pmFeePer: number, planWorst: number, c: XcCfg, kMult = 1): number {
  let p = Math.min(planWorst, Math.floor(Math.round((c.maxCombined - pmAvg) * 1e6) / 1000) / 1000);
  while (p > 0 && 1 - pmAvg - pmFeePer - p - 0.07 * kMult * p * (1 - p) - c.safety < 0) p = r4(p - 0.001);
  return p;
}

export type Rehedge = { platform: "pm" | "k"; shares: number; avg: number; cost: number; fees: number; levels: Level[]; delay_ms: number; all_in: number; unwind_alt: number | null };
export const REHEDGE_CAP = 1.01; // paar incl. alle kosten maximaal $1,01 (hooguit 1¢ verlies per paar)

export type Fill = {
  at: string; combo: Combo; pairs: number; pm_side: "up" | "down"; k_side: "yes" | "no";
  pm_shares: number; pm_avg: number; pm_cost: number; pm_fees: number; pm_levels: Level[];
  k_shares: number; k_avg: number; k_cost: number; k_fees: number; k_levels: Level[];
  unwind_shares: number; unwind_proceeds: number; unwind_fees: number;
  // te veel Kalshi-contracten (Polymarket deels gevuld) → op Kalshi terugverkocht
  k_unwind_shares?: number; k_unwind_proceeds?: number; k_unwind_fees?: number;
  simultaneous?: boolean; pm_delay_ms?: number; pm_book_age_ms?: number;
  big_stake?: boolean; // strategie 6: grote kans → hogere inzet per ronde toegestaan
  // tweede poging: lukte één kant niet (helemaal), dan meteen de andere kant alsnog kopen als dat goedkoper is dan terugverkopen
  pairs_first?: number; rehedge?: Rehedge | null; rehedge_note?: string;
  // strategie 6: nacontrole direct na het kopen (verouderde Polymarket-prijs → alleen wat echt te krijgen was telt)
  post_check?: { bid_after: number | null; wanted: number; counted: number; stale: boolean }; stale_note?: string;
  combined: number; net_expected: number; limits: { max_combined: number; min_net: number; safety: number };
  book_pm: Level[]; book_k: Level[]; k_delay_ms: number; gap_zone: number | null;
};

/** Netto uitgegeven voor één vulling: beide aankopen + kosten − opbrengst van terugverkopen + kosten daarvan. */
export const fillCost = (f: Fill) => f.pm_cost + f.pm_fees + f.k_cost + f.k_fees - f.unwind_proceeds + f.unwind_fees - (f.k_unwind_proceeds ?? 0) + (f.k_unwind_fees ?? 0)
  + (f.rehedge ? f.rehedge.cost + f.rehedge.fees : 0);
export const fillFees = (f: Fill) => f.pm_fees + f.k_fees + f.unwind_fees + (f.k_unwind_fees ?? 0) + (f.rehedge?.fees ?? 0);
/** Wat de bot na de vulling (incl. tweede poging en terugverkoop) aan elke kant overhoudt. */
export const holdings = (f: Fill) => ({
  pm: f.pm_shares - f.unwind_shares + (f.rehedge?.platform === "pm" ? f.rehedge.shares : 0),
  k: f.k_shares - (f.k_unwind_shares ?? 0) + (f.rehedge?.platform === "k" ? f.rehedge.shares : 0),
});

/**
 * Hoogste prijs voor de ontbrekende kant zodat het paar incl. ALLE kosten ≤ cap blijft.
 * haveAllIn = wat de gevulde kant per aandeel kostte incl. kosten; feeRate/mult = kostenformule van de te kopen kant.
 */
export function rehedgeLimit(haveAllIn: number, fee: FeeModel, cap = REHEDGE_CAP): number {
  const unit = (p: number) => fee.kind === "kalshi" ? fee.multiplier * fee.rate * p * (1 - p) : fee.kind === "polymarket" ? fee.rate * p * (1 - p)
    : fee.kind === "pmus" ? fee.theta * p * (1 - p) : (unitFee(fee, p) ?? 1);
  let p = Math.min(0.99, Math.floor((cap - haveAllIn) * 1000 + 1e-9) / 1000);
  while (p > 0 && haveAllIn + p + unit(p) > cap + 1e-9) p = r4(p - 0.001);
  return p;
}

/**
 * Kies de goedkoopste afhandeling voor `extra` aandelen zonder partner:
 * A) de andere kant alsnog kopen (tot rehedgeLimit), B) terugverkopen tegen de biedingen.
 * Geeft de hoeveelheid die via A gaat (rest via B) en beide verliezen per aandeel.
 */
export function chooseRehedge(extra: number, haveAllIn: number, otherAsks: Level[], otherFee: FeeModel, minOrder: number, ownBids: Level[], ownFee: FeeModel) {
  const lim = rehedgeLimit(haveAllIn, otherFee);
  const h = lim > 0 && extra >= minOrder ? simulateIOC(otherAsks, extra, lim, otherFee) : { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const hedgeLoss = h.filled ? haveAllIn + (h.cost + h.fees) / h.filled - 1 : Infinity; // per paar (negatief = winst)
  const u = simulateSell(ownBids, extra, ownFee);
  const unwindLoss = u.sold ? haveAllIn - (u.proceeds - u.fees) / u.sold : Infinity; // per aandeel
  const useHedge = h.filled >= minOrder && hedgeLoss <= unwindLoss;
  return { lim, h: useHedge ? h : null, hedgeLoss, unwindLoss };
}

/** Uitbetaling van één vulling na beide uitslagen (eventueel overschot is al terugverkocht). */
export function fillPnl(f: Fill, pmWinner: "up" | "down", kResult: "yes" | "no") {
  const h = holdings(f);
  const payout = (f.pm_side === pmWinner ? h.pm : 0) + (f.k_side === kResult ? h.k : 0);
  return { payout: r4(payout), pnl: r4(payout - fillCost(f)) };
}

// ---------------------------------------------------------------- regelcontrole per ronde

export type Check = { rule: string; ok: boolean; detail: string };
// deno-lint-ignore no-explicit-any
export function auditXc(r: any, venue: "pm" | "us" = "pm"): Check[] {
  const out: Check[] = [];
  const add = (rule: string, ok: boolean, detail: string) => out.push({ rule, ok, detail });
  const fills: Fill[] = r.fills ?? [];
  add("Zelfde 15-minutenvenster op beide platforms", Date.parse(r.k_open) === Date.parse(r.start_ts) && Date.parse(r.k_close) === Date.parse(r.end_ts),
    `Polymarket ${r.start_ts?.slice(11, 16)}–${r.end_ts?.slice(11, 16)} UTC · Kalshi ${String(r.k_open ?? "?").slice(11, 16)}–${String(r.k_close ?? "?").slice(11, 16)} UTC`);
  const rate = Number(r.pm_fee_rate ?? 0);
  const PMN = venue === "us" ? "Polymarket US" : "Polymarket";
  // Polymarket: per niveau op 5 decimalen; Polymarket US: Θ × C × p × (1−p) over de hele order, op centen (bankiersafronding)
  const pmFeeOf = (lv: Level[]) => venue === "us" ? bankersCent(lv.reduce((a, l) => a + rate * l.size * l.price * (1 - l.price), 0))
    : lv.reduce((a, l) => a + r5(l.size * rate * l.price * (1 - l.price)), 0);
  const pmFeeLabel = venue === "us" ? `Kosten ${PMN} (Θ ${rate} × C × p × (1−p), op centen)` : `Kosten Polymarket (${(rate * 100).toFixed(0)}% × p × (1−p))`;
  fills.forEach((f, i) => {
    const n = `#${i + 1}`;
    const sz = (l: Level[]) => l.reduce((a, x) => a + x.size, 0), cs = (l: Level[]) => l.reduce((a, x) => a + x.size * x.price, 0);
    add(`${n} Tegengestelde uitkomsten`, (f.pm_side === "up" && f.k_side === "no") || (f.pm_side === "down" && f.k_side === "yes"), COMBO_NL[f.combo]);
    add(`${n} Echte orderboekprijzen ${PMN}`, Math.abs(sz(f.pm_levels) - f.pm_shares) < 1e-6 && Math.abs(cs(f.pm_levels) - f.pm_cost) < 0.0002,
      `${f.pm_levels.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ")} = $${cs(f.pm_levels).toFixed(4)}`);
    add(`${n} Echte orderboekprijzen Kalshi`, f.k_shares === 0 || (Math.abs(sz(f.k_levels) - f.k_shares) < 1e-6 && Math.abs(cs(f.k_levels) - f.k_cost) < 0.0002),
      `${f.k_levels.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ") || "niets gevuld"} (vers orderboek${f.simultaneous ? "" : `, ${f.k_delay_ms} ms later`})`);
    const pmFee = pmFeeOf(f.pm_levels);
    const kM = r.k_fee_multiplier === null || r.k_fee_multiplier === undefined ? 1 : Number(r.k_fee_multiplier);
    const kFee = f.k_levels.reduce((a, l) => a + (takerFee(kFeeOf(kM), l.size, l.price) ?? 0), 0);
    add(`${n} ${pmFeeLabel}`, Math.abs(pmFee - f.pm_fees) < 0.0002, `$${pmFee.toFixed(venue === "us" ? 2 : 5)}`);
    add(`${n} Kosten Kalshi (7% × ${kM} × P × (1−P), naar boven op centen)`, Math.abs(kFee - f.k_fees) < 0.0002, `$${kFee.toFixed(2)}`);
    if (venue === "us" && f.pm_shares > 0) add(`${n} ${PMN}-orderboek vers (≤ 4 s oud)`, f.pm_book_age_ms !== undefined && f.pm_book_age_ms <= 4000,
      f.pm_book_age_ms === undefined ? "leeftijd onbekend" : `${f.pm_book_age_ms} ms oud`);
    if (f.post_check) add(`${n} Nacontrole: Polymarket-prijs nog echt te krijgen`, true, f.post_check.stale
      ? (f.stale_note ?? "verouderd → deels niet meegeteld")
      : `ja — hoogste bod direct daarna ${f.post_check.bid_after === null ? "onbekend" : `${(f.post_check.bid_after * 100).toFixed(1)}¢`}, niet hoger dan onze prijs`);
    if (f.simultaneous) add(`${n} Beide orders tegelijk verstuurd`, true, `Polymarket ${f.pm_delay_ms ?? "?"} ms · Kalshi ${f.k_delay_ms} ms (zelfde moment, verse orderboeken)`);
    const ku = f.k_unwind_shares ?? 0, hold = holdings(f), rh = f.rehedge ?? null;
    const pf = f.pairs_first ?? (rh ? f.pairs - rh.shares : f.pairs);
    add(`${n} Gelijke aantallen`, Math.abs(hold.pm - hold.k) < 1e-6,
      `${hold.pm} Polymarket = ${hold.k} Kalshi${f.unwind_shares ? ` (${f.unwind_shares} PM terugverkocht)` : ""}${ku ? ` (${ku} Kalshi terugverkocht)` : ""}${rh ? ` (${rh.shares} ${rh.platform === "k" ? "Kalshi" : "Polymarket"} alsnog gekocht)` : ""}`);
    if (pf > 0) {
      const comb = f.pm_avg + f.k_avg;
      add(`${n} Paar ≤ ${(f.limits.max_combined * 100).toFixed(1)}¢ (vóór kosten)`, comb <= f.limits.max_combined + 0.0001, `${(f.pm_avg * 100).toFixed(2)}¢ + ${(f.k_avg * 100).toFixed(2)}¢ = ${(comb * 100).toFixed(2)}¢`);
      const pairIn = f.pm_avg + f.k_avg + (f.pm_shares ? f.pm_fees / f.pm_shares : 0) + (f.k_shares ? f.k_fees / f.k_shares : 0);
      add(`${n} Paar-aankoop ≥ ${(f.limits.min_net * 100).toFixed(1)}¢ winst na kosten`, pairIn <= 1 - f.limits.min_net + 0.0005,
        `${(pairIn * 100).toFixed(2)}¢ per paar incl. kosten van beide platforms → ${((1 - pairIn) * 100).toFixed(2)}¢ winst per paar`);
    }
    if (rh) {
      const rate2 = rh.platform === "pm" ? rate : 0;
      const cs2 = rh.levels.reduce((a2, l) => a2 + l.size * l.price, 0), sz2 = rh.levels.reduce((a2, l) => a2 + l.size, 0);
      const fee2 = rh.platform === "pm" ? (venue === "us" ? pmFeeOf(rh.levels) : rh.levels.reduce((a2, l) => a2 + r5(l.size * rate2 * l.price * (1 - l.price)), 0))
        : rh.levels.reduce((a2, l) => a2 + (takerFee(kFeeOf(r.k_fee_multiplier ?? 1), l.size, l.price) ?? 0), 0);
      add(`${n} Tweede poging: ${rh.platform === "k" ? "Kalshi" : "Polymarket"} alsnog gekocht (echt orderboek, ${rh.delay_ms} ms later)`,
        Math.abs(sz2 - rh.shares) < 1e-6 && Math.abs(cs2 - rh.cost) < 0.0002 && Math.abs(fee2 - rh.fees) < 0.0002,
        `${rh.levels.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ")} + $${fee2.toFixed(rh.platform === "pm" ? 5 : 2)} kosten`);
      add(`${n} Tweede poging: paar incl. kosten ≤ $${REHEDGE_CAP.toFixed(2)}`, rh.all_in <= REHEDGE_CAP + 0.0005, `${(rh.all_in * 100).toFixed(2)}¢ per paar → ${rh.all_in <= 1 ? "+" : "−"}${(Math.abs(1 - rh.all_in) * 100).toFixed(2)}¢ per paar`);
      add(`${n} Tweede poging: goedkoper dan terugverkopen`, rh.unwind_alt === null || rh.all_in - 1 <= rh.unwind_alt + 0.0005,
        `alsnog kopen ${((rh.all_in - 1) * 100).toFixed(2)}¢ vs terugverkopen ${rh.unwind_alt === null ? "niet mogelijk" : `${(rh.unwind_alt * 100).toFixed(2)}¢`} per aandeel`);
    }
    if (f.unwind_shares || ku) {
      add(`${n} Overschot terugverkocht tegen de echte biedingen`, true, `${f.unwind_shares ? `${f.unwind_shares} PM voor $${f.unwind_proceeds.toFixed(2)}` : ""}${ku ? `${ku} Kalshi voor $${(f.k_unwind_proceeds ?? 0).toFixed(2)}` : ""}${f.rehedge_note && !rh ? ` — ${f.rehedge_note}` : ""}`);
    }
    add(`${n} Netto verwacht na alle kosten`, true, `${f.pairs} paren → ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)}`);
    add(`${n} Startprijzen veilig`, f.gap_zone !== null, f.gap_zone === null ? "onbekend" : `"allebei verlies"-gebied ${f.gap_zone.toFixed(6)} (max ${(Number(r.max_gap_pct ?? 0.0003) * 100).toFixed(2)}% van de prijs)`);
  });
  if (r.status === "settled") {
    let pay = 0, pnl = 0;
    for (const f of fills) { const x = fillPnl(f, r.pm_winner, r.k_result); pay += x.payout; pnl += x.pnl; }
    add("Uitslag van beide platforms", !!r.pm_winner && !!r.k_result, `Polymarket: ${String(r.pm_winner).toUpperCase()} · Kalshi: ${String(r.k_result).toUpperCase()}${r.mismatch ? " · ⚠ platforms oneens" : ""}`);
    add("Resultaat klopt tot op de cent", Math.abs(pay - Number(r.payout)) < 0.0002 && Math.abs(pnl - Number(r.pnl)) < 0.0002, `uitbetaling $${pay.toFixed(2)} → resultaat ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(4)}`);
  }
  return out;
}

// ---------------------------------------------------------------- markten en orderboeken

type PmMarket = { id: string; slug: string; up: string; down: string; fee: FeeModel; rate: number; minOrder: number; tick: number; endMs: number };
type KMarket = { ticker: string; target: number | null; open: string; close: string; fee: FeeModel; mult: number | null };
type PBook = { asks: Level[]; bids: Level[] };

async function loadPm(asset: string, startMs: number): Promise<PmMarket | null> {
  const slug = `${asset}-updown-15m-${startMs / 1000}`;
  const r = await fetch(`https://gamma-api.polymarket.com/events?slug=${slug}`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Gamma ${r.status}`);
  const m = (await r.json())?.[0]?.markets?.[0];
  if (!m) return null;
  const outs = parseArr(m.outcomes).map((x) => x.toLowerCase()), toks = parseArr(m.clobTokenIds);
  const iu = outs.indexOf("up"), id = outs.indexOf("down");
  if (iu < 0 || id < 0) return null;
  const fs = typeof m.feeSchedule === "string" ? JSON.parse(m.feeSchedule) : m.feeSchedule;
  const rate = m.feesEnabled === false ? 0 : Number(fs?.rate);
  const fee: FeeModel = m.feesEnabled === false ? { kind: "none", label: "geen kosten" }
    : Number.isFinite(rate) ? { kind: "polymarket", rate, exponent: Number(fs?.exponent ?? 1) } : { kind: "unknown", reason: "kostenschema ontbreekt" };
  return { id: String(m.id), slug, up: toks[iu], down: toks[id], fee, rate: Number.isFinite(rate) ? rate : 0,
    minOrder: Number(m.orderMinSize) || 5, tick: Number(m.orderPriceMinTickSize) || 0.01, endMs: Date.parse(m.endDate) || startMs + WIN };
}

async function loadK(db: SupabaseClient, asset: string, endMs: number): Promise<KMarket | null> {
  const r = await fetch(`${K}/markets?event_ticker=${kalshiEvent(asset, endMs)}`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Kalshi ${r.status}`);
  const m = (await r.json())?.markets?.[0];
  if (!m) return null;
  // kostenschema van deze Kalshi-serie (bijgehouden door de synchronisatie); ontbreekt het → niet handelen
  const { data: ser } = await db.from("pm_kalshi_series").select("fee_type, fee_multiplier").eq("ticker", `KX${asset.toUpperCase()}15M`).maybeSingle();
  const mult = ser?.fee_multiplier === null || ser?.fee_multiplier === undefined ? null : Number(ser.fee_multiplier);
  const fee = ser ? kalshiFeeModel(ser.fee_type, mult) : { kind: "unknown" as const, reason: "Kalshi-kostenschema onbekend" };
  return { ticker: String(m.ticker), target: Number.isFinite(Number(m.floor_strike)) ? Number(m.floor_strike) : null, open: m.open_time, close: m.close_time,
    fee, mult: fee.kind === "kalshi" ? fee.multiplier : null };
}

/** Polymarket-startprijs ("price to beat") zoals de website die toont. */
async function pmOpenPrice(asset: string, startMs: number): Promise<number | null> {
  try {
    const u = `https://polymarket.com/api/crypto/crypto-price?symbol=${asset.toUpperCase()}&eventStartTime=${iso(startMs)}&variant=fifteen&endDate=${iso(startMs + WIN)}&twapEnabled=true&twapLookbackSeconds=60`;
    const j = await (await fetch(u, { headers: { accept: "application/json" } })).json();
    const v = Number(j?.openPrice);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch { return null; }
}

async function pmBooks(tokens: string[]): Promise<Map<string, PBook>> {
  const r = await fetch(`${CLOB}/books`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(tokens.map((t) => ({ token_id: t }))) });
  if (!r.ok) throw new Error(`Polymarket-orderboek ${r.status}`);
  const out = new Map<string, PBook>();
  const lv = (a: { price: string; size: string }[] | undefined) => (a ?? []).map((x) => ({ price: Number(x.price), size: Number(x.size) })).filter((l) => l.size > 0 && l.price > 0 && l.price < 1);
  // deno-lint-ignore no-explicit-any
  for (const b of (await r.json()) as any[]) out.set(String(b.asset_id), { asks: lv(b.asks).sort((a, c) => a.price - c.price), bids: lv(b.bids).sort((a, c) => c.price - a.price) });
  return out;
}

// laatst geziene kans per ronde+combinatie (binnen één taakrun van ±54 s)
const SEEN = new Map<string, number>();

// ---------------------------------------------------------------- de taak (elke minuut, loopt ±54 s)

export async function jobXc15(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const settled = await settleXc(db, agent);
  // regelcontrole van oudere rondes bijwerken naar de huidige (preciezere) controle — eenmalig, verandert geen bedragen
  for (const k of [1, 2, 3]) {
    const { data: oldA } = await db.from("pm_xc15_rounds").select("*").not("audit", "is", null).filter("audit", "cs", JSON.stringify([{ rule: `#${k} Winst na alle kosten` }])).limit(40);
    for (const o of oldA ?? []) await db.from("pm_xc15_rounds").update({ audit: auditXc(o) }).eq("id", o.id);
  }
  await db.from("pm_xc15_ticks").delete().lt("ts", iso(Date.now() - 12 * 3600_000));
  if (s.kill_switch || s.xc15_kill_switch || s.xc15_enabled === false) return `strategie 4 staat uit/noodstop. ${settled}`;
  const c = xcCfg(s);
  const assets: string[] = (Array.isArray(s.xc15_assets) && s.xc15_assets.length ? s.xc15_assets : [...XC_ASSETS]).filter((a: string) => (XC_ASSETS as readonly string[]).includes(a));
  const t0 = Date.now();
  const pmC = new Map<string, PmMarket | null>(), kC = new Map<string, KMarket | null>();
  let polls = 0, events: string[] = [];
  while (Date.now() - t0 < 54_000) {
    polls++;
    const now = Date.now(), start = Math.floor(now / WIN) * WIN, end = start + WIN;
    try {
      // deno-lint-ignore no-explicit-any
      const live: { a: string; pm: PmMarket; k: KMarket; r: any }[] = [];
      for (const a of assets) {
        const key = `${a}:${start}`;
        if (!pmC.has(key)) pmC.set(key, await loadPm(a, start).catch(() => null));
        if (!kC.has(key) || !kC.get(key)) kC.set(key, await loadK(db, a, end).catch(() => null));
        const pm = pmC.get(key), k = kC.get(key);
        let { data: r } = await db.from("pm_xc15_rounds").select("*").eq("asset", a).eq("start_ts", iso(start)).maybeSingle();
        if (!r) {
          await db.from("pm_xc15_rounds").upsert({
            asset: a, start_ts: iso(start), end_ts: iso(end), pm_slug: pm?.slug ?? `${a}-updown-15m-${start / 1000}`, pm_market_id: pm?.id ?? null,
            pm_fee_rate: pm?.rate ?? null, k_fee_multiplier: k?.mult ?? null, k_ticker: k?.ticker ?? null, k_target: k?.target ?? null, k_open: k?.open ?? null, k_close: k?.close ?? null,
            status: pm && k ? "watching" : "no_trade", note: !pm ? "markt niet gevonden op Polymarket" : !k ? "markt niet gevonden op Kalshi" : null, max_gap_pct: c.maxGapPct,
          }, { onConflict: "asset,start_ts", ignoreDuplicates: true });
          ({ data: r } = await db.from("pm_xc15_rounds").select("*").eq("asset", a).eq("start_ts", iso(start)).maybeSingle());
        }
        if (!r || !pm || !k) continue;
        // startprijzen bijwerken zodra bekend
        const patch: S = {};
        if (r.k_fee_multiplier === null && k.mult !== null) patch.k_fee_multiplier = k.mult;
        if (!r.k_ticker) Object.assign(patch, { k_ticker: k.ticker, k_target: k.target, k_open: k.open, k_close: k.close, status: r.status === "no_trade" ? "watching" : r.status, note: null });
        if (r.k_target === null && k.target !== null) patch.k_target = k.target;
        if (r.pm_open_price === null && now - start > 5_000) { const op = await pmOpenPrice(a, start); if (op) patch.pm_open_price = op; }
        if (Object.keys(patch).length) { patch.updated_at = iso(); await db.from("pm_xc15_rounds").update(patch).eq("id", r.id); r = { ...r, ...patch }; }
        live.push({ a, pm, k, r });
      }
      if (live.length) {
        // Kalshi per markt los opvragen (het verzamel-endpoint kan achterlopen)
        const [pb, kbs, spot] = await Promise.all([pmBooks(live.flatMap((x) => [x.pm.up, x.pm.down])),
          Promise.all(live.map((x) => kalshiBook(x.k.ticker).then((b) => [x.k.ticker, b] as const).catch(() => null))), spotPrices(live.map((x) => x.a))]);
        const kb = new Map<string, KBook>(kbs.filter((x): x is readonly [string, KBook] => !!x));
        const cash = await cashFree(db, s);
        for (const x of live) {
          const ev = await tickXc(db, agent, c, x.a, x.pm, x.k, x.r, pb, kb, now, start, end, cash, polls, spot.get(x.a) ?? null);
          if (ev) events.push(ev);
        }
      }
    } catch (e) {
      events.push(`fout: ${String(e).slice(0, 120)}`);
      await sleep(3000);
    }
    await sleep(2000);
  }
  // ronde voorbij zonder vulling → no_trade (uitslag wordt toch vastgelegd voor de statistiek)
  await db.from("pm_xc15_rounds").update({ status: "no_trade", updated_at: iso() }).eq("status", "watching").lt("end_ts", iso());
  events = [...new Set(events)];
  return `Kruis 15m (${assets.map((a) => XC_NL[a]).join("/")}): ${polls} prijscontroles${events.length ? ` · ${events.join(" · ")}` : ""}. ${settled}`;
}

// deno-lint-ignore no-explicit-any
async function tickXc(db: SupabaseClient, agent: Agent, c: XcCfg, a: string, pm: PmMarket, k: KMarket, r: any, pb: Map<string, PBook>, kb: Map<string, KBook>, now: number, start: number, end: number, cash: { free: number }, poll: number, spot: number | null = null): Promise<string | null> {
  const up = pb.get(pm.up), dn = pb.get(pm.down), kk = kb.get(k.ticker);
  const best = (l?: Level[]) => l?.[0]?.price ?? null;
  const c1 = best(up?.asks) !== null && best(kk?.noAsks) !== null ? r4(best(up?.asks)! + best(kk?.noAsks)!) : null;
  const c2 = best(dn?.asks) !== null && best(kk?.yesAsks) !== null ? r4(best(dn?.asks)! + best(kk?.yesAsks)!) : null;
  {
    await db.from("pm_xc15_ticks").insert({ round_id: r.id, pm_up_ask: best(up?.asks), pm_down_ask: best(dn?.asks), k_yes_ask: best(kk?.yesAsks), k_no_ask: best(kk?.noAsks), c_up_no: c1, c_down_yes: c2, spot });
  }
  const bestSeen = [c1, c2].filter((x): x is number => x !== null);
  const patch: S = {};
  if (bestSeen.length && (r.best_combined_seen === null || Math.min(...bestSeen) < Number(r.best_combined_seen))) patch.best_combined_seen = Math.min(...bestSeen);
  const fills: Fill[] = r.fills ?? [];
  const tag = `${XC_NL[a]} ${hhmm(start)}`;
  const canTrade = ["watching", "entered"].includes(r.status) && now - start >= c.entryAfter && now <= end - c.stopBefore && fills.length < c.maxFills;
  if (!canTrade || pm.fee.kind === "unknown" || k.fee.kind !== "kalshi" || !up || !dn || !kk) {
    if (canTrade && (pm.fee.kind === "unknown" || k.fee.kind !== "kalshi")) patch.note = "kostenschema van een platform onbekend — niet handelen";
    if (Object.keys(patch).length) await db.from("pm_xc15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const spent = fills.reduce((s2, f) => s2 + fillCost(f), 0);
  const budget = Math.min(c.maxUsd - spent, cash.free - 1);
  if (budget < 2) {
    if (cash.free < c.maxUsd) patch.note = `testsaldo te laag ($${cash.free.toFixed(2)} vrij)`;
    if (Object.keys(patch).length) await db.from("pm_xc15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // beide combinaties doorrekenen, de beste (hoogste netto winst) kiezen
  const cands: { combo: Combo; plan: ReturnType<typeof planCombo>; gap: ReturnType<typeof comboAllowed>; pmAsks: Level[]; pmBids: Level[]; kAsks: Level[] }[] = [];
  const notes: string[] = [];
  for (const combo of ["pm_up_k_no", "pm_down_k_yes"] as Combo[]) {
    const pmAsks = combo === "pm_up_k_no" ? up.asks : dn.asks, pmBids = combo === "pm_up_k_no" ? up.bids : dn.bids;
    const kAsks = combo === "pm_up_k_no" ? kk.noAsks : kk.yesAsks;
    const gap = comboAllowed(combo, r.pm_open_price ? Number(r.pm_open_price) : null, r.k_target ? Number(r.k_target) : null, c.maxGapPct);
    const plan = planCombo({ pm: pmAsks, k: kAsks, pmFee: pm.fee, kFee: k.fee }, c, budget, pm.minOrder);
    if (!gap.ok) { if (plan.pairs > 0) notes.push(`${COMBO_NL[combo]}: ${gap.why}`); continue; }
    if (plan.pairs > 0) cands.push({ combo, plan, gap, pmAsks, pmBids, kAsks });
  }
  if (!cands.length) {
    const lo = bestSeen.length ? Math.min(...bestSeen) : null;
    patch.note = notes[0] ?? (lo === null ? "geen aanbod" : `beste paar nu ${(lo * 100).toFixed(1)}¢ — na kosten nog geen ${(c.minNet * 100).toFixed(1)}¢ winst per paar`);
    if (patch.note !== r.note || Object.keys(patch).length > 1) await db.from("pm_xc15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  let pick = cands.sort((x, y) => y.plan.net - x.plan.net)[0];
  // kans moet minstens 2 prijscontroles achter elkaar bestaan (±2-3 s): vluchtige prijzen zijn vaak al weg bij aankomst
  const seenKey = `${r.id}:${pick.combo}`, prevSeen = SEEN.get(seenKey);
  SEEN.set(seenKey, now);
  if (!prevSeen || now - prevSeen > 6_000) {
    await db.from("pm_xc15_rounds").update({ ...patch, note: `${COMBO_NL[pick.combo]} ${(pick.plan.avgA * 100 + pick.plan.avgB * 100).toFixed(1)}¢ — wacht op bevestiging (2e prijscontrole)`, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const pmSide = pick.combo === "pm_up_k_no" ? "up" : "down", kSide = pick.combo === "pm_up_k_no" ? "no" : "yes";
  // 0) zoals een echte bot: vlak voor het kopen beide orderboeken opnieuw ophalen en opnieuw rekenen
  try {
    const [pb2, kb2] = await Promise.all([pmBooks([pmSide === "up" ? pm.up : pm.down]), kalshiBook(k.ticker)]);
    const b2 = pb2.get(pmSide === "up" ? pm.up : pm.down);
    if (!b2) return null;
    const kA2 = kSide === "no" ? kb2.noAsks : kb2.yesAsks;
    const plan2 = planCombo({ pm: b2.asks, k: kA2, pmFee: pm.fee, kFee: k.fee }, c, budget, pm.minOrder);
    if (plan2.pairs <= 0) {
      await db.from("pm_xc15_rounds").update({ ...patch, note: "kans verdween bij de controle vlak voor het kopen (verse orderboeken)", updated_at: iso() }).eq("id", r.id);
      return null;
    }
    pick = { ...pick, plan: plan2, pmAsks: b2.asks, pmBids: b2.bids, kAsks: kA2 };
  } catch { return null; }
  // 1) BEIDE orders tegelijk versturen (IOC, "koop direct of annuleer") met vooraf vaste limietprijzen:
  //    Polymarket tot de slechtste prijs van het plan; Kalshi zo dat het paar ≤ grens blijft én na kosten ≥ 0 oplevert.
  //    Beide worden gevuld tegen het orderboek zoals dat is op het moment dat de order aankomt (verse, gelijktijdige opvraging).
  const planPmAvg = pick.plan.pairs ? pick.plan.costA / pick.plan.pairs : 0, planPmFee = pick.plan.pairs ? pick.plan.feesA / pick.plan.pairs : 0;
  const kLim = kalshiLimit(planPmAvg, planPmFee, pick.plan.worstB, c, k.mult ?? 1);
  if (kLim <= 0) return null;
  const tSend = Date.now();
  let pmArr = 0, kArr = 0;
  const pmTok = pmSide === "up" ? pm.up : pm.down;
  const [pmNow, kNow] = await Promise.all([
    pmBooks([pmTok]).then((m) => { pmArr = Date.now() - tSend; return m.get(pmTok) ?? null; }).catch(() => null),
    kalshiBook(k.ticker).then((b) => { kArr = Date.now() - tSend; return b; }).catch(() => null),
  ]);
  // lukt een opvraging niet, dan telt die order als "niet gevuld" (zoals een order die niet aankomt)
  const pmAsks = pmNow?.asks ?? [], pmBids = pmNow?.bids ?? pick.pmBids;
  const kAsks = kNow ? (kSide === "no" ? kNow.noAsks : kNow.yesAsks) : [];
  const kBids = kNow ? (kSide === "no" ? kNow.noBids : kNow.yesBids) : (kSide === "no" ? kk.noBids : kk.yesBids);
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const pmFill = pmAsks.length ? simulateIOC(pmAsks, pick.plan.pairs, pick.plan.worstA, pm.fee) : none;
  const kFill = kAsks.length ? simulateIOC(kAsks, pick.plan.pairs, kLim, k.fee) : none;
  if (pmFill.filled === 0 && kFill.filled === 0) {
    await db.from("pm_xc15_rounds").update({ ...patch, note: "beide orders niet gevuld (prijs was al weg) — niets gekocht", updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // 2) overschot aan één kant (de andere kant deels/niet gevuld):
  //    tweede poging — verse orderboeken van beide platforms, dan de GOEDKOOPSTE van:
  //    A) de ontbrekende kant alsnog kopen (paar incl. alle kosten ≤ $1,01), B) het overschot terugverkopen.
  const pairsFirst = Math.min(pmFill.filled, kFill.filled);
  const extraPm = pmFill.filled - pairsFirst, extraK = kFill.filled - pairsFirst;
  let rh: Rehedge | null = null, rhNote = "";
  let unwind = { sold: 0, proceeds: 0, fees: 0 }, kUnwind = { sold: 0, proceeds: 0, fees: 0 };
  if (extraPm > 0 || extraK > 0) {
    const t2 = Date.now();
    const [pm2, k2] = await Promise.all([pmBooks([pmTok]).then((m) => m.get(pmTok) ?? null).catch(() => null), kalshiBook(k.ticker).catch(() => null)]);
    const d2 = Date.now() - t2;
    const pmA2 = pm2?.asks ?? [], pmB2 = pm2?.bids ?? pmBids;
    const kA2 = k2 ? (kSide === "no" ? k2.noAsks : k2.yesAsks) : [], kB2 = k2 ? (kSide === "no" ? k2.noBids : k2.yesBids) : kBids;
    if (extraPm > 0) {
      const have = (pmFill.cost + pmFill.fees) / pmFill.filled;
      const ch = chooseRehedge(extraPm, have, kA2, k.fee, 1, pmB2, pm.fee);
      if (ch.h) rh = { platform: "k", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r4(ch.h.fees), levels: levelsUsed(kA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraPm - (rh?.shares ?? 0));
      if (rest > 0) unwind = simulateSell(pmB2, rest, pm.fee);
      rhNote = rh ? `Kalshi alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}`
        : `terugverkopen was goedkoper (${Number.isFinite(ch.unwindLoss) ? `${(ch.unwindLoss * 100).toFixed(1)}¢` : "–"} per aandeel) dan alsnog kopen (${Number.isFinite(ch.hedgeLoss) ? `${(ch.hedgeLoss * 100).toFixed(1)}¢` : "niet mogelijk ≤ $1,01"})`;
    } else {
      const have = (kFill.cost + kFill.fees) / kFill.filled;
      const ch = chooseRehedge(extraK, have, pmA2, pm.fee, pm.minOrder, kB2, k.fee);
      if (ch.h) rh = { platform: "pm", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(pmA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraK - (rh?.shares ?? 0));
      if (rest > 0) kUnwind = simulateSell(kB2, rest, k.fee);
      rhNote = rh ? `Polymarket alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}`
        : `terugverkopen was goedkoper (${Number.isFinite(ch.unwindLoss) ? `${(ch.unwindLoss * 100).toFixed(1)}¢` : "–"} per aandeel) dan alsnog kopen (${Number.isFinite(ch.hedgeLoss) ? `${(ch.hedgeLoss * 100).toFixed(1)}¢` : "niet mogelijk ≤ $1,01"})`;
    }
  }
  const pairs = r4(pairsFirst + (rh?.shares ?? 0));
  const f: Fill = {
    at: iso(), combo: pick.combo, pairs, pairs_first: pairsFirst, rehedge: rh, rehedge_note: rhNote || undefined, pm_side: pmSide, k_side: kSide,
    pm_shares: pmFill.filled, pm_avg: r4(pmFill.avg), pm_cost: r4(pmFill.cost), pm_fees: r5(pmFill.fees), pm_levels: levelsUsed(pmAsks, pmFill.filled, pick.plan.worstA),
    k_shares: kFill.filled, k_avg: r4(kFill.avg), k_cost: r4(kFill.cost), k_fees: r4(kFill.fees), k_levels: levelsUsed(kAsks, kFill.filled, kLim),
    unwind_shares: Math.floor(unwind.sold + 1e-9), unwind_proceeds: r4(unwind.proceeds), unwind_fees: r5(unwind.fees),
    k_unwind_shares: Math.floor(kUnwind.sold + 1e-9), k_unwind_proceeds: r4(kUnwind.proceeds), k_unwind_fees: r4(kUnwind.fees),
    simultaneous: true, pm_delay_ms: pmArr,
    combined: pairsFirst ? r4(pmFill.avg + kFill.avg) : rh ? r4(rh.platform === "k" ? pmFill.avg + rh.avg : kFill.avg + rh.avg) : 0, net_expected: 0,
    limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety },
    book_pm: pmAsks.slice(0, 5), book_k: kAsks.slice(0, 5), k_delay_ms: kArr, gap_zone: pick.gap.zone,
  };
  // verwacht: één kant betaalt $1 per paar
  f.net_expected = r4(f.pairs - fillCost(f));
  const all = [...fills, f];
  const tot = (g: (x: Fill) => number) => r4(all.reduce((s2, x) => s2 + g(x), 0));
  const { data: upd } = await db.from("pm_xc15_rounds").update({
    ...patch, status: "entered", fills: all, pairs: tot((x) => x.pairs), invested: tot((x) => fillCost(x)),
    fees: tot((x) => fillFees(x)), net_expected: tot((x) => x.net_expected), first_entry_at: r.first_entry_at ?? f.at, note: null, updated_at: iso(),
  }).eq("id", r.id).eq("updated_at", r.updated_at).select("*");
  if (!upd?.length) return null; // tegelijk door een ander proces gewijzigd: niets dubbel
  await db.from("pm_xc15_rounds").update({ audit: auditXc(upd[0]) }).eq("id", r.id);
  cash.free -= fillCost(f);
  await agent.log("trade", `${tag} kruis-arbitrage: ${f.pairs} paren ${COMBO_NL[f.combo]} — PM ${(f.pm_avg * 100).toFixed(1)}¢ + Kalshi ${(f.k_avg * 100).toFixed(1)}¢ = ${(f.combined * 100).toFixed(1)}¢, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten${f.unwind_shares ? ` (Kalshi deels gevuld: ${f.unwind_shares} PM-aandelen terugverkocht)` : ""}${f.k_unwind_shares ? ` (Polymarket deels gevuld: ${f.k_unwind_shares} Kalshi-contracten terugverkocht)` : ""}${f.rehedge_note ? ` Tweede poging: ${f.rehedge_note}.` : ""} Beide orders tegelijk verstuurd.`);
  return `${tag} ${f.pairs} paren à ${(f.combined * 100).toFixed(1)}¢`;
}

// ---------------------------------------------------------------- afwikkelen (alle rondes: ook zonder trade, voor de statistiek)

/**
 * Welke rondes nu afronden. Eerst rondes MET trades (die mogen nooit achter de rest blijven hangen), daarna de rest.
 * Rondes zonder trades die nooit af te ronden zijn (markt op een van beide platforms ontbrak, bv. tijdens het wekelijkse
 * onderhoud van Kalshi, of na `giveUpH` uur nog steeds geen uitslag) worden direct gesloten, zodat ze de rij niet blokkeren.
 */
export async function roundsToSettle(db: SupabaseClient, table: string, pmKey: "pm_slug" | "pm_market_id", minAgeMs: number, giveUpH = 6) {
  const now = Date.now(), cutoff = iso(now - minAgeMs), floor = iso(now - 3 * 86400_000);
  const base = () => db.from(table).select("*").in("status", ["entered", "no_trade", "watching"]).is("settled_at", null).lt("end_ts", cutoff).gt("end_ts", floor);
  // deno-lint-ignore no-explicit-any
  const hasFills = (r: any) => r.status === "entered" || (Array.isArray(r.fills) && r.fills.length > 0);
  const { data: idle } = await base().neq("status", "entered").order("end_ts", { ascending: true }).limit(200);
  const dead = (idle ?? []).filter((r) => !hasFills(r) && (!r.k_ticker || !r[pmKey] || Date.parse(r.end_ts) < now - giveUpH * 3600_000));
  if (dead.length) {
    await db.from(table).update({ status: "no_trade", settled_at: iso(), updated_at: iso(), note: "geen trade · uitslag niet nodig (markt ontbrak op een platform of uitslag bleef uit)" })
      .in("id", dead.map((r) => r.id));
  }
  const skip = new Set(dead.map((r) => r.id));
  const { data: withTrades } = await base().eq("status", "entered").order("end_ts", { ascending: true }).limit(20);
  const rest = (idle ?? []).filter((r) => !skip.has(r.id) && !hasFills(r)).slice(0, 20);
  const withFillsIdle = (idle ?? []).filter((r) => !skip.has(r.id) && hasFills(r));
  return [...(withTrades ?? []), ...withFillsIdle, ...rest];
}

async function settleXc(db: SupabaseClient, agent: Agent): Promise<string> {
  const open = await roundsToSettle(db, "pm_xc15_rounds", "pm_market_id", 45_000);
  let n = 0;
  for (const r of open ?? []) {
    try {
      let pmW = r.pm_winner as "up" | "down" | null, kR = r.k_result as "yes" | "no" | null;
      if (!pmW && r.pm_market_id) {
        const [mk] = await gammaGet(`/markets/${r.pm_market_id}`);
        if (mk?.closed) {
          const outs = parseArr(mk.outcomes).map((x) => x.toLowerCase()), prices = parseArr(mk.outcomePrices).map(Number);
          const wi = prices.findIndex((p) => p >= 0.99);
          if (wi >= 0 && ["up", "down"].includes(outs[wi])) pmW = outs[wi] as "up" | "down";
        }
      }
      if (!kR && r.k_ticker) {
        const km = await kalshiMarket(r.k_ticker);
        if (km && ["yes", "no"].includes(km.result)) kR = km.result;
      }
      const patch: S = { pm_winner: pmW, k_result: kR };
      if (pmW && kR) {
        patch.mismatch = (pmW === "up") !== (kR === "yes");
        patch.settled_at = iso();
        if (r.status === "entered" || (r.fills ?? []).length) {
          let pay = 0, pnl = 0;
          for (const f of r.fills ?? []) { const x = fillPnl(f, pmW, kR); pay += x.payout; pnl += x.pnl; }
          Object.assign(patch, { status: "settled", payout: r4(pay), pnl: r4(pnl) });
          if (patch.mismatch) await agent.log(pnl >= 0 ? "trade" : "error", `${XC_NL[r.asset]} ${hhmm(Date.parse(r.start_ts))}: platforms ONEENS (PM ${pmW.toUpperCase()}, Kalshi ${kR.toUpperCase()}) → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
        } else patch.status = "no_trade";
        n++;
      }
      const { data: upd } = await db.from("pm_xc15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id).select("*");
      if (patch.status === "settled" && upd?.[0]) await db.from("pm_xc15_rounds").update({ audit: auditXc(upd[0]) }).eq("id", r.id);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en) vastgelegd.` : "";
}

async function cashFree(db: SupabaseClient, s: S): Promise<{ free: number }> {
  const { data } = await db.from("pm_xc15_rounds").select("status, pnl, invested").gte("start_ts", s.xc15_reset_at ?? "1970-01-01").in("status", ["entered", "settled"]);
  let free = Number(s.xc15_bankroll ?? 1000);
  for (const r of data ?? []) free += r.status === "settled" ? Number(r.pnl ?? 0) : -Number(r.invested ?? 0);
  return { free };
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" }) + " ET";

// ---------------------------------------------------------------- diagnose: bestaan er uur-markten op beide platforms?
export async function probeHourly(): Promise<string> {
  const out: Record<string, unknown> = {};
  const sj = await (await fetch(`${K}/series?category=Crypto`)).json().catch(() => null);
  // deno-lint-ignore no-explicit-any
  const ser = ((sj?.series ?? []) as any[]).map((s) => `${s.ticker}|${s.frequency ?? ""}|${String(s.title ?? "").slice(0, 50)}`);
  out.kalshiSeries = ser.filter((x) => /hour|1H|60|H\||up|down/i.test(x)).slice(0, 80);
  out.kalshiCount = ser.length;
  // Polymarket: uur-markten (slug "bitcoin-up-or-down-<maand>-<dag>-<uur>-et")
  const now = new Date();
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "long", day: "numeric", hour: "numeric", hour12: true }).formatToParts(now).map((x) => [x.type, x.value]));
  const slug = `bitcoin-up-or-down-${String(p.month).toLowerCase()}-${p.day}-${p.hour}${String(p.dayPeriod).toLowerCase()}-et`;
  const ev = (await (await fetch(`https://gamma-api.polymarket.com/events?slug=${slug}`)).json().catch(() => null))?.[0];
  const m = ev?.markets?.[0];
  out.pm = m ? { slug, desc: String(m.description ?? "").slice(0, 500), start: m.eventStartTime ?? m.startDate, end: m.endDate, fee: m.feeSchedule, cfg: m.cryptoMarketConfig ?? null } : { slug, missing: true };
  const ev2 = (await (await fetch(`https://gamma-api.polymarket.com/events?series_slug=btc-up-or-down-hourly&closed=false&limit=3`)).json().catch(() => null));
  // deno-lint-ignore no-explicit-any
  out.pmSeries = Array.isArray(ev2) ? ev2.map((e: any) => e.slug) : null;
  return JSON.stringify(out);
}
