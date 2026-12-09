// Strategie 15 (TEST) — "Bijna zeker": alleen Polymarket, ALTIJD paper, eigen testsaldo $200.
//
// Regel (keuze eigenaar 9 dec):
//   • Alle markten die binnen 1 uur aflopen, behalve sport/esports (dus ook crypto up/down, nieuws, weer, …).
//   • Koop de kant waarvan de koopprijs (ask) tussen 96¢ en 98¢ ligt; nooit duurder dan 98¢.
//   • Crypto up/down pas in het laatste stukje: 5 min → laatste 60 s, 15 min → laatste 2 min, 1 uur en langer → laatste 5 min.
//   • Inzet 10% van het actuele testsaldo per trade, 1 keer per markt.
//   • Noodrem: zakt het bod op de gekochte kant onder 70¢ (twee keer gezien, ≥ 1 s na elkaar), dan alles verkopen.
//   • Anders vasthouden tot de uitslag: wint de kant, dan $1 per aandeel.
// Prijzen komen live binnen (WebSocket) en worden elke seconde bekeken; vlak voor kopen/verkopen een vers orderboek.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Agent } from "./agent.ts";
import { short } from "./agent.ts";
import { pmFeeModel } from "./cross_arb.ts";
import { type BoardRow, PmFeed } from "./live.ts";
import { gammaGet, parseArr } from "./polymarket.ts";
import { levelsUsed } from "./xc15.ts";
import { pmBooks } from "./xl.ts";
import { isSportText } from "./xmatch.ts";
import { type FeeModel, type Level, simulateIOC, simulateSell, takerFee } from "./xmath.ts";

// deno-lint-ignore no-explicit-any
type S = Record<string, any>;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cents = (x: number) => `${(x * 100).toFixed(1)}¢`;

export const hpCfg = (s: S) => ({
  min: Number(s.hp_min_price ?? 0.97), max: Number(s.hp_max_price ?? 0.98), stop: Number(s.hp_stop_price ?? 0), // 0 = geen noodrem (keuze eigenaar 9 dec)
  stakePct: Number(s.hp_stake_pct ?? 0.1), bankroll: Number(s.hp_bankroll ?? 200), resetAt: String(s.hp_reset_at ?? "1970-01-01"),
  horizonMs: 60 * 60_000,
});
export type HpCfg = ReturnType<typeof hpCfg>;

// ---------------------------------------------------------------- pure regels (getest in tests/hp.test.ts)

export type Kind = "crypto5" | "crypto15" | "crypto_long" | "other";
/** Soort markt uit de slug: crypto/grondstof up/down heeft een eigen koopvenster. */
export function kindOf(slug: string, question = ""): Kind {
  const s = slug.toLowerCase();
  if (/updown-5m|up-or-down-5m/.test(s)) return "crypto5";
  if (/updown-15m|up-or-down-15m/.test(s)) return "crypto15";
  if (/updown|up-or-down/.test(s) || /\bup or down\b/i.test(question)) return "crypto_long";
  return "other";
}
/** Vanaf hoeveel ms voor het einde er gekocht mag worden. */
export const windowMs = (k: Kind) => (k === "crypto5" ? 60_000 : k === "crypto15" ? 120_000 : k === "crypto_long" ? 300_000 : 60 * 60_000);
/** Tot hoeveel ms voor het einde (orders sluiten rond het einde). */
export const LAST_MS = 5_000;
export const inWindow = (k: Kind, msLeft: number) => msLeft > LAST_MS && msLeft <= windowMs(k);

