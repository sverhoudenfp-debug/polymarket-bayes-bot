"use client";
// Instellingenpagina. Alles gaat via de edge function pm-xarb (?job=settings) met jouw wachtwoord;
// het dashboard zelf heeft alleen leesrechten. Het wachtwoord wordt nergens opgeslagen behalve (op verzoek)
// in deze browsertab (sessionStorage), en verdwijnt als je de tab sluit.
import { useEffect, useMemo, useState } from "react";

const API = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/pm-xarb?job=settings`;

type Unit = "bool" | "pct" | "usd" | "cents" | "int" | "num" | "sec" | "ms" | "hours" | "days";
type Meta = { label: string; help: string; unit: Unit };

const GROUPS: { title: string; note?: string; fields: Record<string, Meta> }[] = [
  {
    title: "BTC 5-minuten Up/Down (alleen Polymarket, alleen paper)",
    note: "Koopt de goedkoopste kant bij de start, en de andere kant pas als het paar na kosten genoeg oplevert. Lukt dat niet, dan blijft de eerste aankoop ongedekt open.",
    fields: {
      btc5_enabled: { label: "Strategie aan", help: "Elke 5 minuten een nieuwe ronde.", unit: "bool" },
      btc5_kill_switch: { label: "Noodstop BTC 5-min", help: "Aan = geen nieuwe aankopen (afwikkelen gaat door).", unit: "bool" },
      btc5_stake_usd: { label: "Inzet eerste aankoop per ronde", help: "Standaard $10. De tweede kant koopt precies evenveel aandelen.", unit: "usd" },
      btc5_min_net_per_pair: { label: "Minimale netto winst per paar", help: "Na kosten en veiligheidsmarge. Standaard 2¢ (≈ paar ≤ 95,5¢).", unit: "usd" },
      btc5_safety_margin: { label: "Veiligheidsmarge per paar", help: "Extra buffer voor vertraging/slippage. Standaard 0,5¢.", unit: "usd" },
      btc5_max_first_price: { label: "Max prijs eerste aankoop", help: "Niet instappen als de goedkoopste kant al duurder is. Standaard 60¢.", unit: "cents" },
      btc5_entry_window_sec: { label: "Instapvenster", help: "Alleen in de eerste N seconden van een ronde de eerste kant kopen. Standaard 60 s.", unit: "sec" },
      btc5_stop_before_end_sec: { label: "Stop met wachten voor het einde", help: "Zoveel seconden voor het einde stopt de bot met zoeken naar de tweede kant. Standaard 10 s.", unit: "sec" },
    },
  },
  {
    title: "Cross-platform arbitrage · basis",
    fields: {
      xa_enabled: { label: "Strategie aan", help: "Polymarket en Kalshi vergelijken en (nep-)arbitrage uitvoeren.", unit: "bool" },
      xa_kill_switch: { label: "Noodstop cross-platform", help: "Aan = geen nieuwe posities meer openen (afwikkelen gaat door).", unit: "bool" },
      xa_paper_allow_ai_checked: { label: "Paper: ook AI-gecontroleerde koppelingen", help: "Uit = alleen koppelingen die jij zelf hebt goedgekeurd.", unit: "bool" },
      xa_allow_edge_case_diff: { label: "🧪 Experimental Arbitrage (alleen paper)", help: "Aparte strategie voor paren die alleen in uitstel-/afgelastingsregels verschillen. Altijd paper, met risicolabel, apart bijgehouden en nooit als gegarandeerde arbitrage. Strict blijft ongewijzigd.", unit: "bool" },
    },
  },
  {
    title: "Handelsregels per kans",
    note: "Een kans wordt alleen geopend als ze ALLEMAAL kloppen. De max gecombineerde prijs is een eerste filter, geen bewijs van winst.",
    fields: {
      xa_max_combined: { label: "Max gecombineerde aankoopprijs per paar", help: "Standaard 97¢.", unit: "cents" },
      xa_min_roi: { label: "Minimale netto ROI", help: "Na alle kosten en de veiligheidsmarge. Standaard 1,5%.", unit: "pct" },
      xa_min_profit_per_pair: { label: "Minimale netto winst per paar", help: "Standaard $0,02.", unit: "usd" },
      xa_safety_margin: { label: "Veiligheidsmarge per paar", help: "Extra buffer bovenop de berekende kosten (slippage, vertraging).", unit: "usd" },
      xa_max_slippage: { label: "Max slippage per paar", help: "Verschil tussen gemiddelde en beste prijs.", unit: "cents" },
      xa_min_pairs: { label: "Min aantal uitvoerbare paren", help: "Minimale liquiditeit in beide orderboeken.", unit: "int" },
      xa_max_price_age_sec: { label: "Max ouderdom prijsdata", help: "Oudere orderboeken = afwijzen.", unit: "sec" },
      xa_max_deadline_diff_hours: { label: "Max verschil in einddatum", help: "Tussen de twee platforms.", unit: "hours" },
      xa_match_min_confidence: { label: "Min zekerheid koppeling (AI)", help: "Standaard 90%.", unit: "pct" },
    },
  },
  {
    title: "Risicobeheer cross-platform",
    fields: {
      xa_max_group_usd: { label: "Max investering per arbitragegroep", help: "", unit: "usd" },
      xa_max_open_groups: { label: "Max open groepen", help: "", unit: "int" },
      xa_max_total_usd: { label: "Max totaal kapitaal in open groepen", help: "", unit: "usd" },
      xa_max_platform_usd: { label: "Max blootstelling per platform", help: "", unit: "usd" },
      xa_daily_loss_limit_usd: { label: "Max dagverlies", help: "", unit: "usd" },
      xa_sim_delay_ms: { label: "Gesimuleerde vertraging tussen kant A en B", help: "Daarna wordt kant B tegen een vers orderboek gekocht.", unit: "ms" },
      xa_max_days: { label: "Markten die binnen X dagen sluiten", help: "", unit: "days" },
      xa_pm_window: { label: "Polymarket-markten per ronde", help: "Top 100 op volume + een roulerend venster; zo komen na een paar rondes alle markten langs.", unit: "int" },
      xa_screens_per_run: { label: "Snelle AI-checks per ronde (Haiku)", help: "Goedkope voorcontrole (± $0,0006 per check). Alleen wat hier slaagt gaat naar de dure controle.", unit: "int" },
      xa_ai_checks_per_run: { label: "Contractcontroles per ronde (Sonnet)", help: "Volledige vergelijking van de regels (± $0,01 per controle).", unit: "int" },
      xa_ai_daily_usd: { label: "Max AI-kosten per dag voor koppelcontroles", help: "Valt binnen het totale AI-budget. Is het op, dan blijft de wachtrij bewaard en gaat de voorselectie (zonder AI) gewoon door.", unit: "usd" },
    },
  },
  {
    title: "Algemeen",
    note: "De oude nieuwsbot en de interne Polymarket-arbitrage staan uit; alleen cross-platform arbitrage draait.",
    fields: {
      kill_switch: { label: "Algemene noodstop", help: "Stopt ALLE nieuwe posities.", unit: "bool" },
      telegram_enabled: { label: "Telegram-meldingen", help: "Bij elke nep-arbitrage, afwikkeling en een dagoverzicht.", unit: "bool" },
      daily_ai_budget_usd: { label: "AI-budget per dag (totaal)", help: "Harde limiet voor alle AI-kosten samen.", unit: "usd" },
    },
  },
];

// weergave ↔ opslag (pct en cents tonen we ×100)
const toView = (u: Unit, v: unknown) => (u === "pct" || u === "cents" ? Number(v) * 100 : Number(v));
const fromView = (u: Unit, v: number) => (u === "pct" || u === "cents" ? v / 100 : v);
const suffix: Record<Unit, string> = { bool: "", pct: "%", usd: "$", cents: "¢", int: "", num: "", sec: "sec", ms: "ms", hours: "uur", days: "dagen" };

type Pair = { id: number; pm_question: string; kalshi_title: string; matching_confidence: number | null; matching_reason: string | null; relation: string | null; contract_validation: { lenient?: boolean } | null };

export default function SettingsPage() {
  const [pw, setPw] = useState("");
  const [remember, setRemember] = useState(true);
  const [loaded, setLoaded] = useState<Record<string, unknown> | null>(null);
  const [edit, setEdit] = useState<Record<string, unknown>>({});
  const [pending, setPending] = useState<Pair[]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function call(body: Record<string, unknown>, password = pw) {
    const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `fout ${r.status}`);
    return j;
  }
  async function load(password = pw) {
    setBusy(true); setMsg(null);
    try {
      const j = await call({ action: "get" }, password);
      setLoaded(j.settings); setEdit({}); setPending(j.pending ?? []);
      try { if (remember) sessionStorage.setItem("pmpw", password); } catch { /* geen opslag beschikbaar */ }
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
      try { sessionStorage.removeItem("pmpw"); } catch { /* */ }
    } finally { setBusy(false); }
  }
  useEffect(() => {
    try { const saved = sessionStorage.getItem("pmpw"); if (saved) { setPw(saved); load(saved); } } catch { /* */ }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const changed = useMemo(() => Object.keys(edit).filter((k) => loaded && edit[k] !== loaded[k]), [edit, loaded]);

  async function save() {
    setBusy(true); setMsg(null);
    try {
      const patch: Record<string, unknown> = {};
      for (const k of changed) patch[k] = edit[k];
      const j = await call({ action: "update", patch });
      setMsg({ ok: true, text: `${j.changed} instelling(en) opgeslagen. Ze gelden vanaf de volgende ronde.` });
      await load();
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  }
  async function decide(id: number, status: "approved" | "rejected") {
    setBusy(true);
    try { await call({ action: "match", id, status }); setPending((p) => p.filter((x) => x.id !== id)); setMsg({ ok: true, text: status === "approved" ? "Koppeling goedgekeurd." : "Koppeling afgekeurd." }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  }

  if (!loaded) {
    return (
      <div className="settings">
        <div><a href="/" className="tag">← terug naar dashboard</a></div>
        <section className="panel">
          <div className="panel-head"><span>Instellingen</span><span className="hint">beveiligd met wachtwoord</span></div>
          <form className="panel-body" style={{ display: "grid", gap: 10, maxWidth: 380 }} onSubmit={(e) => { e.preventDefault(); load(); }}>
            <input type="password" placeholder="Wachtwoord" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
            <label className="toggle"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> onthouden tot ik dit tabblad sluit</label>
            <button className="btn" disabled={busy || !pw}>{busy ? "bezig…" : "Openen"}</button>
            {msg ? <div className={`msg ${msg.ok ? "pos" : "neg"}`}>{msg.text}</div> : null}
          </form>
        </section>
      </div>
    );
  }

  const value = (k: string) => (k in edit ? edit[k] : loaded[k]);
  return (
    <div className="settings">
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <a href="/" className="tag">← terug naar dashboard</a>
        <span className="tag paper">PAPER · live handelen is niet ingebouwd</span>
        <span style={{ flex: 1 }} />
        <button className="btn" disabled={busy || !changed.length} onClick={save}>{changed.length ? `${changed.length} wijziging(en) opslaan` : "geen wijzigingen"}</button>
      </div>
      {msg ? <div className={`msg ${msg.ok ? "pos" : "neg"}`}>{msg.text}</div> : null}

      {pending.length ? (
        <section className="panel">
          <div className="panel-head"><span>Koppelingen om te beoordelen</span><span className="hint">alleen jij kunt een koppeling "goedkeuren"</span></div>
          <div className="panel-note">De AI heeft de contractvoorwaarden vergeleken. Lees beide markten na op Polymarket en Kalshi voordat je goedkeurt.</div>
          {pending.map((p) => (
            <div className="row" key={p.id} style={{ gridTemplateColumns: "1fr 200px" }}>
              <div>
                <div>{p.pm_question}</div>
                <div className="help">Kalshi: {p.kalshi_title} · relatie: {p.relation === "same" ? "zelfde uitkomst" : "tegengestelde uitkomst"} · zekerheid {Math.round(Number(p.matching_confidence ?? 0) * 100)}%</div>
                {p.contract_validation?.lenient ? <div className="help neg">⚠ uitzonderingsregels verschillen</div> : null}
                <div className="help">{p.matching_reason}</div>
              </div>
              <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                <button className="btn" disabled={busy} onClick={() => decide(p.id, "approved")}>Goedkeuren</button>
                <button className="btn red" disabled={busy} onClick={() => decide(p.id, "rejected")}>Afkeuren</button>
              </div>
            </div>
          ))}
        </section>
      ) : null}

      {GROUPS.map((g) => (
        <section className="panel" key={g.title}>
          <div className="panel-head"><span>{g.title}</span></div>
          {g.note ? <div className="panel-note">{g.note}</div> : null}
          {Object.entries(g.fields).map(([k, m]) => (
            <div className="row" key={k}>
              <div><div>{m.label}</div>{m.help ? <div className="help">{m.help}</div> : null}</div>
              <div>
                {m.unit === "bool" ? (
                  <label className="toggle"><input type="checkbox" checked={Boolean(value(k))} onChange={(e) => setEdit({ ...edit, [k]: e.target.checked })} /> {Boolean(value(k)) ? "aan" : "uit"}</label>
                ) : (
                  <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input type="number" step="any" className={changed.includes(k) ? "changed" : ""}
                      value={String(+toView(m.unit, value(k)).toFixed(4))}
                      onChange={(e) => setEdit({ ...edit, [k]: fromView(m.unit, Number(e.target.value)) })} />
                    <span className="muted small">{suffix[m.unit]}</span>
                  </div>
                )}
              </div>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
