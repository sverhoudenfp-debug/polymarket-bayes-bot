// Strategie 6 — Kruis-arbitrage 15 min: Polymarket US ↔ Kalshi (ALTIJD paper).
//
// Polymarket US (gereguleerde Amerikaanse beurs, polymarket.us) en Kalshi hebben elke 15 minuten dezelfde vraag voor
// BTC, ETH, SOL en XRP — en ze gebruiken EXACT dezelfde regel:
//   "Up"/"Yes" als het gemiddelde van 60 CF Benchmarks-RTI-prijzen in de minuut vóór het einde ≥ hetzelfde gemiddelde
//   in de minuut vóór de start (afgerond op 2 decimalen).
// Zelfde bron, zelfde venster, zelfde afronding → één van beide kanten betaalt altijd $1. Het risico van strategie 4
// (twee verschillende prijsbronnen) bestaat hier dus niet; de startprijs-controle valt daarom weg.
//
// Uitvoering is precies als strategie 4: verse orderboeken, 2 prijscontroles achter elkaar, beide orders TEGELIJK (IOC),
// tweede poging (ontbrekende kant alsnog ≤ $1,01 incl. kosten of terugverkopen — de goedkoopste), stop 2 min voor het einde.
//
// Polymarket US-orderboek: één boek per markt voor de "Up"-kant (long). DOWN kopen = de hoogste Up-bieding raken:
// DOWN-prijs = 1 − Up-bieding. Kosten: Θ × C × p × (1 − p) per order, op hele centen (bankiersafronding).
// Θ voor API-handelaren = 0,0695 (instelbaar; de tijdelijke korting van 70% tot 31-12-2026 rekenen we NIET mee).
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { Agent } from "./agent.ts";
import { kalshiBook, kalshiBooks, kalshiFeeModel, kalshiMarket, type KBook } from "./kalshi.ts";
import { type FeeModel, type Level, simulateIOC, simulateSell } from "./xmath.ts";
import {
  auditXc, chooseRehedge, COMBO_NL, type Fill, fillCost, fillFees, fillPnl, kalshiEvent, kalshiLimit, levelsUsed, planCombo, type Rehedge, type XcCfg,
  roundsToSettle,
} from "./xc15.ts";

const K = "https://api.elections.kalshi.com/trade-api/v2";
const GW = "https://gateway.polymarket.us";
const WEB = "https://web.polymarket.us";
const WIN = 900_000;
export const XU_ASSETS = ["btc", "eth", "sol", "xrp"] as const;
const NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP" };
// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
type Combo = "pm_up_k_no" | "pm_down_k_yes";
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" }) + " ET";

/**
 * Kostenfactor Polymarket US die nu geldt. Bots (API) krijgen tijdelijk korting op de kosten
 * (standaard 70% tot en met 31-12-2026). Na die datum telt automatisch weer het volle tarief.
 */
export function usTheta(s: S, base: unknown = s.xu15_pm_theta, now = Date.now()): number {
  const t = Number(base ?? 0.0695);
  const reb = Math.min(1, Math.max(0, Number(s.xu15_pm_rebate ?? 0)));
  const until = Date.parse(String(s.xu15_pm_rebate_until ?? ""));
  const on = reb > 0 && Number.isFinite(until) && now < until;
  return Math.round(t * (on ? 1 - reb : 1) * 1e6) / 1e6;
}

export type XuCfg = XcCfg & { theta: number; bigNet: number; bigMaxUsd: number };
export const xuCfg = (s: S): XuCfg => ({
  maxCombined: Number(s.xu15_max_combined ?? 0.97), minNet: Number(s.xu15_min_net_per_pair ?? 0.01), minRoi: Number(s.xu15_min_roi ?? 0.01),
  safety: Number(s.xu15_safety_margin ?? 0.005), maxUsd: Number(s.xu15_max_usd_per_round ?? 30), maxFills: Number(s.xu15_max_fills ?? 3),
  maxGapPct: 0, entryAfter: Number(s.xu15_entry_after_sec ?? 15) * 1000,
  stopBefore: Number(s.xu15_stop_before_end_sec ?? 120) * 1000, maxSlippage: 0.03, theta: usTheta(s),
  // groot gat: vanaf zoveel winst per paar (na kosten) mag de inzet per ronde omhoog tot bigMaxUsd
  bigNet: Number(s.xu15_big_net_per_pair ?? 0.05), bigMaxUsd: Number(s.xu15_big_max_usd_per_round ?? 40),
});

/** Polltempo: elke ~1 s prijzen checken; elk punt gaat ook naar de grafiek (live per seconde). */
export const POLL_MS = 1000, TICK_EVERY_MS = 900, CONFIRM_WINDOW_MS = 3000;

/**
 * Plan met de gewone inzet; is de winst per paar groot (≥ bigNet), dan mag de inzet tot bigMaxUsd,
 * maar alleen als het grotere plan per paar óók nog ≥ bigNet oplevert.
 */
export function planWithStake<T extends { pairs: number; netPerPair: number }>(plan: (budget: number) => T, c: XuCfg, spent: number, free: number): { plan: T; budget: number; big: boolean } | null {
  const normal = Math.min(c.maxUsd - spent, free - 1), big = Math.min(Math.max(c.bigMaxUsd, c.maxUsd) - spent, free - 1);
  const pN = normal >= 2 ? plan(normal) : null;
  if (big >= 2 && big > normal + 1e-9 && (!pN || pN.pairs <= 0 || pN.netPerPair >= c.bigNet)) {
    const pB = plan(big);
    if (pB.pairs > 0 && pB.netPerPair >= c.bigNet) return { plan: pB, budget: big, big: true };
  }
  return pN && pN.pairs > 0 ? { plan: pN, budget: normal, big: false } : null;
}

