// BTC 5-minuten strategie: beslislogica met realistische orderboeken. Uitvoeren: npx tsx tests/btc5.test.ts
import assert from "node:assert/strict";
import { cfgOf, planFirst, planSecond } from "../supabase/functions/pm-xarb/btc5.ts";
import type { FeeModel, Level } from "../supabase/functions/pm-xarb/xmath.ts";

const FEE: FeeModel = { kind: "polymarket", rate: 0.05, exponent: 1 }; // feeSchedule van de echte BTC 5-min markt
const C = cfgOf({}); // standaard: $10, netto ≥ 2¢ per paar, marge 0,5¢, max eerste prijs 60¢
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
t("Jouw voorbeeld 50¢ + 48¢ = 98¢ → NIET kopen (na kosten verlies)", () => {
  const q = planSecond(L([0.48, 500]), 20, 0.50 * 20, 0.05 * 0.5 * 0.5 * 20, FEE, C);
  assert.ok(!q.ok);
  out.push(`    → ${q.reason}`);
});
t("50¢ + 45¢ = 95¢ → wel kopen (netto ≥ 2¢ per paar)", () => {
  const q = planSecond(L([0.45, 500]), 20, 0.50 * 20, 0.05 * 0.5 * 0.5 * 20, FEE, C);
  assert.ok(q.ok, q.reason);
  out.push(`    → paar ${(q.combined! * 100).toFixed(1)}¢, netto $${q.net!.toFixed(2)} (${(q.perPair! * 100).toFixed(2)}¢ per paar)`);
});
t("Grens: 50¢ + 46¢ → net te weinig (1,6¢ < 2¢)", () => {
  const q = planSecond(L([0.46, 500]), 20, 10, 0.25, FEE, C);
  assert.ok(!q.ok);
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

console.log(out.join("\n")); console.log(`\n${passed}/${out.filter((l) => /^[✓✗]/.test(l)).length} geslaagd`);
if (out.some((l) => l.startsWith("✗"))) process.exit(1);
