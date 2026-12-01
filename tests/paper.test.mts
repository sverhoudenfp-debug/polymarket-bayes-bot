// Integratietest van de nep-uitvoering (paper execution) met een in-memory database en nagebootste beurzen.
// Raakt GEEN echte database en plaatst GEEN echte orders. Uitvoeren: npx tsx tests/paper.test.mts
import assert from "node:assert/strict";

// ---- Deno- en netwerk-stubs (de functies draaien normaal in Supabase/Deno)
(globalThis as any).Deno = { env: { get: () => undefined } };
let kalshiNoBidsForYes: [string, string][] = [["0.12", "500"]]; // JA-biedingen → NEE-asks 88¢
let pmAsks = [{ price: "0.03", size: "800" }];
let pmCalls = 0, pmEmptyFromCall = Infinity; // vanaf de N-de opvraging is het Polymarket-aanbod weg
(globalThis as any).fetch = async (url: string) => {
  const u = String(url);
  const body = u.includes("/orderbook")
    ? { orderbook_fp: { yes_dollars: kalshiNoBidsForYes, no_dollars: [["0.70", "500"]] } }
    : u.includes("/book?") ? { asks: ++pmCalls >= pmEmptyFromCall ? [] : pmAsks, bids: [{ price: "0.02", size: "800" }], timestamp: String(Date.now()) } : {};
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as any;
};

// ---- minimale nep-Supabase: tabellen in het geheugen, filters eq/in/not-in/gte/lt/is
type Row = Record<string, any>;
const tables: Record<string, Row[]> = {};
const T = (n: string) => (tables[n] ??= []);
function builder(table: string) {
  const filters: ((r: Row) => boolean)[] = [];
  let op: "select" | "insert" | "update" | "upsert" | "delete" = "select", payload: any = null, single = false;
  const api: any = {
    select() { return api; }, order() { return api; }, limit() { return api; },
    insert(p: any) { op = "insert"; payload = p; return api; },
    update(p: any) { op = "update"; payload = p; return api; },
    upsert(p: any) { op = "upsert"; payload = p; return api; },
    delete() { op = "delete"; return api; },
    eq(c: string, v: any) { filters.push((r) => r[c] === v); return api; },
    in(c: string, v: any[]) { filters.push((r) => v.includes(r[c])); return api; },
    not(c: string, _o: string, v: string) { const xs = v.replace(/[()]/g, "").split(","); filters.push((r) => !xs.includes(r[c])); return api; },
    gte(c: string, v: any) { filters.push((r) => r[c] >= v); return api; },
    lt(c: string, v: any) { filters.push((r) => r[c] < v); return api; },
    is(c: string, v: any) { filters.push((r) => (r[c] ?? null) === v); return api; },
    single() { single = true; return api; }, maybeSingle() { single = true; return api; },
    then(res: any, rej: any) { return Promise.resolve(run()).then(res, rej); },
  };
  function run() {
    const rows = T(table);
    if (op === "insert") {
      for (const p of [].concat(payload)) {
        // dezelfde CHECK als in de echte database (migratie 012)
        if (table === "pm_cross_execution" && p.track === "experimental" && (p.mode !== "paper" || !p.risk_label)) {
          return { data: null, error: { message: "violates check constraint pm_cross_execution_experimental_paper" } };
        }
        if (table === "pm_cross_execution" && rows.some((r) => r.opportunity_id === p.opportunity_id && !["settled", "failed", "expired"].includes(r.execution_status))) {
          return { data: null, error: { message: "duplicate open group" } };
        }
        rows.push({ id: rows.length + 1, created_at: new Date().toISOString(), track: "strict", ...p });
      }
      return { data: null, error: null };
    }
    const hit = rows.filter((r) => filters.every((f) => f(r)));
    if (op === "update") { hit.forEach((r) => Object.assign(r, payload)); return { data: single ? hit[0] ?? null : hit, error: null }; }
    if (op === "delete") { tables[table] = rows.filter((r) => !hit.includes(r)); return { data: null, error: null }; }
    return { data: single ? hit[0] ?? null : hit, error: null };
  }
  return api;
}
const db: any = { from: (t: string) => builder(t) };