/** Event-slug op Polymarket US: <munt>-updown-15m-<JJJJ-MM-DD>-<UUMM>z (starttijd in UTC). */
export function usEventSlug(asset: string, startMs: number, tf = 15): string {
  const d = new Date(startMs).toISOString();
  return `${asset}-updown-${tf}m-${d.slice(0, 10)}-${d.slice(11, 13)}${d.slice(14, 16)}z`;
}
/** Markt-slug zoals Polymarket US die gebruikt (reserve als het event niet opgevraagd kan worden). */
export function usMarketSlugGuess(asset: string, startMs: number, tf = 15): string {
  return `${asset === "btc" ? "cpc" : `cpc${asset}`}-${usEventSlug(asset, startMs, tf)}`;
}

/** Eén Polymarket US-boek (Up-kant) omzetten naar kopen/verkopen van UP en DOWN. */
// deno-lint-ignore no-explicit-any
export function usSides(md: any, nowMs = Date.now(), maxAgeMs = Infinity): { up: { asks: Level[]; bids: Level[] }; down: { asks: Level[]; bids: Level[] }; ageMs: number } | null {
  if (!md || md.state !== "MARKET_STATE_OPEN") return null;
  // het openbare endpoint wordt tot 30 s gecachet: een oud boek is géén echte prijs → niet gebruiken
  const ts = Date.parse(String(md.transactTime ?? ""));
  const ageMs = Number.isFinite(ts) ? Math.max(0, nowMs - ts) : Infinity;
  if (ageMs > maxAgeMs) return null;
  // deno-lint-ignore no-explicit-any
  const lv = (a: any[] | undefined) => (a ?? []).map((x) => ({ price: Number(x?.px?.value), size: Number(x?.qty) }))
    .filter((l) => l.size > 0 && l.price > 0 && l.price < 1);
  const bids = lv(md.bids).sort((a, b) => b.price - a.price), offers = lv(md.offers).sort((a, b) => a.price - b.price);
  const flip = (l: Level) => ({ price: r4(1 - l.price), size: l.size });
  return {
    up: { asks: offers, bids },
    down: { asks: bids.map(flip).sort((a, b) => a.price - b.price), bids: offers.map(flip).sort((a, b) => b.price - a.price) },
    ageMs,
  };
}

export type UsMarket = { slug: string; event: string; fee: FeeModel; theta: number; minOrder: number };
type KMarket = { ticker: string; target: number | null; open: string; close: string; fee: FeeModel; mult: number | null };
export type PBook = { asks: Level[]; bids: Level[]; ageMs?: number };
/** Max. leeftijd van een Polymarket US-orderboek (ms). Ouder = verouderd (cache) → niet handelen. */
export const MAX_BOOK_AGE = 4_000;
/** Strenger bij het echte kopen: het Polymarket US-boek waarop we kopen mag hooguit 2 s oud zijn (zo realistisch mogelijk, alsof het echt geld is). */
export const BUY_MAX_AGE = 2_000;
/** Altijd vers ophalen: de gateway cachet anders tot 30 s. */
export const fresh = (u: string) => fetch(`${u}${u.includes("?") ? "&" : "?"}_=${Date.now()}`, { headers: { accept: "application/json", "cache-control": "no-cache" } });

export async function loadUs(asset: string, startMs: number, theta: number, tf = 15): Promise<UsMarket | null> {
  const event = usEventSlug(asset, startMs, tf);
  let slug: string | null = null;
  try {
    const r = await fetch(`${WEB}/gateway.events.v1.EventsService/GetEventBySlug`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: event }) });
    if (r.status === 404) return null;
    const m = (await r.json())?.event?.markets?.[0];
    // alleen als de regels echt CF Benchmarks RTI zijn (zelfde bron als Kalshi)
    if (m && !/CF Benchmarks/i.test(String(m.description ?? ""))) return null;
    if (m?.slug) slug = String(m.slug);
  } catch { /* reserve hieronder */ }
  slug ??= usMarketSlugGuess(asset, startMs, tf);
  const b = await fresh(`${GW}/v1/markets/${slug}/book`);
  if (!b.ok) return null;
  return { slug, event, fee: { kind: "pmus", theta }, theta, minOrder: 1 };
}

