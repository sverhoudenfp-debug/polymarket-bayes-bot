// Strategie 6 · alle markten (Polymarket US ↔ Kalshi). Uitvoeren: npx tsx tests/xus.test.ts
import assert from "node:assert/strict";
import {
  auditXs, cryptoChecks, kalshiIv, kDate, kEventDate, relationOf, tempChecks, usTemp, xCost, type XFill, xHold, xPnl,
} from "../supabase/functions/pm-xarb/xus.ts";

let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };
const PM = "This market will settle to Yes if the price of Bitcoin is at or above $60,500 at 5:00PM ET on Dec 1, 2026. Outcome sourced from CF Benchmarks' Bitcoin Real-Time Index (BRTI). The settlement value is determined as follows: in the last minute before 5:00PM ET on Dec 1, 2026, 60 BRTI prices are collected. The official and final value is the simple average of these prices, rounded to the nearest 2 decimal places.";
const KR = "If the simple average of the sixty seconds of CF Benchmarks' BRTI before 5 PM EST is above 60499.99, then the market resolves to Yes. Not all cryptocurrency price data is the same. At the last minute before expiration, 60 RTI prices are collected. The official and final value is the average of these prices, rounded to the nearest 2 decimal places.";

t("Kalshi '> 60.499,99' = Polymarket US '≥ 60.500' bij afronding op centen", () => {
  const k = kalshiIv({ strike_type: "greater", floor_strike: 60499.99 }, 0.01)!;
  assert.deepEqual(k, { lo: 60500, hi: Infinity });
  assert.equal(relationOf({ lo: 60500, hi: Infinity }, k, 0.01), "same");
  assert.equal(relationOf({ lo: 60500.01, hi: Infinity }, k, 0.01), null);
});
t("Bandbreedte $60.500–$60.749,99 gelijk aan Kalshi 'between'", () => {
  const k = kalshiIv({ strike_type: "between", floor_strike: 60500, cap_strike: 60749.99 }, 0.01)!;
  assert.equal(relationOf({ lo: 60500, hi: 60749.99 }, k, 0.01), "same");
  assert.equal(relationOf({ lo: 60500, hi: 60999.99 }, k, 0.01), null);
});
t("Omgekeerde markt: PM US '≥ 60.500' tegenover Kalshi '< 60.500'", () => {
  const k = kalshiIv({ strike_type: "less", cap_strike: 60500 }, 0.01)!;
  assert.equal(relationOf({ lo: 60500, hi: Infinity }, k, 0.01), "opposite");
});
t("Temperatuur: PM US 49–50°F = Kalshi '49° to 50°' (B49.5), maar niet 48–49°", () => {
  const u = usTemp("tc-temp-nychigh-2026-12-01-gte49lt50f")!;
  assert.deepEqual(u, { code: "nyc", hl: "high", date: "2026-12-01", iv: { lo: 49, hi: 50 } });
  assert.equal(relationOf(u.iv, kalshiIv({ strike_type: "between", floor_strike: 49, cap_strike: 50 }, 1)!, 1), "same");
  assert.equal(relationOf(u.iv, kalshiIv({ strike_type: "between", floor_strike: 48, cap_strike: 49 }, 1)!, 1), null);
});
t("Temperatuur staarten: PM US 'lt43' = Kalshi '<43°' (42 of lager); 'gte51' = Kalshi '>50°'", () => {
  const lo = usTemp("tc-temp-nychigh-2026-12-01-lt43f")!.iv, hi = usTemp("tc-temp-nychigh-2026-12-01-gte51f")!.iv;
  assert.equal(relationOf(lo, kalshiIv({ strike_type: "less", cap_strike: 43 }, 1)!, 1), "same");
  assert.equal(relationOf(hi, kalshiIv({ strike_type: "greater", floor_strike: 50 }, 1)!, 1), "same");
  assert.equal(relationOf(lo, kalshiIv({ strike_type: "less", cap_strike: 44 }, 1)!, 1), null);
});
t("Kalshi-datumcodes (ET)", () => {
  assert.equal(kDate(Date.parse("2026-12-01T22:00:00Z"), true), "26DEC0117");
  assert.equal(kDate(Date.parse("2026-12-01T16:00:00Z"), true), "26DEC0111");
  assert.equal(kDate(Date.parse("2026-12-01T12:00:00Z"), false), "26DEC01");
  assert.equal(kEventDate("KXHIGHNY-26DEC01"), "2026-12-01");
});
t("Regelcontrole crypto: alles gelijk → goedgekeurd", () => {
  const c = cryptoChecks(PM, KR, Date.parse("2026-12-01T22:00:00Z"), Date.parse("2026-12-01T22:00:00Z"), { lo: 60500, hi: Infinity }, { lo: 60500, hi: Infinity }, 0.01, "same");
  assert.ok(c.every((x) => x.ok), c.filter((x) => !x.ok).map((x) => x.rule).join(", "));
});
t("Regelcontrole crypto: andere afronding of ander tijdstip → afgewezen", () => {
  const k4 = KR.replace("2 decimal", "4 decimal");
  assert.ok(!cryptoChecks(PM, k4, 0, 0, { lo: 1, hi: Infinity }, { lo: 1, hi: Infinity }, 0.01, "same").every((x) => x.ok));
  assert.ok(!cryptoChecks(PM, KR, 0, 3_600_000, { lo: 1, hi: Infinity }, { lo: 1, hi: Infinity }, 0.01, "same").every((x) => x.ok));
});
t("Regelcontrole crypto: afronding uit Kalshi-veld round_digits als de tekst die niet noemt", () => {
  const k = KR.replace(", rounded to the nearest 2 decimal places", "");
  assert.ok(!cryptoChecks(PM, k, 0, 0, { lo: 1, hi: Infinity }, { lo: 1, hi: Infinity }, 0.01, "same").every((x) => x.ok));
  assert.ok(cryptoChecks(PM, k, 0, 0, { lo: 1, hi: Infinity }, { lo: 1, hi: Infinity }, 0.01, "same", 2).every((x) => x.ok));
});
t("Regelcontrole temperatuur: station moet in de Kalshi-regels staan", () => {
  const pm = "Will the highest temperature recorded at Central Park (KNYC) in New York City for 2026-12-01 as reported by the National Weather Service's Climatological Report (Daily) be between 49F and 50F?";
  const ok = tempChecks(pm, "according to the National Weather Service Climatological Report for Central Park, New York", "2026-12-01", "2026-12-01", { lo: 49, hi: 50 }, { lo: 49, hi: 50 }, "same");
  assert.ok(ok.every((x) => x.ok), ok.filter((x) => !x.ok).map((x) => x.rule).join(", "));
  const bad = tempChecks(pm, "National Weather Service Climatological Report for LaGuardia Airport", "2026-12-01", "2026-12-01", { lo: 49, hi: 50 }, { lo: 49, hi: 50 }, "same");
  assert.ok(!bad.every((x) => x.ok));
});
const F: XFill = {
  at: "", combo: "us_yes_k_no", us_side: "yes", k_side: "no", pairs: 20, pairs_first: 20,
  us_shares: 20, us_avg: 0.45, us_cost: 9, us_fees: 0.34, us_levels: [{ price: 0.45, size: 20 }],
  k_shares: 20, k_avg: 0.5, k_cost: 10, k_fees: 0.35, k_levels: [{ price: 0.5, size: 20 }],
  rehedge: null, unwind: null, us_book_age_ms: 700, send_ms: { us: 40, k: 120 }, combined: 0.95, net_expected: 0,
  limits: { max_combined: 0.97, min_net: 0.01, safety: 0.005 },
};
t("Uitbetaling: zelfde markt, JA op PM US + NEE op Kalshi → altijd $20", () => {
  assert.equal(xCost(F), 19.69);
  assert.deepEqual(xPnl(F, "yes", "yes"), { payout: 20, pnl: 0.31 });
  assert.deepEqual(xPnl(F, "no", "no"), { payout: 20, pnl: 0.31 });
  assert.deepEqual(xHold(F), { us: 20, k: 20 });
});
t("Regelcontrole van een groep: kosten en bewijs kloppen", () => {
  // PM US: 0,0695 × 20 × 0,45 × 0,55 = 0,344 → $0,34 · Kalshi: 0,07 × 20 × 0,25 = 0,35
  const a = auditXs({ fill: F, us_theta: 0.0695, k_mult: 1, status: "open" }, { relation: "same", checks: [] });
  const bad = a.filter((x) => !x.ok);
  assert.equal(bad.length, 0, bad.map((x) => `${x.rule}: ${x.detail}`).join("; "));
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
