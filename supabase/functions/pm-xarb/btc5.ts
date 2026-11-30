// BTC 5-minuten Up/Down — "beide kanten onder $1" (alleen Polymarket, ALTIJD paper).
//
// Elke 5 minuten begint een nieuwe markt "Bitcoin Up or Down – hh:mm–hh:mm ET" (slug btc-updown-5m-<start-unix>).
//   1. In het begin van de ronde koopt de bot de goedkoopste kant (UP of DOWN) voor ±$10 (instelbaar).
//   2. Daarna volgt hij het orderboek van de andere kant.
//   3. Zodra hij PRECIES evenveel aandelen van de andere kant kan kopen en UP + DOWN samen ≤ 95¢ is (doel, instelbaar),
//      koopt hij die. Vanaf 3:00 in de ronde geldt een noodrem: dekken mag dan tot 98,5¢ samen (klein verlies i.p.v.
//      een volledig ongedekte inzet). Gedekt = één kant betaalt hoe dan ook $1.
//   4. Lukt dat niet vóór het einde, dan staat de eerste aankoop als ONGEDEKT RISICO geregistreerd (koersrisico).
//   5. Na de uitslag wordt alles afgewikkeld en de winst/het verlies vastgelegd.
// Alleen echte, uitvoerbare ask-prijzen uit het orderboek; kosten = tarief × p × (1 − p) per aandeel, tarief uit de feeSchedule van elke markt (BTC 5%, overige 1%).
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { Agent } from "./agent.ts";
import { gammaGet, parseArr } from "./polymarket.ts";
import { FeeModel, Level, simulateIOC, takeFromBook } from "./xmath.ts";

const CLOB = "https://clob.polymarket.com";
// Twee looptijden met dezelfde regels: 5 minuten (strategie 1) en 15 minuten (strategie 2), elk met een eigen testsaldo.
export type Tf = "5m" | "15m";
export const TF: Record<Tf, { win: number; key: string; name: string }> = {
  "5m": { win: 300, key: "btc5", name: "5-min" },
  "15m": { win: 900, key: "btc15", name: "15-min" },
};
const W = 300; // standaard (5 min); per looptijd zie TF
// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
type Side = "up" | "down";
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const other = (x: Side): Side => (x === "up" ? "down" : "up");
export const NL: Record<Side, string> = { up: "UP", down: "DOWN" };

export type Cfg = {
  stakeUsd: number; minNetPerPair: number; safety: number; firstSide: "cheapest" | "up" | "down" | "alternate";
  maxFirstPrice: number; minFirstPrice: number; slipTicks: number; minOrder: number; tick: number;
  targetCombined: number; fallbackCombined: number; fallbackAfterSec: number;
};
export const cfgOf = (s: S, minOrder = 5, tick = 0.01, tf: Tf = "5m"): Cfg => ({
  stakeUsd: Number(s.btc5_stake_usd ?? 10), minNetPerPair: Number(s.btc5_min_net_per_pair ?? 0.02),
  safety: Number(s.btc5_safety_margin ?? 0.005), firstSide: (s.btc5_first_side ?? "cheapest") as Cfg["firstSide"],
  maxFirstPrice: Number(s.btc5_max_first_price ?? 0.6), minFirstPrice: Number(s.btc5_min_first_price ?? 0.4), slipTicks: 1, minOrder, tick,
  targetCombined: Number(s.btc5_target_combined ?? 0.95), fallbackCombined: Number(s.btc5_fallback_combined ?? 0.985),
  // noodrem-moment naar verhouding van de looptijd (3:00 van 5:00 = 60%)
  fallbackAfterSec: Math.round(Number(s.btc5_fallback_after_sec ?? 180) * TF[tf].win / 300),
});

// ---------------------------------------------------------------- pure beslislogica (getest in tests/btc5.test.ts)

