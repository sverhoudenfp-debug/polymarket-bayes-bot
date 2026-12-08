// Strategie 11 (TEST) — Kruis-arbitrage 15 min: OmenX ↔ Kalshi (ALTIJD paper).
//
// OmenX (Base, USDC) kopieert de Polymarket-rondes (Chainlink BTC/USD 60 s-TWAP) en heeft een eigen orderboek.
// Kalshi rekent af op CF Benchmarks. ANDERE prijsbron: liggen de startprijzen uit elkaar en eindigt de koers daartussen,
// dan kunnen beide kanten verliezen. Op verzoek van de gebruiker EXACT de regels van strategie 6 (dus zonder extra
// startprijscontrole); elke ronde bewaart beide startprijzen en of de uitslagen gelijk waren.
//
// Regels = strategie 6: koopgrens, minimale winst, veiligheidsmarge, 2 prijscontroles binnen 3 s, verse orderboeken vlak
// voor het kopen, beide orders tegelijk (IOC), tweede poging ≤ $1,01 of terugverkopen, meegroeiende inzet 20% / 40% van het
// eigen testsaldo, max 3 aankopen per ronde, niet kopen in de eerste 15 s en de laatste 2 min. Alleen 15 min (Kalshi heeft
// geen 5 min); BTC, ETH en SOL (wat op beide platforms bestaat).
//
// Eerlijk nagebootst (OmenX, uit hun eigen API):
// - Orderboek pub/market/queryBook (één boek: Up = aanbod, Down = 1 − Up-bod).
// - Kosten: 0,4% van het orderbedrag + 5% van de winst als OmenX-kant wint. Bij kopen voorzichtig meteen gerekend;
//   verliest de OmenX-kant, dan komt die 5% bij de uitslag terug (precies zoals OmenX het echt zou doen).
// - Staat de markt op "alleen sluiten" (te scheve kansen), dan koopt de bot niet. Hefboom: niet gebruikt (1×).
// - Minimale order $1 per kant.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { Agent } from "./agent.ts";
import { kalshiBook, kalshiBooks, kalshiMarket, type KBook } from "./kalshi.ts";
import { omxBook, type OmxBook, omxCanOpen, omxFee, omxResult, type OmxRound, omxRounds } from "./omenx.ts";
import { type FeeModel, type Level, simulateIOC, simulateSell, takerFee } from "./xmath.ts";
import {
  auditXc, chooseRehedge, type Fill, fillCost, fillFees, fillPnl, kalshiLimit, levelsUsed, planCombo, type Rehedge, roundsToSettle,
} from "./xc15.ts";
import { loadK, planWithStake, stakeCfg, xuCfg, type XuCfg } from "./xu15.ts";

export const XO_ASSETS = ["btc", "eth", "sol"] as const;
const NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL" };
// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
type Combo = "pm_up_k_no" | "pm_down_k_yes";
type KM = NonNullable<Awaited<ReturnType<typeof loadK>>>;
const COMBO_L: Record<Combo, string> = { pm_up_k_no: "UP OmenX + NO Kalshi", pm_down_k_yes: "DOWN OmenX + YES Kalshi" };
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" }) + " ET";
const W = 900_000;
export const OMX_WIN = 0.05;
export const POLL_MS = 1000, CONFIRM_WINDOW_MS = 3000, MIN_USD = 1;

export const xoCfg = (s: S, balance: number): XuCfg => ({ ...stakeCfg(xuCfg(s), s, balance), maxGapPct: 0 });

/** De 5% winstafdracht die bij kopen al gerekend is, maar terugkomt als die aandelen niet winnen (OmenX-kant verliest of teruggekocht). */
export function omxCommissionBack(f: Fill, win: number, omxLost: boolean): number {
  const lv = [...(f.pm_levels ?? []), ...(f.rehedge?.platform === "pm" ? f.rehedge.levels : [])];
  const bought = lv.reduce((a, l) => a + l.size, 0);
  if (!bought) return 0;
  const per = lv.reduce((a, l) => a + win * (1 - l.price) * l.size, 0) / bought;
  const sold = f.unwind_shares ?? 0, held = Math.max(0, bought - sold);
  return r4(per * sold + (omxLost ? per * held : 0));
}

