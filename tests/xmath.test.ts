// Tests voor de rekenkern van cross-platform arbitrage. Uitvoeren: npx tsx tests/xmath.test.ts
import assert from "node:assert/strict";
import {
  decide, FeeModel, legPayout, planPairs, PlanInput, Rules, simulateIOC, simulateSell, takerFee,
} from "../supabase/functions/pm-xarb/xmath.ts";

const NONE: FeeModel = { kind: "none", label: "geen kosten" };
const PM5: FeeModel = { kind: "polymarket", rate: 0.05, exponent: 1 };
const K: FeeModel = { kind: "kalshi", rate: 0.07, multiplier: 1 };
const RULES: Rules = {
  maxCombined: 0.97, minRoi: 0.015, minProfitPerPair: 0.02, minPairs: 10,
  maxSlippage: 0.02, maxPriceAgeSec: 60, maxDeadlineDiffHours: 24,
};
const OKCTX = { matchOk: true, priceAgeSec: 5, apiOk: { polymarket: true, kalshi: true }, deadlineDiffHours: 1, legBDepthAtLimit: 1e9 };
const base = (over: Partial<PlanInput>): PlanInput => ({
  a: [], b: [], feeA: NONE, feeB: NONE, maxCombined: 0.97, safety: 0.005, minProfitPerPair: 0.02,
  minRoi: 0.015, maxUsd: 1000, ...over,
});

let passed = 0;
const results: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; results.push(`✓ ${name}`); } catch (e) { results.push(`✗ ${name}\n    ${(e as Error).message}`); }
}

// ---- kostenformules tegen de officiële voorbeelden
test("Kalshi-kosten: 100 contracten @ $0.50 = $1.75 (officiële tabel)", () => {
  assert.equal(takerFee(K, 100, 0.5), 1.75);
});
test("Kalshi-kosten: 100 contracten @ $0.10 = $0.63 (officiële tabel)", () => {
  assert.equal(takerFee(K, 100, 0.10), 0.63);
});
test("Kalshi-kosten: 1 contract @ $0.01 wordt naar boven afgerond op $0.01", () => {
  assert.equal(takerFee(K, 1, 0.01), 0.01);
});
test("Polymarket-kosten: 100 aandelen @ $0.50, tarief 0.05 = $1.25", () => {
  assert.equal(takerFee(PM5, 100, 0.5), 1.25);
});
test("Onbekende kostenformule (exponent ≠ 1) → null", () => {
  assert.equal(takerFee({ kind: "polymarket", rate: 0.05, exponent: 2 }, 100, 0.5), null);
});

