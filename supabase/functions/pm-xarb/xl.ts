// Strategie 9 (TEST) — Kruis-arbitrage 15 én 5 min: Polymarket (internationaal) ↔ Limitless (ALTIJD paper).
//
// Beide platforms hebben elke 5 en 15 minuten "BTC/ETH Up or Down" met DEZELFDE bron: de Chainlink 60-seconden-TWAP.
// Sterker nog: elke Limitless-ronde is gekoppeld aan de Polymarket-ronde met hetzelfde venster (metadata.externalSlug)
// en wordt "volgens de uitslag en regels van Polymarket" afgerekend. Eén van beide kanten betaalt dus altijd $1.
// De bot handelt alleen als die koppeling klopt (Limitless wijst naar precies deze Polymarket-ronde).
//
// Regels: EXACT die van strategie 6 (koopgrens, minimale winst, veiligheidsmarge, 2 prijscontroles binnen 3 s,
// verse orderboeken vlak voor het kopen, beide orders tegelijk (IOC), tweede poging ≤ $1,01 of terugverkopen,
// meegroeiende inzet 20% / 40% van het eigen testsaldo, max 3 aankopen per ronde, stop 2 min voor het einde).
// 5-minutenrondes: beginnen na 10 s en stoppen 1 min voor het einde (zoals strategie 8).
//
// Eerlijk nagebootst:
// - Limitless houdt kooporders bewust vast (settings.takerDelayMs: 500 ms bij 15 min, 250 ms bij 5 min). De Limitless-kant
//   wordt daarom gevuld tegen het orderboek van NA die wachttijd. De Polymarket-kant meteen.
// - Kosten Polymarket: tarief uit de markt zelf (feeSchedule, nu 5%) × C × p × (1 − p).
// - Kosten Limitless: 5% × C × p × (1 − p) (instelbaar).
// - Minimale order: Polymarket orderMinSize (5 aandelen) en minimaal $1 per kant.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { Agent } from "./agent.ts";
import { type KBook } from "./kalshi.ts";
import { llBook, llFee, llMarket, type LMarket, llSlug, pmSlugTf } from "./limitless.ts";
import { type FeeModel, type Level, simulateIOC, simulateSell, takerFee } from "./xmath.ts";
import {
  auditXc, chooseRehedge, type Fill, fillCost, fillFees, fillPnl, kalshiLimit, levelsUsed, planCombo, type Rehedge, roundsToSettle,
} from "./xc15.ts";
import { planWithStake, stakeCfg, xuCfg, type XuCfg } from "./xu15.ts";

const CLOB = "https://clob.polymarket.com";
const GAMMA = "https://gamma-api.polymarket.com";
export const XL_TFS = [15, 5] as const;
export const XL_ASSETS = ["btc", "eth"] as const;
const NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP" };
// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
type Combo = "pm_up_k_no" | "pm_down_k_yes";
const COMBO_L: Record<Combo, string> = { pm_up_k_no: "UP Polymarket + DOWN Limitless", pm_down_k_yes: "DOWN Polymarket + UP Limitless" };
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" }) + " ET";
export const POLL_MS = 1000, CONFIRM_WINDOW_MS = 3000, MIN_USD = 1;

/** Regels van strategie 6, met de meegroeiende inzet op het eigen saldo; 5 min: later beginnen is niet nodig, eerder stoppen wel. */
export function xlCfg(s: S, tf: number, balance: number): XuCfg {
  const c = stakeCfg(xuCfg(s), s, balance);
  return tf === 5
    ? { ...c, maxGapPct: 0, entryAfter: Number(s.xl_5m_entry_after_sec ?? 10) * 1000, stopBefore: Number(s.xl_5m_stop_before_end_sec ?? 60) * 1000 }
    : { ...c, maxGapPct: 0 };
}
export const llRate = (s: S) => Number(s.xl_ll_fee_rate ?? 0.05);