const SPORT_SLUG = /^(nba|nfl|nhl|mlb|wnba|ncaa[bf]?|cbb|cfb|epl|ucl|uel|uecl|lal|sea|bun|fl1|ere|mls|bra|arg|mex|jpn|kor|chn|ind|aus|tur|por|ned|bel|sco|den|nor|swe|fin|pol|cze|aut|sui|gre|rus|ukr|isr|ksa|uae|atp|wta|itf|ufc|mma|box|pga|lpga|f1|nascar|ipl|cric|t20|odi|test|rugby|nrl|afl|lol|cs2|csgo|dota|dota2|val|valorant|ow|r6|cod|rl|sc2|esports|kbo|npb|khl|shl|ahl|euroleague|nbl|cbl|wc|fifa|uefa|copa|concacaf|conmebol)-/;
/** Sport/esports? (keuze eigenaar: geen sport) — velden van Polymarket + tekst + slug. */
// deno-lint-ignore no-explicit-any
export function isSportMarket(m: any): boolean {
  if (m?.sportsMarketType || m?.gameStartTime || m?.gameId) return true;
  const ev = Array.isArray(m?.events) ? m.events[0] : null;
  const sl = String(m?.slug ?? "").toLowerCase(), evs = String(ev?.slug ?? "").toLowerCase(), ser = String(ev?.seriesSlug ?? "").toLowerCase();
  if (SPORT_SLUG.test(sl) || SPORT_SLUG.test(evs) || SPORT_SLUG.test(`${ser}-`)) return true;
  const txt = `${m?.question ?? ""} ${ev?.title ?? ""}`;
  return isSportText(txt) || /\b(vs\.?|v\.)\s/i.test(String(m?.question ?? "")) && !/election|debate|court|trump|biden/i.test(txt);
}

/** Hoogstens zoveel verschil tussen koop- en verkoopprijs: anders is de 96–98¢ geen echte marktprijs maar een losse
 *  verkooporder in een lege markt (gezien op 9 dec: "No" te koop voor 97,5¢ terwijl het bod 0,2¢ was). */
export const MAX_SPREAD = 0.04;
/** Echte marktprijs? Bod op dezelfde kant hoogstens MAX_SPREAD onder de koopprijs. */
export const realPrice = (ask: Level | undefined, bid: Level | undefined) => !!ask && !!bid && ask.price - bid.price <= MAX_SPREAD + 1e-9;

/** Kies de kant om te kopen: beste ask tussen min en max, met een bod vlak eronder (bij twee kanten de goedkoopste). */
export function pickSide(asks: [Level | undefined, Level | undefined], c: Pick<HpCfg, "min" | "max">, bids?: [Level | undefined, Level | undefined]): 0 | 1 | null {
  const ok = asks.map((a, i) => !!a && a.price >= c.min - 1e-9 && a.price <= c.max + 1e-9 && (!bids || realPrice(a, bids[i])));
  if (ok[0] && ok[1]) return asks[0]!.price <= asks[1]!.price ? 0 : 1;
  return ok[0] ? 0 : ok[1] ? 1 : null;
}

export type Pos = {
  shares: number; avg: number; cost: number; fees: number; levels: Level[];
  exit_shares?: number | null; exit_proceeds?: number | null; exit_fees?: number | null; won?: boolean | null;
};
/** Winst/verlies: verkocht via de noodrem → opbrengst; anders $1 per aandeel als de kant wint. */
export function hpPnl(p: Pos, won: boolean | null) {
  const sold = Number(p.exit_shares ?? 0), left = r4(Number(p.shares) - sold);
  const payout = r4(Number(p.exit_proceeds ?? 0) - Number(p.exit_fees ?? 0) + (won ? left : 0));
  return { payout, pnl: r4(payout - Number(p.cost) - Number(p.fees)) };
}

