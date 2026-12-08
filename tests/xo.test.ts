// Strategie 11 (test): OmenX ↔ Kalshi. Uitvoeren: npx tsx tests/xo.test.ts
import assert from "node:assert/strict";
import { omxFee, omxToBook } from "../supabase/functions/pm-xarb/omenx.ts";
import { auditXo, fillPnlOx, omxCommissionBack } from "../supabase/functions/pm-xarb/xo.ts";
import { type Fill, fillCost, fillPnl, kalshiLimit, planCombo } from "../supabase/functions/pm-xarb/xc15.ts";
import { xuCfg } from "../supabase/functions/pm-xarb/xu15.ts";
import { type Level, takerFee, unitFee } from "../supabase/functions/pm-xarb/xmath.ts";

const L = (...xs: [number, number][]): Level[] => xs.map(([price, size]) => ({ price, size }));
let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };
const kFee = { kind: "kalshi" as const, rate: 0.07, multiplier: 1 };

t("Orderboek OmenX: Up = aanbod; Down = 1 − Up-bod (zelfde aantal), echte API-vorm", () => {
  const j = { code: 0, data: { viewOutcomeSide: "YES", bids: [{ price: 0.351, amount: 956, cumulative: 956 }, { price: 0.34, amount: 10, cumulative: 966 }],
    asks: [{ price: 0.44, amount: 5, cumulative: 5 }, { price: 0.439, amount: 691, cumulative: 696 }] } };
  const b = omxToBook(j);
  assert.deepEqual(b.up.asks, L([0.439, 691], [0.44, 5]));
  assert.deepEqual(b.down.asks, L([0.649, 956], [0.66, 10]));
  assert.deepEqual(b.down.bids, L([0.561, 691], [0.56, 5]));
});

t("Kosten OmenX: 0,4% van het bedrag + 5% van de mogelijke winst (voorzichtig vooraf)", () => {
  const f = omxFee();
  // 100 aandelen à 40¢: 0,004 × 40 = 0,16 + 0,05 × 60 = 3,00 → $3,16
  assert.equal(takerFee(f, 100, 0.4), 3.16);
  assert.ok(Math.abs(unitFee(f, 0.4)! - 0.0316) < 1e-12);
});

t("Plan: OmenX-kosten tellen mee; paar van 95¢ met deze kosten is GEEN kans meer", () => {
  const c = { ...xuCfg({}), maxUsd: 50, bigMaxUsd: 50 };
  const p = planCombo({ pm: L([0.45, 100]), k: L([0.5, 100]), pmFee: omxFee(), kFee }, c, 50, 1);
  assert.equal(p.pairs, 0);
  const p2 = planCombo({ pm: L([0.30, 100]), k: L([0.55, 100]), pmFee: omxFee(), kFee }, c, 50, 1);
  assert.ok(p2.pairs > 0);
});

const fill = (o: Partial<Fill> = {}): Fill => ({
  at: "2026-12-08T12:00:20Z", combo: "pm_up_k_no", pairs: 10, pairs_first: 10, rehedge: null, pm_side: "up", k_side: "no",
  pm_shares: 10, pm_avg: 0.3, pm_cost: 3, pm_fees: takerFee(omxFee(), 10, 0.3)!, pm_levels: L([0.3, 10]),
  k_shares: 10, k_avg: 0.55, k_cost: 5.5, k_fees: takerFee(kFee, 10, 0.55)!, k_levels: L([0.55, 10]),
  unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0, k_unwind_shares: 0, k_unwind_proceeds: 0, k_unwind_fees: 0,
  simultaneous: true, pm_delay_ms: 100, combined: 0.85, net_expected: 0, limits: { max_combined: 0.97, min_net: 0.01, safety: 0.005 },
  book_pm: [], book_k: [], k_delay_ms: 120, gap_zone: 0, ...o,
} as Fill);

t("Uitslag: OmenX wint → 5% blijft ingehouden; OmenX verliest → 5% komt terug", () => {
  const f = fill();
  const win = fillPnlOx(f, "up", "yes", 0.05), lose = fillPnlOx(f, "down", "no", 0.05);
  assert.equal(win.back, 0);
  assert.equal(win.pnl, fillPnl(f, "up", "yes").pnl);
  // 5% × (1 − 0,30) × 10 = 0,35
  assert.equal(omxCommissionBack(f, 0.05, true), 0.35);
  assert.equal(lose.back, 0.35);
  assert.equal(lose.pnl, Math.round((fillPnl(f, "down", "no").pnl + 0.35) * 1e4) / 1e4);
  // klopt met de echte afrekening van OmenX: winst 10 × 0,70 = 7, min 5% = 0,35
  assert.ok(Math.abs(win.payout - 10) < 1e-9);
  assert.ok(Math.abs(win.pnl - (10 - fillCost(f))) < 1e-4);
});

t("Platforms oneens (beide verliezen): uitbetaling 0, 5% komt terug", () => {
  const f = fill();
  const x = fillPnlOx(f, "down", "yes", 0.05);
  assert.equal(x.payout, 0);
  assert.ok(Math.abs(x.pnl - (-fillCost(f) + 0.35)) < 1e-4);
});

t("Kalshi-koopgrens houdt rekening met de OmenX-kosten (incl. 5%)", () => {
  const c = xuCfg({});
  const lim = kalshiLimit(0.3, unitFee(omxFee(), 0.3)!, 0.3, c, 1);
  assert.ok(lim > 0 && lim < 0.97 - 0.3);
  // limiet + kosten + OmenX-deel laat nog ≥ minimale winst over
  const all = 0.3 + unitFee(omxFee(), 0.3)! + lim + unitFee(kFee, lim)!;
  assert.ok(all <= 1 - c.minNet + 1e-6, `paar ${all}`);
});

t("Controle (audit): alle regels groen voor een nette trade + afgewikkelde ronde", () => {
  const f = fill(); f.net_expected = Math.round((f.pairs - fillCost(f)) * 1e4) / 1e4;
  const x = fillPnlOx(f, "down", "no", 0.05);
  const r = { status: "settled", fills: [f], pm_fee_rate: 0.004, k_fee_multiplier: 1, start_ts: "2026-12-08T12:00:00Z", end_ts: "2026-12-08T12:15:00Z",
    k_open: "2026-12-08T12:00:00Z", k_close: "2026-12-08T12:15:00Z", pm_winner: "down", k_result: "no", payout: x.payout, pnl: x.pnl, mismatch: false,
    pm_open_price: 90000, k_target: 90010 };
  const a = auditXo(r);
  const bad = a.filter((c) => !c.ok);
  assert.equal(bad.length, 0, JSON.stringify(bad));
  assert.ok(a.some((c) => c.rule.startsWith("#1 Kosten OmenX")));
  assert.ok(!a.some((c) => /Polymarket/.test(c.rule)));
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
