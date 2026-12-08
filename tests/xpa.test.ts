// Strategie 13 (Polymarket ↔ predict.fun, alle markten). Uitvoeren: npx tsx tests/xpa.test.ts
import assert from "node:assert/strict";
import { auditXpa, EXCLUDED_TAGS, fCost, fHold, fPnl, pfFeeModel, sameQuestion, type XFill } from "../supabase/functions/pm-xarb/xpa.ts";
import { planPairs, takerFee } from "../supabase/functions/pm-xarb/xmath.ts";

let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

t("Zelfde vraag: kleine verschillen in tekens mogen, andere getallen nooit", () => {
  assert.equal(sameQuestion("Will the highest temperature in Seattle be 44°F or below on December 10?", "Will the highest temperature in Seattle be 44° F or below on December 10?"), true);
  assert.equal(sameQuestion("Will the highest temperature in Seattle be 44°F or below on December 10?", "Will the highest temperature in Seattle be 45°F or below on December 10?"), false);
  assert.equal(sameQuestion("Will the highest temperature in Seattle be 44°F or below on December 10?", "Will the highest temperature in Seattle be 44°F or below on December 11?"), false);
  assert.equal(sameQuestion("Will Trump say \"tariff\" this week?", "Will Biden say \"tariff\" this week?"), false);
  assert.equal(sameQuestion("Will the highest temperature in NYC be 50°F or below on December 10?", "Will the highest temperature in NYC be 50°F or higher on December 10?"), false);
  assert.equal(sameQuestion("Will Taylor Swift be nominated for Best Album at the 69th Grammys and win?", "Will Olivia Rodrigo be nominated for Best Album at the 69th Grammys and win?"), false);
});

t("Crypto, aandelen en sport worden overgeslagen; weer, politiek en cultuur niet", () => {
  for (const x of ["Crypto", "Stocks", "Stock_15min", "Sports", "Soccer", "Esports", "Basketball", "Commodities", "Up/Down"]) assert.equal(EXCLUDED_TAGS.test(x), true, x);
  for (const x of ["Weather", "Politics", "Culture", "Pokemon", "Elections", "Tech", "Economy"]) assert.equal(EXCLUDED_TAGS.test(x), false, x);
});

const PM = { kind: "polymarket" as const, rate: 0.05, exponent: 1 };
const PF = pfFeeModel(200);

t("Plan: koopgrens 97¢ en ≥ 1¢ winst per paar na alle kosten", () => {
  const c = (a: number, b: number) => planPairs({ a: [{ price: a, size: 100 }], b: [{ price: b, size: 100 }], feeA: PM, feeB: PF, maxCombined: 0.97, safety: 0.005, minProfitPerPair: 0.01, minRoi: 0.01, maxUsd: 5, minOrderA: 5, minOrderB: 1, maxSlippage: 0.03 });
  assert.equal(c(0.5, 0.48).pairs, 0); // 98¢: boven de grens
  const p = c(0.45, 0.48); // 93¢
  assert.ok(p.pairs > 0 && p.netPerPair >= 0.01);
  assert.ok(p.totalCost + p.totalFees <= 5 + 1e-9, "inzet 5% van $100 = $5");
});

const fill = (o: Partial<XFill> = {}): XFill => ({
  at: "2026-12-09T10:00:00Z", combo: "pmY_pfN", pm_side: "yes", pf_side: "no", pairs: 10,
  pm_shares: 10, pm_avg: 0.45, pm_cost: 4.5, pm_fees: takerFee(PM, 10, 0.45)!, pm_levels: [{ price: 0.45, size: 10 }],
  pf_shares: 10, pf_avg: 0.48, pf_cost: 4.8, pf_fees: takerFee(PF, 10, 0.48)!, pf_levels: [{ price: 0.48, size: 10 }],
  rehedge: null, unwind: null, combined: 0.93, net_expected: 0, pf_delay_ms: 300, pm_delay_ms: 20,
  limits: { max_combined: 0.97, min_net: 0.01, safety: 0.005 }, seen: [1000, 2500], ...o,
});

t("Uitbetaling: precies één kant wint → $1 per paar; 50/50 bij predict.fun telt half", () => {
  const f = fill();
  assert.equal(fPnl(f, "yes", "yes").payout, 10);
  assert.equal(fPnl(f, "no", "no").payout, 10);
  assert.equal(fPnl(f, "no", "yes").payout, 0); // oneens: beide verliezen
  assert.equal(fPnl(f, "yes", "tie").payout, 15);
  assert.ok(Math.abs(fPnl(f, "yes", "yes").pnl - (10 - fCost(f))) < 1e-4);
});

t("Tweede poging en terugverkopen tellen mee in bezit en kosten", () => {
  const f = fill({ pf_shares: 6, pf_cost: 2.88, pf_fees: takerFee(PF, 6, 0.48)!, pf_levels: [{ price: 0.48, size: 6 }],
    rehedge: { platform: "pf", shares: 3, avg: 0.5, cost: 1.5, fees: 0.06, levels: [{ price: 0.5, size: 3 }] },
    unwind: { platform: "pm", shares: 1, proceeds: 0.44, fees: 0.01 } });
  assert.deepEqual(fHold(f), { pm: 9, pf: 9 });
  assert.ok(Math.abs(fCost(f) - (4.5 + f.pm_fees + 2.88 + f.pf_fees + 1.56 + 0.01 - 0.44)) < 1e-4);
});

t("Controle per trade: alles groen bij een nette trade", () => {
  const f = fill();
  const pair = { pm_condition_id: "0xabc", pf_question: "Will it rain in NYC on Dec 10?", pm_question: "Will it rain in NYC on Dec 10?", tags: ["Weather"], pm_fee: PM, pf_fee_bps: 200, end_ts: "2026-12-10T12:00:00Z" };
  const x = fPnl(f, "yes", "yes");
  const a = auditXpa({ fills: [f], status: "settled", pm_result: "yes", pf_result: "yes", payout: x.payout, pnl: x.pnl }, pair);
  const bad = a.filter((c) => !c.ok);
  assert.equal(bad.length, 0, JSON.stringify(bad));
  // te laat gekocht (1 min voor het einde) en derde controle te laat → rood
  const late = auditXpa({ fills: [fill({ at: "2026-12-10T11:59:00Z", seen: [0, 5000] })], status: "entered" }, pair);
  assert.equal(late.filter((c) => !c.ok).length, 2);
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
