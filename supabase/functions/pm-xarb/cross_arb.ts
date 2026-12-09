// Cross-platform arbitrage engine (Polymarket ↔ Kalshi). Staat los van arb.ts (interne arbitrage) en de nieuwsbot.
//   jobXSync   : Kalshi-markten + kostenstructuur bijwerken, kandidaat-koppelingen zoeken, AI-contractcontrole
//   jobXScan   : verse orderboeken van gekoppelde markten, kansen berekenen, beslissen, nep-uitvoering
//   jobXSettle : open groepen afwikkelen na de uitslag, verlopen kansen/koppelingen opruimen
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Budget } from "./ai.ts";
import { Agent, short } from "./agent.ts";
import { esc, lastNotifyError, notify } from "./notify.ts";
import { gammaGet, normalizeMarket, parseArr, resolvedOf } from "./polymarket.ts";
import { type BoardRow, writeBoard } from "./live.ts";
import { kalshiBook, kalshiBooks, kalshiFeeModel, kalshiMarket, kalshiMarketsByTicker, kalshiMarketsPage, kalshiRow, kalshiSeries, KBook, seriesOf } from "./kalshi.ts";
import { decide, FeeModel, Level, Plan, planPairs, Rules, simulateIOC, simulateSell } from "./xmath.ts";
import { isBlockedText, runMatching, SPORT_TYPES } from "./xmatch.ts";
import { chooseRehedge } from "./xc15.ts";

type S = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const CLOB = "https://clob.polymarket.com";
const now = () => Date.now();
const iso = () => new Date().toISOString();
const r4 = (x: number) => Math.round(x * 10000) / 10000;
const r2 = (x: number) => Math.round(x * 100) / 100;
const usd = (x: number) => `$${x.toFixed(2)}`;
const cents = (x: number) => `${(x * 100).toFixed(1)}¢`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- Polymarket-hulpjes

type PBook = { asks: Level[]; bids: Level[]; ts: number; minOrder: number; tick: number };

function toPBook(b: Record<string, any>): PBook { // eslint-disable-line @typescript-eslint/no-explicit-any
  const lv = (arr: unknown) => (Array.isArray(arr) ? arr : [])
    .map((x: { price: string; size: string }) => ({ price: Number(x.price), size: Number(x.size) }))
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0);
  return {
    asks: lv(b.asks).sort((a, c) => a.price - c.price),
    bids: lv(b.bids).sort((a, c) => c.price - a.price),
    // Ophaalmoment, niet b.timestamp: dat is het moment van de laatste WIJZIGING van het boek. In rustige markten
    // is dat minuten oud terwijl de prijs wel actueel is; dan werd elke kans onterecht als "prijzen te oud" afgekeurd.
    ts: now(),
    minOrder: Number(b.min_order_size) || 0,
    tick: Number(b.tick_size) || 0.01,
  };
}

/** Meerdere orderboeken in één verzoek (POST /books, max 500). */
async function pmBooks(tokens: string[]): Promise<Map<string, PBook>> {
  const out = new Map<string, PBook>();
  for (let i = 0; i < tokens.length; i += 400) {
    const r = await fetch(`${CLOB}/books`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(tokens.slice(i, i + 400).map((t) => ({ token_id: t }))),
    });
    if (!r.ok) throw new Error(`Polymarket-orderboek ${r.status}`);
    for (const b of (await r.json()) as Record<string, any>[]) out.set(String(b.asset_id), toPBook(b)); // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  return out;
}
async function pmBook(token: string): Promise<PBook> {
  const r = await fetch(`${CLOB}/book?token_id=${token}`);
  if (!r.ok) throw new Error(`Polymarket-orderboek ${r.status}`);
  return toPBook(await r.json());
}

/** Kostenmodel van een Polymarket-markt uit de Gamma-velden feesEnabled + feeSchedule. */
export function pmFeeModel(m: Record<string, any>): FeeModel { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (m.feesEnabled === false) return { kind: "none", label: "geen kosten (feesEnabled=false)" };
  let fs = m.feeSchedule;
  if (typeof fs === "string") { try { fs = JSON.parse(fs); } catch { fs = null; } }
  if (!fs || typeof fs !== "object") return { kind: "unknown", reason: "Polymarket-kostenschema ontbreekt" };
  const rate = Number(fs.rate), exponent = Number(fs.exponent ?? 1);
  if (!Number.isFinite(rate)) return { kind: "unknown", reason: "Polymarket-kostentarief onleesbaar" };
  if (rate === 0) return { kind: "none", label: "tarief 0" };
  if (fs.takerOnly === false) return { kind: "unknown", reason: "Polymarket rekent ook makerkosten (niet ondersteund)" };
  return { kind: "polymarket", rate, exponent };
}

/** API-status per platform bijhouden (voor het dashboard). */
export async function setApi(db: SupabaseClient, platform: "polymarket" | "kalshi", ok: boolean, error?: string) {
  await db.from("pm_api_status").upsert({
    platform, ok, error: ok ? null : (error ?? "onbekende fout").slice(0, 300), checked_at: iso(), ...(ok ? { last_ok_at: iso() } : {}),
  }, { onConflict: "platform" });
}

// ---------------------------------------------------------------- SYNC

export async function jobXSync(db: SupabaseClient, s: S, budget: Budget, agent: Agent, deadline: () => number): Promise<string> {
  if (!s.xa_enabled) return "cross-platform arbitrage staat uit (geen Kalshi-scan, geen AI-kosten)";
  const days = Number(s.xa_max_days ?? 30);
  const horizon = now() + days * 86400_000;
  const msgs: string[] = [];

  // 1. Kalshi-markten (hervatbaar met een cursor, zodat één ronde nooit te lang duurt)
  await agent.step("Kalshi-markten scannen");
  const { data: cur } = await db.from("pm_private").select("key, value").in("key", ["kalshi_cursor", "kalshi_pass_start"]);
  let cursor = cur?.find((c) => c.key === "kalshi_cursor")?.value || null;
  let passStart = cur?.find((c) => c.key === "kalshi_pass_start")?.value || null;
  if (!cursor) { passStart = iso(); await db.from("pm_private").upsert({ key: "kalshi_pass_start", value: passStart }); }
  let pages = 0, kept = 0, done = false;
  // weinig pagina's per ronde: een edge function heeft maar ~2 s rekentijd (JSON verwerken kost rekentijd)
  while (deadline() > 60_000 && pages < 4) {
    let page;
    try { page = await kalshiMarketsPage(cursor); } catch (e) { await setApi(db, "kalshi", false, String(e)); throw e; }
    const { markets, cursor: next } = page;
    pages++;
    const rows = markets.map(kalshiRow).filter((r) => {
      const end = Date.parse(r.expected_expiration_time ?? r.close_time ?? "");
      // alleen markten met een echte prijs aan beide kanten (liquiditeit wordt later per orderboek beoordeeld)
      const quoted = r.yes_bid !== null && r.yes_bid > 0 && r.yes_ask !== null && r.yes_ask < 1;
      return Number.isFinite(end) && end > now() && end < horizon && quoted;
    });
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await db.from("pm_kalshi_markets").upsert(rows.slice(i, i + 500), { onConflict: "ticker" });
      if (error) throw error;
    }
    kept += rows.length;
    cursor = next;
    if (!cursor) { done = true; break; }
  }
  await db.from("pm_private").upsert({ key: "kalshi_cursor", value: cursor ?? "" });
  if (pages) await setApi(db, "kalshi", true);
  if (done && passStart) {
    // volledige ronde klaar: markten die we niet meer zagen zijn niet meer open
    await db.from("pm_kalshi_markets").delete().lt("updated_at", passStart);
  }
  msgs.push(`Kalshi: ${pages} pagina's, ${kept} bruikbare markten${done ? " (volledige ronde klaar)" : " (wordt vervolgd)"}`);
  if (pages) await agent.log("xarb", `Kalshi gescand: ${kept} markten met prijzen die binnen ${days} dagen sluiten${done ? "" : " (ga volgende ronde verder)"}`);

  // 2. kostenstructuur per series (alleen nieuwe)
  // eerst de series van gekoppelde/wachtende paren, daarna de rest (zonder kosten = nooit een trade)
  const { data: ms } = await db.from("pm_kalshi_missing_series").select("series_ticker, needed_by_pair")
    .order("needed_by_pair", { ascending: false }).order("markets", { ascending: false }).limit(60);
  const missing = (ms ?? []).map((x) => x.series_ticker as string);
  for (let i = 0; i < missing.length && deadline() > 45_000; i += 10) {
    const res = await Promise.all(missing.slice(i, i + 10).map((t) => kalshiSeries(t).catch(() => null)));
    const rows = res.filter(Boolean) as Record<string, unknown>[];
    if (rows.length) await db.from("pm_kalshi_series").upsert(rows, { onConflict: "ticker" });
  }
  if (missing.length) msgs.push(`kosten opgehaald voor ${missing.length} Kalshi-series`);

  // 3. koppelen: voorselectie → poort → snelle AI-check → contractcontrole (zie xmatch.ts)
  try { msgs.push(await runMatching(db, s, budget, agent, deadline)); await setApi(db, "polymarket", true); }
  catch (e) { await setApi(db, "polymarket", false, String(e)); msgs.push(`koppelen mislukt: ${String(e).slice(0, 120)}`); }
  return msgs.join(". ");
}