/** Eerste aankoop: welke kant, hoeveel aandelen, tegen welke (uitvoerbare) prijzen. */
export function planFirst(up: Level[], down: Level[], fee: FeeModel, c: Cfg, alternateLast?: Side | null) {
  const best = (l: Level[]) => (l.length ? Math.min(...l.map((x) => x.price)) : Infinity);
  const bu = best(up), bd = best(down);
  let side: Side;
  if (c.firstSide === "up" || c.firstSide === "down") side = c.firstSide;
  else if (c.firstSide === "alternate") side = alternateLast ? other(alternateLast) : "up";
  else side = bu <= bd ? "up" : "down";
  const asks = side === "up" ? up : down, p0 = side === "up" ? bu : bd;
  if (!Number.isFinite(p0)) return { ok: false as const, reason: `geen aanbod voor ${NL[side]}` };
  if (p0 > c.maxFirstPrice) return { ok: false as const, reason: `${NL[side]} kost ${(p0 * 100).toFixed(0)}¢, boven max ${(c.maxFirstPrice * 100).toFixed(0)}¢` };
  // te goedkoop = de markt loopt al één kant op; dan komt de andere kant zelden nog terug (vaak ongedekt verlies)
  if (p0 < c.minFirstPrice) return { ok: false as const, reason: `${NL[side]} kost ${(p0 * 100).toFixed(0)}¢, onder min ${(c.minFirstPrice * 100).toFixed(0)}¢ (markt loopt al één kant op)` };
  const want = Math.floor(c.stakeUsd / p0);
  if (want < c.minOrder) return { ok: false as const, reason: `inzet te klein voor de minimale order (${c.minOrder} aandelen)` };
  const fill = simulateIOC(asks, want, p0 + c.slipTicks * c.tick, fee);
  if (fill.filled < c.minOrder || !fill.feesKnown) return { ok: false as const, reason: `te weinig aanbod rond ${(p0 * 100).toFixed(0)}¢` };
  const levels = usedLevels(asks, fill.filled, p0 + c.slipTicks * c.tick);
  const target = targetPrice(fill.filled, fill.cost, c.targetCombined);
  return { ok: true as const, side, shares: fill.filled, avg: r4(fill.avg), cost: r4(fill.cost), fees: r4(fill.fees), best: p0, oppBest: side === "up" ? bd : bu, levels, target };
}

/** Welke orderboekniveaus een aankoop van `qty` aandelen (tot `limit`) daadwerkelijk raakt — het bewijs dat de prijs uitvoerbaar was. */
export function usedLevels(asks: Level[], qty: number, limit = 1): Level[] {
  const out: Level[] = [];
  let left = qty;
  for (const l of [...asks].filter((x) => x.price <= limit + 1e-12).sort((a, b) => a.price - b.price)) {
    if (left <= 1e-9) break;
    const q = Math.min(left, l.size);
    out.push({ price: l.price, size: r4(q) });
    left -= q;
  }
  return out;
}

/** Hoogste prijs (op 0,1¢) voor de andere kant, zodat UP + DOWN samen ≤ `maxCombined` blijft (vóór kosten). */
export function targetPrice(shares: number, firstCost: number, maxCombined: number): number {
  return Math.floor((maxCombined - firstCost / shares) * 1000 + 1e-9) / 1000;
}

/**
 * Tweede aankoop: PRECIES `shares` aandelen van de andere kant uit het orderboek.
 * Alleen als UP + DOWN samen (gemiddelde aankoopprijs, vóór kosten) ≤ `maxCombined`: 95¢ normaal, 98,5¢ als noodrem.
 * De netto uitkomst ná kosten wordt altijd exact meegerekend en vastgelegd.
 */
export function planSecond(asks: Level[], shares: number, firstCost: number, firstFees: number, fee: FeeModel, c: Cfg, maxCombined = c.targetCombined) {
  const sorted = [...asks].sort((a, b) => a.price - b.price);
  const avail = sorted.reduce((a, l) => a + l.size, 0);
  const best = sorted[0]?.price ?? Infinity;
  if (avail + 1e-9 < shares) return { ok: false as const, best, reason: `te weinig aanbod (${Math.floor(avail)} van ${shares})` };
  const t = takeFromBook(sorted, shares, fee);
  if (!t.feesKnown) return { ok: false as const, best, reason: "kosten onbekend" };
  const net = shares - firstCost - firstFees - t.cost - t.fees - c.safety * shares;
  const perPair = net / shares;
  const combined = (firstCost + t.cost) / shares;
  const ok = combined <= maxCombined + 1e-9;
  return { ok, best, avg: r4(t.avg), cost: r4(t.cost), fees: r4(t.fees), worst: t.worst, perPair: r4(perPair), net: r4(net), combined: r4(combined),
    levels: usedLevels(sorted, shares),
    reason: ok ? "" : `paar nu ${(combined * 100).toFixed(1)}¢, grens ${(maxCombined * 100).toFixed(1)}¢` };
}