export type Check = { rule: string; ok: boolean; detail: string };
// deno-lint-ignore no-explicit-any
export function auditHp(p: any): Check[] {
  const out: Check[] = [];
  const add = (rule: string, ok: boolean, detail: string) => out.push({ rule, ok, detail });
  const fee = (p.fee ?? { kind: "unknown", reason: "?" }) as FeeModel, lv: Level[] = p.levels ?? [];
  const lim = p.limits ?? { min: 0.96, max: 0.98, stop: 0.7 };
  const left = Date.parse(p.end_ts) - Date.parse(p.entered_at);
  add("Geen sport of esports", p.sport_checked === true, String(p.slug ?? ""));
  add("Loopt binnen 1 uur af", left > 0 && left <= 60 * 60_000, `${Math.round(left / 1000)} s voor het einde gekocht`);
  if (p.kind !== "other") add(`Crypto up/down: alleen in de laatste ${windowMs(p.kind) / 1000} s`, inWindow(p.kind, left), `${Math.round(left / 1000)} s voor het einde`);
  add(`Beste prijs tussen ${cents(lim.min)} en ${cents(lim.max)}`, lv.length > 0 && lv[0].price >= lim.min - 1e-9 && lv.every((l) => l.price <= lim.max + 1e-9), lv.map((l) => `${l.size}×${cents(l.price)}`).join(" + "));
  const c = lv.reduce((a, l) => a + l.size * l.price, 0), n = lv.reduce((a, l) => a + l.size, 0);
  add("Echte orderboekprijzen", Math.abs(n - p.shares) < 0.001 && Math.abs(c - p.cost) < 0.001, `${n} aandelen, $${c.toFixed(4)}`);
  const f = lv.reduce((a, l) => a + (takerFee(fee, l.size, l.price) ?? NaN), 0);
  add("Kosten nagerekend", Number.isFinite(f) && Math.abs(f - p.fees) < 0.0002, `$${(Number.isFinite(f) ? f : 0).toFixed(4)}`);
  add("Inzet ≤ 10% van het testsaldo", p.cost + p.fees <= Number(p.stake_budget ?? 0) + 0.01, `$${(p.cost + p.fees).toFixed(2)} van max $${Number(p.stake_budget ?? 0).toFixed(2)} (saldo $${Number(p.balance_at ?? 0).toFixed(2)})`);
  if (p.entry_bid !== undefined && p.entry_bid !== null) add(`Echte marktprijs: bod ≤ ${cents(MAX_SPREAD)} onder de koopprijs`, lv.length > 0 && lv[0].price - Number(p.entry_bid) <= MAX_SPREAD + 1e-9, `bod ${cents(Number(p.entry_bid))}, koop ${lv.length ? cents(lv[0].price) : "–"}`);
  add("Vers orderboek vlak voor het kopen", Number(p.book_age_ms ?? 9e9) <= 3000, `${p.book_age_ms ?? "?"} ms oud`);
  if (p.exit_at) {
    const seen: number[] = p.stop_seen ?? [];
    add(`Noodrem: bod onder ${cents(lim.stop)} (2× gezien)`, seen.length >= 2 && Number(p.exit_bid ?? 1) < lim.stop + 1e-9, `bod ${cents(Number(p.exit_bid ?? 0))}`);
    const ef = (p.exit_levels ?? []).reduce((a: number, l: Level) => a + (takerFee(fee, l.size, l.price) ?? NaN), 0);
    add("Verkoopkosten nagerekend", Number.isFinite(ef) && Math.abs(ef - Number(p.exit_fees ?? 0)) < 0.0002, `$${(Number.isFinite(ef) ? ef : 0).toFixed(4)}`);
  }
  if (p.status === "settled" || (p.status === "stopped" && p.won !== null && p.won !== undefined)) {
    const x = hpPnl(p, p.won);
    add("Resultaat klopt tot op de cent", Math.abs(x.pnl - Number(p.pnl)) < 0.0002 && Math.abs(x.payout - Number(p.payout)) < 0.0002, `${x.pnl >= 0 ? "+" : "−"}$${Math.abs(x.pnl).toFixed(4)}`);
    add("Uitslag", true, `${p.outcome} ${p.won ? "won" : "verloor"}${p.status === "stopped" ? " (al verkocht via de noodrem)" : ""}`);
  }
  return out;
}

// ---------------------------------------------------------------- markten van het komende uur

type Mk = { id: string; slug: string; question: string; end: number; kind: Kind; tokens: [string, string]; outcomes: [string, string]; fee: FeeModel; condition: string; gp: [number, number] };

