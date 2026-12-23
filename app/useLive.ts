"use client";
// Live gegevens van de lopende ronde (15 of 5 min) van één strategie: rondes + prijzen per seconde.
// Haalt elke seconde alleen de NIEUWE prijsregels op (snel en zuinig) en pauzeert als het tabblad niet zichtbaar is.
import { useEffect, useRef, useState } from "react";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch { return null; }
}

export type A = "btc" | "eth" | "sol" | "xrp" | "bnb";
export type LFill = { at: string; pairs: number; combined: number; net_expected: number; pm_side?: string; k_side?: string };
export type LRound = { id: number; asset: A; status: string; pairs: number | null; net_expected: number | null; invested: number | null; note: string | null; fills: LFill[] | null; start_ts: string; pm_open_price?: number | null; k_target?: number | null; max_gap_pct?: number | null; min_buffer_pct?: number | null };
export type LTick = { id: number; round_id: number; ts: string; t: number; pm_up_ask: number | null; pm_down_ask: number | null; k_yes_ask: number | null; k_no_ask: number | null; c_up_no: number | null; c_down_yes: number | null };
export type LiveState = { start: number; win: number; rounds: LRound[]; ticks: Record<number, LTick[]>; last: number; rev: number; blocked: Record<number, string[]>; /** ronde waarin nu niet gekocht mag worden, met de reden */ hold?: Record<number, string> };

export const W15 = 900_000;
export const bestOf = (t?: LTick | null) => {
  const v = [t?.c_up_no, t?.c_down_yes].filter((x): x is number => x !== null && x !== undefined).map(Number);
  return v.length ? Math.min(...v) : null;
};

/**
 * Strategie 10: welke combinatie mag de bot NIET kopen? Een combinatie mag alleen met genoeg buffer in haar voordeel
 * (min_buffer_pct van de ronde, anders de instelling). Zolang een startprijs onbekend is, koopt de bot niets.
 */
export function blockedCombos(r: LRound, fallbackBuffer: number): string[] {
  const S = Number(r.pm_open_price), T = Number(r.k_target);
  if (!(S > 0) || !(T > 0)) return ["c_up_no", "c_down_yes"];
  const mb = r.min_buffer_pct === null || r.min_buffer_pct === undefined ? fallbackBuffer : Number(r.min_buffer_pct);
  const out: string[] = [];
  if ((T - S) / S < mb - 1e-12) out.push("c_up_no");
  if ((S - T) / S < mb - 1e-12) out.push("c_down_yes");
  return out;
}

export function useLive(opt: { table?: string; tf?: number; gapRule?: boolean; minBuffer?: number } = {}): LiveState {
  const table = opt.table ?? "pm_xu15", tf = opt.tf ?? 15, win = tf * 60_000, gapRule = !!opt.gapRule, minBuffer = opt.minBuffer ?? 0.0002;
  const [st, setSt] = useState<LiveState>({ start: 0, win, rounds: [], ticks: {}, last: 0, rev: 0, blocked: {} });
  const ref = useRef({ start: 0, lastId: 0, ticks: {} as Record<number, LTick[]>, ids: "" });
  useEffect(() => {
    let stop = false;
    ref.current = { start: 0, lastId: 0, ticks: {}, ids: "" };
    const tfQ = table === "pm_xp" ? `&tf=eq.${tf}` : "";
    const extra = gapRule ? ",pm_open_price,k_target,max_gap_pct,min_buffer_pct" : "";
    const loop = async () => {
      while (!stop) {
        if (typeof document !== "undefined" && document.hidden) { await new Promise((r) => setTimeout(r, 1000)); continue; }
        const start = Math.floor(Date.now() / win) * win;
        const m = ref.current;
        if (m.start !== start) { m.start = start; m.lastId = 0; m.ticks = {}; m.ids = ""; }
        const rs = await get<LRound[]>(`${table}_rounds?select=id,asset,status,pairs,net_expected,invested,note,fills,start_ts${extra}&start_ts=eq.${encodeURIComponent(new Date(start).toISOString())}${tfQ}`);
        if (rs && !stop) {
          const ids = rs.map((r) => r.id).sort().join(",");
          if (ids !== m.ids) { m.ids = ids; m.lastId = 0; m.ticks = {}; }
          if (ids) {
            const tk = await get<Omit<LTick, "t">[]>(`${table}_ticks?select=id,round_id,ts,pm_up_ask,pm_down_ask,k_yes_ask,k_no_ask,c_up_no,c_down_yes&round_id=in.(${ids})&id=gt.${m.lastId}&order=id.asc&limit=4000`);
            if (tk && tk.length) {
              const next: Record<number, LTick[]> = { ...m.ticks };
              const touched = new Set<number>();
              for (const t of tk) {
                if (!touched.has(t.round_id)) { next[t.round_id] = [...(m.ticks[t.round_id] ?? [])]; touched.add(t.round_id); }
                next[t.round_id].push({ ...t, t: Date.parse(t.ts) });
                if (t.id > m.lastId) m.lastId = t.id;
              }
              m.ticks = next;
            }
          }
          // strategie 10: geblokkeerde combinaties uit de live prijzen halen, zodat de radar en de munten alleen echte kansen tonen
          const blocked: Record<number, string[]> = {};
          let ticks = m.ticks;
          if (gapRule) {
            ticks = {};
            for (const r of rs) {
              const b = blockedCombos(r, minBuffer);
              blocked[r.id] = b;
              const src = m.ticks[r.id] ?? [];
              ticks[r.id] = b.length ? src.map((t) => ({ ...t, c_up_no: b.includes("c_up_no") ? null : t.c_up_no, c_down_yes: b.includes("c_down_yes") ? null : t.c_down_yes })) : src;
            }
          }
          setSt((p) => ({ start, win, rounds: rs, ticks, last: Date.now(), rev: p.rev + 1, blocked }));
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    loop();
    return () => { stop = true; };
  }, [table, tf, win, gapRule, minBuffer]);
  return st;
}