// ---------------------------------------------------------------- regelcontrole per ronde

export type Check = { rule: string; ok: boolean; detail: string };
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
/**
 * Controleert een ronde opnieuw tegen ALLE regels, alleen met de opgeslagen gegevens (orderboekniveaus, kosten, uitslag).
 * Wordt opgeslagen bij gedekt / ongedekt / afgewikkeld en op het dashboard getoond.
 */
// deno-lint-ignore no-explicit-any
export function auditRound(r: any): Check[] {
  const out: Check[] = [];
  const add = (rule: string, ok: boolean, detail: string) => out.push({ rule, ok, detail });
  if (!r.first_side) return out;
  if (!r.first_levels) return out; // rondes van vóór de controle-update: geen orderboekbewijs opgeslagen, dus niet te controleren
  const rate = Number(r.fee_rate ?? 0.05);
  const feeOf = (lv: Level[]) => lv.reduce((a, l) => a + r5(l.size * rate * l.price * (1 - l.price)), 0);
  const costOf = (lv: Level[]) => lv.reduce((a, l) => a + l.size * l.price, 0);
  const sizeOf = (lv: Level[]) => lv.reduce((a, l) => a + l.size, 0);
  const l1: Level[] = r.first_levels ?? [], l2: Level[] = r.second_levels ?? [];
  add("Alleen echte orderboekprijzen (1e kant)", l1.length > 0 && Math.abs(sizeOf(l1) - Number(r.first_shares)) < 1e-6 && Math.abs(costOf(l1) - Number(r.first_cost)) < 0.0002,
    l1.length ? `${l1.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ")} = $${costOf(l1).toFixed(4)}` : "geen orderboekniveaus opgeslagen");
  add("Kosten volgens Polymarket-formule (1e kant)", Math.abs(feeOf(l1) - Number(r.first_fees)) < 0.0002, `${+(rate * 100).toFixed(2)}% × p × (1−p) × aantal (tarief van deze markt) = $${feeOf(l1).toFixed(5)}`);
  if (r.second_side) {
    add("Zelfde 5-minutenmarkt", true, r.slug);
    add("Andere kant gekocht", r.second_side !== r.first_side, `${NL[r.first_side as Side]} + ${NL[r.second_side as Side]}`);
    add("Exact evenveel aandelen", Number(r.second_shares) === Number(r.first_shares), `${r.first_shares} = ${r.second_shares}`);
    add("Alleen echte orderboekprijzen (2e kant)", l2.length > 0 && Math.abs(sizeOf(l2) - Number(r.second_shares)) < 1e-6 && Math.abs(costOf(l2) - Number(r.second_cost)) < 0.0002,
      l2.length ? `${l2.map((l) => `${l.size}×${(l.price * 100).toFixed(1)}¢`).join(" + ")} = $${costOf(l2).toFixed(4)}` : "geen orderboekniveaus opgeslagen");
    add("Kosten volgens Polymarket-formule (2e kant)", Math.abs(feeOf(l2) - Number(r.second_fees)) < 0.0002, `$${feeOf(l2).toFixed(5)}`);
    const n = Number(r.first_shares);
    const all = Number(r.first_cost) + Number(r.first_fees) + Number(r.second_cost) + Number(r.second_fees);
    const gross = (Number(r.first_cost) + Number(r.second_cost)) / n;
    const fb = r.hedge_mode === "fallback";
    const limit = Number(r.limit_used ?? (fb ? 0.985 : 0.95));
    add(fb ? "Noodrem: paar ≤ 98,5¢ en pas na 3:00" : "Paar ≤ doelprijs (vóór kosten)",
      gross <= limit + 1e-9 && (!fb || Date.parse(r.second_at) - Date.parse(r.start_ts) >= Number(r.fallback_after_used ?? 180) * 1000 - 1),
      `${(gross * 100).toFixed(2)}¢ ≤ ${(limit * 100).toFixed(1)}¢${fb ? ` · gekocht na ${Math.round((Date.parse(r.second_at) - Date.parse(r.start_ts)) / 1000)} s` : ""}`);
    if (!fb) add("Paar onder $1 (incl. kosten)", all / n < 1, `${((all / n) * 100).toFixed(2)}¢ per paar`);
    else add("Verlies beperkt", true, `incl. kosten ${((all / n) * 100).toFixed(2)}¢ per paar → max ${((all / n - 1) * n >= 0 ? "−" : "+")}$${Math.abs((all / n - 1) * n).toFixed(2)} i.p.v. $${(Number(r.first_cost) + Number(r.first_fees)).toFixed(2)} risico`);
    add("2e kant vóór het einde", Date.parse(r.second_at) < Date.parse(r.end_ts), `${Math.round((Date.parse(r.end_ts) - Date.parse(r.second_at)) / 1000)} s voor het einde`);
  } else if (r.status === "unhedged" || (r.status === "settled" && r.was_hedged === false)) {
    add("Geen 2e aankoop boven de grens", true, `laagste prijs andere kant ${(Number(r.best_opp_seen ?? 1) * 100).toFixed(1)}¢; doel ≤ ${r.target_price ? (Number(r.target_price) * 100).toFixed(1) + "¢" : "–"}, noodrem ≤ ${r.fallback_price ? (Number(r.fallback_price) * 100).toFixed(1) + "¢" : "–"}`);
    add("Ongedekt risico geregistreerd", true, `$${(Number(r.first_cost) + Number(r.first_fees)).toFixed(2)} open tot de uitslag`);
  }
  if (r.status === "settled") {
    const pay = (r.first_side === r.winner ? Number(r.first_shares) : 0) + (r.second_side === r.winner ? Number(r.second_shares ?? 0) : 0);
    const cost = Number(r.first_cost) + Number(r.first_fees) + Number(r.second_cost ?? 0) + Number(r.second_fees ?? 0);
    add("Uitslag van Polymarket", !!r.resolution, `Polymarket: ${r.resolution ?? "?"} → ${NL[r.winner as Side] ?? "?"}`);
    add("Resultaat klopt", Math.abs(Number(r.payout) - pay) < 1e-6 && Math.abs(Number(r.pnl) - (pay - cost)) < 0.0002,
      `uitbetaling $${pay.toFixed(2)} − kosten $${cost.toFixed(4)} = ${pay - cost >= 0 ? "+" : "−"}$${Math.abs(pay - cost).toFixed(4)}`);
  }
  return out;
}

