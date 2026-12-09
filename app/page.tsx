// Commandocentrum: strategie 6 (hoofdstrategie, Polymarket US ⇄ Kalshi). De server haalt de eerste gegevens op; daarna ververst alles zichzelf.
import { q, type Settings } from "@/lib/db";
import Command, { type SData, type SRow } from "./Command";
import type { XcStats, XRound } from "./XcBoard";

export const dynamic = "force-dynamic";

export default async function Page() {
  const settingsRows = await q<Settings>("pm_settings", "select=*");
  const s = (settingsRows[0] ?? {}) as Record<string, unknown>;
  const resetXu = String(s.xu15_reset_at ?? "1970-01-01T00:00:00Z");
  const enc = encodeURIComponent;
  const sCols = "select=id,asset,start_ts,settled_at,pnl,invested,pairs,mismatch";
  const [xu, xuRounds, xuSettled] = await Promise.all([
    q<XcStats>("pm_xu15_stats", "select=*"),
    q<XRound>("pm_xu15_rounds", `select=*&start_ts=gte.${enc(resetXu)}&order=start_ts.desc&limit=400`),
    q<SRow>("pm_xu15_rounds", `${sCols}&status=eq.settled&start_ts=gte.${enc(resetXu)}&order=settled_at.asc&limit=20000`),
  ]);
  const base = {
    maxCombined: Number(s.xu15_max_combined ?? 0.97), minNet: Number(s.xu15_min_net_per_pair ?? 0.01), safety: Number(s.xu15_safety_margin ?? 0.005),
    maxUsd: Number(s.xu15_max_usd_per_round ?? 20), entryAfter: Number(s.xu15_entry_after_sec ?? 15) * 1000,
    stopBefore: Number(s.xu15_stop_before_end_sec ?? 120) * 1000,
    stake: s.xu15_stake_compound === false ? undefined : { pct: Number(s.xu15_stake_pct ?? 0.2), bigPct: Number(s.xu15_big_stake_pct ?? 0.4) },
  };
  const off6 = s.xu15_enabled === false || !!s.xu15_kill_switch || !!s.kill_switch;
  const data: Record<"6", SData> = {
    "6": { stats: xu[0] ?? null, initialRounds: xuRounds, initialSettled: xuSettled, cfg: { ...base, maxGapPct: 0, enabled: !off6, resetAt: resetXu } },
  };
  return <Command data={data} />;
}
