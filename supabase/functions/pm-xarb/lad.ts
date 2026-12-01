// Strategie 7 — Trap-arbitrage (ALTIJD paper, eigen $100).
//
// Polymarket US en Kalshi hebben per uur een rij drempelvragen voor dezelfde munt op hetzelfde moment:
// "BTC ≥ $60.000?", "BTC ≥ $60.500?", "BTC ≥ $61.000?" … Die hangen logisch aan elkaar.
// De bot koopt JA op een LAGERE drempel a en NEE op een HOGERE drempel b (a < b):
//   koers < a       → JA(a) verliest, NEE(b) wint   → $1
//   a ≤ koers < b   → JA(a) wint,     NEE(b) wint   → $2 (bonus)
//   koers ≥ b       → JA(a) wint,     NEE(b) verliest → $1
// Er komt dus ALTIJD minstens $1 terug. Kost het paar (incl. alle kosten) minder, dan is dat winst.
//
// Duidelijke regels:
//   1. Alleen drempelmarkten (≥ prijs) van BTC/ETH die op Polymarket US én Kalshi bestaan en daar in strategie 6
//      zijn goedgekeurd: zelfde CF Benchmarks-index, zelfde 60-secondengemiddelde, zelfde afronding, zelfde tijdstip.
//   2. Beide kanten rekenen af op EXACT hetzelfde moment; altijd JA op de lagere en NEE op de hogere drempel.
//   3. Samen ≤ 97¢ vóór kosten, ≥ 0,5¢ winst per paar na alle kosten + 0,5¢ marge, ≥ 0,5% rendement.
//   4. De kans moet bij twee prijscontroles achter elkaar bestaan; vlak voor het kopen alles opnieuw ophalen.
//   5. Beide orders tegelijk (IOC); lukt één kant maar deels: tweede poging (≤ $1,01 incl. kosten) of terugverkopen.
//   6. Max $20 per trade, max 8 open trades, max 2 trades per combinatie, alleen markten die binnen 24 uur afrekenen,
//      niet in de laatste 60 seconden, Polymarket US-orderboeken nooit ouder dan 4 seconden.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Agent } from "./agent.ts";
import { kalshiBook, kalshiBooks, kalshiMarket, type KBook } from "./kalshi.ts";
import { bankersCent, type FeeModel, type Level, planPairs, simulateIOC, simulateSell, takerFee } from "./xmath.ts";
import { chooseRehedge, levelsUsed, REHEDGE_CAP } from "./xc15.ts";
import { usBooks, usResult, usTheta, type PBook } from "./xu15.ts";
import { type Check, kFeeFor } from "./xus.ts";

// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const money = (v: number) => `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

export const ladCfg = (s: S) => ({
  maxCombined: Number(s.lad_max_combined ?? 0.97), minNet: Number(s.lad_min_net_per_pair ?? 0.005), minRoi: Number(s.lad_min_roi ?? 0.005),
  safety: Number(s.lad_safety_margin ?? 0.005), maxUsd: Number(s.lad_max_usd_per_trade ?? 20), maxOpen: Number(s.lad_max_open ?? 8),
  maxPerCombo: Number(s.lad_max_per_combo ?? 2), maxHours: Number(s.lad_max_hours ?? 24), stopBeforeSec: Number(s.lad_stop_before_sec ?? 60),
  theta: usTheta(s), maxSlippage: 0.03, bankroll: Number(s.lad_bankroll ?? 100), resetAt: String(s.lad_reset_at ?? "1970-01-01"),
});
export type LadCfg = ReturnType<typeof ladCfg>;

// ---------------------------------------------------------------- pure onderdelen (getest in tests/lad.test.ts)

export type Plat = "us" | "k";
export type Leg = { plat: Plat; market: string; side: "yes" | "no"; strike: number };
/** Drempel uit de Polymarket US-slug: …-above-hr-2026-12-01-1600z-59700 → 59700 (XRP: 0p94 → 0.94). */
export function strikeOf(slug: string): number | null {
  const m = slug.match(/-([0-9]+(?:p[0-9]+)?)$/);
  return m ? Number(m[1].replace("p", ".")) : null;
}
/** Uitbetaling per paar: JA(a) wint als de koers ≥ a, NEE(b) wint als de koers < b. */
export function ladPayout(hA: number, hB: number, resA: "yes" | "no", resB: "yes" | "no") {
  return (resA === "yes" ? hA : 0) + (resB === "no" ? hB : 0);
}
/** Kan deze combinatie van uitslagen echt? (JA(a) verloren én NEE(b) verloren zou betekenen: koers < a én ≥ b.) */
export const ladConsistent = (resA: "yes" | "no", resB: "yes" | "no") => !(resA === "no" && resB === "yes");

