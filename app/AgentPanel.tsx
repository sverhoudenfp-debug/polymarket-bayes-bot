"use client";
// Live venster: laat zien wat de agent nu doet, en een doorlopend logboek van al zijn stappen.
import { useEffect, useRef, useState } from "react";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

type Activity = { id: number; job: string; kind: string; text: string; url: string | null; created_at: string };
type Status = { busy: boolean; job: string | null; step: string | null; started_at: string | null; updated_at: string };

const KIND_NL: Record<string, string> = {
  search: "zoeken", news: "nieuws", check: "check", deep: "diep", trade: "trade",
  learn: "leren", backtest: "terugblik", error: "fout", info: "info",
};
const JOB_NL: Record<string, string> = {
  sync: "Markten bijwerken", news: "Nieuws checken", learn: "Leren van resultaten", backfill: "Terugblik",
};

async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

// Tijd tot de volgende run (minuutpatronen van het schema in Supabase)
function nextIn(now: Date, minutes: (m: number) => boolean): number {
  const d = new Date(now);
  d.setSeconds(0, 0);
  for (let i = 1; i <= 61; i++) {
    d.setMinutes(d.getMinutes() + 1);
    if (minutes(d.getUTCMinutes())) return Math.max(0, Math.round((d.getTime() - now.getTime()) / 1000));
  }
  return 0;
}
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const time = (iso: string) => new Date(iso).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export default function AgentPanel() {
  const [status, setStatus] = useState<Status | null>(null);
  const [items, setItems] = useState<Activity[]>([]);
  const [now, setNow] = useState(new Date());
  const lastId = useRef(0);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      const [st, acts] = await Promise.all([
        get<Status[]>("pm_status?select=*&id=eq.1"),
        lastId.current
          ? get<Activity[]>(`pm_activity?select=*&id=gt.${lastId.current}&order=id.desc&limit=100`)
          : get<Activity[]>("pm_activity?select=*&order=id.desc&limit=150"),
      ]);
      if (!alive) return;
      if (st?.[0]) setStatus(st[0]);
      if (acts?.length) {
        lastId.current = Math.max(lastId.current, ...acts.map((a) => a.id));
        setItems((prev) => [...acts, ...prev].slice(0, 300));
      }
    };
    load();
    const poll = setInterval(load, 3000);
    const tick = setInterval(() => setNow(new Date()), 1000);
    return () => { alive = false; clearInterval(poll); clearInterval(tick); };
  }, []);

  // als een run langer dan 4 min "bezig" lijkt, is hij waarschijnlijk afgebroken
  const busy = !!status?.busy && now.getTime() - Date.parse(status.updated_at) < 4 * 60_000;
  const elapsed = busy && status?.started_at ? Math.round((now.getTime() - Date.parse(status.started_at)) / 1000) : 0;

  return (
    <div className="agent">
      <div className="agent-head">
        <div className="agent-title">
          <span><span className={`dot ${busy ? "busy" : "idle"}`} />Agent · live</span>
          <span>{busy ? `bezig ${fmt(elapsed)}` : "wacht"}</span>
        </div>
        <div className="agent-now">
          {busy ? (
            <>
              <span className="job">{JOB_NL[status?.job ?? ""] ?? status?.job}</span>
              <span className="muted"> › </span>
              {status?.step ?? "…"}
              <span className="cursor" />
            </>
          ) : (
            <span className="muted">Even rust. De volgende ronde start vanzelf.<span className="cursor" /></span>
          )}
        </div>
        <div className="agent-next">
          <span>nieuws <b>{fmt(nextIn(now, (m) => m % 5 === 2))}</b></span>
          <span>prijzen <b>{fmt(nextIn(now, (m) => m % 5 === 0))}</b></span>
          <span>terugblik <b>{fmt(nextIn(now, (m) => m % 10 === 4))}</b></span>
          <span>leren <b>{fmt(nextIn(now, (m) => m % 15 === 0))}</b></span>
        </div>
      </div>

      <div className="feed">
        {items.length === 0 ? (
          <div className="empty">Wachten op de eerste stappen van de agent…</div>
        ) : items.map((a) => (
          <div key={a.id} className="line">
            <span className="t">{time(a.created_at)}</span>
            <span className={`k k-${a.kind}`}>{KIND_NL[a.kind] ?? a.kind}</span>
            <span className="x">{a.url ? <a href={a.url} target="_blank" rel="noreferrer">{a.text}</a> : a.text}</span>
          </div>
        ))}
      </div>
      <div className="agent-foot">
        <span>{items.length} stappen in beeld</span>
        <span>ververst elke 3 sec</span>
      </div>
    </div>
  );
}
