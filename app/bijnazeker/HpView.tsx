"use client";
// Strategie 15: saldo, winstpercentage t.o.v. wat nodig is, live lijst van alle markten van het komende uur en alle trades met controle.
import Link from "next/link";
import { useEffect, useState } from "react";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
async function get<T>(path: string): Promise<T | null> {
  try {
    const r = await fetch(`${URL}/rest/v1/${path}`, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` }, cache: "no-store" });
    return r.ok ? ((await r.json()) as T) : null;
  } catch { return null; }
}
const N = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const usd = (x: number, sign = false) => `${sign ? (x > 0 ? "+" : x < 0 ? "−" : "") : x < 0 ? "−" : ""}$${Math.abs(x).toFixed(2)}`;
const ct = (x: unknown) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? "–" : `${(Number(x) * 100).toFixed(1)}¢`);
const when = (t: string | null | undefined) => (t ? new Date(t).toLocaleString("nl-NL", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "–");
const left = (t: string, now: number) => {
  const s = Math.round((Date.parse(t) - now) / 1000);
  if (!Number.isFinite(s)) return "–";
  if (s <= 0) return "afgelopen";
  return s >= 120 ? `nog ${Math.floor(s / 60)} min` : `nog ${s} s`;
};

type Stats = Record<string, number | string | null>;
type Pos = Record<string, unknown> & { id: number; question: string; outcome: string; status: string; audit?: { rule: string; ok: boolean; detail: string }[] };
type Row = { id: number; q: string; end: string; best: number | null; side: string };
type Board = { rows: Row[]; meta: Record<string, unknown>; updated_at: string };

export default function HpView() {
  const [s, setS] = useState<Stats | null>(null);
  const [pos, setPos] = useState<Pos[]>([]);
  const [b, setB] = useState<Board | null>(null);
  const [now, setNow] = useState(0);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => {
    let stop = false;
    const slow = async () => {
      const st = await get<Stats[]>("pm_hp_stats?select=*");
      const since = st?.[0]?.reset_at ? `&created_at=gte.${encodeURIComponent(String(st[0].reset_at))}` : "";
      const ps = await get<Pos[]>(`pm_hp_positions?select=*&order=entered_at.desc&limit=100${since}`);
      if (!stop) { setS(st?.[0] ?? null); setPos(ps ?? []); }
    };
    const fast = async () => { const r = await get<Board[]>("pm_live_board?select=*&strategy=eq.15"); if (!stop && r?.[0]) setB(r[0]); };
    slow(); fast(); setNow(Date.now());
    const a = setInterval(slow, 10_000), c = setInterval(fast, 2000), t = setInterval(() => setNow(Date.now()), 1000);
    return () => { stop = true; clearInterval(a); clearInterval(c); clearInterval(t); };
  }, []);

  const bank = N(s?.bankroll ?? 200), bal = N(s?.balance ?? bank), pnl = bal - bank;
  const done = N(s?.wins) + N(s?.losses), rate = done ? N(s?.wins) / done : null;
  const need = N(s?.breakeven) || 0.97;
  const age = b && now ? Math.max(0, Math.round((now - Date.parse(b.updated_at)) / 1000)) : null;
  const rows = b && age !== null && age < 120 ? b.rows : [];
  const inBand = (v: number | null) => v !== null && v >= 0.97 && v <= 0.98;

  return (
    <>
      <header className="w-top">
        <div className="w-brand">
          <span className="w-logo" style={{ background: "#ff7a45", color: "#fff" }}>15</span>
          <div><div className="w-title">Test · Bijna zeker</div><div className="w-sub">Alleen Polymarket · markten die binnen 1 uur aflopen (geen sport) · koopt de kant van 97–98¢ · alleen nep-geld</div></div>
        </div>
        <div className="w-right">
          <span className="w-pill paper">PAPER · TEST</span>
          <Link className="w-pill link" href="/allemarkten">Alle markten</Link>
          <Link className="w-pill link" href="/marketmaker">Market-maker</Link>
          <Link className="w-pill link" href="/">← Strategie 6</Link>
        </div>
      </header>
      <main className="w-shell">
        <p className="muted small" style={{ margin: 0 }}>
          Koopt in elke markt die binnen een uur afloopt de kant die 97–98¢ kost: wint die kant, dan krijg je $1 per aandeel (±2–4% winst).
          Crypto up/down pas in het laatste stukje (5 min: laatste 60 s · 15 min: laatste 2 min · 1 uur en langer: laatste 5 min).
          Alleen bij een echte marktprijs (het bod ligt hooguit 4¢ onder de koopprijs). Inzet 10% van het testsaldo per trade, 1 keer per markt.
          Geen noodrem: elke trade wordt vastgehouden tot de uitslag.
        </p>

        <section className="am-p hp-top" style={{ ["--acc" as string]: "#ff7a45" }}>
          <div className="am-bal">
            <div><span>Testsaldo</span><b>{usd(bal)}</b><em className={pnl >= 0 ? "pos" : "neg"}>{usd(pnl, true)} sinds start {usd(bank)}</em></div>
            <div className="am-k">
              <span><b>{N(s?.traded)}</b> trades</span>
              <span><b>{N(s?.wins)}</b>/<b>{N(s?.losses)}</b> goed/fout</span>
              <span><b>{N(s?.open_n)}</b> wacht op uitslag ({usd(N(s?.open_cost))})</span>
              <span className={N(s?.stopped) ? "neg" : ""}><b>{N(s?.stopped)}</b> keer noodrem</span>
              <span><b>{usd(N(s?.fees_paid))}</b> kosten betaald</span>
            </div>
          </div>
          <div className="hp-need">
            <div className="hp-need-t">
              <span>Goed voorspeld</span>
              <b className={rate === null ? "" : rate >= need ? "pos" : "neg"}>{rate === null ? "nog geen uitslagen" : `${(rate * 100).toFixed(1)}%`}</b>
              <em>nodig om winst te maken: ±{(need * 100).toFixed(1)}%</em>
            </div>
            <div className="hp-bar" aria-hidden>
              <i style={{ width: `${rate === null ? 0 : Math.max(0, Math.min(1, (rate - 0.8) / 0.2)) * 100}%` }} />
              <s style={{ left: `${Math.max(0, Math.min(1, (need - 0.8) / 0.2)) * 100}%` }} />
            </div>
            <p className="am-foot">Eén fout kost ongeveer evenveel als 30 goede trades. Daarom telt dit percentage het zwaarst.</p>
          </div>
        </section>

        <div className="hp-grid">
          <section className="am-p" style={{ ["--acc" as string]: "#ff7a45" }}>
            <h3>Alle markten van het komende uur <em>{age !== null && age < 15 ? <span className="am-live">● live, elke seconde bekeken</span> : "wordt geladen"}</em></h3>
            {rows.length ? (
              <ul className="am-w am-scroll hp-list">
                {rows.map((w, i) => (
                  <li key={`${w.id}`} className={inBand(w.best) ? "hit" : ""} title={w.q}>
                    <span className="am-rank num">{i + 1}</span>
                    <span className="am-q">{w.q}<small>{w.side}</small></span>
                    <b className="num">{ct(w.best)}</b>
                    <em>{left(w.end, now)}</em>
                  </li>
                ))}
              </ul>
            ) : <p className="am-empty">Nog geen live lijst. De bot start elke minuut.</p>}
            {rows.length ? <p className="am-foot">{rows.length} markten (sport overgeslagen: {N(b?.meta?.sport_skipped)}) · bovenaan het dichtst bij 97–98¢ · groen = nu in de koopband{age !== null ? ` · bijgewerkt ${age} s geleden` : ""}</p> : null}
          </section>

          <section className="am-p" style={{ ["--acc" as string]: "#ff7a45" }}>
            <h3>Trades</h3>
            {pos.length ? (
              <ul className="am-t">
                {pos.map((p) => {
                  const st = p.status, v = st === "open" ? null : N(p.pnl);
                  const label = st === "open" ? "wacht op uitslag" : st === "stopped" ? "noodrem" : p.won ? "goed" : "fout";
                  return (
                    <li key={p.id}>
                      <button onClick={() => setOpen(open === p.id ? null : p.id)} aria-expanded={open === p.id}>
                        <span className="am-q">{p.question}</span>
                        <em>{when(p.entered_at as string)} · {String(p.outcome)} · {N(p.shares)} × {ct(p.avg)} = {usd(N(p.cost) + N(p.fees))}</em>
                        <span className={`am-st ${st === "open" ? "wait" : st === "settled" && p.won ? "done" : "fail"}`}>{label}</span>
                        <b className={`num ${v === null ? "" : v >= 0 ? "pos" : "neg"}`}>{v === null ? `max ${usd(N(p.shares) - N(p.cost) - N(p.fees), true)}` : usd(v, true)}</b>
                      </button>
                      {open === p.id && p.audit?.length ? (
                        <div className="am-d"><ul>{p.audit.map((c, i) => <li key={i} className={c.ok ? "ok" : "bad"}><span>{c.ok ? "✓" : "✗"}</span><b>{c.rule}</b><em>{c.detail}</em></li>)}</ul></div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : <p className="am-empty">Nog geen trades. De bot koopt zodra een markt in het laatste uur (of bij crypto in het laatste stukje) tussen 97¢ en 98¢ staat.</p>}
          </section>
        </div>
      </main>
    </>
  );
}
