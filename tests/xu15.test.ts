// Strategie 6: Polymarket US ↔ Kalshi 15 min. Uitvoeren: npx tsx tests/xu15.test.ts
import assert from "node:assert/strict";
import { planWithStake, shadowEval, stakeCfg, shadowPnl, usEventSlug, usMarketSlugGuess, usSides, usTheta, xuCfg } from "../supabase/functions/pm-xarb/xu15.ts";
import { auditXc, type Fill, planCombo } from "../supabase/functions/pm-xarb/xc15.ts";
import { bankersCent, type FeeModel, type Level, simulateIOC, simulateSell } from "../supabase/functions/pm-xarb/xmath.ts";

const US: FeeModel = { kind: "pmus", theta: 0.0695 };
const KF: FeeModel = { kind: "kalshi", rate: 0.07, multiplier: 1 };
const L = (...xs: [number, number][]): Level[] => xs.map(([price, size]) => ({ price, size }));
let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

t("Inzet: gewoon $20, bij groot gat (≥5¢ per paar) tot $40", () => {
  const c = xuCfg({ xu15_max_usd_per_round: 20, xu15_big_net_per_pair: 0.05, xu15_big_max_usd_per_round: 40, xu15_max_combined: 0.97, xu15_min_net_per_pair: 0.005, xu15_min_roi: 0.005, xu15_safety_margin: 0.005, xu15_pm_rebate: 0 });
  const usF: FeeModel = { kind: "pmus", theta: c.theta };
  // klein gat: 95¢ → gewone inzet
  const small = planWithStake((b) => planCombo({ pm: L([0.5, 200]), k: L([0.45, 200]), pmFee: usF, kFee: KF }, c, b, 1), c, 0, 100)!;
  assert.equal(small.big, false); assert.ok(small.budget <= 20);
  // groot gat: 62¢ met veel diepte → tot $40
  const big = planWithStake((b) => planCombo({ pm: L([0.3, 200]), k: L([0.32, 200]), pmFee: usF, kFee: KF }, c, b, 1), c, 0, 100)!;
  assert.equal(big.big, true); assert.ok(big.plan.pairs * 0.62 > 20 && big.plan.pairs * 0.62 <= 40, `paren ${big.plan.pairs}`);
  // al $20 besteed in deze ronde: klein gat → niets, groot gat → nog tot $40 totaal
  assert.equal(planWithStake((b) => planCombo({ pm: L([0.5, 200]), k: L([0.45, 200]), pmFee: usF, kFee: KF }, c, b, 1), c, 20, 100), null);
  const more = planWithStake((b) => planCombo({ pm: L([0.3, 200]), k: L([0.32, 200]), pmFee: usF, kFee: KF }, c, b, 1), c, 20, 100)!;
  assert.equal(more.big, true); assert.ok(more.budget <= 20.0001);
  // groot gat maar dun: de diepere niveaus halen de 5¢ niet → gewone inzet
  const thin = planWithStake((b) => planCombo({ pm: L([0.3, 10], [0.5, 200]), k: L([0.32, 10], [0.45, 200]), pmFee: usF, kFee: KF }, c, b, 1), c, 0, 100)!;
  assert.ok(thin.plan.netPerPair > 0);
  // weinig testsaldo: nooit meer dan vrij − $1
  const poor = planWithStake((b) => planCombo({ pm: L([0.3, 200]), k: L([0.32, 200]), pmFee: usF, kFee: KF }, c, b, 1), c, 0, 11)!;
  assert.ok(poor.budget <= 10.0001);
});
t("Schaduwteller: prijs na 1 s nog / deels / weg, en uitkomst", () => {
  const c = xuCfg({ xu15_max_usd_per_round: 20, xu15_max_combined: 0.97, xu15_min_net_per_pair: 0.005, xu15_min_roi: 0.005, xu15_safety_margin: 0.005 });
  const usF: FeeModel = { kind: "pmus", theta: c.theta };
  const plan = planCombo({ pm: L([0.53, 100]), k: L([0.41, 100]), pmFee: usF, kFee: KF }, c, 20, 1);
  assert.ok(plan.pairs > 0);
  // na 1 s nog precies hetzelfde → B = A
  const same = shadowEval(plan, { pmAsks: L([0.53, 100]), pmBids: L([0.52, 100]), kAsks: L([0.41, 100]), kBids: L([0.40, 100]) }, usF, KF, c);
  assert.equal(same.outcome, "vol"); assert.equal(same.b_pairs, same.a_pairs); assert.ok(Math.abs(same.b_cost - same.a_cost) < 0.02);
  // PM US al aangepast (62¢) → alleen Kalshi gekocht, terugverkocht met verlies
  const gone = shadowEval(plan, { pmAsks: L([0.62, 100]), pmBids: L([0.61, 100]), kAsks: L([0.41, 100]), kBids: L([0.39, 100]) }, usF, KF, c);
  assert.equal(gone.outcome, "weg"); assert.equal(gone.b_pairs, 0); assert.ok(gone.b_net < 0 && gone.b_net > -0.1 * gone.a_pairs, `${gone.b_net}`);
  // maar een deel nog te krijgen
  const part = shadowEval(plan, { pmAsks: L([0.53, 5], [0.62, 100]), pmBids: L([0.52, 100]), kAsks: L([0.41, 100]), kBids: L([0.39, 100]) }, usF, KF, c);
  assert.equal(part.outcome, "deels"); assert.equal(part.b_pairs, 5);
  // uitkomst: precies één kant wint → $1 per paar
  const p = shadowPnl({ pm_side: "down", k_side: "yes", a_pairs: same.a_pairs, a_cost: same.a_cost, b_pairs: gone.b_pairs, b_cost: gone.b_cost }, "down", "no");
  assert.ok(Math.abs(p.a_pnl - same.a_net) < 1e-9); assert.ok(Math.abs(p.b_pnl - gone.b_net) < 1e-9);
});
t("Meegroeiende inzet: 20% / 40% van het saldo, zonder plafond", () => {
  const c = xuCfg({ xu15_max_usd_per_round: 20, xu15_big_max_usd_per_round: 40 });
  const a = stakeCfg(c, {}, 296.87);
  assert.equal(a.maxUsd, 59.37); assert.equal(a.bigMaxUsd, 118.74);
  assert.equal(stakeCfg(c, {}, 100).maxUsd, 20); // start: zelfde als vroeger
  assert.equal(stakeCfg(c, {}, 5000).maxUsd, 1000); // geen plafond
  assert.equal(stakeCfg(c, {}, 10).maxUsd, 5); // nooit onder $5
  assert.equal(stakeCfg(c, {}, 80).maxUsd, 16); // krimpt mee bij verlies
  // uit → vaste bedragen
  const off = stakeCfg(c, { xu15_stake_compound: false }, 296.87);
  assert.equal(off.maxUsd, 20); assert.equal(off.bigMaxUsd, 40);
  // ander percentage
  assert.equal(stakeCfg(c, { xu15_stake_pct: 0.3, xu15_big_stake_pct: 0.6 }, 300).maxUsd, 90);
});
t("Slugs: venster 14:30 UTC op 1 dec", () => {
  const s = Date.parse("2026-12-01T14:30:00Z");
  assert.equal(usEventSlug("btc", s), "btc-updown-15m-2026-12-01-1430z");
  assert.equal(usMarketSlugGuess("btc", s), "cpc-btc-updown-15m-2026-12-01-1430z");
  assert.equal(usMarketSlugGuess("eth", s), "cpceth-eth-updown-15m-2026-12-01-1430z");
});
t("Bankiersafronding op centen (half → even)", () => {
  assert.equal(bankersCent(0.125), 0.12);
  assert.equal(bankersCent(0.135), 0.14);
  assert.equal(bankersCent(1.7375), 1.74);
  assert.equal(bankersCent(0.0049), 0);
});
t("Docs-voorbeelden Polymarket US: 100 × $0,50 → $1,74; 100 × $0,10 → $0,63", () => {
  assert.equal(simulateIOC(L([0.5, 100]), 100, 0.5, US).fees, 1.74);
  assert.equal(simulateIOC(L([0.1, 100]), 100, 0.1, US).fees, 0.63);
});
t("Kosten over de hele order, niet per niveau afgerond", () => {
  // 3 niveaus van 10 à 50¢: per niveau 0,17375 → los afgerond 3 × 0,17 = 0,51; over de order 0,52125 → 0,52
  assert.equal(simulateIOC(L([0.5, 10], [0.5, 10], [0.5, 10]), 30, 0.5, US).fees, 0.52);
  assert.equal(simulateSell(L([0.5, 10], [0.5, 10], [0.5, 10]), 30, US).fees, 0.52);
});
t("Boek omzetten: DOWN kopen = 1 − hoogste Up-bieding", () => {
  const md = { state: "MARKET_STATE_OPEN", bids: [{ px: { value: "0.5900" }, qty: "92.57" }, { px: { value: "0.5800" }, qty: "634" }],
    offers: [{ px: { value: "0.6200" }, qty: "1390" }] };
  const s = usSides(md)!;
  assert.deepEqual(s.up.asks, [{ price: 0.62, size: 1390 }]);
  assert.deepEqual(s.down.asks, [{ price: 0.41, size: 92.57 }, { price: 0.42, size: 634 }]);
  assert.deepEqual(s.down.bids, [{ price: 0.38, size: 1390 }]);
  assert.equal(usSides({ ...md, state: "MARKET_STATE_EXPIRED" }), null);
  assert.equal(usSides({ ...md, transactTime: "2026-12-01T14:35:00Z" }, Date.parse("2026-12-01T14:35:10Z"), 4000), null, "boek van 10 s oud wordt geweigerd");
  assert.ok(usSides({ ...md, transactTime: "2026-12-01T14:35:09Z" }, Date.parse("2026-12-01T14:35:10Z"), 4000));
});
t("Plan: DOWN US 45¢ + YES Kalshi 50¢ = 95¢ → winst na kosten", () => {
  const p = planCombo({ pm: L([0.45, 40]), k: L([0.5, 40]), pmFee: US, kFee: KF }, xuCfg({}), 30, 1);
  assert.ok(p.pairs > 0 && p.net > 0, `paren ${p.pairs}, netto ${p.net}`);
});
t("Plan: 49¢ + 50¢ = 99¢ → geen trade (boven 97¢)", () => {
  assert.equal(planCombo({ pm: L([0.49, 40]), k: L([0.5, 40]), pmFee: US, kFee: KF }, xuCfg({}), 30, 1).pairs, 0);
});
t("Korting Polymarket US: 70% tot en met 31 december, daarna vol tarief", () => {
  const s = { xu15_pm_theta: 0.0695, xu15_pm_rebate: 0.7, xu15_pm_rebate_until: "2027-01-01T05:00:00Z" };
  assert.equal(usTheta(s, undefined, Date.parse("2026-12-20T12:00:00Z")), 0.02085);
  assert.equal(usTheta(s, undefined, Date.parse("2027-01-02T00:00:00Z")), 0.0695);
  assert.equal(usTheta({ xu15_pm_theta: 0.0695 }), 0.0695);
  // met korting: 100 × 50¢ → 0,02085 × 25 = 0,52 → $0,52
  assert.equal(simulateIOC(L([0.5, 100]), 100, 0.5, { kind: "pmus", theta: 0.02085 }).fees, 0.52);
});
t("Paar van 97¢ (UP 20¢ + NO 77¢): met korting en minimum 0,5¢ → kopen", () => {
  const cfg = { ...xuCfg({ xu15_pm_rebate: 0.7, xu15_pm_rebate_until: "2099-01-01" }), minNet: 0.005, minRoi: 0.005 };
  const p = planCombo({ pm: L([0.2, 60]), k: L([0.77, 60]), pmFee: { kind: "pmus", theta: cfg.theta }, kFee: KF }, cfg, 20, 1);
  assert.ok(p.pairs > 0, `paren ${p.pairs}`);
  const p0 = planCombo({ pm: L([0.2, 60]), k: L([0.77, 60]), pmFee: US, kFee: KF }, { ...xuCfg({}), minNet: 0.01 }, 20, 1);
  assert.equal(p0.pairs, 0, "zonder korting en met 1¢ minimum: niet kopen");
});
t("Regelcontrole rekent Polymarket US-kosten goed na", () => {
  const f: Fill = {
    at: "", combo: "pm_down_k_yes", pairs: 30, pairs_first: 30, rehedge: null, pm_side: "down", k_side: "yes",
    pm_shares: 30, pm_avg: 0.45, pm_cost: 13.5, pm_fees: 0.52, pm_levels: L([0.45, 30]),
    k_shares: 30, k_avg: 0.5, k_cost: 15, k_fees: 0.53, k_levels: L([0.5, 30]),
    unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0, combined: 0.95, net_expected: 0,
    limits: { max_combined: 0.97, min_net: 0.01, safety: 0.005 }, book_pm: [], book_k: [], k_delay_ms: 0, gap_zone: 0, simultaneous: true, pm_book_age_ms: 800,
  };
  // 0,0695 × 30 × 0,45 × 0,55 = 0,5160… → $0,52
  const a = auditXc({ start_ts: "2026-12-01T14:30:00Z", end_ts: "2026-12-01T14:45:00Z", k_open: "2026-12-01T14:30:00Z", k_close: "2026-12-01T14:45:00Z",
    pm_fee_rate: 0.0695, k_fee_multiplier: 1, fills: [f] }, "us");
  const bad = a.filter((x) => !x.ok);
  assert.equal(bad.length, 0, bad.map((x) => `${x.rule}: ${x.detail}`).join("; "));
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
