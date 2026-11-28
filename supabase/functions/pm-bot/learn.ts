// Het leersysteem: kijkt terug naar eigen inschattingen en stelt zichzelf bij
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { Budget, askJson } from "./ai.ts";
import type { Agent } from "./agent.ts";

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const clamp = (p: number) => Math.min(0.99, Math.max(0.01, p));

export type Calib = { k: number; min_edge: number | null };

/** Geleerde instellingen per categorie (met 'all' als terugval). */
export async function loadCalibration(db: SupabaseClient): Promise<Map<string, Calib>> {
  const { data } = await db.from("pm_calibration").select("category, k, n, min_edge");
  const map = new Map<string, Calib>();
  for (const r of data ?? []) map.set(r.category, { k: Number(r.k), min_edge: r.min_edge === null ? null : Number(r.min_edge) });
  return map;
}

export function calibFor(map: Map<string, Calib>, category: string | null): Calib {
  return map.get(category ?? "other") ?? map.get("all") ?? { k: 1, min_edge: null };
}

type EvalRow = {
  category: string | null; prior: number; raw_lr: number;
  price_1h: number | null; price_6h: number | null; outcome: number | null;
};

/** Beste beschikbare "waarheid": echte afloop > prijs na 6 uur > prijs na 1 uur. */
function targetOf(r: { outcome: number | null; price_6h: number | null; price_1h: number | null }) {
  if (r.outcome !== null) return { t: Number(r.outcome), w: 2 };
  if (r.price_6h !== null) return { t: Number(r.price_6h), w: 1 };
  if (r.price_1h !== null) return { t: Number(r.price_1h), w: 0.5 };
  return null;
}

/** Zoekt de demping k waarbij onze kansen het dichtst bij de werkelijkheid kwamen. */
function fitK(rows: EvalRow[]) {
  const pts = rows.flatMap((r) => {
    const tg = targetOf(r);
    return tg ? [{
      lp: logit(clamp(Number(r.prior))),
      ll: Math.log(Math.min(20, Math.max(0.05, Number(r.raw_lr)))),
      prior: Number(r.prior),
      target: tg.t,
      w: tg.w,
    }] : [];
  });
  const wsum = pts.reduce((a, p) => a + p.w, 0) || 1;
  const errFor = (k: number) => pts.reduce((a, p) => a + p.w * (sigmoid(p.lp + k * p.ll) - p.target) ** 2, 0) / wsum;

  let best = 1, bestErr = Infinity;
  for (let k = 0; k <= 1.5 + 1e-9; k += 0.05) {
    const e = errFor(k);
    if (e < bestErr - 1e-12) { bestErr = e; best = Math.round(k * 100) / 100; }
  }
  const errMarket = pts.reduce((a, p) => a + p.w * (p.prior - p.target) ** 2, 0) / wsum;

  let hits = 0, tries = 0;
  for (const p of pts) {
    const pred = sigmoid(p.lp + best * p.ll);
    if (Math.abs(pred - p.prior) < 0.02 || Math.abs(p.target - p.prior) < 0.005) continue;
    tries++;
    if (Math.sign(pred - p.prior) === Math.sign(p.target - p.prior)) hits++;
  }
  return { k: best, errBot: bestErr, errMarket, hitRate: tries ? hits / tries : null, n: pts.length };
}

