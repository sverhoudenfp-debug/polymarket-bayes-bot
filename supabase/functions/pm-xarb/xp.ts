// Strategie 10 (TEST) — Kruis-arbitrage 15 én 5 min: Polymarket (internationaal) ↔ predict.fun (ALTIJD paper).
//
// LET OP: andere prijsbron. Polymarket: Chainlink BTC/USD 60 s-TWAP. predict.fun: Chainlink BTC/USDT (middenprijs van Binance).
// Liggen de startprijzen uit elkaar en eindigt de koers daartussen, dan kunnen beide kanten verliezen. De gebruiker wilde dit
// bewust toch testen met EXACT de regels van strategie 6 (dus zonder extra startprijscontrole). Elke ronde bewaart beide
// startprijzen en of de uitslagen gelijk waren, zodat je ziet hoe vaak het misgaat. Gelijke prijs op predict.fun = 50/50.
//
// Regels = strategie 6: koopgrens, minimale winst, veiligheidsmarge, 2 prijscontroles binnen 3 s, verse orderboeken vlak voor
// het kopen, beide orders tegelijk (IOC), tweede poging ≤ $1,01 of terugverkopen, meegroeiende inzet 20% / 40% van het eigen
// testsaldo, max 3 aankopen per ronde, stop 2 min voor het einde (5 min: start na 10 s, stop 1 min voor het einde).
//
// Eerlijk nagebootst:
// - Kosten Polymarket uit de markt zelf; kosten predict.fun = feeRateBps/10000 × min(p, 1 − p) × aandelen, bij kopen ingehouden in
//   aandelen. Voorzichtig gerekend: elk ingehouden aandeel kost $1 (zo erg als het kan worden).
// - predict.fun staat 240 verzoeken per minuut toe: hun orderboeken worden elke 2 s ververst (Polymarket elke seconde);
//   vlak voor het kopen worden beide altijd opnieuw opgehaald.
// - Een eventuele "speedBump" (wachttijd) van predict.fun wordt meegenomen.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { Agent } from "./agent.ts";
import { type KBook } from "./kalshi.ts";
import { pfBook, pfFee, pfKey, type PfMarket, pfRound } from "./predictfun.ts";
import { type FeeModel, type Level, simulateIOC, simulateSell, takerFee, unitFee } from "./xmath.ts";
import {
  auditXc, chooseRehedge, comboAllowed, type Fill, fillCost, fillFees, holdings, levelsUsed, planCombo, type Rehedge, roundsToSettle,
} from "./xc15.ts";
import { loadPm, type PBook, pmBooks, type PmM, pmWinnerOf } from "./xl.ts";
import { planWithStake, stakeCfg, xuCfg, type XuCfg } from "./xu15.ts";

const GAMMA = "https://gamma-api.polymarket.com";
export const XP_TFS = [15, 5] as const;
export const XP_ASSETS = ["btc", "eth", "sol", "xrp", "bnb"] as const;
const NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP", bnb: "BNB" };
// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
type Combo = "pm_up_k_no" | "pm_down_k_yes";
const COMBO_L: Record<Combo, string> = { pm_up_k_no: "UP Polymarket + DOWN predict.fun", pm_down_k_yes: "DOWN Polymarket + UP predict.fun" };
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" }) + " ET";
export const POLL_MS = 1000, PF_EVERY = 2, PF_MAX_AGE_MS = 2600, CONFIRM_WINDOW_MS = 3000, MIN_USD = 1;

/** Regels van strategie 6 met meegroeiende inzet op het eigen saldo; 5 min: start na 10 s, stop 1 min voor het einde. */
/** Eerdere versie van de startprijs-regel (8-12-2026, 15:47–17:00): alleen een "allebei verlies"-gebied > 0,008% blokkeren.
 * Blijft alleen bestaan om oudere trades eerlijk te controleren. */
export const XP_MAX_GAP_DEFAULT = 0.00008;
export const xpMaxGap = (s: S) => { const v = Number(s.xp_max_gap_pct ?? XP_MAX_GAP_DEFAULT); return Number.isFinite(v) && v >= 0 ? v : XP_MAX_GAP_DEFAULT; };

/**
 * Startprijs-regel (8-12-2026, 17:00): een combinatie mag alleen als de startprijzen minstens `minBuffer` (deel van de prijs)
 * in het VOORDEEL van die combinatie uit elkaar liggen. Dat gat is de buffer tegen het schommelen van het verschil tussen
 * de twee prijsbronnen tijdens de ronde.
 *   - UP Polymarket + DOWN predict.fun: buffer = (predict.fun-start − Polymarket-start) ÷ Polymarket-start
 *   - DOWN Polymarket + UP predict.fun: buffer = (Polymarket-start − predict.fun-start) ÷ Polymarket-start
 * Een negatieve buffer betekent een "allebei verlies"-gebied: die combinatie mag dus nooit (bij minBuffer ≥ 0).
 * Liggen de startprijzen te dicht bij elkaar, dan heeft geen van beide genoeg buffer en slaat de bot de ronde over.
 */
