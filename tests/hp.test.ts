// Strategie 15 (Polymarket bijna zeker, 96–98¢). Uitvoeren: npx tsx tests/hp.test.ts
import assert from "node:assert/strict";
import { auditHp, hpPnl, inWindow, isSportMarket, kindOf, pickSide, windowMs } from "../supabase/functions/pm-xarb/hp.ts";
import { simulateIOC, simulateSell } from "../supabase/functions/pm-xarb/xmath.ts";

let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };
const C = { min: 0.96, max: 0.98 };
const FEE = { kind: "polymarket" as const, rate: 0.05, exponent: 1 };

t("Soort markt en koopvenster", () => {
  assert.equal(kindOf("btc-updown-5m-1796811600"), "crypto5");
  assert.equal(kindOf("sol-updown-15m-1796811300"), "crypto15");
  assert.equal(kindOf("bitcoin-up-or-down-december-9-5am-et"), "crypto_long");
  assert.equal(kindOf("will-the-fed-cut-rates"), "other");
  assert.equal(windowMs("crypto5"), 60_000);
  assert.equal(inWindow("crypto5", 61_000), false);
  assert.equal(inWindow("crypto5", 59_000), true);
  assert.equal(inWindow("crypto15", 119_000), true);
  assert.equal(inWindow("crypto_long", 301_000), false);
  assert.equal(inWindow("other", 59 * 60_000), true);
  assert.equal(inWindow("other", 61 * 60_000), false);
  assert.equal(inWindow("crypto5", 3_000), false); // laatste 5 s niet meer
});

t("Sport en esports worden overgeslagen", () => {
  assert.equal(isSportMarket({ slug: "nba-lal-bos-2026-12-09", question: "Lakers vs. Celtics" }), true);
  assert.equal(isSportMarket({ slug: "x", question: "Will it rain?", sportsMarketType: "moneyline" }), true);
  assert.equal(isSportMarket({ slug: "cs2-navi-faze", question: "Counter-Strike: NAVI vs FaZe" }), true);
  assert.equal(isSportMarket({ slug: "btc-updown-5m-1", question: "Bitcoin Up or Down - December 9, 5:20AM-5:25AM ET" }), false);
  assert.equal(isSportMarket({ slug: "fed-decision", question: "Will the Fed cut rates in December?" }), false);
});

t("Kant kiezen: alleen 96–98¢", () => {
  assert.equal(pickSide([{ price: 0.97, size: 10 }, { price: 0.04, size: 10 }], C), 0);
  assert.equal(pickSide([{ price: 0.03, size: 10 }, { price: 0.96, size: 10 }], C), 1);
  assert.equal(pickSide([{ price: 0.99, size: 10 }, { price: 0.02, size: 10 }], C), null);
  assert.equal(pickSide([{ price: 0.95, size: 10 }, { price: 0.06, size: 10 }], C), null);
  assert.equal(pickSide([undefined, undefined], C), null);
});

t("Geen echte marktprijs (leeg boek) → niet kopen", () => {
  // 9 dec: "No" te koop voor 97,5¢ terwijl het bod 0,2¢ was
  assert.equal(pickSide([{ price: 0.03, size: 10 }, { price: 0.975, size: 20 }], C, [{ price: 0.01, size: 5 }, { price: 0.002, size: 20 }]), null);
  assert.equal(pickSide([{ price: 0.97, size: 10 }, { price: 0.04, size: 20 }], C, [{ price: 0.95, size: 5 }, { price: 0.02, size: 20 }]), 0);
  assert.equal(pickSide([{ price: 0.97, size: 10 }, { price: 0.04, size: 20 }], C, [undefined, undefined]), null);
});

t("Winst bij 97¢: ±3% na kosten; verlies = hele inzet", () => {
  const f = simulateIOC([{ price: 0.97, size: 100 }], 20, 0.98, FEE);
  const p = { shares: f.filled, avg: f.avg, cost: f.cost, fees: f.fees, levels: [] };
  const win = hpPnl(p, true), lose = hpPnl(p, false);
  assert.ok(win.pnl > 0.55 && win.pnl < 0.6, String(win.pnl)); // 20 × 3¢ = 0,60 min kosten
  assert.ok(Math.abs(lose.pnl + f.cost + f.fees) < 1e-9);
});

t("Noodrem: verkoopopbrengst telt, rest volgt de uitslag", () => {
  const s = simulateSell([{ price: 0.65, size: 15 }], 20, FEE);
  const p = { shares: 20, avg: 0.97, cost: 19.4, fees: 0.03, levels: [], exit_shares: s.sold, exit_proceeds: s.proceeds, exit_fees: s.fees };
  const lost = hpPnl(p, false), won = hpPnl(p, true);
  assert.ok(Math.abs(lost.payout - (15 * 0.65 - s.fees)) < 1e-4);
  assert.ok(Math.abs(won.payout - lost.payout - 5) < 1e-4); // 5 niet verkochte aandelen winnen alsnog
});

t("Controle: nette aankoop is helemaal groen", () => {
  const lv = [{ price: 0.97, size: 10 }];
  const f = simulateIOC(lv, 10, 0.98, FEE);
  const p = { slug: "eth-updown-5m-1", kind: "crypto5", end_ts: "2026-12-09T10:25:00Z", entered_at: "2026-12-09T10:24:20Z", levels: lv, shares: 10, cost: f.cost, fees: f.fees,
    fee: FEE, stake_budget: 20, balance_at: 200, book_age_ms: 300, sport_checked: true, limits: { min: 0.96, max: 0.98, stop: 0.7 }, status: "open" };
  const res = auditHp(p);
  assert.ok(res.every((r) => r.ok), JSON.stringify(res.filter((r) => !r.ok)));
});

t("Controle: te vroeg, te duur en te grote inzet worden rood", () => {
  const lv = [{ price: 0.99, size: 30 }];
  const p = { slug: "eth-updown-5m-1", kind: "crypto5", end_ts: "2026-12-09T10:25:00Z", entered_at: "2026-12-09T10:22:00Z", levels: lv, shares: 30, cost: 29.7, fees: 0,
    fee: FEE, stake_budget: 20, balance_at: 200, book_age_ms: 300, sport_checked: true, limits: { min: 0.96, max: 0.98, stop: 0.7 }, status: "open" };
  const bad = auditHp(p).filter((r) => !r.ok).map((r) => r.rule).join(" | ");
  assert.match(bad, /laatste 60 s/); assert.match(bad, /Beste prijs/); assert.match(bad, /Inzet/); assert.match(bad, /Kosten/);
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