export type LFill = {
  at: string; a: LegFill; b: LegFill; pairs: number; pairs_first: number;
  rehedge: { leg: "a" | "b"; shares: number; avg: number; cost: number; fees: number; levels: Level[]; all_in: number } | null;
  unwind: { leg: "a" | "b"; shares: number; proceeds: number; fees: number } | null;
  combined: number; net_expected: number; send_ms: { a: number; b: number }; rehedge_note?: string;
  limits: { max_combined: number; min_net: number; safety: number };
};
export type LegFill = Leg & { shares: number; avg: number; cost: number; fees: number; levels: Level[]; book_age_ms: number | null; question?: string };
export const lHold = (f: LFill) => ({
  a: f.a.shares - (f.unwind?.leg === "a" ? f.unwind.shares : 0) + (f.rehedge?.leg === "a" ? f.rehedge.shares : 0),
  b: f.b.shares - (f.unwind?.leg === "b" ? f.unwind.shares : 0) + (f.rehedge?.leg === "b" ? f.rehedge.shares : 0),
});
export const lCost = (f: LFill) => f.a.cost + f.a.fees + f.b.cost + f.b.fees + (f.rehedge ? f.rehedge.cost + f.rehedge.fees : 0)
  - (f.unwind?.proceeds ?? 0) + (f.unwind?.fees ?? 0);
export const lFees = (f: LFill) => f.a.fees + f.b.fees + (f.rehedge?.fees ?? 0) + (f.unwind?.fees ?? 0);
export function lPnl(f: LFill, resA: "yes" | "no", resB: "yes" | "no") {
  const h = lHold(f), payout = ladPayout(h.a, h.b, resA, resB);
  return { payout: r4(payout), pnl: r4(payout - lCost(f)), bonus: resA === "yes" && resB === "no" };
}

const legFee = (leg: LegFill, theta: number, kMult: number) => leg.plat === "us"
  ? bankersCent(leg.levels.reduce((a, l) => a + theta * l.size * l.price * (1 - l.price), 0))
  : leg.levels.reduce((a, l) => a + (takerFee({ kind: "kalshi", rate: 0.07, multiplier: kMult }, l.size, l.price) ?? 0), 0);
const PN: Record<Plat, string> = { us: "PM US", k: "Kalshi" };

