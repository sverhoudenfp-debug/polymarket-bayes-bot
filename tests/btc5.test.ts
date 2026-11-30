// BTC 5-minuten strategie: beslislogica met realistische orderboeken. Uitvoeren: npx tsx tests/btc5.test.ts
import assert from "node:assert/strict";
import { auditRound, cfgOf, planFirst, planSecond, targetPrice } from "../supabase/functions/pm-xarb/btc5.ts";
import type { FeeModel, Level } from "../supabase/functions/pm-xarb/xmath.ts";

const FEE: FeeModel = { kind: "polymarket", rate: 0.05, exponent: 1 }; // feeSchedule van de echte BTC 5-min markt
const C = cfgOf({}); // standaard: $10, doel ≤ 95¢, noodrem ≤ 98,5¢ na 3:00, eerste aankoop 40–60¢
const L = (...xs: [number, number][]): Level[] => xs.map(([price, size]) => ({ price, size }));

let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

// echt boek bij de start (29 nov): UP 47¢, DOWN 54¢
const up0 = L([0.47, 300], [0.48, 500]), down0 = L([0.54, 300], [0.55, 500]);

t("Eerste aankoop: goedkoopste kant (UP 47¢), $10 → 21 aandelen", () => {
  const p = planFirst(up0, down0, FEE, C);
  assert.ok(p.ok); if (!p.ok) return;
  assert.equal(p.side, "up"); assert.equal(p.shares, 21);
  assert.equal(p.avg, 0.47);
  out.push(`    → kosten $${p.fees.toFixed(4)} (5% × 0,47 × 0,53 × 21)`);
});
t("Eerste aankoop: niet boven max 60¢", () => {
  const p = planFirst(L([0.65, 100]), L([0.66, 100]), FEE, C);
  assert.ok(!p.ok);
});
t("Doel: 50¢ + 48¢ = 98¢ → NIET kopen in de normale fase", () => {
  const q = planSecond(L([0.48, 500]), 20, 10, 0.25, FEE, C);
  assert.ok(!q.ok);
});
t("Doel: 50¢ + 45¢ = 95¢ → wel kopen", () => {
  const q = planSecond(L([0.45, 500]), 20, 10, 0.25, FEE, C);
  assert.ok(q.ok, q.reason);
  out.push(`    → paar ${(q.combined! * 100).toFixed(1)}¢, netto na kosten $${(q.net! + 0.005 * 20).toFixed(2)}`);
});
t("Doel: 50¢ + 46¢ = 96¢ → niet in de normale fase", () => {
  assert.ok(!planSecond(L([0.46, 500]), 20, 10, 0.25, FEE, C).ok);
});
t("Noodrem (na 3:00): 50¢ + 48¢ = 98¢ → wel dekken, klein verlies i.p.v. $10 risico", () => {
  const q = planSecond(L([0.48, 500]), 20, 10, 0.25, FEE, C, C.fallbackCombined);
  assert.ok(q.ok);
  const realNet = q.net! + 0.005 * 20;
  assert.ok(realNet > -0.5 && realNet < 0, `netto ${realNet}`);
  out.push(`    → netto na kosten ${realNet >= 0 ? "+" : "−"}$${Math.abs(realNet).toFixed(2)} (anders tot −$10,25)`);
});
t("Noodrem: 50¢ + 49¢ = 99¢ → ook dan niet", () => {
  assert.ok(!planSecond(L([0.49, 500]), 20, 10, 0.25, FEE, C, C.fallbackCombined).ok);
});
t("Eerste aankoop niet onder 40¢ (markt loopt al één kant op)", () => {
  const p = planFirst(L([0.37, 300]), L([0.64, 300]), FEE, C);
  assert.ok(!p.ok); if (!p.ok) assert.match(p.reason, /onder min/);
});
t("Precies evenveel aandelen: te weinig aanbod → wachten, niet half kopen", () => {
  const q = planSecond(L([0.40, 12]), 20, 10, 0.25, FEE, C);
  assert.ok(!q.ok); assert.match(q.reason, /te weinig aanbod/);
});
t("Diepte over meerdere niveaus: gemiddelde prijs telt, niet alleen de beste", () => {
  // 10 à 42¢ en 10 à 50¢ → gemiddeld 46¢ → onvoldoende
  const q = planSecond(L([0.42, 10], [0.50, 10]), 20, 10, 0.25, FEE, C);
  assert.ok(!q.ok);
});
t("Kosten onbekend → nooit kopen", () => {
  const q = planSecond(L([0.30, 500]), 20, 10, 0.25, { kind: "unknown", reason: "x" }, C);
  assert.ok(!q.ok);
});

