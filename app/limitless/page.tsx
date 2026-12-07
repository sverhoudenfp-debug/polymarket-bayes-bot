// Strategie 9 (TEST): Polymarket ↔ Limitless, 15 en 5 min Up/Down. Eenvoudige pagina: saldo, trades en details.
import { q, type Settings } from "@/lib/db";
import type { XcStats, XRound } from "../XcBoard";
import LlView from "./LlView";

export const dynamic = "force-dynamic";
export const metadata = { title: "Test · Polymarket ↔ Limitless" };

export default async function Page({ searchParams }: { searchParams: Promise<{ t?: string }> }) {
  const sp = await searchParams;
  const settingsRows = await q<Settings>("pm_settings", "select=*");
  const s = (settingsRows[0] ?? {}) as Record<string, unknown>;
  const reset = String(s.xl_reset_at ?? "1970-01-01T00:00:00Z");
  const [st, rounds] = await Promise.all([
    q<XcStats>("pm_xl_stats", "select=*"),
    q<XRound>("pm_xl_rounds", `select=*&start_ts=gte.${encodeURIComponent(reset)}&order=start_ts.desc&limit=400`),
  ]);
  const off = s.xl_enabled === false || !!s.xl_kill_switch || !!s.kill_switch;
  const base = {
    maxCombined: Number(s.xu15_max_combined ?? 0.97), minNet: Number(s.xu15_min_net_per_pair ?? 0.01), safety: Number(s.xu15_safety_margin ?? 0.005),
    maxUsd: Number(s.xu15_max_usd_per_round ?? 20), maxGapPct: 0, enabled: !off, resetAt: reset,
    stake: s.xu15_stake_compound === false ? undefined : { pct: Number(s.xu15_stake_pct ?? 0.2), bigPct: Number(s.xu15_big_stake_pct ?? 0.4) },
  };
  return (
    <LlView tf={sp.t === "5" ? 5 : 15} stats={st[0] ?? null} rounds={rounds}
      cfg15={{ ...base, entryAfter: Number(s.xu15_entry_after_sec ?? 15) * 1000, stopBefore: Number(s.xu15_stop_before_end_sec ?? 120) * 1000 }}
      cfg5={{ ...base, entryAfter: Number(s.xl_5m_entry_after_sec ?? 10) * 1000, stopBefore: Number(s.xl_5m_stop_before_end_sec ?? 60) * 1000 }} />
  );
}