export const XP_MIN_BUFFER_DEFAULT = 0.0002;
export const xpMinBuffer = (s: S) => { const v = Number(s.xp_min_buffer_pct ?? XP_MIN_BUFFER_DEFAULT); return Number.isFinite(v) && v >= -0.005 && v <= 0.005 ? v : XP_MIN_BUFFER_DEFAULT; };
export type BufferCheck = { ok: boolean; buffer: number | null; bufferUsd: number | null; needUsd: number | null; why: string };
export function bufferCheck(combo: Combo, S: number | null, T: number | null, minBuffer: number): BufferCheck {
  if (!S || !T || !(S > 0) || !(T > 0)) return { ok: false, buffer: null, bufferUsd: null, needUsd: null, why: "wacht op de startprijs van beide platforms" };
  const bufferUsd = combo === "pm_up_k_no" ? T - S : S - T, buffer = bufferUsd / S, needUsd = minBuffer * S;
  const ok = buffer >= minBuffer - 1e-12;
  const d = (x: number) => `$${Math.abs(x) < 1 ? Math.abs(x).toFixed(4) : Math.abs(x).toFixed(2)}`;
  return { ok, buffer, bufferUsd, needUsd, why: ok ? "" : bufferUsd < 0 ? `kan aan beide kanten verliezen (${d(bufferUsd)} verlies-gebied)` : `buffer ${d(bufferUsd)} < nodig ${d(needUsd)}` };
}
export const COMBO_PF: Record<Combo, string> = { pm_up_k_no: "UP PM + DOWN predict.fun", pm_down_k_yes: "DOWN PM + UP predict.fun" };

/** Mag deze ronde handelen? (eerste versie, alleen nog voor tests/oude rondes) */
export function gapCheck(S: number | null, T: number | null, maxGapPct: number): { ok: boolean; gap: number | null; pct: number | null; why: string } {
  if (!S || !T || !(S > 0) || !(T > 0)) return { ok: false, gap: null, pct: null, why: "wacht op de startprijs van beide platforms" };
  const gap = Math.abs(S - T), pct = gap / S;
  const ok = pct <= maxGapPct + 1e-12;
  return { ok, gap, pct, why: ok ? "" : `startprijzen liggen $${gap < 1 ? gap.toFixed(4) : gap.toFixed(2)} (${(pct * 100).toFixed(4)}%) uit elkaar — max ${(maxGapPct * 100).toFixed(4)}%: deze ronde niet kopen` };
}

/**
 * Polymarket-startprijs ("price to beat") zoals de website die toont (15 en 5 min): het 60-secondengemiddelde (TWAP) van
 * Chainlink BTC/USD vlak vóór de start. LET OP: zonder twapEnabled geeft dezelfde URL een losse koers die tot $60 kan afwijken
 * (fout ontdekt 8-12-2026, 17:40 — rondes daarvoor hadden een verkeerde Polymarket-startprijs).
 */
