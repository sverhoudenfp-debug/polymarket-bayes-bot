"use client";
// Pop-up meldingen bovenin. Elk strategievenster heeft zijn eigen meldingen: de provider zit om het actieve venster heen,
// dus wissel je van venster, dan zie je alleen nog meldingen van dat venster.
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";

export type ToastKind = "buy" | "win" | "loss" | "warn";
export type Toast = { id: number; kind: ToastKind; title: string; sub?: string; value?: string; out?: boolean };
const Ctx = createContext<(t: Omit<Toast, "id">) => void>(() => {});
export const useNotify = () => useContext(Ctx);
const ICON: Record<ToastKind, string> = { buy: "＋", win: "$", loss: "−", warn: "!" };

export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const seq = useRef(0);
  const close = useCallback((id: number) => {
    setList((l) => l.map((t) => (t.id === id ? { ...t, out: true } : t)));
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), 260);
  }, []);
  const notify = useCallback((t: Omit<Toast, "id">) => {
    const id = ++seq.current;
    setList((l) => [{ ...t, id }, ...l].slice(0, 4));
    setTimeout(() => close(id), t.kind === "loss" || t.kind === "warn" ? 9000 : 7000);
  }, [close]);
  return (
    <Ctx.Provider value={notify}>
      {children}
      <div className="toasts" aria-live="polite">
        {list.map((t) => (
          <div key={t.id} className={`toast ${t.kind} ${t.out ? "out" : ""}`} role="status">
            <span className="ti">{ICON[t.kind]}</span>
            <div><div className="tt">{t.title}</div>{t.sub ? <div className="ts">{t.sub}</div> : null}</div>
            <div style={{ display: "flex", alignItems: "center" }}>{t.value ? <span className="tv">{t.value}</span> : null}<button onClick={() => close(t.id)} aria-label="Sluiten">✕</button></div>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

/**
 * Vergelijkt elke verversing met de vorige en meldt alleen wat NIEUW is (niet bij het eerste laden).
 * `events(item)` geeft per item een lijst [unieke sleutel, melding]; nieuwe sleutels worden één keer gemeld.
 */
export function useNewEvents<T>(items: T[], events: (x: T) => [string, Omit<Toast, "id">][], ready: boolean) {
  const notify = useNotify();
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!ready) return;
    const all = items.flatMap(events);
    if (seen.current === null) { seen.current = new Set(all.map(([k]) => k)); return; }
    for (const [k, t] of all) if (!seen.current.has(k)) { seen.current.add(k); notify(t); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, ready]);
}
