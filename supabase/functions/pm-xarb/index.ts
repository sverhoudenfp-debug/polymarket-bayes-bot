// pm-xarb: cross-platform arbitrage (Polymarket ↔ Kalshi), apart van de nieuwsbot (pm-bot).
//   ?job=xsync    -> Kalshi-markten, koppelingen zoeken + AI-contractcontrole   (elke 10 min)
//   ?job=xscan    -> strategie 5: volledige scan elke minuut + snelle prijscontrole ±elke 2 s
//   ?job=xsettle  -> open posities controleren, afwikkelen na de uitslag          (elke 2 min)
//   ?job=xdaily   -> dagoverzicht via Telegram                                  (dagelijks 14:07 UTC)
//   ?job=xc15     -> strategie 4: kruis-arbitrage 15 min Polymarket ↔ Kalshi (elke minuut, loopt ±55 s)
//   ?job=xu15     -> strategie 6: kruis-arbitrage 15 min Polymarket US ↔ Kalshi (elke minuut, loopt ±55 s)
//   ?job=xl       -> strategie 9 (test): Polymarket ↔ Limitless 15 + 5 min (elke minuut, loopt ±55 s)
//   ?job=xg15     -> strategie 8: kruis-arbitrage 15 min Polymarket US ↔ Gemini (elke minuut, loopt ±55 s)
//   ?job=xus      -> strategie 6 deel 2: alle markten Polymarket US ↔ Kalshi (geen sport, ≤ 48 uur), elke minuut
//   ?job=lad      -> strategie 7: trap-arbitrage (JA lage drempel + NEE hoge drempel), elke minuut
//   ?job=btc5     -> BTC 5-minuten Up/Down: kopen, wachten op de andere kant, afwikkelen (elke minuut, loopt ±55 s)
//   ?job=settings -> (POST, met wachtwoord) instellingen aanpassen vanaf het dashboard
// agent.ts, ai.ts, notify.ts en polymarket.ts zijn kopieën uit pm-bot (elke functie wordt los uitgerold).
import { createClient } from "npm:@supabase/supabase-js@2";
import { Budget } from "./ai.ts";
import { Agent } from "./agent.ts";
import { jobBtc5 } from "./btc5.ts";
import { jobXDaily, jobXScan, jobXSettle, jobXSync } from "./cross_arb.ts";
import { handleSettings } from "./settings.ts";
import { jobXc15, probeHourly } from "./xc15.ts";
import { jobXu15 } from "./xu15.ts";
import { jobXg15 } from "./xg15.ts";
import { pfGet } from "./predictfun.ts";
import { jobXpa } from "./xpa.ts";
import { jobXka } from "./xka.ts";
import { probeLive } from "./live.ts";
import { jobHp } from "./hp.ts";
import { jobOmx } from "./omenx.ts";
import { jobXus } from "./xus.ts";
import { jobLad } from "./lad.ts";

const LABEL: Record<string, string> = {
  xsync: "Kalshi scannen en markten koppelen", xscan: "Prijzen vergelijken en kansen berekenen", xsettle: "Posities controleren en afwikkelen",
  xdaily: "Dagoverzicht maken", xc15: "Kruis-arbitrage 15 min: Polymarket ↔ Kalshi", xc60probe: "Diagnose uur-markten", usprobe: "Diagnose Polymarket US", pfscan: "Diagnose predict.fun markten (alleen-lezen)", pfprobe: "Diagnose predict.fun (alleen-lezen)", uspost: "Diagnose Polymarket US (alleen-lezen opvragingen)", xu15: "Kruis-arbitrage 15 min: Polymarket US ↔ Kalshi", xg15: "Kruis-arbitrage 15 min: Polymarket US ↔ Gemini (strategie 8)", xl: "Test: Polymarket ↔ Limitless 15 + 5 min (strategie 9)", xp: "Test: Polymarket ↔ predict.fun 15 + 5 min (strategie 10)", omx: "OmenX meekijken (vervangen door strategie 11)", xo: "Test: OmenX ↔ Kalshi 15 min (strategie 11)", xpa: "Test: Polymarket ↔ predict.fun alle markten (strategie 13)", xka: "Test: Kalshi ↔ predict.fun alle markten (strategie 14)", wsprobe: "Diagnose live-verbindingen (alleen-lezen)", hp: "Test: Polymarket bijna zeker 96–98¢ (strategie 15)", xus: "Alle markten: Polymarket US ↔ Kalshi", lad: "Trap-arbitrage (strategie 7)", btc5: "BTC 5-minuten: prijzen volgen en kopen",
};

