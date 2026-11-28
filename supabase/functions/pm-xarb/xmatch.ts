// Markten koppelen tussen Polymarket en Kalshi.
// Stap 1 (geen AI): tekst normaliseren, zeldzame woorden vergelijken, drempelbedragen en datums moeten kloppen.
// Stap 2 (AI): de contractvoorwaarden naast elkaar leggen. De AI stelt alleen voor; een koppeling wordt
//              pas 'ai_checked' als ALLE punten kloppen, en 'approved' alleen door de eigenaar zelf.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { askJson, Budget, hasKey } from "./ai.ts";
import type { Agent } from "./agent.ts";
import { short } from "./agent.ts";
import { gammaGet, normalizeMarket, NormMarket, parseArr } from "./polymarket.ts";
import { kalshiMarket, kalshiSeries, seriesOf } from "./kalshi.ts";
import { numbersOf, sameNum, tokensOf } from "./text.ts";

/** Haalt Polymarket-markten op die binnen `days` dagen sluiten (top 500 op volume). */
async function pmCandidates(days: number): Promise<NormMarket[]> {
  const now = Date.now();
  const endMax = new Date(now + days * 86400_000).toISOString();
  const endMin = new Date(now + 3600_000).toISOString();
  const out: NormMarket[] = [];
  for (let offset = 0; offset < 500; offset += 100) { // Gamma geeft max 100 per verzoek
    const raw = await gammaGet(`/markets?active=true&closed=false&limit=100&offset=${offset}&order=volume24hr&ascending=false` +
      `&end_date_min=${endMin}&end_date_max=${endMax}`);
    out.push(...raw.map(normalizeMarket).filter((m): m is NormMarket => !!m && !m.closed && !!m.yes_token_id && !!m.end_date));
    if (raw.length < 100) break;
  }
  return out;
}

/**
 * Stap 1: kandidaat-koppelingen zoeken zonder AI. Het zware zoekwerk doet de database (zoekindex op Kalshi-markten);
 * hier wordt alleen nagerekend: genoeg gedeelde woorden aan BEIDE kanten, en drempelbedragen moeten gelijk zijn.
 */
export async function findCandidates(db: SupabaseClient, days: number, agent: Agent): Promise<string> {
  const pm = await pmCandidates(days);
  const { count } = await db.from("pm_kalshi_markets").select("ticker", { count: "exact", head: true });
  if (!pm.length || !count) return `koppelen: ${pm.length} Polymarket, ${count ?? 0} Kalshi (te weinig data)`;
  await agent.step(`Zoekt dezelfde markten: ${pm.length} Polymarket × ${count} Kalshi`);

  const items = pm.map((m) => {
    const pt = tokensOf(`${m.question} ${m.outcome_yes !== "Yes" ? `${m.outcome_yes} ${m.outcome_no}` : ""}`);
    return { m, pt, pn: numbersOf(m.question) };
  }).filter((x) => x.pt.length >= 2);
  const byId = new Map(items.map((x) => [x.m.id, x]));

  const best = new Map<string, { ticker: string; score: number; title: string; end: string }[]>();
  for (let i = 0; i < items.length; i += 100) {
    const chunk = items.slice(i, i + 100).map((x) => ({ id: x.m.id, q: x.pt.join(" | "), end: x.m.end_date }));
    const { data, error } = await db.rpc("pm_kalshi_match", { items: chunk, max_hours: 72, per: 5 });
    if (error) throw new Error(`zoekindex: ${error.message}`);
    for (const r of (data ?? []) as { pm_id: string; ticker: string; title: string | null; yes_sub_title: string | null; search_text: string | null; end_ts: string }[]) {
      const x = byId.get(r.pm_id);
      if (!x) continue;
      const kt = (r.search_text ?? "").split(" ").filter(Boolean);
      const shared = x.pt.filter((t) => kt.includes(t));
      if (shared.length < 2 || !kt.length) continue;
      const score = (shared.length / x.pt.length + shared.length / kt.length) / 2;
      if (score < 0.45) continue;
      const kn = numbersOf(`${r.title ?? ""} ${r.yes_sub_title ?? ""}`);
      if (x.pn.length && kn.length && !x.pn.some((a) => kn.some((b) => sameNum(a, b)))) continue; // ander drempelbedrag
      const l = best.get(r.pm_id) ?? [];
      l.push({ ticker: r.ticker, score, title: `${r.title ?? ""}${r.yes_sub_title ? ` — ${r.yes_sub_title}` : ""}`, end: r.end_ts });
      best.set(r.pm_id, l);
    }
  }
  const rows: Record<string, unknown>[] = [];
  for (const [id, list] of best) {
    const x = byId.get(id)!;
    for (const c of list.sort((a, b) => b.score - a.score).slice(0, 3)) {
      rows.push({
        polymarket_market_id: id, kalshi_market_id: c.ticker, matching_score: Math.round(c.score * 1000) / 1000,
        pm_question: x.m.question, kalshi_title: c.title.slice(0, 300), pm_end: x.m.end_date, kalshi_close: c.end,
      });
    }
  }
  let added = 0;
  for (let i = 0; i < rows.length; i += 300) {
    const { data } = await db.from("pm_cross_markets")
      .upsert(rows.slice(i, i + 300), { onConflict: "polymarket_market_id,kalshi_market_id", ignoreDuplicates: true })
      .select("id");
    added += data?.length ?? 0;
  }
  if (added) await agent.log("xarb", `${added} nieuwe mogelijke koppelingen gevonden tussen Polymarket en Kalshi (nog te controleren)`);
  return `koppelen: ${pm.length} Polymarket × ${count} Kalshi → ${rows.length} kandidaten (${added} nieuw)`;
}

