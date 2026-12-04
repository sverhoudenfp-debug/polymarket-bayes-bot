// Strategie 8 — Kruis-arbitrage 15 én 5 min: Polymarket US ↔ Gemini (ALTIJD paper).
//
// Polymarket US en Gemini Predictions hebben elke 15 minuten dezelfde vraag voor BTC, ETH, SOL en XRP, in dezelfde
// vensters. Maar ze gebruiken een ANDERE prijsbron:
//   Polymarket US: gemiddelde van 60 CF Benchmarks-RTI-prijzen in de minuut vóór start en einde.
//   Gemini:        Lukka-index (LS-LRRR-…) op het eindmoment ≥ de startprijs ("strike", vastgezet bij de start).
// Daardoor kunnen de startprijzen iets verschillen en zijn de platforms het soms oneens. Dus — net als strategie 4 —
// koopt de bot een combinatie alleen als het "allebei verlies"-gebied tussen de twee startprijzen klein genoeg is
// (instelbaar, standaard 0,02% van de prijs), of als het verschil in ons voordeel valt.
//
// Verder werkt alles precies als strategie 6: verse orderboeken, 2 prijscontroles achter elkaar, beide orders TEGELIJK
// (IOC), tweede poging (ontbrekende kant alsnog ≤ $1,01 incl. kosten of terugverkopen), grote kans → inzet tot $40,
// stop 2 min voor het einde. De CF-startprijs halen we (alleen-lezen) bij Kalshi, die precies dezelfde index en regel
// gebruikt als Polymarket US.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { Agent } from "./agent.ts";
import { type KBook } from "./kalshi.ts";
import { type Level, simulateIOC, simulateSell } from "./xmath.ts";
import {
  auditXc, chooseRehedge, comboAllowed, type Fill, fillCost, fillFees, fillPnl, kalshiEvent, kalshiLimit, levelsUsed, planCombo, type Rehedge,
  roundsToSettle,
} from "./xc15.ts";
import { loadUs, planWithStake, spotPrices, usBooks, usMarketSlugGuess, usResult, type UsMarket, usTheta, type XuCfg, type PBook } from "./xu15.ts";
import { GM_FEE, gmBookRest, gmEvent, gmEventTicker, GmLive, type GMarket, gmResult } from "./gemini.ts";

const K = "https://api.elections.kalshi.com/trade-api/v2";
const WEB = "https://web.polymarket.us";
export const XG_TFS = [15, 5] as const;
export const XG_ASSETS = ["btc", "eth", "sol", "xrp"] as const;
const NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP" };
// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
type Combo = "pm_up_k_no" | "pm_down_k_yes";
const COMBO_G: Record<Combo, string> = { pm_up_k_no: "UP PM US + NEE Gemini", pm_down_k_yes: "DOWN PM US + JA Gemini" };
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" }) + " ET";

export const xgCfg = (s: S): XuCfg => ({
  maxCombined: Number(s.xg15_max_combined ?? 0.97), minNet: Number(s.xg15_min_net_per_pair ?? 0.005), minRoi: Number(s.xg15_min_roi ?? 0.005),
  safety: Number(s.xg15_safety_margin ?? 0.005), maxUsd: Number(s.xg15_max_usd_per_round ?? 20), maxFills: Number(s.xg15_max_fills ?? 3),
  maxGapPct: Number(s.xg15_max_ref_gap_pct ?? 0.0002), entryAfter: Number(s.xg15_entry_after_sec ?? 15) * 1000,
  stopBefore: Number(s.xg15_stop_before_end_sec ?? 120) * 1000, maxSlippage: 0.03, theta: usTheta(s),
  bigNet: Number(s.xg15_big_net_per_pair ?? 0.05), bigMaxUsd: Number(s.xg15_big_max_usd_per_round ?? 40),
});

/** Per venster: 5-minutenrondes zijn korter, dus later stoppen en eerder beginnen (instelbaar). */
export const tfCfg = (c: XuCfg, s: S, tf: number): XuCfg => tf === 5
  ? { ...c, entryAfter: Number(s.xg15_5m_entry_after_sec ?? 10) * 1000, stopBefore: Number(s.xg15_5m_stop_before_end_sec ?? 60) * 1000 }
  : c;

export const POLL_MS = 1000, CONFIRM_WINDOW_MS = 3000;
/** Een live Gemini-boek ouder dan dit telt niet (verbinding hapert). */
export const GM_MAX_AGE = 15_000;