Deno.serve(async (req) => {
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const job = new URL(req.url).searchParams.get("job") ?? "";
  // Tijdelijk uit om de (gratis, overbelaste) database te ontlasten — 10 dec. Geen enkele databasevraag voor deze taken:
  //   xsync = koppelingen zoeken voor strategie 12 (verreweg de zwaarste zoekvragen), xka = strategie 14 (hangt van 12 af).
  if (job === "xsync" || job === "xka") return new Response(JSON.stringify({ [job]: "tijdelijk uit (database ontlasten)" }));

  // instellingen vanaf het dashboard: eigen beveiliging met wachtwoord
  if (job === "settings") return await handleSettings(req, db);

  const token = req.headers.get("x-cron-token");
  const { data: secret } = await db.from("pm_private").select("value").eq("key", "cron_token").single();
  if (!token || !secret || token !== secret.value) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  }
  if (!LABEL[job]) return new Response(JSON.stringify({ error: "onbekende taak" }), { status: 400 });

  // nooit twee keer dezelfde job tegelijk (idempotent)
  const { data: got } = await db.rpc("pm_try_lock", { p_job: job, p_seconds: job === "usprobe" || job === "uspost" || job === "pfprobe" || job === "pfscan" || job === "wsprobe" ? 5 : job === "xpa" || job === "xka" || job === "hp" ? 58 : job === "btc5" || job === "xc15" || job === "xu15" || job === "xg15" || job === "xl" || job === "xp" || job === "xo" || job === "xpa" || job === "xka" || job === "hp" || job === "omx" || job === "xus" || job === "lad" || job === "xscan" ? 75 : 170 });
  if (!got) return new Response(JSON.stringify({ [job]: "overgeslagen: vorige ronde loopt nog" }));

  const { data: s } = await db.from("pm_settings").select("*").eq("id", 1).single();
  const budget = await Budget.load(db, Number(s.daily_ai_budget_usd), Number(s.deep_budget_share));
  const agent = new Agent(db, job);
  const t0 = Date.now();
  const deadline = () => 115_000 - (Date.now() - t0);
  let msg = "";
  let ok = true;
  try {
    await agent.start(LABEL[job]);
    if (job === "btc5") msg = await jobBtc5(db, s, agent);
    else if (job === "xsync") msg = await jobXSync(db, s, budget, agent, deadline);
    else if (job === "xscan") msg = await jobXScan(db, s, agent);
    else if (job === "xdaily") msg = await jobXDaily(db, s, agent);
    else if (job === "xc15") msg = await jobXc15(db, s, agent);
    else if (job === "xu15") msg = await jobXu15(db, s, agent);
    else if (job === "xg15") msg = await jobXg15(db, s, agent);
    // strategie 9 (Limitless), 10 (predict.fun crypto) en 11 (OmenX) verwijderd op 9 dec (keuze eigenaar)
    else if (job === "xpa") msg = await jobXpa(db, s, agent);
    else if (job === "xka") msg = await jobXka(db, s, agent);
    else if (job === "hp") msg = await jobHp(db, s, agent);
    else if (job === "wsprobe") {
      const { data: ps } = await db.from("pm_xpa_pairs").select("pf_market_id, pm_yes_token, pm_no_token").eq("status", "active").gt("end_ts", new Date().toISOString()).limit(Number(new URL(req.url).searchParams.get("n") ?? 300));
      msg = await probeLive((ps ?? []).map((p) => String(p.pf_market_id)), (ps ?? []).flatMap((p) => [p.pm_yes_token, p.pm_no_token]).filter(Boolean));
    }
    else if (job === "omx") msg = await jobOmx(db);
    else if (job === "xus") msg = await jobXus(db, s, agent);
    else if (job === "lad") msg = await jobLad(db, s, agent);
    else if (job === "xc60probe") msg = await probeHourly();
    else if (job === "uspost") msg = await probePost(new URL(req.url).searchParams.get("m") ?? "", new URL(req.url).searchParams.get("b") ?? "{}");
    else if (job === "pfprobe") {
      // alleen-lezen diagnose van predict.fun (zelfde API-sleutel als strategie 10)
      const sp = new URL(req.url).searchParams, j = await pfGet(sp.get("p") ?? "/categories?status=OPEN&first=5");
      // deno-lint-ignore no-explicit-any
      const list: any[] = Array.isArray((j as any)?.data) ? (j as any).data : [];
      msg = sp.get("raw") ? JSON.stringify(j).slice(0, Number(sp.get("n") ?? 3900)) : JSON.stringify({ n: list.length, cursor: (j as any)?.cursor ?? (j as any)?.pageInfo ?? null, keys: list[0] ? Object.keys(list[0]) : [],
        items: list.map((c) => ({ t: String(c.title ?? c.question ?? "").slice(0, 60), slug: c.slug, tags: (c.tags ?? []).map((x: { name?: string; slug?: string }) => x?.slug ?? x?.name).slice(0, 4), end: c.endsAt ?? c.endDate, pm: Array.isArray(c.polymarketConditionIds) ? c.polymarketConditionIds.length : null, mk: Array.isArray(c.markets) ? c.markets.length : null, st: c.status })) }).slice(0, 3900);
    }
    else if (job === "pfscan") {
      // alleen-lezen: alle open predict.fun-categorieën doorlopen en samenvatten wat er buiten crypto/aandelen/sport bestaat
      const sp = new URL(req.url).searchParams, hrs = Number(sp.get("h") ?? 48), vv = sp.get("v");
      // deno-lint-ignore no-explicit-any
      const all: any[] = []; let cursor: string | null = null;
      for (let i = 0; i < Number(sp.get("pages") ?? 40); i++) {
        // deno-lint-ignore no-explicit-any
        const j: any = await pfGet(`/categories?status=OPEN&first=100${vv ? `&marketVariants=${vv}` : ""}${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`);
        const d = Array.isArray(j?.data) ? j.data : []; all.push(...d);
        cursor = j?.cursor ?? null; if (!cursor || !d.length) break;
      }
      const tagCount: Record<string, number> = {};
      for (const c of all) for (const t of (c.tags ?? [])) { const k = String(t?.name ?? t?.slug ?? t); tagCount[k] = (tagCount[k] ?? 0) + 1; }
      const excl = /crypto|stock|commodit|sport|soccer|football|basketball|nba|nfl|esport|tennis|baseball|hockey|mma|ufc|cricket|f1|golf/i;
      const other = all.filter((c) => !(c.tags ?? []).some((t: { name?: string }) => excl.test(String(t?.name ?? ""))));
      const soon = other.filter((c) => Date.parse(c.endsAt) - Date.now() < hrs * 3600_000);
      const ex = other[0];
      // deno-lint-ignore no-explicit-any
      const mks = (l: any[]) => l.flatMap((c) => c.markets ?? []);
      // deno-lint-ignore no-explicit-any
      const link = (l: any[]) => ({ markets: mks(l).length, pm: mks(l).filter((m: any) => (m.polymarketConditionIds ?? []).length).length, kalshi: mks(l).filter((m: any) => m.kalshiMarketTicker).length });
      msg = JSON.stringify({ total: all.length, more: !!cursor, other: other.length, soon: soon.length, linksAll: link(other), linksSoon: link(soon),
        kEx: mks(soon).filter((m: { kalshiMarketTicker?: string }) => m.kalshiMarketTicker).slice(0, 8).map((m: { question?: string; title?: string; kalshiMarketTicker?: string }) => `${String(m.question ?? m.title).slice(0, 60)} → ${m.kalshiMarketTicker}`), tags: Object.entries(tagCount).sort((a, b) => b[1] - a[1]).slice(0, 40),
        soonList: soon.slice(0, 25).map((c) => ({ t: String(c.title).slice(0, 70), end: c.endsAt, mk: c.markets?.length, rp: c.resolutionProvider, tags: (c.tags ?? []).map((t: { name?: string }) => t?.name).slice(0, 3) })),
        example: ex ? { title: ex.title, rp: ex.resolutionProvider, desc: String(ex.description ?? "").slice(0, 600), mkKeys: Object.keys(ex.markets?.[0] ?? {}), mk0: JSON.stringify(ex.markets?.[0] ?? {}).slice(0, 900) } : null }).slice(0, 6000);
    }
    else if (job === "usprobe") msg = (await Promise.all((new URL(req.url).searchParams.get("u") ?? "").split("||").map(async (u) => `## ${u.slice(30)}\n${(await probeGet(u, new URL(req.url).searchParams.get("f") ?? "")).slice(0, 3900 / Math.max(1, (new URL(req.url).searchParams.get("u") ?? "").split("||").length))}`))).join("\n");
    else msg = await jobXSettle(db, s, agent);
  } catch (e) {
    ok = false;
    msg = `FOUT: ${e instanceof Error ? e.message : JSON.stringify(e)}`;
    await agent.log("error", `${LABEL[job]} mislukt: ${msg.slice(0, 200)}`);
  } finally {
    await db.from("pm_runs").insert({ job, ok, message: msg.slice(0, 4000) });
    await agent.done();
    await db.rpc("pm_unlock", { p_job: job });
  }
  return new Response(JSON.stringify({ [job]: msg }), { headers: { "content-type": "application/json" } });
});

