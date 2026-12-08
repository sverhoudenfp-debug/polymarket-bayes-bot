// OmenX — koppeling (orderboek, kosten, uitslag) voor strategie 11 (OmenX ↔ Kalshi), plus het oude meekijken (jobOmx, niet meer ingepland).
// OmenX kopieert de Polymarket-rondes (zelfde naam, zelfde Chainlink-regels) als hefboomproduct met een eigen orderboek (CLOB).
// Kosten OmenX (eigen API): 0,4% van het orderbedrag + 5% van de winst bij winnen.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { loadPm, pmBooks, type PmM } from "./xl.ts";
import { type Level, takerFee } from "./xmath.ts";

const OMX = "https://www.omenx.com/pub";
export const OMX_ASSETS = ["btc", "eth", "sol"] as const;
export const OMX_TFS = [15, 5] as const;
export const OMX_TAKER = 0.004, OMX_WIN_COMMISSION = 0.05;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type OmxRound = { eventId: string; marketId: string; start: number; end: number; up: number | null; down: number | null; status: string; open: number | null };

// deno-lint-ignore no-explicit-any
export function parseOmxRounds(j: any): OmxRound[] {
  // deno-lint-ignore no-explicit-any
  const items: any[] = Array.isArray(j?.data?.items) ? j.data.items : [];
  return items.map((x) => {
    // deno-lint-ignore no-explicit-any
    const o = (side: string) => { const v = Number((x.outcomes ?? []).find((y: any) => y?.side === side)?.displayPrice); return Number.isFinite(v) ? v : null; };
    const open = Number(x.underlying?.open);
    return { eventId: String(x.eventId), marketId: String(x.marketId), start: Number(x.roundStartTime), end: Number(x.endTime), up: o("YES"), down: o("NO"), status: String(x.effectiveStatus ?? x.status ?? ""), open: Number.isFinite(open) ? open : null };
  });
}

export async function omxRounds(asset: string, tf: number): Promise<OmxRound[]> {
  const r = await fetch(`${OMX}/event/crypto/rounds/current?interval=${tf}m&assetCode=${asset.toUpperCase()}`, { headers: { accept: "application/json", "X-Time-Zone": "UTC" } });
  if (!r.ok) throw new Error(`OmenX ${r.status}`);
  return parseOmxRounds(await r.json());
}

/**
 * Geschat netto resultaat per paar als je de OmenX-prijs zou kunnen kopen:
 * kosten = Polymarket-prijs + Polymarket-kosten + OmenX-prijs × (1 + 0,4%); slechtste uitbetaling = OmenX wint en houdt 5% van de winst in.
 */
export function omxNet(pmAsk: number, pmFeePer: number, omx: number): number {
  const cost = pmAsk + pmFeePer + omx * (1 + OMX_TAKER);
  const worstPay = 1 - OMX_WIN_COMMISSION * (1 - omx);
  return r4(worstPay - cost);
}

export async function jobOmx(db: SupabaseClient): Promise<string> {
  await db.from("pm_omx_ticks").delete().lt("ts", iso(Date.now() - 3 * 24 * 3600_000));
  const t0 = Date.now(), pmC = new Map<string, PmM | null>();
  let polls = 0, rows = 0, err = "";
  while (Date.now() - t0 < 52_000) {
    polls++;
    const now = Date.now();
    try {
      const jobs = OMX_TFS.flatMap((tf) => OMX_ASSETS.map((a) => ({ a, tf })));
      const got = await Promise.all(jobs.map(async ({ a, tf }) => {
        const W = tf * 60_000, start = Math.floor(now / W) * W;
        const om = (await omxRounds(a, tf).catch(() => [])).find((x) => Math.abs(x.start - start) < 2000) ?? null;
        const key = `${a}:${tf}:${start}`;
        if (!pmC.has(key)) pmC.set(key, await loadPm(a, start, tf).catch(() => null));
        return { a, tf, start, om, pm: pmC.get(key) ?? null };
      }));
      const have = got.filter((x) => x.om && x.pm);
      const pb = have.length ? await pmBooks(have.flatMap((x) => [x.pm!.up, x.pm!.down])) : new Map();
      // laatst bekende predict.fun-prijzen (uit strategie 10) voor dezelfde ronde
      const { data: pfr } = await db.from("pm_xp_rounds").select("id, asset, tf, start_ts").in("start_ts", [...new Set(have.map((x) => iso(x.start)))]);
      const ins = [];
      for (const x of have) {
        const up = pb.get(x.pm!.up), dn = pb.get(x.pm!.down);
        const best = (l?: Level[]) => l?.[0]?.price ?? null;
        const pu = best(up?.asks), pd = best(dn?.asks);
        const fee = (p: number | null) => p === null ? 0 : (takerFee(x.pm!.fee, 1, p) ?? 0);
        const rid = (pfr ?? []).find((r) => r.asset === x.a && Number(r.tf) === x.tf && Date.parse(r.start_ts) === x.start)?.id;
        let pfu: number | null = null, pfd: number | null = null;
        if (rid) {
          const { data: t } = await db.from("pm_xp_ticks").select("k_yes_ask, k_no_ask, ts").eq("round_id", rid).order("id", { ascending: false }).limit(1);
          if (t?.[0] && now - Date.parse(t[0].ts) < 5000) { pfu = t[0].k_yes_ask; pfd = t[0].k_no_ask; }
        }
        const om = x.om!;
        ins.push({
          asset: x.a, tf: x.tf, start_ts: iso(x.start), omx_event: om.eventId, omx_status: om.status, omx_up: om.up, omx_down: om.down, omx_open: om.open,
          pm_up_ask: pu, pm_down_ask: pd, pf_up_ask: pfu, pf_down_ask: pfd,
          // Polymarket UP + OmenX DOWN, en Polymarket DOWN + OmenX UP (ruwe som en geschatte netto winst per paar)
          c_pmup_omdown: pu !== null && om.down !== null ? r4(pu + om.down) : null,
          c_pmdown_omup: pd !== null && om.up !== null ? r4(pd + om.up) : null,
          net_pmup_omdown: pu !== null && om.down !== null ? omxNet(pu, fee(pu), om.down) : null,
          net_pmdown_omup: pd !== null && om.up !== null ? omxNet(pd, fee(pd), om.up) : null,
        });
      }
      if (ins.length) { await db.from("pm_omx_ticks").insert(ins); rows += ins.length; }
    } catch (e) { err = String(e).slice(0, 120); await sleep(3000); }
    await sleep(Math.max(200, 2000 - (Date.now() - now)));
  }
  return `OmenX meekijken: ${polls} rondes bekeken, ${rows} prijsregels opgeslagen${err ? ` · laatste fout: ${err}` : ""}.`;
}

