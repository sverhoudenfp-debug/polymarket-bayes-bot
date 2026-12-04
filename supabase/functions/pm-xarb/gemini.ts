// Gemini Predictions (gereguleerde Amerikaanse beurs, Gemini Titan) — alleen-lezen marktdata voor strategie 8.
//
// 15- en 5-minutenmarkten: event `<MUNT>15M<JJMMDDUUMM>` / `<MUNT>05M…` (eindtijd in UTC), één contract `GEMI-<event>-UP`.
//   "Up"/JA als de prijs volgens de Lukka-index (LS-LRRR-…) op de eindtijd ≥ de startprijs ("strike", vastgezet bij de start).
// Let op: een ANDERE prijsbron dan Polymarket US/Kalshi (CF Benchmarks). Daarom de startprijs-controle (zoals strategie 4).
//
// Orderboek: alleen de JA-kant (YES). NEE kopen = de hoogste JA-bieding raken: NEE-prijs = 1 − JA-bieding.
// Kosten (taker): 0,07 × C × P × (1 − P), per order naar boven afgerond op hele centen (zelfde vorm als Kalshi).
// Openbare REST is begrensd (±120 verzoeken/min) → live prijzen via de WebSocket (`{symbol}@depth20@100ms`),
// REST alleen voor de controle vlak voor het kopen.
import type { KBook } from "./kalshi.ts";
import type { FeeModel, Level } from "./xmath.ts";

export const GM = "https://api.gemini.com";
export const GM_WS = "wss://ws.gemini.com";
export const GM_FEE: FeeModel = { kind: "kalshi", rate: 0.07, multiplier: 1 };
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** Event-ticker op Gemini voor het venster (15 of 5 minuten) dat eindigt op `endMs` (UTC). */
export function gmEventTicker(asset: string, endMs: number, tf = 15): string {
  const d = new Date(endMs).toISOString(); // 2026-12-04T08:30:00.000Z
  return `${asset.toUpperCase()}${tf === 5 ? "05" : "15"}M${d.slice(2, 4)}${d.slice(5, 7)}${d.slice(8, 10)}${d.slice(11, 13)}${d.slice(14, 16)}`;
}
export const gmSymbol = (eventTicker: string) => `GEMI-${eventTicker}-UP`;

export type GMarket = { event: string; symbol: string; target: number | null; index: string | null; open: string | null; close: string | null; state: string; fee: FeeModel };

// deno-lint-ignore no-explicit-any
export function parseGmEvent(ev: any): GMarket | null {
  const c = ev?.contracts?.[0];
  if (!ev?.ticker || !c?.instrumentSymbol) return null;
  const strike = Number(c?.strike?.value);
  return {
    event: String(ev.ticker), symbol: String(c.instrumentSymbol),
    target: Number.isFinite(strike) && strike > 0 ? strike : null,
    index: ev?.sourceDetails?.index ?? c?.source ?? ev?.source ?? null,
    open: c?.effectiveDate ?? ev?.startTime ?? null, close: c?.expiryDate ?? ev?.expiryDate ?? null,
    state: String(c?.marketState ?? ev?.status ?? ""), fee: GM_FEE,
  };
}

