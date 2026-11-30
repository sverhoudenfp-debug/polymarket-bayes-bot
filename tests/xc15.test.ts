// Strategie 4: kruis-arbitrage 15 min (Polymarket ↔ Kalshi). Uitvoeren: npx tsx tests/xc15.test.ts
import assert from "node:assert/strict";
import { auditXc, chooseRehedge, comboAllowed, holdings, rehedgeLimit, fillPnl, type Fill, kalshiEvent, kalshiLimit, planCombo, xcCfg } from "../supabase/functions/pm-xarb/xc15.ts";
import { type FeeModel, type Level, takerFee } from "../supabase/functions/pm-xarb/xmath.ts";

const BTC: FeeModel = { kind: "polymarket", rate: 0.05, exponent: 1 }, ETH: FeeModel = { kind: "polymarket", rate: 0.01, exponent: 1 };
const C = xcCfg({});
const L = (...xs: [number, number][]): Level[] => xs.map(([price, size]) => ({ price, size }));
let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

t("Kalshi-ticker: venster 10:45–11:00 UTC (30 nov) = KXBTC15M-26NOV300600", () => {
  assert.equal(kalshiEvent("btc", Date.parse("2026-11-30T11:00:00Z")), "KXBTC15M-26NOV300600");
  assert.equal(kalshiEvent("doge", Date.parse("2026-11-29T09:15:00Z")), "KXDOGE15M-26NOV290415");
});
t("Standaardregels: paar ≤ 97¢, ≥ 1¢ netto, 0,5¢ marge, max $30 per ronde", () => {
  assert.equal(C.maxCombined, 0.97); assert.equal(C.minNet, 0.01); assert.equal(C.safety, 0.005); assert.equal(C.maxUsd, 30);
});
t("Startprijzen gelijk-ish (BTC $59.582,87 vs $59.582,14): beide combinaties toegestaan", () => {
  assert.ok(comboAllowed("pm_up_k_no", 59582.87, 59582.14, C.maxGapPct).ok);
  assert.ok(comboAllowed("pm_down_k_yes", 59582.87, 59582.14, C.maxGapPct).ok);
});
t("Startprijzen ver uit elkaar: alleen de gunstige combinatie", () => {
  // Kalshi-doel $60 hoger dan PM-start → DOWN-PM + YES-K kan allebei verliezen (zone $60 = 0,1%)
  assert.ok(comboAllowed("pm_up_k_no", 59582, 59642, C.maxGapPct).ok);
  assert.ok(!comboAllowed("pm_down_k_yes", 59582, 59642, C.maxGapPct).ok);
});
t("Startprijs onbekend → niet handelen", () => assert.ok(!comboAllowed("pm_up_k_no", null, 59582, C.maxGapPct).ok));
t("User-voorbeeld: UP 50¢ + NO 48¢ = 98¢ → NIET (na kosten geen winst bij BTC)", () => {
  const p = planCombo({ pm: L([0.5, 200]), k: L([0.48, 200]), pmFee: BTC }, C, 30, 5);
  assert.equal(p.pairs, 0);
});
t("ETH: UP 47¢ + NO 48¢ = 95¢ → wel; winst na kosten ≥ 1¢ per paar", () => {
  const p = planCombo({ pm: L([0.47, 200]), k: L([0.48, 200]), pmFee: ETH }, C, 30, 5);
  assert.ok(p.pairs >= 5);
  assert.ok(p.netPerPair >= 0.01);
  out.push(`    → ${p.pairs} paren, kosten $${p.totalFees.toFixed(2)}, netto $${p.net.toFixed(2)} (${(p.netPerPair * 100).toFixed(2)}¢/paar)`);
});
t("BTC: 46¢ + 49¢ = 95¢ → wel (PM-kosten 5% tellen mee)", () => {
  const p = planCombo({ pm: L([0.46, 200]), k: L([0.49, 200]), pmFee: BTC }, C, 30, 5);
  assert.ok(p.pairs > 0, "verwacht een plan");
});
t("Budget max $30 per ronde", () => {
  const p = planCombo({ pm: L([0.45, 1000]), k: L([0.45, 1000]), pmFee: ETH }, C, 30, 5);
  assert.ok(p.totalCost + p.totalFees <= 30.01);
});
t("Kalshi-limiet: paar blijft ≤ 97¢ én ≥ 0 na kosten", () => {
  const lim = kalshiLimit(0.47, 0.0025, 0.55, C);
  assert.ok(0.47 + lim <= 0.97 + 1e-9);
  assert.ok(1 - 0.47 - 0.0025 - lim - 0.07 * lim * (1 - lim) - C.safety >= 0);
});
t("Kalshi-limiet zonder afrondfout: PM 16¢ → Kalshi tot precies 81¢ (= 97¢)", () => assert.equal(kalshiLimit(0.16, 0.0013, 0.85, C), 0.81));
t("Kalshi-multiplier van de serie telt mee: zelfde prijzen, multiplier 2 → hogere kosten, minder winst", () => {
  const legs = { pm: L([0.46, 200]), k: L([0.49, 200]), pmFee: ETH };
  const a = planCombo({ ...legs, kFee: { kind: "kalshi", rate: 0.07, multiplier: 1 } }, C, 30, 5);
  const b = planCombo({ ...legs, kFee: { kind: "kalshi", rate: 0.07, multiplier: 2 } }, C, 30, 5);
  assert.ok(a.pairs > 0 && (b.pairs === 0 || b.netPerPair < a.netPerPair));
  assert.ok(kalshiLimit(0.46, 0.0025, 0.6, C, 2) <= kalshiLimit(0.46, 0.0025, 0.6, C, 1));
});
t("Voorbeeld uit je uitleg: 100 contracten à 50¢ op Kalshi = $1,75; 100 aandelen à 50¢ bij 7% op Polymarket = $1,75", () => {
  assert.equal(takerFee({ kind: "kalshi", rate: 0.07, multiplier: 1 }, 100, 0.5), 1.75);
  assert.equal(takerFee({ kind: "polymarket", rate: 0.07, exponent: 1 }, 100, 0.5), 1.75);
  assert.equal(takerFee({ kind: "kalshi", rate: 0.07, multiplier: 1 }, 3, 0.5), 0.06); // 0,0525 → naar boven 6¢
  assert.equal(takerFee({ kind: "polymarket", rate: 0.01, exponent: 1 }, 7, 0.47), 0.01744); // 0,017437 → 5 decimalen
});
const fill: Fill = {
  at: "2026-11-30T10:50:00Z", combo: "pm_up_k_no", pairs: 20, pm_side: "up", k_side: "no",
  pm_shares: 20, pm_avg: 0.47, pm_cost: 9.4, pm_fees: 0.04982, pm_levels: L([0.47, 20]),
  k_shares: 20, k_avg: 0.48, k_cost: 9.6, k_fees: 0.35, k_levels: L([0.48, 20]),
  unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0, combined: 0.95, net_expected: 0.60018,
  limits: { max_combined: 0.97, min_net: 0.01, safety: 0.005 }, book_pm: [], book_k: [], k_delay_ms: 300, gap_zone: 0.73,
};
t("Afwikkeling normaal: PM UP wint, Kalshi NO verliest → +$0.60", () => {
  const x = fillPnl(fill, "up", "yes"); assert.equal(x.payout, 20); assert.equal(x.pnl, 0.6002);
});
t("Platforms oneens (PM DOWN, Kalshi YES) → beide kanten verliezen", () => assert.equal(fillPnl(fill, "down", "yes").payout, 0));
t("Platforms oneens (PM UP, Kalshi NO) → beide kanten winnen", () => assert.equal(fillPnl(fill, "up", "no").payout, 40));
t("Regelcontrole: echte vulling slaagt op alle regels", () => {
  const r = { start_ts: "2026-11-30T10:45:00Z", end_ts: "2026-11-30T11:00:00Z", k_open: "2026-11-30T10:45:00Z", k_close: "2026-11-30T11:00:00Z", pm_fee_rate: 0.01, fills: [fill], status: "entered" };
  const a = auditXc(r); const bad = a.filter((c) => !c.ok);
  assert.equal(bad.length, 0, bad.map((b) => `${b.rule}: ${b.detail}`).join("; "));
});

