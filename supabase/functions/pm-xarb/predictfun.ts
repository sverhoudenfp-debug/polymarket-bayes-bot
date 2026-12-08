// predict.fun (BNB Chain, USDT) — alleen-lezen: rondes, orderboeken en uitslagen van "Up or Down" 5 en 15 min.
// Bronnen (dev.predict.fun):
//   GET /v1/series/{slug}/rounds?status=ACTIVE|ENDED  (header x-api-key) → categorieën met startsAt/endsAt,
//       variantData.startPrice en markets[] (id, feeRateBps, outcomes[{name, indexSet, status}], resolution, speedBump)
//   GET /v1/markets/{id}/orderbook → { asks: [[prijs, aandelen]], bids: [[prijs, aandelen]] } in de JA-uitkomst (indexSet 1);
//       NEE = complement: NEE-aanbod = 1 − JA-bod (zelfde aantal).
//   Kosten: rateBps/10000 × min(p, 1 − p) × aandelen (alleen takers). Gelijke start- en eindprijs → 50/50 uitbetaling.
// De API-sleutel staat als geheim PREDICT_API_KEY in Supabase (zelf ingevuld door de gebruiker).
import type { KBook } from "./kalshi.ts";
import type { FeeModel, Level } from "./xmath.ts";

export const PF = "https://api.predict.fun/v1";
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
export const pfKey = () => (typeof Deno !== "undefined" ? Deno.env.get("PREDICT_API_KEY") ?? "" : "");
export const pfSeries = (asset: string, tf: number) => `${asset}-updown-${tf}m`;
export const pfFee = (rateBps: number): FeeModel => ({ kind: "predict", rateBps });

export type PfMarket = {
  id: string; slug: string; start: number; end: number; startPrice: number | null; feeBps: number | null;
  upIsYes: boolean; status: string; trading: string; delayMs: number; pmConditionIds: string[];
  result: "yes" | "no" | "tie" | null;
};

export async function pfGet(path: string): Promise<unknown> {
  const key = pfKey();
  if (!key) throw new Error("geen predict.fun API-sleutel (PREDICT_API_KEY)");
  const r = await fetch(`${PF}${path}`, { headers: { accept: "application/json", "x-api-key": key } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`predict.fun ${r.status}`);
  return await r.json();
}

/** Eén ronde (categorie + eerste markt) omzetten. Up = JA als de Up-uitkomst indexSet 1 heeft. */
// deno-lint-ignore no-explicit-any
export function parsePfRound(c: any): PfMarket | null {
  const m = c?.markets?.[0];
  if (!c || !m) return null;
  // deno-lint-ignore no-explicit-any
  const outs: any[] = Array.isArray(m.outcomes) ? m.outcomes : [];
  const up = outs.find((o) => String(o?.name ?? "").toLowerCase() === "up");
  const upIsYes = up ? Number(up.indexSet) === 1 : true;
  const sp = Number(c.variantData?.startPrice ?? m.variantData?.startPrice);
  const fee = Number(m.feeRateBps ?? c.feeRateBps);
  const sb = m.speedBump;
  const delay = typeof sb === "number" ? sb : Number(sb?.delayMs ?? sb?.ms ?? 0);
  // uitslag: winnende uitkomst (status WON) of 50/50
  // deno-lint-ignore no-explicit-any
  const won = outs.filter((o: any) => String(o?.status ?? "").toUpperCase() === "WON");
  // twee "WON"-uitkomsten = gelijke prijs → 50/50 uitbetaling
  const result: PfMarket["result"] = won.length === 1 ? (String(won[0].name ?? "").toLowerCase() === "up" ? "yes" : "no") : won.length === 2 ? "tie" : null;
  return {
    id: String(m.id), slug: String(c.slug ?? ""), start: Date.parse(c.startsAt), end: Date.parse(c.endsAt),
    startPrice: Number.isFinite(sp) && sp > 0 ? sp : null, feeBps: Number.isFinite(fee) ? fee : null, upIsYes,
    status: String(m.status ?? c.status ?? ""), trading: String(m.tradingStatus ?? ""), delayMs: Number.isFinite(delay) && delay > 0 ? delay : 0,
    pmConditionIds: Array.isArray(c.polymarketConditionIds) ? c.polymarketConditionIds.map(String) : [], result,
  };
}

/** Zoek de ronde met precies dit venster (start in ms) in de reeks, eerst bij de lopende rondes, anders bij de afgelopen. */
export async function pfRound(asset: string, tf: number, startMs: number, ended = false): Promise<PfMarket | null> {
  // deno-lint-ignore no-explicit-any
  const j: any = await pfGet(`/series/${pfSeries(asset, tf)}/rounds?status=${ended ? "ENDED" : "ACTIVE"}&first=50`);
  // deno-lint-ignore no-explicit-any
  const list: any[] = Array.isArray(j?.data) ? j.data : [];
  const hit = list.find((c) => Math.abs(Date.parse(c?.startsAt) - startMs) < 2000);
  const p = hit ? parsePfRound(hit) : null;
  if (p && p.feeBps === null) {
    // kosten staan op de markt zelf; haal die op als de ronde ze niet meegeeft
    // deno-lint-ignore no-explicit-any
    const mk: any = await pfGet(`/markets/${p.id}`).catch(() => null);
    const f = Number(mk?.data?.feeRateBps ?? mk?.feeRateBps);
    if (Number.isFinite(f)) p.feeBps = f;
  }
  return p;
}

/** Orderboek naar dezelfde vorm als een Kalshi-boek: JA = Up, NEE = Down (ook als predict.fun de uitkomsten andersom nummert). */
// deno-lint-ignore no-explicit-any
export function pfToBook(j: any, upIsYes = true, now = Date.now()): KBook {
  const d = j?.data ?? j;
  const lv = (a: unknown): Level[] => (Array.isArray(a) ? a : [])
    .map((x: unknown) => Array.isArray(x) ? { price: Number(x[0]), size: Number(x[1]) } : { price: Number((x as Level)?.price), size: Number((x as Level)?.size) })
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0 && l.price > 0 && l.price < 1);
  const bids = lv(d?.bids).sort((a, b) => b.price - a.price), asks = lv(d?.asks).sort((a, b) => a.price - b.price);
  const flip = (l: Level) => ({ price: r4(1 - l.price), size: l.size });
  const yesAsks = asks, yesBids = bids;
  const noAsks = bids.map(flip).sort((a, b) => a.price - b.price), noBids = asks.map(flip).sort((a, b) => b.price - a.price);
  return upIsYes ? { yesAsks, yesBids, noAsks, noBids, fetchedAt: now } : { yesAsks: noAsks, yesBids: noBids, noAsks: yesAsks, noBids: yesBids, fetchedAt: now };
}

export async function pfBook(id: string, upIsYes: boolean): Promise<KBook> {
  return pfToBook(await pfGet(`/markets/${id}/orderbook`), upIsYes);
}
