// Polymarket Bayes Bot — één functie met drie taken:
//   ?job=sync  -> markten + prijzen bijwerken, trades afsluiten
//   ?job=news  -> nieuws ophalen en met Bayes inschatten, eventueel (nep)trade openen
//   ?job=all   -> beide
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";
import { bayesUpdate, kelly } from "./bayes.ts";

const GAMMA = "https://gamma-api.polymarket.com";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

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
  max_ai_calls_per_day: number;
};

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

async function gammaGet(path: string): Promise<GammaMarket[]> {
  const res = await fetch(`${GAMMA}${path}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Gamma ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.markets)) return data.markets;
  return data && typeof data === "object" && data.id ? [data] : [];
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

// ---------------------------------------------------------------- SYNC

async function jobSync(db: SupabaseClient, s: Settings) {
  const now = Date.now();
  const endMax = new Date(now + s.max_days_to_end * 86400_000).toISOString();
  const endMin = new Date(now + 2 * 3600_000).toISOString();

  // 1. kandidaten ophalen
  const raw = await gammaGet(
    `/markets?active=true&closed=false&limit=500&order=volume24hr&ascending=false` +
      `&liquidity_num_min=${s.min_liquidity}&liquidity_num_max=${s.max_liquidity}` +
      `&end_date_min=${endMin}&end_date_max=${endMax}`,
  );
  const candidates = raw
    .map(normalizeMarket)
    .filter((m): m is NonNullable<ReturnType<typeof normalizeMarket>> => !!m)
    .filter((m) => !m.closed && m.yes_price !== null && m.yes_price > 0.04 && m.yes_price < 0.96)
    .filter((m) => (m.liquidity ?? 0) >= s.min_liquidity && (m.liquidity ?? 0) <= s.max_liquidity)
    .filter((m) => !m.end_date || (Date.parse(m.end_date) > now && Date.parse(m.end_date) < Date.parse(endMax)))
    .sort((a, b) => b.volume24h - a.volume24h)
    .slice(0, s.markets_to_watch);

  // 2. markten met open trades blijven altijd gevolgd
  const { data: openTrades } = await db.from("pm_trades").select("*").eq("status", "open");
  const openIds = new Set((openTrades ?? []).map((t) => t.market_id as string));
  const keepIds = new Set([...candidates.map((m) => m.id), ...openIds]);

  // 3. ontbrekende markten met open trades apart ophalen (die vallen soms buiten de filters)
  const missing = [...openIds].filter((id) => !candidates.find((c) => c.id === id));
  const extra = [];
  for (const id of missing) {
    try {
      const r = await gammaGet(`/markets/${id}`);
      const m = r[0] && normalizeMarket(r[0]);
      if (m) extra.push(m);
    } catch (_) { /* volgende keer opnieuw */ }
  }

  const all = [...candidates, ...extra];
  const { data: existing } = await db.from("pm_markets").select("id, search_query");
  const existingQ = new Map((existing ?? []).map((e) => [e.id as string, e.search_query as string | null]));

  const rows = all.map((m) => {
    let resolved: "yes" | "no" | null = null;
    if (m.closed && m.prices.length === 2) {
      if (m.prices[0] >= 0.99) resolved = "yes";
      else if (m.prices[1] >= 0.99) resolved = "no";
    }
    return {
      id: m.id,
      slug: m.slug,
      event_slug: m.event_slug,
      question: m.question,
      description: m.description,
      search_query: existingQ.get(m.id) || makeSearchQuery(m.question),
      end_date: m.end_date,
      liquidity: m.liquidity,
      volume: m.volume,
      yes_token_id: m.yes_token_id,
      no_token_id: m.no_token_id,
      yes_price: m.yes_price,
      best_bid: m.best_bid,
      best_ask: m.best_ask,
      watching: keepIds.has(m.id),
      closed: m.closed,
      resolved_outcome: resolved,
      updated_at: new Date().toISOString(),
    };
  });

  if (rows.length) {
    const { error } = await db.from("pm_markets").upsert(rows, { onConflict: "id" });
    if (error) throw error;
    await db.from("pm_prices").insert(
      rows.filter((r) => r.yes_price !== null).map((r) => ({ market_id: r.id, yes_price: r.yes_price })),
    );
  }
  // markten die er niet meer in zitten: niet meer volgen
  const drop = (existing ?? []).map((e) => e.id as string).filter((id) => !keepIds.has(id));
  if (drop.length) await db.from("pm_markets").update({ watching: false }).in("id", drop);

  // 4. open trades beoordelen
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
      // prijs waarvoor we nu zouden kunnen verkopen
      const sell = t.side === "yes" ? (m.best_bid ?? m.yes_price) : 1 - (m.best_ask ?? m.yes_price);
      const ageH = (now - Date.parse(t.opened_at)) / 3600_000;
      const stop = entry - (target - entry); // even ver onder instap als het doel erboven ligt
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
    }
  }

  return `markten: ${rows.length} (nieuw gevolgd: ${candidates.length}), trades gesloten: ${closedCount}`;
}

// ---------------------------------------------------------------- NEWS

function decode(s: string): string {
  return s
    .replace(/<!\[CDATA\[(.*?)\]\]>/gs, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .trim();
}

async function fetchNews(query: string) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query + " when:1d")}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 pm-bayes-bot" } });
  if (!res.ok) return [];
  const xml = await res.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 10);
  return items.map((m) => {
    const it = m[1];
    const get = (tag: string) => decode(it.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1] ?? "");
    const pub = get("pubDate");
    return {
      title: get("title"),
      url: get("link"),
      source: get("source") || null,
      published_at: pub ? new Date(pub).toISOString() : null,
    };
  }).filter((n) => n.title && n.url);
}

type AiVerdict = {
  relevant: boolean;
  priced_in: boolean;
  p_e_given_h: number;
  p_e_given_not_h: number;
  reasoning: string;
};

async function askAi(model: string, prompt: string): Promise<AiVerdict | null> {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return null;
  const res = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 500,
      system:
        "You are a calibrated Bayesian analyst for prediction markets. You estimate how strongly a news item " +
        "separates the world where a market resolves YES from the world where it resolves NO. " +
        "Be conservative: most headlines are noise (likelihood ratio near 1). Only claim strong evidence when the " +
        "news would be much more likely in one world than the other. Reply with ONLY a JSON object.",
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`AI ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text: string = data?.content?.[0]?.text ?? "";
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) return null;
  const v = JSON.parse(json);
  const pH = num(v.p_e_given_h), pN = num(v.p_e_given_not_h);
  if (pH === null || pN === null) return null;
  return {
    relevant: Boolean(v.relevant),
    priced_in: Boolean(v.priced_in),
    p_e_given_h: Math.min(0.99, Math.max(0.01, pH)),
    p_e_given_not_h: Math.min(0.99, Math.max(0.01, pN)),
    reasoning: String(v.reasoning ?? "").slice(0, 1500),
  };
}