/** Uitbetaling (zoals strategie 6) plus de teruggave van de vooraf gerekende 5% waar die niet verschuldigd was. */
export function fillPnlOx(f: Fill, omxWinner: "up" | "down", kResult: "yes" | "no", win: number) {
  const x = fillPnl(f, omxWinner, kResult);
  const back = omxCommissionBack(f, win, f.pm_side !== omxWinner);
  return { payout: x.payout, pnl: r4(x.pnl + back), back };
}

// deno-lint-ignore no-explicit-any
export function auditXo(r: any) {
  const fills: Fill[] = r.fills ?? [];
  const taker = Number(r.pm_fee_rate ?? 0.004), fee = omxFee(taker);
  const feeOf = (lv: Level[]) => lv.reduce((a, l) => a + (takerFee(fee, l.size, l.price) ?? 0), 0);
  return auditXc({ ...r, gap_zone: 0 }, "pm").map((c) => {
    let m = /^#(\d+) Kosten Polymarket/.exec(c.rule);
    if (m) {
      const f = fills[Number(m[1]) - 1], v = f ? feeOf(f.pm_levels) : 0;
      return { rule: `#${m[1]} Kosten OmenX (${(taker * 100).toFixed(1)}% + 5% van de winst, voorzichtig vooraf)`, ok: !!f && Math.abs(v - f.pm_fees) < 0.0002, detail: `$${v.toFixed(4)}` };
    }
    m = /^#(\d+) Tweede poging: Polymarket alsnog gekocht/.exec(c.rule);
    if (m) {
      const rh = fills[Number(m[1]) - 1]?.rehedge;
      const cs = rh ? rh.levels.reduce((a, l) => a + l.size * l.price, 0) : 0, sz = rh ? rh.levels.reduce((a, l) => a + l.size, 0) : 0, v = rh ? feeOf(rh.levels) : 0;
      return { rule: c.rule.replace("Polymarket", "OmenX"), ok: !!rh && Math.abs(sz - rh.shares) < 1e-6 && Math.abs(cs - rh.cost) < 0.0002 && Math.abs(v - rh.fees) < 0.0002,
        detail: rh ? `${rh.levels.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ")} + $${v.toFixed(4)} kosten` : "–" };
    }
    if (/Startprijzen veilig/.test(c.rule)) {
      const a = Number(r.pm_open_price), b = Number(r.k_target);
      return { rule: "Startprijzen (andere bron — niet beschermd, bewust zo gekozen)", ok: true, detail: a > 0 && b > 0 ? `OmenX $${a.toFixed(2)} · Kalshi $${b.toFixed(2)} (verschil $${Math.abs(a - b).toFixed(2)})` : "nog niet bekend" };
    }
    if (c.rule === "Resultaat klopt tot op de cent") {
      let pay = 0, pnl = 0, back = 0;
      for (const f of fills) { const x = fillPnlOx(f, r.pm_winner, r.k_result, OMX_WIN); pay += x.payout; pnl += x.pnl; back += x.back; }
      return { rule: c.rule, ok: Math.abs(pay - Number(r.payout)) < 0.0002 && Math.abs(pnl - Number(r.pnl)) < 0.0002,
        detail: `uitbetaling $${pay.toFixed(2)}${back ? ` + $${back.toFixed(4)} vooraf gerekende 5% terug` : ""} → resultaat ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(4)}` };
    }
    return { ...c, rule: c.rule.replace(/Polymarket/g, "OmenX"), detail: c.detail.replace(/Polymarket/g, "OmenX").replace(/\bPM\b/g, "OmenX") };
  });
}

// ---------------------------------------------------------------- de taak (elke minuut, loopt ±54 s)

const SEEN = new Map<string, number>();

