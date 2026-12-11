// pm-xarb: alleen nog de strategieën die draaien (11 dec). De andere taken zijn gestopt; hun code staat nog in deze map.
//   ?job=xu15     -> strategie 6: kruis-arbitrage 15 min Polymarket US ↔ Kalshi (elke minuut, loopt ±55 s)
//   ?job=hp       -> strategie 15 (test): Polymarket bijna zeker 97–98¢ (elke minuut)
//   ?job=settings -> (POST, met wachtwoord) instellingen aanpassen vanaf het dashboard
import { createClient } from "npm:@supabase/supabase-js@2";
import { Agent } from "./agent.ts";
import { handleSettings } from "./settings.ts";
import { jobXu15 } from "./xu15.ts";
import { jobHp } from "./hp.ts";

const LABEL: Record<string, string> = {
  xu15: "Kruis-arbitrage 15 min: Polymarket US ↔ Kalshi",
  hp: "Test: Polymarket bijna zeker 97–98¢ (strategie 15)",
};

Deno.serve(async (req) => {
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
  const job = new URL(req.url).searchParams.get("job") ?? "";

  // instellingen vanaf het dashboard: eigen beveiliging met wachtwoord
  if (job === "settings") return await handleSettings(req, db);
  if (!LABEL[job]) return new Response(JSON.stringify({ [job]: "gestopt of onbekend" }), { status: 400 });

  const token = req.headers.get("x-cron-token");
  const { data: secret } = await db.from("pm_private").select("value").eq("key", "cron_token").single();
  if (!token || !secret || token !== secret.value) {
    return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  }

  // nooit twee keer dezelfde job tegelijk (idempotent)
  const { data: got } = await db.rpc("pm_try_lock", { p_job: job, p_seconds: job === "hp" ? 58 : 75 });
  if (!got) return new Response(JSON.stringify({ [job]: "overgeslagen: vorige ronde loopt nog" }));

  const { data: s } = await db.from("pm_settings").select("*").eq("id", 1).single();
  const agent = new Agent(db, job);
  let msg = "";
  let ok = true;
  try {
    await agent.start(LABEL[job]);
    msg = job === "xu15" ? await jobXu15(db, s, agent) : await jobHp(db, s, agent);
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
