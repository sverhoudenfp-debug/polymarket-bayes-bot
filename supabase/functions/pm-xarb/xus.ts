// Strategie 6 · deel 2 — Polymarket US ↔ Kalshi: ALLE markten (geen sport) die binnen 48 uur sluiten. ALTIJD paper.
//
// Wat er binnen 48 uur op Polymarket US (zonder sport) te koop is, zijn vrijwel alleen vaste, steeds terugkerende
// markten: cryptoprijs op een tijdstip ("BTC ≥ $60.500 om 11:00 ET"), cryptoprijs binnen een bandbreedte, en de
// hoogste/laagste temperatuur in een stad. Kalshi heeft precies dezelfde soorten. Daarom koppelt deze strategie
// ZONDER AI, maar met harde regels per markt:
//   - dezelfde meetbron (CF Benchmarks-index / NWS-klimaatrapport) en hetzelfde meetstation;
//   - hetzelfde meetmoment (tot op de minuut) of dezelfde dag;
//   - dezelfde meetmethode (gemiddelde van 60 seconden) en dezelfde afronding;
//   - EXACT dezelfde voorwaarde: beide markten worden omgerekend naar "welke uitslagen betalen JA uit"
//     (bv. Kalshi "> 60.499,99" = Polymarket US "≥ 60.500" bij afronding op centen). Alleen als die verzameling
//     precies gelijk is (of precies het omgekeerde) is het dezelfde vraag.
// Daarna precies de uitvoering van strategie 4/6: verse orderboeken, 2 prijscontroles achter elkaar, beide orders
// tegelijk (IOC), tweede poging, echte kosten van beide platforms.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Agent } from "./agent.ts";
import { short } from "./agent.ts";
import { kalshiBook, kalshiBooks, kalshiEventMarkets, kalshiFeeModel, kalshiMarket, kalshiSeries, type KBook } from "./kalshi.ts";
import { bankersCent, type FeeModel, type Level, planPairs, simulateIOC, simulateSell, takerFee } from "./xmath.ts";
import { chooseRehedge, levelsUsed, type Rehedge, REHEDGE_CAP } from "./xc15.ts";
import { fresh, usBooks, usResult, usTheta, type PBook } from "./xu15.ts";

// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
const GW = "https://gateway.polymarket.us";
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

export const xusCfg = (s: S) => ({
  maxCombined: Number(s.xus_max_combined ?? 0.97), minNet: Number(s.xus_min_net_per_pair ?? 0.01), minRoi: Number(s.xus_min_roi ?? 0.01),
  safety: Number(s.xus_safety_margin ?? 0.005), maxUsd: Number(s.xus_max_usd_per_group ?? 20), maxHours: Number(s.xus_max_hours ?? 48),
  theta: usTheta(s, s.xus_pm_theta ?? s.xu15_pm_theta), stopBeforeSec: Number(s.xus_stop_before_sec ?? 60),
  maxOpen: Number(s.xus_max_open_groups ?? 8), maxPerPair: Number(s.xus_max_groups_per_pair ?? 2), maxSlippage: 0.03,
  bankroll: Number(s.xus_bankroll ?? 100), resetAt: String(s.xus_reset_at ?? "1970-01-01"),
});
export type XusCfg = ReturnType<typeof xusCfg>;

// ---------------------------------------------------------------- pure regels (getest in tests/xus.test.ts)

/** Gesloten interval van uitslagen die JA uitbetalen, op het raster van mogelijke uitslagen (stap g). */
export type Iv = { lo: number; hi: number };
const ceilG = (x: number, g: number) => r6(Math.ceil(x / g - 1e-7) * g);
const floorG = (x: number, g: number) => r6(Math.floor(x / g + 1e-7) * g);

/** Kalshi-voorwaarde (strike_type + floor/cap) → interval. */
export function kalshiIv(m: { strike_type?: string; floor_strike?: unknown; cap_strike?: unknown }, g: number): Iv | null {
  const f = Number(m.floor_strike), c = Number(m.cap_strike);
  switch (m.strike_type) {
    case "greater": return Number.isFinite(f) ? { lo: r6(floorG(f, g) + g), hi: Infinity } : null;
    case "greater_or_equal": return Number.isFinite(f) ? { lo: ceilG(f, g), hi: Infinity } : null;
    case "less": return Number.isFinite(c) ? { lo: -Infinity, hi: r6(ceilG(c, g) - g) } : null;
    case "less_or_equal": return Number.isFinite(c) ? { lo: -Infinity, hi: floorG(c, g) } : null;
    case "between": return Number.isFinite(f) && Number.isFinite(c) ? { lo: ceilG(f, g), hi: floorG(c, g) } : null;
    default: return null;
  }
}
const eqN = (a: number, b: number, g: number) => (a === b) || Math.abs(a - b) < g / 2;
export const sameIv = (a: Iv, b: Iv, g: number) => eqN(a.lo, b.lo, g) && eqN(a.hi, b.hi, g);
/** Precies het omgekeerde (alleen bij halve lijnen): a = [x, ∞) en b = (−∞, x − g], of andersom. */
export const oppositeIv = (a: Iv, b: Iv, g: number) =>
  (a.hi === Infinity && b.lo === -Infinity && eqN(b.hi + g, a.lo, g)) || (a.lo === -Infinity && b.hi === Infinity && eqN(a.hi + g, b.lo, g));
export const ivText = (v: Iv, unit = "$") => v.lo === -Infinity ? `≤ ${unit}${v.hi}` : v.hi === Infinity ? `≥ ${unit}${v.lo}` : `${unit}${v.lo} t/m ${unit}${v.hi}`;