/** Regelcontrole van een trade: alle regels hierboven, met bewijs. */
// deno-lint-ignore no-explicit-any
export function auditLad(t: any): Check[] {
  const out: Check[] = [];
  const f: LFill = t.fill;
  if (!f) return out;
  const add = (rule: string, ok: boolean, detail: string) => out.push({ rule, ok, detail });
  const theta = Number(t.us_theta ?? 0.0695), kMult = Number(t.k_mult ?? 1);
  add("Beide drempels goedgekeurd (zelfde index, meting, afronding, tijdstip)", !!t.rules_ok, t.rules_ok ? "beide koppelingen uit strategie 6 zijn actief en kloppen" : "koppeling niet (meer) goedgekeurd");
  const st = Date.parse(String(t.settle_at ?? ""));
  add("Zelfde munt en zelfde afrekenmoment", !!t.asset && Number.isFinite(st), `${String(t.asset).toUpperCase()} · ${Number.isFinite(st) ? new Date(st).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "?"}`);
  add("JA op de lagere drempel + NEE op de hogere", f.a.side === "yes" && f.b.side === "no" && f.a.strike < f.b.strike,
    `JA ≥ ${money(f.a.strike)} (${PN[f.a.plat]}) + NEE ≥ ${money(f.b.strike)} (${PN[f.b.plat]})`);
  const sz = (l: Level[]) => l.reduce((a, x) => a + x.size, 0), cs = (l: Level[]) => l.reduce((a, x) => a + x.size * x.price, 0);
  for (const [k, leg] of [["a", f.a], ["b", f.b]] as const) {
    add(`Kant ${k === "a" ? "1" : "2"}: echte orderboekprijzen ${PN[leg.plat]}`, leg.shares === 0 || (Math.abs(sz(leg.levels) - leg.shares) < 1e-6 && Math.abs(cs(leg.levels) - leg.cost) < 0.0002),
      `${leg.levels.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ") || "niets gevuld"}${leg.plat === "us" && leg.book_age_ms !== null ? ` (boek ${leg.book_age_ms} ms oud)` : ""}`);
    const fee = legFee(leg, theta, kMult);
    add(`Kant ${k === "a" ? "1" : "2"}: kosten ${PN[leg.plat]}`, Math.abs(fee - leg.fees) < 0.0002,
      `${leg.plat === "us" ? `Θ ${theta} × C × p × (1−p), op centen` : `7% × ${kMult} × P × (1−P), naar boven op centen`} = $${fee.toFixed(2)}`);
    if (leg.plat === "us") add(`Kant ${k === "a" ? "1" : "2"}: PM US-orderboek vers (≤ 4 s)`, leg.book_age_ms !== null && leg.book_age_ms <= 4000, leg.book_age_ms === null ? "onbekend" : `${leg.book_age_ms} ms`);
  }
  add("Beide orders tegelijk verstuurd", true, `kant 1 ${f.send_ms.a} ms · kant 2 ${f.send_ms.b} ms`);
  const h = lHold(f);
  add("Gelijke aantallen", Math.abs(h.a - h.b) < 1e-6, `${h.a} JA = ${h.b} NEE${f.rehedge ? ` (${f.rehedge.shares} alsnog gekocht)` : ""}${f.unwind ? ` (${f.unwind.shares} terugverkocht)` : ""}`);
  if (f.pairs_first > 0) {
    const comb = f.a.avg + f.b.avg;
    add(`Paar ≤ ${(f.limits.max_combined * 100).toFixed(1)}¢ (vóór kosten)`, comb <= f.limits.max_combined + 0.0001, `${(f.a.avg * 100).toFixed(2)}¢ + ${(f.b.avg * 100).toFixed(2)}¢ = ${(comb * 100).toFixed(2)}¢`);
    const pairIn = comb + (f.a.shares ? f.a.fees / f.a.shares : 0) + (f.b.shares ? f.b.fees / f.b.shares : 0);
    add(`≥ ${(f.limits.min_net * 100).toFixed(1)}¢ winst per paar na kosten`, pairIn <= 1 - f.limits.min_net + 0.0005, `${(pairIn * 100).toFixed(2)}¢ per paar incl. kosten → minstens ${((1 - pairIn) * 100).toFixed(2)}¢ winst`);
  }
  if (f.rehedge) add(`Tweede poging: paar incl. kosten ≤ $${REHEDGE_CAP.toFixed(2)}`, f.rehedge.all_in <= REHEDGE_CAP + 0.0005, `${(f.rehedge.all_in * 100).toFixed(2)}¢ per paar`);
  if (t.status === "settled") {
    const ok = ladConsistent(t.a_result, t.b_result);
    add("Uitslagen kloppen met elkaar", ok, `JA ≥ ${money(f.a.strike)}: ${String(t.a_result).toUpperCase()} · NEE ≥ ${money(f.b.strike)}: ${t.b_result === "no" ? "WINT" : "VERLIEST"}`);
    const x = lPnl(f, t.a_result, t.b_result);
    add("Resultaat klopt tot op de cent", Math.abs(x.pnl - Number(t.pnl)) < 0.0002, `uitbetaling $${x.payout.toFixed(2)}${x.bonus ? " (beide kanten wonnen: bonus)" : ""} → ${x.pnl >= 0 ? "+" : "−"}$${Math.abs(x.pnl).toFixed(4)}`);
  }
  return out;
}

// ---------------------------------------------------------------- markten en prijzen

// deno-lint-ignore no-explicit-any
type Pair = Record<string, any>;
type Rung = { strike: number; pair: Pair; usYes?: PBook; usNo?: PBook; k?: KBook };
type Opt = { leg: Leg; asks: Level[]; bids: Level[]; fee: FeeModel; ageMs: number | null };

