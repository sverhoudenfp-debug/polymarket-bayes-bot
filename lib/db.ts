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