// deno-lint-ignore no-explicit-any
async function universe(): Promise<{ list: Mk[]; sport: number; total: number }> {
  const now = Date.now(), hi = iso(now + 60 * 60_000 + 60_000);
  let min = iso(now), off = 0, total = 0, sport = 0;
  const out = new Map<string, Mk>();
  for (let page = 0; page < 30; page++) {
    const raw = await gammaGet(`/markets?active=true&closed=false&order=endDate&ascending=true&end_date_min=${encodeURIComponent(min)}&end_date_max=${encodeURIComponent(hi)}&limit=100&offset=${off}`);
    for (const m of raw as S[]) {
      total++;
      const toks = parseArr(m.clobTokenIds), outs = parseArr(m.outcomes);
      if (toks.length !== 2 || outs.length !== 2 || m.enableOrderBook === false || m.acceptingOrders === false) continue;
      if (isSportMarket(m)) { sport++; continue; }
      const end = Date.parse(String(m.endDate ?? ""));
      if (!Number.isFinite(end)) continue;
      out.set(String(m.id), { id: String(m.id), slug: String(m.slug ?? ""), question: String(m.question ?? ""), end, kind: kindOf(String(m.slug ?? ""), String(m.question ?? "")),
        tokens: [toks[0], toks[1]], outcomes: [outs[0], outs[1]], fee: pmFeeModel(m), condition: String(m.conditionId ?? ""),
        gp: [Number(parseArr(m.outcomePrices)[0] ?? NaN), Number(parseArr(m.outcomePrices)[1] ?? NaN)] });
    }
    if (raw.length < 100) break;
    const last = String((raw[raw.length - 1] as S).endDate ?? "");
    if (last && Date.parse(last) > Date.parse(min)) { min = new Date(Date.parse(last)).toISOString(); off = 0; } else off += 100;
  }
  return { list: [...out.values()].filter((m) => m.fee.kind !== "unknown"), sport, total };
}

// ---------------------------------------------------------------- saldo

async function cash(db: SupabaseClient, c: HpCfg) {
  const { data } = await db.from("pm_hp_positions").select("status, cost, fees, pnl, exit_proceeds, exit_fees").gte("created_at", c.resetAt);
  let realized = 0, openCost = 0;
  for (const p of data ?? []) {
    if (p.status === "open") openCost += Number(p.cost) + Number(p.fees) - Number(p.exit_proceeds ?? 0) + Number(p.exit_fees ?? 0);
    else realized += Number(p.pnl ?? 0);
  }
  const balance = c.bankroll + realized;
  return { balance, free: balance - openCost, stake: Math.floor(balance * c.stakePct * 100) / 100 };
}

// ---------------------------------------------------------------- kopen

async function buy(db: SupabaseClient, agent: Agent, c: HpCfg, m: Mk, side: 0 | 1, budget: number, balance: number): Promise<string | null> {
  const tok = m.tokens[side];
  const t0 = Date.now();
  let book;
  try { book = (await pmBooks([tok])).get(tok); } catch { return null; }
  const bookAge = Date.now() - t0;
  const asks = (book?.asks ?? []).sort((a, b) => a.price - b.price);
  const bids = (book?.bids ?? []).sort((a, b) => b.price - a.price);
  if (!asks.length || asks[0].price < c.min - 1e-9 || asks[0].price > c.max + 1e-9) return null; // prijs al weg
  if (!realPrice(asks[0], bids[0])) return null; // geen echte marktprijs (leeg orderboek aan de verkoopkant)
  if (!inWindow(m.kind, m.end - Date.now())) return null;
  const want = Math.floor(budget / c.max);
  const f = simulateIOC(asks, want, c.max, m.fee);
  // binnen het budget blijven (kosten meegerekend)
  let fill = f;
  for (let q = f.filled; q >= 1 && fill.cost + fill.fees > budget + 1e-9; q--) fill = simulateIOC(asks, q - 1, c.max, m.fee);
  if (fill.filled < 1 || fill.cost < 1) return null; // Polymarket-minimum ±$1
  const row = {
    market_id: m.id, condition_id: m.condition, token_id: tok, outcome: m.outcomes[side], question: m.question, slug: m.slug, kind: m.kind,
    end_ts: iso(m.end), fee: m.fee, entered_at: iso(), shares: fill.filled, avg: r4(fill.avg), cost: r4(fill.cost), fees: r5(fill.fees),
    levels: levelsUsed(asks, fill.filled, c.max), book_age_ms: bookAge, entry_bid: bids[0]?.price ?? null, stake_budget: r4(budget), balance_at: r4(balance),
    limits: { min: c.min, max: c.max, stop: c.stop }, sport_checked: true, status: "open",
  };
  const { data: ins, error } = await db.from("pm_hp_positions").insert(row).select("*").single();
  if (error || !ins) return null; // al gekocht in deze markt (1 keer per markt)
  await db.from("pm_hp_positions").update({ audit: auditHp(ins) }).eq("id", ins.id);
  const secs = Math.round((m.end - Date.now()) / 1000);
  await agent.log("trade", `Strategie 15 (bijna zeker): ${fill.filled} × "${m.outcomes[side]}" op "${short(m.question, 70)}" à ${cents(fill.avg)} = $${(fill.cost + fill.fees).toFixed(2)}, nog ${secs >= 120 ? `${Math.round(secs / 60)} min` : `${secs} s`} tot het einde. Wint deze kant, dan +$${(fill.filled - fill.cost - fill.fees).toFixed(2)}.`);
  return `${m.outcomes[side]} à ${cents(fill.avg)} (${short(m.question, 40)})`;
}