// Alleen-lezen diagnose: één GET naar een publieke API (vaste lijst hosts), eerste 3800 tekens.
/** Alleen-lezen opvragingen bij Polymarket US die POST gebruiken (event-gegevens en koersgeschiedenis). */
async function probePost(m: string, body: string): Promise<string> {
  const ok: Record<string, string> = {
    event: "gateway.events.v1.EventsService/GetEventBySlug",
    prices: "gateway.asset_prices.v1.AssetPricesService/GetAssetPriceHistory",
  };
  if (!ok[m]) return "methode niet toegestaan";
  const r = await fetch(`https://web.polymarket.us/${ok[m]}`, { method: "POST", headers: { "content-type": "application/json" }, body });
  const txt = await r.text();
  try {
    const j = JSON.parse(txt);
    // lange teksten inkorten zodat alle velden zichtbaar blijven
    const cut = (x: unknown): unknown => typeof x === "string" ? (x.length > 700 ? x.slice(0, 700) + "…" : x)
      : Array.isArray(x) ? (x.length > 12 ? [...x.slice(0, 6).map(cut), `…${x.length} items…`, ...x.slice(-4).map(cut)] : x.map(cut))
      : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, cut(v)])) : x;
    return `${r.status} ${JSON.stringify(cut(j)).slice(0, 3900)}`;
  } catch { return `${r.status} ${txt.slice(0, 3900)}`; }
}

