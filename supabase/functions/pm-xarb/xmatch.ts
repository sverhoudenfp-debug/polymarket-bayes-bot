// Markten koppelen tussen Polymarket en Kalshi — pijplijn in vier stappen, van goedkoop naar duur:
//
//   0. VOORSELECTIE (geen AI, duizenden markten): database-zoekindex + marktsoort + datum + woorden + bedragen.
//   1. POORT (geen AI): volledige Kalshi-regels ophalen; ploegen/steden/bedragen moeten erin voorkomen.
//   2. SNELLE AI-CHECK (Haiku, ± $0,0005): is het überhaupt dezelfde gebeurtenis?
//   3. CONTRACTCONTROLE (Sonnet, ± $0,01): meetmoment, bron, deadline, uitkomst, uitzonderingen.
//
// Elke stap bewaart zijn resultaat (kolom `stage`), dus niets wordt dubbel betaald en een volle AI-dagpot
// betekent alleen dat de wachtrij later verder gaat. Afwijzingen krijgen een vaste categorie (`reject_category`).
// De AI stelt alleen voor: 'ai_checked' is nooit 'gegarandeerd'; alleen de eigenaar kan 'approved' geven.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { askJson, Budget, hasKey } from "./ai.ts";
import type { Agent } from "./agent.ts";
import { short } from "./agent.ts";
import { gammaGet, normalizeMarket, NormMarket, parseArr } from "./polymarket.ts";
import { kalshiMarket, kalshiMarketsByTicker, kalshiSeries, seriesOf } from "./kalshi.ts";
import {
  dayDiff, kalshiEventDate, kalshiMatchTeams, tokenShare, kalshiSport, pmMatchTeams, pmSport, kalshiType, mentions, MType, numbersOf, pmEventDate, pmTeams, pmType, sameNum, tokensOf,
} from "./text.ts";

type S = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const iso = () => new Date().toISOString();

