// OmenX — ALLEEN MEEKIJKEN (geen strategie, geen aankopen).
// OmenX kopieert de Polymarket-rondes (zelfde naam, zelfde Chainlink-regels) als hefboomproduct. Er is geen openbaar
// orderboek: de site toont een eigen prijs voor Up en Down (samen 1,00). Deze taak slaat elke ±2 s die prijzen op naast de
// echte verkoopprijzen op Polymarket (en de laatst bekende van predict.fun), zodat je kunt zien of er echt gaten zijn.
// Kosten OmenX (eigen API): 0,4% van het orderbedrag + 5% van de winst bij winnen. Ingeschat in "netto paar" (zie onder).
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