const parseArr = (x: unknown): string[] => { try { return Array.isArray(x) ? x.map(String) : JSON.parse(String(x ?? "[]")).map(String); } catch { return []; } };

export type PmM = { id: string; slug: string; up: string; down: string; fee: FeeModel; rate: number; minOrder: number; closed: boolean };
// deno-lint-ignore no-explicit-any
export function parsePmMarket(m: any, slug: string): PmM | null {
  if (!m) return null;
  const outs = parseArr(m.outcomes).map((x) => x.toLowerCase()), toks = parseArr(m.clobTokenIds);
  const iu = outs.indexOf("up"), id = outs.indexOf("down");
  if (iu < 0 || id < 0 || !toks[iu] || !toks[id]) return null;
  const fs = typeof m.feeSchedule === "string" ? JSON.parse(m.feeSchedule) : m.feeSchedule;
  const rate = m.feesEnabled === false ? 0 : Number(fs?.rate);
  const fee: FeeModel = m.feesEnabled === false ? { kind: "none", label: "geen kosten" }
    : Number.isFinite(rate) ? { kind: "polymarket", rate, exponent: Number(fs?.exponent ?? 1) } : { kind: "unknown", reason: "kostenschema ontbreekt" };
  return { id: String(m.id), slug, up: toks[iu], down: toks[id], fee, rate: Number.isFinite(rate) ? rate : 0, minOrder: Number(m.orderMinSize) || 5, closed: !!m.closed };
}

export async function loadPm(asset: string, startMs: number, tf: number): Promise<PmM | null> {
  const slug = pmSlugTf(asset, startMs, tf);
  const r = await fetch(`${GAMMA}/events?slug=${slug}`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`Gamma ${r.status}`);
  return parsePmMarket((await r.json())?.[0]?.markets?.[0], slug);
}

export type PBook = { asks: Level[]; bids: Level[] };
export async function pmBooks(tokens: string[]): Promise<Map<string, PBook>> {
  const r = await fetch(`${CLOB}/books`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(tokens.map((t) => ({ token_id: t }))) });
  if (!r.ok) throw new Error(`Polymarket-orderboek ${r.status}`);
  const out = new Map<string, PBook>();
  const lv = (a: { price: string; size: string }[] | undefined) => (a ?? []).map((x) => ({ price: Number(x.price), size: Number(x.size) })).filter((l) => l.size > 0 && l.price > 0 && l.price < 1);
  // deno-lint-ignore no-explicit-any
  for (const b of (await r.json()) as any[]) out.set(String(b.asset_id), { asks: lv(b.asks).sort((a, c) => a.price - c.price), bids: lv(b.bids).sort((a, c) => c.price - a.price) });
  return out;
}

/** Regelcontrole: die van strategie 4 (Polymarket-kosten per niveau) met de Limitless-kostenregel in plaats van die van Kalshi. */
// deno-lint-ignore no-explicit-any
export function auditXl(r: any) {
  const rate = Number(r.k_fee_multiplier ?? 0.05), tf = Number(r.tf ?? 15);
  const fills: Fill[] = r.fills ?? [];
  return auditXc(r, "pm").map((c) => {
    const m = /^#(\d+) Kosten Kalshi/.exec(c.rule);
    if (m) {
      const f = fills[Number(m[1]) - 1];
      const fee = f ? f.k_levels.reduce((a, l) => a + (takerFee(llFee(rate), l.size, l.price) ?? 0), 0) : 0;
      return { rule: `#${m[1]} Kosten Limitless (${(rate * 100).toFixed(0)}% × C × P × (1−P))`, ok: !!f && Math.abs(fee - f.k_fees) < 0.0002, detail: `$${fee.toFixed(4)}` };
    }
    if (/Startprijzen veilig/.test(c.rule)) return { ...c, ok: true, detail: "zelfde bron (Chainlink-TWAP) en Limitless rekent af volgens Polymarket" };
    return {
      ...c,
      rule: c.rule.replace(/Kalshi/g, "Limitless").replace("15-minutenvenster", `${tf}-minutenvenster`),
      detail: c.detail.replace(/Kalshi/g, "Limitless").replace(/YES/g, "UP").replace(/NO\b/g, "DOWN"),
    };
  });
}

