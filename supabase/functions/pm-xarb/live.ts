// Live orderboeken via WebSockets (alleen-lezen): elke wijziging komt binnen < 1 s, zonder API-limiet te verbruiken.
//   predict.fun: wss://ws.predict.fun/ws?apiKey=… — {"method":"subscribe","requestId":n,"params":["predictOrderbook/<id>"]}
//     → {"type":"M","topic":"predictOrderbook/<id>","data":{asks:[[p,q]],bids:[[p,q]],…}} (telkens het hele boek, JA-uitkomst);
//     de server stuurt {"type":"M","topic":"heartbeat","data":<ms>} en verwacht {"method":"heartbeat","data":<ms>} terug.
//   Polymarket: wss://ws-subscriptions-clob.polymarket.com/ws/market — {"assets_ids":[…],"type":"market"}
//     → {"event_type":"book",asset_id,bids:[{price,size}],asks:[…]} (heel boek) en
//       {"event_type":"price_change",price_changes:[{asset_id,price,size,side:"BUY"|"SELL"}]} (één niveau, size 0 = weg);
//     elke 10 s "PING" sturen om de verbinding open te houden.
// Valt een verbinding weg, dan gebruikt de strategie gewoon weer de gewone (langzamere) opvragingen.
import { pfKey, pfToBook } from "./predictfun.ts";
import type { KBook } from "./kalshi.ts";
import type { PBook } from "./xl.ts";
import type { Level } from "./xmath.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** predict.fun-boeken live (per markt-id, in de JA-uitkomst; omzetten met pfToBook). */
export class PfFeed {
  // deno-lint-ignore no-explicit-any
  raw = new Map<string, { data: any; at: number }>();
  msgs = 0; open = false; err = ""; ok = 0; bad = 0; badMsg = "";
  private ws: WebSocket | null = null;
  private req = 1;
  private subs = new Set<string>();
  start(ids: string[]) {
    try {
      this.ws = new WebSocket(`wss://ws.predict.fun/ws?apiKey=${encodeURIComponent(pfKey())}`);
    } catch (e) { this.err = String(e); return; }
    this.ws.onopen = () => { this.open = true; this.sub(ids); };
    this.ws.onerror = (e) => { this.err = String((e as ErrorEvent)?.message ?? "fout"); };
    this.ws.onclose = () => { this.open = false; };
    this.ws.onmessage = (ev) => {
      this.msgs++;
      try {
        const m = JSON.parse(String(ev.data));
        if (m?.topic === "heartbeat") { this.ws?.send(JSON.stringify({ method: "heartbeat", data: m.data })); return; }
        if (m?.type === "R") { if (m.success) this.ok++; else { this.bad++; this.badMsg ||= JSON.stringify(m).slice(0, 200); } return; }
        const t = String(m?.topic ?? "");
        if (m?.type === "M" && t.startsWith("predictOrderbook/")) this.raw.set(t.slice(17), { data: m.data, at: Date.now() });
      } catch { /* kapot bericht: overslaan */ }
    };
  }
  sub(ids: string[]) {
    const fresh = ids.filter((i) => !this.subs.has(i));
    if (!this.open || !fresh.length) return;
    // één onderwerp per verzoek (meerdere tegelijk wordt niet altijd allemaal geaccepteerd)
    for (const x of fresh) this.ws?.send(JSON.stringify({ method: "subscribe", requestId: this.req++, params: [`predictOrderbook/${x}`] }));
    for (const x of fresh) this.subs.add(x);
  }
  /** Boek als het hooguit maxAgeMs oud is (predict.fun stuurt alleen bij een wijziging, dus een stil boek blijft geldig zolang de verbinding open is). */
  book(id: string, upIsYes: boolean): { book: KBook; at: number } | null {
    const r = this.raw.get(String(id));
    if (!r || !this.open) return null;
    return { book: pfToBook(r.data, upIsYes, r.at), at: r.at };
  }
  async ready(ms = 4000) { const t = Date.now(); while (!this.open && !this.err && Date.now() - t < ms) await sleep(100); return this.open; }
  close() { try { this.ws?.close(); } catch { /* al dicht */ } }
}

