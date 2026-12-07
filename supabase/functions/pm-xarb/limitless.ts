// Limitless Exchange (Base, USDC) — alleen-lezen: markten, orderboeken en uitslagen van de terugkerende
// "Up or Down"-rondes van 5 en 15 minuten. Geen account, geen orders.
//
// Bronnen (docs.limitless.exchange):
//   GET /markets/{slug}            → tokens, status, winningOutcomeIndex (0 = Up/Ja, 1 = Down/Nee),
//                                    metadata.externalSlug (de Polymarket-ronde waar deze markt aan gekoppeld is),
//                                    settings.takerDelayMs (kooporders worden zo lang vastgehouden)
//   GET /markets/{slug}/orderbook  → ALLEEN het JA/Up-boek; prijzen 0–1, aantallen in 1e6-eenheden.
//                                    NEE/Down kopen = een JA-bod raken: prijs 1 − bod (zelfde aantal).
// Kosten (takers, nieuwe venues): 5% × (1 − p) van de USDC-waarde = 0,05 × C × p × (1 − p).
import type { KBook } from "./kalshi.ts";
import type { FeeModel, Level } from "./xmath.ts";

export const LL = "https://api.limitless.exchange";
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** Slug van een Limitless-ronde: btc-up-or-down-15-min-<start in seconden>. */
export const llSlug = (asset: string, startMs: number, tf: number) => `${asset}-up-or-down-${tf}-min-${Math.round(startMs / 1000)}`;
/** De Polymarket-ronde met hetzelfde venster: btc-updown-15m-<start in seconden>. */
export const pmSlugTf = (asset: string, startMs: number, tf: number) => `${asset}-updown-${tf}m-${Math.round(startMs / 1000)}`;

/** Kostenmodel van Limitless (zelfde vorm als Polymarket: tarief × C × p × (1 − p)). */
export const llFee = (rate: number): FeeModel => ({ kind: "polymarket", rate, exponent: 1 });

export type LMarket = {
  slug: string; id: string; status: string; open: string; close: string; external: string | null; delayMs: number;
  feeOn: boolean; openPrice: number | null; result: "yes" | "no" | null;
};

// deno-lint-ignore no-explicit-any
export function parseLlMarket(m: any): LMarket | null {
  if (!m || typeof m !== "object" || !m.slug) return null;
  const md = m.metadata ?? {}, st = m.settings ?? {};
  const exp = Number(m.expirationTimestamp);
  const delay = Number(st.takerDelayMs ?? md.takerDelayMs ?? 0);
  const op = Number(md.openPrice);
  const w = m.winningOutcomeIndex;
  return {
    slug: String(m.slug), id: String(m.id ?? ""), status: String(m.status ?? ""),
    open: String(m.startAt ?? md.openPriceCapturedAt ?? ""), close: Number.isFinite(exp) ? new Date(exp).toISOString() : "",
    external: md.externalSlug ? String(md.externalSlug) : null, delayMs: Number.isFinite(delay) && delay > 0 ? delay : 0,
    feeOn: md.fee !== false, openPrice: Number.isFinite(op) && op > 0 ? op : null,
    result: m.status === "RESOLVED" && (w === 0 || w === 1) ? (w === 0 ? "yes" : "no") : null,
  };
}

export async function llMarket(slug: string): Promise<LMarket | null> {
  const r = await fetch(`${LL}/markets/${encodeURIComponent(slug)}`, { headers: { accept: "application/json" } });
  if (r.status === 404 || r.status === 400) return null;
  if (!r.ok) throw new Error(`Limitless ${r.status}`);
  return parseLlMarket(await r.json());
}

/** Orderboek van Limitless omzetten naar dezelfde vorm als een Kalshi-boek (JA = Up, NEE = Down). */
// deno-lint-ignore no-explicit-any
export function llToBook(j: any, now = Date.now()): KBook {
  const lv = (a: unknown): Level[] => (Array.isArray(a) ? a : [])
    // deno-lint-ignore no-explicit-any
    .map((x: any) => ({ price: Number(x?.price), size: Number(x?.size) / 1e6 }))
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0 && l.price > 0 && l.price < 1);
  const bids = lv(j?.bids).sort((a, b) => b.price - a.price), asks = lv(j?.asks).sort((a, b) => a.price - b.price);
  const flip = (l: Level) => ({ price: r4(1 - l.price), size: l.size });
  return {
    yesAsks: asks, yesBids: bids,
    noAsks: bids.map(flip).sort((a, b) => a.price - b.price),
    noBids: asks.map(flip).sort((a, b) => b.price - a.price),
    fetchedAt: now,
  };
}

export async function llBook(slug: string): Promise<KBook> {
  const r = await fetch(`${LL}/markets/${encodeURIComponent(slug)}/orderbook?_=${Date.now()}`, { headers: { accept: "application/json", "cache-control": "no-cache" } });
  if (!r.ok) throw new Error(`Limitless-orderboek ${r.status}`);
  return llToBook(await r.json());
}