// ---- de 14 testgevallen uit de opdracht
test("1. YES 42¢ + NO 53¢ (zonder kosten) → goedgekeurd, 95¢ per paar", () => {
  const p = planPairs(base({ a: [{ price: 0.42, size: 100 }], b: [{ price: 0.53, size: 100 }] }));
  assert.equal(p.pairs, 100);
  assert.equal(Math.round(p.combinedAvg * 100), 95);
  assert.ok(Math.abs(p.net - (5 - 0.5)) < 1e-9); // $5 bruto − $0,50 veiligheidsmarge
  assert.deepEqual(decide(p, RULES, OKCTX), []);
});
test("1b. YES 42¢ + NO 53¢ mét echte kosten (Polymarket 0.05, Kalshi 0.07) → afgewezen (kosten eten de winst)", () => {
  const p = planPairs(base({ a: [{ price: 0.42, size: 100 }], b: [{ price: 0.53, size: 100 }], feeA: PM5, feeB: K }));
  // kosten per paar ≈ 0.05·0.42·0.58 + 0.07·0.53·0.47 ≈ 0.0122 + 0.0174 = 0.0296 → netto ≈ 0.05 − 0.0296 − 0.005 = 0.0154 < 0.02
  assert.equal(p.pairs, 0);
  const r = decide(p, RULES, OKCTX);
  assert.ok(r.some((x) => x.includes("geen winst")), r.join("; "));
});
test("2. YES 59¢ + NO 42¢ = $1.01 → afgewezen (boven max $0.97)", () => {
  const p = planPairs(base({ a: [{ price: 0.59, size: 100 }], b: [{ price: 0.42, size: 100 }] }));
  assert.equal(p.pairs, 0);
  assert.ok(decide(p, RULES, OKCTX).some((x) => x.includes("boven max")));
});
test("3. YES 72¢ + NO 29¢ = $1.01 → afgewezen", () => {
  const p = planPairs(base({ a: [{ price: 0.72, size: 100 }], b: [{ price: 0.29, size: 100 }] }));
  assert.equal(p.pairs, 0);
  assert.ok(decide(p, RULES, OKCTX).some((x) => x.includes("boven max")));
});
test("4. Kosten eten de volledige winst op (96¢ + Kalshi-kosten) → afgewezen", () => {
  const p = planPairs(base({ a: [{ price: 0.48, size: 200 }], b: [{ price: 0.48, size: 200 }], feeA: K, feeB: K }));
  assert.equal(p.pairs, 0);
  assert.ok(p.net < 0.02 * Math.max(1, p.pairs));
  assert.ok(decide(p, RULES, OKCTX).length > 0);
});
test("5. Onvoldoende liquiditeit (maar 6 paren) → afgewezen", () => {
  const p = planPairs(base({ a: [{ price: 0.40, size: 6 }], b: [{ price: 0.50, size: 500 }] }));
  assert.equal(p.pairs, 6);
  assert.ok(decide(p, RULES, OKCTX).some((x) => x.includes("Te weinig liquiditeit")));
});
test("6. Verschillende deadlines (30 uur verschil) → afgewezen", () => {
  const p = planPairs(base({ a: [{ price: 0.40, size: 100 }], b: [{ price: 0.50, size: 100 }] }));
  assert.ok(decide(p, RULES, { ...OKCTX, deadlineDiffHours: 30 }).some((x) => x.includes("Einddatums verschillen")));
});
test("7. Verschillende resolutievoorwaarden (koppeling niet gevalideerd) → afgewezen", () => {
  const p = planPairs(base({ a: [{ price: 0.40, size: 100 }], b: [{ price: 0.50, size: 100 }] }));
  const r = decide(p, RULES, { ...OKCTX, matchOk: false, matchNote: "andere prijsbron" });
  assert.ok(r.some((x) => x.includes("niet volledig gevalideerd")));
});
test("8. Eerste positie gedeeltelijk gevuld: IOC vult alleen wat er tegen de limiet ligt", () => {
  const f = simulateIOC([{ price: 0.42, size: 60 }, { price: 0.45, size: 100 }], 100, 0.43, NONE);
  assert.equal(f.filled, 60);
  assert.ok(Math.abs(f.avg - 0.42) < 1e-9);
});
test("9. Tweede positie mislukt (prijs weggelopen): IOC vult niets → ongedekt, terugdraaien kost geld", () => {
  const legB = simulateIOC([{ price: 0.60, size: 500 }], 60, 0.53, NONE);
  assert.equal(legB.filled, 0);
  const unwind = simulateSell([{ price: 0.40, size: 100 }], 60, NONE); // kant A terugverkopen
  assert.equal(unwind.sold, 60);
  assert.ok(unwind.proceeds < 60 * 0.42); // verlies door de spread wordt zichtbaar
});
test("10. Verouderde orderboekdata (120 s) → afgewezen", () => {
  const p = planPairs(base({ a: [{ price: 0.40, size: 100 }], b: [{ price: 0.50, size: 100 }] }));
  assert.ok(decide(p, RULES, { ...OKCTX, priceAgeSec: 120 }).some((x) => x.includes("te oud")));
});
test("11. API-storing (Kalshi niet bereikbaar) → afgewezen", () => {
  const p = planPairs(base({ a: [{ price: 0.40, size: 100 }], b: [] }));
  const r = decide(p, RULES, { ...OKCTX, apiOk: { polymarket: true, kalshi: false } });
  assert.ok(r.includes("Kalshi niet bereikbaar"));
  assert.ok(r.some((x) => x.includes("Geen aanbod")));
});
test("14. Volledig afgewikkelde combinatie: precies één kant betaalt $1 per paar", () => {
  for (const result of ["yes", "no"] as const) {
    const pay = legPayout("yes", result, 100) + legPayout("no", result, 100);
    assert.equal(pay, 100);
  }
});

// ---- orderboekdiepte en gelijke aantallen
test("Orderboekdiepte: voorbeeld uit de opdracht (YES 100@0.42 + 200@0.43, NO 50@0.53 + 200@0.54)", () => {
  const p = planPairs(base({
    a: [{ price: 0.42, size: 100 }, { price: 0.43, size: 200 }],
    b: [{ price: 0.53, size: 50 }, { price: 0.54, size: 200 }],
  }));
  // 50 paren @ 0.95, 50 paren @ 0.96 (0.42+0.54), daarna 0.43+0.54 = 0.97 → winst/paar 0.03−0.005 = 0.025 ≥ 0.02: ook mee
  assert.ok(p.pairs >= 100);
  assert.ok(p.combinedAvg > 0.95 && p.combinedAvg <= 0.97, `gemiddeld ${p.combinedAvg}`);
  assert.equal(p.costA + p.costB, p.totalCost);
});
test("Gelijke aandelen, niet gelijke dollars: YES 22¢ + NO 75¢, 100 paren = $97 investering, $100 uitbetaling", () => {
  const p = planPairs(base({ a: [{ price: 0.22, size: 100 }], b: [{ price: 0.75, size: 100 }], safety: 0, minProfitPerPair: 0.02 }));
  assert.equal(p.pairs, 100);
  assert.ok(Math.abs(p.totalCost - 97) < 1e-9);
  assert.ok(Math.abs(p.costA - 22) < 1e-9 && Math.abs(p.costB - 75) < 1e-9);
});
test("Budgetlimiet: max $50 per groep", () => {
  const p = planPairs(base({ a: [{ price: 0.40, size: 1000 }], b: [{ price: 0.50, size: 1000 }], maxUsd: 50 }));
  assert.ok(p.totalCost + p.totalFees <= 50 + 1e-9);
});
test("Onbekende kosten → nooit goedgekeurd", () => {
  const p = planPairs(base({ a: [{ price: 0.30, size: 100 }], b: [{ price: 0.30, size: 100 }], feeB: { kind: "unknown", reason: "flat fee" } }));
  assert.equal(p.pairs, 0);
  assert.ok(decide(p, RULES, OKCTX).some((x) => x.includes("Kosten onbekend")));
});

console.log(results.join("\n"));
console.log(`\n${passed}/${results.length} geslaagd`);
if (passed !== results.length) process.exit(1);
