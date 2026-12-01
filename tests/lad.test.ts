// Strategie 7 — trap-arbitrage. Uitvoeren: npx tsx tests/lad.test.ts
import assert from "node:assert/strict";
import { auditLad, ladConsistent, ladPayout, lCost, type LFill, lHold, lPnl, strikeOf } from "../supabase/functions/pm-xarb/lad.ts";
import { type FeeModel, planPairs } from "../supabase/functions/pm-xarb/xmath.ts";

let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };
const US: FeeModel = { kind: "pmus", theta: 0.02085 }, KF: FeeModel = { kind: "kalshi", rate: 0.07, multiplier: 1 };

t("Drempel uit de slug", () => {
  assert.equal(strikeOf("cpc-btc-above-hr-2026-12-01-1600z-59700"), 59700);
  assert.equal(strikeOf("cpc-btc-above-day-2026-12-01-55750"), 55750);
  assert.equal(strikeOf("cpcxrp-xrp-above-hr-2026-12-01-1600z-0p94"), 0.94);
});
t("Uitbetaling: altijd minstens $1 per paar, tussen de drempels $2", () => {
  assert.equal(ladPayout(10, 10, "no", "no"), 10);   // koers < a
  assert.equal(ladPayout(10, 10, "yes", "no"), 20);  // a ≤ koers < b
  assert.equal(ladPayout(10, 10, "yes", "yes"), 10); // koers ≥ b
  assert.equal(ladConsistent("no", "yes"), false);   // onmogelijk: koers < a én ≥ b
});
const F: LFill = {
  at: "", pairs: 20, pairs_first: 20, rehedge: null, unwind: null, combined: 0.95, net_expected: 0, send_ms: { a: 50, b: 120 },
  limits: { max_combined: 0.97, min_net: 0.005, safety: 0.005 },
  a: { plat: "k", market: "KXBTCD-26DEC0117-T60499.99", side: "yes", strike: 60500, shares: 20, avg: 0.6, cost: 12, fees: 0.34, levels: [{ price: 0.6, size: 20 }], book_age_ms: null },
  b: { plat: "us", market: "cpc-btc-above-day-2026-12-01-61000", side: "no", strike: 61000, shares: 20, avg: 0.35, cost: 7, fees: 0.09, levels: [{ price: 0.35, size: 20 }], book_age_ms: 900 },
};
t("Kosten en winst: 20 paren à 95¢ + kosten", () => {
  // Kalshi 7% × 20 × 0,6 × 0,4 = 0,336 → $0,34 · PM US 0,02085 × 20 × 0,35 × 0,65 = 0,0949 → $0,09
  assert.equal(lCost(F), 19.43);
  assert.deepEqual(lHold(F), { a: 20, b: 20 });
  assert.deepEqual(lPnl(F, "no", "no"), { payout: 20, pnl: 0.57, bonus: false });
  assert.deepEqual(lPnl(F, "yes", "no"), { payout: 40, pnl: 20.57, bonus: true });
});
t("Regelcontrole: alles groen bij een correcte trade", () => {
  const a = auditLad({ fill: F, us_theta: 0.02085, k_mult: 1, rules_ok: true, asset: "btc", settle_at: "2026-12-01T22:00:00Z", status: "open" });
  const bad = a.filter((x) => !x.ok);
  assert.equal(bad.length, 0, bad.map((x) => `${x.rule}: ${x.detail}`).join("; "));
});
t("Regelcontrole: hoge drempel JA + lage drempel NEE wordt afgekeurd", () => {
  const G = { ...F, a: { ...F.a, strike: 61500 } };
  assert.ok(auditLad({ fill: G, us_theta: 0.02085, k_mult: 1, rules_ok: true, asset: "btc", settle_at: "x", status: "open" }).some((x) => !x.ok));
});
t("Plan: 60¢ + 35¢ = 95¢ → kopen; 60¢ + 38¢ = 98¢ → niet", () => {
  const base = { feeA: KF, feeB: US, maxCombined: 0.97, safety: 0.005, minProfitPerPair: 0.005, minRoi: 0.005, maxUsd: 20, minOrderA: 1, minOrderB: 1, maxSlippage: 0.03 };
  assert.ok(planPairs({ ...base, a: [{ price: 0.6, size: 50 }], b: [{ price: 0.35, size: 50 }] }).pairs > 0);
  assert.equal(planPairs({ ...base, a: [{ price: 0.6, size: 50 }], b: [{ price: 0.38, size: 50 }] }).pairs, 0);
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
