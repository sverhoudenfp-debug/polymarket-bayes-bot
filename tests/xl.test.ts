// Strategie 9 (test): Polymarket ↔ Limitless 15 + 5 min. Uitvoeren: npx tsx tests/xl.test.ts
import assert from "node:assert/strict";
import { llFee, llSlug, llToBook, parseLlMarket, pmSlugTf } from "../supabase/functions/pm-xarb/limitless.ts";
import { auditXl, parsePmMarket, pmWinnerOf, xlCfg } from "../supabase/functions/pm-xarb/xl.ts";
import { xuCfg } from "../supabase/functions/pm-xarb/xu15.ts";
import { type Fill, fillCost, fillPnl, kalshiLimit, planCombo } from "../supabase/functions/pm-xarb/xc15.ts";
import { type Level, simulateIOC, takerFee } from "../supabase/functions/pm-xarb/xmath.ts";

const L = (...xs: [number, number][]): Level[] => xs.map(([price, size]) => ({ price, size }));
let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

t("Namen van de rondes op beide platforms (start in seconden)", () => {
  const start = Date.parse("2026-12-07T17:30:00Z");
  assert.equal(llSlug("btc", start, 15), "btc-up-or-down-15-min-1796664600");
  assert.equal(llSlug("eth", start, 5), "eth-up-or-down-5-min-1796664600");
  assert.equal(pmSlugTf("btc", start, 15), "btc-updown-15m-1796664600");
  assert.equal(pmSlugTf("btc", Date.parse("2026-12-07T17:25:00Z"), 5), "btc-updown-5m-1796664300");
});

t("Limitless-markt: koppeling, wachttijd, startprijs en uitslag (0 = Up, 1 = Down)", () => {
  const m = parseLlMarket({ id: 487646, slug: "btc-up-or-down-15-min-1796664600", status: "FUNDED", expirationTimestamp: 1796665500000, startAt: "2026-12-07T17:30:00.000Z",
    winningOutcomeIndex: null, metadata: { fee: true, externalSlug: "btc-updown-15m-1796664600", openPrice: "47236.283820339000000000", takerDelayMs: 500 }, settings: { takerDelayMs: 500, minSize: "50000000" } })!;
  assert.equal(m.external, "btc-updown-15m-1796664600");
  assert.equal(m.delayMs, 500);
  assert.equal(m.close, "2026-12-07T17:45:00.000Z");
  assert.ok(Math.abs(m.openPrice! - 47236.28382) < 1e-4);
  assert.equal(m.result, null);
  assert.equal(parseLlMarket({ slug: "x", status: "RESOLVED", winningOutcomeIndex: 1, metadata: {}, settings: { takerDelayMs: 250 } })!.result, "no");
  assert.equal(parseLlMarket({ slug: "x", status: "RESOLVED", winningOutcomeIndex: 0, metadata: {} })!.result, "yes");
  // gesplitst / nog niet afgerond → geen uitslag
  assert.equal(parseLlMarket({ slug: "x", status: "RESOLVED", winningOutcomeIndex: null, metadata: {} })!.result, null);
});

t("Limitless-orderboek: aantallen ÷ 1e6, DOWN kopen = Up-bod raken tegen 1 − bod", () => {
  const b = llToBook({ bids: [{ price: 0.35, size: 4000000 }, { price: 0.351, size: 200000000 }], asks: [{ price: 0.416, size: 13090000 }, { price: 0.415, size: 5000000 }] });
  assert.deepEqual(b.yesAsks, L([0.415, 5], [0.416, 13.09]));
  assert.deepEqual(b.yesBids, L([0.351, 200], [0.35, 4]));
  assert.deepEqual(b.noAsks, L([0.649, 200], [0.65, 4]));
  assert.deepEqual(b.noBids, L([0.585, 5], [0.584, 13.09]));
});

t("Polymarket-markt: Up/Down-tokens en kosten uit de markt zelf", () => {
  const m = parsePmMarket({ id: "7638894", outcomes: '["Up", "Down"]', clobTokenIds: '["111", "222"]', feesEnabled: true, feeSchedule: { exponent: 1, rate: 0.05, takerOnly: true }, orderMinSize: 5, closed: false }, "btc-updown-15m-1796664600")!;
  assert.equal(m.up, "111"); assert.equal(m.down, "222"); assert.equal(m.rate, 0.05); assert.equal(m.minOrder, 5);
  assert.deepEqual(m.fee, { kind: "polymarket", rate: 0.05, exponent: 1 });
  assert.equal(pmWinnerOf({ closed: true, outcomes: '["Up","Down"]', outcomePrices: '["0","1"]' }), "down");
  assert.equal(pmWinnerOf({ closed: false, outcomes: '["Up","Down"]', outcomePrices: '["1","0"]' }), null);
});

