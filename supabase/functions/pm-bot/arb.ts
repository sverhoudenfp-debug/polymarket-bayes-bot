// Rekenfouten tussen markten (arbitrage). Geen AI nodig: pure wiskunde.
//
// 1. "sum":    bij een groep elkaar uitsluitende uitkomsten (bv. "wie wint de verkiezing") moeten
//              de kansen samen 100% zijn. Kun je alle JA's kopen voor samen < $1, dan krijg je
//              gegarandeerd $1 terug. Andersom met alle NEE's.
// 2. "ladder": "BTC boven $60k" kan nooit waarschijnlijker zijn dan "BTC boven $55k" (zelfde datum).
//              Klopt de prijs niet, dan koop je JA op de ruimere en NEE op de strengere markt:
//              één van beide betaalt altijd uit.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { Agent } from "./agent.ts";
import { short } from "./agent.ts";
import { esc, notify } from "./notify.ts";
import { gammaGet, GammaMarket, isYesNo, marketRow, normalizeMarket, NormMarket } from "./polymarket.ts";

type ArbSettings = {
  arb_enabled: boolean; arb_margin: number; arb_stake_usd: number; arb_max_open: number;
  telegram_enabled: boolean; kill_switch: boolean; mode: string;
};
type Leg = { market: NormMarket; side: "yes" | "no"; price: number };
type Opp = { key: string; event_slug: string; kind: "sum" | "ladder"; description: string; cost: number; payout: number; legs: Leg[] };

const UP = /(above|over|more than|at least|greater than|reach|hit|exceed|higher than)/i;
const DOWN = /(below|under|less than|dip to|drop to|fall to|lower than)/i;

function parseThreshold(q: string): { dir: "up" | "down"; x: number; template: string } | null {
  const m = q.match(/(above|over|more than|at least|greater than|reach|hit|exceed|higher than|below|under|less than|dip to|drop to|fall to|lower than)\s*\$?\s*(\d[\d,]*(?:\.\d+)?)\s*([kmb])?\b/i);
  if (!m) return null;
  let x = parseFloat(m[2].replace(/,/g, ""));
  const mult = (m[3] ?? "").toLowerCase();
  if (mult === "k") x *= 1e3; else if (mult === "m") x *= 1e6; else if (mult === "b") x *= 1e9;
  if (!Number.isFinite(x)) return null;
  const dir = UP.test(m[1]) ? "up" : DOWN.test(m[1]) ? "down" : null;
  if (!dir) return null;
  return { dir, x, template: q.replace(m[0], `${m[1]} #`).toLowerCase() };
}

const askOf = (m: NormMarket) => m.best_ask ?? null;
const bidOf = (m: NormMarket) => m.best_bid ?? null;