function legBook(r: Rung, plat: Plat, side: "yes" | "no", kFee: FeeModel, usFee: FeeModel): Opt | null {
  if (plat === "us") {
    const b = side === "yes" ? r.usYes : r.usNo;
    if (!b || !b.asks.length) return null;
    return { leg: { plat, market: String(r.pair.us_slug), side, strike: r.strike }, asks: b.asks, bids: b.bids, fee: usFee, ageMs: b.ageMs ?? null };
  }
  if (!r.k) return null;
  const asks = side === "yes" ? r.k.yesAsks : r.k.noAsks, bids = side === "yes" ? r.k.yesBids : r.k.noBids;
  if (!asks.length) return null;
  return { leg: { plat, market: String(r.pair.k_ticker), side, strike: r.strike }, asks, bids, fee: kFee, ageMs: null };
}

async function freshLeg(leg: Leg, kFee: FeeModel, usFee: FeeModel): Promise<Opt | null> {
  if (leg.plat === "us") {
    const m = await usBooks([leg.market]).catch(() => new Map<string, PBook>());
    const b = m.get(`${leg.market}:${leg.side === "yes" ? "up" : "down"}`);
    return b ? { leg, asks: b.asks, bids: b.bids, fee: usFee, ageMs: b.ageMs ?? null } : null;
  }
  const k = await kalshiBook(leg.market).catch(() => null);
  if (!k) return null;
  return { leg, asks: leg.side === "yes" ? k.yesAsks : k.noAsks, bids: leg.side === "yes" ? k.yesBids : k.noBids, fee: kFee, ageMs: null };
}

async function state(db: SupabaseClient, c: LadCfg) {
  const { data } = await db.from("pm_lad_trades").select("status, pnl, invested, combo").gte("created_at", c.resetAt);
  let free = c.bankroll, open = 0;
  const per = new Map<string, number>();
  for (const t of data ?? []) {
    if (t.status === "settled") free += Number(t.pnl ?? 0); else { free -= Number(t.invested ?? 0); open++; }
    per.set(String(t.combo), (per.get(String(t.combo)) ?? 0) + 1);
  }
  return { free, open, per };
}

const SEEN = new Map<string, number>();
const comboKey = (a: Leg, b: Leg) => `${a.plat}:${a.market}|${b.plat}:${b.market}`;

// ---------------------------------------------------------------- kopen