export async function jobLearn(
  db: SupabaseClient, budget: Budget, baseMinEdge: number, deepModel: string,
  refreshMarket: (id: string) => Promise<void>, agent: Agent,
): Promise<string> {
  // 1. afloop ophalen voor markten waarvan de einddatum voorbij is
  await agent.step("Uitslagen ophalen van afgelopen markten");
  // roulerend (oudste update eerst), zodat markten die lang onbeslist blijven de rest niet blokkeren
  const { data: pendingMarkets } = await db.from("pm_markets").select("id")
    .is("resolved_outcome", null).lt("end_date", new Date().toISOString())
    .gt("end_date", new Date(Date.now() - 21 * 86400_000).toISOString())
    .order("updated_at", { ascending: true }).limit(15);
  for (const m of pendingMarkets ?? []) await refreshMarket(m.id);

  // 2. prijzen 1 en 6 uur na elke inschatting invullen
  await agent.step("Kijken wat de markt deed na eerdere inschattingen");
  await db.rpc("pm_fill_outcomes");

  // 3. per categorie de beste demping k en drempel bepalen
  await agent.step("Eigen nauwkeurigheid per categorie berekenen");
  const since = new Date(Date.now() - 60 * 86400_000).toISOString();
  const { data: evals } = await db.from("pm_evaluations")
    .select("category, prior, raw_lr, price_1h, price_6h, outcome")
    .eq("relevant", true).not("raw_lr", "is", null).neq("raw_lr", 1)
    .or("price_1h.not.is.null,price_6h.not.is.null,outcome.not.is.null")
    .gte("created_at", since).order("created_at", { ascending: false }).limit(1000);
  const rows = (evals ?? []) as EvalRow[];

  const { data: trades } = await db.from("pm_trades")
    .select("stake_usd, pnl_usd, pm_evaluations(category)").neq("status", "open");

  const cats = new Set<string>(["all", ...rows.map((r) => r.category ?? "other")]);
  const out: string[] = [];
  const global = rows.length >= 10 ? fitK(rows) : null;
  const { data: before } = await db.from("pm_calibration").select("category, k");
  const oldK = new Map((before ?? []).map((b) => [b.category as string, Number(b.k)]));

  for (const cat of cats) {
    const sub = cat === "all" ? rows : rows.filter((r) => (r.category ?? "other") === cat);
    const fit = sub.length >= 6 ? fitK(sub) : null;
    // weinig voorbeelden? dan trekken we het resultaat richting het algemene beeld (voorkomt toevalstreffers)
    const kGlobal = global?.k ?? 1;
    const k = fit ? Math.round(((fit.n * fit.k + 10 * kGlobal) / (fit.n + 10)) * 100) / 100 : kGlobal;

    const tr = (trades ?? []).filter((t) =>
      cat === "all" || ((t.pm_evaluations as { category?: string } | null)?.category ?? "other") === cat);
    const stake = tr.reduce((a, t) => a + Number(t.stake_usd), 0);
    const pnl = tr.reduce((a, t) => a + Number(t.pnl_usd ?? 0), 0);
    const roi = stake > 0 ? pnl / stake : null;

    // drempel: verliest een categorie, dan strenger; wint hij, dan iets soepeler
    let minEdge: number | null = null;
    if (tr.length >= 8 && roi !== null) {
      if (tr.length >= 15 && roi < -0.15) minEdge = 1; // categorie uitgezet
      else if (roi < -0.05) minEdge = Math.min(0.25, baseMinEdge * 1.5);
      else if (roi > 0.05) minEdge = Math.max(0.015, baseMinEdge * 0.85);
    }

    await db.from("pm_calibration").upsert({
      category: cat, k, n: fit?.n ?? sub.length,
      hit_rate: fit?.hitRate ?? null, err_bot: fit?.errBot ?? null, err_market: fit?.errMarket ?? null,
      min_edge: minEdge, trades_n: tr.length, roi, updated_at: new Date().toISOString(),
    }, { onConflict: "category" });
    if (fit) {
      out.push(`${cat}: k=${k} (n=${fit.n})`);
      const prev = oldK.get(cat);
      if (prev === undefined || Math.abs(prev - k) >= 0.05) {
        const name = cat === "all" ? "algemeen" : cat;
        await agent.log("learn", `Bijgesteld (${name}): vertrouwen in AI ${Math.round((prev ?? 1) * 100)}% → ${Math.round(k * 100)}% ` +
          `op basis van ${fit.n} voorbeelden, goede richting ${fit.hitRate !== null ? Math.round(fit.hitRate * 100) + "%" : "–"}`);
      }
    }
  }

  // 4. lessen trekken uit de grootste missers (elke 8 uur)
  await agent.step("Lessen trekken uit eigen fouten");
  const lessonMsg = await maybeWriteLessons(db, budget, deepModel, agent);

  // 5. oud logboek opruimen
  await db.from("pm_activity").delete().lt("created_at", new Date(Date.now() - 3 * 86400_000).toISOString());

  return `kalibratie: ${out.length ? out.join(", ") : `nog te weinig data (${rows.length} voorbeelden)`}. ${lessonMsg}`;
}

