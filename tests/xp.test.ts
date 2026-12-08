// Strategie 10 (test): Polymarket ↔ predict.fun, en OmenX meekijken. Uitvoeren: npx tsx tests/xp.test.ts
import assert from "node:assert/strict";
import { parsePfRound, pfFee, pfSeries, pfToBook } from "../supabase/functions/pm-xarb/predictfun.ts";
import { auditXp, bufferCheck, fillPnlPf, gapCheck, legLimit, xpCfg } from "../supabase/functions/pm-xarb/xp.ts";
import { pfBuffer } from "../app/strategies.ts";
import { omxNet, parseOmxRounds } from "../supabase/functions/pm-xarb/omenx.ts";
import { xuCfg } from "../supabase/functions/pm-xarb/xu15.ts";
import { comboAllowed, type Fill, fillCost, rehedgeLimit } from "../supabase/functions/pm-xarb/xc15.ts";
import { type Level, takerFee, unitFee } from "../supabase/functions/pm-xarb/xmath.ts";

const L = (...xs: [number, number][]): Level[] => xs.map(([price, size]) => ({ price, size }));
let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

t("Reeksnamen predict.fun", () => {
  assert.equal(pfSeries("btc", 5), "btc-updown-5m");
  assert.equal(pfSeries("eth", 15), "eth-updown-15m");
});

t("Kosten predict.fun: docs-voorbeeld (200 bps, 100 aandelen à 0,50 → $1) en voorzichtig ÷ p bij kopen", () => {
  // docs: fee = 0,02 × min(0,5; 0,5) × 100 = $1 in USDT-waarde; bij kopen ingehouden als 1/0,5 = 2 aandelen → voorzichtig $2
  assert.equal(takerFee(pfFee(200), 100, 0.5), 2);
  // boven 50¢ is min(p, 1−p) = 1−p
  assert.equal(takerFee(pfFee(200), 100, 0.8), Math.round(100 * 0.02 * 0.2 / 0.8 * 1e5) / 1e5);
  assert.ok(Math.abs(unitFee(pfFee(200), 0.3)! - 0.02) < 1e-12);
});

t("Orderboek predict.fun: [prijs, aantal]-paren; DOWN = 1 − bod; ook als Up niet indexSet 1 is", () => {
  const j = { success: true, data: { asks: [[0.492, 30], [0.493, 20]], bids: [[0.491, 300], [0.49, 13]] } };
  const b = pfToBook(j, true);
  assert.deepEqual(b.yesAsks, L([0.492, 30], [0.493, 20]));
  assert.deepEqual(b.noAsks, L([0.509, 300], [0.51, 13]));
  const f = pfToBook(j, false);
  assert.deepEqual(f.yesAsks, L([0.509, 300], [0.51, 13])); // Up = de andere uitkomst
  assert.deepEqual(f.noAsks, L([0.492, 30], [0.493, 20]));
});

t("Ronde predict.fun: venster, startprijs, kosten, uitslag en 50/50", () => {
  const c = { slug: "btc-updown-5m-1796725200", startsAt: "2026-12-08T10:20:00.000Z", endsAt: "2026-12-08T10:25:00.000Z", variantData: { startPrice: 47587.15 },
    markets: [{ id: 77, feeRateBps: 200, outcomes: [{ name: "Up", indexSet: 1, status: null }, { name: "Down", indexSet: 2, status: null }] }] };
  const p = parsePfRound(c)!;
  assert.equal(p.id, "77"); assert.equal(p.feeBps, 200); assert.equal(p.startPrice, 47587.15); assert.equal(p.upIsYes, true);
  assert.equal(p.end - p.start, 300_000); assert.equal(p.result, null);
  const won = parsePfRound({ ...c, markets: [{ ...c.markets[0], outcomes: [{ name: "Up", indexSet: 1, status: "LOST" }, { name: "Down", indexSet: 2, status: "WON" }] }] })!;
  assert.equal(won.result, "no");
  const tie = parsePfRound({ ...c, markets: [{ ...c.markets[0], outcomes: [{ name: "Up", indexSet: 1, status: "WON" }, { name: "Down", indexSet: 2, status: "WON" }] }] })!;
  assert.equal(tie.result, "tie");
});

