"use client";
// Radar van strategie 4 met echt geld. Zelfde radar als bij strategie 6 en 10, maar de gegevens komen van de bot zelf
// (pair_main.py: radar) via pf_live_radar, met de persoonlijke code. De prijzen per paar zijn door de bot uitgerekend, mét kosten.
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import Agent from "../Agent";
import { S4 } from "../strategies";
import { type A, bestOf, type LFill, type LiveState, type LRound, type LTick } from "../useLive";
import { useNow } from "../Bot3";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
/** Volgorde waarin de bot de markten stuurt. */
const ORDER: [A, 5 | 15][] = [["btc", 5], ["eth", 5], ["bnb", 5], ["btc", 15], ["eth", 15], ["bnb", 15]];

/** Prijzen in tienden van centen: Up en Down op predict.fun, Up en Down op Polymarket, paar (Up predict + Down Poly), paar (Down predict + Up Poly). */
type Px = [number | null, number | null, number | null, number | null, number | null, number | null] | null;
type Row = { s: number; g: number | null; d: -1 | 0 | 1; why: string; n: number; c: number | null; e: number | null; sh: number } | null;
type Doc = { t: number; stop: boolean; note: string; limit: number; last: number; r: Row[]; x: [number, Px[]][]; h?: [number, Px[]][] };
type Pair = { doc: Doc | null; at: number; hist: [number, Px[]][] };

export function usePair(code: string): Pair {
  const [st, setSt] = useState<Pair>({ doc: null, at: 0, hist: [] });
  const hist = useRef<[number, Px[]][]>([]);
  useEffect(() => {
    let stop = false;
    hist.current = [];
    const loop = async () => {
      while (!stop) {
        if (!document.hidden) {
          try {
            const last = hist.current[hist.current.length - 1]?.[0] ?? 0, full = !last || Date.now() / 1000 - last > 20;   // na een pauze ook het stuk ertussen ophalen
            const r = await fetch(`${URL}/rest/v1/rpc/pf_live_radar`, { method: "POST", cache: "no-store", headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ p_code: code, p_full: full }) });
            const j = r.ok ? ((await r.json()) as { ok: boolean; age: number | null; doc: Doc | null }) : null;
            if (!stop && j?.ok && j.doc) {
              const seen = new Set(hist.current.map((x) => x[0]));
              hist.current = [...hist.current, ...[...(j.doc.h ?? []), ...j.doc.x].filter((x) => !seen.has(x[0]) && (seen.add(x[0]), true))].sort((a, b) => a[0] - b[0]).filter((x) => x[0] > j.doc!.t - 930);
              setSt({ doc: j.doc, at: Date.now() - Number(j.age ?? 0) * 1000, hist: hist.current });
            }
          } catch { /* volgende keer weer */ }
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    };
    loop();
    return () => { stop = true; };
  }, [code]);
  return st;
}

const p1 = (x: number | null) => (x === null ? null : x / 1000);

/** Vorm die de gedeelde radar verwacht. Alleen de kant die mag telt mee; mag er niets, dan staat de ronde op 'hold'. */
function toLive(p: Pair, tf: 5 | 15): LiveState {
  const win = tf * 60_000, d = p.doc, out: LiveState = { start: 0, win, rounds: [], ticks: {}, last: p.at, rev: p.hist.length, blocked: {}, hold: {} };
  if (!d) return out;
  ORDER.forEach(([asset, w], i) => {
    const r = d.r[i];
    if (w !== tf || !r) return;
    const id = r.s * 10 + i;
    out.start = r.s * 1000;
    const fill: LFill = { at: "", pairs: r.sh, combined: r.c ?? 0, net_expected: r.e ?? 0 };
    out.rounds.push({ id, asset, status: r.n ? "entered" : "waiting", pairs: r.sh || null, net_expected: r.e, invested: null, note: null, fills: r.n ? Array<LFill>(r.n).fill(fill) : null, start_ts: new Date(r.s * 1000).toISOString() } satisfies LRound);
    if (r.d === 0) out.hold![id] = r.why;
    out.ticks[id] = p.hist.filter((x) => x[0] >= r.s && x[1][i]).map(([t, px]): LTick => {
      const q = px[i]!;
      return { id: Math.round(t * 10), round_id: id, ts: "", t: t * 1000, k_yes_ask: p1(q[0]), k_no_ask: p1(q[1]), pm_up_ask: p1(q[2]), pm_down_ask: p1(q[3]), c_down_yes: r.d < 0 ? null : p1(q[4]), c_up_no: r.d > 0 ? null : p1(q[5]) };
    });
  });
  return out;
}

const ct = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? "–" : `${(x * 100).toFixed(d).replace(".", ",")}¢`);
const hm = (t: number) => new Date(t).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });

