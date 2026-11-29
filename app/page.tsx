// BTC 5-minuten workspace. De server haalt de eerste gegevens op; daarna ververst LiveBoard zichzelf elke ±1,5 s.
import { q, type Settings } from "@/lib/db";
import LiveBoard, { type AssetStat, type Cfg, type Round, type Stats } from "./LiveBoard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const settingsRows = await q<Settings>("pm_settings", "select=*");
  const s = (settingsRows[0] ?? {}) as Record<string, unknown>;
  const resetAt = String(s.btc5_reset_at ?? "1970-01-01T00:00:00Z");
  const [current, since, stats, astats] = await Promise.all([
    q<Round>("pm_btc5_rounds", "select=*&order=start_ts.desc&limit=8"),
    q<Round>("pm_btc5_rounds", `select=*&start_ts=gte.${encodeURIComponent(resetAt)}&order=start_ts.desc&limit=200`),
    q<Stats>("pm_btc5_stats", "select=*"),
    q<AssetStat>("pm_btc5_asset_stats", "select=*"),
  ]);
  const rounds = [...new Map([...since, ...current].map((r) => [r.id, r])).values()].sort((a, b) => Date.parse(b.start_ts) - Date.parse(a.start_ts));
  const cfg: Cfg = {
    stake: Number(s.btc5_stake_usd ?? 10), minNet: Number(s.btc5_min_net_per_pair ?? 0.02), safety: Number(s.btc5_safety_margin ?? 0.005),
    maxFirst: Number(s.btc5_max_first_price ?? 0.6), minFirst: Number(s.btc5_min_first_price ?? 0.4),
    target: Number(s.btc5_target_combined ?? 0.95), fallback: Number(s.btc5_fallback_combined ?? 0.985), fallbackSec: Number(s.btc5_fallback_after_sec ?? 180),
    entrySec: Number(s.btc5_entry_window_sec ?? 60), stopSec: Number(s.btc5_stop_before_end_sec ?? 10),
    resetAt, bankroll: Number(s.btc5_bankroll ?? 1000),
    enabled: s.btc5_enabled !== false, kill: !!s.btc5_kill_switch || !!s.kill_switch,
  };
  return <LiveBoard initialRounds={rounds} initialStats={stats[0] ?? null} initialAssetStats={astats} cfg={cfg} />;
}
