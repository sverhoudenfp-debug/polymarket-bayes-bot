// Polymarket Bayes Bot
//   ?job=sync   -> markten + prijzen bijwerken, trades afsluiten          (elke 5 min)
//   ?job=news   -> nieuws uit meerdere bronnen, snelle + diepe inschatting (elke 5 min)
//   ?job=learn  -> terugkijken, bijsturen per categorie, lessen trekken    (elk kwartier)
//   ?job=backfill -> nieuws van de afgelopen 3 dagen narekenen tegen de echte prijzen (elke 10 min, nieuwe markten)
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";
import { bayesUpdate, kelly } from "./bayes.ts";
import { askJson, Budget, hasKey } from "./ai.ts";
import { articleText, bingNews, cryptoContext, googleNews, hackerNews, NewsItem, titleKey } from "./sources.ts";
import { calibFor, jobLearn, lessonsFor, loadCalibration } from "./learn.ts";
import { Agent, pct, short } from "./agent.ts";
import { ASK, cleanVerdict, SYSTEM, Verdict } from "./prompts.ts";
import { jobBackfill } from "./backfill.ts";

const GAMMA = "https://gamma-api.polymarket.com";

type Settings = {
  mode: "paper" | "live";
  kill_switch: boolean;
  bankroll_usd: number;
  max_stake_usd: number;
  max_open_trades: number;
  daily_loss_limit_usd: number;
  min_edge: number;
  kelly_fraction: number;
  min_liquidity: number;
  max_liquidity: number;
  max_days_to_end: number;
  markets_to_watch: number;
  news_max_age_hours: number;
  ai_model: string;
  deep_model: string;
  deep_threshold: number;
  deep_budget_share: number;
  daily_ai_budget_usd: number;
  learning_enabled: boolean;
};

