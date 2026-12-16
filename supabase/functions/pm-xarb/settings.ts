// Instellingen aanpassen vanaf het dashboard, beveiligd met een wachtwoord.
// Het wachtwoord staat als secret DASHBOARD_PASSWORD in Supabase (nooit in de code of de database).
// Alleen de velden in FIELDS mogen worden aangepast, binnen veilige grenzen. 'mode' (live) staat er bewust niet in.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

type Field = { type: "bool" | "num" | "int"; min?: number; max?: number };
export const FIELDS: Record<string, Field> = {
  // algemeen / nieuwsbot
  kill_switch: { type: "bool" },
  telegram_enabled: { type: "bool" },
  learning_enabled: { type: "bool" },
  min_edge: { type: "num", min: 0.005, max: 0.5 },
  max_stake_usd: { type: "num", min: 1, max: 1000 },
  max_open_trades: { type: "int", min: 1, max: 200 },
  daily_loss_limit_usd: { type: "num", min: 1, max: 10000 },
  markets_to_watch: { type: "int", min: 5, max: 200 },
  daily_ai_budget_usd: { type: "num", min: 0, max: 20 },
  // interne arbitrage
  arb_enabled: { type: "bool" },
  arb_margin: { type: "num", min: 0, max: 0.5 },
  arb_stake_usd: { type: "num", min: 1, max: 1000 },
  // BTC 5-minuten Up/Down (alleen Polymarket, alleen paper)
  btc5_enabled: { type: "bool" },
  btc5_kill_switch: { type: "bool" },
  btc5_stake_usd: { type: "num", min: 1, max: 500 },
  btc5_min_net_per_pair: { type: "num", min: 0.005, max: 0.2 },
  btc5_safety_margin: { type: "num", min: 0, max: 0.05 },
  btc5_max_first_price: { type: "num", min: 0.3, max: 0.7 },
  btc5_min_first_price: { type: "num", min: 0.05, max: 0.6 },
  btc5_bankroll: { type: "num", min: 10, max: 1000000 },
  btc5_target_combined: { type: "num", min: 0.8, max: 0.985 },
  btc5_fallback_combined: { type: "num", min: 0.8, max: 0.985 },
  btc5_fallback_after_sec: { type: "int", min: 0, max: 290 },
  btc5_entry_window_sec: { type: "int", min: 5, max: 240 },
  btc5_stop_before_end_sec: { type: "int", min: 0, max: 120 },
  // strategie 2: crypto up/down 15 min (zelfde regels als 5 min)
  btc15_enabled: { type: "bool" },
  btc15_kill_switch: { type: "bool" },
  btc15_bankroll: { type: "num", min: 10, max: 1000000 },
  btc15_entry_window_sec: { type: "int", min: 15, max: 720 },
  btc15_stop_before_end_sec: { type: "int", min: 0, max: 360 },
  // strategie 4: kruis-arbitrage 15 min (Polymarket ↔ Kalshi)
  xc15_enabled: { type: "bool" },
  xc15_kill_switch: { type: "bool" },
  xc15_bankroll: { type: "num", min: 10, max: 1000000 },
  xc15_max_combined: { type: "num", min: 0.8, max: 0.99 },
  xc15_min_net_per_pair: { type: "num", min: 0.002, max: 0.2 },
  xc15_min_roi: { type: "num", min: 0, max: 0.5 },
  xc15_safety_margin: { type: "num", min: 0, max: 0.05 },
  xc15_max_usd_per_round: { type: "num", min: 5, max: 500 },
  xc15_max_fills: { type: "int", min: 1, max: 10 },
  xc15_max_ref_gap_pct: { type: "num", min: 0, max: 0.005 },
  xc15_entry_after_sec: { type: "int", min: 0, max: 300 },
  xc15_stop_before_end_sec: { type: "int", min: 30, max: 600 },
  xu15_enabled: { type: "bool" },
  xu15_kill_switch: { type: "bool" },
  xu15_bankroll: { type: "num", min: 10, max: 1000000 },
  xu15_max_combined: { type: "num", min: 0.8, max: 0.99 },
  xu15_min_net_per_pair: { type: "num", min: 0.002, max: 0.2 },
  xu15_min_roi: { type: "num", min: 0, max: 0.5 },
  xu15_safety_margin: { type: "num", min: 0, max: 0.05 },
  xu15_max_usd_per_round: { type: "num", min: 5, max: 500 },
  xu15_big_net_per_pair: { type: "num", min: 0.01, max: 0.5 },
  xu15_big_max_usd_per_round: { type: "num", min: 5, max: 1000 },
  xu15_stake_compound: { type: "bool" },
  xu15_stake_pct: { type: "num", min: 0.01, max: 1 },
  xu15_stake_cap: { type: "num", min: 5, max: 100000 },
  xu15_big_stake_pct: { type: "num", min: 0.01, max: 1 },
  // strategie 8: Polymarket US ↔ Gemini (15 min)
  xpa_enabled: { type: "bool" },
  xpa_kill_switch: { type: "bool" },
  xpa_bankroll: { type: "num", min: 10, max: 1000000 },
  xpa_stake_pct: { type: "num", min: 0.01, max: 0.5 },
  xpa_big_stake_pct: { type: "num", min: 0.01, max: 0.8 },
  hp_enabled: { type: "bool" },
  hp_kill_switch: { type: "bool" },
  hp_bankroll: { type: "num", min: 10, max: 1000000 },
  hp_stake_pct: { type: "num", min: 0.01, max: 0.5 },
  hp_min_price: { type: "num", min: 0.5, max: 0.99 },
  hp_max_price: { type: "num", min: 0.5, max: 0.995 },
  hp_stop_price: { type: "num", min: 0, max: 0.95 },
  xka_enabled: { type: "bool" },
  xka_kill_switch: { type: "bool" },
  xka_bankroll: { type: "num", min: 10, max: 1000000 },
  xka_stake_pct: { type: "num", min: 0.01, max: 0.5 },
  xka_big_stake_pct: { type: "num", min: 0.01, max: 0.8 },
  xa_stake_pct: { type: "num", min: 0.01, max: 0.5 },
  xa_big_stake_pct: { type: "num", min: 0.01, max: 0.8 },
  xo_enabled: { type: "bool" },
  xo_kill_switch: { type: "bool" },
  xo_bankroll: { type: "num", min: 10, max: 1000000 },
  xp_enabled: { type: "bool" },
  xp_max_gap_pct: { type: "num", min: 0, max: 0.005 },
  xp_min_buffer_pct: { type: "num", min: -0.005, max: 0.005 },
  xp_kill_switch: { type: "bool" },
  xp_bankroll: { type: "num", min: 10, max: 1000000 },
  xp_5m_entry_after_sec: { type: "int", min: 0, max: 120 },
  xp_5m_stop_before_end_sec: { type: "int", min: 30, max: 240 },
  xl_enabled: { type: "bool" },
  xl_kill_switch: { type: "bool" },
  xl_bankroll: { type: "num", min: 10, max: 1000000 },
  xl_ll_fee_rate: { type: "num", min: 0, max: 0.1 },
  xl_5m_entry_after_sec: { type: "int", min: 0, max: 120 },
  xl_5m_stop_before_end_sec: { type: "int", min: 30, max: 240 },
  xg15_enabled: { type: "bool" },
  xg15_kill_switch: { type: "bool" },
  xg15_bankroll: { type: "num", min: 10, max: 1000000 },
  xg15_max_combined: { type: "num", min: 0.8, max: 0.99 },
  xg15_min_net_per_pair: { type: "num", min: 0.002, max: 0.2 },
  xg15_min_roi: { type: "num", min: 0, max: 0.5 },
  xg15_safety_margin: { type: "num", min: 0, max: 0.05 },
  xg15_max_usd_per_round: { type: "num", min: 5, max: 500 },
  xg15_big_net_per_pair: { type: "num", min: 0.01, max: 0.5 },
  xg15_big_max_usd_per_round: { type: "num", min: 5, max: 1000 },
  xg15_max_fills: { type: "int", min: 1, max: 10 },
  xg15_max_ref_gap_pct: { type: "num", min: 0, max: 0.005 },
  xg15_entry_after_sec: { type: "int", min: 0, max: 300 },
  xg15_stop_before_end_sec: { type: "int", min: 30, max: 600 },
  xg15_5m_entry_after_sec: { type: "int", min: 0, max: 120 },
  xg15_5m_stop_before_end_sec: { type: "int", min: 15, max: 240 },
  xu15_max_fills: { type: "int", min: 1, max: 10 },
  xu15_entry_after_sec: { type: "int", min: 0, max: 300 },
  xu15_stop_before_end_sec: { type: "int", min: 30, max: 600 },
  xu15_pm_theta: { type: "num", min: 0, max: 0.2 },
  xu15_pm_rebate: { type: "num", min: 0, max: 1 },
  xus_enabled: { type: "bool" },
  xus_kill_switch: { type: "bool" },
  xus_bankroll: { type: "num", min: 10, max: 1000000 },
  xus_max_combined: { type: "num", min: 0.8, max: 0.99 },
  xus_min_net_per_pair: { type: "num", min: 0.002, max: 0.2 },
  xus_min_roi: { type: "num", min: 0, max: 0.5 },
  xus_safety_margin: { type: "num", min: 0, max: 0.05 },
  xus_max_usd_per_group: { type: "num", min: 2, max: 500 },
  xus_max_open_groups: { type: "int", min: 1, max: 50 },
  xus_max_hours: { type: "num", min: 1, max: 168 },
  lad_enabled: { type: "bool" },
  lad_kill_switch: { type: "bool" },
  lad_bankroll: { type: "num", min: 10, max: 1000000 },
  lad_max_combined: { type: "num", min: 0.8, max: 0.99 },
  lad_min_net_per_pair: { type: "num", min: 0.002, max: 0.2 },
  lad_min_roi: { type: "num", min: 0, max: 0.5 },
  lad_safety_margin: { type: "num", min: 0, max: 0.05 },
  lad_max_usd_per_trade: { type: "num", min: 2, max: 500 },
  lad_max_open: { type: "int", min: 1, max: 50 },
  lad_max_hours: { type: "num", min: 1, max: 168 },
  // cross-platform arbitrage
  xa_enabled: { type: "bool" },
  xa_kill_switch: { type: "bool" },
  xa_max_combined: { type: "num", min: 0.5, max: 0.99 },
  xa_bankroll: { type: "num", min: 10, max: 1000000 },
  xa_min_roi: { type: "num", min: 0, max: 0.5 },
  xa_min_profit_per_pair: { type: "num", min: 0, max: 0.5 },
  xa_safety_margin: { type: "num", min: 0, max: 0.2 },
  xa_max_slippage: { type: "num", min: 0, max: 0.2 },
  xa_min_pairs: { type: "num", min: 1, max: 100000 },
  xa_max_group_usd: { type: "num", min: 1, max: 100000 },
  xa_max_open_groups: { type: "int", min: 1, max: 100 },
  xa_max_total_usd: { type: "num", min: 1, max: 1000000 },
  xa_max_platform_usd: { type: "num", min: 1, max: 1000000 },
  xa_daily_loss_limit_usd: { type: "num", min: 1, max: 100000 },
  xa_max_price_age_sec: { type: "int", min: 5, max: 3600 },
  xa_match_min_confidence: { type: "num", min: 0.5, max: 1 },
  xa_max_days: { type: "num", min: 1, max: 365 },
  xa_max_hours_to_close: { type: "num", min: 1, max: 720 },
  xa_max_deadline_diff_hours: { type: "num", min: 0, max: 720 },
  xa_paper_allow_ai_checked: { type: "bool" },
  xa_allow_edge_case_diff: { type: "bool" },
  xa_sim_delay_ms: { type: "int", min: 0, max: 10000 },
  xa_ai_checks_per_run: { type: "int", min: 0, max: 30 },
  xa_ai_daily_usd: { type: "num", min: 0, max: 10 },
  xa_screens_per_run: { type: "int", min: 0, max: 60 },
  xa_pm_window: { type: "int", min: 100, max: 1000 },
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS } });

async function sha(s: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
async function samePassword(a: string, b: string) {
  const [x, y] = await Promise.all([sha(a), sha(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export async function handleSettings(req: Request, db: SupabaseClient): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "alleen POST" }, 405);
  const pw = Deno.env.get("DASHBOARD_PASSWORD");
  if (!pw) return json({ error: "Er is nog geen wachtwoord ingesteld (secret DASHBOARD_PASSWORD in Supabase)." }, 503);
  let body: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { body = await req.json(); } catch { return json({ error: "ongeldig verzoek" }, 400); }
  if (typeof body.password !== "string" || !(await samePassword(body.password, pw))) {
    await new Promise((r) => setTimeout(r, 1000)); // raden vertragen
    return json({ error: "Wachtwoord klopt niet" }, 401);
  }

  if (body.action === "get") {
    const { data: s } = await db.from("pm_settings").select("*").eq("id", 1).single();
    const { data: pending } = await db.from("pm_cross_markets").select("*").eq("matching_status", "ai_checked")
      .order("matching_confidence", { ascending: false }).limit(50);
    return json({ settings: s, fields: FIELDS, pending: pending ?? [] });
  }

  if (body.action === "update") {
    const patch: Record<string, unknown> = {};
    const errors: string[] = [];
    for (const [k, v] of Object.entries(body.patch ?? {})) {
      const f = FIELDS[k];
      if (!f) { errors.push(`${k}: niet aanpasbaar`); continue; }
      if (f.type === "bool") { patch[k] = v === true || v === "true"; continue; }
      const n = Number(v);
      if (!Number.isFinite(n)) { errors.push(`${k}: geen getal`); continue; }
      if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) { errors.push(`${k}: moet tussen ${f.min} en ${f.max} liggen`); continue; }
      patch[k] = f.type === "int" ? Math.round(n) : n;
    }
    if (errors.length) return json({ error: errors.join("; ") }, 400);
    if (!Object.keys(patch).length) return json({ ok: true, changed: 0 });
    const { error } = await db.from("pm_settings").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", 1);
    if (error) return json({ error: error.message }, 500);
    await db.from("pm_activity").insert({ job: "settings", kind: "info", text: `Instellingen aangepast via dashboard: ${Object.keys(patch).join(", ")}` });
    return json({ ok: true, changed: Object.keys(patch).length });
  }

  if (body.action === "match") {
    const id = Number(body.id);
    const status = body.status === "approved" ? "approved" : body.status === "rejected" ? "rejected" : null;
    if (!Number.isFinite(id) || !status) return json({ error: "ongeldige koppeling" }, 400);
    const { data, error } = await db.from("pm_cross_markets")
      .update({ matching_status: status, matching_reason: status === "approved" ? "Handmatig goedgekeurd door eigenaar" : "Handmatig afgekeurd door eigenaar", updated_at: new Date().toISOString() })
      .eq("id", id).in("matching_status", ["ai_checked", "approved", "rejected"]).select("pm_question").single();
    if (error) return json({ error: error.message }, 400);
    await db.from("pm_activity").insert({ job: "settings", kind: "xarb", text: `Koppeling ${status === "approved" ? "goedgekeurd" : "afgekeurd"} door jou: ${String(data?.pm_question ?? "").slice(0, 120)}` });
    return json({ ok: true });
  }
  return json({ error: "onbekende actie" }, 400);
}