// ---------------------------------------------------------------- markt en orderboeken

type Market = { id: string; slug: string; upToken: string; downToken: string; endTs: number; fee: FeeModel; minOrder: number; tick: number; question: string };

export const ASSETS = ["btc", "eth", "sol", "xrp"] as const;
export const ASSET_NL: Record<string, string> = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP" };

async function loadMarket(asset: string, startTs: number, tf: Tf = "5m"): Promise<Market | null> {
  const slug = `${asset}-updown-${tf}-${startTs}`;
  const res = await fetch(`https://gamma-api.polymarket.com/events?slug=${slug}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Gamma ${res.status}`);
  const ev = (await res.json())?.[0];
  const m = ev?.markets?.[0];
  if (!m) return null;
  const outs = parseArr(m.outcomes).map((x) => x.toLowerCase()), toks = parseArr(m.clobTokenIds);
  const iu = outs.indexOf("up"), id = outs.indexOf("down");
  if (iu < 0 || id < 0 || !toks[iu] || !toks[id]) return null;
  const fs = typeof m.feeSchedule === "string" ? JSON.parse(m.feeSchedule) : m.feeSchedule;
  const fee: FeeModel = m.feesEnabled === false ? { kind: "none", label: "geen kosten" }
    : fs && Number.isFinite(Number(fs.rate)) ? { kind: "polymarket", rate: Number(fs.rate), exponent: Number(fs.exponent ?? 1) }
    : { kind: "unknown", reason: "kostenschema ontbreekt" };
  return { id: String(m.id), slug, upToken: toks[iu], downToken: toks[id], endTs: Date.parse(m.endDate) || (startTs + TF[tf].win) * 1000, fee,
    minOrder: Number(m.orderMinSize) || 5, tick: Number(m.orderPriceMinTickSize) || 0.01, question: String(m.question ?? ev.title ?? slug) };
}