t("Doelprijs na UP à 50¢ (20 st.): 2e kant ≤ 45,0¢, noodrem ≤ 48,5¢", () => {
  assert.equal(targetPrice(20, 10, 0.95), 0.45);
  assert.equal(targetPrice(20, 10, 0.985), 0.485);
});
t("Rekenvoorbeeld 48¢ + 50¢ exact: kosten en netto", () => {
  // 20 × UP à 48¢ = $9,60, kosten 20×0,05×0,48×0,52 = $0,2496 ; 20 × DOWN à 50¢ = $10, kosten $0,25
  const q = planSecond(L([0.50, 100]), 20, 9.6, 0.2496, FEE, C);
  assert.equal(q.cost, 10); assert.equal(q.fees, 0.25);
  // uitbetaling $20 − 19,60 − 0,4996 = −$0,0996 → verlies, dus NIET kopen
  assert.ok(!q.ok);
  out.push(`    → 48¢ + 50¢: uitbetaling $20,00 − aankoop $19,60 − kosten $0,4996 = −$0,10 → bot koopt niet`);
});
const hedgedRound = {
  slug: "btc-updown-5m-1", status: "settled", was_hedged: true, fee_rate: 0.05, end_ts: "2026-11-29T18:50:00Z", second_at: "2026-11-29T18:45:43Z",
  first_side: "up", first_shares: 20, first_cost: 10, first_fees: 0.25, first_levels: [{ price: 0.5, size: 20 }],
  second_side: "down", second_shares: 20, second_cost: 8.8, second_fees: 0.2464, second_levels: [{ price: 0.44, size: 20 }],
  min_net_used: 0.02, safety_used: 0.005, hedge_mode: "target", limit_used: 0.95, start_ts: "2026-11-29T18:45:00Z", winner: "up", resolution: "UP 1 / DOWN 0", payout: 20, pnl: 0.7036,
};
t("Regelcontrole: correcte gedekte ronde → alle regels groen", () => {
  const a = auditRound(hedgedRound);
  assert.ok(a.length >= 10 && a.every((x) => x.ok), a.filter((x) => !x.ok).map((x) => x.rule).join(", "));
});
t("Regelcontrole: ongelijke aantallen of verkeerde winst → rood", () => {
  assert.ok(auditRound({ ...hedgedRound, second_shares: 19 }).some((x) => !x.ok && x.rule.includes("evenveel")));
  assert.ok(auditRound({ ...hedgedRound, pnl: 1.5 }).some((x) => !x.ok && x.rule.includes("Resultaat")));
  assert.ok(auditRound({ ...hedgedRound, second_fees: 0.1 }).some((x) => !x.ok && x.rule.includes("Kosten")));
});
// ---- nieuwe regel (30 nov): direct dekken zodra het paar ≤ 98,5¢ is
const C2 = cfgOf({ btc5_target_combined: 0.985, btc5_fallback_combined: 0.985 });
t("Nieuwe regel: 50¢ + 48¢ = 98¢ → meteen dekken (ook vóór 3:00)", () => {
  assert.ok(planSecond(L([0.48, 500]), 20, 10, 0.25, FEE, C2).ok);
});
t("Nieuwe regel: 50¢ + 48,5¢ = 98,5¢ → net wel; 50¢ + 49¢ → niet", () => {
  assert.ok(planSecond(L([0.485, 500]), 20, 10, 0.25, FEE, C2).ok);
  assert.ok(!planSecond(L([0.49, 500]), 20, 10, 0.25, FEE, C2).ok);
});
t("Nieuwe regel: lager is beter — 50¢ + 40¢ = 90¢ → kopen", () => {
  assert.ok(planSecond(L([0.40, 500]), 20, 10, 0.25, FEE, C2).ok);
});
t("15-min: noodrem-moment naar verhouding (3:00 van 5:00 → 9:00 van 15:00)", () => {
  assert.equal(cfgOf({}, 5, 0.01, "15m").fallbackAfterSec, 540);
});
console.log(out.join("\n")); console.log(`\n${passed}/${out.filter((l) => /^[✓✗]/.test(l)).length} geslaagd`);
if (out.some((l) => l.startsWith("✗"))) process.exit(1);