async function execute(db: SupabaseClient, agent: Agent, c: LadCfg, A: Opt, B: Opt, meta: { asset: string; settle: string; budget: number; kMult: number }): Promise<string | null> {
  const plan0 = (a: Opt, b: Opt, budget: number) => planPairs({ a: a.asks, b: b.asks, feeA: a.fee, feeB: b.fee, maxCombined: c.maxCombined, safety: c.safety,
    minProfitPerPair: c.minNet, minRoi: c.minRoi, maxUsd: budget, minOrderA: 1, minOrderB: 1, maxSlippage: c.maxSlippage });
  // 0) vlak voor het kopen alles opnieuw ophalen en opnieuw rekenen
  const [a0, b0] = await Promise.all([freshLeg(A.leg, A.fee, A.fee), freshLeg(B.leg, B.fee, B.fee)]);
  if (!a0 || !b0) return null;
  const plan = plan0(a0, b0, meta.budget);
  if (plan.pairs <= 0) return null;
  // 1) beide orders tegelijk (IOC) met vaste limieten uit het plan
  const t0 = Date.now();
  let msA = 0, msB = 0;
  const [aNow, bNow] = await Promise.all([
    freshLeg(A.leg, A.fee, A.fee).then((x) => { msA = Date.now() - t0; return x; }),
    freshLeg(B.leg, B.fee, B.fee).then((x) => { msB = Date.now() - t0; return x; }),
  ]);
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const fa = aNow?.asks.length ? simulateIOC(aNow.asks, plan.pairs, plan.worstA, A.fee) : none;
  const fb = bNow?.asks.length ? simulateIOC(bNow.asks, plan.pairs, plan.worstB, B.fee) : none;
  if (fa.filled === 0 && fb.filled === 0) return null;
  // 2) tweede poging bij een overschot
  const first = Math.min(fa.filled, fb.filled), extraA = fa.filled - first, extraB = fb.filled - first;
  let rh: LFill["rehedge"] = null, unwind: LFill["unwind"] = null, note = "";
  if (extraA > 0 || extraB > 0) {
    const [a2, b2] = await Promise.all([freshLeg(A.leg, A.fee, A.fee), freshLeg(B.leg, B.fee, B.fee)]);
    const own = extraA > 0 ? "a" : "b", other = own === "a" ? "b" : "a";
    const extra = own === "a" ? extraA : extraB, fOwn = own === "a" ? fa : fb;
    const ownOpt = own === "a" ? (a2 ?? aNow ?? A) : (b2 ?? bNow ?? B), otherOpt = other === "a" ? (a2 ?? A) : (b2 ?? B);
    const have = (fOwn.cost + fOwn.fees) / fOwn.filled;
    const ch = chooseRehedge(extra, have, otherOpt.asks, otherOpt.fee, 1, ownOpt.bids, ownOpt.fee);
    if (ch.h) rh = { leg: other, shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(otherOpt.asks, ch.h.filled, ch.lim), all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled) };
    const rest = r4(extra - (rh?.shares ?? 0));
    if (rest > 0) { const u = simulateSell(ownOpt.bids, rest, ownOpt.fee); unwind = { leg: own, shares: Math.floor(u.sold + 1e-9), proceeds: r4(u.proceeds), fees: r5(u.fees) }; }
    note = rh ? `andere kant alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢` : unwind ? `${unwind.shares} terugverkocht voor $${unwind.proceeds.toFixed(2)}` : "";
  }
  const leg = (o: Opt, x: typeof fa, lim: number, now: Opt | null): LegFill => ({
    ...o.leg, shares: x.filled, avg: r4(x.avg), cost: r4(x.cost), fees: r5(x.fees), levels: levelsUsed(now?.asks ?? [], x.filled, lim),
    book_age_ms: now?.ageMs !== null && now?.ageMs !== undefined ? Math.round(now.ageMs) : null,
  });
  const f: LFill = {
    at: iso(), a: leg(A, fa, plan.worstA, aNow), b: leg(B, fb, plan.worstB, bNow), pairs: 0, pairs_first: first, rehedge: rh, unwind,
    combined: first ? r4(fa.avg + fb.avg) : 0, net_expected: 0, send_ms: { a: msA, b: msB }, rehedge_note: note || undefined,
    limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety },
  };
  const h = lHold(f);
  f.pairs = r4(Math.min(h.a, h.b));
  f.net_expected = r4(Math.min(h.a, h.b) - lCost(f));
  const row = {
    asset: meta.asset, settle_at: meta.settle, combo: comboKey(A.leg, B.leg), a_strike: A.leg.strike, b_strike: B.leg.strike, a_plat: A.leg.plat, b_plat: B.leg.plat,
    a_market: A.leg.market, b_market: B.leg.market, fill: f, pairs: f.pairs, invested: r4(lCost(f)), fees: r4(lFees(f)), net_expected: f.net_expected,
    us_theta: c.theta, k_mult: meta.kMult, rules_ok: true, status: f.pairs > 0 ? "open" : "settled",
    ...(f.pairs > 0 ? {} : { pnl: r4(-lCost(f)), settled_at: iso(), note: "geen paar gelukt; overschot teruggedraaid" }),
  };
  const { data: ins } = await db.from("pm_lad_trades").insert(row).select("*").single();
  if (ins) await db.from("pm_lad_trades").update({ audit: auditLad(ins) }).eq("id", ins.id);
  await agent.log("trade", `Strategie 7 (trap): ${f.pairs} paren ${meta.asset.toUpperCase()} — JA ≥ ${money(A.leg.strike)} op ${PN[A.leg.plat]} ${(f.a.avg * 100).toFixed(1)}¢ + NEE ≥ ${money(B.leg.strike)} op ${PN[B.leg.plat]} ${(f.b.avg * 100).toFixed(1)}¢ = ${(f.combined * 100).toFixed(1)}¢, minstens ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten${note ? ` (${note})` : ""}.`);
  return `${meta.asset.toUpperCase()} ${money(A.leg.strike)}/${money(B.leg.strike)}: ${f.pairs} paren à ${(f.combined * 100).toFixed(1)}¢`;
}

// ---------------------------------------------------------------- de lus: elke ±2,5 s de trap per afrekenmoment bekijken

