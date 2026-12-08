// Commandocentrum: strategie 6 (hoofdstrategie, Polymarket US ⇄ Kalshi) en strategie 10 (test, Polymarket ⇄ predict.fun)
// als twee vensters naast elkaar. De server haalt de eerste gegevens op; daarna ververst alles zichzelf.
import { q, type Settings } from "@/lib/db";
import Command, { type SData, type SRow } from "./Command";
import type { XcStats, XRound } from "./XcBoard";

export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams: Promise<{ s?: string }> }) {
  const sp = await searchParams;
  const settingsRows = await q<Settings>("pm_settings", "select=*");
  const s = (settingsRows[0] ?? {}) as Record<string, unknown>;
  const resetXu = String(s.xu15_reset_at ?? "1970-01-01T00:00:00Z"), resetXp = String(s.xp_reset_at ?? "1970-01-01T00:00:00Z");
  const enc = encodeURIComponent;
  const sCols = "select=id,asset,start_ts,settled_at,pnl,invested,pairs,mismatch";
  const [xu, xuRounds, xuSettled, xp, xpRounds, xpSettled] = await Promise.all([
    q<XcStats>("pm_xu15_stats", "select=*"),
    q<XRound>("pm_xu15_rounds", `select=*&start_ts=gte.${enc(resetXu)}&order=start_ts.desc&limit=400`),
    q<SRow>("pm_xu15_rounds", `${sCols}&status=eq.settled&start_ts=gte.${enc(resetXu)}&order=settled_at.asc&limit=20000`),
    q<XcStats>("pm_xp_stats", "select=*"),
    q<XRound>("pm_xp_rounds", `select=*&start_ts=gte.${enc(resetXp)}&order=start_ts.desc&limit=400`),
    q<SRow>("pm_xp_rounds", `${sCols},tf&status=eq.settled&start_ts=gte.${enc(resetXp)}&order=settled_at.asc&limit=20000`),
  ]);
  // gedeelde regels van strategie 6 (strategie 10 gebruikt dezelfde)
  const base = {
    maxCombined: Number(s.xu15_max_combined ?? 0.97), minNet: Number(s.xu15_min_net_per_pair ?? 0.01), safety: Number(s.xu15_safety_margin ?? 0.005),
    maxUsd: Number(s.xu15_max_usd_per_round ?? 20), entryAfter: Number(s.xu15_entry_after_sec ?? 15) * 1000,
    stopBefore: Number(s.xu15_stop_before_end_sec ?? 120) * 1000,
    stake: s.xu15_stake_compound === false ? undefined : { pct: Number(s.xu15_stake_pct ?? 0.2), bigPct: Number(s.xu15_big_stake_pct ?? 0.4) },
  };
  const off6 = s.xu15_enabled === false || !!s.xu15_kill_switch || !!s.kill_switch;
  const off10 = s.xp_enabled === false || !!s.xp_kill_switch || !!s.kill_switch;
  const cfg10 = { ...base, maxGapPct: Number(s.xp_max_gap_pct ?? 0.00008), minBufferPct: Number(s.xp_min_buffer_pct ?? 0.0002), enabled: !off10, resetAt: resetXp };
  const data: Record<"6" | "10", SData> = {
    "6": { stats: xu[0] ?? null, initialRounds: xuRounds, initialSettled: xuSettled, cfg: { ...base, maxGapPct: 0, enabled: !off6, resetAt: resetXu } },
    "10": {
      stats: xp[0] ?? null, initialRounds: xpRounds, initialSettled: xpSettled, cfg: cfg10,
      cfg5: { ...cfg10, entryAfter: Number(s.xp_5m_entry_after_sec ?? 10) * 1000, stopBefore: Number(s.xp_5m_stop_before_end_sec ?? 60) * 1000, winMs: 300_000 },
    },
  };
  return <Command data={data} initial={sp.s === "10" ? "10" : "6"} />;
}
