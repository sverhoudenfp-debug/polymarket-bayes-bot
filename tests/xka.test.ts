// Strategie 14 (Kalshi ↔ predict.fun, alle markten). Uitvoeren: npx tsx tests/xka.test.ts
import assert from "node:assert/strict";
import { auditXka, fCost, fHold, fPnl, isMismatch, pfSideFor, type XFill } from "../supabase/functions/pm-xarb/xka.ts";
import { pfFeeModel } from "../supabase/functions/pm-xarb/xpa.ts";
import { planPairs, simulateIOC, takerFee } from "../supabase/functions/pm-xarb/xmath.ts";

let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

const K = { kind: "kalshi" as const, rate: 0.07, multiplier: 1 };
const PF = pfFeeModel(200);

t("Kanten dekken elkaar altijd af (zelfde en omgekeerde vraag)", () => {
  assert.equal(pfSideFor("yes", "same"), "no");
  assert.equal(pfSideFor("no", "same"), "yes");
  assert.equal(pfSideFor("yes", "opposite"), "yes");
  assert.equal(pfSideFor("no", "opposite"), "no");
  // bij elke uitslag betaalt precies één kant uit als de platforms het eens zijn
  for (const rel of ["same", "opposite"] as const) for (const k of ["yes", "no"] as const) for (const kRes of ["yes", "no"] as const) {
    const pfRes = rel === "same" ? kRes : (kRes === "yes" ? "no" : "yes");
    const pf = pfSideFor(k, rel);
    assert.equal(Number(k === kRes) + Number(pf === pfRes), 1, `${rel} ${k} ${kRes}`);
    assert.equal(isMismatch(rel, kRes, pfRes), false);
  }
  assert.equal(isMismatch("same", "yes", "no"), true);
  assert.equal(isMismatch("opposite", "yes", "yes"), true);
  assert.equal(isMismatch("same", "yes", "tie"), true);
});

t("Plan: koopgrens 97¢ en ≥ 1¢ winst per paar na Kalshi- en predict.fun-kosten", () => {
  const c = (a: number, b: number) => planPairs({ a: [{ price: a, size: 100 }], b: [{ price: b, size: 100 }], feeA: K, feeB: PF, maxCombined: 0.97, safety: 0.005, minProfitPerPair: 0.01, minRoi: 0.01, maxUsd: 5, minOrderA: 1, minOrderB: 1, maxSlippage: 0.03 });
  assert.equal(c(0.5, 0.48).pairs, 0);
  const p = c(0.44, 0.48);
  assert.ok(p.pairs > 0 && p.netPerPair >= 0.01, JSON.stringify(p));
});

const fill = (over: Partial<XFill> = {}): XFill => {
  const kL = [{ price: 0.44, size: 10 }], pL = [{ price: 0.48, size: 10 }];
  const ka = simulateIOC(kL, 10, 0.44, K), pa = simulateIOC(pL, 10, 0.48, PF);
  return {
    at: "2026-12-09T10:00:00Z", combo: "kY", k_side: "yes", pf_side: "no", pairs: 10,
    k_shares: 10, k_avg: 0.44, k_cost: 4.4, k_fees: ka.fees, k_levels: kL,
    pf_shares: 10, pf_avg: 0.48, pf_cost: 4.8, pf_fees: pa.fees, pf_levels: pL,
    rehedge: null, unwind: null, combined: 0.92, net_expected: 0, pf_delay_ms: 0, k_delay_ms: 0,
    limits: { max_combined: 0.97, min_net: 0.01, safety: 0.005 }, seen: [0, 1500], ...over,
  };
};

t("Uitbetaling: één kant wint, tie = 50/50 bij predict.fun", () => {
  const f = fill();
  assert.equal(fHold(f).k, 10);
  assert.equal(fPnl(f, "yes", "yes").payout, 10);
  assert.equal(fPnl(f, "no", "no").payout, 10);
  assert.equal(fPnl(f, "yes", "no").payout, 20); // platforms oneens, toevallig gunstig
  assert.equal(fPnl(f, "no", "yes").payout, 0); // platforms oneens, beide verliezen
  assert.equal(fPnl(f, "no", "tie").payout, 5);
  assert.ok(Math.abs(fPnl(f, "yes", "yes").pnl - (10 - fCost(f))) < 1e-9);
});

t("Controle: alle regels groen bij een nette aankoop", () => {
  const pair = { xpa_pair_id: 1, cross_market_id: 2, kalshi_ticker: "KXX-1", relation: "same", tags: ["Weather"], k_fee: K, pf_fee_bps: 200, end_ts: "2026-12-10T10:00:00Z" };
  const res = auditXka({ fills: [fill()], status: "entered" }, pair);
  assert.ok(res.every((r) => r.ok), JSON.stringify(res.filter((r) => !r.ok)));
});

t("Controle: verkeerde kantcombinatie en te dure kosten worden rood", () => {
  const pair = { xpa_pair_id: 1, cross_market_id: 2, kalshi_ticker: "KXX-1", relation: "same", tags: ["Sports"], k_fee: K, pf_fee_bps: 200, end_ts: "2026-12-09T10:01:00Z" };
  const res = auditXka({ fills: [fill({ pf_side: "yes", k_fees: 0 })], status: "entered" }, pair);
  const bad = res.filter((r) => !r.ok).map((r) => r.rule).join(" | ");
  assert.match(bad, /dekken/); assert.match(bad, /sport/); assert.match(bad, /Kosten Kalshi/); assert.match(bad, /2 min/);
});

t("Kalshi-kosten: per niveau naar boven afgerond op centen", () => {
  assert.equal(takerFee(K, 10, 0.44), 0.18); // 0.07 × 10 × 0.44 × 0.56 = 0.1725 → 0.18
});

t("Afgerekend resultaat wordt tot op de cent nagerekend", () => {
  const f = fill();
  const x = fPnl(f, "yes", "yes");
  const pair = { xpa_pair_id: 1, cross_market_id: 2, kalshi_ticker: "KXX-1", relation: "same", tags: [], k_fee: K, pf_fee_bps: 200, end_ts: "2026-12-10T10:00:00Z" };
  const ok = auditXka({ fills: [f], status: "settled", k_result: "yes", pf_result: "yes", payout: x.payout, pnl: x.pnl }, pair);
  assert.ok(ok.find((r) => r.rule.startsWith("Resultaat"))!.ok);
  const bad = auditXka({ fills: [f], status: "settled", k_result: "yes", pf_result: "yes", payout: x.payout, pnl: x.pnl + 1 }, pair);
  assert.equal(bad.find((r) => r.rule.startsWith("Resultaat"))!.ok, false);
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