type Book = { asks: Level[]; bid: number | null };
async function books(tokens: string[]): Promise<Map<string, Book>> {
  const r = await fetch(`${CLOB}/books`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(tokens.map((t) => ({ token_id: t }))) });
  if (!r.ok) throw new Error(`Polymarket-orderboek ${r.status}`);
  const out = new Map<string, Book>();
  // deno-lint-ignore no-explicit-any
  for (const b of (await r.json()) as any[]) {
    const asks = (b.asks ?? []).map((x: { price: string; size: string }) => ({ price: Number(x.price), size: Number(x.size) }))
      .filter((l: Level) => l.size > 0 && l.price > 0 && l.price < 1).sort((a: Level, c: Level) => a.price - c.price);
    const bids = (b.bids ?? []).map((x: { price: string }) => Number(x.price)).filter((p: number) => p > 0 && p < 1);
    out.set(String(b.asset_id), { asks, bid: bids.length ? Math.max(...bids) : null });
  }
  return out;
}

// ---------------------------------------------------------------- de taak (elke minuut, loopt ±55 s)

export async function jobBtc5(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const settledMsg = await settle(db, agent);
  // live koersgeschiedenis maximaal 12 uur bewaren (de rondes zelf blijven altijd bewaard)
  await db.from("pm_btc5_ticks").delete().lt("ts", iso(Date.now() - 12 * 3600_000));
  if (s.kill_switch) return `noodstop staat aan. ${settledMsg}`;
  const tfs = (["5m", "15m"] as Tf[]).filter((tf) => s[`${TF[tf].key}_enabled`] !== false && !s[`${TF[tf].key}_kill_switch`] && !(tf === "15m" && s.btc5_kill_switch));
  if (!tfs.length) return `Up/Down staat uit. ${settledMsg}`;
  const t0 = Date.now();
  const market = new Map<string, Market | null>();
  let polls = 0, events: string[] = [];
  const timing = (tf: Tf) => ({
    entry: (tf === "15m" ? Number(s.btc15_entry_window_sec ?? 180) : Number(s.btc5_entry_window_sec ?? 60)) * 1000,
    stop: (tf === "15m" ? Number(s.btc15_stop_before_end_sec ?? 30) : Number(s.btc5_stop_before_end_sec ?? 10)) * 1000,
  });
  const assets = (Array.isArray(s.btc5_assets) && s.btc5_assets.length ? s.btc5_assets : ASSETS).filter((a: string) => (ASSETS as readonly string[]).includes(a));

  // rondes die nog op de tweede kant wachten en voorbij zijn → ongedekt
  for (const tf of ["5m", "15m"] as Tf[]) {
    const { data: stale } = await db.from("pm_btc5_rounds").select("*").eq("tf", tf).eq("status", "first_filled").lt("end_ts", iso(Date.now() - timing(tf).stop));
    for (const r of stale ?? []) events.push(await markUnhedged(db, agent, r));
  }

  while (Date.now() - t0 < 54_000) {
    polls++;
    const nowMs = Date.now();
    try {
      // per looptijd en per munt: markt + ronde van dit moment
      // deno-lint-ignore no-explicit-any
      const live: { tf: Tf; startMs: number; m: Market; r: any }[] = [];
      for (const tf of tfs) {
        const win = TF[tf].win, startTs = Math.floor(nowMs / 1000 / win) * win;
        for (const a of assets) {
          const key = `${tf}:${a}:${startTs}`;
          if (!market.has(key)) market.set(key, await loadMarket(a, startTs, tf).catch(() => null));
          const m = market.get(key);
          const slug = m?.slug ?? `${a}-updown-${tf}-${startTs}`;
          let { data: r } = await db.from("pm_btc5_rounds").select("*").eq("slug", slug).maybeSingle();
          if (!r) {
            const ins = { tf, asset: a, slug, start_ts: iso(startTs * 1000), end_ts: iso(m?.endTs ?? (startTs + win) * 1000),
              market_id: m?.id ?? null, question: m?.question ?? null, status: m ? "waiting" : "skipped", note: m ? null : "markt niet gevonden op Polymarket" };
            await db.from("pm_btc5_rounds").upsert(ins, { onConflict: "slug", ignoreDuplicates: true });
            ({ data: r } = await db.from("pm_btc5_rounds").select("*").eq("slug", slug).maybeSingle());
          }
          if (r && m) live.push({ tf, startMs: startTs * 1000, m, r });
        }
      }
      // één orderboek-verzoek voor alle markten tegelijk
      const b = live.length ? await books(live.flatMap(({ m }) => [m.upToken, m.downToken])) : new Map<string, Book>();
      const cash: Record<Tf, { free: number }> = { "5m": await cashFree(db, s, "5m"), "15m": await cashFree(db, s, "15m") };
      for (const { tf, startMs, m, r } of live) {
        const t = timing(tf);
        const ev = await tick(db, s, agent, r, m, b, nowMs, startMs, t.entry, t.stop, cash[tf], tf);
        if (ev) events.push(ev);
      }
    } catch (e) {
      events.push(`fout: ${String(e).slice(0, 120)}`);
      await sleep(3000);
    }
    await sleep(2000);
  }
  events = [...new Set(events)];
  return `Up/Down ${tfs.join("+")} (${assets.map((a: string) => ASSET_NL[a]).join("/")}): ${polls} prijscontroles${events.length ? ` · ${events.join(" · ")}` : ""}. ${settledMsg}`;
}