// ---------------------------------------------------------------- SCAN

export type Leg = {
  platform: "polymarket" | "kalshi"; marketId: string; side: "yes" | "no";
  asks: Level[]; bids: Level[]; fee: FeeModel; token?: string; minOrder: number;
};
export type Strategy = { name: string; a: Leg; b: Leg; key: string; internal: boolean };

const rulesOf = (s: S): Rules => ({
  maxCombined: Number(s.xa_max_combined), minRoi: Number(s.xa_min_roi), minProfitPerPair: Number(s.xa_min_profit_per_pair),
  minPairs: Number(s.xa_min_pairs), maxSlippage: Number(s.xa_max_slippage), maxPriceAgeSec: Number(s.xa_max_price_age_sec),
  maxDeadlineDiffHours: Number(s.xa_max_deadline_diff_hours),
});
/**
 * Strategie 12 (vervangt 5): inzet groeit mee met het eigen testsaldo, net als strategie 6 — maar kleiner per markt
 * (keuze eigenaar 8 dec: 5% per markt, 10% bij een grote kans = ≥ 5¢ winst per paar na kosten).
 */
export async function xaStake(db: SupabaseClient, s: S): Promise<{ balance: number; free: number; normal: number; big: number; bigNet: number }> {
  const since = s.xa_reset_at ?? "1970-01-01";
  const { data: allG } = await db.from("pm_cross_execution").select("execution_status, pnl, total_cost, total_fees").gte("created_at", since);
  let balance = Number(s.xa_bankroll ?? 100), free = balance;
  for (const g of allG ?? []) {
    if (g.execution_status === "settled") { balance += Number(g.pnl ?? 0); free += Number(g.pnl ?? 0); }
    else if (!["failed", "expired"].includes(String(g.execution_status))) free -= Number(g.total_cost ?? 0) + Number(g.total_fees ?? 0);
  }
  const cent = (x: number) => Math.floor(x * 100) / 100;
  const normal = Math.max(5, cent(balance * Number(s.xa_stake_pct ?? 0.05)));
  return { balance, free, normal, big: Math.max(normal, cent(balance * Number(s.xa_big_stake_pct ?? 0.1))), bigNet: Number(s.xa_big_net_per_pair ?? 0.05) };
}
export const XA_STOP_BEFORE_MS = 120_000; // zoals strategie 6: de laatste 2 minuten niets meer kopen

const depthUpTo = (levels: Level[], limit: number) => levels.filter((l) => l.price <= limit + 1e-12).reduce((a, l) => a + l.size, 0);
const SIDE_NL = (l: Leg) => `${l.side === "yes" ? "JA" : "NEE"} op ${l.platform === "polymarket" ? "Polymarket" : "Kalshi"}`;

// Snelle prijscontrole tussen de volledige scans door: alleen orderboeken + rekenen, niets opslaan.
type QuickLeg = { platform: "polymarket" | "kalshi"; id: string; side: "yes" | "no"; fee: FeeModel; minOrder: number };
let QUICK: { key: string; a: QuickLeg; b: QuickLeg }[] = [];

/**
 * Strategie 12: elke minuut één volledige scan (alles opslaan, beslissen, uitvoeren), en daartussen elke seconde een snelle
 * prijscontrole van alle gevolgde paren. Komt een paar onder de grens, dan meteen een volledige scan (die opnieuw
 * controleert, opslaat en koopt).
 */
export async function jobXScan(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  if (!s.xa_enabled) return "cross-platform arbitrage staat uit";
  const t0 = Date.now();
  let msg = await scanOnce(db, s, agent);
  const rules = rulesOf(s);
  let quick = 0, triggers = 0;
  const cool = new Map<string, number>();
  // live ranglijst: alle gevolgde paren, goedkoopste bovenaan
  const qIds = [...new Set(QUICK.map((q) => Number(q.key.split("|")[0])).filter(Number.isFinite))];
  const { data: qRows } = qIds.length ? await db.from("pm_cross_markets").select("id, pm_question, pm_end").in("id", qIds) : { data: [] };
  const qInfo = new Map((qRows ?? []).map((r) => [Number(r.id), r]));
  let lastBoard = 0;
  if (!QUICK.length) await writeBoard(db, 12, [], { live: true, markets: 0 }).catch(() => {});
  while (Date.now() - t0 < 50_000 && QUICK.length) {
    await sleep(1000);
    quick++;
    try {
      const toks = [...new Set(QUICK.flatMap((q) => [q.a, q.b]).filter((l) => l.platform === "polymarket").map((l) => l.id))];
      const tics = [...new Set(QUICK.flatMap((q) => [q.a, q.b]).filter((l) => l.platform === "kalshi").map((l) => l.id))];
      const [pb, kb] = await Promise.all([toks.length ? pmBooks(toks) : new Map<string, PBook>(), tics.length ? kalshiBooks(tics) : new Map<string, KBook>()]);
      const asks = (l: QuickLeg) => l.platform === "polymarket" ? pb.get(l.id)?.asks ?? [] : (l.side === "yes" ? kb.get(l.id)?.yesAsks : kb.get(l.id)?.noAsks) ?? [];
      if (Date.now() - lastBoard > 2000) {
        lastBoard = Date.now();
        const best = new Map<number, BoardRow>();
        for (const q of QUICK) {
          const id = Number(q.key.split("|")[0]), info = qInfo.get(id);
          const pl = planPairs({ a: asks(q.a), b: asks(q.b), feeA: q.a.fee, feeB: q.b.fee, maxCombined: rules.maxCombined, safety: Number(s.xa_safety_margin),
            minProfitPerPair: rules.minProfitPerPair, minRoi: rules.minRoi, maxUsd: Number(s.xa_max_group_usd), minOrderA: q.a.minOrder, minOrderB: q.b.minOrder, maxSlippage: rules.maxSlippage });
          const v = pl.combinedBest ?? null, cur = best.get(id);
          if (!cur || (v !== null && (cur.best === null || v < cur.best))) best.set(id, { id, q: String(info?.pm_question ?? ""), end: String(info?.pm_end ?? ""), best: v, side: `${SIDE_NL(q.a as unknown as Leg)} + ${SIDE_NL(q.b as unknown as Leg)}`, net: pl.pairs >= 1 ? pl.netPerPair : null });
        }
        writeBoard(db, 12, [...best.values()], { live: true, markets: best.size }).then(() => {}, () => {});
      }
      const hit = QUICK.find((q) => {
        if ((cool.get(q.key) ?? 0) > Date.now()) return false;
        const plan = planPairs({ a: asks(q.a), b: asks(q.b), feeA: q.a.fee, feeB: q.b.fee, maxCombined: rules.maxCombined, safety: Number(s.xa_safety_margin),
          minProfitPerPair: rules.minProfitPerPair, minRoi: rules.minRoi, maxUsd: Number(s.xa_max_group_usd), minOrderA: q.a.minOrder, minOrderB: q.b.minOrder, maxSlippage: rules.maxSlippage });
        return plan.pairs >= Math.max(1, rules.minPairs || 1);
      });
      if (hit) {
        triggers++;
        cool.set(hit.key, Date.now() + 20_000);
        msg = await scanOnce(db, s, agent);
      }
    } catch { await sleep(2000); }
  }
  return `${msg} · ${quick} snelle prijscontroles${triggers ? `, ${triggers}× direct opnieuw gescand` : ""}`;
}