t("Tegelijk verstuurd, Polymarket deels gevuld: overschot Kalshi terugverkocht en correct verrekend", () => {
  const f2: Fill = { ...fill, pairs: 15, pm_shares: 15, pm_cost: 7.05, pm_fees: 0.03737, pm_levels: L([0.47, 15]),
    k_shares: 20, k_cost: 9.6, k_fees: 0.35, k_levels: L([0.48, 20]), k_unwind_shares: 5, k_unwind_proceeds: 2.25, k_unwind_fees: 0.09,
    simultaneous: true, pm_delay_ms: 120, k_delay_ms: 140 };
  const x = fillPnl(f2, "up", "yes"); // PM UP wint 15 × $1; Kalshi NO verliest
  assert.equal(x.payout, 15);
  assert.equal(x.pnl, Number((15 - (7.05 + 0.03737 + 9.6 + 0.35 - 2.25 + 0.09)).toFixed(4)));
  const r = { start_ts: "2026-11-30T10:45:00Z", end_ts: "2026-11-30T11:00:00Z", k_open: "2026-11-30T10:45:00Z", k_close: "2026-11-30T11:00:00Z", pm_fee_rate: 0.01, fills: [f2], status: "entered" };
  const a = auditXc(r);
  assert.ok(a.some((c) => c.rule.includes("tegelijk verstuurd") && c.ok));
  assert.ok(a.find((c) => c.rule.includes("Gelijke aantallen"))!.ok);
});
const KF: FeeModel = { kind: "kalshi", rate: 0.07, multiplier: 1 };
t("Tweede poging: limiet houdt paar incl. kosten ≤ $1,01", () => {
  const have = 0.7718, lim = rehedgeLimit(have, KF);
  assert.ok(have + lim + 0.07 * lim * (1 - lim) <= 1.01 + 1e-9);
  assert.ok(have + (lim + 0.001) + 0.07 * (lim + 0.001) * (1 - lim - 0.001) > 1.01);
});
t("Tweede poging (BNB van vandaag): Kalshi 22¢ alsnog kopen i.p.v. terugverkopen voor 40¢", () => {
  const ch = chooseRehedge(31, 0.7718, L([0.22, 27.04], [0.23, 50]), KF, 1, L([0.40, 100]), ETH);
  assert.ok(ch.h && ch.h.filled === 27); // 27 à 22¢ binnen $1,01; 23¢ zou erboven komen → rest (4) terugverkopen
  assert.ok(ch.hedgeLoss < ch.unwindLoss);
  out.push(`    → alsnog kopen ${(ch.hedgeLoss * 100).toFixed(1)}¢/paar vs terugverkopen ${(ch.unwindLoss * 100).toFixed(1)}¢/aandeel`);
});
t("Tweede poging: te duur (> $1,01) → terugverkopen", () => {
  const ch = chooseRehedge(20, 0.5, L([0.56, 100]), KF, 1, L([0.49, 100]), ETH);
  assert.equal(ch.h, null);
});
t("Tweede poging: terugverkopen goedkoper → terugverkopen", () => {
  const ch = chooseRehedge(20, 0.5, L([0.505, 100]), KF, 1, L([0.499, 100]), ETH);
  assert.equal(ch.h, null);
});
t("Tweede poging: Polymarket-kant onder minimum (5) → terugverkopen", () => {
  const ch = chooseRehedge(3, 0.5, L([0.4, 100]), ETH, 5, L([0.45, 100]), KF);
  assert.equal(ch.h, null);
});
t("Afrekening met tweede poging: aantallen en uitbetaling kloppen", () => {
  const f3: Fill = { ...fill, pairs: 20, pairs_first: 0, k_shares: 0, k_cost: 0, k_fees: 0, k_levels: [], k_avg: 0,
    rehedge: { platform: "k", shares: 20, avg: 0.5, cost: 10, fees: 0.35, levels: L([0.5, 20]), delay_ms: 150, all_in: 0.9909, unwind_alt: 0.03 } };
  assert.deepEqual(holdings(f3), { pm: 20, k: 20 });
  const x = fillPnl(f3, "down", "no"); // Kalshi NO wint
  assert.equal(x.payout, 20);
  assert.equal(x.pnl, Number((20 - (9.4 + 0.04982 + 10 + 0.35)).toFixed(4)));
  const a = auditXc({ start_ts: "2026-11-30T10:45:00Z", end_ts: "2026-11-30T11:00:00Z", k_open: "2026-11-30T10:45:00Z", k_close: "2026-11-30T11:00:00Z", pm_fee_rate: 0.01, fills: [f3], status: "entered" });
  const bad = a.filter((c) => !c.ok); assert.equal(bad.length, 0, bad.map((b) => b.rule + ": " + b.detail).join("; "));
});
console.log(out.join("\n")); console.log(`\n${passed}/${out.filter((l) => /^[✓✗]/.test(l)).length} geslaagd`);
if (out.some((l) => l.startsWith("✗"))) process.exit(1);