t("Uitbetaling: gelijke uitslag = $1 per paar; 50/50 op predict.fun = half; oneens kan verlies geven", () => {
  const f = { combo: "pm_up_k_no", pairs: 10, pm_side: "up", k_side: "no", pm_shares: 10, pm_avg: 0.45, pm_cost: 4.5, pm_fees: 0, pm_levels: [],
    k_shares: 10, k_avg: 0.5, k_cost: 5, k_fees: 0, k_levels: [], unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0 } as unknown as Fill;
  assert.equal(fillPnlPf(f, "up", "yes").payout, 10);   // PM Up wint
  assert.equal(fillPnlPf(f, "down", "no").payout, 10);  // predict.fun Down wint
  assert.equal(fillPnlPf(f, "up", "tie").payout, 15);   // PM wint + 50/50
  assert.equal(fillPnlPf(f, "down", "yes").payout, 0);  // ONEENS: beide verliezen
  assert.equal(fillPnlPf(f, "down", "yes").pnl, -fillCost(f));
});

t("Regels exact die van strategie 6; limiet predict.fun-kant rekent met hun kosten", () => {
  const c = xpCfg({}, 15, 100), six = xuCfg({});
  assert.equal(c.maxCombined, six.maxCombined); assert.equal(c.minNet, six.minNet); assert.equal(c.safety, six.safety); assert.equal(c.stopBefore, six.stopBefore);
  const k = legLimit(0.45, 0.012, 0.55, c, pfFee(200));
  assert.ok(0.45 + k <= c.maxCombined + 1e-9);
  assert.ok(1 - 0.45 - 0.012 - k - unitFee(pfFee(200), k)! - c.safety >= -1e-9);
  assert.equal(xpCfg({}, 5, 100).stopBefore, 60_000);
  // tweede poging gebruikt ook de predict.fun-kosten (niet 0)
  assert.ok(rehedgeLimit(0.5, pfFee(200)) < rehedgeLimit(0.5, { kind: "none", label: "" }));
});

t("OmenX: rondes uit hun eigen API en geschatte netto winst per paar", () => {
  const j = { code: 0, data: { items: [{ eventId: "E1", marketId: "E1_X", roundStartTime: 1796726100000, endTime: 1796726400000, effectiveStatus: "TRADING",
    underlying: { open: 1443.93 }, outcomes: [{ side: "YES", displayPrice: 0.99 }, { side: "NO", displayPrice: 0.01 }] }] } };
  const r = parseOmxRounds(j)[0];
  assert.equal(r.up, 0.99); assert.equal(r.down, 0.01); assert.equal(r.end - r.start, 300_000);
  // 45¢ PM + 50¢ OmenX: kosten 0,45 + 0,5×1,004 = 0,952; slechtste uitbetaling 1 − 5% × 0,5 = 0,975 → +2,3¢
  assert.equal(omxNet(0.45, 0, 0.5), 0.023);
});

t("Startprijs-controle: BTC $3 verschil mag, $21,80 (zoals de verliesronde van 13:30) niet; onbekend = niet kopen", () => {
  assert.equal(gapCheck(47500, 47503, 0.00008).ok, true);
  const bad = gapCheck(47424.17, 47445.97, 0.00008);
  assert.equal(bad.ok, false);
  assert.ok(Math.abs(bad.gap! - 21.8) < 0.01);
  assert.equal(gapCheck(null, 47500, 0.00008).ok, false);
  // zelfde percentage bij ETH: $1.455 × 0,008% ≈ $0,12
  assert.equal(gapCheck(1455.37, 1455.47, 0.00008).ok, true);
  assert.equal(gapCheck(1455.37, 1455.60, 0.00008).ok, false);
  assert.equal(xpCfg({}, 15, 100).maxGapPct, 0.00008);
});