// ---------------------------------------------------------------- voor strategie 11 (OmenX ↔ Kalshi)

/** Kosten van OmenX zoals hun eigen API ze geeft (queryDetail: takerFee 0,004 en winningCommissionRate 0,05). */
export const omxFee = (taker = OMX_TAKER, win = OMX_WIN_COMMISSION) => ({ kind: "omenx" as const, taker, win });

export type OmxBook = { up: { asks: Level[]; bids: Level[] }; down: { asks: Level[]; bids: Level[] }; fetchedAt: number };

/** Eén orderboek (in de Up/JA-weergave): Up kopen = Up-aanbod; Down kopen = 1 − Up-bod (zelfde aantal). */
// deno-lint-ignore no-explicit-any
export function omxToBook(j: any, now = Date.now()): OmxBook {
  const d = j?.data ?? j;
  const lv = (a: unknown): Level[] => (Array.isArray(a) ? a : [])
    // deno-lint-ignore no-explicit-any
    .map((x: any) => ({ price: Number(x?.price), size: Number(x?.size ?? x?.amount) }))
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0 && l.price > 0 && l.price < 1);
  const view = String(d?.viewOutcomeSide ?? "YES").toUpperCase();
  let asks = lv(d?.asks).sort((a, b) => a.price - b.price), bids = lv(d?.bids).sort((a, b) => b.price - a.price);
  const flip = (l: Level) => ({ price: r4(1 - l.price), size: l.size });
  if (view === "NO") { const a2 = bids.map(flip).sort((a, b) => a.price - b.price), b2 = asks.map(flip).sort((a, b) => b.price - a.price); asks = a2; bids = b2; }
  return {
    up: { asks, bids },
    down: { asks: bids.map(flip).sort((a, b) => a.price - b.price), bids: asks.map(flip).sort((a, b) => b.price - a.price) },
    fetchedAt: now,
  };
}

export async function omxBook(marketId: string): Promise<OmxBook> {
  const r = await fetch(`${OMX}/market/queryBook?market=${encodeURIComponent(marketId)}&view_outcome_side=YES`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`OmenX-orderboek ${r.status}`);
  const j = await r.json();
  if (j?.code !== 0) throw new Error(`OmenX-orderboek: ${j?.msg ?? "fout"}`);
  return omxToBook(j);
}

/** Kun je nu nieuwe posities openen? (OmenX zet een markt op "alleen sluiten" als de kansen te scheef staan.) */
export async function omxCanOpen(marketId: string): Promise<{ ok: boolean; reason: string | null; taker: number; win: number }> {
  const r = await fetch(`${OMX}/market/querySnapshot?market=${encodeURIComponent(marketId)}&view_outcome_side=YES`, { headers: { accept: "application/json" } });
  if (!r.ok) return { ok: false, reason: `OmenX ${r.status}`, taker: OMX_TAKER, win: OMX_WIN_COMMISSION };
  const d = (await r.json())?.data ?? {};
  const mode = String(d?.statePublic?.tradeMode ?? ""), life = String(d?.statePublic?.marketLifecycle ?? "");
  const taker = Number(d?.feePublic?.takerBaseBps) / 10000, win = Number(d?.feePublic?.winningCommissionRate);
  const ok = life === "TRADING" && mode !== "CLOSE_ONLY" && mode !== "HALTED";
  return { ok, reason: ok ? null : (d?.statePublic?.tradeModeReasonText ?? `OmenX: ${mode || life}`), taker: Number.isFinite(taker) && taker > 0 ? taker : OMX_TAKER, win: Number.isFinite(win) && win >= 0 ? win : OMX_WIN_COMMISSION };
}

/** Uitslag van een OmenX-ronde: "up", "down" of nog niet bekend. */
export async function omxResult(eventId: string): Promise<{ result: "up" | "down" | null; open: number | null; final: number | null }> {
  const r = await fetch(`${OMX}/event/crypto/rounds/settlement?eventId=${encodeURIComponent(eventId)}`, { headers: { accept: "application/json" } });
  if (!r.ok) return { result: null, open: null, final: null };
  const d = (await r.json())?.data ?? {};
  const res = String(d.result ?? "").toUpperCase();
  return { result: res === "UP" ? "up" : res === "DOWN" ? "down" : null, open: Number(d.openPrice) || null, final: Number(d.finalPrice) || null };
}