// deno-lint-ignore no-explicit-any
async function tick(db: SupabaseClient, s: S, agent: Agent, r: any, m: Market, b: Map<string, Book>, nowMs: number, startMs: number, entryWindow: number, stopBefore: number, cash: { free: number }, tf: Tf): Promise<string | null> {
  const c = cfgOf(s, m.minOrder, m.tick, tf);
  const tag = `${ASSET_NL[r.asset] ?? r.asset} ${TF[tf].name} ${hhmm(startMs)}`;
  if (!["waiting", "first_filled"].includes(r.status) && nowMs < Date.parse(r.end_ts)) {
    // ronde al klaar (gedekt/overgeslagen): alleen nog de live koers bijhouden voor het dashboard
    await writeTick(db, r.slug, b.get(m.upToken), b.get(m.downToken), r.status);
    return null;
  }
  if (r.status === "waiting") {
    if (nowMs - startMs > entryWindow) {
      await db.from("pm_btc5_rounds").update({ status: "skipped", note: r.note ?? `geen goede instap binnen ${entryWindow / 1000} s`, updated_at: iso() }).eq("id", r.id);
      return `${tag} overgeslagen`;
    }
    if (m.fee.kind === "unknown") return null;
    await writeTick(db, r.slug, b.get(m.upToken), b.get(m.downToken), "waiting");
    if (cash.free < c.stakeUsd + 1) {
      await db.from("pm_btc5_rounds").update({ note: `testsaldo te laag ($${cash.free.toFixed(2)} vrij)`, updated_at: iso() }).eq("id", r.id);
      return null;
    }
    const { data: prev } = await db.from("pm_btc5_rounds").select("first_side").eq("asset", r.asset).not("first_side", "is", null).order("start_ts", { ascending: false }).limit(1).maybeSingle();
    const p = planFirst(b.get(m.upToken)?.asks ?? [], b.get(m.downToken)?.asks ?? [], m.fee, c, prev?.first_side ?? null);
    if (!p.ok) {
      await db.from("pm_btc5_rounds").update({ note: p.reason, updated_at: iso() }).eq("id", r.id);
      return null;
    }
    // alleen kopen als de ronde nog "waiting" is (twee gelijktijdige processen kunnen nooit dubbel kopen)
    const { data: upd } = await db.from("pm_btc5_rounds").update({
      status: "first_filled", first_side: p.side, first_shares: p.shares, first_avg: p.avg, first_cost: p.cost, first_fees: p.fees, first_at: iso(),
      best_opp_seen: r4(p.oppBest), note: null, fee_rate: m.fee.kind === "polymarket" ? m.fee.rate : 0, updated_at: iso(),
      first_levels: p.levels, target_price: p.target, min_net_used: c.minNetPerPair, safety_used: c.safety,
      fallback_price: targetPrice(p.shares, p.cost, c.fallbackCombined), fallback_after_used: c.fallbackAfterSec,
      book_first: { up: (b.get(m.upToken)?.asks ?? []).slice(0, 5), down: (b.get(m.downToken)?.asks ?? []).slice(0, 5) },
    }).eq("id", r.id).eq("status", "waiting").select("id");
    if (!upd?.length) return null;
    cash.free -= p.cost + p.fees;
    await agent.log("trade", `${tag}: ${p.shares} × ${NL[p.side]} gekocht à ${(p.avg * 100).toFixed(1)}¢ ($${p.cost.toFixed(2)} + $${p.fees.toFixed(2)} kosten). Wacht op ${NL[other(p.side)]} voor een paar onder $1.`);
    return `${tag} ${NL[p.side]} gekocht`;
  }
  if (r.status === "first_filled") {
    const end = Date.parse(r.end_ts);
    if (nowMs > end - stopBefore) return await markUnhedged(db, agent, r);
    const opp = other(r.first_side as Side);
    await writeTick(db, r.slug, b.get(m.upToken), b.get(m.downToken), "first_filled");
    const asks = b.get(opp === "up" ? m.upToken : m.downToken)?.asks ?? [];
    // doel 95¢; vanaf 3:00 noodrem tot 98,5¢ (beter een klein verlies dan de hele inzet ongedekt)
    const fallback = nowMs - startMs >= c.fallbackAfterSec * 1000;
    const limit = fallback ? c.fallbackCombined : c.targetCombined;
    const q = planSecond(asks, Number(r.first_shares), Number(r.first_cost), Number(r.first_fees), m.fee, c, limit);
    const isFallback = fallback && q.ok && (q.combined ?? 1) > c.targetCombined + 1e-9;
    const seen = Number.isFinite(q.best) ? Math.min(Number(r.best_opp_seen ?? 1), q.best) : Number(r.best_opp_seen ?? 1);
    if (!q.ok) {
      if (seen < Number(r.best_opp_seen ?? 1) - 1e-9) await db.from("pm_btc5_rounds").update({ best_opp_seen: r4(seen), note: q.reason, updated_at: iso() }).eq("id", r.id);
      return null;
    }
    const { data: upd } = await db.from("pm_btc5_rounds").update({
      status: "hedged", second_side: opp, second_shares: Number(r.first_shares), second_avg: q.avg, second_cost: q.cost, second_fees: q.fees, second_at: iso(),
      combined_avg: q.combined, net_expected: q.net, best_opp_seen: r4(seen), note: null, updated_at: iso(),
      second_levels: q.levels, book_second: { [opp]: asks.slice(0, 5) },
      hedge_mode: isFallback ? "fallback" : "target", limit_used: isFallback ? c.fallbackCombined : c.targetCombined,
    }).eq("id", r.id).eq("status", "first_filled").select("*");
    if (!upd?.length) return null;
    await db.from("pm_btc5_rounds").update({ audit: auditRound(upd[0]) }).eq("id", r.id);
    cash.free -= q.cost! + q.fees!;
    await agent.log("trade", `${tag}: GEDEKT${isFallback ? " (noodrem)" : ""} — ${r.first_shares} × ${NL[opp]} à ${(q.avg! * 100).toFixed(1)}¢. Paar ${(q.combined! * 100).toFixed(1)}¢, verwacht netto ${q.net! >= 0 ? "+" : "−"}$${Math.abs(q.net!).toFixed(2)}.`);
    return `${tag} gedekt (${(q.combined * 100).toFixed(1)}¢)`;
  }
  return null;
}

