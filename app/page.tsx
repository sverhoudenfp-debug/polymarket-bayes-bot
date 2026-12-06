// Vijf strategieën (4, 5, 6, 7 en 8), elk met eigen testsaldo. Strategie 6 is het hoofdvenster.
// De server haalt de eerste gegevens op; daarna ververst alles zichzelf.
import { q, type Settings } from "@/lib/db";
import type { XaStats, XExec, XOpp, XPair } from "./CrossBoard";
import type { XcStats, XRound } from "./XcBoard";
import type { UsGroup, UsPair, XusStats } from "./UsAllBoard";
import type { LadScan, LadStats, LadTrade } from "./LadBoard";
import Workspace, { type Sid, type Sub } from "./Workspace";

export const dynamic = "force-dynamic";

export default async function Page({ searchParams }: { searchParams: Promise<{ s?: string; d?: string; t?: string }> }) {
  const sp = await searchParams;
  const sel: Sid = sp.s === "xa" || sp.s === "xc" || sp.s === "xl" || sp.s === "xg" ? sp.s : "xu";
  const sub: Sub = sp.d === "all" ? "all" : "15m";
  const settingsRows = await q<Settings>("pm_settings", "select=*");
  const s = (settingsRows[0] ?? {}) as Record<string, unknown>;
  const epoch = "1970-01-01T00:00:00Z";
  const resetXa = String(s.xa_reset_at ?? epoch), resetXc = String(s.xc15_reset_at ?? epoch), resetXu = String(s.xu15_reset_at ?? epoch), resetXus = String(s.xus_reset_at ?? epoch), resetLad = String(s.lad_reset_at ?? epoch), resetXg = String(s.xg15_reset_at ?? epoch);
  const enc = encodeURIComponent;
  const nowIso = new Date().toISOString();
  const [xa, pairs, opps, execs, xc, xcRounds, xu, xuRounds, xus, usPairs, usGroups, lad, ladScan, ladTrades, xg, xgRounds] = await Promise.all([
    q<XaStats>("pm_xa_stats", "select=*"),
    q<XPair>("pm_cross_markets", "select=id,pm_question,kalshi_title,kalshi_market_id,polymarket_market_id,matching_status,market_type,best_combined,price_at,pm_end,kalshi_close&matching_status=in.(approved,ai_checked,experimental)&order=best_combined.asc.nullslast&limit=80"),
    q<XOpp>("pm_cross_opportunities", `select=*&last_seen=gte.${enc(resetXa)}&order=last_seen.desc&limit=60`),
    q<XExec>("pm_cross_execution", `select=*,pm_cross_trades(*)&created_at=gte.${enc(resetXa)}&order=created_at.desc&limit=200`),
    q<XcStats>("pm_xc15_stats", "select=*"),
    q<XRound>("pm_xc15_rounds", `select=*&start_ts=gte.${enc(resetXc)}&order=start_ts.desc&limit=400`),
    q<XcStats>("pm_xu15_stats", "select=*"),
    q<XRound>("pm_xu15_rounds", `select=*&start_ts=gte.${enc(resetXu)}&order=start_ts.desc&limit=400`),
    q<XusStats>("pm_xus_stats", "select=*"),
    q<UsPair>("pm_us_pairs", `select=id,us_slug,k_ticker,kind,asset,label,us_question,k_title,us_end,relation,status,reject_reason,best_combined,price_at,quotes,note,checks&status=eq.active&us_end=gt.${enc(nowIso)}&order=best_combined.asc.nullslast&limit=300`),
    q<UsGroup>("pm_us_groups", `select=*&created_at=gte.${enc(resetXus)}&order=created_at.desc&limit=200`),
    q<LadStats>("pm_lad_stats", "select=*"),
    q<LadScan>("pm_lad_scan", `select=*&settle_at=gt.${enc(nowIso)}&order=settle_at.asc&limit=80`),
    q<LadTrade>("pm_lad_trades", `select=*&created_at=gte.${enc(resetLad)}&order=created_at.desc&limit=200`),
    q<XcStats>("pm_xg15_stats", "select=*"),
    q<XRound>("pm_xg15_rounds", `select=*&start_ts=gte.${enc(resetXg)}&order=start_ts.desc&limit=400`),
  ]);
  const off = (pre: string) => s[`${pre}_enabled`] === false || !!s[`${pre}_kill_switch`] || !!s.kill_switch;
  return (
    <Workspace sel={sel} sub={sub} gtf={sp.t === "5" ? 5 : 15} xa={xa[0] ?? null}
      xc={xc[0] ?? null} xcRounds={xcRounds}
      xcCfg={{ maxCombined: Number(s.xc15_max_combined ?? 0.97), minNet: Number(s.xc15_min_net_per_pair ?? 0.01), safety: Number(s.xc15_safety_margin ?? 0.005),
        maxUsd: Number(s.xc15_max_usd_per_round ?? 30), maxGapPct: Number(s.xc15_max_ref_gap_pct ?? 0.0003), entryAfter: Number(s.xc15_entry_after_sec ?? 15) * 1000,
        stopBefore: Number(s.xc15_stop_before_end_sec ?? 60) * 1000, enabled: !off("xc15"), resetAt: resetXc }}
      xu={xu[0] ?? null} xuRounds={xuRounds}
      xuCfg={{ maxCombined: Number(s.xu15_max_combined ?? 0.97), minNet: Number(s.xu15_min_net_per_pair ?? 0.01), safety: Number(s.xu15_safety_margin ?? 0.005),
        maxUsd: Number(s.xu15_max_usd_per_round ?? 20), maxGapPct: 0, entryAfter: Number(s.xu15_entry_after_sec ?? 15) * 1000,
        stopBefore: Number(s.xu15_stop_before_end_sec ?? 120) * 1000, enabled: !off("xu15"), resetAt: resetXu,
        stake: s.xu15_stake_compound === false ? undefined : { pct: Number(s.xu15_stake_pct ?? 0.2), bigPct: Number(s.xu15_big_stake_pct ?? 0.4) } }}
      xg={xg[0] ?? null} xgRounds={xgRounds}
      xgCfg={{ maxCombined: Number(s.xg15_max_combined ?? 0.97), minNet: Number(s.xg15_min_net_per_pair ?? 0.005), safety: Number(s.xg15_safety_margin ?? 0.005),
        maxUsd: Number(s.xg15_max_usd_per_round ?? 20), maxGapPct: Number(s.xg15_max_ref_gap_pct ?? 0.0002), entryAfter: Number(s.xg15_entry_after_sec ?? 15) * 1000,
        stopBefore: Number(s.xg15_stop_before_end_sec ?? 120) * 1000, enabled: !off("xg15"), resetAt: resetXg }}
      xus={xus[0] ?? null} usPairs={usPairs} usGroups={usGroups}
      lad={lad[0] ?? null} ladScan={ladScan} ladTrades={ladTrades}
      ladCfg={{ maxCombined: Number(s.lad_max_combined ?? 0.97), minNet: Number(s.lad_min_net_per_pair ?? 0.005), maxUsd: Number(s.lad_max_usd_per_trade ?? 20),
        maxOpen: Number(s.lad_max_open ?? 8), maxHours: Number(s.lad_max_hours ?? 24), enabled: !off("lad"), resetAt: resetLad }}
      xusCfg={{ maxCombined: Number(s.xus_max_combined ?? 0.97), minNet: Number(s.xus_min_net_per_pair ?? 0.01), maxHours: Number(s.xus_max_hours ?? 48), enabled: !off("xus"), resetAt: resetXus }}
      cross={{ pairs, opps, execs, maxCombined: Number(s.xa_max_combined ?? 0.99), minProfit: Number(s.xa_min_profit_per_pair ?? 0.005), minRoi: Number(s.xa_min_roi ?? 0.005), enabled: !!s.xa_enabled && !s.xa_kill_switch && !s.kill_switch, maxHours: Number(s.xa_max_hours_to_close ?? 48) }} />
  );
}