function findOpps(event: GammaMarket, margin: number): Opp[] {
  const slug = String(event.slug ?? "");
  const raw = Array.isArray(event.markets) ? (event.markets as GammaMarket[]) : [];
  const all = raw.map(normalizeMarket).filter((m): m is NormMarket => !!m && isYesNo(m));
  const live = all.filter((m) => !m.closed && m.active);
  const opps: Opp[] = [];

  // 1. som van elkaar uitsluitende uitkomsten
  if (event.negRisk && live.length >= 2 && live.length === raw.length) {
    const asks = live.map(askOf), bids = live.map(bidOf);
    if (asks.every((a) => a !== null && a > 0 && a < 1)) {
      const cost = (asks as number[]).reduce((a, b) => a + b, 0);
      if ((1 - cost) / cost >= margin) {
        opps.push({
          key: `${slug}|sum|yes`, event_slug: slug, kind: "sum", cost, payout: 1,
          description: `Alle ${live.length} uitkomsten JA kopen kost samen ${(cost * 100).toFixed(1)}¢, uitbetaling 100¢`,
          legs: live.map((m, i) => ({ market: m, side: "yes" as const, price: asks[i] as number })),
        });
      }
    }
    if (bids.every((b) => b !== null && b > 0 && b < 1)) {
      const cost = live.length - (bids as number[]).reduce((a, b) => a + b, 0);
      const payout = live.length - 1;
      if ((payout - cost) / cost >= margin) {
        opps.push({
          key: `${slug}|sum|no`, event_slug: slug, kind: "sum", cost, payout,
          description: `Alle ${live.length} uitkomsten NEE kopen kost ${(cost * 100).toFixed(1)}¢, uitbetaling ${payout * 100}¢`,
          legs: live.map((m, i) => ({ market: m, side: "no" as const, price: 1 - (bids[i] as number) })),
        });
      }
    }
  }

  // 2. drempel-ladders (zelfde soort vraag, zelfde einddatum, ander bedrag)
  const groups = new Map<string, { m: NormMarket; dir: "up" | "down"; x: number }[]>();
  for (const m of live) {
    const t = parseThreshold(m.question);
    if (!t) continue;
    const g = `${t.dir}|${m.end_date}|${t.template}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push({ m, dir: t.dir, x: t.x });
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    for (const a of list) for (const b of list) {
      if (a === b) continue;
      // a moet minstens zo waarschijnlijk zijn als b
      const aWider = a.dir === "up" ? a.x < b.x : a.x > b.x;
      if (!aWider) continue;
      const ask = askOf(a.m), bid = bidOf(b.m);
      if (ask === null || bid === null) continue;
      const cost = ask + (1 - bid);
      if (cost <= 0 || (1 - cost) / cost < margin) continue;
      opps.push({
        key: `${slug}|ladder|${a.m.id}|${b.m.id}`, event_slug: slug, kind: "ladder", cost, payout: 1,
        description: `"${short(a.m.question, 60)}" (${(ask * 100).toFixed(1)}¢) is goedkoper dan het strengere ` +
          `"${short(b.m.question, 60)}" (${(bid * 100).toFixed(1)}¢)`,
        legs: [{ market: a.m, side: "yes", price: ask }, { market: b.m, side: "no", price: 1 - bid }],
      });
    }
  }
  return opps;
}

export async function checkArb(db: SupabaseClient, s: ArbSettings, agent: Agent): Promise<string> {
  if (!s.arb_enabled) return "arbitrage uit";
  const { data: watched } = await db.from("pm_markets").select("event_slug").eq("watching", true).not("event_slug", "is", null);
  const slugs = [...new Set((watched ?? []).map((w) => w.event_slug as string))].slice(0, 40);
  if (!slugs.length) return "geen events";

  await agent.step(`Rekenfouten zoeken tussen ${slugs.length} groepen markten`);
  const opps: Opp[] = [];
  for (let i = 0; i < slugs.length; i += 8) {
    const res = await Promise.all(slugs.slice(i, i + 8).map((sl) =>
      gammaGet(`/events?slug=${encodeURIComponent(sl)}`).catch(() => [] as GammaMarket[])));
    for (const evs of res) for (const ev of evs) opps.push(...findOpps(ev, Number(s.arb_margin)));
  }

  // bijhouden wat we zien
  const now = new Date().toISOString();
  const { data: known } = opps.length
    ? await db.from("pm_arb").select("key, acted").in("key", opps.map((o) => o.key))
    : { data: [] as { key: string; acted: boolean }[] };
  const knownMap = new Map((known ?? []).map((k) => [k.key as string, k.acted as boolean]));
  for (const o of opps) {
    await db.from("pm_arb").upsert({
      key: o.key, event_slug: o.event_slug, kind: o.kind, description: o.description,
      edge: Math.round(((o.payout - o.cost) / o.cost) * 10000) / 10000,
      legs: o.legs.map((l) => ({ id: l.market.id, q: l.market.question, side: l.side, price: l.price })),
      last_seen: now, ...(knownMap.has(o.key) ? {} : { first_seen: now }),
    }, { onConflict: "key" });
    if (!knownMap.has(o.key)) {
      await agent.log("arb", `Rekenfout gevonden (+${(((o.payout - o.cost) / o.cost) * 100).toFixed(1)}% gegarandeerd): ${o.description}`);
    }
  }

  // openen (alleen nieuwe kansen, binnen de limiet)
  let opened = 0;
  if (!s.kill_switch && s.mode !== "live") {
    const { data: openArb } = await db.from("pm_trades").select("group_id").eq("strategy", "arb").eq("status", "open");
    const openGroups = new Set((openArb ?? []).map((t) => t.group_id as string));
    for (const o of opps.sort((a, b) => (b.payout - b.cost) / b.cost - (a.payout - a.cost) / a.cost)) {
      if (openGroups.size >= s.arb_max_open) break;
      if (openGroups.has(o.key) || knownMap.get(o.key)) continue;

      // markten van alle poten moeten in onze tabel staan (nieuwe worden toegevoegd zonder de rest te wijzigen)
      await db.from("pm_markets").upsert(o.legs.map((l) => ({ ...marketRow(l.market), watching: false })),
        { onConflict: "id", ignoreDuplicates: true });

      const sets = Number(s.arb_stake_usd) / o.cost; // aantal "pakketjes" dat we kopen
      const rows = o.legs.map((l) => ({
        market_id: l.market.id, mode: "paper", strategy: "arb", group_id: o.key, side: l.side,
        entry_price: Math.round(l.price * 10000) / 10000, target_price: 1,
        stake_usd: Math.round(sets * l.price * 100) / 100, shares: Math.round(sets * 10000) / 10000,
      }));
      const { error } = await db.from("pm_trades").insert(rows);
      if (error) { await agent.log("error", `Arbitrage openen mislukt: ${error.message}`); continue; }
      await db.from("pm_arb").update({ acted: true }).eq("key", o.key);
      openGroups.add(o.key);
      opened++;
      const profit = sets * (o.payout - o.cost);
      await agent.log("trade", `Arbitrage geopend (${o.legs.length} posities, $${Number(s.arb_stake_usd).toFixed(0)} inzet, ` +
        `gegarandeerd +$${profit.toFixed(2)} bij uitslag): ${o.description}`);
      await notify(db, s.telegram_enabled,
        `🧮 <b>Rekenfout benut (nep-trade)</b>\n${esc(o.description)}\n\n` +
        o.legs.map((l) => `• ${l.side.toUpperCase()} ${esc(short(l.market.question, 70))} @ ${(l.price * 100).toFixed(1)}¢`).join("\n") +
        `\n\nInzet $${Number(s.arb_stake_usd).toFixed(0)} · gegarandeerd <b>+$${profit.toFixed(2)}</b> bij de uitslag`);
    }
  }
  return `arbitrage: ${opps.length} kansen gezien, ${opened} geopend`;
}
