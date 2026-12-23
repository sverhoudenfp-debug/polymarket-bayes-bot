"use client";
// Toegang met de persoonlijke dashboardcode; gedeeld door /live en /live/tests.
import Link from "next/link";
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { B3Mark } from "../Bot3";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const STORE = "bot3-live-code";

export const ago = (s: number) => (s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} u ${Math.round((s % 3600) / 60)} min` : `${Math.floor(s / 86400)} d ${Math.round((s % 86400) / 3600)} u`);

/** Haalt elke 10 s een antwoord op zolang het tabblad zichtbaar is. */
export function usePoll<T extends { ok: boolean; age?: number | null }>(fn: string, code: string, onReject: () => void) {
  const [st, setSt] = useState<{ d: T | null; at: number; err: boolean }>({ d: null, at: 0, err: false });
  useEffect(() => {
    let dead = false, busy = false;
    const load = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const r = await fetch(`${URL}/rest/v1/rpc/${fn}`, { method: "POST", cache: "no-store", headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ p_code: code }) });
        if (!r.ok) throw new Error(String(r.status));
        const d = (await r.json()) as T;
        if (dead) return;
        if (!d.ok) { onReject(); return; }
        setSt({ d, at: Date.now() - Number(d.age ?? 0) * 1000, err: false });
      } catch { if (!dead) setSt((p) => ({ ...p, err: true })); } finally { busy = false; }
    };
    load();
    const t = setInterval(load, 10_000);
    document.addEventListener("visibilitychange", load);
    return () => { dead = true; clearInterval(t); document.removeEventListener("visibilitychange", load); };
  }, [fn, code, onReject]);
  return st;
}

export default function Toegang({ children }: { children: (code: string, reject: () => void, lock: () => void) => ReactNode }) {
  const [code, setCode] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [wrong, setWrong] = useState(false);
  const save = useCallback((c: string | null) => {
    setCode(c);
    try { if (c) localStorage.setItem(STORE, c); else localStorage.removeItem(STORE); } catch { /* geen opslag: code geldt tot het tabblad sluit */ }
  }, []);
  useEffect(() => {
    const m = location.hash.match(/^#code=([\w-]+)$/);           // persoonlijke link; de code meteen uit de adresbalk halen
    if (m) { history.replaceState(null, "", location.pathname); save(m[1]); }
    else { try { setCode(localStorage.getItem(STORE)); } catch { /* geen opslag */ } }
    setReady(true);
  }, [save]);
  const reject = useCallback(() => { setWrong(true); save(null); }, [save]);
  const lock = useCallback(() => { setWrong(false); save(null); }, [save]);
  return (
    <main className="cx cx-b3">
      <div className="cx-bg" aria-hidden />
      {!ready ? null : code ? children(code, reject, lock) : <Gate wrong={wrong} onCode={(c) => { setWrong(false); save(c); }} />}
    </main>
  );
}

function Gate({ wrong, onCode }: { wrong: boolean; onCode: (c: string) => void }) {
  const [v, setV] = useState("");
  const submit = (e: FormEvent) => { e.preventDefault(); const c = v.trim().replace(/^.*#code=/, ""); if (c) onCode(c); };
  return (
    <section className="cx-card lv-gate cx-in">
      <B3Mark />
      <h1>Live dashboard</h1>
      <p>Deze cijfers zijn privé. Vul je dashboardcode in; daarna onthoudt dit apparaat hem.</p>
      <form onSubmit={submit}>
        <label htmlFor="lv-code">Dashboardcode</label>
        <input id="lv-code" type="password" autoComplete="current-password" value={v} onChange={(e) => setV(e.target.value)} autoFocus />
        <button type="submit" className="cx-btn" disabled={!v.trim()}>Openen</button>
      </form>
      {wrong ? <p className="neg" role="alert">Deze code klopt niet. Kopieer hem opnieuw, zonder spaties.</p> : null}
      <Link href="/">Terug naar het hoofddashboard</Link>
    </section>
  );
}

export function Kop({ titel, sub, live, now, lock, children }: { titel: string; sub: ReactNode; live: { ok: boolean; t: string }; now: number; lock: () => void; children?: ReactNode }) {
  return (
    <header className="cx-top">
      <div className="cx-brand"><B3Mark /><div><b>{titel}</b><span>{sub}</span></div></div>
      <div className="cx-top-r">
        <span className={`cx-live ${live.ok ? "on" : ""}`}><i />{live.t}</span>
        <span className="cx-clock">{now ? new Date(now).toLocaleTimeString("nl-NL") : ""}</span>
        {children}
        <button type="button" className="cx-btn" onClick={lock}>Vergrendelen</button>
      </div>
    </header>
  );
}
