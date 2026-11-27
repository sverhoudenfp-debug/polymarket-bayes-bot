// Terugblik: rekent nieuws van de afgelopen 3 dagen na tegen de echte prijsgeschiedenis.
// Zo heeft de bot meteen honderden leervoorbeelden in plaats van dagen te moeten wachten.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { askJson, Budget, hasKey } from "./ai.ts";
import { Agent, pct, short } from "./agent.ts";
import { bayesUpdate } from "./bayes.ts";
import { ASK, cleanVerdict, SYSTEM } from "./prompts.ts";
import { bingNews, googleNews, NewsItem, titleKey } from "./sources.ts";

type Point = { t: number; p: number };

async function priceHistory(tokenId: string): Promise<Point[]> {
  const now = Math.floor(Date.now() / 1000);
  try {
    const r = await fetch(`https://clob.polymarket.com/prices-history?market=${tokenId}&startTs=${now - 4 * 86400}&endTs=${now}&fidelity=10`);
    if (!r.ok) return [];
    const j = await r.json();
    return (j?.history ?? []).map((x: { t: number; p: number }) => ({ t: Number(x.t), p: Number(x.p) }))
      .filter((x: Point) => Number.isFinite(x.t) && Number.isFinite(x.p)).sort((a: Point, b: Point) => a.t - b.t);
  } catch {
    return [];
  }
}

/** Laatste prijs op of vóór moment t (mag max `maxGap` seconden oud zijn). */
function priceBefore(h: Point[], t: number, maxGap = 7200): number | null {
  let best: Point | null = null;
  for (const x of h) { if (x.t <= t) best = x; else break; }
  return best && t - best.t <= maxGap ? best.p : null;
}
/** Eerste prijs op of na moment t (binnen `maxGap` seconden). */
function priceAfter(h: Point[], t: number, maxGap = 7200): number | null {
  const x = h.find((p) => p.t >= t);
  return x && x.t - t <= maxGap ? x.p : null;
}

export async function jobBackfill(db: SupabaseClient, model: string, budget: Budget, agent: Agent): Promise<string> {
  if (!hasKey()) return "AI-sleutel ontbreekt";
  const { data: markets } = await db.from("pm_markets").select("*")
    .eq("watching", true).is("backfilled_at", null).not("yes_token_id", "is", null).limit(5);
  if (!markets?.length) return "alle gevolgde markten zijn al nagerekend";

  let total = 0;
  const t0 = Date.now();
  for (const m of markets) {
    if (!budget.canSpend(0.01)) { await agent.log("info", "Terugblik gepauzeerd: dagbudget bijna op"); break; }
    if (Date.now() - t0 > 90_000) break; // rest in de volgende ronde (functie-tijdslimiet)
    await agent.step(`Terugblik: ${short(m.question, 60)}`);

    const history = await priceHistory(m.yes_token_id);
    const queries: string[] = (m.search_queries?.length ? m.search_queries : [m.search_query || m.question]).slice(0, 2);
    const found = (await Promise.all(queries.flatMap((q) => [
      googleNews(q, "3d", 40).catch(() => [] as NewsItem[]),
      bingNews(q).catch(() => [] as NewsItem[]),
    ]))).flat();

    const nowS = Date.now() / 1000;
    const seen = new Set<string>();
    const usable = found
      .map((n) => ({ ...n, ts: n.published_at ? Date.parse(n.published_at) / 1000 : NaN, key: titleKey(n.title) }))
      .filter((n) => Number.isFinite(n.ts) && n.ts < nowS - 7 * 3600 && n.ts > nowS - 72 * 3600)
      .filter((n) => n.key && !seen.has(n.key) && seen.add(n.key))
      .sort((a, b) => a.ts - b.ts);
    // maximaal 10 momenten, verspreid over de periode
    const step = Math.max(1, Math.ceil(usable.length / 10));
    const picks = usable.filter((_, i) => i % step === 0).slice(0, 10);

    let done = 0;
    for (let i = 0; i < picks.length; i += 5) {
      await Promise.all(picks.slice(i, i + 5).map(async (n) => {
        const p0 = priceBefore(history, n.ts);
        const p1 = priceAfter(history, n.ts + 3600);
        const p6 = priceAfter(history, n.ts + 6 * 3600, 3 * 3600);
        if (p0 === null || p1 === null || p0 < 0.02 || p0 > 0.98) return;

        await db.from("pm_news").upsert({
          market_id: m.id, title: n.title, url: n.url, source: n.source, source_type: n.source_type,
          published_at: n.published_at, snippet: n.snippet, title_key: n.key, evaluated: true,
        }, { onConflict: "market_id,title_key", ignoreDuplicates: true });
        const { data: row } = await db.from("pm_news").select("id").eq("market_id", m.id).eq("title_key", n.key).single();

        const prompt = `Market question: ${m.question}
Resolution details: ${(m.description ?? "").slice(0, 1200)}
Market end date: ${m.end_date ?? "unknown"}
Market probability of YES at this moment: ${p0.toFixed(3)}
Now (UTC): ${n.published_at}

Evidence (headline): "${n.title}"
${n.snippet ? `Snippet: ${n.snippet}\n` : ""}Source: ${n.source ?? n.source_type} (${n.source_type})
Published (UTC): ${n.published_at}

${ASK}`;
        try {
          const { data, cost } = await askJson(db, budget, { model, purpose: "backtest", system: SYSTEM, prompt, maxTokens: 350 });
          const v = cleanVerdict(data);
          if (!v) return;
          const rawLr = v.relevant ? v.p_e_given_h / v.p_e_given_not_h : 1;
          const posterior = bayesUpdate(p0, rawLr);
          await db.from("pm_evaluations").insert({
            market_id: m.id, news_id: row?.id ?? null, category: m.category, stage: "screen", backtest: true,
            relevant: v.relevant, priced_in: v.priced_in, prior: p0,
            raw_lr: Math.round(rawLr * 1000) / 1000, k_used: 1, likelihood_ratio: Math.round(rawLr * 1000) / 1000,
            posterior: Math.round(posterior * 10000) / 10000, edge: Math.round((posterior - p0) * 10000) / 10000,
            reasoning: v.reasoning, model, cost_usd: cost,
            price_1h: p1, price_6h: p6, created_at: n.published_at,
          });
          done++;
          if (v.relevant && Math.abs(posterior - p0) >= 0.03) {
            const later = p6 ?? p1;
            const right = Math.sign(posterior - p0) === Math.sign(later - p0);
            await agent.log("backtest",
              `${right ? "✓" : "✗"} ${short(n.title, 60)} → voorspeld ${pct(p0)}→${pct(posterior)}, werkelijk ${pct(later)}`,
              { market_id: m.id, url: n.url });
          }
        } catch (e) {
          await agent.log("error", `Terugblik-fout: ${String(e).slice(0, 120)}`);
        }
      }));
    }
    total += done;
    await db.from("pm_markets").update({ backfilled_at: new Date().toISOString() }).eq("id", m.id);
    await agent.log("backtest", `Terugblik klaar voor "${short(m.question, 55)}": ${done} momenten nagerekend`, { market_id: m.id });
  }
  return `terugblik: ${total} historische voorbeelden toegevoegd (${markets.length} markten)`;
}