/** Regelcontrole: die van strategie 6 met "Gemini" in plaats van "Kalshi" en de Gemini-kostenregel. */
// deno-lint-ignore no-explicit-any
export function auditXg(r: any) {
  return auditXc(r, "us").map((c) => ({
    ...c,
    rule: c.rule.replace(/Kalshi/g, "Gemini").replace("Gemini (7% × 1 × P × (1−P), naar boven op centen)", "Gemini (7% × P × (1−P), naar boven op centen)"),
    detail: c.detail.replace(/Kalshi/g, "Gemini"),
  }));
}

/**
 * CF-startprijs uit de koersgeschiedenis van Polymarket US (CF Benchmarks RTI per seconde): gemiddelde van de 60 seconden
 * vóór de start — dezelfde regel als Polymarket US. Voor de 5-minutenrondes (Kalshi heeft die niet).
 */
// deno-lint-ignore no-explicit-any
export function cfAvgFromCandles(candles: any[], startMs: number): number | null {
  const tOf = (c: any): number => {
    const v = c?.time ?? c?.timestamp ?? c?.t ?? c?.openTime ?? c?.startTime ?? c?.start ?? c?.bucketStart;
    if (v === undefined || v === null) return NaN;
    const n = Number(v);
    if (Number.isFinite(n)) return n > 1e12 ? n : n * 1000;
    return Date.parse(String(v));
  };
  const xs = (candles ?? []).map((c) => ({ t: tOf(c), v: Number(c?.close) }))
    .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.v) && x.v > 0 && x.t >= startMs - 60_000 && x.t < startMs);
  if (xs.length < 50) return null; // te weinig seconden → liever geen startprijs dan een verkeerde
  return xs.reduce((a, x) => a + x.v, 0) / xs.length;
}
async function cfStartSpot(asset: string, startMs: number): Promise<number | null> {
  if (Date.now() < startMs + 2_000) return null;
  try {
    const r = await fetch(`${WEB}/gateway.asset_prices.v1.AssetPricesService/GetAssetPriceHistory`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assets: [`crypto:${asset}`], bucket: "ASSET_PRICE_BUCKET_1S", from: String(Math.floor(startMs / 1000) - 70), to: String(Math.floor(startMs / 1000) + 1) }),
    });
    if (!r.ok) return null;
    return cfAvgFromCandles((await r.json())?.series?.[0]?.candles ?? [], startMs);
  } catch { return null; }
}