// ---------------------------------------------------------------- noodrem

async function stopOut(db: SupabaseClient, agent: Agent, c: HpCfg, p: S, seen: number[]): Promise<string | null> {
  let book;
  try { book = (await pmBooks([p.token_id])).get(p.token_id); } catch { return null; }
  const bids = (book?.bids ?? []).sort((a, b) => b.price - a.price);
  if (!bids.length || bids[0].price >= c.stop) return null; // hersteld: niet verkopen
  const fee = p.fee as FeeModel;
  const s = simulateSell(bids, Number(p.shares), fee);
  const used: Level[] = [];
  let left = s.sold;
  for (const l of bids) { if (left <= 1e-9) break; const q = Math.min(left, l.size); used.push({ price: l.price, size: r4(q) }); left -= q; }
  const patch = { status: "stopped", exit_at: iso(), exit_bid: bids[0].price, exit_shares: r4(s.sold), exit_proceeds: r4(s.proceeds), exit_fees: r5(s.fees), exit_levels: used, stop_seen: seen, updated_at: iso() };
  const x = hpPnl({ ...p, ...patch } as unknown as Pos, false);
  const { data: upd } = await db.from("pm_hp_positions").update({ ...patch, pnl: x.pnl, payout: x.payout }).eq("id", p.id).eq("status", "open").select("*").single();
  if (!upd) return null;
  await db.from("pm_hp_positions").update({ audit: auditHp(upd) }).eq("id", p.id);
  await agent.log("error", `Strategie 15 noodrem: "${short(p.question, 60)}" — bod zakte naar ${cents(bids[0].price)}, ${s.sold} aandelen verkocht → ${x.pnl >= 0 ? "+" : "−"}$${Math.abs(x.pnl).toFixed(2)}.`);
  return `noodrem ${short(p.question, 30)}`;
}

// ---------------------------------------------------------------- afwikkelen

async function settle(db: SupabaseClient, agent: Agent): Promise<string> {
  const { data: rows } = await db.from("pm_hp_positions").select("*").or("status.eq.open,and(status.eq.stopped,won.is.null)").lt("end_ts", iso(Date.now() - 30_000)).limit(60);
  if (!rows?.length) return "";
  let n = 0;
  for (const p of rows) {
    try {
      const [m] = await gammaGet(`/markets/${p.market_id}`);
      if (!m) continue;
      const outs = parseArr(m.outcomes), prices = parseArr(m.outcomePrices).map(Number);
      const i = outs.indexOf(p.outcome);
      const closed = m.closed === true || String(m.umaResolutionStatus ?? "").toLowerCase() === "resolved";
      if (!closed || i < 0 || !prices.length || !prices.some((x) => x >= 0.99)) continue;
      const won = prices[i] >= 0.99;
      if (p.status === "stopped") {
        // via de noodrem verkocht; bleef er (bij een dun orderboek) iets over, dan telt de uitslag daarvoor alsnog mee
        const y = hpPnl(p, won);
        const { data: u2 } = await db.from("pm_hp_positions").update({ won, payout: y.payout, pnl: y.pnl, settled_at: iso() }).eq("id", p.id).select("*").single();
        if (u2) await db.from("pm_hp_positions").update({ audit: auditHp(u2) }).eq("id", p.id);
        continue;
      }
      const x = hpPnl(p, won);
      const { data: upd } = await db.from("pm_hp_positions").update({ status: "settled", won, payout: x.payout, pnl: x.pnl, settled_at: iso(), updated_at: iso() }).eq("id", p.id).eq("status", "open").select("*").single();
      if (upd) {
        n++;
        await db.from("pm_hp_positions").update({ audit: auditHp(upd) }).eq("id", p.id);
        if (!won) await agent.log("error", `Strategie 15: "${short(p.question, 60)}" viel de andere kant op → −$${Math.abs(x.pnl).toFixed(2)}.`);
      }
    } catch { /* volgende keer */ }
  }
  return n ? `${n} uitslag(en)` : "";
}

