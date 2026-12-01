// Kalshi-koppeling (alleen openbare marktdata, geen account nodig).
// Bron: docs.kalshi.com — basis-URL https://api.elections.kalshi.com/trade-api/v2
//   GET /markets                     (status, mve_filter, limit ≤ 1000, cursor)
//   GET /markets/{ticker}            (één markt, ook voor de uitslag)
//   GET /markets/orderbooks?tickers= (max 100 tickers; alleen biedingen, asks = 1 − bod aan de andere kant)
//   GET /series/{series_ticker}      (fee_type, fee_multiplier, settlement_sources)
// Orders plaatsen vereist later KALSHI_API_KEY + KALSHI_PRIVATE_KEY (RSA-ondertekening); dat is bewust NIET gebouwd.
import type { FeeModel, Level } from "./xmath.ts";
import { tokensOf } from "./text.ts";

export const KALSHI = "https://api.elections.kalshi.com/trade-api/v2";

async function kGet(path: string, ms = 12000): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetch(`${KALSHI}${path}`, { headers: { accept: "application/json" }, signal: ctrl.signal });
      if (r.status === 429) { await new Promise((res) => setTimeout(res, 800 * (attempt + 1))); continue; }
      if (!r.ok) throw new Error(`Kalshi ${r.status}: ${(await r.text()).slice(0, 160)}`);
      return await r.json();
    } finally {
      clearTimeout(t);
    }
  }
  throw new Error("Kalshi: te veel verzoeken (429)");
}