export async function loadK(db: SupabaseClient, asset: string, endMs: number): Promise<KMarket | null> {
  const r = await fetch(`${K}/markets?event_ticker=${kalshiEvent(asset, endMs)}`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Kalshi ${r.status}`);
  const m = (await r.json())?.markets?.[0];
  if (!m) return null;
  const { data: ser } = await db.from("pm_kalshi_series").select("fee_type, fee_multiplier").eq("ticker", `KX${asset.toUpperCase()}15M`).maybeSingle();
  const mult = ser?.fee_multiplier === null || ser?.fee_multiplier === undefined ? null : Number(ser.fee_multiplier);
  const fee = ser ? kalshiFeeModel(ser.fee_type, mult) : { kind: "unknown" as const, reason: "Kalshi-kostenschema onbekend" };
  return { ticker: String(m.ticker), target: Number.isFinite(Number(m.floor_strike)) ? Number(m.floor_strike) : null, open: m.open_time, close: m.close_time,
    fee, mult: fee.kind === "kalshi" ? fee.multiplier : null };
}

/** Orderboeken van Polymarket US; sleutels `<slug>:up` en `<slug>:down` (up = JA/long, down = NEE/short). */
export async function usBooks(slugs: string[]): Promise<Map<string, PBook>> {
  const out = new Map<string, PBook>();
  await Promise.all(slugs.map(async (s) => {
    try {
      const r = await fresh(`${GW}/v1/markets/${s}/book`);
      if (!r.ok) return;
      const sd = usSides((await r.json())?.marketData, Date.now(), MAX_BOOK_AGE);
      if (!sd) return;
      out.set(`${s}:up`, { ...sd.up, ageMs: sd.ageMs });
      out.set(`${s}:down`, { ...sd.down, ageMs: sd.ageMs });
    } catch { /* telt als geen aanbod */ }
  }));
  return out;
}

const SEEN = new Map<string, number>();

// ---------------------------------------------------------------- schaduwteller (1 keer zien)
/**
 * De echte bot koopt pas na 2 keer zien. De schaduwteller noteert elk gat dat maar 1 keer gezien werd en rekent uit
 * wat kopen had opgeleverd: A = optimistisch (tegen de prijs op het moment van zien),
 * B = realistisch (dezelfde orders tegen de orderboeken van de volgende controle, ±1 s later; overschot terugverkocht).
 * Raakt het testsaldo niet aan.
 */
type Pend = { at: number; combo: Combo; plan: ReturnType<typeof planCombo>; seen: number; pmAge: number | null };
const PEND = new Map<number, Pend>();
export type ShadowPlan = { pairs: number; worstA: number; worstB: number; costA: number; costB: number; feesA: number; feesB: number };
export type ShadowEval = { a_pairs: number; a_cost: number; a_net: number; b_pairs: number; b_cost: number; b_net: number; outcome: "vol" | "deels" | "weg"; b_note: string };

export function shadowEval(plan: ShadowPlan, now: { pmAsks: Level[]; pmBids: Level[]; kAsks: Level[]; kBids: Level[] }, pmFee: FeeModel, kFee: FeeModel, c: XcCfg, kMult = 1): ShadowEval {
  const aCost = plan.costA + plan.feesA + plan.costB + plan.feesB;
  const pmAvg = plan.pairs ? plan.costA / plan.pairs : 0, pmFeePer = plan.pairs ? plan.feesA / plan.pairs : 0;
  const kLim = kalshiLimit(pmAvg, pmFeePer, plan.worstB, c, kMult);
  const pmF = now.pmAsks.length ? simulateIOC(now.pmAsks, plan.pairs, plan.worstA, pmFee) : { filled: 0, cost: 0, fees: 0 };
  const kF = now.kAsks.length && kLim > 0 ? simulateIOC(now.kAsks, plan.pairs, kLim, kFee) : { filled: 0, cost: 0, fees: 0 };
  const pairs = Math.min(pmF.filled, kF.filled);
  const extraPm = r4(pmF.filled - pairs), extraK = r4(kF.filled - pairs);
  const uPm = extraPm > 0 ? simulateSell(now.pmBids, extraPm, pmFee) : { sold: 0, proceeds: 0, fees: 0 };
  const uK = extraK > 0 ? simulateSell(now.kBids, extraK, kFee) : { sold: 0, proceeds: 0, fees: 0 };
  const bCost = pmF.cost + pmF.fees + kF.cost + kF.fees - (uPm.proceeds - uPm.fees) - (uK.proceeds - uK.fees);
  const outcome = pairs >= plan.pairs - 1e-9 ? "vol" : pairs > 0 ? "deels" : "weg";
  const note = outcome === "vol" ? "na ±1 s nog volledig te krijgen"
    : `${pmF.filled < plan.pairs ? `PM US nog ${r4(pmF.filled)}/${plan.pairs}` : "PM US nog te krijgen"} · ${kF.filled < plan.pairs ? `Kalshi nog ${r4(kF.filled)}/${plan.pairs}` : "Kalshi nog te krijgen"}${extraPm + extraK > 0 ? ` · overschot ${r4(extraPm + extraK)} terugverkocht` : ""}`;
  return { a_pairs: plan.pairs, a_cost: r4(aCost), a_net: r4(plan.pairs - aCost), b_pairs: r4(pairs), b_cost: r4(bCost), b_net: r4(pairs - bCost), outcome, b_note: note };
}

/** Uitkomst per paar: elke kant die wint betaalt $1 (normaal precies één kant; bij platforms oneens 0 of 2). */
export function shadowPnl(x: { pm_side: string; k_side: string; a_pairs: number; a_cost: number; b_pairs: number; b_cost: number }, pmWinner: string, kResult: string) {
  const pay = (x.pm_side === pmWinner ? 1 : 0) + (x.k_side === kResult ? 1 : 0);
  return { a_pnl: r4(Number(x.a_pairs) * pay - Number(x.a_cost)), b_pnl: r4(Number(x.b_pairs) * pay - Number(x.b_cost)) };
}

/**
 * Actuele koers per munt volgens de CF Benchmarks-index die Polymarket US zelf toont (BRTI, ETHUSD_RTI, …),
 * per seconde. Alleen voor de grafiek op het dashboard; geen invloed op koopbeslissingen.
 */
export async function spotPrices(assets: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const ok = assets.filter((a) => ["btc", "eth", "sol", "xrp"].includes(a));
  if (!ok.length) return out;
  try {
    const r = await fetch(`${WEB}/gateway.asset_prices.v1.AssetPricesService/GetAssetPriceHistory`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ assets: ok.map((a) => `crypto:${a}`), bucket: "ASSET_PRICE_BUCKET_1S", from: String(Math.floor(Date.now() / 1000) - 6) }),
    });
    if (!r.ok) return out;
    // deno-lint-ignore no-explicit-any
    for (const sr of ((await r.json())?.series ?? []) as any[]) {
      const last = sr.candles?.[sr.candles.length - 1];
      const v = Number(last?.close);
      if (Number.isFinite(v) && v > 0) out.set(String(sr.asset?.symbol), v);
    }
  } catch { /* alleen grafiek */ }
  return out;
}

// ---------------------------------------------------------------- de taak (elke minuut, loopt ±54 s)

export async function jobXu15(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const settled = await settleXu(db, agent);
  await settleShadow(db).catch(() => null);
  await db.from("pm_xu15_ticks").delete().lt("ts", iso(Date.now() - 12 * 3600_000));
  if (s.kill_switch || s.xu15_kill_switch || s.xu15_enabled === false) return `strategie 6 staat uit/noodstop. ${settled}`;
  const c = xuCfg(s);
  const assets: string[] = (Array.isArray(s.xu15_assets) && s.xu15_assets.length ? s.xu15_assets : [...XU_ASSETS]).filter((a: string) => (XU_ASSETS as readonly string[]).includes(a));
  const t0 = Date.now();
  const usC = new Map<string, UsMarket | null>(), kC = new Map<string, KMarket | null>();
  let polls = 0, events: string[] = [];
  let spotCache = new Map<string, number>(), spotAt = 0;
  const lastTick = new Map<string, number>();
  let stakeNote = "";
  while (Date.now() - t0 < 54_000) {
    polls++;
    const now = Date.now(), start = Math.floor(now / WIN) * WIN, end = start + WIN;
    try {
      // deno-lint-ignore no-explicit-any
      const prep = await Promise.all(assets.map(async (a): Promise<{ a: string; pm: UsMarket; k: KMarket; r: any } | null> => {
        const key = `${a}:${start}`;
        if (!usC.has(key) || (!usC.get(key) && polls % 20 === 0)) usC.set(key, await loadUs(a, start, c.theta).catch(() => null));
        if (!kC.has(key) || !kC.get(key)) kC.set(key, await loadK(db, a, end).catch(() => null));
        const pm = usC.get(key), k = kC.get(key);
        let { data: r } = await db.from("pm_xu15_rounds").select("*").eq("asset", a).eq("start_ts", iso(start)).maybeSingle();
        if (!r) {
          await db.from("pm_xu15_rounds").upsert({
            asset: a, start_ts: iso(start), end_ts: iso(end), pm_slug: pm?.slug ?? usMarketSlugGuess(a, start), pm_market_id: pm?.event ?? null,
            pm_fee_rate: c.theta, k_fee_multiplier: k?.mult ?? null, k_ticker: k?.ticker ?? null, k_target: k?.target ?? null, k_open: k?.open ?? null, k_close: k?.close ?? null,
            pm_open_price: k?.target ?? null,
            status: pm && k ? "watching" : "no_trade", note: !pm ? "markt niet gevonden op Polymarket US" : !k ? "markt niet gevonden op Kalshi" : null, max_gap_pct: 0,
          }, { onConflict: "asset,start_ts", ignoreDuplicates: true });
          ({ data: r } = await db.from("pm_xu15_rounds").select("*").eq("asset", a).eq("start_ts", iso(start)).maybeSingle());
        }
        if (!r || !pm || !k) return null;
        const patch: S = {};
        if (r.k_fee_multiplier === null && k.mult !== null) patch.k_fee_multiplier = k.mult;
        // kostenfactor kan wijzigen (korting aan/uit); alleen bijwerken zolang er in deze ronde nog niets gekocht is
        if (Number(r.pm_fee_rate) !== c.theta && !(r.fills ?? []).length) patch.pm_fee_rate = c.theta;
        if (!r.k_ticker || r.note === "markt niet gevonden op Polymarket US") Object.assign(patch, { pm_slug: pm.slug, k_ticker: k.ticker, k_open: k.open, k_close: k.close, status: r.status === "no_trade" ? "watching" : r.status, note: null });
        // zelfde index, zelfde regel → de startprijs is op beide platforms dezelfde (Kalshi toont hem als "Target Price")
        if (r.k_target === null && k.target !== null) Object.assign(patch, { k_target: k.target, pm_open_price: k.target });
        if (Object.keys(patch).length) { patch.updated_at = iso(); await db.from("pm_xu15_rounds").update(patch).eq("id", r.id); r = { ...r, ...patch }; }
        return { a, pm, k, r };
      }));
      const live = prep.filter((x): x is NonNullable<typeof x> => !!x);
      if (live.length) {
        const tickers = live.map((x) => x.k.ticker);
        const needSpot = Date.now() - spotAt >= TICK_EVERY_MS;
        const [pb, kb, spot] = await Promise.all([
          usBooks(live.map((x) => x.pm.slug)),
          // één verzoek voor alle Kalshi-boeken; lukt dat niet, dan per markt
          kalshiBooks(tickers).catch(async () => new Map<string, KBook>((await Promise.all(tickers.map((t) => kalshiBook(t).then((b) => [t, b] as const).catch(() => null))))
            .filter((x): x is readonly [string, KBook] => !!x))),
          needSpot ? spotPrices(live.map((x) => x.a)) : Promise.resolve(spotCache),
        ]);
        if (needSpot) { spotCache = spot; spotAt = Date.now(); }
        const cash = await cashFree(db, s);
        const cc = stakeCfg(c, s, cash.balance);
        stakeNote = cc.maxUsd !== c.maxUsd || s.xu15_stake_compound !== false ? `inzet max $${cc.maxUsd.toFixed(2)} per munt (grote kans $${cc.bigMaxUsd.toFixed(2)}) bij saldo $${cash.balance.toFixed(2)}` : "";
        for (const x of live) {
          const ev = await tickXu(db, agent, cc, x.a, x.pm, x.k, x.r, pb, kb, now, start, end, cash, spot.get(x.a) ?? null, lastTick);
          if (ev) events.push(ev);
        }
      }
    } catch (e) {
      events.push(`fout: ${String(e).slice(0, 120)}`);
      await sleep(3000);
    }
    await sleep(Math.max(150, POLL_MS - (Date.now() - now)));
  }
  await db.from("pm_xu15_rounds").update({ status: "no_trade", updated_at: iso() }).eq("status", "watching").lt("end_ts", iso());
  events = [...new Set(events)];
  return `PM US ↔ Kalshi 15m (${assets.map((a) => NL[a]).join("/")}): ${polls} prijscontroles${stakeNote ? ` · ${stakeNote}` : ""}${events.length ? ` · ${events.join(" · ")}` : ""}. ${settled}`;
}

// deno-lint-ignore no-explicit-any
async function tickXu(db: SupabaseClient, agent: Agent, c: XuCfg, a: string, pm: UsMarket, k: KMarket, r: any, pb: Map<string, PBook>, kb: Map<string, KBook>, now: number, start: number, end: number, cash: { free: number }, spot: number | null = null, lastTick: Map<string, number> = new Map()): Promise<string | null> {
  const up = pb.get(`${pm.slug}:up`), dn = pb.get(`${pm.slug}:down`), kk = kb.get(k.ticker);
  const best = (l?: Level[]) => l?.[0]?.price ?? null;
  const c1 = best(up?.asks) !== null && best(kk?.noAsks) !== null ? r4(best(up?.asks)! + best(kk?.noAsks)!) : null;
  const c2 = best(dn?.asks) !== null && best(kk?.yesAsks) !== null ? r4(best(dn?.asks)! + best(kk?.yesAsks)!) : null;
  // grafiekpunt elke controle (±1 s); bij een kans altijd
  const near = [c1, c2].some((x) => x !== null && x <= c.maxCombined + 1e-9);
  if (near || now - (lastTick.get(r.id) ?? 0) >= TICK_EVERY_MS) {
    lastTick.set(r.id, now);
    await db.from("pm_xu15_ticks").insert({ round_id: r.id, pm_up_ask: best(up?.asks), pm_down_ask: best(dn?.asks), k_yes_ask: best(kk?.yesAsks), k_no_ask: best(kk?.noAsks), c_up_no: c1, c_down_yes: c2, spot });
  }
  // schaduwteller: gat van de vorige controle nu nog een keer bekijken
  const pend = PEND.get(r.id);
  if (pend && now > pend.at) {
    PEND.delete(r.id);
    if (now - pend.at <= 10_000 && up && dn && kk) {
      const pmA = pend.combo === "pm_up_k_no" ? up : dn, kA = pend.combo === "pm_up_k_no" ? kk.noAsks : kk.yesAsks, kB = pend.combo === "pm_up_k_no" ? kk.noBids : kk.yesBids;
      const spent0 = (r.fills ?? []).reduce((s2: number, f: Fill) => s2 + fillCost(f), 0);
      const again = planWithStake((b) => planCombo({ pm: pmA.asks, k: kA, pmFee: pm.fee, kFee: k.fee }, c, b, pm.minOrder), c, spent0, cash.free);
      // nog steeds een kans → de echte bot ziet hem 2 keer en handelt zelf; alleen echte 1-keer-gaten tellen
      if (!again) {
        const ev = shadowEval(pend.plan, { pmAsks: pmA.asks, pmBids: pmA.bids, kAsks: kA, kBids: kB }, pm.fee, k.fee, c, k.mult ?? 1);
        await db.from("pm_xu15_shadow").insert({
          round_id: r.id, asset: a, start_ts: iso(start), seen_at: iso(pend.at), check_at: iso(now), gap_ms: now - pend.at, combo: pend.combo,
          pm_side: pend.combo === "pm_up_k_no" ? "up" : "down", k_side: pend.combo === "pm_up_k_no" ? "no" : "yes",
          seen_combined: pend.seen, seen_net_per_pair: r4(pend.plan.netPerPair), pm_book_age_ms: pend.pmAge, ...ev,
        });
      }
    }
  }
  const bestSeen = [c1, c2].filter((x): x is number => x !== null);
  const patch: S = {};
  if (bestSeen.length && (r.best_combined_seen === null || Math.min(...bestSeen) < Number(r.best_combined_seen))) patch.best_combined_seen = Math.min(...bestSeen);
  const fills: Fill[] = r.fills ?? [];
  const tag = `${NL[a]} ${hhmm(start)}`;
  const canTrade = ["watching", "entered"].includes(r.status) && now - start >= c.entryAfter && now <= end - c.stopBefore && fills.length < c.maxFills;
  if (!canTrade || k.fee.kind !== "kalshi" || !up || !dn || !kk) {
    if (canTrade && k.fee.kind !== "kalshi") patch.note = "kostenschema van Kalshi onbekend — niet handelen";
    if (Object.keys(patch).length) await db.from("pm_xu15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const spent = fills.reduce((s2, f) => s2 + fillCost(f), 0);
  if (Math.min(Math.max(c.maxUsd, c.bigMaxUsd) - spent, cash.free - 1) < 2) {
    if (cash.free < c.maxUsd) patch.note = `testsaldo te laag ($${cash.free.toFixed(2)} vrij)`;
    if (Object.keys(patch).length) await db.from("pm_xu15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const cands: { combo: Combo; plan: ReturnType<typeof planCombo>; budget: number; big: boolean; pmAsks: Level[]; pmBids: Level[]; kAsks: Level[] }[] = [];
  for (const combo of ["pm_up_k_no", "pm_down_k_yes"] as Combo[]) {
    const pmAsks = combo === "pm_up_k_no" ? up.asks : dn.asks, pmBids = combo === "pm_up_k_no" ? up.bids : dn.bids;
    const kAsks = combo === "pm_up_k_no" ? kk.noAsks : kk.yesAsks;
    const ps = planWithStake((b) => planCombo({ pm: pmAsks, k: kAsks, pmFee: pm.fee, kFee: k.fee }, c, b, pm.minOrder), c, spent, cash.free);
    if (ps) cands.push({ combo, plan: ps.plan, budget: ps.budget, big: ps.big, pmAsks, pmBids, kAsks });
  }
  if (!cands.length) {
    const lo = bestSeen.length ? Math.min(...bestSeen) : null;
    patch.note = lo === null ? "geen aanbod" : `beste paar nu ${(lo * 100).toFixed(1)}¢ — na kosten nog geen ${(c.minNet * 100).toFixed(1)}¢ winst per paar`;
    if (patch.note !== r.note || Object.keys(patch).length > 1) await db.from("pm_xu15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  let pick = cands.sort((x, y) => y.plan.net - x.plan.net)[0];
  const seenKey = `${r.id}:${pick.combo}`, prevSeen = SEEN.get(seenKey);
  SEEN.set(seenKey, now);
  if (!prevSeen || now - prevSeen > CONFIRM_WINDOW_MS) {
    PEND.set(r.id, { at: now, combo: pick.combo, plan: pick.plan, seen: r4(pick.plan.avgA + pick.plan.avgB), pmAge: (pick.combo === "pm_up_k_no" ? up.ageMs : dn.ageMs) ?? null });
    await db.from("pm_xu15_rounds").update({ ...patch, note: `${COMBO_NL[pick.combo].replace("Polymarket", "PM US")} ${(pick.plan.avgA * 100 + pick.plan.avgB * 100).toFixed(1)}¢ — wacht op bevestiging (2e prijscontrole)`, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const pmSide = pick.combo === "pm_up_k_no" ? "up" : "down", kSide = pick.combo === "pm_up_k_no" ? "no" : "yes";
  const key = `${pm.slug}:${pmSide}`;
  // 0) vlak voor het kopen beide orderboeken opnieuw ophalen en opnieuw rekenen
  try {
    const [pb2, kb2] = await Promise.all([usBooks([pm.slug]), kalshiBook(k.ticker)]);
    const b2 = pb2.get(key);
    if (!b2) return null;
    if ((b2.ageMs ?? Infinity) > BUY_MAX_AGE) {
      await db.from("pm_xu15_rounds").update({ ...patch, note: `niet gekocht: Polymarket-prijs ${((b2.ageMs ?? 0) / 1000).toFixed(1)} s oud (max ${BUY_MAX_AGE / 1000} s)`, updated_at: iso() }).eq("id", r.id);
      return null;
    }
    const kA2 = kSide === "no" ? kb2.noAsks : kb2.yesAsks;
    const ps2 = planWithStake((b) => planCombo({ pm: b2.asks, k: kA2, pmFee: pm.fee, kFee: k.fee }, c, b, pm.minOrder), c, spent, cash.free);
    const plan2 = ps2?.plan;
    if (!ps2 || !plan2 || plan2.pairs <= 0) {
      await db.from("pm_xu15_rounds").update({ ...patch, note: "kans verdween bij de controle vlak voor het kopen (verse orderboeken)", updated_at: iso() }).eq("id", r.id);
      return null;
    }
    pick = { ...pick, plan: plan2, budget: ps2.budget, big: ps2.big, pmAsks: b2.asks, pmBids: b2.bids, kAsks: kA2 };
  } catch { return null; }
  // 1) BEIDE orders tegelijk (IOC) met vaste limieten, gevuld tegen de verse boeken op het moment van aankomst
  const planPmAvg = pick.plan.pairs ? pick.plan.costA / pick.plan.pairs : 0, planPmFee = pick.plan.pairs ? pick.plan.feesA / pick.plan.pairs : 0;
  const kLim = kalshiLimit(planPmAvg, planPmFee, pick.plan.worstB, c, k.mult ?? 1);
  if (kLim <= 0) return null;
  const tSend = Date.now();
  let pmArr = 0, kArr = 0;
  const [pmNow, kNow] = await Promise.all([
    usBooks([pm.slug]).then((m) => { pmArr = Date.now() - tSend; return m.get(key) ?? null; }).catch(() => null),
    kalshiBook(k.ticker).then((b) => { kArr = Date.now() - tSend; return b; }).catch(() => null),
  ]);
  const pmAsks = pmNow?.asks ?? [], pmBids = pmNow?.bids ?? pick.pmBids;
  const kAsks = kNow ? (kSide === "no" ? kNow.noAsks : kNow.yesAsks) : [];
  const kBids = kNow ? (kSide === "no" ? kNow.noBids : kNow.yesBids) : (kSide === "no" ? kk.noBids : kk.yesBids);
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  let pmFill = pmAsks.length ? simulateIOC(pmAsks, pick.plan.pairs, pick.plan.worstA, pm.fee) : none;
  const kFill = kAsks.length ? simulateIOC(kAsks, pick.plan.pairs, kLim, k.fee) : none;
  // 1b) nacontrole (zoals met echt geld): vlak na het versturen een vers Polymarket-boek. Bieden kopers daar al méér dan
  //     wat wij zouden betalen, dan was dat goedkope aanbod al weg (verouderde prijs). Alleen aanbod dat minstens zo duur is
  //     als het hoogste bod van nu, telt als echt gekocht; de rest van de Kalshi-kant wordt hieronder teruggedraaid.
  let staleNote = "", postBid: number | null = null, pmFilledBefore = pmFill.filled;
  if (pmFill.filled > 0) {
    const post = await usBooks([pm.slug]).then((m) => m.get(key) ?? null).catch(() => null);
    postBid = post?.bids?.length ? Math.max(...post.bids.map((l) => l.price)) : null;
    if (postBid !== null && postBid > pmFill.avg + 1e-9) {
      const still = pmAsks.filter((l) => l.price >= postBid! - 1e-9);
      const refill = still.length ? simulateIOC(still, pick.plan.pairs, pick.plan.worstA, pm.fee) : none;
      staleNote = `Polymarket-prijs bleek verouderd: kopers boden direct daarna ${(postBid * 100).toFixed(1)}¢, meer dan de ${(pmFill.avg * 100).toFixed(1)}¢ die we zouden betalen → ${refill.filled} van ${pmFill.filled} aandelen telt als gekocht`;
      pmFill = refill;
    }
  }
  if (pmFill.filled === 0 && kFill.filled === 0) {
    await db.from("pm_xu15_rounds").update({ ...patch, note: "beide orders niet gevuld (prijs was al weg) — niets gekocht", updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // 2) tweede poging bij een overschot: goedkoopste van alsnog kopen (≤ $1,01 incl. kosten) of terugverkopen
  const pairsFirst = Math.min(pmFill.filled, kFill.filled);
  const extraPm = pmFill.filled - pairsFirst, extraK = kFill.filled - pairsFirst;
  let rh: Rehedge | null = null, rhNote = "";
  let unwind = { sold: 0, proceeds: 0, fees: 0 }, kUnwind = { sold: 0, proceeds: 0, fees: 0 };
  if (extraPm > 0 || extraK > 0) {
    const t2 = Date.now();
    const [pm2, k2] = await Promise.all([usBooks([pm.slug]).then((m) => m.get(key) ?? null).catch(() => null), kalshiBook(k.ticker).catch(() => null)]);
    const d2 = Date.now() - t2;
    const pmA2 = pm2?.asks ?? [], pmB2 = pm2?.bids ?? pmBids;
    const kA2 = k2 ? (kSide === "no" ? k2.noAsks : k2.yesAsks) : [], kB2 = k2 ? (kSide === "no" ? k2.noBids : k2.yesBids) : kBids;
    const fmt = (ch: { unwindLoss: number; hedgeLoss: number }) => `terugverkopen was goedkoper (${Number.isFinite(ch.unwindLoss) ? `${(ch.unwindLoss * 100).toFixed(1)}¢` : "–"} per aandeel) dan alsnog kopen (${Number.isFinite(ch.hedgeLoss) ? `${(ch.hedgeLoss * 100).toFixed(1)}¢` : "niet mogelijk ≤ $1,01"})`;
    if (extraPm > 0) {
      const have = (pmFill.cost + pmFill.fees) / pmFill.filled;
      const ch = chooseRehedge(extraPm, have, kA2, k.fee, 1, pmB2, pm.fee);
      if (ch.h) rh = { platform: "k", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r4(ch.h.fees), levels: levelsUsed(kA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraPm - (rh?.shares ?? 0));
      if (rest > 0) unwind = simulateSell(pmB2, rest, pm.fee);
      rhNote = rh ? `Kalshi alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    } else {
      const have = (kFill.cost + kFill.fees) / kFill.filled;
      const ch = chooseRehedge(extraK, have, pmA2, pm.fee, pm.minOrder, kB2, k.fee);
      if (ch.h) rh = { platform: "pm", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(pmA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraK - (rh?.shares ?? 0));
      if (rest > 0) kUnwind = simulateSell(kB2, rest, k.fee);
      rhNote = rh ? `PM US alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    }
  }
  const pairs = r4(pairsFirst + (rh?.shares ?? 0));
  const f: Fill = {
    at: iso(), combo: pick.combo, pairs, pairs_first: pairsFirst, rehedge: rh, rehedge_note: rhNote || undefined, pm_side: pmSide, k_side: kSide,
    pm_shares: pmFill.filled, pm_avg: r4(pmFill.avg), pm_cost: r4(pmFill.cost), pm_fees: r5(pmFill.fees), pm_levels: levelsUsed(pmAsks, pmFill.filled, pick.plan.worstA),
    k_shares: kFill.filled, k_avg: r4(kFill.avg), k_cost: r4(kFill.cost), k_fees: r4(kFill.fees), k_levels: levelsUsed(kAsks, kFill.filled, kLim),
    unwind_shares: Math.floor(unwind.sold + 1e-9), unwind_proceeds: r4(unwind.proceeds), unwind_fees: r5(unwind.fees),
    k_unwind_shares: Math.floor(kUnwind.sold + 1e-9), k_unwind_proceeds: r4(kUnwind.proceeds), k_unwind_fees: r4(kUnwind.fees),
    simultaneous: true, pm_delay_ms: pmArr, pm_book_age_ms: pmNow?.ageMs !== undefined ? Math.round(pmNow.ageMs) : undefined,
    post_check: { bid_after: postBid, wanted: pmFilledBefore, counted: pmFill.filled, stale: !!staleNote }, stale_note: staleNote || undefined,
    combined: pairsFirst ? r4(pmFill.avg + kFill.avg) : rh ? r4(rh.platform === "k" ? pmFill.avg + rh.avg : kFill.avg + rh.avg) : 0, net_expected: 0,
    limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety },
    book_pm: pmAsks.slice(0, 5), book_k: kAsks.slice(0, 5), k_delay_ms: kArr, gap_zone: 0, big_stake: pick.big || undefined,
  };
  f.net_expected = r4(f.pairs - fillCost(f));
  const all = [...fills, f];
  const tot = (g: (x: Fill) => number) => r4(all.reduce((s2, x) => s2 + g(x), 0));
  const { data: upd } = await db.from("pm_xu15_rounds").update({
    ...patch, status: "entered", fills: all, pairs: tot((x) => x.pairs), invested: tot((x) => fillCost(x)),
    fees: tot((x) => fillFees(x)), net_expected: tot((x) => x.net_expected), first_entry_at: r.first_entry_at ?? f.at, note: null, updated_at: iso(),
  }).eq("id", r.id).eq("updated_at", r.updated_at).select("*");
  if (!upd?.length) return null;
  await db.from("pm_xu15_rounds").update({ audit: auditXc(upd[0], "us") }).eq("id", r.id);
  cash.free -= fillCost(f);
  await agent.log("trade", `${tag} PM US ↔ Kalshi: ${f.pairs} paren ${COMBO_NL[f.combo].replace("Polymarket", "PM US")} — PM US ${(f.pm_avg * 100).toFixed(1)}¢ + Kalshi ${(f.k_avg * 100).toFixed(1)}¢ = ${(f.combined * 100).toFixed(1)}¢, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten${f.big_stake ? ` (grote kans: inzet tot $${c.bigMaxUsd.toFixed(0)})` : ""}${f.rehedge_note ? `. Tweede poging: ${f.rehedge_note}` : ""}. Beide orders tegelijk verstuurd.`);
  return `${tag} ${f.pairs} paren à ${(f.combined * 100).toFixed(1)}¢`;
}

// ---------------------------------------------------------------- afwikkelen

/** Uitslag op Polymarket US: settlement 1 = Up, 0 = Down (pas beschikbaar na afwikkeling). */
export async function usResult(slug: string): Promise<"up" | "down" | null> {
  const r = await fresh(`${GW}/v1/markets/${slug}/settlement`);
  if (!r.ok) return null;
  const v = Number((await r.json())?.settlement);
  return v === 1 ? "up" : v === 0 ? "down" : null;
}

async function settleShadow(db: SupabaseClient): Promise<void> {
  const { data: open } = await db.from("pm_xu15_shadow").select("*").is("settled_at", null).lt("start_ts", iso(Date.now() - WIN - 30_000)).limit(100);
  if (!open?.length) return;
  const { data: rs } = await db.from("pm_xu15_rounds").select("id, pm_winner, k_result").in("id", [...new Set(open.map((x) => x.round_id))]);
  const m = new Map((rs ?? []).map((x) => [x.id, x]));
  for (const x of open) {
    const r = m.get(x.round_id);
    if (!r?.pm_winner || !r?.k_result) continue;
    await db.from("pm_xu15_shadow").update({ ...shadowPnl(x, r.pm_winner, r.k_result), pm_winner: r.pm_winner, k_result: r.k_result, settled_at: iso() }).eq("id", x.id);
  }
}

async function settleXu(db: SupabaseClient, agent: Agent): Promise<string> {
  const open = await roundsToSettle(db, "pm_xu15_rounds", "pm_slug", 30_000);
  let n = 0;
  for (const r of open ?? []) {
    try {
      let pmW = r.pm_winner as "up" | "down" | null, kR = r.k_result as "yes" | "no" | null;
      if (!pmW && r.pm_slug) pmW = await usResult(r.pm_slug);
      if (!kR && r.k_ticker) {
        const km = await kalshiMarket(r.k_ticker);
        if (km && ["yes", "no"].includes(km.result)) kR = km.result;
      }
      const patch: S = { pm_winner: pmW, k_result: kR };
      if (pmW && kR) {
        patch.mismatch = (pmW === "up") !== (kR === "yes");
        patch.settled_at = iso();
        if (r.status === "entered" || (r.fills ?? []).length) {
          let pay = 0, pnl = 0;
          for (const f of r.fills ?? []) { const x = fillPnl(f, pmW, kR); pay += x.payout; pnl += x.pnl; }
          Object.assign(patch, { status: "settled", payout: r4(pay), pnl: r4(pnl) });
          if (patch.mismatch) await agent.log(pnl >= 0 ? "trade" : "error", `${NL[r.asset]} ${hhmm(Date.parse(r.start_ts))}: PM US en Kalshi ONEENS (PM US ${pmW.toUpperCase()}, Kalshi ${kR.toUpperCase()}) → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
        } else patch.status = "no_trade";
        n++;
      }
      const { data: upd } = await db.from("pm_xu15_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id).select("*");
      if (patch.status === "settled" && upd?.[0]) await db.from("pm_xu15_rounds").update({ audit: auditXc(upd[0], "us") }).eq("id", r.id);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en) vastgelegd.` : "";
}

async function cashFree(db: SupabaseClient, s: S): Promise<{ free: number; balance: number }> {
  const { data } = await db.from("pm_xu15_rounds").select("status, pnl, invested").gte("start_ts", s.xu15_reset_at ?? "1970-01-01").in("status", ["entered", "settled"]);
  let free = Number(s.xu15_bankroll ?? 1000), balance = free;
  for (const r of data ?? []) {
    if (r.status === "settled") { free += Number(r.pnl ?? 0); balance += Number(r.pnl ?? 0); } else free -= Number(r.invested ?? 0);
  }
  return { free, balance };
}

/**
 * Meegroeiende inzet: max per munt per ronde = een vast percentage van het huidige saldo (afgewikkelde winst/verlies meegeteld),
 * zodat de inzet meegroeit als het saldo groeit (en krimpt als het daalt). Standaard 20% (grote kans 40%), plafond $400 per munt per ronde.
 * Uit (xu15_stake_compound = false) → de vaste bedragen uit de instellingen.
 */
export function stakeCfg(c: XuCfg, s: S, balance: number): XuCfg {
  if (s.xu15_stake_compound === false || !Number.isFinite(balance)) return c;
  const pct = Number(s.xu15_stake_pct ?? 0.2), bigPct = Number(s.xu15_big_stake_pct ?? 0.4);
  const cent = (x: number) => Math.floor(x * 100) / 100;
  // Plafond (keuze eigenaar 16 dec): nooit meer dan $400 per munt per ronde, ook niet bij een grote kans.
  // Grotere bedragen nemen hele prijsniveaus leeg; dan is de papieruitkomst in het echt niet meer haalbaar.
  const cap = Number(s.xu15_stake_cap ?? 400);
  const maxUsd = Math.min(cap, Math.max(5, cent(balance * pct)));
  return { ...c, maxUsd, bigMaxUsd: Math.min(cap, Math.max(maxUsd, cent(balance * bigPct))) };
}