t("Per combinatie: predict.fun $24,59 hoger → DOWN PM + UP predict.fun geblokkeerd, UP PM + DOWN predict.fun mag", () => {
  const S = 47056.34, T = 47080.935, mx = 0.00008;
  assert.equal(comboAllowed("pm_down_k_yes", S, T, mx).ok, false);
  const up = comboAllowed("pm_up_k_no", S, T, mx);
  assert.equal(up.ok, true);
  assert.equal(up.zone, 0);
  // omgekeerd (predict.fun lager) → andersom
  assert.equal(comboAllowed("pm_up_k_no", T, S, mx).ok, false);
  assert.equal(comboAllowed("pm_down_k_yes", T, S, mx).ok, true);
  // klein verschil ($3) → beide mogen
  assert.equal(comboAllowed("pm_down_k_yes", 47500, 47503, mx).ok, true);
});

t("Buffer-regel: predict.fun $30 hoger → UP PM + DOWN P mag, DOWN PM + UP P nooit", () => {
  const S = 47000, T = 47030, mb = 0.0002; // nodig ≥ $9,40
  const u = bufferCheck("pm_up_k_no", S, T, mb), d = bufferCheck("pm_down_k_yes", S, T, mb);
  assert.equal(u.ok, true); assert.ok(Math.abs(u.bufferUsd! - 30) < 1e-9); assert.ok(Math.abs(u.needUsd! - 9.4) < 1e-9);
  assert.equal(d.ok, false); assert.match(d.why, /beide kanten/);
});

t("Buffer-regel: startprijzen bijna gelijk ($2) → beide combinaties overgeslagen (het risicovolle geval)", () => {
  const S = 47000, T = 47002, mb = 0.0002;
  assert.equal(bufferCheck("pm_up_k_no", S, T, mb).ok, false);
  assert.equal(bufferCheck("pm_down_k_yes", S, T, mb).ok, false);
  assert.match(bufferCheck("pm_up_k_no", S, T, mb).why, /buffer \$2\.00 < nodig \$9\.40/);
  // precies op de grens mag
  assert.equal(bufferCheck("pm_up_k_no", 47000, 47009.4, mb).ok, true);
  // onbekende startprijs → niet kopen
  assert.equal(bufferCheck("pm_up_k_no", null, 47000, mb).ok, false);
});

t("Buffer-regel: zelfde percentage voor ETH en BNB; omgekeerd verschil draait het om", () => {
  assert.equal(bufferCheck("pm_up_k_no", 1434, 1434.75, 0.0002).ok, true);   // $0,75 ≥ $0,29
  assert.equal(bufferCheck("pm_up_k_no", 1434, 1434.2, 0.0002).ok, false);   // $0,20 < $0,29
  assert.equal(bufferCheck("pm_up_k_no", 443.8, 444.02, 0.0002).ok, true);   // BNB $0,22 ≥ $0,09
  assert.equal(bufferCheck("pm_down_k_yes", 47030, 47000, 0.0002).ok, true);
  assert.equal(bufferCheck("pm_up_k_no", 47030, 47000, 0.0002).ok, false);
});

t("Dashboard rekent precies hetzelfde als de bot", () => {
  for (const [S, T] of [[47000, 47030], [47000, 47002], [47030, 47000], [1434, 1434.2], [443.8, 444.02]] as [number, number][]) {
    for (const c of ["pm_up_k_no", "pm_down_k_yes"] as const) assert.equal(pfBuffer(c, S, T, 0.0002).ok, bufferCheck(c, S, T, 0.0002).ok, `${c} ${S}/${T}`);
  }
});

t("Instelling: standaard 0,02%; onzin-waarde valt terug op standaard", () => {
  assert.equal(xpCfg({}, 5, 100).minBuffer, 0.0002);
  assert.equal(xpCfg({ xp_min_buffer_pct: 0.0003 }, 15, 100).minBuffer, 0.0003);
  assert.equal(xpCfg({ xp_min_buffer_pct: 7 }, 15, 100).minBuffer, 0.0002);
});