export default function Radar({ code, stopped }: { code: string; stopped: boolean }) {
  const p = usePair(code), now = useNow(1000), d = p.doc;
  if (!d) return null;
  const age = now ? Math.max(0, (now - p.at) / 1000) : 0, dead = age > 20, stop = d.stop || stopped;
  const phase = dead ? "De bot stuurt niets" : stop ? "Kijkt mee, koopt niets" : d.note ? "Koopt nu niet" : "Zoekt naar kansen";
  return (
    <section id="lv-radar" className="cx-live-p cx-in" aria-label="Strategie 4 live">
      <div className="cx-h2"><span>Nu live</span><b>{phase}</b><em>prijzen {age <= 6 ? "live" : `${Math.round(age)} s oud`}{!dead && !stop && d.note ? ` · ${d.note}` : ""}</em></div>
      <div className="r4-twee">
        {([5, 15] as const).map((tf) => <Paneel key={tf} p={p} d={d} tf={tf} now={now} aan={!stop && !dead} />)}
      </div>
      <p className="r4-uitleg"><span><i style={{ background: "#43e5ff" }} />Polymarket</span><span><i style={{ background: "#a98bff" }} />predict.fun</span><span><i className="ring" />koopzone: paar voor {ct(d.limit, 0)} of minder</span><span>Hoe dichter bij het midden, hoe goedkoper het paar. Het rode stuk van de klok is de laatste minuut: dan koopt hij niet meer.</span></p>
    </section>
  );
}

/** Eén rondelengte: radar, prijslijn en per munt de twee mogelijke paren. */
function Paneel({ p, d, tf, now, aan }: { p: Pair; d: Doc; tf: 5 | 15; now: number; aan: boolean }) {
  const live = useMemo(() => toLive(p, tf), [p, tf]), start = live.start, laatste = !!start && !!now && start + live.win - now <= d.last * 1000;
  return (
    <div className="r4-pan">
      <div className="r4-pan-h"><b>{tf} minuten</b><span>{start ? `ronde ${hm(start)}–${hm(start + live.win)}` : "wacht op ronde"}</span>{aan && laatste ? <em>laatste minuut</em> : null}</div>
      <Agent live={live} cfg={{ maxCombined: d.limit, stopBefore: d.last * 1000, entryAfter: 5000, enabled: aan }} prof={S4} compact />
      <div className="r4-munten">
        {S4.coins.map((a) => {
          const C = S4.coinMap[a], k = ORDER.findIndex(([x, w]) => x === a && w === tf), r = d.r[k], q = d.x[d.x.length - 1]?.[1][k] ?? null;
          const tk = r ? live.ticks[r.s * 10 + k] ?? [] : [], best = r?.d ? bestOf(tk[tk.length - 1]) : null, hit = best !== null && best <= d.limit + 1e-9, bought = !!r?.n;
          const rows = [
            { on: r?.d === 1, up: "predict.fun", dn: "Polymarket", u: q?.[0], d: q?.[3], sum: q?.[4] },
            { on: r?.d === -1, up: "Polymarket", dn: "predict.fun", u: q?.[2], d: q?.[1], sum: q?.[5] },
          ];
          const zin = !r ? "Wacht op de volgende ronde" : bought && r.c ? `Gekocht voor ${ct(r.c)} per paar` : r.d === 0 ? r.why[0].toUpperCase() + r.why.slice(1) : best === null ? "Te weinig aanbod" : hit ? "Onder de koopgrens" : `Nog ${ct(best - d.limit)} te duur`;
          return (
            <div key={a} className={`r4-munt ${hit ? "hit" : ""} ${bought ? "bought" : ""}`} style={{ "--c": C.c } as CSSProperties}>
              <div className="r4-munt-h"><i>{C.g}</i><b>{C.n}</b><span>{zin}</span><em className={`cx-chip ${bought || hit ? "ok" : r?.d === 0 ? "warn" : ""}`}>{bought ? `${r!.n}× gekocht` : !r ? "geen ronde" : r.d === 0 ? "mag nu niet" : hit ? "kans" : "kijkt"}</em></div>
              <div className="r4-paren">
                {rows.map((x) => (
                  <div key={x.up} className={`r4-c ${x.on ? "on" : ""}`}>
                    <span><b>Up</b> {x.up}<em>{ct(p1(x.u ?? null))}</em></span>
                    <span><b>Down</b> {x.dn}<em>{ct(p1(x.d ?? null))}</em></span>
                    <strong className={x.on && x.sum !== null && x.sum !== undefined && x.sum / 1000 <= d.limit ? "pos" : ""}>{ct(p1(x.sum ?? null))}<small>samen</small></strong>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
