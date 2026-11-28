// Markten koppelen tussen Polymarket en Kalshi.
// Stap 1 (geen AI): tekst normaliseren, zeldzame woorden vergelijken, drempelbedragen en datums moeten kloppen.
// Stap 2 (AI): de contractvoorwaarden naast elkaar leggen. De AI stelt alleen voor; een koppeling wordt
//              pas 'ai_checked' als ALLE punten kloppen, en 'approved' alleen door de eigenaar zelf.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { askJson, Budget, hasKey } from "./ai.ts";
import type { Agent } from "./agent.ts";
import { short } from "./agent.ts";
import { gammaGet, normalizeMarket, NormMarket, parseArr } from "./polymarket.ts";

const STOP = new Set(("a an the of to in on at by for and or if is be will won wins win does do did has have " +
  "this that market resolve resolves resolved yes no than any its it as with from after before during between " +
  "who what which when where how more less above below over under least most reach hit end date time et pm am " +
  "et utc eastern contract outcome event per being been are was were not otherwise according official source " +
  "data first final result results value price close closing day days week month year").split(/\s+/));

const SYN: [RegExp, string][] = [
  [/\bbitcoin\b/g, "btc"], [/\bethereum\b/g, "eth"], [/\bether\b/g, "eth"], [/\bsolana\b/g, "sol"],
  [/\bripple\b/g, "xrp"], [/\bdogecoin\b/g, "doge"], [/\bfederal reserve\b/g, "fed"], [/\bfomc\b/g, "fed"],
  [/\binterest rates?\b/g, "rate"], [/\bu\.s\.a?\.?/g, "us"], [/\bunited states\b/g, "us"],
  [/\bbasis points?\b/g, "bps"], [/\bbp\b/g, "bps"], [/\bs&p ?500\b/g, "spx"], [/\bnasdaq[- ]?100\b/g, "ndx"],
  [/\bdonald trump\b/g, "trump"], [/\bpresident trump\b/g, "trump"],
  [/\b(decrease|lower|reduce|cuts)\b/g, "cut"], [/\b(increase|raise|hikes)\b/g, "hike"],
  [/\bjanuary\b/g, "jan"], [/\bfebruary\b/g, "feb"], [/\bmarch\b/g, "mar"], [/\bapril\b/g, "apr"], [/\bjune\b/g, "jun"],
  [/\bjuly\b/g, "jul"], [/\baugust\b/g, "aug"], [/\bseptember\b/g, "sep"], [/\bsept\b/g, "sep"], [/\boctober\b/g, "oct"],
  [/\bnovember\b/g, "nov"], [/\bdecember\b/g, "dec"],
];

function norm(s: string): string {
  let x = ` ${s.toLowerCase()} `;
  for (const [re, to] of SYN) x = x.replace(re, to);
  return x;
}

export function tokensOf(s: string): string[] {
  return [...new Set(norm(s).replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP.has(t) && !/^\d+$/.test(t)))];
}

/** Drempelachtige getallen: "$100,000", "100k", "4.25%", "60,500". Jaartallen en dagnummers tellen niet mee. */
export function numbersOf(s: string): number[] {
  const out: number[] = [];
  for (const m of s.toLowerCase().matchAll(/(\$)?\s?(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?(k|m|b|%|bps)?/g)) {
    let v = parseFloat(m[2].replace(/,/g, ""));
    const unit = m[3];
    if (unit === "k") v *= 1e3; else if (unit === "m") v *= 1e6; else if (unit === "b") v *= 1e9;
    const money = !!m[1] || !!unit || m[2].includes(",") || m[2].includes(".");
    if (!money && (v <= 31 || (v >= 2020 && v <= 2040))) continue; // dag of jaartal
    if (Number.isFinite(v)) out.push(v);
  }
  return [...new Set(out)];
}
const sameNum = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.011, Math.abs(a) * 0.001);

type KRow = {
  ticker: string; title: string | null; yes_sub_title: string | null; rules_primary: string | null;
  close_time: string | null; expected_expiration_time: string | null;
};
const kEnd = (k: KRow) => k.expected_expiration_time ?? k.close_time;
const kText = (k: KRow) => `${k.title ?? ""} ${k.yes_sub_title ?? ""}`;

/** Haalt Polymarket-markten op die binnen `days` dagen sluiten (top op volume, max 2 pagina's van 500). */
async function pmCandidates(days: number): Promise<NormMarket[]> {
  const now = Date.now();
  const endMax = new Date(now + days * 86400_000).toISOString();
  const endMin = new Date(now + 3600_000).toISOString();
  const out: NormMarket[] = [];
  for (const offset of [0, 500]) {
    const raw = await gammaGet(`/markets?active=true&closed=false&limit=500&offset=${offset}&order=volume24hr&ascending=false` +
      `&end_date_min=${endMin}&end_date_max=${endMax}`);
    out.push(...raw.map(normalizeMarket).filter((m): m is NormMarket => !!m && !m.closed && !!m.yes_token_id && !!m.end_date));
    if (raw.length < 500) break;
  }
  return out;
}