// ---------------------------------------------------------------- de taak (elke minuut, loopt ±54 s)

const SEEN = new Map<string, number>();

export async function jobXl(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const settled = await settleXl(db, agent);
  await db.from("pm_xl_ticks").delete().lt("ts", iso(Date.now() - 12 * 3600_000));
  if (s.kill_switch || s.xl_kill_switch || s.xl_enabled === false) return `strategie 9 staat uit/noodstop. ${settled}`;
  const assets: string[] = (Array.isArray(s.xl_assets) && s.xl_assets.length ? s.xl_assets : [...XL_ASSETS]).filter((a: string) => (XL_ASSETS as readonly string[]).includes(a));
  const tfs: number[] = (Array.isArray(s.xl_timeframes) && s.xl_timeframes.length ? s.xl_timeframes.map(Number) : [...XL_TFS]).filter((x: number) => x === 15 || x === 5);
  const rate = llRate(s), lfee = llFee(rate);
  const t0 = Date.now();
  const pmC = new Map<string, PmM | null>(), llC = new Map<string, LMarket | null>();
  let polls = 0, events: string[] = [], stakeNote = "";
  while (Date.now() - t0 < 54_000) {
    polls++;
    const now = Date.now();
    try {
      const jobs = tfs.flatMap((tf) => assets.map((a) => ({ a, tf })));
      // deno-lint-ignore no-explicit-any
      const prep = await Promise.all(jobs.map(async ({ a, tf }): Promise<{ a: string; tf: number; start: number; end: number; pm: PmM; ll: LMarket; r: any } | null> => {
        const W = tf * 60_000, start = Math.floor(now / W) * W, end = start + W;
        const key = `${a}:${tf}:${start}`;
        if (!pmC.has(key) || (!pmC.get(key) && polls % 15 === 0)) pmC.set(key, await loadPm(a, start, tf).catch(() => null));
        if (!llC.has(key) || (!llC.get(key) && polls % 15 === 0)) llC.set(key, await llMarket(llSlug(a, start, tf)).catch(() => null));
        const pm = pmC.get(key), ll = llC.get(key);
        // gekoppeld aan precies deze Polymarket-ronde? anders nooit handelen
        const linked = !!pm && !!ll && ll.external === pm.slug;
        let { data: r } = await db.from("pm_xl_rounds").select("*").eq("asset", a).eq("tf", tf).eq("start_ts", iso(start)).maybeSingle();
        if (!r) {
          await db.from("pm_xl_rounds").upsert({
            asset: a, tf, start_ts: iso(start), end_ts: iso(end), pm_slug: pm?.slug ?? pmSlugTf(a, start, tf), pm_market_id: pm?.id ?? null,
            pm_fee_rate: pm?.rate ?? null, k_fee_multiplier: rate, k_ticker: ll?.slug ?? llSlug(a, start, tf), k_delay_ms: ll?.delayMs ?? null,
            k_target: ll?.openPrice ?? null, k_open: ll?.open || null, k_close: ll?.close || null,
            status: linked ? "watching" : "no_trade",
            note: !pm ? "markt niet gevonden op Polymarket" : !ll ? "markt niet gevonden op Limitless" : !linked ? `Limitless-markt hoort bij ${ll.external ?? "?"}, niet bij ${pm.slug} — niet handelen` : null,
          }, { onConflict: "asset,start_ts,tf", ignoreDuplicates: true });
          ({ data: r } = await db.from("pm_xl_rounds").select("*").eq("asset", a).eq("tf", tf).eq("start_ts", iso(start)).maybeSingle());
        }
        if (!r || !pm || !ll || !linked) return null;
        const patch: S = {};
        if (!r.pm_market_id || r.status === "no_trade" && !(r.fills ?? []).length && now < end) {
          Object.assign(patch, { pm_market_id: pm.id, pm_slug: pm.slug, pm_fee_rate: pm.rate, k_ticker: ll.slug, k_delay_ms: ll.delayMs, k_open: ll.open || null, k_close: ll.close || null, status: "watching", note: null });
        }
        if (r.k_target === null && ll.openPrice !== null) patch.k_target = ll.openPrice;
        if (Object.keys(patch).length) { patch.updated_at = iso(); await db.from("pm_xl_rounds").update(patch).eq("id", r.id); r = { ...r, ...patch }; }
        return { a, tf, start, end, pm, ll, r };
      }));
      const act = prep.filter((x): x is NonNullable<typeof x> => !!x);
      if (act.length) {
        const [pb, lbs] = await Promise.all([
          pmBooks(act.flatMap((x) => [x.pm.up, x.pm.down])),
          Promise.all(act.map((x) => llBook(x.ll.slug).catch(() => null))),
        ]);
        const cash = await cashFree(db, s);
        for (let i = 0; i < act.length; i++) {
          const x = act[i];
          const c = xlCfg(s, x.tf, cash.balance);
          stakeNote = `inzet max $${c.maxUsd.toFixed(2)} (grote kans $${c.bigMaxUsd.toFixed(2)}) bij saldo $${cash.balance.toFixed(2)}`;
          const ev = await tickXl(db, agent, c, x.a, x.tf, x.pm, x.ll, x.r, pb, lbs[i], lfee, rate, now, x.start, x.end, cash);
          if (ev) events.push(ev);
        }
      }
    } catch (e) {
      events.push(`fout: ${String(e).slice(0, 120)}`);
      await sleep(3000);
    }
    await sleep(Math.max(150, POLL_MS - (Date.now() - now)));
  }
  await db.from("pm_xl_rounds").update({ status: "no_trade", updated_at: iso() }).eq("status", "watching").lt("end_ts", iso());
  events = [...new Set(events)];
  return `Polymarket ↔ Limitless ${tfs.join("+")} min (${assets.map((a) => NL[a]).join("/")}): ${polls} prijscontroles${stakeNote ? ` · ${stakeNote}` : ""}${events.length ? ` · ${events.join(" · ")}` : ""}. ${settled}`;
}