async function scanOnce(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const statuses = s.xa_paper_allow_ai_checked ? ["approved", "ai_checked"] : ["approved"];
  if (s.xa_allow_edge_case_diff) statuses.push("experimental"); // Experimental Arbitrage (alleen paper)
  // alleen paren die binnen xa_max_hours_to_close (standaard 48 uur) sluiten
  const maxH = Number(s.xa_max_hours_to_close ?? 48);
  const { data: pairs } = await db.from("pm_cross_markets").select("*").in("matching_status", statuses)
    .lte("pm_end", new Date(now() + maxH * 3600_000).toISOString()).order("updated_at", { ascending: true }).limit(40);
  // geen sport/esports in strategie 3: bestaande sportkoppelingen worden afgewezen
  const sportIds = (pairs ?? []).filter((p) => SPORT_TYPES.includes(p.market_type) || String(p.market_type ?? "").startsWith("crypto")
    || /GAME-|MATCH-|SPREAD-|TOTAL-|^KX(BTC|ETH|XRP|DOGE|ZEC|F1)/.test(String(p.kalshi_market_id)) || isBlockedText(`${p.pm_question ?? ""} ${p.kalshi_title ?? ""}`)).map((p) => p.id);
  if (sportIds.length) {
    await db.from("pm_cross_markets").update({ matching_status: "rejected", reject_category: "different_type", matching_reason: "Sport of crypto: strategie 5 handelt die niet", updated_at: iso() }).in("id", sportIds);
  }
  pairs?.splice(0, pairs.length, ...pairs.filter((p) => !sportIds.includes(p.id)));
  if (!pairs?.length) { QUICK = []; return `nog geen gevalideerde koppelingen die binnen ${maxH} uur sluiten`; }
  await agent.step(`Orderboeken ophalen voor ${pairs.length} gekoppelde markten`);

  // Polymarket-marktgegevens (kosten, tokens, status)
  const apiOk = { polymarket: true, kalshi: true };
  const pmIds = [...new Set(pairs.map((p) => p.polymarket_market_id as string))];
  const pmRaw = new Map<string, Record<string, any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    for (let i = 0; i < pmIds.length; i += 20) {
      for (const m of await gammaGet(`/markets?${pmIds.slice(i, i + 20).map((id) => `id=${id}`).join("&")}`)) pmRaw.set(String(m.id), m);
    }
  } catch { apiOk.polymarket = false; }
  const tokens = [...pmRaw.values()].flatMap((m) => parseArr(m.clobTokenIds).slice(0, 2));
  let pBooks = new Map<string, PBook>();
  try { if (tokens.length) pBooks = await pmBooks(tokens); } catch { apiOk.polymarket = false; }

  const tickers = [...new Set(pairs.map((p) => p.kalshi_market_id as string))];
  let kBooks = new Map<string, KBook>();
  try { kBooks = await kalshiBooks(tickers); } catch { apiOk.kalshi = false; }
  await setApi(db, "polymarket", apiOk.polymarket, "orderboeken of marktgegevens niet bereikbaar");
  await setApi(db, "kalshi", apiOk.kalshi, "orderboeken niet bereikbaar");
  const { data: krows } = await db.from("pm_kalshi_markets").select("ticker, series_ticker, status, close_time, expected_expiration_time").in("ticker", tickers);
  const kBy = new Map((krows ?? []).map((k) => [k.ticker as string, k as Record<string, any>])); // eslint-disable-line @typescript-eslint/no-explicit-any
  // niet in de lokale lijst (bijv. tijdelijk zonder prijzen)? Dan live opvragen i.p.v. de koppeling te laten vervallen.
  const notLocal = tickers.filter((t) => !kBy.has(t));
  if (notLocal.length) {
    try {
      for (const m of await kalshiMarketsByTicker(notLocal.slice(0, 40))) {
        if (["active", "open"].includes(String(m.status))) {
          kBy.set(String(m.ticker), { ticker: m.ticker, series_ticker: seriesOf(m.event_ticker), status: m.status, close_time: m.close_time, expected_expiration_time: m.expected_expiration_time });
        }
      }
    } catch { apiOk.kalshi = false; }
  }
  // kosten van de series die we nu nodig hebben direct ophalen (anders: "onbekende kosten" → geen trade)
  const { data: kserKnown } = await db.from("pm_kalshi_series").select("ticker").in("ticker", [...new Set([...kBy.values()].map((k) => k.series_ticker).filter(Boolean))]);
  const needSer = [...new Set([...kBy.values()].map((k) => k.series_ticker as string).filter(Boolean))].filter((t) => !(kserKnown ?? []).some((x) => x.ticker === t));
  if (needSer.length) {
    const res = await Promise.all(needSer.slice(0, 10).map((t) => kalshiSeries(t).catch(() => null)));
    const rows = res.filter(Boolean) as Record<string, unknown>[];
    if (rows.length) await db.from("pm_kalshi_series").upsert(rows, { onConflict: "ticker" });
  }
  const { data: kser } = await db.from("pm_kalshi_series").select("ticker, fee_type, fee_multiplier")
    .in("ticker", [...new Set([...kBy.values()].map((k) => k.series_ticker).filter(Boolean))]);
  const serBy = new Map((kser ?? []).map((x) => [x.ticker as string, x]));

  const rules = rulesOf(s);
  const stake = await xaStake(db, s);
  const strategies: { pair: S; st: Strategy; ageSec: number; diffH: number | null; track: Track }[] = [];
  const priceRows: Record<string, unknown>[] = [];
  const seenInternal = new Set<string>();

  for (const p of pairs) {
    const gm = pmRaw.get(p.polymarket_market_id);
    const k = kBy.get(p.kalshi_market_id);
    if (gm && (gm.closed || gm.active === false)) {
      await db.from("pm_cross_markets").update({ matching_status: "expired", updated_at: iso() }).eq("id", p.id);
      continue;
    }
    if (!k && apiOk.kalshi) { // niet meer in de lijst met open Kalshi-markten
      await db.from("pm_cross_markets").update({ matching_status: "expired", updated_at: iso() }).eq("id", p.id);
      continue;
    }
    await db.from("pm_cross_markets").update({ updated_at: iso() }).eq("id", p.id);
    if (!gm || !k) continue;
    const kEnd = Date.parse(k.expected_expiration_time ?? k.close_time ?? "");
    if (Number.isFinite(kEnd) && kEnd > now() + (maxH + 6) * 3600_000) continue; // Kalshi-kant beslist pas later dan de grens
    // zoals strategie 6: in de laatste 2 minuten voor het einde (van een van beide kanten) niets meer kopen
    const pEnd = Date.parse(gm.endDate ?? p.pm_end ?? "");
    if ((Number.isFinite(pEnd) && pEnd - now() < XA_STOP_BEFORE_MS) || (Number.isFinite(kEnd) && kEnd - now() < XA_STOP_BEFORE_MS)) continue;
    const [tYes, tNo] = parseArr(gm.clobTokenIds);
    const pyes = pBooks.get(tYes), pno = pBooks.get(tNo), kb = kBooks.get(p.kalshi_market_id);
    const pmFee = pmFeeModel(gm);
    const ser = serBy.get(k.series_ticker);
    const kFee = ser ? kalshiFeeModel(ser.fee_type, ser.fee_multiplier === null ? null : Number(ser.fee_multiplier))
      : { kind: "unknown" as const, reason: "Kalshi-series nog niet opgehaald" };
    const minOrder = Number(gm.orderMinSize) || pyes?.minOrder || 0;
    const legPm = (side: "yes" | "no"): Leg => {
      const b = side === "yes" ? pyes : pno;
      return { platform: "polymarket", marketId: p.polymarket_market_id, side, asks: b?.asks ?? [], bids: b?.bids ?? [],
        fee: pmFee, token: side === "yes" ? tYes : tNo, minOrder };
    };
    const legK = (side: "yes" | "no"): Leg => ({
      platform: "kalshi", marketId: p.kalshi_market_id, side,
      asks: side === "yes" ? kb?.yesAsks ?? [] : kb?.noAsks ?? [], bids: side === "yes" ? kb?.yesBids ?? [] : kb?.noBids ?? [],
      fee: kFee, minOrder: 1,
    });
    const ageSec = (now() - Math.min(pyes?.ts ?? 0, kb?.fetchedAt ?? 0)) / 1000;
    // als de AI de deadlines in de contractregels heeft vergeleken en goedgekeurd, geldt dat oordeel
    // (de administratieve sluitingstijden verschillen bij toernooien/wedstrijden vaak een dag of meer)
    const aiDeadlineOk = (p.contract_validation as { checks?: { deadline?: { ok?: boolean } } } | null)?.checks?.deadline?.ok === true;
    const diffH = aiDeadlineOk ? 0 : (() => {
      const a = Date.parse(gm.endDate ?? ""), b = Date.parse(k.expected_expiration_time ?? k.close_time ?? "");
      return Number.isFinite(a) && Number.isFinite(b) ? Math.abs(a - b) / 3600_000 : null;
    })();

    // prijs-snapshots
    const top = (l: Level[]) => l.slice(0, 5).map((x) => [x.price, x.size]);
    const liq = (l: Level[]) => l.length ? depthUpTo(l, l[0].price + 0.05) : 0;
    if (pyes && pno) priceRows.push({ cross_market_id: p.id, platform: "polymarket",
      yes_bid: pyes.bids[0]?.price ?? null, yes_ask: pyes.asks[0]?.price ?? null, no_bid: pno.bids[0]?.price ?? null, no_ask: pno.asks[0]?.price ?? null,
      orderbook_data: { yes_asks: top(pyes.asks), no_asks: top(pno.asks) }, liquidity: Math.min(liq(pyes.asks), liq(pno.asks)) });
    if (kb) priceRows.push({ cross_market_id: p.id, platform: "kalshi",
      yes_bid: kb.yesBids.at(-1)?.price ?? null, yes_ask: kb.yesAsks[0]?.price ?? null, no_bid: kb.noBids.at(-1)?.price ?? null, no_ask: kb.noAsks[0]?.price ?? null,
      orderbook_data: { yes_asks: top(kb.yesAsks), no_asks: top(kb.noAsks) }, liquidity: Math.min(liq(kb.yesAsks), liq(kb.noAsks)) });

    const rel = p.relation as "same" | "opposite" | null;
    const track: Track = p.matching_status === "experimental" ? "experimental" : "strict";
    if (rel === "same") {
      strategies.push({ pair: p, ageSec, diffH, track, st: { name: "pm_yes_k_no", a: legPm("yes"), b: legK("no"), key: `${p.id}|pm_yes_k_no`, internal: false } });
      strategies.push({ pair: p, ageSec, diffH, track, st: { name: "pm_no_k_yes", a: legPm("no"), b: legK("yes"), key: `${p.id}|pm_no_k_yes`, internal: false } });
    } else if (rel === "opposite") {
      strategies.push({ pair: p, ageSec, diffH, track, st: { name: "pm_yes_k_yes", a: legPm("yes"), b: legK("yes"), key: `${p.id}|pm_yes_k_yes`, internal: false } });
      strategies.push({ pair: p, ageSec, diffH, track, st: { name: "pm_no_k_no", a: legPm("no"), b: legK("no"), key: `${p.id}|pm_no_k_no`, internal: false } });
    }
    // interne combinaties (zelfde platform: JA + NEE van dezelfde markt)
    // interne combinaties alleen vanuit strikte koppelingen (die zijn hoe dan ook gegarandeerd en horen bij Strict)
    if (s.xa_internal === true && track === "strict" && !seenInternal.has(`pm:${p.polymarket_market_id}`)) {
      seenInternal.add(`pm:${p.polymarket_market_id}`);
      strategies.push({ pair: p, ageSec, diffH: 0, track: "strict", st: { name: "pm_internal", a: legPm("yes"), b: legPm("no"), key: `pm:${p.polymarket_market_id}|pm_internal`, internal: true } });
    }
    if (s.xa_internal === true && track === "strict" && !seenInternal.has(`k:${p.kalshi_market_id}`)) {
      seenInternal.add(`k:${p.kalshi_market_id}`);
      strategies.push({ pair: p, ageSec, diffH: 0, track: "strict", st: { name: "kalshi_internal", a: legK("yes"), b: legK("no"), key: `k:${p.kalshi_market_id}|kalshi_internal`, internal: true } });
    }
  }
  if (priceRows.length) await db.from("pm_cross_prices").insert(priceRows);
  const ql = (l: Leg): QuickLeg => ({ platform: l.platform, id: l.platform === "polymarket" ? l.token! : l.marketId, side: l.side, fee: l.fee, minOrder: l.minOrder });
  QUICK = strategies.filter((x) => !x.st.internal && x.st.a.fee.kind !== "unknown" && x.st.b.fee.kind !== "unknown").map((x) => ({ key: x.st.key, a: ql(x.st.a), b: ql(x.st.b) }));

  // bestaande kansen (voor tellers en om te zien wat nieuw is)
  const { data: prev } = await db.from("pm_cross_opportunities").select("id, key, decision, status, times_seen")
    .in("key", strategies.map((x) => x.st.key));
  const prevBy = new Map((prev ?? []).map((o) => [o.key as string, o]));

  let approved = 0, executed = 0, expApproved = 0;
  const bestBy = new Map<number, number>();
  for (const { pair, st, ageSec, diffH, track } of strategies) {
    const planFor = (budget: number) => planPairs({
      a: st.a.asks, b: st.b.asks, feeA: st.a.fee, feeB: st.b.fee, maxCombined: rules.maxCombined,
      safety: Number(s.xa_safety_margin), minProfitPerPair: rules.minProfitPerPair, minRoi: rules.minRoi,
      maxUsd: Math.max(0, budget), minOrderA: st.a.minOrder, minOrderB: st.b.minOrder, maxSlippage: rules.maxSlippage,
    });
    // inzet: 5% van het testsaldo; bij een grote kans (≥ 5¢ winst per paar, ook bij de grotere inzet) 10%
    let budget = Math.min(stake.normal, stake.free - 1), plan = planFor(budget);
    if (plan.pairs > 0 && plan.netPerPair >= stake.bigNet && stake.big > stake.normal) {
      const pB = planFor(Math.min(stake.big, stake.free - 1));
      if (pB.pairs > 0 && pB.netPerPair >= stake.bigNet) { plan = pB; budget = Math.min(stake.big, stake.free - 1); }
    }
    if (!st.internal && plan.combinedBest !== null) bestBy.set(pair.id, Math.min(bestBy.get(pair.id) ?? 9, plan.combinedBest));
    const lenientPair = !!(pair.contract_validation as { lenient?: boolean } | null)?.lenient;
    // Strict: volledig gelijke contracten, nooit met verschillende uitzonderingsregels.
    // Experimental: alleen paren met status 'experimental', alleen als de strategie aan staat; altijd paper (ook als mode=live).
    const matchOk = track === "experimental"
      ? !st.internal && pair.matching_status === "experimental" && !!s.xa_allow_edge_case_diff
      : st.internal || ((pair.matching_status === "approved" ||
        (pair.matching_status === "ai_checked" && !!s.xa_paper_allow_ai_checked && s.mode !== "live")) && !lenientPair);
    const depthB = Math.min(
      depthUpTo(st.a.asks, plan.worstA + rules.maxSlippage),
      depthUpTo(st.b.asks, plan.worstB + rules.maxSlippage),
    );
    const reasons = decide(plan, rules, {
      matchOk, matchNote: track === "experimental" ? "experimentele koppeling (uitzonderingsregels verschillen)" : lenientPair ? "uitzonderingsregels verschillen" : pair.matching_status === "ai_checked" ? "alleen AI-gecontroleerd" : undefined,
      priceAgeSec: ageSec, apiOk, deadlineDiffHours: diffH, legBDepthAtLimit: depthB,
    });
    const decision = reasons.length ? "rejected" : "approved";
    const old = prevBy.get(st.key);
    const row = {
      key: st.key, cross_market_id: pair.id, strategy: st.name, track,
      polymarket_side: st.a.platform === "polymarket" ? st.a.side : st.b.platform === "polymarket" ? st.b.side : null,
      kalshi_side: st.b.platform === "kalshi" ? st.b.side : st.a.platform === "kalshi" ? st.a.side : null,
      polymarket_price: st.a.platform === "polymarket" ? r4(plan.avgA) : st.b.platform === "polymarket" ? r4(plan.avgB) : null,
      kalshi_price: st.b.platform === "kalshi" ? r4(plan.avgB) : st.a.platform === "kalshi" ? r4(plan.avgA) : null,
      best_polymarket_price: st.a.platform === "polymarket" ? plan.bestA : st.b.platform === "polymarket" ? plan.bestB : null,
      best_kalshi_price: st.b.platform === "kalshi" ? plan.bestB : st.a.platform === "kalshi" ? plan.bestA : null,
      combined_price: plan.combinedBest === null ? null : r4(plan.combinedAvg || plan.combinedBest),
      max_combined: rules.maxCombined,
      executable_quantity: plan.pairs,
      total_cost: r4(plan.totalCost),
      fees_polymarket: r4((st.a.platform === "polymarket" ? plan.feesA : 0) + (st.b.platform === "polymarket" ? plan.feesB : 0)),
      fees_kalshi: r4((st.a.platform === "kalshi" ? plan.feesA : 0) + (st.b.platform === "kalshi" ? plan.feesB : 0)),
      estimated_fees: plan.feesKnown ? r4(plan.totalFees) : null,
      slippage: r4(plan.slippagePerPair), safety_margin: r4(plan.safetyTotal),
      gross_profit: r4(plan.gross), net_profit: r4(plan.net), net_profit_per_pair: r4(plan.netPerPair), net_roi: r4(plan.roi),
      liquidity_polymarket: depthUpTo((st.a.platform === "polymarket" ? st.a : st.b).asks, ((st.a.platform === "polymarket" ? st.a : st.b).asks[0]?.price ?? 0) + 0.05),
      liquidity_kalshi: depthUpTo((st.b.platform === "kalshi" ? st.b : st.a).asks, ((st.b.platform === "kalshi" ? st.b : st.a).asks[0]?.price ?? 0) + 0.05),
      decision, reasons, price_age_sec: Math.round(ageSec),
      times_seen: (old?.times_seen ?? 0) + 1, last_seen: iso(),
      ...(old ? {} : { first_seen: iso() }),
      ...(old?.status === "expired" ? { status: "seen" } : {}),
    };
    const { data: saved } = await db.from("pm_cross_opportunities").upsert(row, { onConflict: "key" }).select("id, status").single();

    if (decision === "approved") {
      if (track === "experimental") expApproved++; else approved++;
      if (!old || old.decision !== "approved") {
        await agent.log("xarb", `${track === "experimental" ? "🧪 EXPERIMENTEEL — " : ""}Prijsverschil gevonden (${SIDE_NL(st.a)} ${cents(plan.avgA)} + ${SIDE_NL(st.b)} ${cents(plan.avgB)} = ` +
          `${cents(plan.combinedAvg)} per paar). Kosten ${usd(plan.totalFees)}, verwacht netto ${usd(plan.net)} ` +
          `(${(plan.roi * 100).toFixed(2)}%) op ${plan.pairs} paren. Koppeling: ${track === "experimental" ? "experimenteel, ⚠ uitzonderingsregels verschillen (niet gegarandeerd)" : pair.matching_status === "approved" ? "door jou goedgekeurd" : "AI-gecontroleerd"}.`);
      }
      if (saved && saved.status !== "acted") {
        const res = await executePaper(db, s, agent, { pair, st, plan, oppId: saved.id, track, budget });
        if (res === "executed") executed++;
      }
    } else if (!old && plan.combinedBest !== null && plan.combinedBest <= rules.maxCombined + 0.02) {
      // bijna-kansen melden (alleen de eerste keer), zodat je ziet waarom BYTE afkeurt
      await agent.log("xarb", `Kans afgekeurd: ${SIDE_NL(st.a)} + ${SIDE_NL(st.b)} = ${cents(plan.combinedBest)} — ${reasons[0]}`);
    }
  }
  // actuele beste paarprijs + tijd per koppeling (voor het dashboard)
  for (const [id, bc] of bestBy) await db.from("pm_cross_markets").update({ best_combined: r4(bc), price_at: iso() }).eq("id", id);
  return `scan: ${pairs.length} koppelingen, ${strategies.length} combinaties, ${approved} goedgekeurd (strict), ${expApproved} experimenteel, ${executed} nep-uitgevoerd` +
    (!apiOk.polymarket || !apiOk.kalshi ? ` (storing: ${!apiOk.polymarket ? "Polymarket " : ""}${!apiOk.kalshi ? "Kalshi" : ""})` : "");
}