/** Temperatuurmarkt op Polymarket US uit de slug: tc-temp-<stad><high|low>-<datum>-<gteAltB|ltA|gteA>f. */
export function usTemp(slug: string): { code: string; hl: "high" | "low"; date: string; iv: Iv } | null {
  const m = slug.match(/^tc-temp-([a-z]+?)(high|low)-(\d{4}-\d{2}-\d{2})-(?:gte(\d+)lt(\d+)|lt(\d+)|gte(\d+))f$/);
  if (!m) return null;
  const iv: Iv = m[4] ? { lo: Number(m[4]), hi: Number(m[5]) } : m[6] ? { lo: -Infinity, hi: Number(m[6]) - 1 } : { lo: Number(m[7]), hi: Infinity };
  return { code: m[1], hl: m[2] as "high" | "low", date: m[3], iv };
}
/** Polymarket US-stadcode → Kalshi-series (hoogste / laagste temperatuur). */
export const TEMP_SERIES: Record<string, { high?: string; low?: string; city: string }> = {
  nyc: { high: "KXHIGHNY", low: "KXLOWTNYC", city: "New York" }, mdw: { high: "KXHIGHCHI", low: "KXLOWTCHI", city: "Chicago" },
  lax: { high: "KXHIGHLAX", low: "KXLOWTLAX", city: "Los Angeles" }, mia: { high: "KXHIGHMIA", low: "KXLOWTMIA", city: "Miami" },
  aus: { high: "KXHIGHAUS", low: "KXLOWTAUS", city: "Austin" }, phl: { high: "KXHIGHPHIL", low: "KXLOWTPHIL", city: "Philadelphia" },
  sfo: { high: "KXHIGHTSFO", low: "KXLOWTSFO", city: "San Francisco" }, sea: { high: "KXHIGHTSEA", low: "KXLOWTSEA", city: "Seattle" },
  den: { high: "KXHIGHDEN", low: "KXLOWTDEN", city: "Denver" }, bos: { high: "KXHIGHTBOS", low: "KXLOWTBOS", city: "Boston" },
  atl: { high: "KXHIGHTATL", low: "KXLOWTATL", city: "Atlanta" }, dal: { high: "KXHIGHTDAL", low: "KXLOWTDAL", city: "Dallas" },
  hou: { high: "KXHIGHTHOU", low: "KXLOWTHOU", city: "Houston" }, phx: { high: "KXHIGHTPHX", low: "KXLOWTPHX", city: "Phoenix" },
};
/** Kalshi-cryptoseries per munt: drempel ("≥ X om tijdstip") en bandbreedte. */
export const CRYPTO_SERIES: Record<string, { above: string; range: string[] }> = {
  btc: { above: "KXBTCD", range: ["KXBTC"] }, eth: { above: "KXETHD", range: ["KXETH"] },
  sol: { above: "KXSOLD", range: ["KXSOL", "KXSOLE"] }, xrp: { above: "KXXRPD", range: ["KXXRP"] },
};
/** Kalshi-datumcode: 26DEC01 (dag) of 26DEC0117 (dag + uur in ET). */
export function kDate(ms: number, withHour: boolean): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "2-digit", month: "numeric", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}${MON[Number(p.month) - 1]}${p.day}${withHour ? p.hour : ""}`;
}

export type Check = { rule: string; ok: boolean; detail: string };
const decimalsIn = (t: string): number | null => {
  const m = t.match(/nearest\s+(\w+)\s+decimal/i);
  if (!m) return null;
  const w: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
  return /^\d+$/.test(m[1]) ? Number(m[1]) : w[m[1].toLowerCase()] ?? null;
};

/** Regelcontrole cryptoprijs: zelfde index, meetmethode, afronding, tijdstip en voorwaarde. */
export function cryptoChecks(pmDesc: string, kRules: string, pmEnd: number, kClose: number, ivUs: Iv, ivK: Iv, g: number, rel: "same" | "opposite" | null, kRoundDigits: number | null = null): Check[] {
  const out: Check[] = [];
  const cf = (t: string) => /cf benchmarks/i.test(t);
  out.push({ rule: "Zelfde prijsbron (CF Benchmarks)", ok: cf(pmDesc) && cf(kRules), detail: `PM US: ${cf(pmDesc) ? "CF Benchmarks" : "?"} · Kalshi: ${cf(kRules) ? "CF Benchmarks" : "?"}` });
  const avg = (t: string) => /\b60\b/.test(t) && /average/i.test(t);
  out.push({ rule: "Zelfde meting (gemiddelde van 60 s)", ok: avg(pmDesc) && avg(kRules), detail: `PM US ${avg(pmDesc) ? "✓" : "?"} · Kalshi ${avg(kRules) ? "✓" : "?"}` });
  // Kalshi noemt de afronding soms alleen in het veld custom_strike.round_digits (niet in de tekst)
  const dp = decimalsIn(pmDesc), dk = decimalsIn(kRules) ?? (kRoundDigits !== null && Number.isFinite(kRoundDigits) ? kRoundDigits : null);
  out.push({ rule: "Zelfde afronding", ok: dp !== null && dp === dk, detail: `PM US ${dp ?? "?"} · Kalshi ${dk ?? "?"} decimalen` });
  const dt = Math.abs(pmEnd - kClose) / 1000;
  out.push({ rule: "Zelfde meetmoment", ok: Number.isFinite(dt) && dt <= 60, detail: `${new Date(pmEnd).toISOString().slice(11, 16)} vs ${new Date(kClose).toISOString().slice(11, 16)} UTC` });
  out.push({ rule: "Zelfde voorwaarde", ok: rel !== null, detail: `PM US JA ⇔ ${ivText(ivUs)} · Kalshi JA ⇔ ${ivText(ivK)}${rel === "opposite" ? " (precies omgekeerd)" : ""}` });
  void g;
  return out;
}

/** Regelcontrole temperatuur: zelfde rapport, station, dag en voorwaarde. */
export function tempChecks(pmDesc: string, kRules: string, pmDate: string, kEventDate: string | null, ivUs: Iv, ivK: Iv, rel: "same" | "opposite" | null): Check[] {
  const out: Check[] = [];
  const nws = (t: string) => /climatolog|national weather service|\bNWS\b/i.test(t);
  out.push({ rule: "Zelfde bron (NWS-klimaatrapport)", ok: nws(pmDesc) && nws(kRules), detail: `PM US ${nws(pmDesc) ? "✓" : "?"} · Kalshi ${nws(kRules) ? "✓" : "?"}` });
  // station: naam vóór "(KXXX)" in de PM-tekst, bv. "Central Park", "Chicago Midway Airport"
  const st = pmDesc.match(/recorded at ([^(]+?)\s*\((K[A-Z]{3})\)/);
  const name = (st?.[1] ?? "").replace(/\b(international|airport|intl)\b/gi, "").replace(/-/g, " ").trim();
  const words = name.split(/\s+/).filter((w) => w.length > 2);
  const kn = kRules.replace(/-/g, " ").toLowerCase();
  const stOk = !!st && (kn.includes(st[2].toLowerCase()) || (words.length > 0 && words.every((w) => kn.includes(w.toLowerCase()))));
  out.push({ rule: "Zelfde meetstation", ok: stOk, detail: `${st?.[1] ?? "?"} (${st?.[2] ?? "?"})` });
  out.push({ rule: "Zelfde dag", ok: !!kEventDate && kEventDate === pmDate, detail: `PM US ${pmDate} · Kalshi ${kEventDate ?? "?"}` });
  out.push({ rule: "Zelfde voorwaarde", ok: rel !== null, detail: `PM US JA ⇔ ${ivText(ivUs, "")}° · Kalshi JA ⇔ ${ivText(ivK, "")}°${rel === "opposite" ? " (precies omgekeerd)" : ""}` });
  return out;
}

export const relationOf = (a: Iv, b: Iv, g: number): "same" | "opposite" | null => sameIv(a, b, g) ? "same" : oppositeIv(a, b, g) ? "opposite" : null;

/** Kalshi-event-datum (26DEC01 → 2026-12-01). */
export function kEventDate(eventTicker: string): string | null {
  const m = eventTicker.match(/-(\d{2})([A-Z]{3})(\d{2})/);
  if (!m) return null;
  const mi = MON.indexOf(m[2]);
  return mi < 0 ? null : `20${m[1]}-${String(mi + 1).padStart(2, "0")}-${m[3]}`;
}

// ---------------------------------------------------------------- uitvoering: bewijs + uitkomst (puur)

export type XFill = {
  at: string; combo: string; us_side: "yes" | "no"; k_side: "yes" | "no"; pairs: number; pairs_first: number;
  us_shares: number; us_avg: number; us_cost: number; us_fees: number; us_levels: Level[];
  k_shares: number; k_avg: number; k_cost: number; k_fees: number; k_levels: Level[];
  rehedge: Rehedge | null; rehedge_note?: string;
  unwind: { platform: "us" | "k"; shares: number; proceeds: number; fees: number } | null;
  us_book_age_ms: number | null; send_ms: { us: number; k: number };
  combined: number; net_expected: number; limits: { max_combined: number; min_net: number; safety: number };
};
export const xCost = (f: XFill) => f.us_cost + f.us_fees + f.k_cost + f.k_fees + (f.rehedge ? f.rehedge.cost + f.rehedge.fees : 0)
  - (f.unwind?.proceeds ?? 0) + (f.unwind?.fees ?? 0);
export const xFees = (f: XFill) => f.us_fees + f.k_fees + (f.rehedge?.fees ?? 0) + (f.unwind?.fees ?? 0);
export const xHold = (f: XFill) => ({
  us: f.us_shares - (f.unwind?.platform === "us" ? f.unwind.shares : 0) + (f.rehedge?.platform === "pm" ? f.rehedge.shares : 0),
  k: f.k_shares - (f.unwind?.platform === "k" ? f.unwind.shares : 0) + (f.rehedge?.platform === "k" ? f.rehedge.shares : 0),
});
export function xPnl(f: XFill, usRes: "yes" | "no", kRes: "yes" | "no") {
  const h = xHold(f);
  const payout = (f.us_side === usRes ? h.us : 0) + (f.k_side === kRes ? h.k : 0);
  return { payout: r4(payout), pnl: r4(payout - xCost(f)) };
}

/** Regelcontrole van een uitgevoerde groep (zelfde opzet als strategie 4/6). */
// deno-lint-ignore no-explicit-any
export function auditXs(g: any, pair: any): Check[] {
  const out: Check[] = [...((pair?.checks ?? []) as Check[])];
  const f: XFill = g.fill;
  if (!f) return out;
  const theta = Number(g.us_theta ?? 0.0695), kMult = Number(g.k_mult ?? 1);
  const sz = (l: Level[]) => l.reduce((a, x) => a + x.size, 0), cs = (l: Level[]) => l.reduce((a, x) => a + x.size * x.price, 0);
  const add = (rule: string, ok: boolean, detail: string) => out.push({ rule, ok, detail });
  add("Tegengestelde uitkomsten", (pair?.relation === "same" && f.us_side !== f.k_side) || (pair?.relation === "opposite" && f.us_side === f.k_side),
    `PM US ${f.us_side.toUpperCase()} + Kalshi ${f.k_side.toUpperCase()} (${pair?.relation === "opposite" ? "omgekeerde markten" : "zelfde markt"})`);
  add("Echte orderboekprijzen Polymarket US", Math.abs(sz(f.us_levels) - f.us_shares) < 1e-6 && Math.abs(cs(f.us_levels) - f.us_cost) < 0.0002,
    `${f.us_levels.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ") || "niets gevuld"}${f.us_book_age_ms !== null ? ` (boek ${f.us_book_age_ms} ms oud)` : ""}`);
  add("Echte orderboekprijzen Kalshi", f.k_shares === 0 || (Math.abs(sz(f.k_levels) - f.k_shares) < 1e-6 && Math.abs(cs(f.k_levels) - f.k_cost) < 0.0002),
    f.k_levels.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ") || "niets gevuld");
  const usFee = bankersCent(f.us_levels.reduce((a, l) => a + theta * l.size * l.price * (1 - l.price), 0));
  const kFee = f.k_levels.reduce((a, l) => a + (takerFee({ kind: "kalshi", rate: 0.07, multiplier: kMult }, l.size, l.price) ?? 0), 0);
  add(`Kosten Polymarket US (Θ ${theta} × C × p × (1−p), op centen)`, Math.abs(usFee - f.us_fees) < 0.0002, `$${usFee.toFixed(2)}`);
  add(`Kosten Kalshi (7% × ${kMult} × P × (1−P), naar boven op centen)`, Math.abs(kFee - f.k_fees) < 0.0002, `$${kFee.toFixed(2)}`);
  add("Beide orders tegelijk verstuurd", true, `PM US ${f.send_ms.us} ms · Kalshi ${f.send_ms.k} ms`);
  add("PM US-orderboek vers (≤ 4 s oud)", f.us_book_age_ms !== null && f.us_book_age_ms <= 4000, f.us_book_age_ms === null ? "onbekend" : `${f.us_book_age_ms} ms`);
  const h = xHold(f);
  add("Gelijke aantallen", Math.abs(h.us - h.k) < 1e-6, `${h.us} PM US = ${h.k} Kalshi${f.rehedge ? ` (${f.rehedge.shares} alsnog gekocht)` : ""}${f.unwind ? ` (${f.unwind.shares} terugverkocht)` : ""}`);
  if (f.pairs_first > 0) {
    const comb = f.us_avg + f.k_avg;
    add(`Paar ≤ ${(f.limits.max_combined * 100).toFixed(1)}¢ (vóór kosten)`, comb <= f.limits.max_combined + 0.0001, `${(f.us_avg * 100).toFixed(2)}¢ + ${(f.k_avg * 100).toFixed(2)}¢ = ${(comb * 100).toFixed(2)}¢`);
    const pairIn = comb + (f.us_shares ? f.us_fees / f.us_shares : 0) + (f.k_shares ? f.k_fees / f.k_shares : 0);
    add(`Paar-aankoop ≥ ${(f.limits.min_net * 100).toFixed(1)}¢ winst na kosten`, pairIn <= 1 - f.limits.min_net + 0.0005, `${(pairIn * 100).toFixed(2)}¢ per paar incl. kosten → ${((1 - pairIn) * 100).toFixed(2)}¢ winst`);
  }
  if (f.rehedge) add(`Tweede poging: paar incl. kosten ≤ $${REHEDGE_CAP.toFixed(2)}`, f.rehedge.all_in <= REHEDGE_CAP + 0.0005, `${(f.rehedge.all_in * 100).toFixed(2)}¢ per paar`);
  if (g.status === "settled") {
    const x = xPnl(f, g.us_result, g.k_result);
    add("Uitslag van beide platforms", !!g.us_result && !!g.k_result, `PM US: ${String(g.us_result).toUpperCase()} · Kalshi: ${String(g.k_result).toUpperCase()}`);
    add("Resultaat klopt tot op de cent", Math.abs(x.pnl - Number(g.pnl)) < 0.0002, `uitbetaling $${x.payout.toFixed(2)} → ${x.pnl >= 0 ? "+" : "−"}$${Math.abs(x.pnl).toFixed(4)}`);
  }
  return out;
}

// ---------------------------------------------------------------- koppelen (geen AI)

type UsMkt = { slug: string; question: string; desc: string; end: number; kind: "crypto_above" | "crypto_range" | "temp"; asset: string; iv: Iv; g: number; kEvent: string[]; date: string; label: string };

/** Alle bruikbare Polymarket US-markten (crypto + weer) die binnen maxHours sluiten. */
async function usUniverse(maxHours: number): Promise<{ markets: UsMkt[]; other: number }> {
  const now = Date.now(), horizon = now + maxHours * 3600_000;
  const out: UsMkt[] = [];
  let other = 0;
  for (const cat of ["crypto", "climate", "finance", "macro", "politics", "culture", "geopolitics", "technology", "science"]) {
    let off = 0;
    for (let page = 0; page < 5; page++) {
      const r = await fresh(`${GW}/v1/events?limit=200&offset=${off}&active=true&closed=false&categories=${cat}`);
      if (!r.ok) break;
      // deno-lint-ignore no-explicit-any
      const evs: any[] = (await r.json())?.events ?? [];
      for (const e of evs) {
        if (String(e.category) === "sports") continue;
        for (const m of e.markets ?? []) {
          const settle = Date.parse(m.assetPriceTerms?.windowEnd ?? "") || Date.parse(m.endDate ?? "");
          if (m.closed || !Number.isFinite(settle) || settle <= now || settle > horizon) continue;
          const t = m.assetPriceTerms, slug = String(m.slug ?? ""), desc = String(m.description ?? "");
          const sym = String(t?.asset?.symbol ?? "").toLowerCase();
          if (t && CRYPTO_SERIES[sym] && t.marketType === "ASSET_PRICE_MARKET_TYPE_ABOVE_BELOW" && t.strike?.value) {
            const g = 10 ** -Number(t.priceDecimals ?? 2);
            out.push({ slug, question: String(m.question ?? ""), desc, end: settle, kind: "crypto_above", asset: sym, g,
              iv: { lo: ceilG(Number(t.strike.value), g), hi: Infinity }, kEvent: [`${CRYPTO_SERIES[sym].above}-${kDate(settle, true)}`], date: "", label: `${sym.toUpperCase()} ≥ $${Number(t.strike.value).toLocaleString("en-US")}` });
          } else if (t && CRYPTO_SERIES[sym] && t.marketType === "ASSET_PRICE_MARKET_TYPE_RANGE" && t.rangeKind === "ASSET_PRICE_RANGE_KIND_INTERIOR" && t.rangeLower?.value && t.rangeUpper?.value) {
            const g = 10 ** -Number(t.priceDecimals ?? 2);
            out.push({ slug, question: String(m.question ?? ""), desc, end: settle, kind: "crypto_range", asset: sym, g,
              iv: { lo: ceilG(Number(t.rangeLower.value), g), hi: floorG(Number(t.rangeUpper.value), g) },
              kEvent: CRYPTO_SERIES[sym].range.map((s) => `${s}-${kDate(settle, true)}`), date: "", label: `${sym.toUpperCase()} $${Number(t.rangeLower.value).toLocaleString("en-US")}–${Number(t.rangeUpper.value).toLocaleString("en-US")}` });
          } else {
            const tp = usTemp(slug);
            const ser = tp ? TEMP_SERIES[tp.code]?.[tp.hl] : undefined;
            if (tp && ser) {
              out.push({ slug, question: String(m.question ?? ""), desc, end: settle, kind: "temp", asset: tp.code, g: 1, iv: tp.iv,
                kEvent: [`${ser}-${kDate(Date.parse(`${tp.date}T12:00:00Z`), false)}`], date: tp.date,
                label: `${TEMP_SERIES[tp.code].city} ${tp.hl === "high" ? "max" : "min"} ${ivText(tp.iv, "")}°F` });
            } else other++;
          }
        }
      }
      if (evs.length < 200) break;
      off += 200;
    }
  }
  return { markets: out, other };
}

async function syncPairs(db: SupabaseClient, c: XusCfg, agent: Agent): Promise<string> {
  const { markets, other } = await usUniverse(c.maxHours);
  // Kalshi-events die we (bijna) nog niet hebben bekeken eerst; max 30 per ronde (Kalshi-limieten)
  const events = [...new Set(markets.flatMap((m) => m.kEvent))];
  const { data: seen } = await db.from("pm_us_kevents").select("event_ticker, synced_at").in("event_ticker", events);
  const seenAt = new Map((seen ?? []).map((x) => [String(x.event_ticker), Date.parse(x.synced_at)]));
  const todo = events.filter((e) => !seenAt.has(e) || Date.now() - seenAt.get(e)! > 20 * 60_000)
    .sort((a, b) => (seenAt.get(a) ?? 0) - (seenAt.get(b) ?? 0)).slice(0, 30);
  let added = 0, rejected = 0;
  for (const ev of todo) {
    // deno-lint-ignore no-explicit-any
    let km: any[] = [];
    try { km = await kalshiEventMarkets(ev); } catch { continue; }
    let n = 0;
    const mine = markets.filter((m) => m.kEvent.includes(ev));
    const { data: ex } = await db.from("pm_us_pairs").select("us_slug, k_ticker, status, reject_reason").in("us_slug", mine.map((m) => m.slug));
    const exBy = new Map((ex ?? []).map((r) => [`${r.us_slug}|${r.k_ticker}`, r]));
    for (const m of mine) {
      for (const k of km) {
        if (!["active", "open", "initialized"].includes(String(k.status))) continue;
        const ivK = kalshiIv(k, m.g);
        if (!ivK) continue;
        const rel = relationOf(m.iv, ivK, m.g);
        if (!rel) continue;
        const kRules = `${k.title ?? ""} ${k.rules_primary ?? ""} ${k.rules_secondary ?? ""}`;
        const checks = m.kind === "temp"
          ? tempChecks(m.desc, kRules, m.date, kEventDate(ev), m.iv, ivK, rel)
          : cryptoChecks(m.desc, kRules, m.end, Date.parse(k.close_time ?? ""), m.iv, ivK, m.g, rel,
            k.custom_strike?.round_digits !== undefined ? Number(k.custom_strike.round_digits) : null);
        const ok = checks.every((x) => x.ok);
        const old = exBy.get(`${m.slug}|${k.ticker}`);
        if (old && (old.status === "expired" || /uitslagen/.test(String(old.reject_reason ?? "")))) continue; // nooit terugzetten
        await db.from("pm_us_pairs").upsert({
          us_slug: m.slug, k_ticker: String(k.ticker), k_event: ev, kind: m.kind, asset: m.asset, label: m.label,
          us_question: m.question.slice(0, 300), k_title: `${k.title ?? ""}${k.yes_sub_title ? ` — ${k.yes_sub_title}` : ""}`.slice(0, 300),
          us_end: iso(m.end), k_close: k.close_time ?? null, relation: rel, checks, status: ok ? "active" : "rejected",
          reject_reason: ok ? null : checks.filter((x) => !x.ok).map((x) => x.rule).join(", "), updated_at: iso(),
        }, { onConflict: "us_slug,k_ticker" });
        if (!old) { if (ok) added++; else rejected++; }
        n++;
      }
    }
    await db.from("pm_us_kevents").upsert({ event_ticker: ev, synced_at: iso(), matched: n, us_markets: mine.length }, { onConflict: "event_ticker" });
  }
  await db.from("pm_us_pairs").update({ status: "expired", updated_at: iso() }).eq("status", "active").lt("us_end", iso());
  const byKind = markets.reduce((a, m) => (a[m.kind] = (a[m.kind] ?? 0) + 1, a), {} as Record<string, number>);
  await db.from("pm_us_info").upsert({ id: 1, info: { at: iso(), ...byKind, other, kalshi_events: events.length, checked: todo.length }, updated_at: iso() });
  if (added) await agent.log("xarb", `Strategie 6 (alle markten): ${added} nieuwe koppelingen PM US ↔ Kalshi gevonden (${rejected} afgewezen op de regels).`);
  return `koppelen: ${markets.length} PM US-markten binnen ${c.maxHours} u (${Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join(", ")}; ${other} overig zonder Kalshi-tegenhanger), ${todo.length} Kalshi-events bekeken → +${added} koppelingen`;
}

// ---------------------------------------------------------------- prijzen volgen en kopen

// deno-lint-ignore no-explicit-any
type Pair = Record<string, any>;
const SEEN = new Map<string, number>();
const PRICE_AT = new Map<number, number>();
const kFeeCache = new Map<string, FeeModel>();

export async function kFeeFor(db: SupabaseClient, ticker: string): Promise<FeeModel> {
  const ser = ticker.split("-")[0];
  if (kFeeCache.has(ser)) return kFeeCache.get(ser)!;
  let { data: row } = await db.from("pm_kalshi_series").select("fee_type, fee_multiplier").eq("ticker", ser).maybeSingle();
  if (!row) {
    const r = await kalshiSeries(ser).catch(() => null);
    if (r) { await db.from("pm_kalshi_series").upsert(r, { onConflict: "ticker" }); row = r; }
  }
  const fee = row ? kalshiFeeModel(row.fee_type, row.fee_multiplier === null || row.fee_multiplier === undefined ? null : Number(row.fee_multiplier)) : { kind: "unknown" as const, reason: "Kalshi-kosten onbekend" };
  kFeeCache.set(ser, fee);
  return fee;
}

async function cashState(db: SupabaseClient, c: XusCfg) {
  const { data } = await db.from("pm_us_groups").select("status, pnl, invested, pair_id").gte("created_at", c.resetAt);
  let free = c.bankroll, open = 0;
  const perPair = new Map<number, number>();
  for (const g of data ?? []) {
    if (g.status === "settled") free += Number(g.pnl ?? 0);
    else if (g.status === "open") { free -= Number(g.invested ?? 0); open++; }
    perPair.set(Number(g.pair_id), (perPair.get(Number(g.pair_id)) ?? 0) + 1);
  }
  return { free, open, perPair };
}

type Cand = { pair: Pair; usSide: "yes" | "no"; kSide: "yes" | "no"; usAsks: Level[]; usBids: Level[]; kAsks: Level[]; kBids: Level[]; plan: ReturnType<typeof planPairs>; kFee: FeeModel };

function combos(p: Pair, ub: { up?: PBook; down?: PBook }, kb: KBook | undefined) {
  const out: { usSide: "yes" | "no"; kSide: "yes" | "no"; usB?: PBook; kA: Level[]; kB: Level[] }[] = [];
  if (!kb) return out;
  const kAsk = (s: "yes" | "no") => s === "yes" ? kb.yesAsks : kb.noAsks, kBid = (s: "yes" | "no") => s === "yes" ? kb.yesBids : kb.noBids;
  const sides: ["yes" | "no", "yes" | "no"][] = p.relation === "same" ? [["yes", "no"], ["no", "yes"]] : [["yes", "yes"], ["no", "no"]];
  for (const [u, k] of sides) out.push({ usSide: u, kSide: k, usB: u === "yes" ? ub.up : ub.down, kA: kAsk(k), kB: kBid(k) });
  return out;
}

async function execute(db: SupabaseClient, agent: Agent, c: XusCfg, x: Cand): Promise<string | null> {
  const p = x.pair, fee: FeeModel = { kind: "pmus", theta: c.theta };
  const key = `${p.us_slug}:${x.usSide === "yes" ? "up" : "down"}`;
  const replan = (a: Level[], b: Level[], budget: number) => planPairs({ a, b, feeA: fee, feeB: x.kFee, maxCombined: c.maxCombined, safety: c.safety,
    minProfitPerPair: c.minNet, minRoi: c.minRoi, maxUsd: budget, minOrderA: 1, minOrderB: 1, maxSlippage: c.maxSlippage });
  const budget = x.plan.totalCost + x.plan.totalFees + 0.01;
  // 0) vlak voor het kopen beide boeken opnieuw ophalen en opnieuw rekenen
  const [u0, k0] = await Promise.all([usBooks([p.us_slug]).then((m) => m.get(key)).catch(() => undefined), kalshiBook(p.k_ticker).catch(() => null)]);
  if (!u0 || !k0) return null;
  const kA0 = x.kSide === "yes" ? k0.yesAsks : k0.noAsks;
  const plan = replan(u0.asks, kA0, budget);
  if (plan.pairs <= 0) { await db.from("pm_us_pairs").update({ note: "kans verdween bij de controle vlak voor het kopen", updated_at: iso() }).eq("id", p.id); return null; }
  const kLim = (() => {
    let lim = Math.min(plan.worstB, Math.floor(Math.round((c.maxCombined - plan.avgA) * 1e6) / 1000) / 1000);
    const perA = plan.pairs ? plan.feesA / plan.pairs : 0;
    while (lim > 0 && 1 - plan.avgA - perA - lim - (x.kFee.kind === "kalshi" ? x.kFee.multiplier * 0.07 * lim * (1 - lim) : 0) - c.safety < 0) lim = r4(lim - 0.001);
    return lim;
  })();
  if (kLim <= 0) return null;
  // 1) beide orders tegelijk (IOC)
  const t0 = Date.now();
  let usMs = 0, kMs = 0;
  const [uNow, kNow] = await Promise.all([
    usBooks([p.us_slug]).then((m) => { usMs = Date.now() - t0; return m.get(key) ?? null; }).catch(() => null),
    kalshiBook(p.k_ticker).then((b) => { kMs = Date.now() - t0; return b; }).catch(() => null),
  ]);
  const uA = uNow?.asks ?? [], uB = uNow?.bids ?? u0.bids;
  const kA = kNow ? (x.kSide === "yes" ? kNow.yesAsks : kNow.noAsks) : [], kB = kNow ? (x.kSide === "yes" ? kNow.yesBids : kNow.noBids) : (x.kSide === "yes" ? k0.yesBids : k0.noBids);
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const fu = uA.length ? simulateIOC(uA, plan.pairs, plan.worstA, fee) : none;
  const fk = kA.length ? simulateIOC(kA, plan.pairs, kLim, x.kFee) : none;
  if (fu.filled === 0 && fk.filled === 0) { await db.from("pm_us_pairs").update({ note: "beide orders niet gevuld (prijs was al weg) — niets gekocht", updated_at: iso() }).eq("id", p.id); return null; }
  // 2) tweede poging
  const first = Math.min(fu.filled, fk.filled), extraU = fu.filled - first, extraK = fk.filled - first;
  let rh: Rehedge | null = null, unwind: XFill["unwind"] = null, note = "";
  if (extraU > 0 || extraK > 0) {
    const t2 = Date.now();
    const [u2, k2] = await Promise.all([usBooks([p.us_slug]).then((m) => m.get(key) ?? null).catch(() => null), kalshiBook(p.k_ticker).catch(() => null)]);
    const d2 = Date.now() - t2;
    if (extraU > 0) {
      const have = (fu.cost + fu.fees) / fu.filled, kA2 = k2 ? (x.kSide === "yes" ? k2.yesAsks : k2.noAsks) : [];
      const ch = chooseRehedge(extraU, have, kA2, x.kFee, 1, u2?.bids ?? uB, fee);
      if (ch.h) rh = { platform: "k", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r4(ch.h.fees), levels: levelsUsed(kA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraU - (rh?.shares ?? 0));
      if (rest > 0) { const u = simulateSell(u2?.bids ?? uB, rest, fee); unwind = { platform: "us", shares: Math.floor(u.sold + 1e-9), proceeds: r4(u.proceeds), fees: r5(u.fees) }; }
    } else {
      const have = (fk.cost + fk.fees) / fk.filled;
      const ch = chooseRehedge(extraK, have, u2?.asks ?? [], fee, 1, k2 ? (x.kSide === "yes" ? k2.yesBids : k2.noBids) : kB, x.kFee);
      if (ch.h) rh = { platform: "pm", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(u2?.asks ?? [], ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraK - (rh?.shares ?? 0));
      if (rest > 0) { const u = simulateSell(k2 ? (x.kSide === "yes" ? k2.yesBids : k2.noBids) : kB, rest, x.kFee); unwind = { platform: "k", shares: Math.floor(u.sold + 1e-9), proceeds: r4(u.proceeds), fees: r4(u.fees) }; }
    }
    note = rh ? `${rh.platform === "k" ? "Kalshi" : "PM US"} alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢` : unwind ? `${unwind.shares} terugverkocht voor $${unwind.proceeds.toFixed(2)}` : "";
  }
  const f: XFill = {
    at: iso(), combo: `us_${x.usSide}_k_${x.kSide}`, us_side: x.usSide, k_side: x.kSide, pairs: r4(first + (rh?.shares ?? 0)), pairs_first: first,
    us_shares: fu.filled, us_avg: r4(fu.avg), us_cost: r4(fu.cost), us_fees: r5(fu.fees), us_levels: levelsUsed(uA, fu.filled, plan.worstA),
    k_shares: fk.filled, k_avg: r4(fk.avg), k_cost: r4(fk.cost), k_fees: r4(fk.fees), k_levels: levelsUsed(kA, fk.filled, kLim),
    rehedge: rh, rehedge_note: note || undefined, unwind, us_book_age_ms: uNow?.ageMs !== undefined ? Math.round(uNow.ageMs) : null, send_ms: { us: usMs, k: kMs },
    combined: first ? r4(fu.avg + fk.avg) : rh ? r4(rh.platform === "k" ? fu.avg + rh.avg : fk.avg + rh.avg) : 0, net_expected: 0,
    limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety },
  };
  // verwacht: één kant betaalt $1 per afgedekt paar (een eventueel ongedekt overschot telt voorzichtig als $0)
  f.net_expected = r4(Math.min(xHold(f).us, xHold(f).k) - xCost(f));
  const g = {
    pair_id: p.id, status: f.pairs > 0 ? "open" : "settled", fill: f, pairs: f.pairs, invested: r4(xCost(f)), fees: r4(xFees(f)), net_expected: f.net_expected,
    us_theta: c.theta, k_mult: x.kFee.kind === "kalshi" ? x.kFee.multiplier : null, us_slug: p.us_slug, k_ticker: p.k_ticker, label: p.label, us_end: p.us_end,
    ...(f.pairs > 0 ? {} : { pnl: r4(-xCost(f)), settled_at: iso(), note: "geen paar gelukt; overschot teruggedraaid" }),
  };
  const { data: ins } = await db.from("pm_us_groups").insert(g).select("*").single();
  if (ins) await db.from("pm_us_groups").update({ audit: auditXs(ins, p) }).eq("id", ins.id);
  await db.from("pm_us_pairs").update({ note: null, updated_at: iso() }).eq("id", p.id);
  await agent.log("trade", `Strategie 6 alle markten: ${f.pairs} paren "${short(String(p.label ?? p.us_question), 50)}" — PM US ${x.usSide.toUpperCase()} ${(f.us_avg * 100).toFixed(1)}¢ + Kalshi ${x.kSide.toUpperCase()} ${(f.k_avg * 100).toFixed(1)}¢ = ${(f.combined * 100).toFixed(1)}¢, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten${note ? ` (${note})` : ""}.`);
  return `${p.label}: ${f.pairs} paren à ${(f.combined * 100).toFixed(1)}¢`;
}

async function scanLoop(db: SupabaseClient, agent: Agent, c: XusCfg, ms: number): Promise<{ polls: number; events: string[] }> {
  const t0 = Date.now();
  let pairs: Pair[] = [], loadedAt = 0, rot = 0, polls = 0;
  const events: string[] = [];
  while (Date.now() - t0 < ms) {
    polls++;
    try {
      if (Date.now() - loadedAt > 15_000) {
        const { data } = await db.from("pm_us_pairs").select("*").eq("status", "active").gt("us_end", iso(Date.now() + c.stopBeforeSec * 1000))
          .lt("us_end", iso(Date.now() + c.maxHours * 3600_000)).order("us_end", { ascending: true }).limit(400);
        pairs = data ?? []; loadedAt = Date.now();
      }
      if (!pairs.length) { await sleep(5000); continue; }
      // elke ronde: de 10 paren die het dichtst bij een kans zitten + 14 roulerend
      const near = [...pairs].sort((a, b) => Number(a.best_combined ?? 9) - Number(b.best_combined ?? 9)).slice(0, 10);
      const restP = pairs.filter((p) => !near.includes(p));
      const roll = restP.slice(rot % Math.max(1, restP.length), (rot % Math.max(1, restP.length)) + 14);
      rot += 14;
      const batch = [...near, ...roll];
      const [ub, kb] = await Promise.all([usBooks([...new Set(batch.map((p) => String(p.us_slug)))]), kalshiBooks([...new Set(batch.map((p) => String(p.k_ticker)))]).catch(() => new Map<string, KBook>())]);
      const st = await cashState(db, c);
      for (const p of batch) {
        const kbk = kb.get(String(p.k_ticker));
        const cs = combos(p, { up: ub.get(`${p.us_slug}:up`), down: ub.get(`${p.us_slug}:down`) }, kbk);
        const best = (l?: Level[]) => l?.[0]?.price ?? null;
        const sums = cs.map((x) => best(x.usB?.asks) !== null && best(x.kA) !== null ? r4(best(x.usB?.asks)! + best(x.kA)!) : null);
        const lo = Math.min(...sums.filter((v): v is number => v !== null));
        if (Number.isFinite(lo) && (Date.now() - (PRICE_AT.get(p.id) ?? 0) > 10_000 || lo < Number(p.best_combined ?? 9) - 0.005)) {
          PRICE_AT.set(p.id, Date.now());
          p.best_combined = lo;
          await db.from("pm_us_pairs").update({
            best_combined: lo, price_at: iso(), quotes: { us_yes: best(ub.get(`${p.us_slug}:up`)?.asks), us_no: best(ub.get(`${p.us_slug}:down`)?.asks), k_yes: best(kbk?.yesAsks), k_no: best(kbk?.noAsks) },
          }).eq("id", p.id);
        }
        if (st.open >= c.maxOpen || (st.perPair.get(p.id) ?? 0) >= c.maxPerPair) continue;
        const budget = Math.min(c.maxUsd, st.free - 1);
        if (budget < 2) continue;
        const kFee = await kFeeFor(db, String(p.k_ticker));
        if (kFee.kind !== "kalshi") continue;
        for (const x of cs) {
          if (!x.usB) continue;
          const plan = planPairs({ a: x.usB.asks, b: x.kA, feeA: { kind: "pmus", theta: c.theta }, feeB: kFee, maxCombined: c.maxCombined, safety: c.safety,
            minProfitPerPair: c.minNet, minRoi: c.minRoi, maxUsd: budget, minOrderA: 1, minOrderB: 1, maxSlippage: c.maxSlippage });
          if (plan.pairs <= 0) continue;
          const sk = `${p.id}:${x.usSide}`, prev = SEEN.get(sk);
          SEEN.set(sk, Date.now());
          if (!prev || Date.now() - prev > 6_000) {
            await db.from("pm_us_pairs").update({ note: `${(plan.combinedAvg * 100).toFixed(1)}¢ — wacht op bevestiging (2e prijscontrole)`, updated_at: iso() }).eq("id", p.id);
            continue;
          }
          const ev = await execute(db, agent, c, { pair: p, usSide: x.usSide, kSide: x.kSide, usAsks: x.usB.asks, usBids: x.usB.bids, kAsks: x.kA, kBids: x.kB, plan, kFee });
          if (ev) { events.push(ev); st.open++; st.perPair.set(p.id, (st.perPair.get(p.id) ?? 0) + 1); SEEN.delete(sk); }
          break;
        }
      }
    } catch (e) {
      events.push(`fout: ${String(e).slice(0, 100)}`);
      await sleep(2000);
    }
    await sleep(2000);
  }
  return { polls, events };
}

// ---------------------------------------------------------------- afwikkelen

async function settle(db: SupabaseClient, agent: Agent): Promise<string> {
  const { data: open } = await db.from("pm_us_groups").select("*").eq("status", "open").lt("us_end", iso(Date.now() - 30_000)).limit(30);
  let n = 0;
  for (const g of open ?? []) {
    try {
      const us = g.us_result ?? (await usResult(g.us_slug).then((r) => r === "up" ? "yes" : r === "down" ? "no" : null));
      let k = g.k_result;
      if (!k) { const km = await kalshiMarket(g.k_ticker); if (km && ["yes", "no"].includes(km.result)) k = km.result; }
      if (!us || !k) { if (us !== g.us_result) await db.from("pm_us_groups").update({ us_result: us }).eq("id", g.id); continue; }
      const x = xPnl(g.fill, us, k);
      const { data: pair } = await db.from("pm_us_pairs").select("*").eq("id", g.pair_id).maybeSingle();
      const mismatch = pair ? (pair.relation === "same" ? us !== k : us === k) : false;
      const upd = { ...g, status: "settled", us_result: us, k_result: k, payout: x.payout, pnl: x.pnl, mismatch, settled_at: iso() };
      await db.from("pm_us_groups").update({ status: "settled", us_result: us, k_result: k, payout: x.payout, pnl: x.pnl, mismatch, settled_at: iso(), audit: auditXs(upd, pair) }).eq("id", g.id);
      if (mismatch && pair) await db.from("pm_us_pairs").update({ status: "rejected", reject_reason: "uitslagen bleken verschillend", updated_at: iso() }).eq("id", pair.id);
      n++;
      await agent.log(mismatch || x.pnl < 0 ? "error" : "trade", `Strategie 6 alle markten afgewikkeld: "${short(String(g.label ?? g.us_slug), 50)}" → ${x.pnl >= 0 ? "+" : "−"}$${Math.abs(x.pnl).toFixed(2)}${mismatch ? " (⚠ uitslagen verschilden!)" : ""}`);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} afgewikkeld` : "";
}

// ---------------------------------------------------------------- de taak (elke minuut)

export async function jobXus(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const settled = await settle(db, agent);
  if (s.kill_switch || s.xus_kill_switch || s.xus_enabled === false) return `strategie 6 (alle markten) staat uit. ${settled}`;
  const c = xusCfg(s);
  let sync = "";
  const { data: last } = await db.from("pm_private").select("value").eq("key", "xus_sync_at").maybeSingle();
  if (!last || Date.now() - Date.parse(String(last.value)) > 4 * 60_000) {
    await db.from("pm_private").upsert({ key: "xus_sync_at", value: iso() });
    try { sync = await syncPairs(db, c, agent); } catch (e) { sync = `koppelen mislukt: ${String(e).slice(0, 120)}`; }
  }
  const { polls, events } = await scanLoop(db, agent, c, sync ? 30_000 : 52_000);
  return `Alle markten PM US ↔ Kalshi: ${polls} prijsrondes${events.length ? ` · ${[...new Set(events)].join(" · ")}` : ""}${sync ? ` · ${sync}` : ""}${settled ? ` · ${settled}` : ""}`;
}
