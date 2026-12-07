"use client";
// Live gegevens van de lopende 15-minutenronde: rondes + prijzen per seconde.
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

export type A = "btc" | "eth" | "sol" | "xrp";
export type LFill = { at: string; pairs: number; combined: number; net_expected: number; pm_side?: string; k_side?: string };
export type LRound = { id: number; asset: A; status: string; pairs: number | null; net_expected: number | null; invested: number | null; note: string | null; fills: LFill[] | null; start_ts: string };
export type LTick = { id: number; round_id: number; ts: string; t: number; pm_up_ask: number | null; pm_down_ask: number | null; k_yes_ask: number | null; k_no_ask: number | null; c_up_no: number | null; c_down_yes: number | null };
export type LiveState = { start: number; rounds: LRound[]; ticks: Record<number, LTick[]>; last: number; rev: number };

export const W15 = 900_000;
export const bestOf = (t?: LTick | null) => {
  const v = [t?.c_up_no, t?.c_down_yes].filter((x): x is number => x !== null && x !== undefined).map(Number);
  return v.length ? Math.min(...v) : null;
};

export function useLive(): LiveState {
  const [st, setSt] = useState<LiveState>({ start: 0, rounds: [], ticks: {}, last: 0, rev: 0 });
  const ref = useRef({ start: 0, lastId: 0, ticks: {} as Record<number, LTick[]>, ids: "" });
  useEffect(() => {
    let stop = false;
    const loop = async () => {
      while (!stop) {
        if (typeof document !== "undefined" && document.hidden) { await new Promise((r) => setTimeout(r, 1000)); continue; }
        const start = Math.floor(Date.now() / W15) * W15;
        const m = ref.current;
        if (m.start !== start) { m.start = start; m.lastId = 0; m.ticks = {}; m.ids = ""; }
        const rs = await get<LRound[]>(`pm_xu15_rounds?select=id,asset,status,pairs,net_expected,invested,note,fills,start_ts&start_ts=eq.${encodeURIComponent(new Date(start).toISOString())}`);
        if (rs && !stop) {
          const ids = rs.map((r) => r.id).sort().join(",");
          if (ids !== m.ids) { m.ids = ids; m.lastId = 0; m.ticks = {}; }
          if (ids) {
            const tk = await get<Omit<LTick, "t">[]>(`pm_xu15_ticks?select=id,round_id,ts,pm_up_ask,pm_down_ask,k_yes_ask,k_no_ask,c_up_no,c_down_yes&round_id=in.(${ids})&id=gt.${m.lastId}&order=id.asc&limit=4000`);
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
          setSt((p) => ({ start, rounds: rs, ticks: m.ticks, last: Date.now(), rev: p.rev + 1 }));
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
    };
    loop();
    return () => { stop = true; };
  }, []);
  return st;
}