async function probeGet(u: string, f = ""): Promise<string> {
  const ok = ["https://gateway.polymarket.us/", "https://api.elections.kalshi.com/", "https://gamma-api.polymarket.com/", "https://api.gemini.com/", "https://api.limitless.exchange/", "https://clob.polymarket.com/", "https://www.omenx.com/pub/", "https://api.predict.fun/"];
  if (!ok.some((h) => u.startsWith(h))) return "host niet toegestaan";
  const r = await fetch(u, { headers: { accept: "application/json" } });
  const txt = await r.text();
  // compacte samenvatting van lijsten (events/markets), anders ruwe tekst
  try {
    const j = JSON.parse(txt);
    // deno-lint-ignore no-explicit-any
    const list: any[] | null = Array.isArray(j?.events) ? j.events : Array.isArray(j?.markets) ? j.markets : null;
    if (list) {
      const keys = Object.keys(j).filter((k) => k !== "events" && k !== "markets").map((k) => `${k}=${JSON.stringify(j[k]).slice(0, 60)}`).join(" ");
      return `${r.status} n=${list.length} ${keys}\n` + list.map((e) =>
        [e.slug, e.title ?? e.question, e.category, e.seriesSlug ?? "", e.startDate ?? e.startTime, e.endDate, e.marketType ?? "",
          // deno-lint-ignore no-explicit-any
          (e.markets ?? []).length ? `m:${(e.markets as any[]).map((m) => m.slug).slice(0, 3).join(",")}` : "",
          // deno-lint-ignore no-explicit-any
          (e.marketSides ?? []).map((x: any) => `${x.description}@${x.price}`).join("/")].join(" | ")).filter((l) => !f || new RegExp(f, "i").test(l)).join("\n").slice(0, 3800);
    }
  } catch { /* geen json */ }
  return `${r.status} ${txt.slice(0, 3800)}`;
}