/** Plan dat ook de minimale ordergrootte van $1 per kant respecteert. */
const planMin = (pmAsks: Level[], kAsks: Level[], pm: PmM, lfee: FeeModel, c: XuCfg) => (b: number) => {
  const p = planCombo({ pm: pmAsks, k: kAsks, pmFee: pm.fee, kFee: lfee }, c, b, pm.minOrder);
  return p.pairs > 0 && (p.costA < MIN_USD || p.costB < MIN_USD) ? { ...p, pairs: 0 } : p;
};

// deno-lint-ignore no-explicit-any
async function tickXl(db: SupabaseClient, agent: Agent, c: XuCfg, a: string, tf: number, pm: PmM, ll: LMarket, r: any, pb: Map<string, PBook>, lk: KBook | null, lfee: FeeModel, rate: number, now: number, start: number, end: number, cash: { free: number }): Promise<string | null> {
  const up = pb.get(pm.up), dn = pb.get(pm.down);
  const best = (l?: Level[]) => l?.[0]?.price ?? null;
  const c1 = best(up?.asks) !== null && best(lk?.noAsks) !== null ? r4(best(up?.asks)! + best(lk?.noAsks)!) : null;
  const c2 = best(dn?.asks) !== null && best(lk?.yesAsks) !== null ? r4(best(dn?.asks)! + best(lk?.yesAsks)!) : null;
  await db.from("pm_xl_ticks").insert({ round_id: r.id, pm_up_ask: best(up?.asks), pm_down_ask: best(dn?.asks), k_yes_ask: best(lk?.yesAsks), k_no_ask: best(lk?.noAsks), c_up_no: c1, c_down_yes: c2 });
  const bestSeen = [c1, c2].filter((x): x is number => x !== null);
  const patch: S = {};
  if (bestSeen.length && (r.best_combined_seen === null || Math.min(...bestSeen) < Number(r.best_combined_seen))) patch.best_combined_seen = Math.min(...bestSeen);
  const fills: Fill[] = r.fills ?? [];
  const tag = `${NL[a]} ${tf} min ${hhmm(start)}`;
  const canTrade = ["watching", "entered"].includes(r.status) && now - start >= c.entryAfter && now <= end - c.stopBefore && fills.length < c.maxFills && ll.status === "FUNDED" && !pm.closed;
  if (!canTrade || pm.fee.kind === "unknown" || !up || !dn || !lk) {
    if (canTrade && pm.fee.kind === "unknown") patch.note = "kostenschema van Polymarket onbekend — niet handelen";
    if (Object.keys(patch).length && patch.note !== r.note) await db.from("pm_xl_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const spent = fills.reduce((s2, f) => s2 + fillCost(f), 0);
  if (Math.min(Math.max(c.maxUsd, c.bigMaxUsd) - spent, cash.free - 1) < 2) {
    if (cash.free < c.maxUsd) patch.note = `testsaldo te laag ($${cash.free.toFixed(2)} vrij)`;
    if (Object.keys(patch).length) await db.from("pm_xl_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  type Cand = { combo: Combo; plan: ReturnType<typeof planCombo>; budget: number; big: boolean; pmAsks: Level[]; pmBids: Level[]; kAsks: Level[] };
  const cands: Cand[] = [];
  for (const combo of ["pm_up_k_no", "pm_down_k_yes"] as Combo[]) {
    const pmAsks = combo === "pm_up_k_no" ? up.asks : dn.asks, pmBids = combo === "pm_up_k_no" ? up.bids : dn.bids;
    const kAsks = combo === "pm_up_k_no" ? lk.noAsks : lk.yesAsks;
    const ps = planWithStake(planMin(pmAsks, kAsks, pm, lfee, c), c, spent, cash.free);
    if (ps) cands.push({ combo, plan: ps.plan, budget: ps.budget, big: ps.big, pmAsks, pmBids, kAsks });
  }
  if (!cands.length) {
    const lo = bestSeen.length ? Math.min(...bestSeen) : null;
    patch.note = lo === null ? "geen aanbod" : `beste paar nu ${(lo * 100).toFixed(1)}¢ — na kosten nog geen ${(c.minNet * 100).toFixed(1)}¢ winst per paar`;
    if (patch.note !== r.note || Object.keys(patch).length > 1) await db.from("pm_xl_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  let pick = cands.sort((x, y) => y.plan.net - x.plan.net)[0];
  const seenKey = `${r.id}:${pick.combo}`, prevSeen = SEEN.get(seenKey);
  SEEN.set(seenKey, now);
  if (!prevSeen || now - prevSeen > CONFIRM_WINDOW_MS) {
    await db.from("pm_xl_rounds").update({ ...patch, note: `${COMBO_L[pick.combo]} ${(pick.plan.avgA * 100 + pick.plan.avgB * 100).toFixed(1)}¢ — wacht op bevestiging (2e prijscontrole)`, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const pmSide = pick.combo === "pm_up_k_no" ? "up" : "down", kSide = pick.combo === "pm_up_k_no" ? "no" : "yes";
  const tok = pmSide === "up" ? pm.up : pm.down;
  const kAsksOf = (b: KBook) => kSide === "no" ? b.noAsks : b.yesAsks, kBidsOf = (b: KBook) => kSide === "no" ? b.noBids : b.yesBids;
  const kMult = rate / 0.07; // kalshiLimit rekent met 0,07 × mult × p × (1 − p): zo wordt het precies het Limitless-tarief
  // 0) vlak voor het kopen beide orderboeken opnieuw ophalen en opnieuw rekenen
  try {
    const [pb2, lb2] = await Promise.all([pmBooks([tok]), llBook(ll.slug)]);
    const b2 = pb2.get(tok);
    if (!b2) return null;
    const kA2 = kAsksOf(lb2);
    const ps2 = planWithStake(planMin(b2.asks, kA2, pm, lfee, c), c, spent, cash.free);
    if (!ps2 || ps2.plan.pairs <= 0) {
      await db.from("pm_xl_rounds").update({ ...patch, note: "kans verdween bij de controle vlak voor het kopen (verse orderboeken)", updated_at: iso() }).eq("id", r.id);
      return null;
    }
    pick = { ...pick, plan: ps2.plan, budget: ps2.budget, big: ps2.big, pmAsks: b2.asks, pmBids: b2.bids, kAsks: kA2 };
  } catch { return null; }
  // 1) BEIDE orders tegelijk (IOC). Polymarket wordt meteen gevuld; Limitless pas na de wachttijd van Limitless zelf.
  const planPmAvg = pick.plan.pairs ? pick.plan.costA / pick.plan.pairs : 0, planPmFee = pick.plan.pairs ? pick.plan.feesA / pick.plan.pairs : 0;
  const kLim = kalshiLimit(planPmAvg, planPmFee, pick.plan.worstB, c, kMult);
  if (kLim <= 0) return null;
  const tSend = Date.now();
  let pmArr = 0, kArr = 0;
  const [pmNow, lNow] = await Promise.all([
    pmBooks([tok]).then((m) => { pmArr = Date.now() - tSend; return m.get(tok) ?? null; }).catch(() => null),
    sleep(ll.delayMs).then(() => llBook(ll.slug)).then((b) => { kArr = Date.now() - tSend; return b; }).catch(() => null),
  ]);
  const pmAsks = pmNow?.asks ?? [], pmBids = pmNow?.bids ?? pick.pmBids;
  const kAsks = lNow ? kAsksOf(lNow) : [], kBids = lNow ? kBidsOf(lNow) : kBidsOf(lk);
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const pmFill = pmAsks.length ? simulateIOC(pmAsks, pick.plan.pairs, pick.plan.worstA, pm.fee) : none;
  const kFill = kAsks.length ? simulateIOC(kAsks, pick.plan.pairs, kLim, lfee) : none;
  if (pmFill.filled === 0 && kFill.filled === 0) {
    await db.from("pm_xl_rounds").update({ ...patch, note: "beide orders niet gevuld (prijs was al weg) — niets gekocht", updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // 2) tweede poging bij een overschot: goedkoopste van alsnog kopen (≤ $1,01 incl. kosten) of terugverkopen
  const pairsFirst = Math.min(pmFill.filled, kFill.filled);
  const extraPm = pmFill.filled - pairsFirst, extraK = kFill.filled - pairsFirst;
  let rh: Rehedge | null = null, rhNote = "";
  let unwind = { sold: 0, proceeds: 0, fees: 0 }, kUnwind = { sold: 0, proceeds: 0, fees: 0 };
  if (extraPm > 0 || extraK > 0) {
    const t2 = Date.now();
    // Polymarket meteen; elke order op Limitless (alsnog kopen of terugverkopen) weer na de wachttijd
    const [pm2, l2] = await Promise.all([pmBooks([tok]).then((m) => m.get(tok) ?? null).catch(() => null), sleep(ll.delayMs).then(() => llBook(ll.slug)).catch(() => null)]);
    const d2 = Date.now() - t2;
    const pmA2 = pm2?.asks ?? [], pmB2 = pm2?.bids ?? pmBids;
    const kA2 = l2 ? kAsksOf(l2) : [], kB2 = l2 ? kBidsOf(l2) : kBids;
    const fmt = (ch: { unwindLoss: number; hedgeLoss: number }) => `terugverkopen was goedkoper (${Number.isFinite(ch.unwindLoss) ? `${(ch.unwindLoss * 100).toFixed(1)}¢` : "–"} per aandeel) dan alsnog kopen (${Number.isFinite(ch.hedgeLoss) ? `${(ch.hedgeLoss * 100).toFixed(1)}¢` : "niet mogelijk ≤ $1,01"})`;
    if (extraPm > 0) {
      const have = (pmFill.cost + pmFill.fees) / pmFill.filled;
      const ch = chooseRehedge(extraPm, have, kA2, lfee, 1, pmB2, pm.fee);
      if (ch.h && ch.h.cost < MIN_USD) ch.h = null;
      if (ch.h) rh = { platform: "k", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(kA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraPm - (rh?.shares ?? 0));
      if (rest > 0) unwind = simulateSell(pmB2, rest, pm.fee);
      rhNote = rh ? `Limitless alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    } else {
      const have = (kFill.cost + kFill.fees) / kFill.filled;
      const ch = chooseRehedge(extraK, have, pmA2, pm.fee, pm.minOrder, kB2, lfee);
      if (ch.h && ch.h.cost < MIN_USD) ch.h = null;
      if (ch.h) rh = { platform: "pm", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(pmA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraK - (rh?.shares ?? 0));
      if (rest > 0) kUnwind = simulateSell(kB2, rest, lfee);
      rhNote = rh ? `Polymarket alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    }
  }
  const pairs = r4(pairsFirst + (rh?.shares ?? 0));
  const f: Fill = {
    at: iso(), combo: pick.combo, pairs, pairs_first: pairsFirst, rehedge: rh, rehedge_note: rhNote || undefined, pm_side: pmSide, k_side: kSide,
    pm_shares: pmFill.filled, pm_avg: r4(pmFill.avg), pm_cost: r4(pmFill.cost), pm_fees: r5(pmFill.fees), pm_levels: levelsUsed(pmAsks, pmFill.filled, pick.plan.worstA),
    k_shares: kFill.filled, k_avg: r4(kFill.avg), k_cost: r4(kFill.cost), k_fees: r5(kFill.fees), k_levels: levelsUsed(kAsks, kFill.filled, kLim),
    unwind_shares: r4(unwind.sold), unwind_proceeds: r4(unwind.proceeds), unwind_fees: r5(unwind.fees),
    k_unwind_shares: r4(kUnwind.sold), k_unwind_proceeds: r4(kUnwind.proceeds), k_unwind_fees: r5(kUnwind.fees),
    simultaneous: true, pm_delay_ms: pmArr,
    combined: pairsFirst ? r4(pmFill.avg + kFill.avg) : rh ? r4(rh.platform === "k" ? pmFill.avg + rh.avg : kFill.avg + rh.avg) : 0, net_expected: 0,
    limits: { max_combined: c.maxCombined, min_net: c.minNet, safety: c.safety },
    book_pm: pmAsks.slice(0, 5), book_k: kAsks.slice(0, 5), k_delay_ms: kArr, gap_zone: 0, big_stake: pick.big || undefined,
  };
  f.net_expected = r4(f.pairs - fillCost(f));
  const all = [...fills, f];
  const tot = (h: (x: Fill) => number) => r4(all.reduce((s2, x) => s2 + h(x), 0));
  const { data: upd } = await db.from("pm_xl_rounds").update({
    ...patch, status: "entered", fills: all, pairs: tot((x) => x.pairs), invested: tot((x) => fillCost(x)),
    fees: tot((x) => fillFees(x)), net_expected: tot((x) => x.net_expected), first_entry_at: r.first_entry_at ?? f.at, note: null, updated_at: iso(),
  }).eq("id", r.id).eq("updated_at", r.updated_at).select("*");
  if (!upd?.length) return null;
  await db.from("pm_xl_rounds").update({ audit: auditXl(upd[0]) }).eq("id", r.id);
  cash.free -= fillCost(f);
  await agent.log("trade", `${tag} Polymarket ↔ Limitless: ${f.pairs} paren ${COMBO_L[f.combo]} — PM ${(f.pm_avg * 100).toFixed(1)}¢ + Limitless ${(f.k_avg * 100).toFixed(1)}¢ = ${(f.combined * 100).toFixed(1)}¢, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten${f.big_stake ? ` (grote kans)` : ""}${f.rehedge_note ? `. Tweede poging: ${f.rehedge_note}` : ""}. Limitless-order ${ll.delayMs} ms vastgehouden (zoals echt).`);
  return `${tag} ${f.pairs} paren à ${(f.combined * 100).toFixed(1)}¢`;
}

// ---------------------------------------------------------------- afwikkelen

/** Uitslag op Polymarket: pas als de markt gesloten is en één uitkomst op $1 staat. */
// deno-lint-ignore no-explicit-any
export function pmWinnerOf(mk: any): "up" | "down" | null {
  if (!mk?.closed) return null;
  const outs = parseArr(mk.outcomes).map((x) => x.toLowerCase()), prices = parseArr(mk.outcomePrices).map(Number);
  const wi = prices.findIndex((p) => p >= 0.99);
  return wi >= 0 && (outs[wi] === "up" || outs[wi] === "down") ? outs[wi] as "up" | "down" : null;
}

async function settleXl(db: SupabaseClient, agent: Agent): Promise<string> {
  const open = await roundsToSettle(db, "pm_xl_rounds", "pm_market_id", 60_000);
  let n = 0;
  for (const r of open) {
    try {
      let pmW = r.pm_winner as "up" | "down" | null, kR = r.k_result as "yes" | "no" | null;
      if (!pmW && r.pm_market_id) {
        const res = await fetch(`${GAMMA}/markets/${r.pm_market_id}`, { headers: { accept: "application/json" } });
        if (res.ok) pmW = pmWinnerOf(await res.json());
      }
      if (!kR && r.k_ticker) kR = (await llMarket(r.k_ticker))?.result ?? null;
      const patch: S = { pm_winner: pmW, k_result: kR };
      if (pmW && kR) {
        patch.mismatch = (pmW === "up") !== (kR === "yes");
        patch.settled_at = iso();
        if (r.status === "entered" || (r.fills ?? []).length) {
          let pay = 0, pnl = 0;
          for (const f of r.fills ?? []) { const x = fillPnl(f, pmW, kR); pay += x.payout; pnl += x.pnl; }
          Object.assign(patch, { status: "settled", payout: r4(pay), pnl: r4(pnl) });
          if (patch.mismatch) await agent.log(pnl >= 0 ? "trade" : "error", `${NL[r.asset]} ${r.tf} min ${hhmm(Date.parse(r.start_ts))}: Polymarket en Limitless ONEENS (PM ${pmW.toUpperCase()}, Limitless ${kR === "yes" ? "UP" : "DOWN"}) → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
        } else patch.status = "no_trade";
        n++;
      }
      const { data: upd } = await db.from("pm_xl_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id).select("*");
      if (patch.status === "settled" && upd?.[0]) await db.from("pm_xl_rounds").update({ audit: auditXl(upd[0]) }).eq("id", r.id);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en) vastgelegd.` : "";
}

async function cashFree(db: SupabaseClient, s: S): Promise<{ free: number; balance: number }> {
  const { data } = await db.from("pm_xl_rounds").select("status, pnl, invested").gte("start_ts", s.xl_reset_at ?? "1970-01-01").in("status", ["entered", "settled"]);
  let free = Number(s.xl_bankroll ?? 100), balance = free;
  for (const r of data ?? []) {
    if (r.status === "settled") { free += Number(r.pnl ?? 0); balance += Number(r.pnl ?? 0); } else free -= Number(r.invested ?? 0);
  }
  return { free, balance };
}