/** CF Benchmarks-startprijs (zelfde index en regel als Polymarket US), alleen-lezen via Kalshi. */
async function cfStart(asset: string, endMs: number): Promise<number | null> {
  try {
    const r = await fetch(`${K}/markets?event_ticker=${kalshiEvent(asset, endMs)}`, { headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const v = Number((await r.json())?.markets?.[0]?.floor_strike);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- de taak (elke minuut, loopt ±54 s)

const SEEN = new Map<string, number>();

export async function jobXg15(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const settled = await settleXg(db, agent);
  await db.from("pm_xg15_ticks").delete().lt("ts", iso(Date.now() - 12 * 3600_000));
  if (s.kill_switch || s.xg15_kill_switch || s.xg15_enabled === false) return `strategie 8 staat uit/noodstop. ${settled}`;
  const c = xgCfg(s);
  const assets: string[] = (Array.isArray(s.xg15_assets) && s.xg15_assets.length ? s.xg15_assets : [...XG_ASSETS]).filter((a: string) => (XG_ASSETS as readonly string[]).includes(a));
  const t0 = Date.now();
  const tfs: number[] = (Array.isArray(s.xg15_timeframes) && s.xg15_timeframes.length ? s.xg15_timeframes.map(Number) : [...XG_TFS]).filter((x: number) => x === 15 || x === 5);
  const usC = new Map<string, UsMarket | null>(), gC = new Map<string, GMarket | null>(), cfC = new Map<string, number | null>();
  const live = new GmLive();
  let polls = 0, events: string[] = [];
  let spotCache = new Map<string, number>(), spotAt = 0;
  let cfCheck = "", cfValid: boolean | null = null; // eigen CF-berekening klopt met Kalshi? Pas dan 5-minutenrondes handelen
  try {
    while (Date.now() - t0 < 54_000) {
      polls++;
      const now = Date.now();
      try {
        const jobs = tfs.flatMap((tf) => assets.map((a) => ({ a, tf })));
        // deno-lint-ignore no-explicit-any
        const prep = await Promise.all(jobs.map(async ({ a, tf }): Promise<{ a: string; tf: number; start: number; end: number; pm: UsMarket; g: GMarket; r: any } | null> => {
          const W = tf * 60_000, start = Math.floor(now / W) * W, end = start + W;
          const key = `${a}:${tf}:${start}`;
          if (!usC.has(key) || (!usC.get(key) && polls % 20 === 0)) usC.set(key, await loadUs(a, start, c.theta, tf).catch(() => null));
          // Gemini: event opnieuw ophalen zolang de startprijs nog niet bekend is (elke ±10 s, openbare limiet)
          const g0 = gC.get(key);
          if (!gC.has(key) || ((!g0 || g0.target === null) && polls % 10 === 0)) gC.set(key, await gmEvent(gmEventTicker(a, end, tf)).catch(() => g0 ?? null));
          if (!cfC.get(key) && (polls === 1 || polls % 10 === 0)) {
            let cf: number | null = null;
            if (tf === 15) {
              cf = await cfStart(a, end);
              // controle van de eigen berekening: de CF-startprijs uit de koers per seconde naast die van Kalshi leggen
              if (cf && cfValid === null) {
                const mine = await cfStartSpot(a, start);
                if (mine) {
                  const d = (mine - cf) / cf;
                  cfValid = Math.abs(d) <= 0.00003;
                  cfCheck = `CF-check ${NL[a]}: Kalshi ${cf} · berekend ${mine.toFixed(4)} (${(d * 100).toFixed(4)}%) → 5 min ${cfValid ? "aan" : "uit (startprijs niet betrouwbaar)"}`;
                }
              }
            } else if (cfValid) cf = await cfStartSpot(a, start);
            cfC.set(key, cf);
          }
          const pm = usC.get(key), g = gC.get(key), cf = cfC.get(key) ?? null;
          let { data: r } = await db.from("pm_xg15_rounds").select("*").eq("asset", a).eq("tf", tf).eq("start_ts", iso(start)).maybeSingle();
          if (!r) {
            await db.from("pm_xg15_rounds").upsert({
              asset: a, tf, start_ts: iso(start), end_ts: iso(end), pm_slug: pm?.slug ?? usMarketSlugGuess(a, start, tf), pm_market_id: pm?.event ?? null,
              pm_fee_rate: c.theta, k_fee_multiplier: 1, k_ticker: g?.event ?? null, k_symbol: g?.symbol ?? null, k_index: g?.index ?? null,
              k_target: g?.target ?? null, k_open: g?.open ?? null, k_close: g?.close ?? null, pm_open_price: cf, max_gap_pct: c.maxGapPct,
              status: pm && g ? "watching" : "no_trade", note: !pm ? "markt niet gevonden op Polymarket US" : !g ? "markt niet gevonden op Gemini" : null,
            }, { onConflict: "asset,start_ts,tf", ignoreDuplicates: true });
            ({ data: r } = await db.from("pm_xg15_rounds").select("*").eq("asset", a).eq("tf", tf).eq("start_ts", iso(start)).maybeSingle());
          }
          if (!r || !pm || !g) return null;
          const patch: S = {};
          if (Number(r.pm_fee_rate) !== c.theta && !(r.fills ?? []).length) patch.pm_fee_rate = c.theta;
          if (!r.k_ticker || r.note === "markt niet gevonden op Polymarket US" || r.note === "markt niet gevonden op Gemini") {
            Object.assign(patch, { pm_slug: pm.slug, k_ticker: g.event, k_symbol: g.symbol, k_index: g.index, k_open: g.open, k_close: g.close, status: r.status === "no_trade" ? "watching" : r.status, note: null });
          }
          if (r.k_target === null && g.target !== null) patch.k_target = g.target;
          if (r.pm_open_price === null && cf !== null) patch.pm_open_price = cf;
          if (Object.keys(patch).length) { patch.updated_at = iso(); await db.from("pm_xg15_rounds").update(patch).eq("id", r.id); r = { ...r, ...patch }; }
          return { a, tf, start, end, pm, g, r };
        }));
        const act = prep.filter((x): x is NonNullable<typeof x> => !!x);
        live.keep(act.map((x) => x.g.symbol));
        if (act.length) {
          const needSpot = Date.now() - spotAt >= 900;
          const [pb, spot] = await Promise.all([usBooks(act.map((x) => x.pm.slug)), needSpot ? spotPrices(act.map((x) => x.a)) : Promise.resolve(spotCache)]);
          if (needSpot) { spotCache = spot; spotAt = Date.now(); }
          const cash = await cashFree(db, s);
          for (const x of act) {
            const gb = live.get(x.g.symbol);
            const ev = await tickXg(db, agent, tfCfg(c, s, x.tf), x.a, x.tf, x.pm, x.g, x.r, pb, gb && gb.ageMs <= GM_MAX_AGE ? gb.book : null, now, x.start, x.end, cash, spot.get(x.a) ?? null);
            if (ev) events.push(ev);
          }
        }
      } catch (e) {
        events.push(`fout: ${String(e).slice(0, 120)}`);
        await sleep(3000);
      }
      await sleep(Math.max(150, POLL_MS - (Date.now() - now)));
    }
  } finally { live.close(); }
  await db.from("pm_xg15_rounds").update({ status: "no_trade", updated_at: iso() }).eq("status", "watching").lt("end_ts", iso());
  events = [...new Set(events)];
  const ws = live.msgs ? `${live.msgs} Gemini-updates` : "geen live Gemini-prijzen";
  return `PM US ↔ Gemini ${tfs.join("+")} min (${assets.map((a) => NL[a]).join("/")}): ${polls} prijscontroles, ${ws}${live.errors.length ? ` (${live.errors.length} verbindingsfouten)` : ""}${events.length ? ` · ${events.join(" · ")}` : ""}${cfCheck ? ` · ${cfCheck}` : ""}. ${settled}`;
}

// deno-lint-ignore no-explicit-any
async function tickXg(db: SupabaseClient, agent: Agent, c: XuCfg, a: string, tf: number, pm: UsMarket, g: GMarket, r: any, pb: Map<string, PBook>, gk: KBook | null, now: number, start: number, end: number, cash: { free: number }, spot: number | null): Promise<string | null> {
  const up = pb.get(`${pm.slug}:up`), dn = pb.get(`${pm.slug}:down`);
  const best = (l?: Level[]) => l?.[0]?.price ?? null;
  const c1 = best(up?.asks) !== null && best(gk?.noAsks) !== null ? r4(best(up?.asks)! + best(gk?.noAsks)!) : null;
  const c2 = best(dn?.asks) !== null && best(gk?.yesAsks) !== null ? r4(best(dn?.asks)! + best(gk?.yesAsks)!) : null;
  await db.from("pm_xg15_ticks").insert({ round_id: r.id, pm_up_ask: best(up?.asks), pm_down_ask: best(dn?.asks), k_yes_ask: best(gk?.yesAsks), k_no_ask: best(gk?.noAsks), c_up_no: c1, c_down_yes: c2, spot });
  const bestSeen = [c1, c2].filter((x): x is number => x !== null);
  const patch: S = {};
  if (bestSeen.length && (r.best_combined_seen === null || Math.min(...bestSeen) < Number(r.best_combined_seen))) patch.best_combined_seen = Math.min(...bestSeen);
  const fills: Fill[] = r.fills ?? [];
  const tag = `${NL[a]} ${tf} min ${hhmm(start)}`;
  const canTrade = ["watching", "entered"].includes(r.status) && now - start >= c.entryAfter && now <= end - c.stopBefore && fills.length < c.maxFills;
  if (!canTrade || !up || !dn || !gk) {
    if (canTrade && !gk) patch.note = "nog geen live prijzen van Gemini";
    if (Object.keys(patch).length && patch.note !== r.note) await db.from("pm_xg15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const spent = fills.reduce((s2, f) => s2 + fillCost(f), 0);
  if (Math.min(Math.max(c.maxUsd, c.bigMaxUsd) - spent, cash.free - 1) < 2) {
    if (cash.free < c.maxUsd) patch.note = `testsaldo te laag ($${cash.free.toFixed(2)} vrij)`;
    if (Object.keys(patch).length) await db.from("pm_xg15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const S0 = r.pm_open_price ? Number(r.pm_open_price) : null, T0 = r.k_target ? Number(r.k_target) : null;
  type Cand = { combo: Combo; plan: ReturnType<typeof planCombo>; budget: number; big: boolean; gap: ReturnType<typeof comboAllowed>; pmAsks: Level[]; pmBids: Level[]; kAsks: Level[] };
  const cands: Cand[] = [];
  const notes: string[] = [];
  for (const combo of ["pm_up_k_no", "pm_down_k_yes"] as Combo[]) {
    const pmAsks = combo === "pm_up_k_no" ? up.asks : dn.asks, pmBids = combo === "pm_up_k_no" ? up.bids : dn.bids;
    const kAsks = combo === "pm_up_k_no" ? gk.noAsks : gk.yesAsks;
    const gap = comboAllowed(combo, S0, T0, c.maxGapPct);
    const ps = planWithStake((b) => planCombo({ pm: pmAsks, k: kAsks, pmFee: pm.fee, kFee: GM_FEE }, c, b, pm.minOrder), c, spent, cash.free);
    if (!gap.ok) { if (ps) notes.push(`${COMBO_G[combo]}: ${gap.why}`); continue; }
    if (ps) cands.push({ combo, plan: ps.plan, budget: ps.budget, big: ps.big, gap, pmAsks, pmBids, kAsks });
  }
  if (!cands.length) {
    const lo = bestSeen.length ? Math.min(...bestSeen) : null;
    patch.note = notes[0] ?? (lo === null ? "geen aanbod" : `beste paar nu ${(lo * 100).toFixed(1)}¢ — na kosten nog geen ${(c.minNet * 100).toFixed(1)}¢ winst per paar`);
    if (patch.note !== r.note || Object.keys(patch).length > 1) await db.from("pm_xg15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  let pick = cands.sort((x, y) => y.plan.net - x.plan.net)[0];
  const seenKey = `${r.id}:${pick.combo}`, prevSeen = SEEN.get(seenKey);
  SEEN.set(seenKey, now);
  if (!prevSeen || now - prevSeen > CONFIRM_WINDOW_MS) {
    await db.from("pm_xg15_rounds").update({ ...patch, note: `${COMBO_G[pick.combo]} ${(pick.plan.avgA * 100 + pick.plan.avgB * 100).toFixed(1)}¢ — wacht op bevestiging (2e prijscontrole)`, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const pmSide = pick.combo === "pm_up_k_no" ? "up" : "down", kSide = pick.combo === "pm_up_k_no" ? "no" : "yes";
  const key = `${pm.slug}:${pmSide}`;
  const kAsksOf = (b: KBook) => kSide === "no" ? b.noAsks : b.yesAsks, kBidsOf = (b: KBook) => kSide === "no" ? b.noBids : b.yesBids;
  // 0) vlak voor het kopen beide orderboeken opnieuw ophalen (Gemini via REST) en opnieuw rekenen
  try {
    const [pb2, gb2] = await Promise.all([usBooks([pm.slug]), gmBookRest(g.symbol)]);
    const b2 = pb2.get(key);
    if (!b2) return null;
    const kA2 = kAsksOf(gb2);
    const ps2 = planWithStake((b) => planCombo({ pm: b2.asks, k: kA2, pmFee: pm.fee, kFee: GM_FEE }, c, b, pm.minOrder), c, spent, cash.free);
    if (!ps2 || ps2.plan.pairs <= 0) {
      await db.from("pm_xg15_rounds").update({ ...patch, note: "kans verdween bij de controle vlak voor het kopen (verse orderboeken)", updated_at: iso() }).eq("id", r.id);
      return null;
    }
    pick = { ...pick, plan: ps2.plan, budget: ps2.budget, big: ps2.big, pmAsks: b2.asks, pmBids: b2.bids, kAsks: kA2 };
  } catch { return null; }
  // 1) BEIDE orders tegelijk (IOC) met vaste limieten, gevuld tegen de verse boeken op het moment van aankomst
  const planPmAvg = pick.plan.pairs ? pick.plan.costA / pick.plan.pairs : 0, planPmFee = pick.plan.pairs ? pick.plan.feesA / pick.plan.pairs : 0;
  const kLim = kalshiLimit(planPmAvg, planPmFee, pick.plan.worstB, c, 1);
  if (kLim <= 0) return null;
  const tSend = Date.now();
  let pmArr = 0, kArr = 0;
  const [pmNow, gNow] = await Promise.all([
    usBooks([pm.slug]).then((m) => { pmArr = Date.now() - tSend; return m.get(key) ?? null; }).catch(() => null),
    gmBookRest(g.symbol).then((b) => { kArr = Date.now() - tSend; return b; }).catch(() => null),
  ]);
  const pmAsks = pmNow?.asks ?? [], pmBids = pmNow?.bids ?? pick.pmBids;
  const kAsks = gNow ? kAsksOf(gNow) : [], kBids = gNow ? kBidsOf(gNow) : kBidsOf(gk);
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const pmFill = pmAsks.length ? simulateIOC(pmAsks, pick.plan.pairs, pick.plan.worstA, pm.fee) : none;
  const kFill = kAsks.length ? simulateIOC(kAsks, pick.plan.pairs, kLim, GM_FEE) : none;
  if (pmFill.filled === 0 && kFill.filled === 0) {
    await db.from("pm_xg15_rounds").update({ ...patch, note: "beide orders niet gevuld (prijs was al weg) — niets gekocht", updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // 2) tweede poging bij een overschot: goedkoopste van alsnog kopen (≤ $1,01 incl. kosten) of terugverkopen
  const pairsFirst = Math.min(pmFill.filled, kFill.filled);
  const extraPm = pmFill.filled - pairsFirst, extraK = kFill.filled - pairsFirst;
  let rh: Rehedge | null = null, rhNote = "";
  let unwind = { sold: 0, proceeds: 0, fees: 0 }, kUnwind = { sold: 0, proceeds: 0, fees: 0 };
  if (extraPm > 0 || extraK > 0) {
    const t2 = Date.now();
    const [pm2, g2] = await Promise.all([usBooks([pm.slug]).then((m) => m.get(key) ?? null).catch(() => null), gmBookRest(g.symbol).catch(() => null)]);
    const d2 = Date.now() - t2;
    const pmA2 = pm2?.asks ?? [], pmB2 = pm2?.bids ?? pmBids;
    const kA2 = g2 ? kAsksOf(g2) : [], kB2 = g2 ? kBidsOf(g2) : kBids;
    const fmt = (ch: { unwindLoss: number; hedgeLoss: number }) => `terugverkopen was goedkoper (${Number.isFinite(ch.unwindLoss) ? `${(ch.unwindLoss * 100).toFixed(1)}¢` : "–"} per aandeel) dan alsnog kopen (${Number.isFinite(ch.hedgeLoss) ? `${(ch.hedgeLoss * 100).toFixed(1)}¢` : "niet mogelijk ≤ $1,01"})`;
    if (extraPm > 0) {
      const have = (pmFill.cost + pmFill.fees) / pmFill.filled;
      const ch = chooseRehedge(extraPm, have, kA2, GM_FEE, 1, pmB2, pm.fee);
      if (ch.h) rh = { platform: "k", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r4(ch.h.fees), levels: levelsUsed(kA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraPm - (rh?.shares ?? 0));
      if (rest > 0) unwind = simulateSell(pmB2, rest, pm.fee);
      rhNote = rh ? `Gemini alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    } else {
      const have = (kFill.cost + kFill.fees) / kFill.filled;
      const ch = chooseRehedge(extraK, have, pmA2, pm.fee, pm.minOrder, kB2, GM_FEE);
      if (ch.h) rh = { platform: "pm", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(pmA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraK - (rh?.shares ?? 0));
      if (rest > 0) kUnwind = simulateSell(kB2, rest, GM_FEE);
      rhNote = rh ? `PM US alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    }
  }
  const pairs = r4(pairsFirst + (rh?.shares ?? 0));
  const f: Fill = {
    at: iso(), combo: pick.combo, pairs, pairs_first: pairsFirst, rehedge: rh, rehedge_note: rhNote || undefined, pm_side: pmSide, k_side: kSide,
    pm_shares: pmFill.filled, pm_avg: r4(pmFill.avg), pm_cost: r4(pmFill.cost), pm_fees: r5(pmFill.fees), pm_levels: levelsUsed(pmAsks, pmFill.filled, pick.plan.worstA),
    k_shares: kFill.filled, k_avg: r4(kFill.avg), k_cost: r4(kFill.cost), k_fees: r4(kFill.fees), k_levels: levelsUsed(kAsks, kFill.filled, kLim),
    unwind_shares: r4(unwind.sold), unwind_proceeds: r4(unwind.proceeds), unwind_fees: r5(unwind.fees),
    k_unwind_shares: r4(kUnwind.sold), k_unwind_proceeds: r4(kUnwind.proceeds), k_unwind_fees: r4(kUnwind.fees),
    simultaneous: true, pm_delay_ms: pmArr, pm_book_age_ms: pmNow?.ageMs !== undefined ? Math.round(pmNow.ageMs) : undefined,
    combined: pairsFirst ? r4(pmFill.avg + kFill.avg) : rh ? r4(rh.platform === "k" ? pmFill.avg + rh.avg : kFill.avg + rh.avg) : 0, net_expected: 0,
    limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety },
    book_pm: pmAsks.slice(0, 5), book_k: kAsks.slice(0, 5), k_delay_ms: kArr, gap_zone: pick.gap.zone, big_stake: pick.big || undefined,
  };
  f.net_expected = r4(f.pairs - fillCost(f));
  const all = [...fills, f];
  const tot = (h: (x: Fill) => number) => r4(all.reduce((s2, x) => s2 + h(x), 0));
  const { data: upd } = await db.from("pm_xg15_rounds").update({
    ...patch, status: "entered", fills: all, pairs: tot((x) => x.pairs), invested: tot((x) => fillCost(x)),
    fees: tot((x) => fillFees(x)), net_expected: tot((x) => x.net_expected), first_entry_at: r.first_entry_at ?? f.at, note: null, updated_at: iso(),
  }).eq("id", r.id).eq("updated_at", r.updated_at).select("*");
  if (!upd?.length) return null;
  await db.from("pm_xg15_rounds").update({ audit: auditXg(upd[0]) }).eq("id", r.id);
  cash.free -= fillCost(f);
  await agent.log("trade", `${tag} PM US ↔ Gemini: ${f.pairs} paren ${COMBO_G[f.combo]} — PM US ${(f.pm_avg * 100).toFixed(1)}¢ + Gemini ${(f.k_avg * 100).toFixed(1)}¢ = ${(f.combined * 100).toFixed(1)}¢, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten${f.big_stake ? ` (grote kans: inzet tot $${c.bigMaxUsd.toFixed(0)})` : ""}${f.rehedge_note ? `. Tweede poging: ${f.rehedge_note}` : ""}.`);
  return `${tag} ${f.pairs} paren à ${(f.combined * 100).toFixed(1)}¢`;
}

// ---------------------------------------------------------------- afwikkelen

async function settleXg(db: SupabaseClient, agent: Agent): Promise<string> {
  const open = await roundsToSettle(db, "pm_xg15_rounds", "pm_slug", 60_000);
  let n = 0;
  for (const r of open) {
    try {
      let pmW = r.pm_winner as "up" | "down" | null, kR = r.k_result as "yes" | "no" | null;
      if (!pmW && r.pm_slug) pmW = await usResult(r.pm_slug);
      if (!kR && r.k_ticker) kR = await gmResult(r.k_ticker);
      const patch: S = { pm_winner: pmW, k_result: kR };
      if (pmW && kR) {
        patch.mismatch = (pmW === "up") !== (kR === "yes");
        patch.settled_at = iso();
        if (r.status === "entered" || (r.fills ?? []).length) {
          let pay = 0, pnl = 0;
          for (const f of r.fills ?? []) { const x = fillPnl(f, pmW, kR); pay += x.payout; pnl += x.pnl; }
          Object.assign(patch, { status: "settled", payout: r4(pay), pnl: r4(pnl) });
          if (patch.mismatch) await agent.log(pnl >= 0 ? "trade" : "error", `${NL[r.asset]} ${r.tf ?? 15} min ${hhmm(Date.parse(r.start_ts))}: PM US en Gemini ONEENS (PM US ${pmW.toUpperCase()}, Gemini ${kR === "yes" ? "JA" : "NEE"}) → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
        } else patch.status = "no_trade";
        n++;
      }
      const { data: upd } = await db.from("pm_xg15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id).select("*");
      if (patch.status === "settled" && upd?.[0]) await db.from("pm_xg15_rounds").update({ audit: auditXg(upd[0]) }).eq("id", r.id);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en) vastgelegd.` : "";
}

async function cashFree(db: SupabaseClient, s: S): Promise<{ free: number }> {
  const { data } = await db.from("pm_xg15_rounds").select("status, pnl, invested").gte("start_ts", s.xg15_reset_at ?? "1970-01-01").in("status", ["entered", "settled"]);
  let free = Number(s.xg15_bankroll ?? 100);
  for (const r of data ?? []) free += r.status === "settled" ? Number(r.pnl ?? 0) : -Number(r.invested ?? 0);
  return { free };
}