const { executePaper } = await import("../supabase/functions/pm-xarb/cross_arb.ts");
const { planPairs } = await import("../supabase/functions/pm-xarb/xmath.ts");
const { Agent } = await import("../supabase/functions/pm-xarb/agent.ts");

const S = { mode: "paper", kill_switch: false, xa_kill_switch: false, xa_max_open_groups: 5, xa_max_total_usd: 500, xa_max_platform_usd: 300,
  xa_daily_loss_limit_usd: 50, xa_sim_delay_ms: 0, telegram_enabled: false,
  xa_max_combined: 0.97, xa_min_roi: 0.01, xa_min_profit_per_pair: 0.01, xa_min_pairs: 10, xa_max_slippage: 0.02, xa_safety_margin: 0.005, xa_max_group_usd: 50, xa_bankroll: 1000 };
const PM = { kind: "polymarket", rate: 0.05, exponent: 1 } as const, K = { kind: "kalshi", rate: 0.07, multiplier: 1 } as const;
const legA = { platform: "polymarket", marketId: "7303915", side: "yes", asks: [{ price: 0.03, size: 800 }], bids: [{ price: 0.02, size: 800 }], fee: PM, token: "tok", minOrder: 5 } as any;
const legB = { platform: "kalshi", marketId: "KXTEST-EIN", side: "no", asks: [{ price: 0.88, size: 500 }], bids: [], fee: K, minOrder: 1 } as any;
const mkPlan = () => planPairs({ a: legA.asks, b: legB.asks, feeA: PM, feeB: K, maxCombined: 0.97, safety: 0.005, minProfitPerPair: 0.02, minRoi: 0.015, maxUsd: 50, minOrderA: 5, minOrderB: 1, maxSlippage: 0.02 });

let passed = 0; const out: string[] = [];
const t = async (name: string, fn: () => Promise<void>) => { try { await fn(); passed++; out.push(`✓ ${name}`); } catch (e) { out.push(`✗ ${name}\n    ${(e as Error).message}`); } };
const agent = new Agent(db, "test");

await t("Strict: kans → groep → kant A + kant B gevuld → status 'afgedekt' (paper)", async () => {
  T("pm_cross_opportunities").push({ id: 1, status: "seen" });
  const plan = mkPlan();
  assert.ok(plan.pairs >= 10, `paren ${plan.pairs}`);
  const r = await executePaper(db, S, agent, { pair: { id: 1, pm_question: "test" }, st: { name: "pm_yes_k_no", a: legA, b: legB, key: "1|x", internal: false }, plan, oppId: 1, track: "strict" });
  assert.equal(r, "executed");
  const g = T("pm_cross_execution").find((x) => x.opportunity_id === 1)!;
  assert.equal(g.execution_status, "hedged"); assert.equal(g.mode, "paper"); assert.equal(g.track, "strict");
  assert.equal(g.hedged_pairs, plan.pairs); assert.equal(g.unhedged_shares, 0);
  const legs = T("pm_cross_trades").filter((x) => x.group_id === g.group_id);
  assert.equal(legs.length, 2); assert.equal(legs[0].shares, legs[1].shares, "gelijke aantallen");
  assert.equal(T("pm_cross_opportunities")[0].status, "acted");
  out.push(`    → ${g.hedged_pairs} paren, investering $${(g.total_cost + g.total_fees).toFixed(2)}, verwachte uitbetaling $${g.expected_payout}`);
});