t("Controle per trade: buffer-regel groen bij genoeg buffer, rood als er toch zonder buffer gekocht zou zijn", () => {
  const f = { at: "2026-12-08T16:00:30Z", combo: "pm_up_k_no", pm_side: "up", k_side: "no", pairs: 10, pairs_first: 10, rehedge: null,
    pm_shares: 10, pm_avg: 0.4, pm_cost: 4, pm_fees: 0.024, pm_levels: [{ price: 0.4, size: 10 }],
    k_shares: 10, k_avg: 0.5, k_cost: 5, k_fees: 0.2, k_levels: [{ price: 0.5, size: 10 }],
    unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0, k_unwind_shares: 0, k_unwind_proceeds: 0, k_unwind_fees: 0,
    simultaneous: true, pm_delay_ms: 20, k_delay_ms: 390, combined: 0.9, net_expected: 0.776, gap_zone: 0,
    limits: { max_combined: 0.97, min_net: 0.005, safety: 0.005 }, book_pm: [], book_k: [] } as unknown as Fill;
  const base = { fills: [f], pm_open_price: 47000, k_target: 47030, min_buffer_pct: 0.0002, start_ts: "2026-12-08T16:00:00Z", end_ts: "2026-12-08T16:05:00Z", k_open: "2026-12-08T16:00:00Z", k_close: "2026-12-08T16:05:00Z", tf: 5, k_fee_multiplier: 200, pm_fee_rate: 0.01 };
  const rule = (r: Record<string, unknown>) => auditXp(r).find((c) => /Startprijzen/.test(c.rule))!;
  assert.equal(rule(base).ok, true);
  assert.match(rule(base).rule, /buffer/);
  assert.equal(rule({ ...base, k_target: 47002 }).ok, false);
  // trades van vóór elke regel blijven groen (eerlijk: toen bestond de regel nog niet)
  assert.equal(rule({ ...base, min_buffer_pct: null, max_gap_pct: null }).ok, true);
});

t("Controle toont eerlijk als de bot met een verkeerd opgehaalde startprijs kocht", () => {
  const f = { at: "2026-12-08T16:26:00Z", combo: "pm_up_k_no", pm_side: "up", k_side: "no", pairs: 10, pairs_first: 10, rehedge: null,
    pm_shares: 10, pm_avg: 0.4, pm_cost: 4, pm_fees: 0.024, pm_levels: [{ price: 0.4, size: 10 }], k_shares: 10, k_avg: 0.5, k_cost: 5, k_fees: 0.2, k_levels: [{ price: 0.5, size: 10 }],
    unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0, k_unwind_shares: 0, simultaneous: true, pm_delay_ms: 20, k_delay_ms: 390, combined: 0.9, net_expected: 0.776, gap_zone: 0,
    limits: { max_combined: 0.97, min_net: 0.005, safety: 0.005 }, book_pm: [], book_k: [] } as unknown as Fill;
  // de echte zaak van 17:25: officieel 46393,29 vs 46393,685 → buffer $0,39 → rood, met de verkeerde prijs erbij
  const r = { fills: [f], pm_open_price: 46393.29, pm_open_wrong: 46368.73, k_target: 46393.685, min_buffer_pct: 0.0002, start_ts: "2026-12-08T16:25:00Z", end_ts: "2026-12-08T16:30:00Z", k_open: "2026-12-08T16:25:00Z", k_close: "2026-12-08T16:30:00Z", tf: 5, k_fee_multiplier: 200, pm_fee_rate: 0.05 };
  const c = auditXp(r).find((x) => /Startprijzen/.test(x.rule))!;
  assert.equal(c.ok, false);
  assert.match(c.detail, /46368\.73/);
  assert.match(c.detail, /verkeerd opgehaald/);
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