export async function gmEvent(ticker: string): Promise<GMarket | null> {
  const r = await fetch(`${GM}/v1/prediction-markets/events/${ticker}`, { headers: { accept: "application/json" } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Gemini ${r.status}`);
  return parseGmEvent(await r.json());
}

/** Uitslag: "yes" (Up) of "no" (Down), pas na afwikkeling. */
export async function gmResult(ticker: string): Promise<"yes" | "no" | null> {
  const r = await fetch(`${GM}/v1/prediction-markets/events/${ticker}`, { headers: { accept: "application/json" } });
  if (!r.ok) return null;
  const c = (await r.json())?.contracts?.[0];
  const side = String(c?.resolutionSide ?? "").toLowerCase();
  return side === "yes" || side === "no" ? side : null;
}

/** JA-boek (bids/asks als [prijs, aantal] of {price, amount}) → beide kanten, zoals een Kalshi-boek. */
// deno-lint-ignore no-explicit-any
export function gmToBook(bidsRaw: any[] | undefined, asksRaw: any[] | undefined, fetchedAt = Date.now()): KBook {
  // deno-lint-ignore no-explicit-any
  const lv = (a: any[] | undefined): Level[] => (a ?? []).map((x) => Array.isArray(x) ? { price: Number(x[0]), size: Number(x[1]) } : { price: Number(x?.price), size: Number(x?.amount ?? x?.quantity ?? x?.size) })
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.size > 0 && l.price > 0 && l.price < 1);
  const yesBids = lv(bidsRaw).sort((a, b) => b.price - a.price), yesAsks = lv(asksRaw).sort((a, b) => a.price - b.price);
  const flip = (l: Level) => ({ price: r4(1 - l.price), size: l.size });
  return { yesAsks, yesBids, noAsks: yesBids.map(flip).sort((a, b) => a.price - b.price), noBids: yesAsks.map(flip).sort((a, b) => b.price - a.price), fetchedAt };
}

/** Eén boek via REST (alleen voor de controle vlak voor het kopen; openbare limiet ±1 verzoek/s). */
export async function gmBookRest(symbol: string): Promise<KBook> {
  const r = await fetch(`${GM}/v1/book/${symbol}?limit_bids=20&limit_asks=20&_=${Date.now()}`, { headers: { accept: "application/json", "cache-control": "no-cache" } });
  if (!r.ok) throw new Error(`Gemini boek ${r.status}`);
  const j = await r.json();
  return gmToBook(j?.bids, j?.asks);
}

/**
 * Live orderboeken via de WebSocket: één verbinding per contract, stream `{symbol}@depth20@100ms`.
 * `get(symbol)` geeft het laatste boek + leeftijd; verbindingen sluiten met `close()`.
 */
export class GmLive {
  // ruwe tekst bewaren en pas bij gebruik inlezen: scheelt veel rekenwerk (8 contracten × vele updates per seconde)
  private raw = new Map<string, { text: string; at: number }>();
  private parsed = new Map<string, { book: KBook; at: number }>();
  private socks = new Map<string, WebSocket>();
  msgs = 0;
  errors: string[] = [];

  watch(symbol: string) {
    if (this.socks.has(symbol)) return;
    try {
      const ws = new WebSocket(GM_WS);
      this.socks.set(symbol, ws);
      ws.onopen = () => ws.send(JSON.stringify({ id: "1", method: "SUBSCRIBE", params: [`${symbol}@depth20@100ms`] }));
      ws.onmessage = (e) => {
        const text = String(e.data);
        if (text.length < 20 || (!text.includes("bids") && !text.includes("asks"))) return;
        this.msgs++;
        this.raw.set(symbol, { text, at: Date.now() });
      };
      ws.onerror = () => { this.errors.push(`ws ${symbol}`); };
      ws.onclose = () => { this.socks.delete(symbol); };
    } catch (e) { this.errors.push(String(e).slice(0, 80)); }
  }
  /** Stop met volgen van contracten die niet meer nodig zijn (vorige ronde). */
  keep(symbols: string[]) {
    for (const [s, ws] of this.socks) if (!symbols.includes(s)) { try { ws.close(); } catch { /* */ } this.socks.delete(s); this.raw.delete(s); this.parsed.delete(s); }
    for (const s of symbols) this.watch(s);
  }
  get(symbol: string): { book: KBook; ageMs: number } | null {
    const r = this.raw.get(symbol);
    if (!r) return null;
    let p = this.parsed.get(symbol);
    if (!p || p.at !== r.at) {
      try {
        const j = JSON.parse(r.text), d = j?.data ?? j;
        p = { book: gmToBook(d?.bids, d?.asks, r.at), at: r.at };
        this.parsed.set(symbol, p);
      } catch { return null; }
    }
    return { book: p.book, ageMs: Date.now() - r.at };
  }
  close() { for (const ws of this.socks.values()) { try { ws.close(); } catch { /* */ } } this.socks.clear(); }
}