async function jobNews(db: SupabaseClient, s: Settings) {
  const { data: markets } = await db.from("pm_markets")
    .select("*").eq("watching", true).eq("closed", false);
  const list = markets ?? [];
  const maxAge = Date.now() - s.news_max_age_hours * 3600_000;

  // 1. nieuws ophalen (in kleine groepjes tegelijk)
  let inserted = 0;
  for (let i = 0; i < list.length; i += 5) {
    const batch = list.slice(i, i + 5);
    const results = await Promise.all(batch.map((m) => fetchNews(m.search_query || m.question).catch(() => [])));
    for (let j = 0; j < batch.length; j++) {
      const fresh = results[j].filter((n) => n.published_at && Date.parse(n.published_at) >= maxAge);
      if (!fresh.length) continue;
      const { data } = await db.from("pm_news")
        .upsert(fresh.map((n) => ({ ...n, market_id: batch[j].id })), { onConflict: "market_id,url", ignoreDuplicates: true })
        .select("id");
      inserted += data?.length ?? 0;
    }
  }

  // 2. nog niet beoordeeld nieuws inschatten
  if (!Deno.env.get("ANTHROPIC_API_KEY")) {
    return `nieuw nieuws: ${inserted}. AI-sleutel ontbreekt nog, dus geen inschattingen.`;
  }
  const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
  const { count: usedToday } = await db.from("pm_evaluations")
    .select("id", { count: "exact", head: true }).gte("created_at", dayStart.toISOString());
  const budget = Math.max(0, Math.min(10, (s.max_ai_calls_per_day ?? 400) - (usedToday ?? 0)));
  if (budget === 0) return `nieuw nieuws: ${inserted}. Dagelijks AI-plafond bereikt.`;

  const { data: pending } = await db.from("pm_news")
    .select("*").eq("evaluated", false).order("published_at", { ascending: false }).limit(budget * 3);

  const marketById = new Map(list.map((m) => [m.id as string, m]));
  let evaluated = 0, opened = 0;
  const skipped: string[] = [];

  for (const n of pending ?? []) {
    if (evaluated >= budget) break;
    await db.from("pm_news").update({ evaluated: true }).eq("id", n.id);
    const m = marketById.get(n.market_id);
    if (!m || m.yes_price === null) continue;
    if (!n.published_at || Date.parse(n.published_at) < maxAge) continue;
    // alleen nieuws van nádat we de markt volgen: anders is het vrijwel zeker al ingeprijsd
    if (Date.parse(n.published_at) < Date.parse(m.first_seen_at) - 30 * 60_000) continue;

    // prijs rond het moment van het nieuws, om te zien of het al is ingeprijsd
    const { data: before } = await db.from("pm_prices").select("yes_price, captured_at")
      .eq("market_id", m.id).lte("captured_at", n.published_at ?? new Date().toISOString())
      .order("captured_at", { ascending: false }).limit(1);
    const priceThen = before?.[0]?.yes_price ?? null;

    const prior = Number(m.yes_price);
    const prompt = `Market question: ${m.question}
Resolution details: ${(m.description ?? "").slice(0, 1500)}
Market end date: ${m.end_date ?? "unknown"}
Current market probability of YES: ${prior.toFixed(3)}
Market probability around the time the news was published: ${priceThen !== null ? Number(priceThen).toFixed(3) : "unknown"}
Now (UTC): ${new Date().toISOString()}

News headline: "${n.title}"
Source: ${n.source ?? "unknown"}
Published (UTC): ${n.published_at ?? "unknown"}

Estimate:
- relevant: does this headline carry real information about how this market resolves?
- p_e_given_h: probability of seeing this news if the market WILL resolve YES
- p_e_given_not_h: probability of seeing this news if the market will resolve NO
- priced_in: has the market price clearly already moved to reflect this news?
- reasoning: one or two short sentences.

Return JSON: {"relevant": bool, "p_e_given_h": number, "p_e_given_not_h": number, "priced_in": bool, "reasoning": string}`;

    let v: AiVerdict | null = null;
    try {
      v = await askAi(s.ai_model, prompt);
    } catch (e) {
      skipped.push(String(e).slice(0, 120));
      continue;
    }
    if (!v) continue;

    const lr = v.relevant ? v.p_e_given_h / v.p_e_given_not_h : 1;
    const posterior = bayesUpdate(prior, lr);
    const edge = posterior - prior;
    const { data: ev } = await db.from("pm_evaluations").insert({
      market_id: m.id, news_id: n.id, relevant: v.relevant, priced_in: v.priced_in,
      prior, likelihood_ratio: Math.round(lr * 1000) / 1000,
      posterior: Math.round(posterior * 10000) / 10000, edge: Math.round(edge * 10000) / 10000,
      reasoning: v.reasoning, model: s.ai_model,
    }).select("id").single();
    evaluated++;

    if (ev && v.relevant && !v.priced_in && Math.abs(edge) >= s.min_edge) {
      const result = await maybeOpenTrade(db, s, m, ev.id, posterior);
      if (result === "opened") opened++;
      else skipped.push(result);
    }
  }

  return `nieuw nieuws: ${inserted}, beoordeeld: ${evaluated}, trades geopend: ${opened}` +
    (skipped.length ? `. Overgeslagen: ${skipped.slice(0, 5).join("; ")}` : "");
}

// ---------------------------------------------------------------- TRADE

async function maybeOpenTrade(
  db: SupabaseClient, s: Settings, m: Record<string, unknown>, evaluationId: number, posterior: number,
): Promise<string> {
  if (s.kill_switch) return "noodstop staat aan";
  if (s.mode === "live") return "live handelen is nog niet ingebouwd";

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
  if (pSide - entry < s.min_edge) return "na de spread is het verschil te klein";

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
  const out: Record<string, string> = {};

  for (const j of job === "all" ? ["sync", "news"] : [job]) {
    try {
      out[j] = j === "sync" ? await jobSync(db, s) : j === "news" ? await jobNews(db, s) : "onbekende taak";
      await log(db, j, true, out[j]);
    } catch (e) {
      out[j] = `FOUT: ${e instanceof Error ? e.message : String(e)}`;
      await log(db, j, false, out[j]);
    }
  }
  return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
});