// ---------------------------------------------------------------- NEP-UITVOERING (state machine)

type Track = "strict" | "experimental";
export type ExecIn = { pair: S; st: Strategy; plan: Plan; oppId: number; track: Track; budget?: number };
const RISK_LABEL = "EXPERIMENTEEL: uitzonderingsregels (uitstel/afgelasting) verschillen — geen gegarandeerde arbitrage";

// De limieten gelden per strategie apart: experimentele groepen gebruiken nooit de ruimte van Strict (en andersom).
async function limitsBlock(db: SupabaseClient, s: S, plan: Plan, st: Strategy, track: Track, pairId: number | null): Promise<string | null> {
  if (track === "strict" && s.mode === "live") return "live handelen is nog niet ingebouwd";
  if (s.kill_switch) return "algemene noodstop staat aan";
  if (s.xa_kill_switch) return "noodstop cross-platform staat aan";
  const { data: open } = await db.from("pm_cross_execution").select("group_id, total_cost, total_fees")
    .eq("track", track).not("execution_status", "in", "(settled,failed,expired)");
  if ((open ?? []).length >= Number(s.xa_max_open_groups)) return `max ${s.xa_max_open_groups} open groepen bereikt`;
  // zoals strategie 6: max 3 aankopen per markt(paar)
  if (!st.internal) {
    const { count } = await db.from("pm_cross_execution").select("group_id", { count: "exact", head: true })
      .eq("cross_market_id", pairId ?? -1).not("execution_status", "in", "(failed,expired)");
    if ((count ?? 0) >= Number(s.xa_max_fills_per_pair ?? 3)) return `al ${count} keer gekocht in deze markt (max ${s.xa_max_fills_per_pair ?? 3})`;
  }
  const exposure = (open ?? []).reduce((a, g) => a + Number(g.total_cost ?? 0) + Number(g.total_fees ?? 0), 0);
  if (exposure + plan.totalCost + plan.totalFees > Number(s.xa_max_total_usd)) return `max totaal kapitaal ${usd(Number(s.xa_max_total_usd))} bereikt`;
  const { data: legs } = await db.from("pm_cross_trades").select("platform, stake, action").eq("status", "open").eq("track", track);
  for (const pf of ["polymarket", "kalshi"] as const) {
    const cur = (legs ?? []).filter((l) => l.platform === pf && l.action === "buy").reduce((a, l) => a + Number(l.stake), 0);
    const add = (st.a.platform === pf ? plan.costA : 0) + (st.b.platform === pf ? plan.costB : 0);
    if (cur + add > Number(s.xa_max_platform_usd)) return `max blootstelling ${pf} ${usd(Number(s.xa_max_platform_usd))} bereikt`;
  }
  // eigen testsaldo van strategie 3 (start + gerealiseerd sinds reset − geld in open posities)
  const since = s.xa_reset_at ?? "1970-01-01";
  const { data: allG } = await db.from("pm_cross_execution").select("execution_status, pnl, total_cost, total_fees").gte("created_at", since);
  let free = Number(s.xa_bankroll ?? 1000);
  for (const g of allG ?? []) {
    if (g.execution_status === "settled") free += Number(g.pnl ?? 0);
    else if (!["failed", "expired"].includes(String(g.execution_status))) free -= Number(g.total_cost ?? 0) + Number(g.total_fees ?? 0);
  }
  if (plan.totalCost + plan.totalFees > free) return `testsaldo te laag (${usd(free)} vrij)`;
  const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  const { data: today } = await db.from("pm_cross_execution").select("pnl").eq("track", track).eq("execution_status", "settled").gte("settled_at", start.toISOString());
  const loss = (today ?? []).reduce((a, g) => a + Number(g.pnl ?? 0), 0);
  if (loss <= -Number(s.xa_daily_loss_limit_usd)) return "dagelijkse verlieslimiet cross-platform bereikt";
  return null;
}

