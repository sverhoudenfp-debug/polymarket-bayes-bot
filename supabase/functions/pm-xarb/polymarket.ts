// Alles wat met de Polymarket-API te maken heeft

export const GAMMA = "https://gamma-api.polymarket.com";

export const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? parseFloat(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
export const parseArr = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    try {
      const a = JSON.parse(v);
      return Array.isArray(a) ? a.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
};

export type GammaMarket = Record<string, unknown>;

/**
 * Zet een Polymarket-markt om naar ons formaat. Werkt voor elke markt met precies 2 uitkomsten:
 * "Yes/No", maar ook teamnamen ("Ajax" / "PSV"). De eerste uitkomst noemen we intern YES.
 */
export function normalizeMarket(m: GammaMarket) {
  const outcomes = parseArr(m.outcomes);
  if (outcomes.length !== 2) return null;
  const prices = parseArr(m.outcomePrices).map((s) => parseFloat(s));
  const tokens = parseArr(m.clobTokenIds);
  const events = Array.isArray(m.events) ? (m.events as GammaMarket[]) : [];
  return {
    id: String(m.id),
    slug: (m.slug as string) ?? null,
    event_slug: (events[0]?.slug as string) ?? null,
    question: String(m.question ?? ""),
    description: ((m.description as string) ?? "").slice(0, 3000),
    end_date: (m.endDate as string) ?? null,
    liquidity: num(m.liquidityNum) ?? num(m.liquidity),
    volume: num(m.volumeNum) ?? num(m.volume),
    yes_token_id: tokens[0] ?? null,
    no_token_id: tokens[1] ?? null,
    yes_price: Number.isFinite(prices[0]) ? prices[0] : null,
    best_bid: num(m.bestBid),
    best_ask: num(m.bestAsk),
    closed: Boolean(m.closed),
    active: m.active === undefined ? true : Boolean(m.active),
    outcome_yes: outcomes[0],
    outcome_no: outcomes[1],
    neg_risk: Boolean(m.negRisk),
    volume24h: num(m.volume24hr) ?? 0,
    prices,
  };
}
export type NormMarket = NonNullable<ReturnType<typeof normalizeMarket>>;

export const isYesNo = (m: { outcome_yes?: string | null; outcome_no?: string | null }) =>
  (m.outcome_yes ?? "Yes").toLowerCase() === "yes" && (m.outcome_no ?? "No").toLowerCase() === "no";

export async function gammaGet(path: string): Promise<GammaMarket[]> {
  const res = await fetch(`${GAMMA}${path}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`Gamma ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.markets)) return data.markets;
  return data && typeof data === "object" && data.id ? [data] : [];
}

export function resolvedOf(m: NormMarket): "yes" | "no" | null {
  if (!m.closed || m.prices.length !== 2) return null;
  if (m.prices[0] >= 0.99) return "yes";
  if (m.prices[1] >= 0.99) return "no";
  return null;
}

/** Rij voor pm_markets (zonder de velden die de bot zelf beheert, zoals categorie en zoektermen). */
export function marketRow(m: NormMarket) {
  return {
    id: m.id, slug: m.slug, event_slug: m.event_slug, question: m.question, description: m.description,
    end_date: m.end_date, liquidity: m.liquidity, volume: m.volume, yes_token_id: m.yes_token_id,
    no_token_id: m.no_token_id, yes_price: m.yes_price, best_bid: m.best_bid, best_ask: m.best_ask,
    closed: m.closed, resolved_outcome: resolvedOf(m), outcome_yes: m.outcome_yes, outcome_no: m.outcome_no,
    neg_risk: m.neg_risk, updated_at: new Date().toISOString(),
  };
}