async function maybeWriteLessons(db: SupabaseClient, budget: Budget, model: string, agent: Agent): Promise<string> {
  const { data: last } = await db.from("pm_lessons").select("created_at").order("created_at", { ascending: false }).limit(1);
  if (last?.[0] && Date.now() - Date.parse(last[0].created_at) < 8 * 3600_000) return "lessen: recent bijgewerkt.";
  if (!budget.canSpend(0.08)) return "lessen: budget op.";

  const since = new Date(Date.now() - 4 * 86400_000).toISOString();
  const { data } = await db.from("pm_evaluations")
    .select("category, prior, posterior, price_1h, price_6h, outcome, reasoning, stage, pm_news(title, source), pm_markets(question)")
    .eq("relevant", true).or("price_1h.not.is.null,price_6h.not.is.null,outcome.not.is.null").gte("created_at", since).limit(600);
  const ex = (data ?? []).flatMap((e) => {
    const tg = targetOf(e as { outcome: number | null; price_6h: number | null; price_1h: number | null });
    return tg ? [{ ...e, target: tg.t, err: Math.abs(Number(e.posterior) - tg.t), moved: tg.t - Number(e.prior) }] : [];
  });
  if (ex.length < 6) return `lessen: nog te weinig afgeronde voorbeelden (${ex.length}/6).`;

  const worst = [...ex].sort((a, b) => b.err - a.err).slice(0, 12);
  const best = [...ex].filter((e) => Math.sign(Number(e.posterior) - Number(e.prior)) === Math.sign(e.moved) && Math.abs(e.moved) > 0.02)
    .sort((a, b) => Math.abs(b.moved) - Math.abs(a.moved)).slice(0, 6);
  const fmt = (e: typeof ex[number]) => {
    const n = e.pm_news as { title?: string; source?: string } | null;
    const m = e.pm_markets as { question?: string } | null;
    return `- [${e.category ?? "other"}] Market: ${m?.question}\n  News: "${n?.title}" (${n?.source ?? "?"})\n  Price before: ${Number(e.prior).toFixed(2)}, our estimate: ${Number(e.posterior).toFixed(2)}, actual later: ${e.target.toFixed(2)}\n  Our reasoning: ${e.reasoning ?? ""}`;
  };

  const { data: lessons } = await askJson<{ category: string; lesson: string }[]>(db, budget, {
    model, purpose: "lessons", maxTokens: 900,
    system: "You review a prediction-market news trading bot's past estimates and extract short, general, reusable lessons " +
      "that will make its future likelihood-ratio estimates better calibrated. Reply with ONLY a JSON array.",
    prompt: `Biggest misses (our estimate far from what happened):\n${worst.map(fmt).join("\n")}\n\n` +
      `Good calls (market moved our way):\n${best.map(fmt).join("\n") || "(none yet)"}\n\n` +
      `Write at most 8 lessons. Each: {"category": one of sports|crypto|politics|economy|tech|entertainment|other|general, ` +
      `"lesson": max 30 words, concrete and general (about types of news, sources or market types), not about one specific event}.`,
  });
  if (!Array.isArray(lessons) || !lessons.length) return "lessen: geen nieuwe.";
  const valid = lessons.filter((l) => l?.lesson && l?.category).slice(0, 8)
    .map((l) => ({ category: String(l.category).toLowerCase(), lesson: String(l.lesson).slice(0, 300) }));
  await db.from("pm_lessons").insert(valid);
  for (const l of valid.slice(0, 3)) await agent.log("learn", `Nieuwe les (${l.category}): ${l.lesson}`);

  // alleen de 30 nieuwste lessen blijven actief
  const { data: keep } = await db.from("pm_lessons").select("id").eq("active", true)
    .order("created_at", { ascending: false }).range(30, 1000);
  if (keep?.length) await db.from("pm_lessons").update({ active: false }).in("id", keep.map((k) => k.id));
  return `lessen: ${valid.length} nieuwe.`;
}

export async function lessonsFor(db: SupabaseClient, category: string | null): Promise<string[]> {
  const { data } = await db.from("pm_lessons").select("lesson, category").eq("active", true)
    .in("category", [category ?? "other", "general"]).order("created_at", { ascending: false }).limit(6);
  return (data ?? []).map((l) => l.lesson as string);
}