async function freshAsks(l: Leg): Promise<{ asks: Level[]; bids: Level[] }> {
  if (l.platform === "kalshi") {
    const b = await kalshiBook(l.marketId);
    return l.side === "yes" ? { asks: b.yesAsks, bids: b.yesBids } : { asks: b.noAsks, bids: b.noBids };
  }
  const b = await pmBook(l.token!);
  return { asks: b.asks, bids: b.bids };
}

export async function executePaper(db: SupabaseClient, s: S, agent: Agent, x: ExecIn): Promise<string> {
  const { st, plan } = x;
  const exp = x.track === "experimental";
  const block = await limitsBlock(db, s, plan, st, x.track, x.pair?.id ?? null);
  if (block) {
    await db.from("pm_cross_opportunities").update({ reasons: [`Goedgekeurd, maar niet uitgevoerd: ${block}`] }).eq("id", x.oppId);
    return block;
  }
  const rules = rulesOf(s);
  const replan = (aAsks: Level[], bAsks: Level[]) => planPairs({
    a: aAsks, b: bAsks, feeA: st.a.fee, feeB: st.b.fee, maxCombined: rules.maxCombined, safety: Number(s.xa_safety_margin),
    minProfitPerPair: rules.minProfitPerPair, minRoi: rules.minRoi, maxUsd: x.budget ?? Number(s.xa_max_group_usd),
    minOrderA: st.a.minOrder, minOrderB: st.b.minOrder, maxSlippage: rules.maxSlippage,
  });
  // 1) bevestigen zoals een echte bot: ±2,5 s later beide orderboeken opnieuw ophalen en opnieuw rekenen.
  //    Bestaat de kans dan niet meer (vluchtige prijs), dan niets kopen.
  await sleep(2500);
  let cA: { asks: Level[]; bids: Level[] }, cB: { asks: Level[]; bids: Level[] };
  try { [cA, cB] = await Promise.all([freshAsks(st.a), freshAsks(st.b)]); } catch { return "orderboek niet op te halen"; }
  const plan2 = replan(cA.asks, cB.asks);
  if (plan2.pairs < Math.max(1, Number(s.xa_min_pairs ?? 1))) {
    await db.from("pm_cross_opportunities").update({ reasons: ["Kans verdween bij de controle vlak voor het kopen (2e prijscontrole)"] }).eq("id", x.oppId);
    return "kans verdween bij bevestiging";
  }
  const A = st.a, B = st.b, limA = plan2.worstA, limB = plan2.worstB;
  const group = `x${x.oppId}-${Date.now().toString(36)}`;
  const log: { t: string; s: string; note?: string }[] = [];
  const step = async (status: string, patch: Record<string, unknown> = {}, note?: string) => {
    log.push({ t: iso(), s: status, ...(note ? { note } : {}) });
    await db.from("pm_cross_execution").update({ execution_status: status, log, updated_at: iso(), ...patch }).eq("group_id", group);
  };
  const { error } = await db.from("pm_cross_execution").insert({
    group_id: group, opportunity_id: x.oppId, cross_market_id: x.st.internal ? null : x.pair.id, mode: "paper", // altijd paper
    track: x.track, risk_label: exp ? RISK_LABEL : null,
    execution_status: "detected", leg_a_platform: A.platform, leg_b_platform: B.platform, planned_pairs: plan2.pairs,
    log: [{ t: iso(), s: "detected" }],
  });
  if (error) return `al een lopende groep (${error.message.slice(0, 60)})`;
  await step("validated", {}, "bevestigd met verse orderboeken"); await step("ready");
  await db.from("pm_cross_opportunities").update({ status: "acted" }).eq("id", x.oppId);

  // 2) BEIDE orders TEGELIJK versturen (IOC met vaste limiet) en vullen tegen de orderboeken zoals die op dat moment zijn
  await step("leg_a_pending", { leg_a_status: "pending", leg_b_status: "pending" }, "beide orders tegelijk verstuurd");
  const t0 = Date.now();
  const [nA, nB] = await Promise.all([freshAsks(A).catch(() => ({ asks: [] as Level[], bids: cA.bids })), freshAsks(B).catch(() => ({ asks: [] as Level[], bids: cB.bids }))]);
  const ms = Date.now() - t0;
  const fa = simulateIOC(nA.asks, plan2.pairs, limA, A.fee), fb = simulateIOC(nB.asks, plan2.pairs, limB, B.fee);
  const row = (leg: "a" | "b" | "unwind", L: Leg, f: { filled: number; avg: number; cost: number; fees: number }, lim: number | null, req: number, action: "buy" | "sell" = "buy") => ({
    group_id: group, opportunity_id: x.oppId, track: x.track, leg, platform: L.platform, market_id: L.marketId, side: L.side, action,
    entry_price: r4(f.avg), limit_price: lim, requested_shares: req, shares: f.filled, stake: r2(f.cost), fees: r4(f.fees),
    fill_status: f.filled === 0 ? "failed" : f.filled < req ? "partial" : "filled", status: action === "sell" ? "closed" : f.filled ? "open" : "closed",
  });
  await db.from("pm_cross_trades").insert([row("a", A, fa, limA, plan2.pairs), row("b", B, fb, limB, plan2.pairs)]);
  if (fa.filled === 0 && fb.filled === 0) {
    await step("failed", { leg_a_status: "failed", leg_b_status: "failed", error_message: "Beide orders niet gevuld (prijs was al weg) — niets gekocht", total_cost: 0, total_fees: 0, expected_payout: 0, pnl: 0 });
    await agent.log("xarb", "Beide orders tegelijk verstuurd, maar geen van beide gevuld: niets gekocht, geen risico.");
    return "failed";
  }

  // 3) tweede poging bij een overschot: ontbrekende kant alsnog kopen (paar incl. kosten ≤ $1,01) of terugverkopen — de goedkoopste
  let extraCost = 0, extraFees = 0, unwindProceeds = 0, unwindFees = 0, rhShares = 0, note = "";
  let holdA = fa.filled, holdB = fb.filled;
  const pairsFirst = Math.min(fa.filled, fb.filled);
  const extraA = fa.filled - pairsFirst, extraB = fb.filled - pairsFirst;
  if (extraA > 0 || extraB > 0) {
    const [own, other, fOwn, extra] = extraA > 0 ? [A, B, fa, extraA] as const : [B, A, fb, extraB] as const;
    const t2 = Date.now();
    const [bo, bt] = await Promise.all([freshAsks(own).catch(() => ({ asks: [] as Level[], bids: [] as Level[] })), freshAsks(other).catch(() => ({ asks: [] as Level[], bids: [] as Level[] }))]);
    const have = (fOwn.cost + fOwn.fees) / fOwn.filled;
    const ch = chooseRehedge(extra, have, bt.asks, other.fee, other.minOrder, bo.bids, own.fee);
    if (ch.h) {
      rhShares = Math.floor(ch.h.filled + 1e-9);
      extraCost += ch.h.cost; extraFees += ch.h.fees;
      if (other === A) holdA += ch.h.filled; else holdB += ch.h.filled;
      await db.from("pm_cross_trades").insert(row(other === A ? "a" : "b", other, ch.h, ch.lim, extra));
      note = `tweede poging (${Date.now() - t2} ms): ${rhShares} alsnog gekocht op ${other.platform === "kalshi" ? "Kalshi" : "Polymarket"} à ${cents(ch.h.avg)} (paar incl. kosten ${cents(have + (ch.h.cost + ch.h.fees) / ch.h.filled)})`;
    }
    const rest = extra - rhShares;
    if (rest > 0) {
      const u = simulateSell(bo.bids, rest, own.fee);
      if (u.sold > 0) await db.from("pm_cross_trades").insert(row("unwind", own, { filled: u.sold, avg: u.proceeds / u.sold, cost: u.proceeds, fees: u.fees }, null, rest, "sell"));
      unwindProceeds = u.proceeds; unwindFees = u.fees;
      if (own === A) holdA -= u.sold; else holdB -= u.sold;
      note += `${note ? "; " : ""}${Math.floor(u.sold)} terugverkocht voor ${usd(u.proceeds)}${ch.h ? "" : ` (goedkoper dan alsnog kopen: ${Number.isFinite(ch.hedgeLoss) ? cents(ch.hedgeLoss) + "/paar" : "niet mogelijk ≤ $1,01"})`}`;
    }
  }
  const hedged = Math.floor(Math.min(holdA, holdB) + 1e-9);
  const unhedged = Math.round(Math.abs(holdA - holdB));
  const status = unhedged > 0 ? "unhedged" : hedged === 0 ? "failed" : hedged < plan2.pairs || extraA + extraB > 0 ? "partially_filled" : "hedged";
  const totalCost = fa.cost + fb.cost + extraCost, totalFees = fa.fees + fb.fees + extraFees + unwindFees;
  const expNet = hedged + unwindProceeds - totalCost - totalFees;
  await step(status === "failed" && unwindProceeds > 0 ? "settled" : status, {
    leg_a_status: fa.filled === 0 ? "failed" : fa.filled < plan2.pairs ? "partial" : "filled",
    leg_b_status: fb.filled === 0 ? "failed" : fb.filled < plan2.pairs ? "partial" : "filled",
    hedged_pairs: hedged, unhedged_shares: unhedged, unhedged_platform: unhedged ? (holdA > holdB ? A.platform : B.platform) : null,
    total_cost: r2(totalCost), total_fees: r4(totalFees), expected_payout: r2(hedged + unwindProceeds), retry_count: rhShares ? 1 : 0,
    ...(status === "failed" && unwindProceeds > 0 ? { pnl: r2(unwindProceeds - totalCost - totalFees), settled_at: iso() } : {}),
    error_message: note ? `Beide tegelijk verstuurd (${ms} ms); ${note}` : null,
  }, `beide orders tegelijk (${ms} ms)${note ? "; " + note : ""}`);
  const msg = hedged
    ? `Nep-arbitrage: ${hedged} paren (beide orders tegelijk verstuurd), investering ${usd(totalCost + totalFees)}, verwacht netto ${usd(expNet)}${note ? ` — ${note}` : ""}.`
    : `Geen paar gelukt; overschot teruggedraaid (${usd(unwindProceeds - totalCost - totalFees)}).`;
  await agent.log(unhedged ? "error" : "trade", (exp ? "🧪 EXPERIMENTEEL (niet gegarandeerd) — " : "") + msg);
  await notify(db, !!s.telegram_enabled,
    (exp ? `🧪 <b>EXPERIMENTEEL</b> — uitzonderingsregels verschillen\n` : "") +
    `🔀 <b>Strategie 12 nep-arbitrage</b>\n${esc(short(String(x.pair.pm_question ?? ""), 90))}\n` +
    `• ${esc(SIDE_NL(A))}: ${fa.filled} @ ${cents(fa.avg)}\n• ${esc(SIDE_NL(B))}: ${fb.filled} @ ${cents(fb.avg)}\n` +
    (note ? `${esc(note)}\n` : "") + `Kosten ${usd(totalFees)} · verwacht netto <b>${usd(expNet)}</b>`);
  return "executed";
}