async function pmOpenPrice(asset: string, startMs: number, tf: number): Promise<number | null> {
  try {
    const u = `https://polymarket.com/api/crypto/crypto-price?symbol=${asset.toUpperCase()}&eventStartTime=${iso(startMs)}&variant=${tf === 5 ? "fiveminute" : "fifteen"}&endDate=${iso(startMs + tf * 60_000)}&twapEnabled=true&twapLookbackSeconds=60`;
    const j = await (await fetch(u, { headers: { accept: "application/json" } })).json();
    const v = Number(j?.openPrice);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch { return null; }
}

export type XpCfg = XuCfg & { minBuffer: number };
export function xpCfg(s: S, tf: number, balance: number): XpCfg {
  const c: XpCfg = { ...stakeCfg(xuCfg(s), s, balance), maxGapPct: xpMaxGap(s), minBuffer: xpMinBuffer(s) };
  return tf === 5
    ? { ...c, entryAfter: Number(s.xp_5m_entry_after_sec ?? 10) * 1000, stopBefore: Number(s.xp_5m_stop_before_end_sec ?? 60) * 1000 }
    : c;
}

/** Hoogste prijs voor de predict.fun-kant zodat het paar ≤ koopgrens blijft en na alle kosten + marge niet verliest. */
export function legLimit(pmAvg: number, pmFeePer: number, planWorst: number, c: XuCfg, fee: FeeModel): number {
  let p = Math.min(planWorst, Math.floor(Math.round((c.maxCombined - pmAvg) * 1e6) / 1000) / 1000);
  while (p > 0 && 1 - pmAvg - pmFeePer - p - (unitFee(fee, p) ?? 1) - c.safety < 0) p = r4(p - 0.001);
  return p;
}

/** Uitbetaling met predict.fun-gelijkspel (50/50). */
export function fillPnlPf(f: Fill, pmWinner: "up" | "down", kResult: "yes" | "no" | "tie") {
  const h = holdings(f);
  const payout = (f.pm_side === pmWinner ? h.pm : 0) + (kResult === "tie" ? 0.5 * h.k : f.k_side === kResult ? h.k : 0);
  return { payout: r4(payout), pnl: r4(payout - fillCost(f)) };
}

/** Regelcontrole: die van strategie 4 met de predict.fun-kostenregel in plaats van die van Kalshi. */
// deno-lint-ignore no-explicit-any
export function auditXp(r: any) {
  const bps = Number(r.k_fee_multiplier ?? 0), tf = Number(r.tf ?? 15);
  const fills: Fill[] = r.fills ?? [];
  return auditXc({ ...r, gap_zone: 0 }, "pm").map((c) => {
    const m = /^#(\d+) Kosten Kalshi/.exec(c.rule);
    if (m) {
      const f = fills[Number(m[1]) - 1];
      const fee = f ? f.k_levels.reduce((a, l) => a + (takerFee(pfFee(bps), l.size, l.price) ?? 0), 0) : 0;
      return { rule: `#${m[1]} Kosten predict.fun (${bps} bps × min(P, 1−P), in aandelen → voorzichtig ÷ P)`, ok: !!f && Math.abs(fee - f.k_fees) < 0.0002, detail: `$${fee.toFixed(4)}` };
    }
    // Tweede poging op predict.fun: kosten met de predict.fun-formule controleren (niet die van Kalshi)
    const rm = /^#(\d+) Tweede poging: Kalshi alsnog gekocht/.exec(c.rule);
    if (rm) {
      const rh = fills[Number(rm[1]) - 1]?.rehedge;
      const cs = rh ? rh.levels.reduce((a, l) => a + l.size * l.price, 0) : 0, sz = rh ? rh.levels.reduce((a, l) => a + l.size, 0) : 0;
      const fee = rh ? rh.levels.reduce((a, l) => a + (takerFee(pfFee(bps), l.size, l.price) ?? 0), 0) : 0;
      return { rule: c.rule.replace("Kalshi", "predict.fun"), ok: !!rh && Math.abs(sz - rh.shares) < 0.001 && Math.abs(cs - rh.cost) < 0.001 && Math.abs(fee - rh.fees) < 0.0002,
        detail: rh ? `${rh.levels.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ")} + $${fee.toFixed(4)} kosten` : "–" };
    }
    // predict.fun heeft aandelen met breuken; de opgeslagen niveaus zijn op 4 decimalen afgerond → kleine marge
    const om = /^#(\d+) Echte orderboekprijzen Kalshi/.exec(c.rule);
    if (om) {
      const f = fills[Number(om[1]) - 1];
      const sz = f ? f.k_levels.reduce((a, l) => a + l.size, 0) : 0, cs = f ? f.k_levels.reduce((a, l) => a + l.size * l.price, 0) : 0;
      return { rule: c.rule.replace("Kalshi", "predict.fun"), ok: !!f && (f.k_shares === 0 || (Math.abs(sz - f.k_shares) < 0.001 && Math.abs(cs - f.k_cost) < 0.001)), detail: c.detail.replace(/Kalshi/g, "predict.fun") };
    }
    if (/Startprijzen veilig/.test(c.rule)) {
      const n = c.rule.split(" ")[0], f = fills[Number(n.slice(1)) - 1];
      const S = r.pm_open_price === null ? null : Number(r.pm_open_price), T = r.k_target === null ? null : Number(r.k_target);
      const mb = r.min_buffer_pct === null || r.min_buffer_pct === undefined ? null : Number(r.min_buffer_pct);
      const mx = r.max_gap_pct === null || r.max_gap_pct === undefined ? null : Number(r.max_gap_pct);
      const fixedNote = r.pm_open_wrong || r.k_target_wrong
        ? ` · let op: de bot had bij het kopen ${r.pm_open_wrong ? `Polymarket $${Number(r.pm_open_wrong).toFixed(2)}` : ""}${r.pm_open_wrong && r.k_target_wrong ? " en " : ""}${r.k_target_wrong ? `predict.fun $${Number(r.k_target_wrong).toFixed(2)}` : ""} (verkeerd opgehaald) — hierboven de officiële startprijzen`
        : r.starts_checked_at ? " · gecontroleerd met de officiële startprijzen" : "";
      const prices = (S && T ? `Polymarket $${S.toFixed(2)} · predict.fun $${T.toFixed(2)}` : "startprijs onbekend") + fixedNote;
      if (!f || (mb === null && mx === null)) return { rule: `${n} Startprijzen (trade van vóór de startprijs-regel)`, ok: true, detail: prices };
      if (mb !== null) {
        const b = bufferCheck(f.combo, S, T, mb);
        return { rule: `${n} Startprijzen: buffer in ons voordeel ≥ ${(mb * 100).toFixed(4)}%`, ok: b.ok,
          detail: b.bufferUsd === null ? "startprijs onbekend" : `${prices} → buffer ${b.bufferUsd >= 0 ? "" : "−"}$${Math.abs(b.bufferUsd).toFixed(2)} (${((b.buffer ?? 0) * 100).toFixed(4)}%), nodig $${(b.needUsd ?? 0).toFixed(2)}` };
      }
      const a = comboAllowed(f.combo, S, T, mx!);
      return { rule: `${n} Startprijzen: geen "allebei verlies"-gebied groter dan ${(mx! * 100).toFixed(4)}% (eerdere regel)`, ok: a.ok,
        detail: a.zone === null ? "startprijs onbekend" : `${prices} → verlies-gebied voor deze combinatie $${a.zone.toFixed(2)}` };
    }
    return {
      ...c,
      rule: c.rule.replace(/Kalshi/g, "predict.fun").replace("15-minutenvenster", `${tf}-minutenvenster`),
      detail: c.detail.replace(/Kalshi/g, "predict.fun").replace(/YES/g, "UP").replace(/NO\b/g, "DOWN"),
    };
  });
}

// ---------------------------------------------------------------- de taak (elke minuut, loopt ±54 s)

const SEEN = new Map<string, number>();
const OPEN_OK = new Set<number>(); // rondes waarvan de Polymarket-startprijs twee keer gelijk is opgehaald
const PFB = new Map<string, KBook>(); // laatst opgehaalde predict.fun-boeken (per markt-id)

export async function jobXp(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  if (!pfKey()) return "strategie 10 wacht op de predict.fun API-sleutel (geheim PREDICT_API_KEY in Supabase).";
  const settled = await settleXp(db, agent);
  await db.from("pm_xp_ticks").delete().lt("ts", iso(Date.now() - 12 * 3600_000));
  if (s.kill_switch || s.xp_kill_switch || s.xp_enabled === false) return `strategie 10 staat uit/noodstop. ${settled}`;
  const assets: string[] = (Array.isArray(s.xp_assets) && s.xp_assets.length ? s.xp_assets : [...XP_ASSETS]).filter((a: string) => (XP_ASSETS as readonly string[]).includes(a));
  const tfs: number[] = (Array.isArray(s.xp_timeframes) && s.xp_timeframes.length ? s.xp_timeframes.map(Number) : [...XP_TFS]).filter((x: number) => x === 15 || x === 5);
  const t0 = Date.now();
  const pmC = new Map<string, PmM | null>(), pfC = new Map<string, PfMarket | null>();
  let polls = 0, events: string[] = [], stakeNote = "";
  while (Date.now() - t0 < 54_000) {
    polls++;
    const now = Date.now();
    try {
      const jobs = tfs.flatMap((tf) => assets.map((a) => ({ a, tf })));
      // deno-lint-ignore no-explicit-any
      const prep = await Promise.all(jobs.map(async ({ a, tf }): Promise<{ a: string; tf: number; start: number; end: number; pm: PmM; pf: PfMarket; r: any } | null> => {
        const W = tf * 60_000, start = Math.floor(now / W) * W, end = start + W;
        const key = `${a}:${tf}:${start}`;
        if (!pmC.has(key) || (!pmC.get(key) && polls % 15 === 0)) pmC.set(key, await loadPm(a, start, tf).catch(() => null));
        if (!pfC.has(key) || (!pfC.get(key) && polls % 15 === 0)) pfC.set(key, await pfRound(a, tf, start).catch(() => null));
        const pm = pmC.get(key), pf = pfC.get(key);
        const same = !!pm && !!pf && pf.start === start && pf.end === end;
        let { data: r } = await db.from("pm_xp_rounds").select("*").eq("asset", a).eq("tf", tf).eq("start_ts", iso(start)).maybeSingle();
        if (!r) {
          await db.from("pm_xp_rounds").upsert({
            asset: a, tf, start_ts: iso(start), end_ts: iso(end), pm_slug: pm?.slug ?? null, pm_market_id: pm?.id ?? null, pm_fee_rate: pm?.rate ?? null,
            k_fee_multiplier: pf?.feeBps ?? null, k_ticker: pf?.id ?? null, k_delay_ms: pf?.delayMs ?? null, k_target: pf?.startPrice ?? null,
            k_open: pf ? iso(pf.start) : null, k_close: pf ? iso(pf.end) : null, status: same ? "watching" : "no_trade",
            note: !pm ? "markt niet gevonden op Polymarket" : !pf ? "markt niet gevonden op predict.fun" : !same ? "ander tijdvak op predict.fun — niet handelen" : null,
          }, { onConflict: "asset,start_ts,tf", ignoreDuplicates: true });
          ({ data: r } = await db.from("pm_xp_rounds").select("*").eq("asset", a).eq("tf", tf).eq("start_ts", iso(start)).maybeSingle());
        }
        if (!r || !pm || !pf || !same) return null;
        const patch: S = {};
        if (!r.pm_market_id || (r.status === "no_trade" && !(r.fills ?? []).length && now < end)) {
          Object.assign(patch, { pm_market_id: pm.id, pm_slug: pm.slug, pm_fee_rate: pm.rate, k_ticker: pf.id, k_fee_multiplier: pf.feeBps, k_delay_ms: pf.delayMs, k_open: iso(pf.start), k_close: iso(pf.end), status: "watching", note: null });
        }
        if (r.k_target === null && pf.startPrice !== null) patch.k_target = pf.startPrice;
        // startprijs pas vertrouwen als twee opvragingen na elkaar precies hetzelfde geven (anders niet kopen)
        if (!OPEN_OK.has(r.id) && now - start >= 2000 && polls % 2 === 1) {
          const op = await pmOpenPrice(a, start, tf);
          if (op) { if (r.pm_open_price !== null && Math.abs(op - Number(r.pm_open_price)) < 1e-6) OPEN_OK.add(r.id); else patch.pm_open_price = op; }
        }
        // regel vastleggen bij de ronde — alleen als er nog niets gekocht is (anders blijft de regel gelden waaronder gekocht werd)
        if ((r.min_buffer_pct === null || r.min_buffer_pct === undefined) && !(r.fills ?? []).length) patch.min_buffer_pct = xpMinBuffer(s);
        if (Object.keys(patch).length) { patch.updated_at = iso(); await db.from("pm_xp_rounds").update(patch).eq("id", r.id); r = { ...r, ...patch }; }
        return { a, tf, start, end, pm, pf, r };
      }));
      const act = prep.filter((x): x is NonNullable<typeof x> => !!x);
      if (act.length) {
        const pfTurn = polls % PF_EVERY === 1;
        const [pb] = await Promise.all([
          pmBooks(act.flatMap((x) => [x.pm.up, x.pm.down])),
          pfTurn ? Promise.all(act.map((x) => pfBook(x.pf.id, x.pf.upIsYes).then((b) => PFB.set(x.pf.id, b)).catch(() => null))) : Promise.resolve(null),
        ]);
        const cash = await cashFree(db, s);
        for (const x of act) {
          const c = xpCfg(s, x.tf, cash.balance);
          stakeNote = `inzet max $${c.maxUsd.toFixed(2)} (grote kans $${c.bigMaxUsd.toFixed(2)}) bij saldo $${cash.balance.toFixed(2)}`;
          const kb = PFB.get(x.pf.id);
          const fresh = kb && now - kb.fetchedAt <= PF_MAX_AGE_MS ? kb : null;
          const ev = await tickXp(db, agent, c, x.a, x.tf, x.pm, x.pf, x.r, pb, fresh, now, x.start, x.end, cash);
          if (ev) events.push(ev);
        }
      }
    } catch (e) {
      events.push(`fout: ${String(e).slice(0, 120)}`);
      await sleep(3000);
    }
    await sleep(Math.max(150, POLL_MS - (Date.now() - now)));
  }
  await db.from("pm_xp_rounds").update({ status: "no_trade", updated_at: iso() }).eq("status", "watching").lt("end_ts", iso());
  events = [...new Set(events)];
  return `Polymarket ↔ predict.fun ${tfs.join("+")} min (${assets.map((a) => NL[a]).join("/")}): ${polls} prijscontroles${stakeNote ? ` · ${stakeNote}` : ""}${events.length ? ` · ${events.join(" · ")}` : ""}. ${settled}`;
}

const planMin = (pmAsks: Level[], kAsks: Level[], pm: PmM, kfee: FeeModel, c: XuCfg) => (b: number) => {
  const p = planCombo({ pm: pmAsks, k: kAsks, pmFee: pm.fee, kFee: kfee }, c, b, pm.minOrder);
  return p.pairs > 0 && (p.costA < MIN_USD || p.costB < MIN_USD) ? { ...p, pairs: 0 } : p;
};

// deno-lint-ignore no-explicit-any
async function tickXp(db: SupabaseClient, agent: Agent, c: XpCfg, a: string, tf: number, pm: PmM, pf: PfMarket, r: any, pb: Map<string, PBook>, lk: KBook | null, now: number, start: number, end: number, cash: { free: number }): Promise<string | null> {
  const up = pb.get(pm.up), dn = pb.get(pm.down);
  const best = (l?: Level[]) => l?.[0]?.price ?? null;
  const c1 = best(up?.asks) !== null && best(lk?.noAsks) !== null ? r4(best(up?.asks)! + best(lk?.noAsks)!) : null;
  const c2 = best(dn?.asks) !== null && best(lk?.yesAsks) !== null ? r4(best(dn?.asks)! + best(lk?.yesAsks)!) : null;
  if (lk) await db.from("pm_xp_ticks").insert({ round_id: r.id, pm_up_ask: best(up?.asks), pm_down_ask: best(dn?.asks), k_yes_ask: best(lk.yesAsks), k_no_ask: best(lk.noAsks), c_up_no: c1, c_down_yes: c2 });
  const bestSeen = [c1, c2].filter((x): x is number => x !== null);
  const patch: S = {};
  if (bestSeen.length && (r.best_combined_seen === null || Math.min(...bestSeen) < Number(r.best_combined_seen))) patch.best_combined_seen = Math.min(...bestSeen);
  const fills: Fill[] = r.fills ?? [];
  const tag = `${NL[a]} ${tf} min ${hhmm(start)}`;
  const kfee = pf.feeBps === null ? null : pfFee(pf.feeBps);
  const canTrade = ["watching", "entered"].includes(r.status) && now - start >= c.entryAfter && now <= end - c.stopBefore && fills.length < c.maxFills && !pm.closed;
  if (!canTrade || pm.fee.kind === "unknown" || !kfee || !up || !dn || !lk) {
    if (canTrade && (pm.fee.kind === "unknown" || !kfee)) patch.note = "kostenschema van een platform onbekend — niet handelen";
    if (Object.keys(patch).length && patch.note !== r.note) await db.from("pm_xp_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // startprijzen nog onbekend → (nog) niet kopen
  const S0 = r.pm_open_price === null ? null : Number(r.pm_open_price), T0 = r.k_target === null ? null : Number(r.k_target);
  if (!(S0 && T0 && S0 > 0 && T0 > 0) || !OPEN_OK.has(r.id)) {
    const why = "wacht op de startprijs van beide platforms (Polymarket: 60-secondengemiddelde, twee keer gecontroleerd)";
    if (why !== r.note || Object.keys(patch).length) await db.from("pm_xp_rounds").update({ ...patch, note: why, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // per combinatie: alleen kopen met genoeg buffer in het voordeel van die combinatie (de regel die bij deze ronde is vastgelegd)
  const minBuf = r.min_buffer_pct === null || r.min_buffer_pct === undefined ? c.minBuffer : Number(r.min_buffer_pct);
  const allowed = (combo: Combo) => bufferCheck(combo, S0, T0, minBuf);
  const blocked = (["pm_up_k_no", "pm_down_k_yes"] as Combo[]).filter((x) => !allowed(x).ok);
  if (blocked.length === 2) {
    const why = `beide combinaties overgeslagen — startprijzen liggen te dicht bij elkaar ($${Math.abs(T0 - S0).toFixed(2)}, nodig ≥ $${(minBuf * S0).toFixed(2)} buffer)`;
    if (why !== r.note || Object.keys(patch).length) await db.from("pm_xp_rounds").update({ ...patch, note: why, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const spent = fills.reduce((s2, f) => s2 + fillCost(f), 0);
  if (Math.min(Math.max(c.maxUsd, c.bigMaxUsd) - spent, cash.free - 1) < 2) {
    if (cash.free < c.maxUsd) patch.note = `testsaldo te laag ($${cash.free.toFixed(2)} vrij)`;
    if (Object.keys(patch).length) await db.from("pm_xp_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  type Cand = { combo: Combo; plan: ReturnType<typeof planCombo>; budget: number; big: boolean; pmBids: Level[] };
  const cands: Cand[] = [];
  for (const combo of ["pm_up_k_no", "pm_down_k_yes"] as Combo[]) {
    if (blocked.includes(combo)) continue;
    const pmAsks = combo === "pm_up_k_no" ? up.asks : dn.asks, pmBids = combo === "pm_up_k_no" ? up.bids : dn.bids;
    const kAsks = combo === "pm_up_k_no" ? lk.noAsks : lk.yesAsks;
    const ps = planWithStake(planMin(pmAsks, kAsks, pm, kfee, c), c, spent, cash.free);
    if (ps) cands.push({ combo, plan: ps.plan, budget: ps.budget, big: ps.big, pmBids });
  }
  if (!cands.length) {
    const lo = bestSeen.length ? Math.min(...bestSeen) : null;
    patch.note = (lo === null ? "geen aanbod" : `beste paar nu ${(lo * 100).toFixed(1)}¢ — na kosten nog geen ${(c.minNet * 100).toFixed(1)}¢ winst per paar`)
      + (blocked.length ? ` · ${COMBO_PF[blocked[0]]} overgeslagen (${allowed(blocked[0]).why})` : "");
    if (patch.note !== r.note || Object.keys(patch).length > 1) await db.from("pm_xp_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  let pick = cands.sort((x, y) => y.plan.net - x.plan.net)[0];
  const seenKey = `${r.id}:${pick.combo}`, prevSeen = SEEN.get(seenKey);
  SEEN.set(seenKey, now);
  if (!prevSeen || now - prevSeen > CONFIRM_WINDOW_MS) {
    await db.from("pm_xp_rounds").update({ ...patch, note: `${COMBO_L[pick.combo]} ${(pick.plan.avgA * 100 + pick.plan.avgB * 100).toFixed(1)}¢ — wacht op bevestiging (2e prijscontrole)`, updated_at: iso() }).eq("id", r.id);
    return null;
  }
  const pmSide = pick.combo === "pm_up_k_no" ? "up" : "down", kSide = pick.combo === "pm_up_k_no" ? "no" : "yes";
  const tok = pmSide === "up" ? pm.up : pm.down;
  const kAsksOf = (b: KBook) => kSide === "no" ? b.noAsks : b.yesAsks, kBidsOf = (b: KBook) => kSide === "no" ? b.noBids : b.yesBids;
  // 0) vlak voor het kopen beide orderboeken opnieuw ophalen en opnieuw rekenen
  try {
    const [pb2, lb2] = await Promise.all([pmBooks([tok]), pfBook(pf.id, pf.upIsYes)]);
    PFB.set(pf.id, lb2);
    const b2 = pb2.get(tok);
    if (!b2) return null;
    const ps2 = planWithStake(planMin(b2.asks, kAsksOf(lb2), pm, kfee, c), c, spent, cash.free);
    if (!ps2 || ps2.plan.pairs <= 0) {
      await db.from("pm_xp_rounds").update({ ...patch, note: "kans verdween bij de controle vlak voor het kopen (verse orderboeken)", updated_at: iso() }).eq("id", r.id);
      return null;
    }
    pick = { ...pick, plan: ps2.plan, budget: ps2.budget, big: ps2.big, pmBids: b2.bids };
  } catch { return null; }
  // 1) BEIDE orders tegelijk (IOC); predict.fun eventueel na hun eigen wachttijd
  const planPmAvg = pick.plan.pairs ? pick.plan.costA / pick.plan.pairs : 0, planPmFee = pick.plan.pairs ? pick.plan.feesA / pick.plan.pairs : 0;
  const kLim = legLimit(planPmAvg, planPmFee, pick.plan.worstB, c, kfee);
  if (kLim <= 0) return null;
  const tSend = Date.now();
  let pmArr = 0, kArr = 0;
  const [pmNow, lNow] = await Promise.all([
    pmBooks([tok]).then((m) => { pmArr = Date.now() - tSend; return m.get(tok) ?? null; }).catch(() => null),
    sleep(pf.delayMs).then(() => pfBook(pf.id, pf.upIsYes)).then((b) => { kArr = Date.now() - tSend; PFB.set(pf.id, b); return b; }).catch(() => null),
  ]);
  const pmAsks = pmNow?.asks ?? [], pmBids = pmNow?.bids ?? pick.pmBids;
  const kAsks = lNow ? kAsksOf(lNow) : [], kBids = lNow ? kBidsOf(lNow) : kBidsOf(lk);
  const none = { filled: 0, avg: 0, cost: 0, fees: 0, feesKnown: true };
  const pmFill = pmAsks.length ? simulateIOC(pmAsks, pick.plan.pairs, pick.plan.worstA, pm.fee) : none;
  const kFill = kAsks.length ? simulateIOC(kAsks, pick.plan.pairs, kLim, kfee) : none;
  if (pmFill.filled === 0 && kFill.filled === 0) {
    await db.from("pm_xp_rounds").update({ ...patch, note: "beide orders niet gevuld (prijs was al weg) — niets gekocht", updated_at: iso() }).eq("id", r.id);
    return null;
  }
  // 2) tweede poging bij een overschot: goedkoopste van alsnog kopen (≤ $1,01 incl. kosten) of terugverkopen
  const pairsFirst = Math.min(pmFill.filled, kFill.filled);
  const extraPm = pmFill.filled - pairsFirst, extraK = kFill.filled - pairsFirst;
  let rh: Rehedge | null = null, rhNote = "";
  let unwind = { sold: 0, proceeds: 0, fees: 0 }, kUnwind = { sold: 0, proceeds: 0, fees: 0 };
  if (extraPm > 0 || extraK > 0) {
    const t2 = Date.now();
    const [pm2, l2] = await Promise.all([pmBooks([tok]).then((m) => m.get(tok) ?? null).catch(() => null), sleep(pf.delayMs).then(() => pfBook(pf.id, pf.upIsYes)).catch(() => null)]);
    const d2 = Date.now() - t2;
    const pmA2 = pm2?.asks ?? [], pmB2 = pm2?.bids ?? pmBids;
    const kA2 = l2 ? kAsksOf(l2) : [], kB2 = l2 ? kBidsOf(l2) : kBids;
    const fmt = (ch: { unwindLoss: number; hedgeLoss: number }) => `terugverkopen was goedkoper (${Number.isFinite(ch.unwindLoss) ? `${(ch.unwindLoss * 100).toFixed(1)}¢` : "–"} per aandeel) dan alsnog kopen (${Number.isFinite(ch.hedgeLoss) ? `${(ch.hedgeLoss * 100).toFixed(1)}¢` : "niet mogelijk ≤ $1,01"})`;
    if (extraPm > 0) {
      const have = (pmFill.cost + pmFill.fees) / pmFill.filled;
      const ch = chooseRehedge(extraPm, have, kA2, kfee, 1, pmB2, pm.fee);
      if (ch.h && ch.h.cost < MIN_USD) ch.h = null;
      if (ch.h) rh = { platform: "k", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(kA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraPm - (rh?.shares ?? 0));
      if (rest > 0) unwind = simulateSell(pmB2, rest, pm.fee);
      rhNote = rh ? `predict.fun alsnog gekocht: ${rh.shares} × ${(rh.avg * 100).toFixed(1)}¢ (paar incl. kosten ${(rh.all_in * 100).toFixed(1)}¢)${rest > 0 ? `, ${rest} terugverkocht` : ""}` : fmt(ch);
    } else {
      const have = (kFill.cost + kFill.fees) / kFill.filled;
      const ch = chooseRehedge(extraK, have, pmA2, pm.fee, pm.minOrder, kB2, kfee);
      if (ch.h && ch.h.cost < MIN_USD) ch.h = null;
      if (ch.h) rh = { platform: "pm", shares: r4(ch.h.filled), avg: r4(ch.h.avg), cost: r4(ch.h.cost), fees: r5(ch.h.fees), levels: levelsUsed(pmA2, ch.h.filled, ch.lim), delay_ms: d2, all_in: r4(have + (ch.h.cost + ch.h.fees) / ch.h.filled), unwind_alt: Number.isFinite(ch.unwindLoss) ? r4(ch.unwindLoss) : null };
      const rest = r4(extraK - (rh?.shares ?? 0));
      if (rest > 0) kUnwind = simulateSell(kB2, rest, kfee);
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
    book_pm: pmAsks.slice(0, 5), book_k: kAsks.slice(0, 5), k_delay_ms: kArr, gap_zone: Math.max(0, -(allowed(pick.combo).bufferUsd ?? 0)), big_stake: pick.big || undefined,
  };
  f.net_expected = r4(f.pairs - fillCost(f));
  const all = [...fills, f];
  const tot = (h: (x: Fill) => number) => r4(all.reduce((s2, x) => s2 + h(x), 0));
  const { data: upd } = await db.from("pm_xp_rounds").update({
    ...patch, status: "entered", fills: all, pairs: tot((x) => x.pairs), invested: tot((x) => fillCost(x)),
    fees: tot((x) => fillFees(x)), net_expected: tot((x) => x.net_expected), first_entry_at: r.first_entry_at ?? f.at, note: null, updated_at: iso(),
  }).eq("id", r.id).eq("updated_at", r.updated_at).select("*");
  if (!upd?.length) return null;
  await db.from("pm_xp_rounds").update({ audit: auditXp(upd[0]) }).eq("id", r.id);
  cash.free -= fillCost(f);
  await agent.log("trade", `${tag} Polymarket ↔ predict.fun: ${f.pairs} paren ${COMBO_L[f.combo]} — PM ${(f.pm_avg * 100).toFixed(1)}¢ + predict.fun ${(f.k_avg * 100).toFixed(1)}¢ = ${(f.combined * 100).toFixed(1)}¢, verwacht ${f.net_expected >= 0 ? "+" : "−"}$${Math.abs(f.net_expected).toFixed(2)} na kosten (als beide platforms dezelfde uitslag geven)${f.big_stake ? ` (grote kans)` : ""}${f.rehedge_note ? `. Tweede poging: ${f.rehedge_note}` : ""}.`);
  return `${tag} ${f.pairs} paren à ${(f.combined * 100).toFixed(1)}¢`;
}

// ---------------------------------------------------------------- afwikkelen

/**
 * Na afloop van een ronde de startprijzen vergelijken met de officiële waarden (Polymarket: 60-secondengemiddelde;
 * predict.fun: startprijs van de afgelopen ronde). Wijkt er een af, dan wordt die verbeterd en de oude waarde bewaard,
 * zodat de controle per trade eerlijk laat zien waarmee de bot destijds rekende. Werkt ook oudere rondes bij (max 12 per keer).
 */
async function checkStarts(db: SupabaseClient): Promise<void> {
  const { data: rs } = await db.from("pm_xp_rounds").select("*").is("starts_checked_at", null).not("k_ticker", "is", null)
    .lt("end_ts", iso(Date.now() - 60_000)).gt("end_ts", iso(Date.now() - 4 * 3600_000)).order("end_ts", { ascending: false }).limit(12);
  for (const r of rs ?? []) {
    try {
      const start = Date.parse(r.start_ts), tf = Number(r.tf);
      const [pmF, pf] = await Promise.all([pmOpenPrice(r.asset, start, tf), pfRound(r.asset, tf, start, true).catch(() => null)]);
      if (!pmF || !pf?.startPrice) continue;
      const patch: S = { starts_checked_at: iso() };
      if (r.pm_open_price === null || Math.abs(Number(r.pm_open_price) - pmF) > 1e-6) { if (r.pm_open_price !== null) patch.pm_open_wrong = r.pm_open_price; patch.pm_open_price = pmF; }
      if (r.k_target === null || Math.abs(Number(r.k_target) - pf.startPrice) > 1e-9) { if (r.k_target !== null) patch.k_target_wrong = r.k_target; patch.k_target = pf.startPrice; }
      const { data: upd } = await db.from("pm_xp_rounds").update(patch).eq("id", r.id).select("*");
      if (upd?.[0] && (upd[0].fills ?? []).length) await db.from("pm_xp_rounds").update({ audit: auditXp(upd[0]) }).eq("id", r.id);
    } catch { /* volgende keer */ }
  }
}

async function settleXp(db: SupabaseClient, agent: Agent): Promise<string> {
  // eenmalig herstel: oudere controles rekenden de predict.fun-kosten bij een tweede poging met de Kalshi-formule
  const { data: oldA } = await db.from("pm_xp_rounds").select("*").in("status", ["entered", "settled"]).filter("audit", "cs", JSON.stringify([{ ok: false }])).limit(40);
  for (const r of oldA ?? []) await db.from("pm_xp_rounds").update({ audit: auditXp(r) }).eq("id", r.id);
  await checkStarts(db);
  const open = await roundsToSettle(db, "pm_xp_rounds", "pm_market_id", 60_000);
  let n = 0;
  for (const r of open) {
    try {
      let pmW = r.pm_winner as "up" | "down" | null, kR = r.k_result as "yes" | "no" | "tie" | null;
      if (!pmW && r.pm_market_id) {
        const res = await fetch(`${GAMMA}/markets/${r.pm_market_id}`, { headers: { accept: "application/json" } });
        if (res.ok) {
          const mk = await res.json();
          pmW = pmWinnerOf(mk);
        }
      }
      if (!kR) kR = (await pfRound(r.asset, Number(r.tf), Date.parse(r.start_ts), true).catch(() => null))?.result ?? null;
      const patch: S = { pm_winner: pmW, k_result: kR };
      if (pmW && kR) {
        patch.mismatch = kR === "tie" ? true : (pmW === "up") !== (kR === "yes");
        patch.settled_at = iso();
        if (r.status === "entered" || (r.fills ?? []).length) {
          let pay = 0, pnl = 0;
          for (const f of r.fills ?? []) { const x = fillPnlPf(f, pmW, kR); pay += x.payout; pnl += x.pnl; }
          Object.assign(patch, { status: "settled", payout: r4(pay), pnl: r4(pnl) });
          if (patch.mismatch) await agent.log(pnl >= 0 ? "trade" : "error", `${NL[r.asset]} ${r.tf} min ${hhmm(Date.parse(r.start_ts))}: Polymarket en predict.fun ONEENS (PM ${pmW.toUpperCase()}, predict.fun ${kR === "tie" ? "50/50" : kR === "yes" ? "UP" : "DOWN"}) → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
        } else patch.status = "no_trade";
        n++;
      }
      const { data: upd } = await db.from("pm_xp_rounds").update({ ...patch, updated_at: iso() }).eq("id", r.id).select("*");
      if (patch.status === "settled" && upd?.[0]) await db.from("pm_xp_rounds").update({ audit: auditXp(upd[0]) }).eq("id", r.id);
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en) vastgelegd.` : "";
}

async function cashFree(db: SupabaseClient, s: S): Promise<{ free: number; balance: number }> {
  const { data } = await db.from("pm_xp_rounds").select("status, pnl, invested").gte("start_ts", s.xp_reset_at ?? "1970-01-01").in("status", ["entered", "settled"]);
  let free = Number(s.xp_bankroll ?? 100), balance = free;
  for (const r of data ?? []) {
    if (r.status === "settled") { free += Number(r.pnl ?? 0); balance += Number(r.pnl ?? 0); } else free -= Number(r.invested ?? 0);
  }
  return { free, balance };
}