export async function jobXo(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const settled = await settleXo(db, agent);
  await db.from("pm_xo_ticks").delete().lt("ts", iso(Date.now() - 12 * 3600_000));
  if (s.kill_switch || s.xo_kill_switch || s.xo_enabled === false) return `strategie 11 staat uit/noodstop. ${settled}`;
  const assets: string[] = (Array.isArray(s.xo_assets) && s.xo_assets.length ? s.xo_assets : [...XO_ASSETS]).filter((a: string) => (XO_ASSETS as readonly string[]).includes(a));
  const t0 = Date.now();
  const omC = new Map<string, OmxRound | null>(), kC = new Map<string, KM | null>();
  let polls = 0, events: string[] = [], stakeNote = "";
  while (Date.now() - t0 < 54_000) {
    polls++;
    const now = Date.now();
    try {
      const start = Math.floor(now / W) * W, end = start + W;
      // deno-lint-ignore no-explicit-any
      const prep = await Promise.all(assets.map(async (a): Promise<{ a: string; om: OmxRound; k: KM; r: any } | null> => {
        const key = `${a}:${start}`;
        if (!omC.has(key) || (!omC.get(key) && polls % 10 === 0)) omC.set(key, (await omxRounds(a, 15).catch(() => [])).find((x) => Math.abs(x.start - start) < 2000 && Math.abs(x.end - end) < 2000) ?? null);
        if (!kC.has(key) || (!kC.get(key) && polls % 10 === 0)) kC.set(key, await loadK(db, a, end).catch(() => null));
        const om = omC.get(key), k = kC.get(key);
        const same = !!k && Date.parse(k.open) === start && Date.parse(k.close) === end;
        let { data: r } = await db.from("pm_xo_rounds").select("*").eq("asset", a).eq("start_ts", iso(start)).maybeSingle();
        if (!r) {
          await db.from("pm_xo_rounds").upsert({
            asset: a, start_ts: iso(start), end_ts: iso(end), pm_slug: om?.marketId ?? null, pm_market_id: om?.eventId ?? null, pm_fee_rate: 0.004,
            pm_open_price: om?.open ?? null, k_ticker: k?.ticker ?? null, k_target: k?.target ?? null, k_fee_multiplier: k?.mult ?? null,
            k_open: k?.open ?? null, k_close: k?.close ?? null, status: om && same ? "watching" : "no_trade",
            note: !om ? "ronde niet gevonden op OmenX" : !k ? "markt niet gevonden op Kalshi" : !same ? "ander tijdvak op Kalshi — niet handelen" : null,
          }, { onConflict: "asset,start_ts", ignoreDuplicates: true });
          ({ data: r } = await db.from("pm_xo_rounds").select("*").eq("asset", a).eq("start_ts", iso(start)).maybeSingle());
        }
        if (!r || !om || !k || !same) return null;
        const patch: S = {};
        if (!r.pm_market_id || (r.status === "no_trade" && !(r.fills ?? []).length && now < end)) {
          Object.assign(patch, { pm_slug: om.marketId, pm_market_id: om.eventId, k_ticker: k.ticker, k_target: k.target, k_fee_multiplier: k.mult, k_open: k.open, k_close: k.close, status: "watching", note: null });
        }
        if (r.pm_open_price === null && om.open !== null) patch.pm_open_price = om.open;
        if (Object.keys(patch).length) { patch.updated_at = iso(); await db.from("pm_xo_rounds").update(patch).eq("id", r.id); r = { ...r, ...patch }; }
        return { a, om, k, r };
      }));
      const act = prep.filter((x): x is NonNullable<typeof x> => !!x);
      if (act.length) {
        const tickers = act.map((x) => x.k.ticker);
        const [ob, kb] = await Promise.all([
          Promise.all(act.map((x) => omxBook(x.om.marketId).catch(() => null))),
          kalshiBooks(tickers).catch(async () => new Map<string, KBook>((await Promise.all(tickers.map((t) => kalshiBook(t).then((b) => [t, b] as const).catch(() => null))))
            .filter((x): x is readonly [string, KBook] => !!x))),
        ]);
        const cash = await cashFree(db, s);
        const c = xoCfg(s, cash.balance);
        stakeNote = `inzet max $${c.maxUsd.toFixed(2)} (grote kans $${c.bigMaxUsd.toFixed(2)}) bij saldo $${cash.balance.toFixed(2)}`;
        for (let i = 0; i < act.length; i++) {
          const x = act[i];
          const ev = await tickXo(db, agent, c, x.a, x.om, x.k, x.r, ob[i], kb.get(x.k.ticker) ?? null, now, start, end, cash);
          if (ev) events.push(ev);
        }
      }
    } catch (e) {
      events.push(`fout: ${String(e).slice(0, 120)}`);
      await sleep(3000);
    }
    await sleep(Math.max(150, POLL_MS - (Date.now() - now)));
  }
  await db.from("pm_xo_rounds").update({ status: "no_trade", updated_at: iso() }).eq("status", "watching").lt("end_ts", iso());
  events = [...new Set(events)];
  return `OmenX ↔ Kalshi 15 min (${assets.map((a) => NL[a]).join("/")}): ${polls} prijscontroles${stakeNote ? ` · ${stakeNote}` : ""}${events.length ? ` · ${events.join(" · ")}` : ""}. ${settled}`;
}