t("Kosten Limitless: 5% × C × p × (1 − p) (voorbeeld uit de docs: 100 × 40¢ → $1,20)", () => {
  assert.equal(takerFee(llFee(0.05), 100, 0.4), 1.2);
});

t("Regels exact die van strategie 6; 5 min stopt 1 min voor het einde", () => {
  const s = { xu15_max_combined: 0.97, xu15_min_net_per_pair: 0.005 };
  const c15 = xlCfg(s, 15, 100), c5 = xlCfg(s, 5, 100), six = xuCfg(s);
  assert.equal(c15.maxCombined, six.maxCombined); assert.equal(c15.minNet, six.minNet); assert.equal(c15.safety, six.safety);
  assert.equal(c15.stopBefore, six.stopBefore); assert.equal(c15.maxFills, six.maxFills);
  assert.equal(c15.maxUsd, 20); assert.equal(c15.bigMaxUsd, 40); // 20% / 40% van $100
  assert.equal(c5.stopBefore, 60_000); assert.equal(c5.entryAfter, 10_000);
});

t("Limietprijs voor Limitless rekent met het Limitless-tarief", () => {
  const c = xlCfg({}, 15, 100);
  const k = kalshiLimit(0.45, 0.05 * 0.45 * 0.55, 0.52, c, 0.05 / 0.07);
  // paar ≤ 97¢ en na alle kosten + marge nog ≥ 0
  assert.ok(0.45 + k <= 0.97 + 1e-9);
  assert.ok(1 - 0.45 - 0.05 * 0.45 * 0.55 - k - 0.05 * k * (1 - k) - c.safety >= -1e-9);
});

t("Plan met beide tarieven, en uitbetaling: precies één kant wint", () => {
  const c = xlCfg({}, 15, 100);
  const p = planCombo({ pm: L([0.46, 50]), k: L([0.47, 50]), pmFee: { kind: "polymarket", rate: 0.05, exponent: 1 }, kFee: llFee(0.05) }, c, 20, 5);
  assert.ok(p.pairs > 0 && p.pairs <= 20);
  const pm = simulateIOC(L([0.46, 50]), p.pairs, 0.46, { kind: "polymarket", rate: 0.05, exponent: 1 }), k = simulateIOC(L([0.47, 50]), p.pairs, 0.47, llFee(0.05));
  const f = { combo: "pm_up_k_no", pairs: p.pairs, pm_side: "up", k_side: "no", pm_shares: pm.filled, pm_avg: pm.avg, pm_cost: pm.cost, pm_fees: pm.fees, pm_levels: [{ price: 0.46, size: pm.filled }],
    k_shares: k.filled, k_avg: k.avg, k_cost: k.cost, k_fees: k.fees, k_levels: [{ price: 0.47, size: k.filled }], unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0 } as unknown as Fill;
  const a = fillPnl(f, "up", "yes"), b = fillPnl(f, "down", "no");
  assert.equal(a.payout, p.pairs); assert.equal(b.payout, p.pairs);
  assert.ok(a.pnl > 0 && Math.abs(a.pnl - (p.pairs - fillCost(f))) < 1e-4);
});

t("Regelcontrole: Limitless-kosten herberekend, 5-minutenvenster in de tekst", () => {
  const f = { combo: "pm_up_k_no", pairs: 10, pm_side: "up", k_side: "no", pm_shares: 10, pm_avg: 0.46, pm_cost: 4.6, pm_fees: Math.round(10 * 0.05 * 0.46 * 0.54 * 1e5) / 1e5, pm_levels: [{ price: 0.46, size: 10 }],
    k_shares: 10, k_avg: 0.47, k_cost: 4.7, k_fees: Math.round(10 * 0.05 * 0.47 * 0.53 * 1e5) / 1e5, k_levels: [{ price: 0.47, size: 10 }], unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0,
    combined: 0.93, net_expected: 0.5, limits: { max_combined: 0.97, min_net: 0.005, safety: 0.005 }, book_pm: [], book_k: [], k_delay_ms: 260, gap_zone: 0 };
  const r = { tf: 5, start_ts: "2026-12-07T17:30:00.000Z", end_ts: "2026-12-07T17:35:00.000Z", k_open: "2026-12-07T17:30:00.000Z", k_close: "2026-12-07T17:35:00.000Z", pm_fee_rate: 0.05, k_fee_multiplier: 0.05, fills: [f], status: "entered" };
  const a = auditXl(r);
  const lk = a.find((x) => x.rule.startsWith("#1 Kosten Limitless"))!;
  assert.ok(lk && lk.ok, JSON.stringify(lk));
  assert.ok(a.find((x) => x.rule.includes("5-minutenvenster"))?.ok);
  assert.ok(!a.some((x) => /Kalshi/.test(x.rule)));
  assert.ok(a.every((x) => x.ok), JSON.stringify(a.filter((x) => !x.ok)));
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
