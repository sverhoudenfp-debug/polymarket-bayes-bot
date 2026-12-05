// Strategie 8: Polymarket US ↔ Gemini 15 min. Uitvoeren: npx tsx tests/xg15.test.ts
import assert from "node:assert/strict";
import { GM_FEE, gmEventTicker, gmSymbol, gmToBook, parseGmEvent } from "../supabase/functions/pm-xarb/gemini.ts";
import { auditXg, parsePriceToBeat, tfCfg, xgCfg } from "../supabase/functions/pm-xarb/xg15.ts";
import { planWithStake, usEventSlug, usMarketSlugGuess } from "../supabase/functions/pm-xarb/xu15.ts";
import { comboAllowed, type Fill, fillPnl, planCombo } from "../supabase/functions/pm-xarb/xc15.ts";
import { type FeeModel, type Level, simulateIOC, takerFee } from "../supabase/functions/pm-xarb/xmath.ts";

const L = (...xs: [number, number][]): Level[] => xs.map(([price, size]) => ({ price, size }));
let passed = 0; const out: string[] = [];
const t = (name: string, fn: () => void) => { try { fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };

t("Event-ticker en symbool volgen de eindtijd in UTC", () => {
  const end = Date.parse("2026-12-04T08:30:00Z");
  assert.equal(gmEventTicker("btc", end), "BTC15M2612040830");
  assert.equal(gmEventTicker("xrp", Date.parse("2027-01-01T00:00:00Z")), "XRP15M2701010000");
  assert.equal(gmSymbol("BTC15M2612040830"), "GEMI-BTC15M2612040830-UP");
});

t("5 minuten: juiste namen op beide platforms, 15 min onveranderd", () => {
  const start = Date.parse("2026-12-04T17:40:00Z"), end = start + 300_000;
  assert.equal(gmEventTicker("btc", end, 5), "BTC05M2612041745");
  assert.equal(usMarketSlugGuess("btc", start, 5), "cpc-btc-updown-5m-2026-12-04-1740z");
  assert.equal(usMarketSlugGuess("eth", start, 5), "cpceth-eth-updown-5m-2026-12-04-1740z");
  assert.equal(usEventSlug("btc", start), "btc-updown-15m-2026-12-04-1740z"); // strategie 6 ongewijzigd
  const c = xgCfg({}), c5 = tfCfg(c, {}, 5), c15 = tfCfg(c, {}, 15);
  assert.equal(c5.stopBefore, 60_000); assert.equal(c5.entryAfter, 10_000); assert.equal(c5.maxUsd, 20);
  assert.equal(c15.stopBefore, 120_000);
});

t("Startprijs Polymarket US ('price to beat') uit het event, alleen van de juiste ronde", () => {
  const start = Date.parse("2026-12-05T14:40:00Z");
  // ingekort echt antwoord van GetEventBySlug (5 min)
  const ev = { event: { slug: "btc-updown-5m-2026-12-05-1440z", markets: [{ slug: "cpc-btc-updown-5m-2026-12-05-1440z", assetPriceTerms: {
    marketType: "ASSET_PRICE_MARKET_TYPE_UP_DOWN", indexSymbol: "BRTI", horizon: "5m", windowStart: "2026-12-05T14:40:00Z", windowEnd: "2026-12-05T14:45:00Z",
    priceToBeat: { value: "42917.39", currency: "USD" } } }] } };
  assert.equal(parsePriceToBeat(ev, start), 42917.39);
  assert.equal(parsePriceToBeat(ev, start + 300_000), null); // andere ronde → niet gebruiken
  assert.equal(parsePriceToBeat({ event: { markets: [{}] } }, start), null); // nog niet vastgelegd
});

t("Echt Gemini-event inlezen (startprijs, index, venster)", () => {
  const ev = { ticker: "BTC15M2612040830", sourceDetails: { agency: "lukka", index: "LS-LRRR-XBTUSD" }, contracts: [{
    instrumentSymbol: "GEMI-BTC15M2612040830-UP", marketState: "open", expiryDate: "2026-12-04T08:30:00.000Z", effectiveDate: "2026-12-04T08:15:00.000Z",
    strike: { type: "reference", value: "50465.66", availableAt: "2026-12-04T08:15:00.000Z" } }] };
  const g = parseGmEvent(ev)!;
  assert.equal(g.symbol, "GEMI-BTC15M2612040830-UP"); assert.equal(g.target, 50465.66); assert.equal(g.index, "LS-LRRR-XBTUSD");
  assert.equal(g.open, "2026-12-04T08:15:00.000Z"); assert.equal(g.close, "2026-12-04T08:30:00.000Z");
  // startprijs nog niet bekend (volgende ronde)
  assert.equal(parseGmEvent({ ...ev, contracts: [{ ...ev.contracts[0], strike: { type: "reference", value: null } }] })!.target, null);
});

t("Orderboek: JA-boek → JA en NEE (NEE-prijs = 1 − JA-bieding)", () => {
  // echt antwoord van /v1/book (strings, {price, amount})
  const b = gmToBook([{ price: "0.96", amount: "10.0" }, { price: "0.94", amount: "100.0" }], [{ price: "0.99", amount: "5.0" }, { price: "0.98", amount: "150.0" }]);
  assert.deepEqual(b.yesAsks, L([0.98, 150], [0.99, 5]));
  assert.deepEqual(b.yesBids, L([0.96, 10], [0.94, 100]));
  assert.deepEqual(b.noAsks, L([0.04, 10], [0.06, 100]));
  assert.deepEqual(b.noBids, L([0.02, 150], [0.01, 5]));
  // WebSocket-vorm ([prijs, aantal]-paren)
  const w = gmToBook([["0.26", "5000"]], [["0.28", "3200"]]);
  assert.deepEqual(w.yesAsks, L([0.28, 3200])); assert.deepEqual(w.noAsks, L([0.74, 5000]));
});

t("Kosten Gemini: 0,07 × C × P × (1−P), naar boven op centen", () => {
  assert.equal(GM_FEE.kind, "kalshi");
  assert.equal(takerFee(GM_FEE, 100, 0.4), 1.68); // voorbeeld uit het tarievenblad van Gemini
  assert.equal(takerFee(GM_FEE, 100, 0.5), 1.75);
  assert.equal(takerFee(GM_FEE, 1, 0.5), 0.02); // 1,75¢ → 2¢
  assert.equal(simulateIOC(L([0.4, 100]), 100, 0.5, GM_FEE).fees, 1.68);
});

t("Startprijs-controle: alleen een combinatie zonder (groot) 'allebei verlies'-gebied", () => {
  const S = 50000; // CF-startprijs (Polymarket US)
  // Gemini-startprijs HOGER: UP-PM + NEE-Gemini is veilig, DOWN-PM + JA-Gemini niet (verliest beide tussen S en T)
  assert.equal(comboAllowed("pm_up_k_no", S, 50050, 0.0002).ok, true);
  assert.equal(comboAllowed("pm_down_k_yes", S, 50050, 0.0002).ok, false);
  // klein verschil (≤ 0,02%) mag allebei
  assert.equal(comboAllowed("pm_down_k_yes", S, 50008, 0.0002).ok, true);
  // onbekende startprijs: niet kopen
  assert.equal(comboAllowed("pm_up_k_no", null, 50000, 0.0002).ok, false);
});

t("Instellingen: $20 per ronde, groot gat tot $40, 0,02% marge", () => {
  const c = xgCfg({});
  assert.equal(c.maxUsd, 20); assert.equal(c.bigMaxUsd, 40); assert.equal(c.maxGapPct, 0.0002); assert.equal(c.maxCombined, 0.97);
  assert.equal(c.minNet, 0.005); assert.equal(c.stopBefore, 120_000); assert.equal(c.entryAfter, 15_000);
});

t("Plan met echte Gemini-kosten: 50¢ + 45¢ levert na kosten winst", () => {
  const c = xgCfg({ xu15_pm_rebate: 0 });
  const US: FeeModel = { kind: "pmus", theta: c.theta };
  const ps = planWithStake((b) => planCombo({ pm: L([0.5, 200]), k: L([0.45, 200]), pmFee: US, kFee: GM_FEE }, c, b, 1), c, 0, 100)!;
  assert.ok(ps && ps.plan.pairs > 0 && ps.plan.netPerPair > 0.005, `${ps?.plan.netPerPair}`);
  assert.ok(ps.budget <= 20);
});

t("Afwikkeling en regelcontrole spreken over Gemini", () => {
  const f: Fill = {
    at: "2026-12-04T08:20:00Z", combo: "pm_up_k_no", pairs: 10, pairs_first: 10, rehedge: null, pm_side: "up", k_side: "no",
    pm_shares: 10, pm_avg: 0.5, pm_cost: 5, pm_fees: 0.17, pm_levels: L([0.5, 10]),
    k_shares: 10, k_avg: 0.45, k_cost: 4.5, k_fees: 0.18, k_levels: L([0.45, 10]),
    unwind_shares: 0, unwind_proceeds: 0, unwind_fees: 0, combined: 0.95, net_expected: 0.15,
    limits: { max_combined: 0.97, min_net: 0.005, safety: 0.005 }, book_pm: [], book_k: [], k_delay_ms: 10, gap_zone: 0, simultaneous: true, pm_book_age_ms: 500,
  };
  // UP wint op PM US → +$10 uitbetaling
  assert.equal(fillPnl(f, "up", "yes").payout, 10);
  // platforms oneens in ons nadeel: PM US DOWN en Gemini JA → beide verliezen
  assert.equal(fillPnl(f, "down", "yes").payout, 0);
  const a = auditXg({ start_ts: "2026-12-04T08:15:00Z", end_ts: "2026-12-04T08:30:00Z", k_open: "2026-12-04T08:15:00.000Z", k_close: "2026-12-04T08:30:00.000Z", pm_fee_rate: 0.0695, k_fee_multiplier: 1, fills: [f], status: "entered", max_gap_pct: 0.0002 });
  assert.ok(a.length > 5);
  assert.ok(a.every((x) => !/Kalshi/.test(x.rule) && !/Kalshi/.test(x.detail)), a.map((x) => x.rule).join(" | "));
  assert.ok(a.some((x) => /Gemini/.test(x.rule)));
  assert.ok(a.find((x) => /Zelfde 15-minutenvenster/.test(x.rule))!.ok);
});

console.log(out.join("\n"));
console.log(`\n${passed}/${out.length} geslaagd`);
if (passed !== out.length) process.exit(1);