export const CATS = [
  "different_event", "different_type", "different_threshold", "different_deadline", "different_timezone", "different_source",
  "different_measurement", "different_rules", "no_complementary", "insufficient_info", "low_confidence", "not_equivalent",
] as const;
type Cat = typeof CATS[number];
const SPORTS: MType[] = ["winner", "spread", "total", "score", "draw", "half", "advance", "props"];
// Strategie 3 handelt GEEN sport/esports (keuze eigenaar 30 nov): bij wedstrijden bestaat o.a. een gelijkspel,
// en de regels bij uitstel/afgelasting verschillen per platform.
export const SPORT_TYPES: MType[] = [...SPORTS, "tournament"];
/** Series met categorie Sports, Esports of Crypto op Kalshi — strategie 5 handelt die nooit. */
async function sportSeries(db: SupabaseClient): Promise<Set<string>> {
  const { data } = await db.from("pm_kalshi_series").select("ticker, category").or("category.ilike.%sport%,category.ilike.%esport%,category.ilike.%crypto%");
  return new Set((data ?? []).map((x) => String(x.ticker)));
}
// Strategie 5 (keuze eigenaar 1 dec): geen sport (ook geen F1, golf, tennis, kampioenschappen …) en geen crypto.
const SPORT_RX = /\b(f1|formula ?(1|one)|grand prix|nascar|indycar|motogp|golf|pga|lpga|ryder cup|olympic|olympics|ufc|mma|boxing|heisman|mvp|ballon d'?or|world cup|super bowl|stanley cup|world series|nba finals|wimbledon|us open|french open|australian open|roland garros|tour de france|cycling|rugby|darts|snooker|horse racing|kentucky derby|playoffs?|championship|premiership|grand slam|qualif(y|ies|ication)|relegat\w*|transfer window|head coach|quarterback|touchdowns?|goals? scored|home runs?|points? per game)\b/i;
const CRYPTO_RX = /\b(bitcoin|btc|ethereum|solana|xrp|ripple|dogecoin|crypto\w*|stablecoins?|memecoins?|altcoins?|hyperliquid|binance|coinbase|cardano|litecoin|chainlink|polkadot|avalanche|shiba|pepe|zcash|megaeth|fdv|airdrop|microstrategy|satoshi|blockchain|defi|nft)\b/i;
export const isSportText = (t: string) => pmSport(t) !== null || SPORT_RX.test(t);
export const isCryptoText = (t: string) => CRYPTO_RX.test(t);
export const isBlockedText = (t: string) => isSportText(t) || isCryptoText(t);
// soorten zonder drempelbedrag: getallen in de vraag zijn dan meestal deel van een naam (Como 1907, 100 Thieves)
const NO_THRESHOLD: MType[] = ["winner", "tournament", "advance", "draw", "half", "score"];
// soorten waarbij het exacte meetmoment telt (prijs om 17:00, temperatuur op dag X, cijfer van maand Y)
const TIMED: MType[] = ["crypto_above", "crypto_range", "crypto_updown", "weather", "econ"];

// ---------------------------------------------------------------- statistieken (dashboard)

type Counts = Record<string, number>;
async function saveStats(db: SupabaseClient, last: Counts) {
  const { data } = await db.from("pm_xa_discovery").select("total").eq("id", 1).maybeSingle();
  const total: Counts = { ...(data?.total ?? {}) };
  for (const [k, v] of Object.entries(last)) if (!k.startsWith("now_")) total[k] = (total[k] ?? 0) + v;
  await db.from("pm_xa_discovery").upsert({ id: 1, last: { ...last, at: iso() }, total, updated_at: iso() });
}

// ---------------------------------------------------------------- 0. VOORSELECTIE

/**
 * Polymarket-markten: altijd de top 100 op volume + een roulerend venster door de HELE lijst die binnen de looptijd sluit.
 * Doorlopen op einddatum (oplopend) met een "vanaf"-tijd i.p.v. een paginanummer: Gamma staat maar 2000 als paginanummer
 * toe, waardoor vroeger alles na de eerste ±2100 markten nooit werd bekeken. Nu wordt elke markt aan de beurt.
 */
async function pmUniverse(db: SupabaseClient, days: number, window: number) {
  const now = Date.now();
  const lo = new Date(now + 3600_000).toISOString(), hi = new Date(now + days * 86400_000).toISOString();
  const { data: cur } = await db.from("pm_private").select("value").eq("key", "pm_cursor").maybeSingle();
  let c: { min: string; off: number } = { min: lo, off: 0 };
  try { const x = JSON.parse(String(cur?.value ?? "")); if (x?.min) c = { min: String(x.min), off: Number(x.off) || 0 }; } catch { /* begin bij het begin */ }
  if (Date.parse(c.min) < Date.parse(lo) || Date.parse(c.min) > Date.parse(hi)) c = { min: lo, off: 0 };
  const out = new Map<string, NormMarket>();
  const add = (raw: Record<string, unknown>[]) => {
    for (const m of raw.map(normalizeMarket)) if (m && !m.closed && m.yes_token_id && m.end_date) out.set(m.id, m);
  };
  add(await gammaGet(`/markets?active=true&closed=false&order=volume24hr&ascending=false&end_date_min=${lo}&end_date_max=${hi}&limit=100&offset=0`));
  let wrapped = false;
  for (let got = 0; got < window; got += 100) {
    const raw = await gammaGet(`/markets?active=true&closed=false&order=endDate&ascending=true&end_date_min=${encodeURIComponent(c.min)}&end_date_max=${hi}&limit=100&offset=${c.off}`);
    add(raw);
    if (raw.length < 100) { c = { min: lo, off: 0 }; wrapped = true; break; }
    const lastEnd = String((raw[raw.length - 1] as { endDate?: string }).endDate ?? "");
    // volgende keer verder vanaf de laatste einddatum; staan er 100+ markten op precies dezelfde tijd, dan doorbladeren
    c = lastEnd && Date.parse(lastEnd) > Date.parse(c.min) ? { min: new Date(Date.parse(lastEnd)).toISOString(), off: 0 } : { min: c.min, off: c.off + 100 };
    if (c.off >= 2000) c = { min: new Date(Date.parse(c.min) + 1000).toISOString(), off: 0 };
  }
  await db.from("pm_private").upsert({ key: "pm_cursor", value: JSON.stringify(c) });
  const offset = Math.round((Date.parse(c.min) - now) / 60_000); // voortgang: minuten vooruit in de lijst
  return { markets: [...out.values()], offset, wrapped };
}

export async function findCandidates(db: SupabaseClient, s: S, agent: Agent, st: Counts): Promise<string> {
  // strategie 5: alleen markten die binnen xa_max_hours_to_close (standaard 48 uur) sluiten
  const days = Number(s.xa_max_hours_to_close ?? 48) / 24;
  const { markets: pm, offset, wrapped } = await pmUniverse(db, days, Number(s.xa_pm_window ?? 300));
  const { count } = await db.from("pm_kalshi_markets").select("ticker", { count: "exact", head: true });
  st.now_pm_offset = offset; st.pm_scanned = pm.length; st.now_kalshi_total = count ?? 0;
  if (wrapped) st.pm_full_passes = 1;
  if (!pm.length || !count) return `voorselectie: ${pm.length} Polymarket, ${count ?? 0} Kalshi (te weinig data)`;
  await agent.step(`Voorselectie: ${pm.length} Polymarket-markten tegen ${count} Kalshi-markten`);

  const items = pm.map((m) => {
    const teams = pmTeams(m.question, m.outcome_yes, m.outcome_no);
    const pt = tokensOf(`${m.question} ${teams.join(" ")}`);
    return { m, pt, pn: numbersOf(m.question), type: pmType(m.question), date: pmEventDate(m.question, m.end_date), teams };
  }).filter((x) => x.pt.length >= 1 && x.type !== "crypto_updown15" && !SPORT_TYPES.includes(x.type) && !x.type.startsWith("crypto") && !isBlockedText(x.m.question));
  const sportSer = await sportSeries(db);
  const byId = new Map(items.map((x) => [x.m.id, x]));

  let combos = 0, typeRej = 0, dateRej = 0, wordRej = 0, numRej = 0;
  const best = new Map<string, { ticker: string; score: number; title: string; end: string }[]>();
  // Kleine stukjes: één brede zoekvraag mag niet de hele ronde laten mislukken (database-tijdslimiet).
  let idxFail = 0;
  const hits: unknown[] = [];
  const t0 = Date.now();
  for (let i = 0; i < items.length; i += 20) {
    if (Date.now() - t0 > 25_000) { idxFail += items.length - i; break; }
    const chunk = items.slice(i, i + 20).map((x) => ({ id: x.m.id, q: x.pt.join(" | "), end: x.m.end_date }));
    let { data, error } = await db.rpc("pm_kalshi_match", { items: chunk, max_hours: 96, per: 30 });
    if (error) {
      // nog één keer per markt proberen; markten die dan nog te traag zijn worden deze ronde overgeslagen
      data = [];
      for (const one of chunk) {
        if (Date.now() - t0 > 25_000) { idxFail++; continue; }
        const r1 = await db.rpc("pm_kalshi_match", { items: [one], max_hours: 96, per: 30 });
        if (r1.error) idxFail++; else (data as unknown[]).push(...(r1.data ?? []));
      }
    }
    hits.push(...(data ?? []));
  }
  if (idxFail && !hits.length) throw new Error(`zoekindex: ${idxFail} zoekvragen te traag`);
  {
    for (const r of hits as { pm_id: string; ticker: string; title: string | null; yes_sub_title: string | null; search_text: string | null; end_ts: string }[]) {
      combos++;
      const x = byId.get(r.pm_id);
      if (!x) continue;
      const kTitle = `${r.title ?? ""} ${r.yes_sub_title ?? ""}`;
      const kt = kalshiType(r.ticker, r.title ?? "", r.yes_sub_title ?? "");
      // geen sport aan de Kalshi-kant
      if (SPORT_TYPES.includes(kt) || kt.startsWith("crypto") || sportSer.has(seriesOf(r.ticker) ?? "") || /GAME-|MATCH-|SPREAD-|TOTAL-|^KX(BTC|ETH|XRP|DOGE|ZEC)/.test(r.ticker) || isBlockedText(`${r.title ?? ""} ${r.yes_sub_title ?? ""}`)) { typeRej++; continue; }
      // 1. zelfde soort markt (wie wint ≠ exacte score ≠ handicap …)
      if (kt === "crypto_updown15" || (x.type !== "other" && kt !== "other" && x.type !== kt)) { typeRej++; continue; }
      // 2. zelfde dag (datum uit de vraag en uit de Kalshi-ticker, 1 dag speling voor tijdzones)
      const kd = kalshiEventDate(r.ticker);
      if (x.date && kd && dayDiff(x.date, kd) > 1) { dateRej++; continue; }
      // 3. woorden: Kalshi-titels zijn kort ("Barcelona wins"), dus vooral: komen de Kalshi-woorden in de vraag voor?
      const kw = (r.search_text ?? "").split(" ").filter(Boolean);
      const shared = x.pt.filter((t) => kw.includes(t));
      const covK = kw.length ? shared.length / kw.length : 0, covP = shared.length / x.pt.length;
      const sameType = x.type !== "other" && x.type === kt;
      if (!shared.length || (covK < 0.6 && shared.length < 2) || (!sameType && shared.length < 2)) { wordRej++; continue; }
      if ((SPORTS.includes(x.type) || x.type === "tournament") && x.teams.length && !x.teams.some((t) => mentions(kTitle, t))) { wordRej++; continue; }
      // 4. drempelbedragen moeten gelijk zijn als beide er een noemen
      const kn = numbersOf(kTitle);
      if (!NO_THRESHOLD.includes(x.type) && x.pn.length && kn.length && !x.pn.some((a) => kn.some((b) => sameNum(a, b)))) { numRej++; continue; }
      const score = 0.55 * covK + 0.25 * covP + (sameType ? 0.15 : 0) + (x.date && kd ? 0.05 : 0);
      if (score < 0.5) { wordRej++; continue; }
      const l = best.get(r.pm_id) ?? [];
      l.push({ ticker: r.ticker, score, title: `${r.title ?? ""}${r.yes_sub_title ? ` — ${r.yes_sub_title}` : ""}`, end: r.end_ts });
      best.set(r.pm_id, l);
    }
  }
  const rows: Record<string, unknown>[] = [];
  for (const [id, list] of best) {
    const x = byId.get(id)!;
    for (const c of list.sort((a, b) => b.score - a.score).slice(0, 2)) {
      rows.push({
        polymarket_market_id: id, kalshi_market_id: c.ticker, matching_score: Math.round(c.score * 1000) / 1000,
        pm_question: x.m.question, kalshi_title: c.title.slice(0, 300), pm_end: x.m.end_date, kalshi_close: c.end,
        market_type: x.type,
      });
    }
  }
  let added = 0;
  for (let i = 0; i < rows.length; i += 300) {
    const { data } = await db.from("pm_cross_markets")
      .upsert(rows.slice(i, i + 300), { onConflict: "polymarket_market_id,kalshi_market_id", ignoreDuplicates: true }).select("id");
    added += data?.length ?? 0;
  }
  Object.assign(st, { combos, pre_type: typeRej, pre_date: dateRej, pre_words: wordRej, pre_number: numRej, candidates_new: added });
  if (added) await agent.log("xarb", `Voorselectie: ${combos} combinaties bekeken, ${added} nieuwe kandidaten (afgevallen: ${typeRej} andere marktsoort, ${dateRej} andere dag, ${wordRej + numRej} andere woorden/bedragen)`);
  return `voorselectie: ${pm.length} PM × ${count} Kalshi, ${combos} combinaties → ${added} nieuwe kandidaten${idxFail ? ` (${idxFail} markten overgeslagen: zoekvraag te traag)` : ""}`;
}

// ---------------------------------------------------------------- hulpjes voor de wachtrij

async function reject(db: SupabaseClient, id: number, cat: Cat, reason: string, extra: Record<string, unknown> = {}) {
  await db.from("pm_cross_markets").update({
    matching_status: "rejected", reject_category: cat, matching_reason: reason.slice(0, 900),
    checked_at: iso(), updated_at: iso(), ...extra,
  }).eq("id", id);
}

async function matchSpentToday(db: SupabaseClient) {
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const { data } = await db.from("pm_ai_usage").select("cost_usd").in("purpose", ["match", "match_screen"]).gte("created_at", today.toISOString());
  return (data ?? []).reduce((a, u) => a + Number(u.cost_usd), 0);
}

const queue = (db: SupabaseClient, stage: string | null, limit: number) => {
  const q = db.from("pm_cross_markets").select("*").eq("matching_status", "candidate").gt("pm_end", iso());
  // AI-stappen: eerst de paren waar het prijsverschil nu het grootst is (laagste gecombineerde prijs),
  // zodat het beperkte AI-budget naar de kandidaten gaat die het dichtst bij een echte kans zitten.
  // Dit verandert niets aan de regels: elk paar moet nog steeds volledig gevalideerd worden.
  const base = stage === null ? q.is("stage", null) : q.eq("stage", stage);
  return (stage === null ? base : base.order("queue_prio", { ascending: true, nullsFirst: false }))
    .order("matching_score", { ascending: false }).order("pm_end", { ascending: true }).limit(limit);
};

// ---------------------------------------------------------------- 0. PRIJS-PRIORITEIT (geen AI)

/** Haalt voor wachtende paren de beste prijzen op en bewaart de laagste gecombineerde prijs (alleen voor de volgorde). */
async function pricePass(db: SupabaseClient, st: Counts, deadline: () => number) {
  const { data: rows } = await db.from("pm_cross_markets").select("id, polymarket_market_id, kalshi_market_id, relation")
    .eq("matching_status", "candidate").in("stage", ["gated", "screened"]).gt("pm_end", iso())
    .order("price_at", { ascending: true, nullsFirst: true }).limit(120);
  if (!rows?.length) return;
  const pm = new Map<string, { ya: number; na: number; closed: boolean }>();
  const ids = [...new Set(rows.map((r) => String(r.polymarket_market_id)))];
  for (let i = 0; i < ids.length && deadline() > 20_000; i += 20) {
    try {
      for (const m of await gammaGet(`/markets?${ids.slice(i, i + 20).map((id) => `id=${id}`).join("&")}`) as Record<string, any>[]) { // eslint-disable-line @typescript-eslint/no-explicit-any
        const ask = Number(m.bestAsk), bid = Number(m.bestBid);
        pm.set(String(m.id), { ya: ask > 0 ? ask : NaN, na: bid > 0 ? 1 - bid : NaN, closed: !!m.closed || m.active === false });
      }
    } catch { /* volgende ronde */ }
  }
  const km = new Map<string, { ya: number; na: number; open: boolean; exp: number }>();
  const tks = [...new Set(rows.map((r) => String(r.kalshi_market_id)))];
  for (let i = 0; i < tks.length && deadline() > 20_000; i += 40) {
    try {
      for (const m of await kalshiMarketsByTicker(tks.slice(i, i + 40))) {
        km.set(String(m.ticker), { ya: Number(m.yes_ask_dollars), na: Number(m.no_ask_dollars), open: ["active", "open"].includes(String(m.status)),
          exp: Date.parse(m.expected_expiration_time ?? m.close_time ?? "") });
      }
    } catch { /* volgende ronde */ }
  }
  let n = 0, expired = 0;
  for (const r of rows) {
    const p = pm.get(String(r.polymarket_market_id)), k = km.get(String(r.kalshi_market_id));
    if (!p || !k) continue;
    if (p.closed || !k.open || (Number.isFinite(k.exp) && k.exp < Date.now())) {
      expired++;
      await db.from("pm_cross_markets").update({ matching_status: "expired", updated_at: iso() }).eq("id", r.id);
      continue;
    }
    const combos = r.relation === "opposite" ? [p.ya + k.ya, p.na + k.na] : [p.ya + k.na, p.na + k.ya];
    const best = Math.min(...combos.filter(Number.isFinite));
    // Prioriteit: een echte kans ligt realistisch tussen ±80¢ en $1. Extreem lage combinaties (< 60¢) betekenen
    // vrijwel altijd dat de twee markten NIET over dezelfde uitkomst gaan; die komen achteraan in de rij.
    const bc = Number.isFinite(best) ? Math.round(best * 1e4) / 1e4 : null;
    const prio = bc === null ? 9 : bc < 0.6 ? 2 + bc : bc;
    await db.from("pm_cross_markets").update({ best_combined: bc, queue_prio: prio, price_at: iso() }).eq("id", r.id);
    n++;
  }
  Object.assign(st, { price_checked: n, price_expired: expired });
}

// ---------------------------------------------------------------- 1. POORT (geen AI)

async function gate(db: SupabaseClient, agent: Agent, limit: number, st: Counts, deadline: () => number) {
  const { data: cands } = await queue(db, null, limit);
  if (!cands?.length) return;
  await agent.step(`Poort: ${cands.length} kandidaten nalopen met de volledige Kalshi-regels`);
  let ok = 0, rej = 0;
  let pmi = new Map<string, PmInfo>();
  try { pmi = await pmInfo([...new Set(cands.map((c) => String(c.polymarket_market_id)))]); } catch { /* sportcheck dan overslaan */ }
  for (let i = 0; i < cands.length && deadline() > 12_000; i += 8) {
    const batch = cands.slice(i, i + 8);
    const ks = await Promise.all(batch.map((c) => kalshiMarket(c.kalshi_market_id).catch(() => null)));
    for (let j = 0; j < batch.length; j++) {
      const c = batch[j], k = ks[j];
      if (!k || !["active", "open", "initialized"].includes(String(k.status))) {
        await db.from("pm_cross_markets").update({ matching_status: "expired", updated_at: iso() }).eq("id", c.id); continue;
      }
      const kText = `${k.title ?? ""} ${k.yes_sub_title ?? ""} ${k.rules_primary ?? ""}`;
      const type = (c.market_type ?? pmType(c.pm_question)) as MType;
      const teams = pmTeams(c.pm_question ?? "");
      const pn = numbersOf(c.pm_question ?? ""), kn = numbersOf(kText);
      const end = Date.parse(k.expected_expiration_time ?? k.close_time ?? "");
      let why: [Cat, string] | null = null;
      if (SPORT_TYPES.includes(type) || kalshiSport(`${k.rules_primary ?? ""} ${k.rules_secondary ?? ""}`) !== null || isSportText(`${c.pm_question ?? ""} ${k.title ?? ""}`)) {
        why = ["different_type", "Sport: strategie 5 handelt geen sport"];
      } else if (type.startsWith("crypto") || isCryptoText(`${c.pm_question ?? ""} ${k.title ?? ""}`)) {
        why = ["different_type", "Crypto: strategie 5 handelt geen crypto"];
      }
      const kt = kalshiType(String(k.ticker ?? c.kalshi_market_id), String(k.title ?? ""), String(k.yes_sub_title ?? ""));
      const kd = kalshiEventDate(String(k.ticker ?? c.kalshi_market_id)), pd = pmEventDate(c.pm_question ?? "", c.pm_end);
      if (kt === "crypto_updown15" || (type !== "other" && kt !== "other" && type !== kt)) {
        why = ["different_type", `Andere soort markt (Polymarket: ${type}, Kalshi: ${kt})`];
      } else if (pd && kd && dayDiff(pd, kd) > 1) {
        why = ["different_deadline", `Andere dag (Polymarket ${pd}, Kalshi ${kd})`];
      } else if (SPORTS.includes(type) && teams.length >= 2) {
        const missing = teams.filter((t) => !mentions(kText, t));
        if (missing.length) why = ["different_event", `Kalshi-markt gaat over een ander duel (${missing.join(", ")} komt niet voor in de regels)`];
      } else if (teams.length === 1 && !mentions(kText, teams[0])) {
        why = ["different_event", `${teams[0]} komt niet voor in de Kalshi-regels`];
      }
      // andere sport (bijv. Mumbai City FC voetbal ↔ Mumbai cricket)
      if (!why) {
        const pinfo = pmi.get(String(c.polymarket_market_id));
        const ps = pmSport(`${c.pm_question ?? ""} ${pinfo?.description.slice(0, 400) ?? ""}`), ks = kalshiSport(`${k.rules_primary ?? ""} ${k.rules_secondary ?? ""}`);
        if (ps && ks && ps !== ks) why = ["different_event", `Andere sport (Polymarket: ${ps}, Kalshi: ${ks})`];
      }
      // dezelfde wedstrijd: BEIDE ploegen uit de Polymarket-beschrijving moeten in de Kalshi-regels staan
      // (anders koppelt "Espanyol de Barcelona wint" aan "Barcelona wint", of "Técnico Universitario" aan "Universitario")
      // Kalshi gebruikt soms stadsnamen (AZ = "Alkmaar", Thunder = "Oklahoma City"): daarom geen harde afwijzing,
      // maar een notitie voor de snelle AI-check, die zulke aliassen wel kent.
      let gateNote: string | null = null;
      if (!why && type !== "props" && (SPORTS.includes(type) || type === "other")) {
        const mt = pmMatchTeams(pmi.get(String(c.polymarket_market_id))?.description ?? "");
        const missing = mt.filter((t) => !mentions(kText, t));
        if (mt.length === 2 && missing.length) gateNote = `Let op: ${missing.join(", ")} staat niet letterlijk in de Kalshi-regels (alias of andere wedstrijd?)`;
      }
      // keuzemarkten (Kalshi "Best AI … — Claude", "Top Netflix movie — Steps"): de JA-keuze moet in de Polymarket-vraag staan
      if (!why && ["other", "tournament", "politics"].includes(type)) {
        const ys = String(k.yes_sub_title ?? "");
        const entity = (ys.match(/\b[A-Z][A-Za-z0-9'.-]{2,}/g) ?? []).filter((w) => !/^(Yes|No|Will|The|Above|Below|Before|After|Cut|Hike|Hold|Other|Team|Over|Under|Season|Series|Part|Limited)$/i.test(w));
        if (entity.length && !entity.some((w) => mentions(`${c.pm_question ?? ""}`, w))) {
          why = ["different_event", `Kalshi JA = "${ys}", dat staat niet in de Polymarket-vraag`];
        }
      }
      // winnaarsmarkt: de Polymarket-ploeg moet de JA-ploeg van Kalshi zijn, niet de tegenstander (derby's!)
      if (!why && type === "winner" && teams.length === 1) {
        const yesTeam = String(k.yes_sub_title ?? "");
        const opp = kalshiMatchTeams(String(k.rules_primary ?? "")).find((t) => tokenShare(yesTeam, t) < 1);
        if (yesTeam && !mentions(teams[0], yesTeam)) why = ["no_complementary", `Kalshi JA = ${yesTeam}, Polymarket = ${teams[0]}`];
        else if (opp && tokenShare(teams[0], opp) > 0 && tokenShare(teams[0], opp) >= tokenShare(teams[0], yesTeam)) {
          why = ["no_complementary", `Polymarket-ploeg lijkt de tegenstander (${opp}) i.p.v. ${yesTeam}`];
        }
      }
      // over/onder-lijn: Polymarket "O/U 17.5" ⇔ Kalshi "18+" (N+ betekent ≥ N, dus lijn N − 0,5)
      if (!why && (type === "props" || type === "total")) {
        const pl = (c.pm_question ?? "").match(/O\/U\s*(\d+(?:\.\d+)?)/i)?.[1];
        const kp = `${k.title ?? ""} ${k.yes_sub_title ?? ""}`.match(/(\d+(?:\.\d+)?)\+/)?.[1];
        const ko = `${k.title ?? ""} ${k.yes_sub_title ?? ""}`.match(/\bover\s*(\d+(?:\.\d+)?)/i)?.[1];
        const kLine = kp ? Number(kp) - 0.5 : ko ? Number(ko) : null;
        if (pl && kLine !== null && Math.abs(Number(pl) - kLine) > 1e-9) why = ["different_threshold", `Andere lijn (Polymarket O/U ${pl}; Kalshi ${kp ? `${kp}+` : `over ${ko}`})`];
      }
      // tijdgebonden markten: zelfde dag én (bijna) hetzelfde meetmoment
      if (!why && TIMED.includes(type) && pd && kd && pd !== kd) {
        why = ["different_measurement", `Ander meetmoment (Polymarket ${pd}, Kalshi ${kd})`];
      }
      if (!why && type.startsWith("crypto") && Number.isFinite(end) && Math.abs(end - Date.parse(c.pm_end)) > 3 * 3600_000) {
        why = ["different_measurement", `Meetmoment verschilt ${Math.round(Math.abs(end - Date.parse(c.pm_end)) / 3600_000)} uur`];
      }
      // bandbreedte (tussen $60 en $70) moet aan beide kanten exact gelijk zijn
      if (!why && type === "crypto_range") {
        const kTitleNums = numbersOf(`${k.title ?? ""} ${k.yes_sub_title ?? ""}`);
        const unmatched = pn.filter((a) => !kTitleNums.some((b) => sameNum(a, b) || Math.abs(a - b) <= 0.0002));
        if (unmatched.length) why = ["different_threshold", `Andere bandbreedte (Polymarket ${pn.join("–")}; Kalshi ${kTitleNums.join("–")})`];
      }
      if (!why && type === "weather") {
        const city = (c.pm_question ?? "").match(/ in ([A-Z][\w .'-]+?) (be|on|reach|exceed)\b/)?.[1];
        if (city && !mentions(kText, city)) why = ["different_event", `Andere stad (${city} komt niet voor in de Kalshi-regels)`];
      }
      if (!why && !NO_THRESHOLD.includes(type) && pn.length && kn.length && !pn.some((a) => kn.some((b) => sameNum(a, b)))) {
        why = ["different_threshold", `Ander drempelbedrag (Polymarket ${pn.join(", ")}; Kalshi ${kn.slice(0, 4).join(", ")})`];
      }
      if (!why && Number.isFinite(end) && Math.abs(end - Date.parse(c.pm_end)) > 7 * 86400_000) {
        why = ["different_deadline", "Einddatums liggen meer dan een week uit elkaar"];
      }
      if (why) { rej++; await reject(db, c.id, why[0], why[1], { stage: "gate" }); continue; }
      ok++;
      await db.from("pm_cross_markets").update({
        stage: "gated", updated_at: iso(), kalshi_close: k.expected_expiration_time ?? k.close_time ?? c.kalshi_close,
        contract_validation: {
          ...(gateNote ? { gate_note: gateNote } : {}),
          kalshi: {
            title: k.title, yes_sub_title: k.yes_sub_title, no_sub_title: k.no_sub_title,
            rules_primary: String(k.rules_primary ?? "").slice(0, 2500), rules_secondary: String(k.rules_secondary ?? "").slice(0, 1500),
            close_time: k.close_time, expected_expiration_time: k.expected_expiration_time, event_ticker: k.event_ticker,
          },
        },
      }).eq("id", c.id);
    }
  }
  Object.assign(st, { gate_ok: ok, gate_rej: rej });
  if (ok + rej) await agent.log("xarb", `Poort (zonder AI): ${ok} door, ${rej} afgewezen (ander duel/stad/bedrag/datum)`);
}

// ---------------------------------------------------------------- 2. SNELLE AI-CHECK (Haiku)

type PmInfo = { question: string; outcomes: string[]; endDate: string; description: string; resolutionSource: string };
async function pmInfo(ids: string[]): Promise<Map<string, PmInfo>> {
  const out = new Map<string, PmInfo>();
  for (let i = 0; i < ids.length; i += 20) {
    const raw = await gammaGet(`/markets?${ids.slice(i, i + 20).map((id) => `id=${id}`).join("&")}`);
    for (const m of raw as Record<string, any>[]) { // eslint-disable-line @typescript-eslint/no-explicit-any
      out.set(String(m.id), {
        question: String(m.question ?? ""), outcomes: parseArr(m.outcomes), endDate: String(m.endDate ?? ""),
        description: String(m.description ?? ""), resolutionSource: String(m.resolutionSource ?? ""),
      });
    }
  }
  return out;
}

const SCREEN_SYSTEM =
  "You quickly decide whether two prediction-market contracts on different exchanges are about the SAME real-world event and outcome " +
  "(same match/teams, same date, same threshold, same measurement window). Ignore differences in cancellation/postponement handling " +
  "and wording — those are checked later. Do not explain your reasoning: reply with ONLY one compact JSON object " +
  "(no markdown, no text before or after it) and keep \"reason\" under 20 words.";

async function screenStep(db: SupabaseClient, s: S, budget: Budget, agent: Agent, st: Counts, cap: number, spent: { v: number }, deadline: () => number) {
  const { data: cands } = await queue(db, "gated", Number(s.xa_screens_per_run ?? 15));
  if (!cands?.length) return;
  const info = await pmInfo([...new Set(cands.map((c) => c.polymarket_market_id as string))]);
  let ok = 0, rej = 0;
  await agent.step(`Snelle AI-check: ${cands.length} kandidaten`);
  for (const c of cands) {
    if (deadline() < 35_000) break;
    if (spent.v + 0.006 > cap || !budget.canSpend(0.006)) { st.paused_budget = 1; break; }
    const p = info.get(c.polymarket_market_id), k = c.contract_validation?.kalshi;
    if (!p || !k) continue;
    const prompt = `POLYMARKET: ${p.question}
Outcome 1: "${p.outcomes[0]}" / Outcome 2: "${p.outcomes[1]}" · ends ${p.endDate}
Rules (start): ${p.description.slice(0, 700)}

KALSHI: ${k.title}${k.yes_sub_title ? ` — YES = ${k.yes_sub_title}` : ""} · expected expiration ${k.expected_expiration_time ?? k.close_time}
Rules (start): ${String(k.rules_primary ?? "").slice(0, 700)}

Return {"same_event": bool, "relation": "same" (Polymarket outcome 1 ⇔ Kalshi YES) | "opposite" (outcome 1 ⇔ Kalshi NO) | "none",
"category": one of ${CATS.join("|")} (only if not the same), "reason": "max 20 words"}`;
    try {
      const { data, cost } = await askJson<{ same_event: boolean; relation: string; category: string; reason: string }>(db, budget, {
        model: s.ai_model ?? "claude-haiku-5-5", purpose: "match_screen", system: SCREEN_SYSTEM, prompt, maxTokens: 1000,
      });
      spent.v += cost;
      await db.from("pm_cross_markets").update({ ai_cost: Number(c.ai_cost ?? 0) + cost }).eq("id", c.id);
      if (!data) {
        // achteraan in de rij, zodat één lastig paar niet elke ronde opnieuw budget kost
        await db.from("pm_cross_markets").update({ queue_prio: Number(c.queue_prio ?? 1) + 1 }).eq("id", c.id);
        await agent.log("error", "Snelle AI-check: antwoord was geen geldige JSON; kandidaat gaat achteraan in de wachtrij");
        continue;
      }
      if (data.same_event && (data.relation === "same" || data.relation === "opposite")) {
        ok++;
        await db.from("pm_cross_markets").update({ stage: "screened", relation: data.relation, updated_at: iso() }).eq("id", c.id);
      } else {
        rej++;
        const cat = (CATS as readonly string[]).includes(data.category) ? data.category as Cat : "different_event";
        await reject(db, c.id, cat, `Snelle AI-check: ${data.reason ?? "niet dezelfde gebeurtenis"}`, { stage: "screen" });
      }
    } catch (e) {
      await agent.log("error", `Snelle AI-check mislukt: ${String(e).slice(0, 120)}`);
      break;
    }
  }
  Object.assign(st, { screen_ok: ok, screen_rej: rej });
  if (ok + rej) await agent.log("xarb", `Snelle AI-check: ${ok} mogelijk dezelfde gebeurtenis, ${rej} afgewezen`);
}

// ---------------------------------------------------------------- 3. CONTRACTCONTROLE (Sonnet)

type Check = { ok: boolean; note: string };
type MatchVerdict = {
  same_event: boolean; relation: "same" | "opposite" | "none"; confidence: number; insufficient_info?: boolean;
  checks: { event: Check; outcome: Check; deadline: Check; measurement: Check; source: Check; edge_cases: Check };
  edge_case_differences?: string[]; category?: string; summary: string;
};
const CORE = ["event", "outcome", "deadline", "measurement", "source"] as const;
const CORE_CAT: Record<string, Cat> = {
  event: "different_event", outcome: "no_complementary", deadline: "different_deadline", measurement: "different_measurement", source: "different_source",
};

const VALIDATE_SYSTEM =
  "You are a strict contract analyst checking two prediction-market contracts on different exchanges for ARBITRAGE. " +
  "Judge each aspect SEPARATELY and honestly: event, outcome mapping, deadline/time zone, measurement method/window, resolution source, " +
  "and edge cases (postponement, cancellation, forfeit, ties, voids). Do NOT mark the core aspects as failing just because edge-case " +
  "handling differs — report edge-case differences ONLY under edge_cases. When information is missing, say so via insufficient_info. " +
  "Reply with ONLY a JSON object.";

async function validateStep(db: SupabaseClient, s: S, budget: Budget, agent: Agent, st: Counts, cap: number, spent: { v: number }, deadline: () => number) {
  const { data: cands } = await queue(db, "screened", Number(s.xa_ai_checks_per_run ?? 6));
  if (!cands?.length) return;
  const info = await pmInfo([...new Set(cands.map((c) => c.polymarket_market_id as string))]);
  let ok = 0, rej = 0, exp = 0;
  for (const c of cands) {
    if (deadline() < 25_000) break;
    if (spent.v + 0.02 > cap || !budget.canDeep(0.03)) { st.paused_budget = 1; break; }
    const p = info.get(c.polymarket_market_id), k = c.contract_validation?.kalshi;
    if (!p || !k) continue;
    const series = seriesOf(k.event_ticker ?? c.kalshi_market_id) ?? "";
    let { data: ser } = await db.from("pm_kalshi_series").select("settlement_sources").eq("ticker", series).maybeSingle();
    if (!ser && series) { const row = await kalshiSeries(series).catch(() => null); if (row) { await db.from("pm_kalshi_series").upsert(row, { onConflict: "ticker" }); ser = row; } }
    await agent.step(`Contractcontrole: ${short(p.question, 55)}`);
    const prompt = `POLYMARKET contract
Question: ${p.question}
Outcome 1 (PM-A): "${p.outcomes[0]}"   Outcome 2 (PM-B): "${p.outcomes[1]}"
End date: ${p.endDate}
Resolution source: ${p.resolutionSource || "(not given)"}
Rules: ${p.description.slice(0, 2500)}

KALSHI contract
Market: ${k.title}${k.yes_sub_title ? ` — YES means: ${k.yes_sub_title}` : ""}
Close time: ${k.close_time}   Expected expiration: ${k.expected_expiration_time ?? "?"}
Settlement sources: ${JSON.stringify(ser?.settlement_sources ?? null)}
Rules (primary): ${k.rules_primary}
Rules (secondary): ${k.rules_secondary}

relation = "same" if PM-A happens exactly when Kalshi YES happens; "opposite" if PM-A happens exactly when Kalshi NO happens
(only valid if no third result like a draw is possible); otherwise "none".
Return JSON: {"same_event": bool, "relation": "same"|"opposite"|"none", "confidence": 0..1, "insufficient_info": bool,
"checks": {"event": {"ok": bool, "note": str}, "outcome": {...}, "deadline": {...}, "measurement": {...}, "source": {...}, "edge_cases": {...}},
"edge_case_differences": [short strings], "category": one of ${CATS.join("|")} (main reason if not fully equivalent), "summary": "one sentence"}`;
    try {
      const { data: v, cost } = await askJson<MatchVerdict>(db, budget, { model: s.deep_model, purpose: "match", system: VALIDATE_SYSTEM, prompt, maxTokens: 1400 });
      spent.v += cost;
      const aiCost = Number(c.ai_cost ?? 0) + cost;
      if (!v || !v.checks) {
        await db.from("pm_cross_markets").update({ ai_cost: aiCost, matching_reason: "AI-antwoord onleesbaar, volgende ronde opnieuw" }).eq("id", c.id);
        continue;
      }
      const conf = Number(v.confidence ?? 0);
      const failedCore = CORE.filter((key) => v.checks?.[key]?.ok !== true);
      // Strict = GEEN enkel verschil in uitzonderingsregels. Sonnet zet edge_cases soms op ok terwijl het wel
      // verschillen opsomt (bv. "Other" bij afgelasting vs. stilte bij Kalshi): dan telt het als verschil → Experimental.
      const edgeOk = v.checks?.edge_cases?.ok === true && !(v.edge_case_differences ?? []).filter((d) => String(d).trim()).length;
      const relOk = v.relation === "same" || v.relation === "opposite";
      const minConf = Number(s.xa_match_min_confidence ?? 0.9);
      const strict = v.same_event === true && relOk && !failedCore.length && edgeOk && conf >= minConf && !v.insufficient_info;
      // Experimental Arbitrage: ALLEEN de uitzonderingsregels (uitstel/afgelasting) verschillen, de rest is gelijk.
      // Altijd vastgelegd (ook als de strategie uit staat), zodat het dashboard toont hoeveel extra kansen dit oplevert.
      // Zo'n paar krijgt de aparte status 'experimental': nooit 'ai_checked'/'approved', dus nooit strikte arbitrage.
      const lenient = !strict && v.same_event === true && relOk && !failedCore.length && !edgeOk &&
        conf >= minConf && !v.insufficient_info;
      const pass = strict || lenient;
      const cat: Cat = v.insufficient_info ? "insufficient_info"
        : failedCore.length ? CORE_CAT[failedCore[0]]
        : !relOk ? "no_complementary"
        : !edgeOk ? "different_rules"
        : conf < minConf ? "low_confidence"
        : ((CATS as readonly string[]).includes(v.category ?? "") ? v.category as Cat : "not_equivalent");
      await db.from("pm_cross_markets").update({
        matching_status: strict ? "ai_checked" : lenient ? "experimental" : "rejected", stage: "validate", reject_category: pass ? null : cat,
        relation: relOk ? v.relation : null, matching_confidence: Number.isFinite(conf) ? conf : null, ai_cost: aiCost,
        matching_reason: ((lenient ? "⚠ RISICO: uitzonderingsregels verschillen. " : "") + String(v.summary ?? "") +
          (v.edge_case_differences?.length ? ` Uitzonderingen: ${v.edge_case_differences.join("; ")}` : "")).slice(0, 900),
        contract_validation: { ...c.contract_validation, checks: v.checks, edge_case_differences: v.edge_case_differences ?? [], lenient, ai_model: s.deep_model },
        checked_at: iso(), updated_at: iso(),
      }).eq("id", c.id);
      if (lenient) {
        exp++;
        await agent.log("xarb", `🧪 Experimentele koppeling (${Math.round(conf * 100)}%, ⚠ uitzonderingsregels verschillen): "${short(p.question, 60)}" ↔ Kalshi "${short(`${k.title}`, 50)}". Alleen voor Experimental Arbitrage (paper), nooit gegarandeerd.`);
      } else if (pass) {
        ok++;
        await agent.log("xarb", `Markt gekoppeld (AI-gecontroleerd, ${Math.round(conf * 100)}%): "${short(p.question, 60)}" ↔ Kalshi "${short(`${k.title}`, 50)}". Wacht op jouw goedkeuring voor 'gegarandeerd'.`);
      } else {
        rej++;
        await agent.log("xarb", `Koppeling afgekeurd (${cat}): "${short(p.question, 50)}" — ${short(String(v.summary ?? ""), 90)}`);
      }
    } catch (e) {
      await agent.log("error", `Contractcontrole mislukt: ${String(e).slice(0, 120)}`);
      break;
    }
  }
  Object.assign(st, { validate_ok: ok, validate_rej: rej, validate_exp: exp });
}

// ---------------------------------------------------------------- alles samen

export async function runMatching(db: SupabaseClient, s: S, budget: Budget, agent: Agent, deadline: () => number): Promise<string> {
  const st: Counts = {};
  const msgs: string[] = [];
  // Eerst de AI-stappen op wat er al klaarstaat (anders eet de voorselectie de tijd op),
  // daarna nieuwe kandidaten zoeken en door de poort halen.
  if (deadline() > 60_000) { try { await pricePass(db, st, deadline); } catch (e) { msgs.push(`prijscontrole mislukt: ${String(e).slice(0, 80)}`); } }
  if (hasKey()) {
    const cap = Number(s.xa_ai_daily_usd ?? 0.5);
    const spent = { v: await matchSpentToday(db) };
    if (spent.v < cap) {
      if (deadline() > 45_000) await validateStep(db, s, budget, agent, st, cap, spent, deadline);
      if (deadline() > 40_000) await screenStep(db, s, budget, agent, st, cap, spent, deadline);
    } else {
      st.paused_budget = 1;
    }
    if (st.paused_budget) await agent.log("info", `AI-dagpot koppelcontroles ($${cap.toFixed(2)}) is op; de wachtrij blijft bewaard en gaat morgen verder. Voorselectie en poort draaien gewoon door.`);
  }
  if (deadline() > 35_000) {
    try { msgs.push(await findCandidates(db, s, agent, st)); }
    catch (e) { msgs.push(`voorselectie mislukt: ${String(e).slice(0, 120)}`); }
  }
  if (deadline() > 15_000) await gate(db, agent, 80, st, deadline);
  // wachtrij-stand voor het dashboard
  const counts = await Promise.all(["new", "gated", "screened"].map((stage) => {
    const q = db.from("pm_cross_markets").select("id", { count: "exact", head: true }).eq("matching_status", "candidate").gt("pm_end", iso());
    return (stage === "new" ? q.is("stage", null) : q.eq("stage", stage)).then((r) => r.count ?? 0);
  }));
  Object.assign(st, { now_queue_new: counts[0], now_queue_gated: counts[1], now_queue_screened: counts[2] });
  await saveStats(db, st);
  msgs.push(`poort ${st.gate_ok ?? 0}/${(st.gate_ok ?? 0) + (st.gate_rej ?? 0)} door, snelle AI ${st.screen_ok ?? 0}/${(st.screen_ok ?? 0) + (st.screen_rej ?? 0)}, ` +
    `contract ${st.validate_ok ?? 0}/${(st.validate_ok ?? 0) + (st.validate_rej ?? 0) + (st.validate_exp ?? 0)} goedgekeurd (+${st.validate_exp ?? 0} experimenteel); wachtrij ${counts.join("/")}${st.paused_budget ? " (AI-pot op)" : ""}`);
  return msgs.join(". ");
}