const n = (v: unknown): number | null => {
  const x = typeof v === "string" ? parseFloat(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(x) ? x : null;
};
const r4 = (x: number) => Math.round(x * 10000) / 10000;

/** Series-ticker = deel van de event-ticker vóór het eerste streepje (bv. KXBTCD-26NOV2817 → KXBTCD). */
export const seriesOf = (eventTicker: string | null | undefined) => (eventTicker ?? "").split("-")[0] || null;

export type KalshiMarketRow = {
  ticker: string; event_ticker: string | null; series_ticker: string | null; title: string | null;
  yes_sub_title: string | null; no_sub_title: string | null; rules_primary: string | null; rules_secondary: string | null;
  close_time: string | null; expected_expiration_time: string | null; status: string | null; result: string | null;
  yes_bid: number | null; yes_ask: number | null; no_bid: number | null; no_ask: number | null;
  volume_24h: number | null; tick_step: number | null; search_text: string; updated_at: string;
};

export function kalshiRow(m: Record<string, any>): KalshiMarketRow { // eslint-disable-line @typescript-eslint/no-explicit-any
  return {
    ticker: String(m.ticker),
    event_ticker: m.event_ticker ?? null,
    series_ticker: seriesOf(m.event_ticker),
    title: m.title ?? null,
    yes_sub_title: m.yes_sub_title ?? null,
    no_sub_title: m.no_sub_title ?? null,
    rules_primary: null,   // regelteksten pas ophalen bij de AI-controle (database klein houden)
    rules_secondary: null,
    close_time: m.close_time ?? null,
    expected_expiration_time: m.expected_expiration_time ?? null,
    status: m.status ?? null,
    result: m.result || null,
    yes_bid: n(m.yes_bid_dollars), yes_ask: n(m.yes_ask_dollars), no_bid: n(m.no_bid_dollars), no_ask: n(m.no_ask_dollars),
    volume_24h: n(m.volume_24h_fp),
    search_text: tokensOf(`${m.title ?? ""} ${m.yes_sub_title ?? ""}`).join(" ").slice(0, 500),
    tick_step: n(m.price_ranges?.[0]?.step),
    updated_at: new Date().toISOString(),
  };
}

/** Eén pagina open markten (zonder combinaties/multivariate events). */
export async function kalshiMarketsPage(cursor: string | null): Promise<{ markets: Record<string, any>[]; cursor: string | null }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const q = `/markets?status=open&mve_filter=exclude&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
  const j = await kGet(q, 25000);
  return { markets: j?.markets ?? [], cursor: j?.cursor || null };
}

export async function kalshiMarket(ticker: string) {
  const j = await kGet(`/markets/${encodeURIComponent(ticker)}`);
  return j?.market ?? null;
}

/** Meerdere markten in één verzoek (max ±50 tickers), voor snelle prijscontroles. */
export async function kalshiMarketsByTicker(tickers: string[]): Promise<Record<string, any>[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!tickers.length) return [];
  const j = await kGet(`/markets?tickers=${tickers.map(encodeURIComponent).join(",")}&limit=${tickers.length}`);
  return j?.markets ?? [];
}

/** Alle markten van één Kalshi-event (bv. KXBTCD-26DEC0117 = alle drempels voor 17:00 ET). */
export async function kalshiEventMarkets(eventTicker: string): Promise<Record<string, any>[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const j = await kGet(`/markets?event_ticker=${encodeURIComponent(eventTicker)}&limit=500`);
  return j?.markets ?? [];
}

export async function kalshiSeries(ticker: string) {
  const j = await kGet(`/series/${encodeURIComponent(ticker)}`);
  const s = j?.series;
  if (!s) return null;
  return {
    ticker, title: s.title ?? null, category: s.category ?? null,
    fee_type: s.fee_type ?? null, fee_multiplier: n(s.fee_multiplier),
    settlement_sources: s.settlement_sources ?? null, updated_at: new Date().toISOString(),
  };
}

/** Kostenmodel uit de series-gegevens. Alleen gedocumenteerde varianten; al het andere = onbekend. */
export function kalshiFeeModel(feeType: string | null, multiplier: number | null): FeeModel {
  if (!feeType) return { kind: "unknown", reason: "Kalshi-kostentype ontbreekt" };
  if (["quadratic", "quadratic_with_maker_fees", "quadratic_with_combo_maker_fees"].includes(feeType)) {
    // wij nemen altijd liquiditeit weg (taker): 0.07 × M × C × P × (1 − P), naar boven afgerond op centen
    return { kind: "kalshi", rate: 0.07, multiplier: multiplier ?? 1 };
  }
  return { kind: "unknown", reason: `Kalshi-kostentype '${feeType}' niet ondersteund` };
}

export type KBook = { yesAsks: Level[]; noAsks: Level[]; yesBids: Level[]; noBids: Level[]; fetchedAt: number };

function toBook(ob: Record<string, any> | undefined): KBook { // eslint-disable-line @typescript-eslint/no-explicit-any
  const lv = (arr: unknown) => (Array.isArray(arr) ? arr : [])
    .map((x: unknown[]) => ({ price: Number(x[0]), size: Number(x[1]) }))
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0);
  const yesB = lv(ob?.yes_dollars), noB = lv(ob?.no_dollars);
  return {
    yesBids: yesB, noBids: noB,
    // YES kopen = een NEE-bod raken: prijs 1 − bod (docs: "YES ask = 1.00 − highest no_dollars price")
    yesAsks: noB.map((l) => ({ price: r4(1 - l.price), size: l.size })).sort((a, b) => a.price - b.price),
    noAsks: yesB.map((l) => ({ price: r4(1 - l.price), size: l.size })).sort((a, b) => a.price - b.price),
    fetchedAt: Date.now(),
  };
}

/** Orderboeken voor veel markten tegelijk (per 100). */
export async function kalshiBooks(tickers: string[]): Promise<Map<string, KBook>> {
  const out = new Map<string, KBook>();
  for (let i = 0; i < tickers.length; i += 100) {
    const chunk = tickers.slice(i, i + 100);
    const j = await kGet(`/markets/orderbooks?${chunk.map((t) => `tickers=${encodeURIComponent(t)}`).join("&")}`);
    for (const ob of j?.orderbooks ?? []) out.set(String(ob.ticker), toBook(ob.orderbook_fp));
  }
  return out;
}

/** Eén orderboek (voor de tweede kant, vlak na de gesimuleerde vertraging). */
export async function kalshiBook(ticker: string): Promise<KBook> {
  const j = await kGet(`/markets/${encodeURIComponent(ticker)}/orderbook`);
  return toBook(j?.orderbook_fp);
}