/** Stap 1: kandidaat-koppelingen zoeken zonder AI. */
export async function findCandidates(db: SupabaseClient, days: number, agent: Agent): Promise<string> {
  const pm = await pmCandidates(days);
  const until = new Date(Date.now() + days * 86400_000).toISOString();
  const krows: KRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data } = await db.from("pm_kalshi_markets")
      .select("ticker, title, yes_sub_title, rules_primary, close_time, expected_expiration_time")
      .lte("close_time", new Date(Date.now() + (days + 14) * 86400_000).toISOString())
      .order("ticker").range(from, from + 999);
    krows.push(...((data ?? []) as KRow[]));
    if (!data || data.length < 1000) break;
  }
  if (!pm.length || !krows.length) return `koppelen: ${pm.length} Polymarket, ${krows.length} Kalshi (te weinig data)`;
  await agent.step(`Zoekt dezelfde markten: ${pm.length} Polymarket × ${krows.length} Kalshi`);

  // zeldzaamheid van woorden in de Kalshi-collectie
  const kTok = krows.map((k) => tokensOf(kText(k)));
  const kNum = krows.map((k) => numbersOf(kText(k)));
  const df = new Map<string, number>();
  for (const ts of kTok) for (const t of ts) df.set(t, (df.get(t) ?? 0) + 1);
  const N = krows.length;
  const idf = (t: string) => Math.log((N + 1) / ((df.get(t) ?? 0) + 1));
  const index = new Map<string, number[]>();
  kTok.forEach((ts, i) => { for (const t of ts) { if ((df.get(t) ?? 0) <= N * 0.03) { const l = index.get(t) ?? []; l.push(i); index.set(t, l); } } });

  const rows: Record<string, unknown>[] = [];
  for (const m of pm) {
    const text = `${m.question} ${m.outcome_yes !== "Yes" ? `${m.outcome_yes} ${m.outcome_no}` : ""}`;
    const pt = tokensOf(text);
    const pn = numbersOf(m.question);
    const totalW = pt.reduce((a, t) => a + idf(t), 0);
    if (totalW <= 0) continue;
    const hits = new Map<number, number>();
    for (const t of pt) for (const i of index.get(t) ?? []) hits.set(i, (hits.get(i) ?? 0) + 1);
    const scored: { i: number; score: number }[] = [];
    for (const [i, c] of hits) {
      if (c < 2) continue;
      const k = krows[i];
      const ke = kEnd(k);
      if (!ke || Math.abs(Date.parse(ke) - Date.parse(m.end_date!)) > 72 * 3600_000) continue;
      // drempelbedragen moeten overeenkomen als beide er een noemen
      if (pn.length && kNum[i].length && !pn.some((a) => kNum[i].some((b) => sameNum(a, b)))) continue;
      const shared = pt.filter((t) => kTok[i].includes(t));
      const score = shared.reduce((a, t) => a + idf(t), 0) / totalW;
      if (score >= 0.45) scored.push({ i, score });
    }
    scored.sort((a, b) => b.score - a.score);
    for (const { i, score } of scored.slice(0, 3)) {
      const k = krows[i];
      rows.push({
        polymarket_market_id: m.id, kalshi_market_id: k.ticker, matching_score: Math.round(score * 1000) / 1000,
        pm_question: m.question, kalshi_title: `${k.title ?? ""}${k.yes_sub_title ? ` — ${k.yes_sub_title}` : ""}`.slice(0, 300),
        pm_end: m.end_date, kalshi_close: kEnd(k),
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
  return `koppelen: ${pm.length} Polymarket × ${krows.length} Kalshi → ${rows.length} kandidaten (${added} nieuw)`;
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
  const { data: ks } = await db.from("pm_kalshi_markets").select("*").in("ticker", todo.map((c) => c.kalshi_market_id));
  const kBy = new Map((ks ?? []).map((k) => [k.ticker as string, k]));
  const { data: ser } = await db.from("pm_kalshi_series").select("ticker, settlement_sources")
    .in("ticker", [...new Set((ks ?? []).map((k) => k.series_ticker).filter(Boolean))]);
  const serBy = new Map((ser ?? []).map((x) => [x.ticker as string, x]));

  let ok = 0, rej = 0;
  for (const c of todo) {
    if (deadline() < 20_000) break;
    if (!budget.canDeep(0.03)) { await agent.log("info", "Koppelingen controleren gepauzeerd: AI-budget bijna op"); break; }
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
      const { data } = await askJson<MatchVerdict>(db, budget, { model: s.deep_model, purpose: "match", system: MATCH_SYSTEM, prompt, maxTokens: 700 });
      const v = data;
      const checks = v?.checks ?? null;
      const allOk = !!checks && ["event", "outcome", "deadline", "measurement", "source", "edge_cases"]
        .every((key) => (checks as Record<string, Check>)[key]?.ok === true);
      const conf = Number(v?.confidence ?? 0);
      const pass = !!v && v.same_event === true && (v.relation === "same" || v.relation === "opposite") &&
        allOk && conf >= Number(s.xa_match_min_confidence ?? 0.9) && !(v.differences ?? []).length;
      await db.from("pm_cross_markets").update({
        matching_status: pass ? "ai_checked" : "rejected",
        relation: v && v.relation !== "none" ? v.relation : null,
        matching_confidence: Number.isFinite(conf) ? conf : null,
        matching_reason: String(v?.summary ?? "geen bruikbaar AI-antwoord").slice(0, 500) +
          (v?.differences?.length ? ` Verschillen: ${v.differences.join("; ").slice(0, 400)}` : ""),
        contract_validation: { checks, differences: v?.differences ?? [], ai_model: s.deep_model,
          deadline_diff_hours: Math.abs(Date.parse(c.pm_end) - Date.parse(c.kalshi_close)) / 3600_000 },
        checked_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }).eq("id", c.id);
      if (pass) {
        ok++;
        await agent.log("xarb", `Markt gekoppeld (AI-gecontroleerd, ${Math.round(conf * 100)}%): "${short(String(p.question), 60)}" ↔ ` +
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