// ---------------------------------------------------------------- de taak (elke minuut, ±48 s elke seconde kijken)

export async function jobHp(db: SupabaseClient, s: S, agent: Agent): Promise<string> {
  const c = hpCfg(s), t0 = Date.now();
  const settling = settle(db, agent).catch(() => ""); // uitslagen op de achtergrond
  if (s.kill_switch || s.hp_kill_switch || s.hp_enabled === false) return `strategie 15 staat uit/noodstop. ${await settling}`;
  // Lijst van markten: uit het geheugen van de vorige ronde (zodat er meteen elke seconde gekeken wordt) en op de
  // achtergrond vernieuwd; alleen de allereerste keer wachten.
  const { data: cached } = await db.from("pm_private").select("value").eq("key", "hp_universe").maybeSingle();
  let uni: Awaited<ReturnType<typeof universe>>;
  const fresh = universe().then(async (u) => {
    await db.from("pm_private").upsert({ key: "hp_universe", value: JSON.stringify({ at: Date.now(), ...u }) });
    return u;
  });
  try {
    const cu = cached?.value ? JSON.parse(String(cached.value)) : null;
    if (cu && Date.now() - Number(cu.at) < 5 * 60_000) uni = { list: cu.list, sport: cu.sport, total: cu.total }; else uni = await fresh;
  } catch { uni = await fresh; }
  fresh.then((u) => { uni = u; }, () => {});
  const { data: openRows } = await db.from("pm_hp_positions").select("*").eq("status", "open");
  const open = openRows ?? [];
  const { data: doneRows } = await db.from("pm_hp_positions").select("market_id").gt("end_ts", iso(Date.now() - 60_000));
  const done = new Set([...(doneRows ?? []).map((r) => String(r.market_id)), ...open.map((p) => String(p.market_id))]);
  // Alleen live meeluisteren bij markten die (bijna) in hun koopvenster zitten + open posities (noodrem).
  // Crypto up/down buiten het venster geven heel veel prijsberichten en kosten dan alleen rekenkracht.
  const watchNow = (m: Mk, t: number) => m.end - t <= windowMs(m.kind) + 30_000;
  const feed = new PmFeed();
  feed.start([...new Set([...uni.list.filter((m) => watchNow(m, Date.now())).flatMap((m) => m.tokens), ...open.map((p) => String(p.token_id))])]);
  await feed.ready();
  await sleep(1500);
  let st = await cash(db, c), polls = 0, lastBoard = 0;
  const events: string[] = [], stopSeen = new Map<number, number[]>();
  try {
    while (Date.now() - t0 < 48_000) {
      polls++;
      const now = Date.now();
      const board: BoardRow[] = [];
      // 1) noodrem op open posities
      for (const p of open) {
        if (p.status !== "open" || c.stop <= 0) continue; // noodrem uit: altijd vasthouden tot de uitslag
        const b = feed.book(String(p.token_id));
        const bid = b?.bids[0]?.price;
        if (bid === undefined || bid >= c.stop) { stopSeen.delete(p.id); continue; }
        const seen = [...(stopSeen.get(p.id) ?? []), now].slice(-2);
        stopSeen.set(p.id, seen);
        if (seen.length >= 2 && seen[1] - seen[0] >= 1000) {
          const ev = await stopOut(db, agent, c, p, seen);
          if (ev) { p.status = "stopped"; events.push(ev); st = await cash(db, c); }
        }
      }
      // 2) kansen zoeken in alle markten van het komende uur
      feed.sub(uni.list.filter((m) => watchNow(m, now)).flatMap((m) => m.tokens)); // venster gaat open: nu live meeluisteren
      for (const m of uni.list) {
        const left = m.end - now;
        if (left <= 0) continue;
        const a = feed.book(m.tokens[0]), b = feed.book(m.tokens[1]);
        if (!a && !b) {
          // nog niet live gevolgd: laatste Polymarket-prijs tonen (alleen voor de lijst, er wordt niet op gekocht)
          const hiG = Math.max(m.gp[0] || 0, m.gp[1] || 0), sG = (m.gp[0] || 0) >= (m.gp[1] || 0) ? 0 : 1;
          board.push({ id: Number(m.id), q: m.question, end: iso(m.end), best: hiG || null, side: hiG ? `${m.outcomes[sG]}${done.has(m.id) ? " · gekocht" : m.kind !== "other" ? ` · koopt vanaf laatste ${windowMs(m.kind) / 1000} s` : ""}` : "", net: null });
          continue;
        }
        const asks: [Level | undefined, Level | undefined] = [a?.asks[0], b?.asks[0]];
        const hi = Math.max(asks[0]?.price ?? 0, asks[1]?.price ?? 0);
        const sideHi = (asks[0]?.price ?? 0) >= (asks[1]?.price ?? 0) ? 0 : 1;
        const win = inWindow(m.kind, left);
        const real = realPrice(sideHi === 0 ? asks[0] : asks[1], sideHi === 0 ? a?.bids[0] : b?.bids[0]);
        board.push({ id: Number(m.id), q: m.question, end: iso(m.end), best: hi || null, side: hi ? `${m.outcomes[sideHi]}${done.has(m.id) ? " · gekocht" : !real ? " · geen echte prijs (leeg boek)" : !win && m.kind !== "other" ? ` · koopt vanaf laatste ${windowMs(m.kind) / 1000} s` : ""}` : "", net: null });
        if (done.has(m.id) || !win) continue;
        const side = pickSide(asks, c, [a?.bids[0], b?.bids[0]]);
        if (side === null) continue;
        const budget = Math.min(st.stake, st.free - 0.5);
        if (budget < 1) continue;
        done.add(m.id); // 1 keer per markt
        const ev = await buy(db, agent, c, m, side, budget, st.balance);
        if (ev) {
          events.push(ev);
          st = await cash(db, c);
          const { data: np } = await db.from("pm_hp_positions").select("*").eq("market_id", m.id).single();
          if (np) open.push(np);
        } else done.delete(m.id); // prijs was al weg (niets gekocht): later opnieuw proberen mag
      }
      if (now - lastBoard > 3000) {
        lastBoard = now;
        // ranglijst: dichtst bij de koopband (96–98¢) bovenaan
        const dist = (r: BoardRow) => r.best === null ? 9 : (r.side.includes("leeg boek") ? 1 : 0) + (r.best >= c.min && r.best <= c.max ? 0 : r.best > c.max ? r.best - c.max : c.min - r.best);
        const rows = [...board].sort((x, y) => dist(x) - dist(y)).map((r) => ({ ...r, best: r.best }));
        db.from("pm_live_board").upsert({ strategy: 15, rows, meta: { live: feed.open, markets: uni.list.length, sport_skipped: uni.sport, total: uni.total, band: [c.min, c.max] }, updated_at: iso() }).then(() => {}, () => {});
      }
      await sleep(Math.max(100, 1000 - (Date.now() - now)));
    }
  } finally { feed.close(); }
  const settled = await settling;
  return `Polymarket bijna zeker (strategie 15): ${uni.list.length} markten binnen 1 uur (${uni.sport} sport overgeslagen), ${polls} rondes${feed.open ? " live" : ""}${events.length ? ` · ${events.join(" · ")}` : ""}${settled ? ` · ${settled}` : ""}`;
}