type Market = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? parseFloat(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
const parseArr = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    try {
      const a = JSON.parse(v);
      return Array.isArray(a) ? a.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
};

async function log(db: SupabaseClient, job: string, ok: boolean, message: string) {
  await db.from("pm_runs").insert({ job, ok, message: message.slice(0, 4000) });
}

// ---------------------------------------------------------------- Polymarket

type GammaMarket = Record<string, unknown>;

function normalizeMarket(m: GammaMarket) {
  const outcomes = parseArr(m.outcomes).map((s) => s.toLowerCase());
  if (outcomes.length !== 2 || outcomes[0] !== "yes" || outcomes[1] !== "no") return null;
  const prices = parseArr(m.outcomePrices).map((s) => parseFloat(s));
  const tokens = parseArr(m.clobTokenIds);
  const events = Array.isArray(m.events) ? (m.events as GammaMarket[]) : [];
  return {
    id: String(m.id),
    slug: (m.slug as string) ?? null,
    event_slug: (events[0]?.slug as string) ?? null,
    question: String(m.question ?? ""),
    description: ((m.description as string) ?? "").slice(0, 3000),
    end_date: (m.endDate as string) ?? null,
    liquidity: num(m.liquidityNum) ?? num(m.liquidity),
    volume: num(m.volumeNum) ?? num(m.volume),
    yes_token_id: tokens[0] ?? null,
    no_token_id: tokens[1] ?? null,
    yes_price: Number.isFinite(prices[0]) ? prices[0] : null,
    best_bid: num(m.bestBid),
    best_ask: num(m.bestAsk),
    closed: Boolean(m.closed),
    volume24h: num(m.volume24hr) ?? 0,
    prices,
  };
}
type NormMarket = NonNullable<ReturnType<typeof normalizeMarket>>;

async function gammaGet(path: string): Promise<GammaMarket[]> {
  const res = await fetch(`${GAMMA}${path}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Gamma ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.markets)) return data.markets;
  return data && typeof data === "object" && data.id ? [data] : [];
}

function resolvedOf(m: NormMarket): "yes" | "no" | null {
  if (!m.closed || m.prices.length !== 2) return null;
  if (m.prices[0] >= 0.99) return "yes";
  if (m.prices[1] >= 0.99) return "no";
  return null;
}

function makeSearchQuery(question: string): string {
  return question
    .replace(/\?/g, "")
    .replace(/^(will|is|are|does|do|did|has|have|can|should)\s+(the\s+)?/i, "")
    .replace(/\b(on|by|before)?\s*\d{4}-\d{2}-\d{2}\b/gi, "")
    .replace(/\b(by|before|on|in|at|through)?\s*(the\s+)?(end of\s+)?(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.?(\s+\d{1,2}(-\d{1,2})?\b)?(,?\s+\d{4})?/gi, "")
    .replace(/\b20\d\d\b/g, "")
    .replace(/\b(win|be)\b\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

const CATEGORIES = ["sports", "crypto", "politics", "economy", "tech", "entertainment", "other"];

function guessCategory(q: string): string {
  const s = q.toLowerCase();
  if (/\b(bitcoin|btc|ethereum|eth|crypto|solana|xrp|doge|stablecoin)\b/.test(s)) return "crypto";
  if (/\b(fc|vs\.?|nba|nfl|nhl|mlb|ufc|match|game|cup|league|grand prix|open|championship|win on \d{4})\b/.test(s)) return "sports";
  if (/\b(election|mayor|president|prime minister|senate|governor|parliament|vote|party|ceasefire|minister)\b/.test(s)) return "politics";
  if (/\b(fed|rate|inflation|cpi|gdp|unemployment|tariff|recession|jobs report)\b/.test(s)) return "economy";
  if (/\b(ai|openai|nvidia|apple|google|gpu|rental price|tesla|ceo|launch)\b/.test(s)) return "tech";
  if (/\b(movie|box office|grossing|album|oscar|grammy|netflix|song)\b/.test(s)) return "entertainment";
  return "other";
}

/** Eenmalig per markt: categorie + betere zoektermen laten bepalen door AI. */
async function setupMarkets(db: SupabaseClient, s: Settings, budget: Budget) {
  const { data: todo } = await db.from("pm_markets").select("id, question, description")
    .eq("watching", true).is("category", null).limit(12);
  for (const m of todo ?? []) {
    let category = guessCategory(m.question);
    let queries = [makeSearchQuery(m.question)];
    if (hasKey() && budget.canSpend(0.001)) {
      try {
        const { data } = await askJson<{ category: string; queries: string[] }>(db, budget, {
          model: s.ai_model, purpose: "setup", maxTokens: 200,
          system: "You prepare news searches for prediction markets. Reply with ONLY a JSON object.",
          prompt: `Market: ${m.question}\nDetails: ${(m.description ?? "").slice(0, 600)}\n\n` +
            `Return {"category": one of ${CATEGORIES.join("|")}, "queries": 2 or 3 short news search queries (2-5 words each) ` +
            `that would surface breaking news that changes the probability of this market}.`,
        });
        if (data?.category && CATEGORIES.includes(String(data.category).toLowerCase())) category = String(data.category).toLowerCase();
        if (Array.isArray(data?.queries) && data.queries.length) {
          queries = data.queries.map((q) => String(q).slice(0, 80)).filter(Boolean).slice(0, 3);
        }
      } catch { /* terugval op eigen gok */ }
    }
    await db.from("pm_markets").update({ category, search_queries: queries, search_query: queries[0] }).eq("id", m.id);
  }
}

// ---------------------------------------------------------------- SYNC

async function jobSync(db: SupabaseClient, s: Settings, budget: Budget, agent: Agent) {
  const now = Date.now();
  await agent.step("Markten en prijzen ophalen bij Polymarket");
  const endMax = new Date(now + s.max_days_to_end * 86400_000).toISOString();
  const endMin = new Date(now + 2 * 3600_000).toISOString();

  const raw = await gammaGet(
    `/markets?active=true&closed=false&limit=500&order=volume24hr&ascending=false` +
      `&liquidity_num_min=${s.min_liquidity}&liquidity_num_max=${s.max_liquidity}` +
      `&end_date_min=${endMin}&end_date_max=${endMax}`,
  );
  const candidates = raw
    .map(normalizeMarket)
    .filter((m): m is NormMarket => !!m)
    .filter((m) => !m.closed && m.yes_price !== null && m.yes_price > 0.04 && m.yes_price < 0.96)
    .filter((m) => (m.liquidity ?? 0) >= s.min_liquidity && (m.liquidity ?? 0) <= s.max_liquidity)
    .filter((m) => !m.end_date || (Date.parse(m.end_date) > now && Date.parse(m.end_date) < Date.parse(endMax)))
    .sort((a, b) => b.volume24h - a.volume24h)
    .slice(0, s.markets_to_watch);

  const { data: openTrades } = await db.from("pm_trades").select("*").eq("status", "open");
  const openIds = new Set((openTrades ?? []).map((t) => t.market_id as string));
  const keepIds = new Set([...candidates.map((m) => m.id), ...openIds]);

  const missing = [...openIds].filter((id) => !candidates.find((c) => c.id === id));
  const extra: NormMarket[] = [];
  for (const id of missing) {
    try {
      const r = await gammaGet(`/markets/${id}`);
      const m = r[0] && normalizeMarket(r[0]);
      if (m) extra.push(m);
    } catch (_) { /* volgende keer opnieuw */ }
  }

  const all = [...candidates, ...extra];
  // alleen opvragen wat we nodig hebben (een volledige tabel wordt afgekapt op 1000 rijen)
  const { data: existing } = await db.from("pm_markets").select("id, watching").eq("watching", true);
  const { data: knownRows } = await db.from("pm_markets").select("id").in("id", all.map((m) => m.id));
  const known = new Set((knownRows ?? []).map((e) => e.id as string));

  const rows = all.map((m) => ({
    id: m.id, slug: m.slug, event_slug: m.event_slug, question: m.question, description: m.description,
    end_date: m.end_date, liquidity: m.liquidity, volume: m.volume, yes_token_id: m.yes_token_id,
    no_token_id: m.no_token_id, yes_price: m.yes_price, best_bid: m.best_bid, best_ask: m.best_ask,
    watching: keepIds.has(m.id), closed: m.closed, resolved_outcome: resolvedOf(m),
    updated_at: new Date().toISOString(),
  }));

  if (rows.length) {
    const { error } = await db.from("pm_markets").upsert(rows, { onConflict: "id" });
    if (error) throw error;
    await db.from("pm_prices").insert(
      rows.filter((r) => r.yes_price !== null).map((r) => ({ market_id: r.id, yes_price: r.yes_price })),
    );
  }
  const drop = (existing ?? []).filter((e) => e.watching && !keepIds.has(e.id)).map((e) => e.id as string);
  if (drop.length) await db.from("pm_markets").update({ watching: false }).in("id", drop);

  const newOnes = candidates.filter((c) => !known.has(c.id));
  for (const c of newOnes.slice(0, 5)) {
    await agent.log("info", `Nieuwe markt gevolgd: ${short(c.question, 80)} (${pct(c.yes_price ?? 0)})`, { market_id: c.id });
  }
  await agent.step("Zoektermen en categorieën bepalen voor nieuwe markten");
  await setupMarkets(db, s, budget);
  await agent.step("Open trades controleren");

  // open trades beoordelen
  const byId = new Map(rows.map((r) => [r.id, r]));
  let closedCount = 0;
  for (const t of openTrades ?? []) {
    const m = byId.get(t.market_id);
    if (!m) continue;
    const entry = Number(t.entry_price), target = Number(t.target_price), shares = Number(t.shares), stake = Number(t.stake_usd);
    let exitPrice: number | null = null;
    let status: "won" | "lost" | "closed" = "closed";
    let reason = "";

    if (m.resolved_outcome) {
      const won = m.resolved_outcome === t.side;
      exitPrice = won ? 1 : 0;
      status = won ? "won" : "lost";
      reason = `markt beslist: ${m.resolved_outcome.toUpperCase()}`;
    } else if (m.yes_price !== null) {
      const sell = t.side === "yes" ? (m.best_bid ?? m.yes_price) : 1 - (m.best_ask ?? m.yes_price);
      const ageH = (now - Date.parse(t.opened_at)) / 3600_000;
      const stop = entry - (target - entry);
      if (sell >= target) reason = "doel bereikt";
      else if (sell <= Math.max(0.01, stop)) reason = "stop-loss";
      else if (ageH >= 48) reason = "tijdslimiet (48 uur)";
      if (reason) exitPrice = sell;
    }

    if (exitPrice !== null) {
      const pnl = shares * exitPrice - stake;
      if (status === "closed") status = pnl >= 0 ? "won" : "lost";
      await db.from("pm_trades").update({
        status, exit_price: exitPrice, pnl_usd: Math.round(pnl * 100) / 100,
        exit_reason: reason, closed_at: new Date().toISOString(),
      }).eq("id", t.id);
      closedCount++;
      await agent.log("trade", `Trade gesloten (${reason}): ${t.side.toUpperCase()} ${short(m.question, 55)} → ` +
        `${pnl >= 0 ? "+" : "-"}$${Math.abs(pnl).toFixed(2)}`, { market_id: m.id });
    }
  }

  const fresh = candidates.filter((c) => !known.has(c.id)).length;
  return `markten gevolgd: ${keepIds.size} (nieuw: ${fresh}), trades gesloten: ${closedCount}`;
}

/** Haalt één markt los op (voor de afloop van markten die we niet meer volgen). */
async function refreshMarket(db: SupabaseClient, id: string) {
  try {
    const r = await gammaGet(`/markets/${id}`);
    const m = r[0] && normalizeMarket(r[0]);
    if (!m) return;
    await db.from("pm_markets").update({
      yes_price: m.yes_price, closed: m.closed, resolved_outcome: resolvedOf(m), updated_at: new Date().toISOString(),
    }).eq("id", id);
  } catch { /* later opnieuw */ }
}

// ---------------------------------------------------------------- NEWS

async function fetchAllNews(m: Market): Promise<NewsItem[]> {
  const queries: string[] = m.search_queries?.length ? m.search_queries : [m.search_query || makeSearchQuery(m.question)];
  // per ronde één zoekterm, roulerend: zo vragen we Google/Bing de helft minder vaak (minder kans op blokkade)
  const q = queries[Math.floor(Date.now() / 300_000) % queries.length];
  const tasks: Promise<NewsItem[]>[] = [googleNews(q).catch(() => []), bingNews(q).catch(() => [])];
  if (["tech", "crypto", "economy", "other"].includes(m.category ?? "other")) {
    tasks.push(hackerNews(q).catch(() => []));
  }
  return (await Promise.all(tasks)).flat();
}

// Supabase stopt een functie na ~150 seconden; we houden ruim marge aan
const DEADLINE_MS = 115_000;

async function jobNews(db: SupabaseClient, s: Settings, budget: Budget, agent: Agent) {
  const t0 = Date.now();
  const timeLeft = () => DEADLINE_MS - (Date.now() - t0);
  const { data: markets } = await db.from("pm_markets").select("*").eq("watching", true).eq("closed", false);
  const list = (markets ?? []) as Market[];
  const maxAge = Date.now() - s.news_max_age_hours * 3600_000;

  // 1. nieuws ophalen uit alle bronnen
  let inserted = 0;
  const perSource: Record<string, number> = { google: 0, bing: 0, hn: 0 };
  await agent.log("search", `Zoekt nieuws voor ${list.length} markten via Google News, Bing News en Hacker News`);
  for (let i = 0; i < list.length; i += 6) {
    const batch = list.slice(i, i + 6);
    await agent.step(`Nieuws zoeken (${Math.min(i + 6, list.length)}/${list.length}): ${short(batch[0].question, 50)}`);
    const results = await Promise.all(batch.map(fetchAllNews));
    for (let j = 0; j < batch.length; j++) {
      const seen = new Set<string>();
      const fresh = results[j]
        .filter((n) => n.published_at && Date.parse(n.published_at) >= maxAge)
        .map((n) => ({ ...n, title_key: titleKey(n.title), market_id: batch[j].id }))
        .filter((n) => n.title_key && !seen.has(n.title_key) && seen.add(n.title_key));
      if (!fresh.length) continue;
      const { data } = await db.from("pm_news")
        .upsert(fresh, { onConflict: "market_id,title_key", ignoreDuplicates: true })
        .select("id, source_type");
      for (const d of data ?? []) perSource[d.source_type] = (perSource[d.source_type] ?? 0) + 1;
      inserted += data?.length ?? 0;
      if (data?.length) {
        await agent.log("news", `${data.length} nieuw${data.length === 1 ? "" : "e"} bericht${data.length === 1 ? "" : "en"} over: ${short(batch[j].question, 70)}`, { market_id: batch[j].id });
      }
    }
  }
  const srcMsg = `nieuw: ${inserted} (google ${perSource.google}, bing ${perSource.bing}, hacker news ${perSource.hn})`;

  if (!hasKey()) return `${srcMsg}. AI-sleutel ontbreekt.`;
  if (!budget.canSpend(0.001)) return `${srcMsg}. Dagbudget van $${s.daily_ai_budget_usd} is op.`;

  // 2. snelle screening (goedkoop model)
  const { data: pending } = await db.from("pm_news").select("*")
    .eq("evaluated", false).gte("published_at", new Date(maxAge).toISOString())
    .order("published_at", { ascending: false }).limit(60);
  const byId = new Map(list.map((m) => [m.id as string, m]));
  const calib = await loadCalibration(db);
  const queue = (pending ?? []).filter((n) => {
    const m = byId.get(n.market_id);
    return m && m.yes_price !== null &&
      Date.parse(n.published_at) >= Date.parse(m.first_seen_at) - 30 * 60_000;
  }).slice(0, 25);
  // wat niet in de rij komt, telt als afgehandeld (oud of van een markt die we niet meer volgen)
  const skipIds = (pending ?? []).filter((n) => !queue.includes(n)).map((n) => n.id);
  if (skipIds.length) await db.from("pm_news").update({ evaluated: true }).in("id", skipIds);

  const cryptoCache = new Map<string, string | null>();
  const lessonCache = new Map<string, string[]>();
  const ctx = async (m: Market) => {
    if (m.category === "crypto" && !cryptoCache.has(m.id)) cryptoCache.set(m.id, await cryptoContext(m.question));
    if (!lessonCache.has(m.category ?? "other")) lessonCache.set(m.category ?? "other", await lessonsFor(db, m.category));
    return { crypto: cryptoCache.get(m.id) ?? null, lessons: lessonCache.get(m.category ?? "other") ?? [] };
  };

  type Screened = { n: Record<string, any>; m: Market; v: Verdict; evalId: number; posterior: number; edge: number; minEdge: number };
  const screened: Screened[] = [];
  let screenedCount = 0, opened = 0;
  const notes: string[] = [];

  if (queue.length) await agent.log("check", `${queue.length} vers${queue.length === 1 ? "" : "e"} bericht${queue.length === 1 ? "" : "en"} gaan door de snelle check`);
  for (let i = 0; i < queue.length; i += 5) {
    if (!budget.canSpend(0.002)) { notes.push("budget op tijdens screening"); break; }
    if (timeLeft() < 45_000) { notes.push("tijd op, rest volgende ronde"); break; }
    const batch = queue.slice(i, i + 5);
    await agent.step(`Snelle check ${i + 1}-${Math.min(i + 5, queue.length)} van ${queue.length}: "${short(batch[0].title, 50)}"`);
    // pas als afgehandeld markeren wanneer we ze ook echt checken (de rest blijft staan voor de volgende ronde)
    await db.from("pm_news").update({ evaluated: true }).in("id", batch.map((n) => n.id));
    await Promise.all(batch.map(async (n) => {
      const m = byId.get(n.market_id)!;
      const c = await ctx(m);
      const prior = Number(m.yes_price);
      const prompt = `Market question: ${m.question}
Resolution details: ${(m.description ?? "").slice(0, 1200)}
Market end date: ${m.end_date ?? "unknown"}
Current market probability of YES: ${prior.toFixed(3)}
Now (UTC): ${new Date().toISOString()}
${c.crypto ? `Live data: ${c.crypto}\n` : ""}${c.lessons.length ? `Lessons from past mistakes:\n${c.lessons.map((l) => `- ${l}`).join("\n")}\n` : ""}
Evidence (headline): "${n.title}"
${n.snippet ? `Snippet: ${n.snippet}\n` : ""}Source: ${n.source ?? n.source_type} (${n.source_type})
Published (UTC): ${n.published_at}

${ASK}`;
      try {
        const { data, cost } = await askJson(db, budget, { model: s.ai_model, purpose: "screen", system: SYSTEM, prompt, maxTokens: 350 });
        const v = cleanVerdict(data);
        if (!v) return;
        const cal = calibFor(calib, m.category);
        const rawLr = v.relevant ? v.p_e_given_h / v.p_e_given_not_h : 1;
        const lr = Math.exp(cal.k * Math.log(Math.min(20, Math.max(0.05, rawLr))));
        const posterior = bayesUpdate(prior, lr);
        const edge = posterior - prior;
        const { data: ev } = await db.from("pm_evaluations").insert({
          market_id: m.id, news_id: n.id, category: m.category, stage: "screen",
          relevant: v.relevant, priced_in: v.priced_in, prior,
          raw_lr: Math.round(rawLr * 1000) / 1000, k_used: cal.k, likelihood_ratio: Math.round(lr * 1000) / 1000,
          posterior: Math.round(posterior * 10000) / 10000, edge: Math.round(edge * 10000) / 10000,
          reasoning: v.reasoning, model: s.ai_model, cost_usd: cost,
        }).select("id").single();
        screenedCount++;
        if (ev) screened.push({ n, m, v, evalId: ev.id, posterior, edge, minEdge: cal.min_edge ?? s.min_edge });
        const verdict = !v.relevant ? "ruis" : v.priced_in ? "al ingeprijsd"
          : `${pct(prior)} → ${pct(posterior)} (bewijs ×${lr.toFixed(2)})`;
        await agent.log("check", `"${short(n.title, 70)}" → ${verdict}`, { market_id: m.id, url: n.url });
      } catch (e) {
        notes.push(String(e).slice(0, 100));
      }
    }));
  }

  // 3. diepe analyse (slimmer model + hele artikel) voor de kansrijke berichten
  const promising = screened
    .filter((x) => x.v.relevant && !x.v.priced_in && Math.abs(x.edge) >= x.minEdge * s.deep_threshold)
    .sort((a, b) => Math.abs(b.edge) - Math.abs(a.edge));
  const seenMarkets = new Set<string>();
  let deepCount = 0;

  for (const x of promising) {
    if (seenMarkets.has(x.m.id)) continue; // per markt alleen het sterkste bericht
    seenMarkets.add(x.m.id);

    let finalPosterior = x.posterior, finalEdge = x.edge, finalEval = x.evalId, decided = false;

    if (deepCount < 3 && budget.canDeep(0.03) && timeLeft() > 30_000) {
      let host = x.n.source ?? x.n.source_type;
      try { if (!x.n.url.includes("news.google.com")) host = new URL(x.n.url).hostname.replace(/^www\./, ""); } catch { /* laat zo */ }
      await agent.step(`Leest het hele artikel (${host}) voor diepe analyse`);
      await agent.log("deep", `Kansrijk signaal, leest het hele artikel: "${short(x.n.title, 60)}"`, { market_id: x.m.id, url: x.n.url });
      const article = await articleText(x.n.url);
      await agent.step(`Diepe analyse met ${s.deep_model}: ${short(x.m.question, 50)}`);
      const { data: others } = await db.from("pm_news").select("title, source, published_at")
        .eq("market_id", x.m.id).gte("published_at", new Date(Date.now() - 12 * 3600_000).toISOString())
        .neq("id", x.n.id).order("published_at", { ascending: false }).limit(8);
      const c = await ctx(x.m);
      const prior = Number(x.m.yes_price);
      const prompt = `Market question: ${x.m.question}
Resolution details: ${(x.m.description ?? "").slice(0, 2500)}
Market end date: ${x.m.end_date ?? "unknown"}
Current market probability of YES: ${prior.toFixed(3)}
Now (UTC): ${new Date().toISOString()}
${c.crypto ? `Live data: ${c.crypto}\n` : ""}${c.lessons.length ? `Lessons from past mistakes:\n${c.lessons.map((l) => `- ${l}`).join("\n")}\n` : ""}
Main evidence: "${x.n.title}" — ${x.n.source ?? x.n.source_type}, published ${x.n.published_at}
${article ? `Article text:\n"""${article}"""\n` : "(full article not available)\n"}
Other headlines about this market in the last 12 hours:
${(others ?? []).map((o) => `- ${o.title} (${o.source ?? "?"}, ${o.published_at})`).join("\n") || "(none)"}

A quick first pass estimated p(E|YES)=${x.v.p_e_given_h}, p(E|NO)=${x.v.p_e_given_not_h}. Re-check carefully: is this genuinely new,
is it already reflected in the price, and how strongly does it separate the two worlds?

${ASK}`;
      try {
        const { data, cost } = await askJson(db, budget, { model: s.deep_model, purpose: "deep", system: SYSTEM, prompt, maxTokens: 500 });
        const v = cleanVerdict(data);
        deepCount++;
        if (v) {
          const cal = calibFor(calib, x.m.category);
          const rawLr = v.relevant ? v.p_e_given_h / v.p_e_given_not_h : 1;
          const lr = Math.exp(cal.k * Math.log(Math.min(20, Math.max(0.05, rawLr))));
          finalPosterior = bayesUpdate(prior, lr);
          finalEdge = finalPosterior - prior;
          const { data: ev } = await db.from("pm_evaluations").insert({
            market_id: x.m.id, news_id: x.n.id, category: x.m.category, stage: "deep",
            relevant: v.relevant, priced_in: v.priced_in, prior,
            raw_lr: Math.round(rawLr * 1000) / 1000, k_used: cal.k, likelihood_ratio: Math.round(lr * 1000) / 1000,
            posterior: Math.round(finalPosterior * 10000) / 10000, edge: Math.round(finalEdge * 10000) / 10000,
            reasoning: v.reasoning, model: s.deep_model, cost_usd: cost,
          }).select("id").single();
          if (ev) finalEval = ev.id;
          decided = true;
          await agent.log("deep", `Diepe analyse${article ? " (artikel gelezen)" : ""}: ` +
            (!v.relevant ? "toch ruis" : v.priced_in ? "al ingeprijsd" : `${pct(prior)} → ${pct(finalPosterior)}`) +
            ` — ${short(v.reasoning, 140)}`, { market_id: x.m.id, url: x.n.url });
          if (!v.relevant || v.priced_in) continue;
        }
      } catch (e) {
        notes.push(String(e).slice(0, 100));
      }
    }

    // zonder diepe analyse alleen bij een heel duidelijk signaal handelen
    const needed = decided ? x.minEdge : x.minEdge * 1.5;
    if (Math.abs(finalEdge) < needed) continue;
    const result = await maybeOpenTrade(db, s, x.m, finalEval, finalPosterior, x.minEdge);
    if (result === "opened") {
      opened++;
      await agent.log("trade", `Nep-trade geopend: ${finalPosterior > Number(x.m.yes_price) ? "YES" : "NO"} op ` +
        `${short(x.m.question, 60)} (markt ${pct(Number(x.m.yes_price))}, wij ${pct(finalPosterior)})`, { market_id: x.m.id });
    } else {
      notes.push(result);
      await agent.log("info", `Geen trade op ${short(x.m.question, 50)}: ${result}`, { market_id: x.m.id });
    }
  }

  return `${srcMsg}. Gescreend: ${screenedCount}, diep: ${deepCount}, trades: ${opened}. ` +
    `AI vandaag: $${budget.spent.toFixed(3)} / $${s.daily_ai_budget_usd}` +
    (notes.length ? `. Notities: ${[...new Set(notes)].slice(0, 4).join("; ")}` : "");
}

// ---------------------------------------------------------------- TRADE

async function maybeOpenTrade(
  db: SupabaseClient, s: Settings, m: Market, evaluationId: number, posterior: number, minEdge: number,
): Promise<string> {
  if (s.kill_switch) return "noodstop staat aan";
  if (s.mode === "live") return "live handelen is nog niet ingebouwd";
  if (minEdge >= 1) return `categorie ${m.category} staat uit (verliesgevend)`;

  const { data: open } = await db.from("pm_trades").select("market_id").eq("status", "open");
  if ((open ?? []).some((t) => t.market_id === m.id)) return "al een open trade op deze markt";
  if ((open ?? []).length >= s.max_open_trades) return "max. aantal open trades bereikt";

  const startOfDay = new Date(); startOfDay.setUTCHours(0, 0, 0, 0);
  const { data: today } = await db.from("pm_trades").select("pnl_usd")
    .neq("status", "open").gte("closed_at", startOfDay.toISOString());
  const todayPnl = (today ?? []).reduce((a, t) => a + Number(t.pnl_usd ?? 0), 0);
  if (todayPnl <= -s.daily_loss_limit_usd) return "dagelijkse verlieslimiet bereikt";

  const { data: closed } = await db.from("pm_trades").select("pnl_usd").neq("status", "open");
  const bankroll = s.bankroll_usd + (closed ?? []).reduce((a, t) => a + Number(t.pnl_usd ?? 0), 0);

  const yes = Number(m.yes_price);
  const side: "yes" | "no" = posterior > yes ? "yes" : "no";
  const entry = side === "yes" ? Number(m.best_ask ?? yes) : 1 - Number(m.best_bid ?? yes);
  const pSide = side === "yes" ? posterior : 1 - posterior;
  if (!(entry > 0 && entry < 1)) return "geen geldige prijs";
  if (pSide - entry < minEdge) return "na de spread is het verschil te klein";

  const stake = Math.min(s.max_stake_usd, s.kelly_fraction * kelly(pSide, entry) * bankroll);
  if (stake < 1) return "inzet te klein";

  const { error } = await db.from("pm_trades").insert({
    market_id: m.id, evaluation_id: evaluationId, mode: "paper", side,
    entry_price: Math.round(entry * 10000) / 10000, target_price: Math.round(pSide * 10000) / 10000,
    stake_usd: Math.round(stake * 100) / 100, shares: Math.round((stake / entry) * 10000) / 10000,
  });
  if (error) return `fout: ${error.message}`;
  await db.from("pm_evaluations").update({ acted: true }).eq("id", evaluationId);
  return "opened";
}

// ---------------------------------------------------------------- SERVER

Deno.serve(async (req) => {
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const token = req.headers.get("x-cron-token");
  const { data: secret } = await db.from("pm_private").select("value").eq("key", "cron_token").single();
  if (!token || !secret || token !== secret.value) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  }

  const job = new URL(req.url).searchParams.get("job") ?? "all";
  const { data: settings } = await db.from("pm_settings").select("*").eq("id", 1).single();
  const s = settings as Settings;
  const budget = await Budget.load(db, Number(s.daily_ai_budget_usd), Number(s.deep_budget_share));
  const out: Record<string, string> = {};

  const LABEL: Record<string, string> = {
    sync: "Markten bijwerken", news: "Nieuws checken", learn: "Leren van resultaten", backfill: "Terugblik op afgelopen dagen",
  };
  for (const j of job === "all" ? ["sync", "news", "learn"] : [job]) {
    const agent = new Agent(db, j);
    await agent.start(LABEL[j] ?? j);
    try {
      if (j === "sync") out[j] = await jobSync(db, s, budget, agent);
      else if (j === "news") out[j] = await jobNews(db, s, budget, agent);
      else if (j === "learn") {
        out[j] = s.learning_enabled
          ? await jobLearn(db, budget, Number(s.min_edge), s.deep_model, (id) => refreshMarket(db, id), agent)
          : "leren staat uit";
      } else if (j === "backfill") {
        out[j] = s.learning_enabled ? await jobBackfill(db, s.ai_model, budget, agent) : "leren staat uit";
      } else out[j] = "onbekende taak";
      await log(db, j, true, out[j]);
      if (j === "learn") await agent.log("learn", `Leerronde klaar: ${out[j]}`);
    } catch (e) {
      out[j] = `FOUT: ${e instanceof Error ? e.message : JSON.stringify(e)}`;
      await log(db, j, false, out[j]);
      await agent.log("error", `${LABEL[j] ?? j} mislukt: ${out[j].slice(0, 200)}`);
    } finally {
      await agent.done();
    }
  }
  return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
});