// ---------------------------------------------------------------- AFWIKKELING

/** Uitkomst per platform: waarde van JA in dollars (1, 0 of tussenin bij een bijzondere afwikkeling), of null als nog open. */
async function yesValue(platform: string, marketId: string): Promise<number | null> {
  if (platform === "polymarket") {
    const r = await gammaGet(`/markets/${marketId}`);
    const m = r[0] && normalizeMarket(r[0]);
    if (!m) return null;
    const res = resolvedOf(m);
    return res === "yes" ? 1 : res === "no" ? 0 : null;
  }
  const m = await kalshiMarket(marketId);
  if (!m || !["determined", "finalized", "settled"].includes(String(m.status))) return null;
  if (m.result === "yes") return 1;
  if (m.result === "no") return 0;
  const v = Number(m.settlement_value_dollars);
  return Number.isFinite(v) ? v : null;
}

export async function jobXSettle(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  // verlopen kansen en koppelingen
  await db.from("pm_cross_opportunities").update({ status: "expired" }).eq("status", "seen")
    .lt("last_seen", new Date(now() - 10 * 60_000).toISOString());
  await db.from("pm_cross_markets").update({ matching_status: "expired", updated_at: iso() })
    .in("matching_status", ["candidate", "ai_checked", "approved", "experimental"]).lt("pm_end", new Date(now() - 3600_000).toISOString());
  // ook verlopen als de Kalshi-kant al voorbij is (wedstrijd gespeeld), zodat de wachtrij niet volloopt met dode paren
  await db.from("pm_cross_markets").update({ matching_status: "expired", updated_at: iso() })
    .in("matching_status", ["candidate", "ai_checked", "approved", "experimental"]).lt("kalshi_close", new Date(now() - 3600_000).toISOString());
  await db.from("pm_cross_prices").delete().lt("observed_at", new Date(now() - 6 * 3600_000).toISOString()); // 6 uur bewaren (databasegrootte)

  const { data: groups } = await db.from("pm_cross_execution").select("*").in("execution_status", ["hedged", "partially_filled", "unhedged"]).limit(30);
  let settled = 0;
  for (const g of groups ?? []) {
    const { data: trades } = await db.from("pm_cross_trades").select("*").eq("group_id", g.group_id);
    const buys = (trades ?? []).filter((t) => t.action === "buy" && Number(t.shares) > 0);
    const values = new Map<string, number | null>();
    for (const t of buys) {
      const k = `${t.platform}|${t.market_id}`;
      if (!values.has(k)) values.set(k, await yesValue(t.platform, t.market_id).catch(() => null));
    }
    if ([...values.values()].some((v) => v === null)) continue; // nog niet alles beslist
    let payout = 0;
    for (const t of buys) {
      const v = values.get(`${t.platform}|${t.market_id}`)!;
      const p = Number(t.shares) * (t.side === "yes" ? v : 1 - v);
      payout += p;
      await db.from("pm_cross_trades").update({ payout: r2(p), pnl: r2(p - Number(t.stake) - Number(t.fees)), status: "settled", settled_at: iso() }).eq("id", t.id);
    }
    const unwind = (trades ?? []).filter((t) => t.action === "sell").reduce((a, t) => a + Number(t.stake), 0);
    const pnl = payout + unwind - Number(g.total_cost ?? 0) - Number(g.total_fees ?? 0);
    const expectedHedge = Number(g.hedged_pairs ?? 0);
    const mismatch = payout + 1e-6 < expectedHedge; // afgedekte paren moeten precies $1 per paar opleveren
    await db.from("pm_cross_execution").update({
      execution_status: "settled", pnl: r2(pnl), settled_at: iso(), updated_at: iso(), outcome_mismatch: mismatch,
      ...(mismatch ? { error_message: `Uitslagen waren NIET complementair (uitbetaling ${usd(payout)} i.p.v. ${usd(expectedHedge)}): de koppeling klopte niet` } : {}),
    }).eq("group_id", g.group_id);
    if (mismatch && g.cross_market_id) {
      await db.from("pm_cross_markets").update({ matching_status: "rejected", reject_category: g.track === "experimental" ? "different_rules" : "not_equivalent",
        matching_reason: `Uitslagen bleken niet complementair${g.track === "experimental" ? " (experimentele koppeling: de uitzonderingsregels maakten het verschil)" : ""}`, updated_at: iso() }).eq("id", g.cross_market_id);
    }
    settled++;
    const xp = g.track === "experimental" ? "🧪 EXPERIMENTEEL — " : "";
    await agent.log(mismatch ? "error" : "trade", `${xp}Arbitragegroep afgewikkeld: uitbetaling ${usd(payout)}, resultaat ${pnl >= 0 ? "+" : "−"}${usd(Math.abs(pnl))}` +
      (mismatch ? " — LET OP: uitslagen kwamen niet overeen, koppeling afgekeurd." : "."));
    await notify(db, !!s.telegram_enabled, `${xp}${pnl >= 0 ? "✅" : "❌"} <b>Cross-platform arbitrage afgewikkeld</b>\nResultaat: <b>${pnl >= 0 ? "+" : "−"}${usd(Math.abs(pnl))}</b>` +
      (mismatch ? "\n⚠️ Uitslagen kwamen niet overeen: koppeling afgekeurd." : ""));
  }
  return `afwikkeling: ${settled} van ${(groups ?? []).length} open groepen afgewikkeld`;
}