const planMin = (oAsks: Level[], kAsks: Level[], ofee: FeeModel, kfee: FeeModel, c: XuCfg) => (b: number) => {
  const p = planCombo({ pm: oAsks, k: kAsks, pmFee: ofee, kFee: kfee }, c, b, 1);
  return p.pairs > 0 && (p.costA < MIN_USD || p.costB < MIN_USD) ? { ...p, pairs: 0 } : p;
};

// deno-lint-ignore no-explicit-any
async function tickXo(db: SupabaseClient, agent: Agent, c: XuCfg, a: string, om: OmxRound, k: KM, r: any, ob: OmxBook | null, kk: KBook | null, now: number, start: number, end: number, cash: { free: number }): Promise<string | null> {
  const best = (l?: Level[]) => l?.[0]?.price ?? null;
  const c1 = best(ob?.up.asks) !== null && best(kk?.noAsks) !== null ? r4(best(ob?.up.asks)! + best(kk?.noAsks)!) : null;
  const c2 = best(ob?.down.asks) !== null && best(kk?.yesAsks) !== null ? r4(best(ob?.down.asks)! + best(kk?.yesAsks)!) : null;
  await db.from("pm_xo_ticks").insert({ round_id: r.id, pm_up_ask: best(ob?.up.asks), pm_down_ask: best(ob?.down.asks), k_yes_ask: best(kk?.yesAsks), k_no_ask: best(kk?.noAsks), c_up_no: c1, c_down_yes: c2 });
  const bestSeen = [c1, c2].filter((x): x is number => x !== null);
  const patch: S = {};
  if (bestSeen.length && (r.best_combined_seen === null || Math.min(...bestSeen) < Number(r.best_combined_seen))) patch.best_combined_seen = Math.min(...bestSeen);
  const fills: Fill[] = r.fills ?? [];
  const tag = `${NL[a]} ${hhmm(start)}`;
  const ofee = omxFee(Number(r.pm_fee_rate ?? 0.004));
  const canTrade = ["watching", "entered"].includes(r.status) && now - start >= c.entryAfter && now <= end - c.stopBefore && fills.length < c.maxFills;
  if (!canTrade || k.fee.kind !== "kalshi" || !ob || !kk) {
    if (canTrade && k.fee.kind !== "kalshi") patch.note = "kostenschema van Kalshi onbekend — niet handelen";
    if (Object.keys(patch).length && patch.note !== r.note) await db.from("pm_xo_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const spent = fills.reduce((s2, f) => s2 + fillCost(f), 0);
  if (Math.min(Math.max(c.maxUsd, c.bigMaxUsd) - spent, cash.free - 1) < 2) {
    if (cash.free < c.maxUsd) patch.note = `testsaldo te laag ($${cash.free.toFixed(2)} vrij)`;
    if (Object.keys(patch).length) await db.from("pm_xo_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  type Cand = { combo: Combo; plan: ReturnType<typeof planCombo>; budget: number; big: boolean };
  const cands: Cand[] = [];
  for (const combo of ["pm_up_k_no", "pm_down_k_yes"] as Combo[]) {
    const oAsks = combo === "pm_up_k_no" ? ob.up.asks : ob.down.asks, kAsks = combo === "pm_up_k_no" ? kk.noAsks : kk.yesAsks;
    const ps = planWithStake(planMin(oAsks, kAsks, ofee, k.fee, c), c, spent, cash.free);
    if (ps) cands.push({ combo, plan: ps.plan, budget: ps.budget, big: ps.big });
  }
  if (!cands.length) {
    const lo = bestSeen.length ? Math.min(...bestSeen) : null;
    patch.note = lo === null ? "geen aanbod" : `beste paar nu ${(lo * 100).toFixed(1)}¢ — na kosten nog geen ${(c.minNet * 100).toFixed(1)}¢ winst per paar`;
    if (patch.note !== r.note || Object.keys(patch).length > 1) await db.from("pm_xo_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  let pick = cands.sort((x, y) => y.plan.net - x.plan.net)[0];
  const seenKey = `${r.id}:${pick.combo}`, prevSeen = SEEN.get(seenKey);
  SEEN.set(seenKey, now);
  if (!prevSeen || now - prevSeen > CONFIRM_WINDOW_MS) {
    await db.from("pm_xo_rounds").update({ ...patch, note: `${COMBO_L[pick.combo]} ${(pick.plan.avgA * 100 + pick.plan.avgB * 100).toFixed(1)}¢ — wacht op bevestiging (2e prijscontrole)`, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const oSide = pick.combo === "pm_up_k_no" ? "up" : "down", kSide = pick.combo === "pm_up_k_no" ? "no" : "yes";
  const oSideOf = (b: OmxBook) => oSide === "up" ? b.up : b.down;
  const kAsksOf = (b: KBook) => kSide === "no" ? b.noAsks : b.yesAsks, kBidsOf = (b: KBook) => kSide === "no" ? b.noBids : b.yesBids;
  // 0) mag je op OmenX nu nieuwe posities openen? + vlak voor het kopen beide boeken opnieuw ophalen en opnieuw rekenen
  let pmBids: Level[] = oSideOf(ob).bids;
  try {
    const [can, o2, k2] = await Promise.all([omxCanOpen(om.marketId), omxBook(om.marketId), kalshiBook(k.ticker)]);
    if (!can.ok) {
      await db.from("pm_xo_rounds").update({ ...patch, note: `OmenX staat op "alleen sluiten": ${String(can.reason).slice(0, 140)}`, updated_at: iso() }).eq("id", r.id);
      return null;
    }
    const ps2 = planWithStake(planMin(oSideOf(o2).asks, kAsksOf(k2), ofee, k.fee, c), c, spent, cash.free);
    if (!ps2 || ps2.plan.pairs <= 0) {
      await db.from("pm_xo_rounds").update({ ...patch, note: "kans verdween bij de controle vlak voor het kopen (verse orderboeken)", updated_at: iso() }).eq("id", r.id);
      return null;
    }
    pick = { ...pick, plan: ps2.plan, budget: ps2.budget, big: ps2.big };
    pmBids = oSideOf(o2).bids;
  } catch { return null; }
  // 1) BEIDE orders tegelijk (IOC)
  const planOAvg = pick.plan.pairs ? pick.plan.costA / pick.plan.pairs : 0, planOFee = pick.plan.pairs ? pick.plan.feesA / pick.plan.pairs : 0;
  const kLim = kalshiLimit(planOAvg, planOFee, pick.plan.worstB, c, k.mult ?? 1);
  if (kLim <= 0) return null;
  const tSend = Date.now();
  let oArr = 0, kArr = 0;
  const [oNow, kNow] = await Promise.all([
    omxBook(om.marketId).then((b) => { oArr = Date.now() - tSend; return b; }).catch(() => null),
    kalshiBook(k.ticker).then((b) => { kArr = Date.now() - tSend; return b; }).catch(() => null),
  ]);
  const oAsks = oNow ? oSideOf(oNow).asks : [], oBids = oNow ? oSideOf(oNow).bids : pmBids;
  const kAsks = kNow ? kAsksOf(kNow) : [], kBids = kNow ? kBidsOf(kNow) : kBidsOf(kk);
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const oFill = oAsks.length ? simulateIOC(oAsks, pick.plan.pairs, pick.plan.worstA, ofee) : none;
  const kFill = kAsks.length ? simulateIOC(kAsks, pick.plan.pairs, kLim, k.fee) : none;
  if (oFill.filled === 0 && kFill.filled === 0) {
    await db.from("pm_xo_rounds").update({ ...patch, note: "beide orders niet gevuld (prijs was al weg) — niets gekocht", updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // 2) tweede poging bij een overschot
  const pairsFirst = Math.min(oFill.filled, kFill.filled);
  const extraO = oFill.filled - pairsFirst, extraK = kFill.filled - pairsFirst;
  let rh: Rehedge | null = null, rhNote = "";
  let unwind = { sold: 0, proceeds: 0, fees: 0 }, kUnwind = { sold: 0, proceeds: 0, fees: 0 };
  if (extraO > 0 || extraK > 0) {
    const t2 = Date.now();
    const [o3, k3] = await Promise.all([omxBook(om.marketId).catch(() => null), kalshiBook(k.ticker).catch(() => null)]);
    const d2 = Date.now() - t2;
    const oA3 = o3 ? oSideOf(o3).asks : [], oB3 = o3 ? oSideOf(o3).bids : oBids;
    const kA3 = k3 ? kAsksOf(k3) : [], kB3 = k3 ? kBidsOf(k3) : kBids;
    const fmt = (ch: { unwindLoss: number; hedgeLoss: number }) => `terugverkopen was goedkoper (${Number.isFinite(ch.unwindLoss) ? `${(ch.unwindLoss * 100).toFixed(1)}¢` : "–"} per aandeel) dan alsnog kopen (${Number.isFinite(ch.hedgeLoss) ? `${(ch.hedgeLoss * 100).toFixed(1)}¢` : "niet mogelijk ≤ $1,01"})`;
    if (extraO > 0) {
      const have = (oFill.cost + oFill.fees) / oFill.filled;
      const ch = chooseRehedge(extraO, have, kA3, k.fee, 1, oB3, ofee);
      if (ch.h) rh = { platform: "k", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(kA3, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraO - (rh?.shares ?? 0));
      if (rest > 0) unwind = simulateSell(oB3, rest, { kind: "omenx", taker: ofee.taker, win: 0 });
      rhNote = rh ? `Kalshi alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    } else {
      const have = (kFill.cost + kFill.fees) / kFill.filled;
      const ch = chooseRehedge(extraK, have, oA3, ofee, 1, kB3, k.fee);
      if (ch.h && ch.h.cost < MIN_USD) ch.h = null;
      if (ch.h) rh = { platform: "pm", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(oA3, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraK - (rh?.shares ?? 0));
      if (rest > 0) kUnwind = simulateSell(kB3, rest, k.fee);
      rhNote = rh ? `OmenX alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    }
  }
  const pairs = r4(pairsFirst + (rh?.shares ?? 0));
  const f: Fill = {
    at: iso(), combo: pick.combo, pairs, pairs_first: pairsFirst, rehedge: rh, rehedge_note: rhNote || undefined, pm_side: oSide, k_side: kSide,
    pm_shares: oFill.filled, pm_avg: r4(oFill.avg), pm_cost: r4(oFill.cost), pm_fees: r5(oFill.fees), pm_levels: levelsUsed(oAsks, oFill.filled, pick.plan.worstA),
    k_shares: kFill.filled, k_avg: r4(kFill.avg), k_cost: r4(kFill.cost), k_fees: r5(kFill.fees), k_levels: levelsUsed(kAsks, kFill.filled, kLim),
    unwind_shares: r4(unwind.sold), unwind_proceeds: r4(unwind.proceeds), unwind_fees: r5(unwind.fees),
    k_unwind_shares: r4(kUnwind.sold), k_unwind_proceeds: r4(kUnwind.proceeds), k_unwind_fees: r5(kUnwind.fees),
    simultaneous: true, pm_delay_ms: oArr,
    combined: pairsFirst ? r4(oFill.avg + kFill.avg) : rh ? r4(rh.platform === "k" ? oFill.avg + rh.avg : kFill.avg + rh.avg) : 0, net_expected: 0,
    limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety },
    book_pm: oAsks.slice(0, 5), book_k: kAsks.slice(0, 5), k_delay_ms: kArr, gap_zone: 0, big_stake: pick.big || undefined,
  };
  f.net_expected = r4(f.pairs - fillCost(f));
  const all = [...fills, f];
  const tot = (h: (x: Fill) => number) => r4(all.reduce((s2, x) => s2 + h(x), 0));
  const { data: upd } = await db.from("pm_xo_rounds").update({
    ...patch, status: "entered", fills: all, pairs: tot((x) => x.pairs), invested: tot((x) => fillCost(x)),
    fees: tot((x) => fillFees(x)), net_expected: tot((x) => x.net_expected), first_entry_at: r.first_entry_at ?? f.at, note: null, updated_at: iso(),
  }).eq("id", r.id).eq("updated_at", r.updated_at).select("*");
  if (!upd?.length) return null;
  await db.from("pm_xo_rounds").update({ audit: auditXo(upd[0]) }).eq("id", r.id);
  cash.free -= fillCost(f);
  await agent.log("trade", `${tag} OmenX ↔ Kalshi: ${f.pairs} paren ${COMBO_L[f.combo]} — OmenX ${(f.pm_avg * 100).toFixed(1)}¢ + Kalshi ${(f.k_avg * 100).toFixed(1)}¢ = ${(f.combined * 100).toFixed(1)}¢, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten (als beide platforms dezelfde uitslag geven)${f.big_stake ? ` (grote kans)` : ""}${f.rehedge_note ? `. Tweede poging: ${f.rehedge_note}` : ""}.`);
  return `${tag} ${f.pairs} paren à ${(f.combined * 100).toFixed(1)}¢`;
}

// ---------------------------------------------------------------- afwikkelen

async function settleXo(db: SupabaseClient, agent: Agent): Promise<string> {
  const open = await roundsToSettle(db, "pm_xo_rounds", "pm_market_id", 60_000);
  let n = 0;
  for (const r of open) {
    try {
      let oW = r.pm_winner as "up" | "down" | null, kR = r.k_result as "yes" | "no" | null;
      const patch: S = {};
      if (!oW && r.pm_market_id) {
        const res = await omxResult(r.pm_market_id);
        oW = res.result;
        if (res.open && !r.pm_open_price) patch.pm_open_price = res.open;
      }
      if (!kR && r.k_ticker) {
        const km = await kalshiMarket(r.k_ticker);
        if (km && ["yes", "no"].includes(km.result)) kR = km.result;
      }
      Object.assign(patch, { pm_winner: oW, k_result: kR });
      if (oW && kR) {
        patch.mismatch = (oW === "up") !== (kR === "yes");
        patch.settled_at = iso();
        if (r.status === "entered" || (r.fills ?? []).length) {
          let pay = 0, pnl = 0;
          for (const f of r.fills ?? []) { const x = fillPnlOx(f, oW, kR, OMX_WIN); pay += x.payout; pnl += x.pnl; }
          Object.assign(patch, { status: "settled", payout: r4(pay), pnl: r4(pnl) });
          if (patch.mismatch) await agent.log(pnl >= 0 ? "trade" : "error", `${NL[r.asset]} ${hhmm(Date.parse(r.start_ts))}: OmenX en Kalshi ONEENS (OmenX ${oW.toUpperCase()}, Kalshi ${kR.toUpperCase()}) → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
        } else patch.status = "no_trade";
        n++;
      }
      const { data: upd } = await db.from("pm_xo_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id).select("*");
      if (patch.status === "settled" && upd?.[0]) await db.from("pm_xo_rounds").update({ audit: auditXo(upd[0]) }).eq("id", r.id);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en) vastgelegd.` : "";
}

async function cashFree(db: SupabaseClient, s: S): Promise<{ free: number; balance: number }> {
  const { data } = await db.from("pm_xo_rounds").select("status, pnl, invested").gte("start_ts", s.xo_reset_at ?? "1970-01-01").in("status", ["entered", "settled"]);
  let free = Number(s.xo_bankroll ?? 100), balance = free;
  for (const r of data ?? []) {
    if (r.status === "settled") { free += Number(r.pnl ?? 0); balance += Number(r.pnl ?? 0); } else free -= Number(r.invested ?? 0);
  }
  return { free, balance };
}