type Check = { ok: boolean; note: string };
type MatchVerdict = {
  same_event: boolean; relation: "same" | "opposite" | "none"; confidence: number;
  checks: { event: Check; outcome: Check; deadline: Check; measurement: Check; source: Check; edge_cases: Check };
  differences: string[]; summary: string;
};

const MATCH_SYSTEM =
  "You are a strict contract analyst comparing two prediction-market contracts on different exchanges for ARBITRAGE. " +
  "A pair is only valid if, in EVERY possible world, the payouts are exactly complementary or exactly identical. " +
  "Any difference in measurement time, price source/index, averaging, rounding, deadline, time zone, tie/draw/overtime/cancellation " +
  "handling, or the precise question makes the pair INVALID. When in doubt, it is invalid. Reply with ONLY a JSON object.";

/** Stap 2: AI legt de contractvoorwaarden naast elkaar (alleen voor de beste kandidaten, binnen budget). */
export async function aiCheckCandidates(
  db: SupabaseClient, s: Record<string, any>, budget: Budget, agent: Agent, deadline: () => number, // eslint-disable-line @typescript-eslint/no-explicit-any
): Promise<string> {
  if (!hasKey()) return "AI-sleutel ontbreekt";
  const limit = Number(s.xa_ai_checks_per_run ?? 6);
  // apart dagplafond voor deze controles, zodat de nieuwsbot altijd AI-budget overhoudt
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const { data: used } = await db.from("pm_ai_usage").select("cost_usd").eq("purpose", "match").gte("created_at", today.toISOString());
  let matchSpent = (used ?? []).reduce((a, u) => a + Number(u.cost_usd), 0);
  const matchCap = Number(s.xa_ai_daily_usd ?? 0.5);
  if (matchSpent >= matchCap) return `AI-controle: dagplafond $${matchCap.toFixed(2)} bereikt`;
  const { data: cands } = await db.from("pm_cross_markets").select("*")
    .eq("matching_status", "candidate").is("checked_at", null).gt("pm_end", new Date().toISOString())
    .order("matching_score", { ascending: false }).limit(limit * 3);
  if (!cands?.length) return "geen kandidaten om te controleren";

  // eerst zonder AI: einddatums te ver uit elkaar = meteen afwijzen
  const maxDiff = Number(s.xa_max_deadline_diff_hours ?? 24);
  const todo: typeof cands = [];
  for (const c of cands) {
    const diffH = Math.abs(Date.parse(c.pm_end) - Date.parse(c.kalshi_close)) / 3600_000;
    if (!Number.isFinite(diffH) || diffH > maxDiff) {
      await db.from("pm_cross_markets").update({
        matching_status: "rejected", checked_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        matching_reason: `Einddatums verschillen ${Number.isFinite(diffH) ? diffH.toFixed(1) : "?"} uur (max ${maxDiff})`,
        contract_validation: { deadline_diff_hours: Number.isFinite(diffH) ? diffH : null },
      }).eq("id", c.id);
    } else if (todo.length < limit) todo.push(c);
  }
  if (!todo.length) return "kandidaten afgewezen op einddatum";

  const ids = [...new Set(todo.map((c) => c.polymarket_market_id))];
  const pmRaw = (await gammaGet(`/markets?${ids.map((id) => `id=${id}`).join("&")}`)) as Record<string, any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  const pmById = new Map(pmRaw.map((m) => [String(m.id), m]));
  // volledige Kalshi-regels live ophalen (worden niet in de database bewaard)
  const ks = (await Promise.all(todo.map((c) => kalshiMarket(c.kalshi_market_id).catch(() => null))))
    .filter(Boolean).map((m) => ({ ...m, series_ticker: seriesOf(m.event_ticker) }));
  const kBy = new Map(ks.map((k) => [String(k.ticker), k]));
  const serTickers = [...new Set(ks.map((k) => k.series_ticker).filter(Boolean))] as string[];
  const { data: serKnown } = await db.from("pm_kalshi_series").select("ticker, settlement_sources").in("ticker", serTickers);
  const serBy = new Map((serKnown ?? []).map((x) => [x.ticker as string, x]));
  for (const t of serTickers.filter((t) => !serBy.has(t))) {
    const row = await kalshiSeries(t).catch(() => null);
    if (row) { await db.from("pm_kalshi_series").upsert(row, { onConflict: "ticker" }); serBy.set(t, row); }
  }

  let ok = 0, rej = 0;
  for (const c of todo) {
    if (deadline() < 20_000) break;
    if (!budget.canDeep(0.03) || matchSpent + 0.02 > matchCap) { await agent.log("info", "Koppelingen controleren gepauzeerd: AI-budget voor vandaag bijna op"); break; }
    const p = pmById.get(c.polymarket_market_id), k = kBy.get(c.kalshi_market_id);
    if (!p || !k) continue;
    const outcomes = parseArr(p.outcomes);
    await agent.step(`Controleert contractvoorwaarden: ${short(String(p.question), 50)}`);
    const prompt = `POLYMARKET contract
Question: ${p.question}
Outcome 1 (call it PM-A): "${outcomes[0]}"   Outcome 2 (PM-B): "${outcomes[1]}"
End date: ${p.endDate}
Resolution source: ${p.resolutionSource || "(not given)"}
Rules: ${String(p.description ?? "").slice(0, 2500)}

KALSHI contract
Market: ${k.title ?? ""}${k.yes_sub_title ? ` — YES means: ${k.yes_sub_title}` : ""}
Close time: ${k.close_time}   Expected expiration: ${k.expected_expiration_time ?? "?"}
Settlement sources: ${JSON.stringify(serBy.get(k.series_ticker)?.settlement_sources ?? null)}
Rules (primary): ${k.rules_primary ?? ""}
Rules (secondary): ${String(k.rules_secondary ?? "").slice(0, 1500)}

Decide whether these two contracts settle on EXACTLY the same event so that an arbitrage is risk-free.
relation = "same" if PM-A happens exactly when Kalshi YES happens (in every world);
relation = "opposite" if PM-A happens exactly when Kalshi NO happens (in every world — e.g. no draw possible);
otherwise "none".
Return JSON: {"same_event": bool, "relation": "same"|"opposite"|"none", "confidence": 0..1,
"checks": {"event": {"ok": bool, "note": str}, "outcome": {...}, "deadline": {...}, "measurement": {...}, "source": {...}, "edge_cases": {...}},
"differences": [short strings], "summary": "one sentence"}`;
    try {
      const { data, cost } = await askJson<MatchVerdict>(db, budget, { model: s.deep_model, purpose: "match", system: MATCH_SYSTEM, prompt, maxTokens: 1400 });
      matchSpent += cost;
      const v = data;
      if (!v || !v.checks) {
        // onleesbaar antwoord: één keer opnieuw proberen in een volgende ronde, daarna afwijzen
        const tries = Number((c.contract_validation as { attempts?: number } | null)?.attempts ?? 0) + 1;
        await db.from("pm_cross_markets").update({
          matching_status: tries >= 2 ? "rejected" : "candidate", checked_at: tries >= 2 ? new Date().toISOString() : null,
          matching_reason: tries >= 2 ? "AI gaf twee keer geen bruikbaar antwoord" : "AI-antwoord onleesbaar, volgende ronde opnieuw",
          contract_validation: { attempts: tries }, updated_at: new Date().toISOString(),
        }).eq("id", c.id);
        continue;
      }
      const checks = v?.checks ?? null;
      const allOk = !!checks && ["event", "outcome", "deadline", "measurement", "source", "edge_cases"]
        .every((key) => (checks as Record<string, Check>)[key]?.ok === true);
      const conf = Number(v?.confidence ?? 0);
      const coreOk = !!checks && ["event", "outcome", "deadline", "measurement", "source"]
        .every((key) => (checks as Record<string, Check>)[key]?.ok === true);
      const strict = v.same_event === true && (v.relation === "same" || v.relation === "opposite") &&
        allOk && conf >= Number(s.xa_match_min_confidence ?? 0.9) && !(v.differences ?? []).length;
      // optioneel (standaard uit): alleen de uitzonderingsregels (uitstel/afgelasting) verschillen
      const lenient = !strict && !!s.xa_allow_edge_case_diff && (v.relation === "same" || v.relation === "opposite") &&
        coreOk && checks?.edge_cases?.ok === false && conf >= Number(s.xa_match_min_confidence ?? 0.9) - 0.15;
      const pass = strict || lenient;
      await db.from("pm_cross_markets").update({
        matching_status: pass ? "ai_checked" : "rejected",
        relation: v && v.relation !== "none" ? v.relation : null,
        matching_confidence: Number.isFinite(conf) ? conf : null,
        matching_reason: (lenient ? "⚠ RISICO: uitzonderingsregels verschillen (uitstel/afgelasting). " : "") +
          String(v?.summary ?? "").slice(0, 500) +
          (v?.differences?.length ? ` Verschillen: ${v.differences.join("; ").slice(0, 400)}` : ""),
        contract_validation: { checks, differences: v?.differences ?? [], ai_model: s.deep_model, lenient,
          deadline_diff_hours: Math.abs(Date.parse(c.pm_end) - Date.parse(c.kalshi_close)) / 3600_000 },
        checked_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }).eq("id", c.id);
      if (pass) {
        ok++;
        await agent.log("xarb", `Markt gekoppeld (AI-gecontroleerd, ${Math.round(conf * 100)}%${lenient ? ", ⚠ uitzonderingsregels verschillen" : ""}): "${short(String(p.question), 60)}" ↔ ` +
          `Kalshi "${short(`${k.title ?? ""} ${k.yes_sub_title ?? ""}`, 50)}". Wacht op jouw goedkeuring voor 'gegarandeerd'.`);
      } else {
        rej++;
        await agent.log("xarb", `Koppeling afgekeurd: "${short(String(p.question), 50)}" — ${short(String(v?.differences?.[0] ?? v?.summary ?? "onzeker"), 90)}`);
      }
    } catch (e) {
      await agent.log("error", `Koppeling controleren mislukt: ${String(e).slice(0, 120)}`);
    }
  }
  return `AI-controle: ${ok} goedgekeurd, ${rej} afgekeurd`;
}
