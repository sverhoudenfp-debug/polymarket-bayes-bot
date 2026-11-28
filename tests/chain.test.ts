// Ketentest met ECHTE orderboeken (28 nov 2026, ±22:45 UTC): orderboek → netto winst → besluit.
// Uitvoeren: npx tsx tests/chain.test.ts
import assert from "node:assert/strict";
import { decide, FeeModel, Level, planPairs, Rules } from "../supabase/functions/pm-xarb/xmath.ts";

const PM: FeeModel = { kind: "polymarket", rate: 0.05, exponent: 1 }; // feeSchedule van beide markten
const K: FeeModel = { kind: "kalshi", rate: 0.07, multiplier: 1 };    // series 'quadratic', multiplier 1
const RULES: Rules = { maxCombined: 0.97, minRoi: 0.015, minProfitPerPair: 0.02, minPairs: 10, maxSlippage: 0.02, maxPriceAgeSec: 60, maxDeadlineDiffHours: 24 };
const ctx = (matchOk: boolean, depthB = 1e9) => ({ matchOk, priceAgeSec: 5, apiOk: { polymarket: true, kalshi: true }, deadlineDiffHours: 0, legBDepthAtLimit: depthB });
const plan = (a: Level[], b: Level[]) => planPairs({ a, b, feeA: PM, feeB: K, maxCombined: 0.97, safety: 0.005, minProfitPerPair: 0.02, minRoi: 0.015, maxUsd: 100, minOrderA: 5, minOrderB: 1, maxSlippage: 0.02 });

let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

// FC Eindhoven wint (Volendam–FC Eindhoven, 29 nov). Polymarket JA-asks en Kalshi NEE-asks (= 1 − JA-biedingen).
const pmYes: Level[] = [[0.028, 700], [0.029, 402], [0.03, 783], [0.037, 170]].map(([price, size]) => ({ price, size }));
const kNo: Level[] = [[0.88, 9], [0.88, 9], [0.90, 29], [0.91, 29], [0.94, 264]].map(([price, size]) => ({ price, size }));

t("Eindhoven: PM JA 2,8¢ + Kalshi NEE 88–91¢ → winstgevend plan", () => {
  const p = plan(pmYes, kNo);
  assert.ok(p.combinedBest !== null && p.combinedBest <= 0.97, `gecombineerd ${p.combinedBest}`);
  assert.ok(p.pairs >= 10, `paren ${p.pairs}`);
  assert.ok(p.netPerPair >= 0.02, `winst/paar ${p.netPerPair}`);
  assert.ok(p.roi >= 0.015, `roi ${p.roi}`);
  out.push(`    → ${p.pairs} paren, gemiddeld ${(p.combinedAvg * 100).toFixed(1)}¢, kosten $${p.totalFees.toFixed(2)}, netto $${p.net.toFixed(2)} (${(p.roi * 100).toFixed(1)}%)`);
});
t("Eindhoven: met gevalideerde koppeling → besluit 'goedgekeurd'", () => {
  const p = plan(pmYes, kNo);
  assert.deepEqual(decide(p, RULES, ctx(true)), []);
});
t("Eindhoven: zonder gevalideerde koppeling → nooit een trade", () => {
  const p = plan(pmYes, kNo);
  assert.ok(decide(p, RULES, ctx(false)).some((r) => r.startsWith("Koppeling niet volledig gevalideerd")));
});
t("Eindhoven: te weinig diepte aan kant B → afgekeurd", () => {
  const p = plan(pmYes, kNo);
  assert.ok(decide(p, RULES, ctx(true, 3)).some((r) => r.includes("kant B")));
});

t("Eindhoven: plan blijft binnen de slippage-limiet (minder paren i.p.v. alles afkeuren)", () => {
  const p = plan(pmYes, kNo);
  assert.ok(p.slippagePerPair <= 0.02 + 1e-9, `slippage ${p.slippagePerPair}`);
});

// Como wint (Como–Juventus): efficiënte markt, 49¢ + 52¢ = $1,01 → geen kans
t("Como: 49¢ + 52¢ = $1,01 → afgekeurd (boven $0,97)", () => {
  const p = plan([{ price: 0.49, size: 5000 }], [{ price: 0.52, size: 5000 }]);
  assert.ok(decide(p, RULES, ctx(true)).some((r) => r.includes("boven max")));
});
// NAVI wint PGL Major: 6¢ + 93¢ = 99¢ → nog steeds geen kans
t("NAVI: 6¢ + 93¢ = $0,99 → afgekeurd", () => {
  const p = plan([{ price: 0.06, size: 5000 }], [{ price: 0.93, size: 5000 }]);
  assert.ok(decide(p, RULES, ctx(true)).length > 0);
});

console.log(out.join("\n")); console.log(`\n${passed}/${out.filter((l) => /^[✓✗]/.test(l)).length} geslaagd`);
if (out.some((l) => l.startsWith("✗"))) process.exit(1);
