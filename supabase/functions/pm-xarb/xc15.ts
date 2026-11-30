// Strategie 4 — Kruis-arbitrage 15 min: Polymarket Up/Down ↔ Kalshi "price up in next 15 mins?" (ALTIJD paper).
// (probe-versie; wordt hieronder uitgebreid)
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const K = "https://api.elections.kalshi.com/trade-api/v2";
export const XC_ASSETS = ["btc", "eth", "sol", "xrp", "doge", "hype", "bnb"] as const;

/** Kalshi event-ticker voor een venster dat eindigt op endMs: KX<ASSET>15M-<YY><MON><DD><HHMM ET>. */
export function kalshiEvent(asset: string, endMs: number): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "2-digit", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(endMs)).map((x) => [x.type, x.value]));
  return `KX${asset.toUpperCase()}15M-${p.year}${String(p.month).toUpperCase()}${p.day}${p.hour}${p.minute}`;
}

export async function probe(_db: SupabaseClient): Promise<string> {
  const now = Date.now(), start = Math.floor(now / 900_000) * 900_000, end = start + 900_000;
  const out: Record<string, unknown> = { start: new Date(start).toISOString() };
  for (const a of XC_ASSETS) {
    const slug = `${a}-updown-15m-${start / 1000}`;
    const ev = (await (await fetch(`https://gamma-api.polymarket.com/events?slug=${slug}`)).json())?.[0];
    const m = ev?.markets?.[0];
    const evT = kalshiEvent(a, end);
    const kj = await (await fetch(`${K}/markets?event_ticker=${evT}`)).json();
    const km = kj?.markets?.[0];
    out[a] = {
      pm: ev ? { slug, evKeys: Object.keys(ev), eventMetadata: ev.eventMetadata ?? null, mKeys: m ? Object.keys(m) : null, desc: String(m?.description ?? "").slice(0, 600),
        startDate: m?.eventStartTime ?? m?.startDate, endDate: m?.endDate, fee: m?.feeSchedule, outcomes: m?.outcomes } : null,
      k: km ? { ticker: km.ticker, sub: km.yes_sub_title, floor: km.floor_strike, strike_type: km.strike_type, open: km.open_time, close: km.close_time,
        yes_bid: km.yes_bid_dollars, yes_ask: km.yes_ask_dollars, rules: String(km.rules_primary ?? "").slice(0, 400), keys: Object.keys(km) } : { evT, err: JSON.stringify(kj).slice(0, 200) },
    };
  }
  return JSON.stringify(out);
}