await t("Experimental: altijd paper, met risicolabel, trades met track 'experimental'", async () => {
  T("pm_cross_opportunities").push({ id: 2, status: "seen" });
  const r = await executePaper(db, { ...S, mode: "live" }, agent, { pair: { id: 2, pm_question: "exp" }, st: { name: "pm_yes_k_no", a: legA, b: legB, key: "2|x", internal: false }, plan: mkPlan(), oppId: 2, track: "experimental" });
  assert.equal(r, "executed", "experimenteel blijft paper, ook als de algemene modus 'live' zou zijn");
  const g = T("pm_cross_execution").find((x) => x.opportunity_id === 2)!;
  assert.equal(g.mode, "paper"); assert.equal(g.track, "experimental"); assert.ok(g.risk_label?.includes("EXPERIMENTEEL"));
  assert.ok(T("pm_cross_trades").filter((x) => x.group_id === g.group_id).every((x) => x.track === "experimental"));
});

await t("Strict in live-modus: geblokkeerd (live handelen staat uit)", async () => {
  T("pm_cross_opportunities").push({ id: 3, status: "seen" });
  const r = await executePaper(db, { ...S, mode: "live" }, agent, { pair: { id: 3 }, st: { name: "pm_yes_k_no", a: legA, b: legB, key: "3|x", internal: false }, plan: mkPlan(), oppId: 3, track: "strict" });
  assert.match(r, /live handelen/);
});

await t("Strategie 5: kans verdwijnt vóór het kopen (2e prijscontrole) → niets gekocht", async () => {
  pmAsks = [];
  T("pm_cross_opportunities").push({ id: 6, status: "seen" });
  const r = await executePaper(db, S, agent, { pair: { id: 6 }, st: { name: "pm_yes_k_no", a: legA, b: legB, key: "6|x", internal: false }, plan: mkPlan(), oppId: 6, track: "strict" });
  assert.match(r, /verdween/);
  assert.ok(!T("pm_cross_execution").some((x) => x.opportunity_id === 6));
  pmAsks = [{ price: "0.03", size: "800" }];
});

await t("Strategie 5: tegelijk verstuurd, Polymarket weg bij aankomst → Kalshi-kant teruggedraaid, geen open risico", async () => {
  pmCalls = 0; pmEmptyFromCall = 2; // 1e opvraging = bevestiging (nog aanbod), 2e = bij het versturen (weg)
  T("pm_cross_opportunities").push({ id: 4, status: "seen" });
  const r = await executePaper(db, S, agent, { pair: { id: 4 }, st: { name: "pm_yes_k_no", a: legA, b: legB, key: "4|x", internal: false }, plan: mkPlan(), oppId: 4, track: "strict" });
  assert.equal(r, "executed");
  const g = T("pm_cross_execution").find((x) => x.opportunity_id === 4)!;
  assert.equal(g.hedged_pairs, 0); assert.equal(g.unhedged_shares, 0, "alles teruggedraaid");
  assert.equal(g.execution_status, "settled");
  assert.ok(Number(g.pnl) < 0, "terugverkopen kost iets");
  const legs = T("pm_cross_trades").filter((x) => x.group_id === g.group_id);
  assert.ok(legs.some((l) => l.leg === "unwind" && l.platform === "kalshi"));
  out.push(`    → teruggedraaid, resultaat $${g.pnl}`);
  pmEmptyFromCall = Infinity;
});

await t("Noodstop aan → geen groep", async () => {
  T("pm_cross_opportunities").push({ id: 5, status: "seen" });
  const r = await executePaper(db, { ...S, kill_switch: true }, agent, { pair: { id: 5 }, st: { name: "pm_yes_k_no", a: legA, b: legB, key: "5|x", internal: false }, plan: mkPlan(), oppId: 5, track: "strict" });
  assert.match(r, /noodstop/);
  assert.ok(!T("pm_cross_execution").some((x) => x.opportunity_id === 5));
});

console.log(out.join("\n")); console.log(`\n${passed}/${out.filter((l) => /^[✓✗]/.test(l)).length} geslaagd`);
if (out.some((l) => l.startsWith("✗"))) process.exit(1);
