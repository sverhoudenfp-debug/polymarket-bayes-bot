// Drie strategieën, elk met eigen testsaldo. De server haalt de eerste gegevens op; daarna ververst alles zichzelf.
import { q, type Settings } from "@/lib/db";
import type { AssetStat, Cfg, Round, Stats } from "./LiveBoard";
import type { XaStats, XExec, XOpp, XPair } from "./CrossBoard";
import type { XcStats, XRound } from "./XcBoard";
import Workspace, { type Sid } from "./Workspace";

export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams: Promise<{ s?: string }> }) {
  const sp = await searchParams;
  const sel: Sid = sp.s === "15m" || sp.s === "xa" || sp.s === "xc" || sp.s === "xu" ? sp.s : "5m";
  const settingsRows = await q<Settings>("pm_settings", "select=*");
  const s = (settingsRows[0] ?? {}) as Record<string, unknown>;
  const reset5 = String(s.btc5_reset_at ?? "1970-01-01T00:00:00Z"), reset15 = String(s.btc15_reset_at ?? reset5), resetXa = String(s.xa_reset_at ?? reset5), resetXc = String(s.xc15_reset_at ?? reset5), resetXu = String(s.xu15_reset_at ?? reset5);
  const enc = encodeURIComponent;
  const [r5, r15, updown, astats, xa, pairs, opps, execs, xc, xcRounds, xu, xuRounds] = await Promise.all([
    q<Round>("pm_btc5_rounds", `select=*&tf=eq.5m&start_ts=gte.${enc(reset5)}&order=start_ts.desc&limit=200`),
    q<Round>("pm_btc5_rounds", `select=*&tf=eq.15m&start_ts=gte.${enc(reset15)}&order=start_ts.desc&limit=200`),
    q<Stats>("pm_updown_stats", "select=*"),
    q<AssetStat>("pm_updown_asset_stats", "select=*"),
    q<XaStats>("pm_xa_stats", "select=*"),
    q<XPair>("pm_cross_markets", "select=id,pm_question,kalshi_title,kalshi_market_id,polymarket_market_id,matching_status,market_type,best_combined,price_at,pm_end,kalshi_close&matching_status=in.(approved,ai_checked,experimental)&order=best_combined.asc.nullslast&limit=80"),
    q<XOpp>("pm_cross_opportunities", `select=*&last_seen=gte.${enc(resetXa)}&order=last_seen.desc&limit=60`),
    q<XExec>("pm_cross_execution", `select=*,pm_cross_trades(*)&created_at=gte.${enc(resetXa)}&order=created_at.desc&limit=200`),
    q<XcStats>("pm_xc15_stats", "select=*"),
    q<XRound>("pm_xc15_rounds", `select=*&start_ts=gte.${enc(resetXc)}&order=start_ts.desc&limit=400`),
    q<XcStats>("pm_xu15_stats", "select=*").catch(() => [] as XcStats[]),
    q<XRound>("pm_xu15_rounds", `select=*&start_ts=gte.${enc(resetXu)}&order=start_ts.desc&limit=400`).catch(() => [] as XRound[]),
  ]);
  const base = {
    stake: Number(s.btc5_stake_usd ?? 10), minNet: Number(s.btc5_min_net_per_pair ?? 0.02), safety: Number(s.btc5_safety_margin ?? 0.005),
    maxFirst: Number(s.btc5_max_first_price ?? 0.6), minFirst: Number(s.btc5_min_first_price ?? 0.4),
    target: Number(s.btc5_target_combined ?? 0.985), fallback: Number(s.btc5_fallback_combined ?? 0.985),
    kill: !!s.kill_switch,
  };
  const fb = Number(s.btc5_fallback_after_sec ?? 180);
  const cfg5: Cfg = {
    ...base, tf: "5m", win: 300, fallbackSec: fb, entrySec: Number(s.btc5_entry_window_sec ?? 60), stopSec: Number(s.btc5_stop_before_end_sec ?? 10),
    resetAt: reset5, bankroll: Number(s.btc5_bankroll ?? 1000), enabled: s.btc5_enabled !== false, kill: base.kill || !!s.btc5_kill_switch,
  };
  const cfg15: Cfg = {
    ...base, tf: "15m", win: 900, fallbackSec: Math.round(fb * 3), entrySec: Number(s.btc15_entry_window_sec ?? 180), stopSec: Number(s.btc15_stop_before_end_sec ?? 30),
    resetAt: reset15, bankroll: Number(s.btc15_bankroll ?? 1000), enabled: s.btc15_enabled !== false, kill: base.kill || !!s.btc15_kill_switch,
  };
  return (
    <Workspace sel={sel} updown={updown} xa={xa[0] ?? null} cfg5={cfg5} cfg15={cfg15} rounds5={r5} rounds15={r15} astats={astats}
      xc={xc[0] ?? null} xcRounds={xcRounds}
      xu={xu[0] ?? null} xuRounds={xuRounds}
      xuCfg={{ maxCombined: Number(s.xu15_max_combined ?? 0.97), minNet: Number(s.xu15_min_net_per_pair ?? 0.01), safety: Number(s.xu15_safety_margin ?? 0.005),
        maxUsd: Number(s.xu15_max_usd_per_round ?? 30), maxGapPct: 0, entryAfter: Number(s.xu15_entry_after_sec ?? 15) * 1000,
        stopBefore: Number(s.xu15_stop_before_end_sec ?? 120) * 1000, enabled: s.xu15_enabled !== false && !s.xu15_kill_switch && !s.kill_switch, resetAt: resetXu }}
      xcCfg={{ maxCombined: Number(s.xc15_max_combined ?? 0.97), minNet: Number(s.xc15_min_net_per_pair ?? 0.01), safety: Number(s.xc15_safety_margin ?? 0.005),
        maxUsd: Number(s.xc15_max_usd_per_round ?? 30), maxGapPct: Number(s.xc15_max_ref_gap_pct ?? 0.0003), entryAfter: Number(s.xc15_entry_after_sec ?? 15) * 1000,
        stopBefore: Number(s.xc15_stop_before_end_sec ?? 60) * 1000, enabled: s.xc15_enabled !== false && !s.xc15_kill_switch && !s.kill_switch, resetAt: resetXc }}
      cross={{ pairs, opps, execs, maxCombined: Number(s.xa_max_combined ?? 0.99), minProfit: Number(s.xa_min_profit_per_pair ?? 0.005), minRoi: Number(s.xa_min_roi ?? 0.005), enabled: !!s.xa_enabled && !s.xa_kill_switch && !s.kill_switch, maxHours: Number(s.xa_max_hours_to_close ?? 48) }} />
  );
}