// deno-lint-ignore no-explicit-any
async function markUnhedged(db: SupabaseClient, agent: Agent, r: any): Promise<string> {
  const { data: upd } = await db.from("pm_btc5_rounds").update({
    status: "unhedged", note: `tweede kant niet onder de noodrem-grens gekomen (laagste ${NL[other(r.first_side)]}: ${(Number(r.best_opp_seen ?? 1) * 100).toFixed(0)}¢)`, updated_at: iso(),
  }).eq("id", r.id).eq("status", "first_filled").select("*");
  if (upd?.length) {
    await db.from("pm_btc5_rounds").update({ audit: auditRound(upd[0]) }).eq("id", r.id);
    await agent.log("error", `${ASSET_NL[r.asset] ?? ""} ${hhmm(Date.parse(r.start_ts))}: ONGEDEKT RISICO — ${r.first_shares} × ${NL[r.first_side as Side]} ($${(Number(r.first_cost) + Number(r.first_fees)).toFixed(2)}) blijft open tot de uitslag.`);
  }
  return `${ASSET_NL[r.asset] ?? ""} ${hhmm(Date.parse(r.start_ts))} ongedekt`;
}

// ---------------------------------------------------------------- afwikkelen na de uitslag

async function settle(db: SupabaseClient, agent: Agent): Promise<string> {
  const { data: open } = await db.from("pm_btc5_rounds").select("*").in("status", ["hedged", "unhedged"])
    .lt("end_ts", iso(Date.now() - 60_000)).order("end_ts", { ascending: true }).limit(12);
  let n = 0;
  for (const r of open ?? []) {
    try {
      const [mk] = await gammaGet(`/markets/${r.market_id}`);
      if (!mk || !mk.closed) continue;
      const outs = parseArr(mk.outcomes).map((x) => x.toLowerCase()), prices = parseArr(mk.outcomePrices).map(Number);
      const wi = prices.findIndex((p) => p >= 0.99);
      if (wi < 0 || !["up", "down"].includes(outs[wi])) continue;
      const winner = outs[wi] as Side;
      const cost = Number(r.first_cost) + Number(r.first_fees) + Number(r.second_cost ?? 0) + Number(r.second_fees ?? 0);
      const payout = (r.first_side === winner ? Number(r.first_shares) : 0) + (r.second_side === winner ? Number(r.second_shares ?? 0) : 0);
      const pnl = r4(payout - cost);
      const resolution = outs.map((o, i) => `${o.toUpperCase()} ${prices[i]}`).join(" / ");
      const { data: done } = await db.from("pm_btc5_rounds").update({ status: "settled", was_hedged: r.status === "hedged", winner, payout, pnl, resolution, settled_at: iso(), updated_at: iso() })
        .eq("id", r.id).in("status", ["hedged", "unhedged"]).select("*");
      if (done?.length) await db.from("pm_btc5_rounds").update({ audit: auditRound(done[0]) }).eq("id", r.id);
      n++;
      if (r.status === "unhedged") {
        await agent.log(pnl >= 0 ? "trade" : "error", `${ASSET_NL[r.asset] ?? ""} ${hhmm(Date.parse(r.start_ts))} afgewikkeld (ongedekt): uitslag ${NL[winner]} → ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
      }
    } catch { /* volgende keer opnieuw */ }
  }
  return n ? `${n} ronde(s) afgewikkeld.` : "";
}

/** Vrij testsaldo: startbedrag + gerealiseerd resultaat sinds de reset − geld dat nu in open posities zit. */
async function cashFree(db: SupabaseClient, s: S, tf: Tf): Promise<{ free: number }> {
  const k = TF[tf].key;
  const since = s[`${k}_reset_at`] ?? "1970-01-01";
  const { data } = await db.from("pm_btc5_rounds").select("status, pnl, first_cost, first_fees, second_cost, second_fees")
    .eq("tf", tf).gte("start_ts", since).in("status", ["first_filled", "hedged", "unhedged", "settled"]);
  let free = Number(s[`${k}_bankroll`] ?? 1000);
  for (const r of data ?? []) {
    if (r.status === "settled") free += Number(r.pnl ?? 0);
    else free -= Number(r.first_cost ?? 0) + Number(r.first_fees ?? 0) + Number(r.second_cost ?? 0) + Number(r.second_fees ?? 0);
  }
  return { free };
}

async function writeTick(db: SupabaseClient, slug: string, up?: Book, down?: Book, phase?: string) {
  await db.from("pm_btc5_ticks").insert({
    slug, phase, up_ask: up?.asks[0]?.price ?? null, down_ask: down?.asks[0]?.price ?? null, up_bid: up?.bid ?? null, down_bid: down?.bid ?? null,
  });
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("nl-NL", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" }) + " ET";
