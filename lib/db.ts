// Leest data uit Supabase via de openbare (alleen-lezen) sleutel.
const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

export async function q<T = Record<string, unknown>>(table: string, query: string): Promise<T[]> {
  if (!URL || !KEY) return [];
  const res = await fetch(`${URL}/rest/v1/${table}?${query}`, {
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}` },
    cache: "no-store",
  });
  if (!res.ok) return [];
  return res.json();
}

export type Market = {
  id: string; slug: string | null; event_slug: string | null; question: string;
  end_date: string | null; liquidity: number | null; yes_price: number | null;
  best_bid: number | null; best_ask: number | null; watching: boolean; closed: boolean;
  resolved_outcome: string | null; category: string | null;
  outcome_yes: string | null; outcome_no: string | null; jump_at: string | null; prev_price: number | null;
};
export type Trade = {
  id: number; market_id: string; side: "yes" | "no"; entry_price: number; target_price: number;
  stake_usd: number; shares: number; status: string; exit_price: number | null; pnl_usd: number | null;
  exit_reason: string | null; opened_at: string; closed_at: string | null; mode: string;
  strategy: "news" | "arb"; group_id: string | null;
};
export type Arb = {
  key: string; event_slug: string; kind: "sum" | "ladder"; description: string; edge: number;
  legs: { id: string; q: string; side: "yes" | "no"; price: number }[]; acted: boolean; first_seen: string; last_seen: string;
};
export type Evaluation = {
  id: number; market_id: string; relevant: boolean; priced_in: boolean; prior: number;
  likelihood_ratio: number; posterior: number; edge: number; reasoning: string | null;
  acted: boolean; created_at: string; category: string | null; stage: "screen" | "deep";
  price_1h: number | null; price_6h: number | null; backtest: boolean;
  pm_news: { title: string; url: string; source: string | null; source_type: string } | null;
};
export type Calibration = {
  category: string; k: number; n: number; hit_rate: number | null; err_bot: number | null;
  err_market: number | null; min_edge: number | null; trades_n: number; roi: number | null; updated_at: string;
};
export type Lesson = { id: number; category: string; lesson: string; created_at: string };
export type Usage = { model: string; purpose: string; cost_usd: number };
export type Run ={ id: number; job: string; ok: boolean; message: string | null; created_at: string };
export type Settings = Record<string, string | number | boolean>;

// ---- cross-platform arbitrage
export type CrossMarket = {
  id: number; polymarket_market_id: string; kalshi_market_id: string; relation: "same" | "opposite" | null;
  matching_status: "candidate" | "ai_checked" | "approved" | "experimental" | "rejected" | "expired";
  matching_confidence: number | null; matching_score: number | null; matching_reason: string | null;
  contract_validation: { checks?: Record<string, { ok: boolean; note: string }>; differences?: string[]; lenient?: boolean } | null;
  pm_question: string | null; kalshi_title: string | null; pm_end: string | null; kalshi_close: string | null;
  checked_at: string | null; updated_at: string;
  stage?: string | null; best_combined?: number | null; price_at?: string | null; reject_category?: string | null;
};
export type CrossOpp = {
  id: number; key: string; cross_market_id: number | null; strategy: string; track: "strict" | "experimental";
  polymarket_side: string | null; kalshi_side: string | null; polymarket_price: number | null; kalshi_price: number | null;
  best_polymarket_price: number | null; best_kalshi_price: number | null; combined_price: number | null; max_combined: number | null;
  executable_quantity: number | null; total_cost: number | null; estimated_fees: number | null; fees_polymarket: number | null;
  fees_kalshi: number | null; slippage: number | null; safety_margin: number | null; gross_profit: number | null;
  net_profit: number | null; net_profit_per_pair: number | null; net_roi: number | null;
  liquidity_polymarket: number | null; liquidity_kalshi: number | null; decision: "approved" | "rejected"; reasons: string[];
  status: string; price_age_sec: number | null; times_seen: number; first_seen: string; last_seen: string;
  pm_cross_markets: Pick<CrossMarket, "pm_question" | "kalshi_title" | "matching_status" | "relation" | "contract_validation"> | null;
};
export type CrossTrade = {
  id: number; group_id: string; leg: "a" | "b" | "unwind"; platform: "polymarket" | "kalshi"; market_id: string;
  side: "yes" | "no"; action: "buy" | "sell"; entry_price: number | null; shares: number; stake: number; fees: number;
  fill_status: string; payout: number | null; pnl: number | null; status: string;
};
export type CrossExec = {
  group_id: string; opportunity_id: number | null; cross_market_id: number | null; execution_status: string;
  track: "strict" | "experimental"; risk_label: string | null; outcome_mismatch: boolean;
  leg_a_platform: string | null; leg_b_platform: string | null; planned_pairs: number | null; hedged_pairs: number | null;
  unhedged_shares: number; unhedged_platform: string | null; total_cost: number | null; total_fees: number | null;
  expected_payout: number | null; pnl: number | null; error_message: string | null; created_at: string; settled_at: string | null;
  pm_cross_trades: CrossTrade[];
  pm_cross_markets: Pick<CrossMarket, "pm_question" | "kalshi_title"> | null;
};
export type CrossStats = {
  opportunities: number; approved: number; missed: number; groups: number; success: number; failed: number; open_groups: number;
  gross_expected: number; net_expected: number; net_realized: number; invested_settled: number;
  matched: number; candidates: number; kalshi_markets: number;
};
export type TrackStat = {
  track: "strict" | "experimental"; pairs: number; opportunities: number; approved: number; groups: number; open_groups: number;
  settled: number; wins: number; losses: number; profit: number; loss: number; net_realized: number; invested_settled: number;
  net_expected_open: number; mismatches: number;
};
