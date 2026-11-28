"use client";
// Live venster: robot "BYTE" laat zien wat de agent nu doet, met een doorlopend logboek eronder.
import { useEffect, useMemo, useRef, useState } from "react";
import Robot, { MOOD_INFO, type Mood } from "./Robot";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

type Activity = { id: number; job: string; kind: string; text: string; url: string | null; created_at: string };
type Status = { busy: boolean; job: string | null; step: string | null; started_at: string | null; updated_at: string };
export type Today = { news: number; checked: number; relevant: number; deep: number; trades: number };

const KIND_NL: Record<string, string> = {
  search: "zoeken", news: "nieuws", check: "check", deep: "diep", trade: "trade",
  learn: "leren", backtest: "terugblik", error: "fout", info: "info", arb: "rekenfout", jump: "sprong", xarb: "cross",
};
const JOB_NL: Record<string, string> = {
  sync: "Markten bijwerken", news: "Nieuws checken", learn: "Leren", backfill: "Terugblik",
  fast: "Snelle ronde", daily: "Dagoverzicht",
  xsync: "Kalshi koppelen", xscan: "Cross-platform scan", xsettle: "Cross-platform afwikkelen",
};
const IDLE_LINES = [
  "Even opladen. Volgende ronde komt eraan.",
  "Alle markten in de gaten aan het houden…",
  "Geen nieuws is ook nieuws. Ik wacht af.",
  "Kansen herberekenen kost energie. Kort pauze.",
];

async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? r.json() : null;
  } catch {
    return null;
  }
}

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

function moodOf(busy: boolean, st: Status | null, latest: Activity | undefined, now: number): Mood {
  const age = latest ? (now - Date.parse(latest.created_at)) / 1000 : Infinity;
  if (latest?.kind === "trade" && age < 45) return "trade";
  if (latest?.kind === "error" && age < 45) return "error";
  if (!busy || !st) return "idle";
  const step = st.step ?? "";
  if (st.job === "learn") return "learn";
  if (st.job === "backfill") return "backtest";
  if (st.job === "xsync") return /Controleert/.test(step) ? "deep" : "search";
  if (st.job === "xscan") return "check";
  if (st.job === "xsettle") return "learn";
  if (st.job === "news" || st.job === "fast") {
    if (/^(Leest|Diepe)/.test(step)) return "deep";
    if (/^Snelle check/.test(step)) return "check";
    return "search";
  }
  return "search";
}

/** Typt tekst letter voor letter uit, zoals een terminal. */
function useTyped(text: string) {
  const [shown, setShown] = useState("");
  useEffect(() => {
    setShown("");
    let i = 0;
    const t = setInterval(() => {
      i += 2;
      setShown(text.slice(0, i));
      if (i >= text.length) clearInterval(t);
    }, 18);
    return () => clearInterval(t);
  }, [text]);
  return shown;
}

export default function AgentPanel({ today }: { today: Today }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [items, setItems] = useState<Activity[]>([]);
  const [now, setNow] = useState(new Date());
  const [idleLine, setIdleLine] = useState(0);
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
    const idle = setInterval(() => setIdleLine((i) => (i + 1) % IDLE_LINES.length), 9000);
    return () => { alive = false; clearInterval(poll); clearInterval(tick); clearInterval(idle); };
  }, []);

  const busy = !!status?.busy && now.getTime() - Date.parse(status.updated_at) < 4 * 60_000;
  const elapsed = busy && status?.started_at ? Math.round((now.getTime() - Date.parse(status.started_at)) / 1000) : 0;
  const mood = moodOf(busy, status, items[0], now.getTime());
  const info = MOOD_INFO[mood];
  const speech = useMemo(() => {
    if (mood === "trade") return items[0]?.text ?? "Trade geplaatst!";
    if (mood === "error") return items[0]?.text ?? "Er ging iets mis.";
    if (busy) return status?.step ?? "…";
    return IDLE_LINES[idleLine];
  }, [mood, busy, status?.step, items, idleLine]);
  const typed = useTyped(speech);

  return (
    <div className="agent" style={{ ["--mood" as string]: info.color }}>
      <div className="agent-hero">
        <div className="hero-top">
          <span className="hero-name"><span className={`dot ${busy ? "busy" : "idle"}`} />BYTE <span className="muted">· agent</span></span>
          <span className="mood-pill">{info.label}{busy ? ` · ${fmt(elapsed)}` : ""}</span>
        </div>
        <div className="hero-stage">
          <div className="robot-wrap"><Robot mood={mood} /></div>
          <div className="bubble">
            {busy && <div className="bubble-job">{JOB_NL[status?.job ?? ""] ?? status?.job}</div>}
            <div className="bubble-text">{typed}<span className="cursor" /></div>
          </div>
        </div>
        <div className="hero-stats">
          <div><b>{today.news}</b><span>berichten</span></div>
          <div><b>{today.checked}</b><span>gecheckt</span></div>
          <div><b>{today.relevant}</b><span>relevant</span></div>
          <div><b>{today.deep}</b><span>diep</span></div>
          <div><b>{today.trades}</b><span>trades</span></div>
        </div>
        <div className="agent-next">
          <span>cross <b>{fmt(nextIn(now, (m) => m % 2 === 0))}</b></span>
          <span>snel <b>{fmt(nextIn(now, (m) => m % 2 === 1))}</b></span>
          <span>nieuws <b>{fmt(nextIn(now, (m) => m % 5 === 2))}</b></span>
          <span>prijzen <b>{fmt(nextIn(now, (m) => m % 5 === 0))}</b></span>
          <span>terugblik <b>{fmt(nextIn(now, (m) => m % 5 === 4))}</b></span>
          <span>leren <b>{fmt(nextIn(now, (m) => m % 15 === 0))}</b></span>
        </div>
      </div>

      <div className="feed-head"><span>logboek</span><span>{items.length} stappen</span></div>
      <div className="feed">
        {items.length === 0 ? (
          <div className="empty">Wachten op de eerste stappen van de agent…</div>
        ) : items.map((a) => (
          <div key={a.id} className={`line line-${a.kind}`}>
            <span className="t">{time(a.created_at)}</span>
            <span className={`k k-${a.kind}`}>{KIND_NL[a.kind] ?? a.kind}</span>
            <span className="x">{a.url ? <a href={a.url} target="_blank" rel="noreferrer">{a.text}</a> : a.text}</span>
          </div>
        ))}
      </div>
      <div className="agent-foot">
        <span>vandaag (UTC)</span>
        <span>live · elke 3 sec</span>
      </div>
    </div>
  );
}