/** Polymarket-boeken live (per token). */
export class PmFeed {
  books = new Map<string, { bids: Map<number, number>; asks: Map<number, number>; at: number }>();
  msgs = 0; open = false; err = "";
  private ws: WebSocket | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  start(tokens: string[]) {
    try { this.ws = new WebSocket("wss://ws-subscriptions-clob.polymarket.com/ws/market"); } catch (e) { this.err = String(e); return; }
    this.ws.onopen = () => {
      this.open = true;
      this.sub(tokens);
      this.ping = setInterval(() => { try { this.ws?.send("PING"); } catch { /* dicht */ } }, 10_000);
    };
    this.ws.onerror = (e) => { this.err = String((e as ErrorEvent)?.message ?? "fout"); };
    this.ws.onclose = () => { this.open = false; if (this.ping) clearInterval(this.ping); };
    this.ws.onmessage = (ev) => {
      this.msgs++;
      const s = String(ev.data);
      if (s === "PONG" || !s.startsWith("{") && !s.startsWith("[")) return;
      try {
        const j = JSON.parse(s);
        for (const m of Array.isArray(j) ? j : [j]) this.apply(m);
      } catch { /* overslaan */ }
    };
  }
  private subs = new Set<string>();
  sub(tokens: string[]) {
    const fresh = tokens.filter((t) => t && !this.subs.has(t));
    if (!this.open || !fresh.length) return;
    // eerste bericht: alle tokens in één keer; later toevoegen met "operation: subscribe"
    this.ws?.send(JSON.stringify(this.subs.size ? { assets_ids: fresh, operation: "subscribe" } : { assets_ids: fresh, type: "market" }));
    for (const t of fresh) this.subs.add(t);
  }
  // deno-lint-ignore no-explicit-any
  private apply(m: any) {
    const now = Date.now();
    if (m?.event_type === "book") {
      const lv = (a: { price: string; size: string }[] | undefined) => new Map((a ?? []).map((x) => [Number(x.price), Number(x.size)] as [number, number]).filter(([p, q]) => q > 0 && p > 0 && p < 1));
      this.books.set(String(m.asset_id), { bids: lv(m.bids), asks: lv(m.asks), at: now });
    } else if (m?.event_type === "price_change") {
      for (const c of m.price_changes ?? (m.changes ? m.changes.map((x: object) => ({ ...x, asset_id: m.asset_id })) : [])) {
        const b = this.books.get(String(c.asset_id));
        if (!b) continue; // nog geen volledig boek: wachten op het eerste "book"-bericht
        const side = String(c.side).toUpperCase() === "BUY" ? b.bids : b.asks, p = Number(c.price), q = Number(c.size);
        if (q > 0) side.set(p, q); else side.delete(p);
        b.at = now;
      }
    }
  }
  book(token: string): (PBook & { at: number }) | null {
    const b = this.books.get(token);
    if (!b || !this.open) return null;
    const asks: Level[] = [...b.asks].map(([price, size]) => ({ price, size })).sort((x, y) => x.price - y.price);
    const bids: Level[] = [...b.bids].map(([price, size]) => ({ price, size })).sort((x, y) => y.price - x.price);
    return { asks, bids, at: b.at };
  }
  async ready(ms = 4000) { const t = Date.now(); while (!this.open && !this.err && Date.now() - t < ms) await sleep(100); return this.open; }
  close() { try { if (this.ping) clearInterval(this.ping); this.ws?.close(); } catch { /* al dicht */ } }
}

/** Diagnose: werken beide WebSockets vanaf hier? (alleen-lezen) */
export async function probeLive(pfIds: string[], pmTokens: string[]): Promise<string> {
  const pf = new PfFeed(), pm = new PmFeed();
  pf.start(pfIds); pm.start(pmTokens);
  await Promise.all([pf.ready(), pm.ready()]);
  await sleep(8000);
  const out = {
    pf: { open: pf.open, err: pf.err, msgs: pf.msgs, ok: pf.ok, bad: pf.bad, badMsg: pf.badMsg, books: pf.raw.size, of: pfIds.length, ex: [...pf.raw.entries()].slice(0, 1).map(([k, v]) => ({ k, top: JSON.stringify(v.data).slice(0, 200) })) },
    pm: { open: pm.open, err: pm.err, msgs: pm.msgs, books: pm.books.size, of: pmTokens.length, ex: pmTokens.slice(0, 1).map((t) => { const b = pm.book(t); return b ? { ask: b.asks[0], bid: b.bids[0] } : null; }) },
  };
  pf.close(); pm.close();
  return JSON.stringify(out);
}

// ---------------------------------------------------------------- live ranglijst voor het dashboard

export type BoardRow = { id: number; q: string; end: string; best: number | null; side: string; net: number | null; k?: string };
/** Eén rij per strategie met ALLE gevolgde markten, goedkoopste paar bovenaan (hooguit elke 2 s geschreven). */
// deno-lint-ignore no-explicit-any
const LAST_BOARD = new Map<number, { sig: string; at: number }>();
/** Zuinig met de database: hooguit elke 10 s, en alleen als er iets veranderd is (anders elke 60 s een "nog live"-teken). */
export async function writeBoard(db: any, strategy: number, rows: BoardRow[], meta: Record<string, unknown> = {}, presorted = false) {
  const sorted = presorted ? rows : [...rows].sort((a, b) => (a.best ?? 9) - (b.best ?? 9));
  const sig = JSON.stringify(sorted.map((r) => [r.id, r.best, r.side]));
  const last = LAST_BOARD.get(strategy), now = Date.now();
  if (last && (now - last.at < 10_000 || (last.sig === sig && now - last.at < 60_000))) return;
  LAST_BOARD.set(strategy, { sig, at: now });
  await db.from("pm_live_board").upsert({ strategy, rows: sorted, meta, updated_at: new Date().toISOString() });
}