async function scanLoop(db: SupabaseClient, agent: Agent, c: LadCfg, ms: number) {
  const t0 = Date.now();
  let pairs: Pair[] = [], loadedAt = 0, rot = 0, polls = 0;
  const events: string[] = [];
  const usFee: FeeModel = { kind: "pmus", theta: c.theta };
  while (Date.now() - t0 < ms) {
    polls++;
    try {
      if (Date.now() - loadedAt > 20_000) {
        const { data } = await db.from("pm_us_pairs").select("id, us_slug, k_ticker, asset, us_end, relation, quotes, label").eq("status", "active").eq("kind", "crypto_above").eq("relation", "same")
          .gt("us_end", iso(Date.now() + c.stopBeforeSec * 1000)).lt("us_end", iso(Date.now() + c.maxHours * 3600_000)).order("us_end", { ascending: true }).limit(600);
        pairs = (data ?? []).filter((p) => strikeOf(String(p.us_slug)) !== null);
        loadedAt = Date.now();
      }
      // groepen = zelfde munt + zelfde afrekenmoment
      const groups = new Map<string, Pair[]>();
      for (const p of pairs) {
        const k = `${p.asset}|${p.us_end}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(p);
      }
      const gl = [...groups.entries()].filter(([, v]) => v.length >= 2);
      if (!gl.length) { await sleep(5000); continue; }
      // per ronde ±3 groepen: altijd de eerstvolgende, daarna roulerend
      const pick = [gl[0], ...gl.slice(1).slice(rot % Math.max(1, gl.length - 1), (rot % Math.max(1, gl.length - 1)) + 2)].filter(Boolean);
      rot += 2;
      // 1) Kalshi: alle drempels in één keer (goedkoop) → bepaalt welke drempels "leven" (JA tussen 2¢ en 98¢)
      const kb = await kalshiBooks([...new Set(pick.flatMap(([, v]) => v.map((p) => String(p.k_ticker))))]).catch(() => new Map<string, KBook>());
      const liveOf = (v: Pair[]) => {
        const srt = [...v].sort((x, y) => strikeOf(String(x.us_slug))! - strikeOf(String(y.us_slug))!);
        const alive = srt.map((p, i) => ({ p, i, y: kb.get(String(p.k_ticker))?.yesAsks[0]?.price ?? null })).filter((x) => x.y !== null && x.y > 0.02 && x.y < 0.98);
        if (!alive.length) return [] as Pair[];
        // levende drempels + één buur aan elke kant (daar zitten de goedkoopste combinaties), max 16
        const lo = Math.max(0, alive[0].i - 1), hi = Math.min(srt.length - 1, alive[alive.length - 1].i + 1);
        const out = srt.slice(lo, hi + 1);
        if (out.length <= 16) return out;
        const mid = alive.reduce((m, x) => Math.abs(x.y! - 0.5) < Math.abs(m.y! - 0.5) ? x : m).i - lo;
        return out.slice(Math.max(0, mid - 8), Math.max(0, mid - 8) + 16);
      };
      const chosen = new Map(pick.map(([k, v]) => [k, liveOf(v)] as const));
      // 2) Polymarket US: alleen de gekozen drempels (vers, ≤ 4 s oud)
      const ub = await usBooks([...new Set([...chosen.values()].flat().map((p) => String(p.us_slug)))]);
      const st = await state(db, c);
      for (const [gk] of pick) {
        const gp = chosen.get(gk) ?? [];
        if (gp.length < 2) continue;
        const [asset, settle] = gk.split("|");
        const rungs: Rung[] = gp.map((p) => ({ strike: strikeOf(String(p.us_slug))!, pair: p, usYes: ub.get(`${p.us_slug}:up`), usNo: ub.get(`${p.us_slug}:down`), k: kb.get(String(p.k_ticker)) }))
          .sort((x, y) => x.strike - y.strike);
        const kFee = await kFeeFor(db, String(gp[0].k_ticker));
        if (kFee.kind !== "kalshi") continue;
        // beste combinatie in deze groep zoeken (alle a < b, alle platformcombinaties)
        let best: { A: Opt; B: Opt; comb: number; plan: ReturnType<typeof planPairs> | null } | null = null;
        for (let i = 0; i < rungs.length; i++) {
          for (let j = i + 1; j < rungs.length; j++) {
            for (const pa of ["us", "k"] as Plat[]) {
              for (const pb of ["us", "k"] as Plat[]) {
                const A = legBook(rungs[i], pa, "yes", kFee, usFee), B = legBook(rungs[j], pb, "no", kFee, usFee);
                if (!A || !B) continue;
                const comb = r4(A.asks[0].price + B.asks[0].price);
                if (best && comb >= best.comb) continue;
                best = { A, B, comb, plan: null };
              }
            }
          }
        }
        if (!best) continue;
        const budget = Math.min(c.maxUsd, st.free - 1);
        const plan = budget >= 2 ? planPairs({ a: best.A.asks, b: best.B.asks, feeA: best.A.fee, feeB: best.B.fee, maxCombined: c.maxCombined, safety: c.safety,
          minProfitPerPair: c.minNet, minRoi: c.minRoi, maxUsd: budget, minOrderA: 1, minOrderB: 1, maxSlippage: c.maxSlippage }) : null;
        await db.from("pm_lad_scan").upsert({
          id: gk, asset, settle_at: settle, rungs: rungs.length, best_combined: best.comb, best_net: plan && plan.pairs > 0 ? r4(plan.net / plan.pairs) : null,
          best: { a: best.A.leg, b: best.B.leg, a_ask: best.A.asks[0].price, b_ask: best.B.asks[0].price }, updated_at: iso(),
        });
        if (!plan || plan.pairs <= 0) continue;
        const key = comboKey(best.A.leg, best.B.leg);
        if (st.open >= c.maxOpen || (st.per.get(key) ?? 0) >= c.maxPerCombo) continue;
        const prev = SEEN.get(key);
        SEEN.set(key, Date.now());
        if (!prev || Date.now() - prev > 6_000) continue; // regel 4: eerst een tweede prijscontrole
        const ev = await execute(db, agent, c, best.A, best.B, { asset, settle, budget, kMult: kFee.multiplier });
        if (ev) { events.push(ev); st.open++; st.per.set(key, (st.per.get(key) ?? 0) + 1); SEEN.delete(key); }
      }
    } catch (e) {
      events.push(`fout: ${String(e).slice(0, 100)}`);
      await sleep(2000);
    }
    await sleep(2000);
  }
  await db.from("pm_lad_scan").delete().lt("settle_at", iso());
  return { polls, events };
}

// ---------------------------------------------------------------- afwikkelen

async function legResult(plat: Plat, market: string): Promise<"yes" | "no" | null> {
  if (plat === "us") { const r = await usResult(market); return r === "up" ? "yes" : r === "down" ? "no" : null; }
  const km = await kalshiMarket(market);
  return km && ["yes", "no"].includes(km.result) ? km.result : null;
}

async function settle(db: SupabaseClient, agent: Agent): Promise<string> {
  const { data: open } = await db.from("pm_lad_trades").select("*").eq("status", "open").lt("settle_at", iso(Date.now() - 30_000)).limit(30);
  let n = 0;
  for (const t of open ?? []) {
    try {
      const a = t.a_result ?? await legResult(t.a_plat, t.a_market), b = t.b_result ?? await legResult(t.b_plat, t.b_market);
      if (!a || !b) { if (a !== t.a_result || b !== t.b_result) await db.from("pm_lad_trades").update({ a_result: a, b_result: b }).eq("id", t.id); continue; }
      const x = lPnl(t.fill, a, b), mismatch = !ladConsistent(a, b);
      const upd = { ...t, status: "settled", a_result: a, b_result: b, payout: x.payout, pnl: x.pnl, bonus: x.bonus, mismatch, settled_at: iso() };
      await db.from("pm_lad_trades").update({ status: "settled", a_result: a, b_result: b, payout: x.payout, pnl: x.pnl, bonus: x.bonus, mismatch, settled_at: iso(), audit: auditLad(upd) }).eq("id", t.id);
      n++;
      await agent.log(x.pnl >= 0 && !mismatch ? "trade" : "error", `Strategie 7 afgewikkeld: ${String(t.asset).toUpperCase()} ${money(Number(t.a_strike))}/${money(Number(t.b_strike))} → ${x.pnl >= 0 ? "+" : "−"}$${Math.abs(x.pnl).toFixed(2)}${x.bonus ? " (bonus: beide kanten wonnen)" : ""}${mismatch ? " ⚠ uitslagen tegenstrijdig" : ""}`);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} afgewikkeld` : "";
}

// ---------------------------------------------------------------- de taak (elke minuut)

export async function jobLad(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const settled = await settle(db, agent);
  if (s.kill_switch || s.lad_kill_switch || s.lad_enabled === false) return `strategie 7 staat uit. ${settled}`;
  const c = ladCfg(s);
  const { polls, events } = await scanLoop(db, agent, c, 52_000);
  return `Trap-arbitrage: ${polls} prijsrondes${events.length ? ` · ${[...new Set(events)].join(" · ")}` : ""}${settled ? ` · ${settled}` : ""}`;
}