// ---------------------------------------------------------------- DAGOVERZICHT (Telegram)

export async function jobXDaily(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const since = new Date(now() - 86400_000).toISOString();
  const [{ data: st }, { data: pairs }, { data: opps }, { data: groups }, { data: settled }, { data: api }, { data: ai }, { data: tracks }] = await Promise.all([
    db.from("pm_cross_stats").select("*").single(),
    db.from("pm_cross_markets").select("matching_status").gte("checked_at", since),
    db.from("pm_cross_opportunities").select("decision").eq("track", "strict").gte("last_seen", since),
    db.from("pm_cross_execution").select("execution_status, total_cost, total_fees, expected_payout").eq("track", "strict").gte("created_at", since),
    db.from("pm_cross_execution").select("pnl").eq("track", "strict").eq("execution_status", "settled").gte("settled_at", since),
    db.from("pm_api_status").select("platform, ok"),
    db.from("pm_ai_usage").select("cost_usd").in("purpose", ["match", "match_screen"]).gte("created_at", since),
    db.from("pm_cross_track_stats").select("*"),
  ]);
  const ex = (tracks ?? []).find((t) => t.track === "experimental");
  const sg = (v: number) => `${v >= 0 ? "+" : "−"}$${Math.abs(v).toFixed(2)}`;
  const exLine = ex ? `\n\n🧪 <b>Experimental</b> (alleen paper, niet gegarandeerd): ${ex.pairs} koppelingen · ${ex.approved} extra kansen · ` +
    `${ex.groups} groepen · gerealiseerd ${sg(Number(ex.net_realized))}` +
    (Number(ex.invested_settled) > 0 ? ` (ROI ${(Number(ex.net_realized) / Number(ex.invested_settled) * 100).toFixed(1)}%)` : "") +
    (ex.mismatches ? ` · ⚠️ ${ex.mismatches}× verschillend afgewikkeld` : "") : "";
  const cnt = (arr: { [k: string]: unknown }[] | null, key: string, val: string) => (arr ?? []).filter((x) => x[key] === val).length;
  const pnl24 = (settled ?? []).reduce((a, g) => a + Number(g.pnl ?? 0), 0);
  const problems = (groups ?? []).filter((g) => ["failed", "partially_filled", "unhedged"].includes(String(g.execution_status))).length;
  const aiCost = (ai ?? []).reduce((a, u) => a + Number(u.cost_usd), 0);
  const apiLine = (api ?? []).map((a) => `${a.platform === "polymarket" ? "Polymarket" : "Kalshi"} ${a.ok ? "✅" : "❌"}`).join(" · ") || "onbekend";
  const html =
    `📊 <b>BYTE dagoverzicht · Polymarket ↔ Kalshi</b> (24 uur, nep-geld · Strict)\n\n` +
    `🔎 Kalshi-markten bekeken: <b>${st?.kalshi_markets ?? 0}</b>\n` +
    `🔗 Koppelingen gecontroleerd: ${(pairs ?? []).length} (${cnt(pairs, "matching_status", "ai_checked") + cnt(pairs, "matching_status", "approved")} goed, ${cnt(pairs, "matching_status", "rejected")} afgekeurd)\n` +
    `📈 Kansen bekeken: ${(opps ?? []).length} · goedgekeurd: <b>${cnt(opps, "decision", "approved")}</b>\n` +
    `🔀 Nep-arbitrages geopend: <b>${(groups ?? []).length}</b>${problems ? ` (⚠️ ${problems} met uitvoeringsprobleem)` : ""}\n` +
    `✅ Afgewikkeld: ${(settled ?? []).length} · resultaat <b>${pnl24 >= 0 ? "+" : "−"}$${Math.abs(pnl24).toFixed(2)}</b>\n\n` +
    `💰 Totaal gerealiseerd: <b>${Number(st?.net_realized ?? 0) >= 0 ? "+" : "−"}$${Math.abs(Number(st?.net_realized ?? 0)).toFixed(2)}</b> · ` +
    `open groepen: ${st?.open_groups ?? 0}\n` +
    `🌐 API's: ${apiLine}\n🤖 AI-kosten koppelcontroles: $${aiCost.toFixed(2)}` + exLine;
  const sent = await notify(db, !!s.telegram_enabled, html);
  await agent.log("xarb", `Dagoverzicht: ${(groups ?? []).length} nep-arbitrages, ${cnt(opps, "decision", "approved")} goedgekeurde kansen, resultaat ${pnl24 >= 0 ? "+" : "−"}$${Math.abs(pnl24).toFixed(2)}`);
  return sent ? "dagoverzicht verstuurd" : `dagoverzicht niet verstuurd: ${lastNotifyError}`;
}
