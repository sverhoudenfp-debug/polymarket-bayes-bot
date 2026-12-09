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
    title: "Strategie 6 — 15 min: Up/Down Polymarket US ↔ Kalshi (alleen paper)",
    note: "Zelfde werkwijze als strategie 4, maar met Polymarket US. Beide platforms gebruiken exact dezelfde prijsbron (CF Benchmarks, gemiddelde van 60 seconden), dus de uitslag is altijd gelijk.",
    fields: {
      xu15_enabled: { label: "Strategie aan", help: "Elke 15 minuten, 4 munten (BTC, ETH, SOL, XRP).", unit: "bool" },
      xu15_kill_switch: { label: "Noodstop PM US 15 min", help: "Aan = geen nieuwe aankopen (uitslagen worden wel vastgelegd).", unit: "bool" },
      xu15_bankroll: { label: "Testsaldo (start)", help: "Startbedrag van het nep-geld voor deze strategie.", unit: "usd" },
      xu15_max_combined: { label: "Paar maximaal (vóór kosten)", help: "Polymarket US-prijs + Kalshi-prijs samen. Standaard 97¢.", unit: "cents" },
      xu15_min_net_per_pair: { label: "Minimale winst per paar (na kosten)", help: "Na kosten van beide platforms en de veiligheidsmarge. Standaard 0,5¢.", unit: "cents" },
      xu15_safety_margin: { label: "Veiligheidsmarge per paar", help: "Extra buffer bovenop de kosten. Standaard 0,5¢.", unit: "cents" },
      xu15_stake_compound: { label: "Inzet groeit mee met het saldo", help: "Aan = max inzet per munt per ronde is een percentage van het huidige saldo (hieronder). Uit = de vaste bedragen.", unit: "bool" },
      xu15_stake_pct: { label: "Max inzet per munt per ronde (% van saldo)", help: "Alleen als meegroeien aan staat. Standaard 20% (bij $300 saldo → $60).", unit: "pct" },
      xu15_big_stake_pct: { label: "Max inzet bij een grote kans (% van saldo)", help: "Alleen als meegroeien aan staat. Standaard 40%.", unit: "pct" },
      xu15_max_usd_per_round: { label: "Vaste max inzet per munt per ronde", help: "Alleen als meegroeien UIT staat. Totaal van beide kanten incl. kosten. Standaard $20.", unit: "usd" },
      xu15_big_net_per_pair: { label: "Grote kans vanaf (winst per paar)", help: "Levert een paar na alle kosten minstens zoveel op, dan mag de inzet hoger. Standaard 5¢.", unit: "cents" },
      xu15_big_max_usd_per_round: { label: "Vaste max inzet bij een grote kans", help: "Alleen als meegroeien UIT staat. Geldt alleen als de winst per paar boven de grens blijft. Standaard $40.", unit: "usd" },
      xu15_pm_theta: { label: "Kostenfactor Polymarket US (Θ, vol tarief)", help: "Kosten = Θ × aantal × prijs × (1 − prijs). Standaard 0,0695 (tarief voor bots via de API). Geldt ook voor 'alle markten'.", unit: "num" },
      xu15_pm_rebate: { label: "Korting Polymarket US", help: "Tijdelijke korting voor bots op de kosten: 70% t/m 31-12-2026. Daarna rekent de bot automatisch weer het volle tarief. Zet op 0% om zonder korting te rekenen.", unit: "pct" },
      xu15_min_roi: { label: "Minimaal rendement per trade", help: "Winst na kosten ÷ inzet. Standaard 0,5%.", unit: "pct" },
      xu15_stop_before_end_sec: { label: "Niet meer kopen in de laatste", help: "Seconden voor het einde. Standaard 120 s.", unit: "sec" },
    },
  },
  {
    title: "Strategie 11 (test) — 15 min: Up/Down OmenX ↔ Kalshi (alleen paper)",
    note: "Exact de regels van strategie 6, met een eigen testsaldo. Let op: andere prijsbron (OmenX = Chainlink, Kalshi = CF Benchmarks).",
    fields: {
      xo_enabled: { label: "Test aan", help: "BTC, ETH en SOL — rondes van 15 minuten (Kalshi heeft geen 5 min).", unit: "bool" },
      xo_kill_switch: { label: "Noodstop OmenX ↔ Kalshi", help: "Aan = geen nieuwe aankopen (uitslagen worden wel vastgelegd).", unit: "bool" },
      xo_bankroll: { label: "Testsaldo (start)", help: "Standaard $100.", unit: "usd" },
    },
  },
  {
    title: "Strategie 10 (test) — 15 en 5 min: Up/Down Polymarket ↔ predict.fun (alleen paper)",
    note: "De regels van strategie 6, met een eigen testsaldo, plus één extra regel: alleen kopen met genoeg buffer tussen de startprijzen in het voordeel van de combinatie (andere prijsbron).",
    fields: {
      xp_enabled: { label: "Test aan", help: "BTC, ETH, SOL, XRP en BNB — rondes van 15 én 5 minuten (alleen munten die op beide platforms bestaan).", unit: "bool" },
      xp_kill_switch: { label: "Noodstop Polymarket ↔ predict.fun", help: "Aan = geen nieuwe aankopen (uitslagen worden wel vastgelegd).", unit: "bool" },
      xp_bankroll: { label: "Testsaldo (start)", help: "Standaard $100.", unit: "usd" },
      xp_min_buffer_pct: { label: "Minimale buffer tussen de startprijzen", help: "De bot koopt een combinatie alleen als de startprijzen van Polymarket en predict.fun minstens zoveel in het voordeel van die combinatie uit elkaar liggen. Liggen ze dichter bij elkaar, dan slaat hij de ronde over. Standaard 0,02% (± $9,50 bij BTC, $0,30 bij ETH, $0,09 bij BNB).", unit: "pct" },
      xp_5m_entry_after_sec: { label: "5 min: pas kopen na", help: "Seconden na de start. Standaard 10 s.", unit: "sec" },
      xp_5m_stop_before_end_sec: { label: "5 min: niet meer kopen in de laatste", help: "Seconden voor het einde. Standaard 60 s.", unit: "sec" },
    },
  },
  {
    title: "Strategie 9 (test) — 15 en 5 min: Up/Down Polymarket ↔ Limitless (alleen paper)",
    note: "Gebruikt exact de regels van strategie 6 (koopgrens, winst, marge, inzet) met een eigen testsaldo. Hieronder alleen wat bij deze test hoort.",
    fields: {
      xl_enabled: { label: "Test aan", help: "BTC en ETH, rondes van 15 én 5 minuten.", unit: "bool" },
      xl_kill_switch: { label: "Noodstop Polymarket ↔ Limitless", help: "Aan = geen nieuwe aankopen (uitslagen worden wel vastgelegd).", unit: "bool" },
      xl_bankroll: { label: "Testsaldo (start)", help: "Standaard $100.", unit: "usd" },
      xl_ll_fee_rate: { label: "Kostentarief Limitless", help: "Takerkosten: tarief × aantal × p × (1 − p). Standaard 5%.", unit: "pct" },
      xl_5m_entry_after_sec: { label: "5 min: pas kopen na", help: "Seconden na de start. Standaard 10 s.", unit: "sec" },
      xl_5m_stop_before_end_sec: { label: "5 min: niet meer kopen in de laatste", help: "Seconden voor het einde. Standaard 60 s.", unit: "sec" },
    },
  },
  {
    title: "Strategie 8 — 15 en 5 min: Up/Down Polymarket US ↔ Gemini (alleen paper)",
    note: "Zelfde aanpak als strategie 6, maar Gemini gebruikt een andere prijsbron (Lukka) dan Polymarket US (CF Benchmarks). Daarom koopt de bot alleen als de startprijzen dicht genoeg bij elkaar liggen. Eigen testsaldo.",
    fields: {
      xg15_enabled: { label: "Strategie aan", help: "Rondes van 15 én 5 minuten, 4 munten (BTC, ETH, SOL, XRP). Eén gezamenlijk testsaldo.", unit: "bool" },
      xg15_kill_switch: { label: "Noodstop PM US ↔ Gemini", help: "Aan = geen nieuwe aankopen (uitslagen worden wel vastgelegd).", unit: "bool" },
      xg15_bankroll: { label: "Testsaldo (start)", help: "Startbedrag van het nep-geld voor deze strategie. Standaard $100.", unit: "usd" },
      xg15_max_combined: { label: "Paar maximaal (vóór kosten)", help: "Polymarket US-prijs + Gemini-prijs samen. Standaard 97¢.", unit: "cents" },
      xg15_min_net_per_pair: { label: "Minimale winst per paar (na kosten)", help: "Na kosten van beide platforms en de veiligheidsmarge. Standaard 0,5¢.", unit: "cents" },
      xg15_safety_margin: { label: "Veiligheidsmarge per paar", help: "Extra buffer bovenop de kosten. Standaard 0,5¢.", unit: "cents" },
      xg15_max_usd_per_round: { label: "Max inzet per munt per ronde", help: "Totaal van beide kanten incl. kosten. Standaard $20.", unit: "usd" },
      xg15_big_net_per_pair: { label: "Grote kans vanaf (winst per paar)", help: "Levert een paar na alle kosten minstens zoveel op, dan mag de inzet hoger. Standaard 5¢.", unit: "cents" },
      xg15_big_max_usd_per_round: { label: "Max inzet bij een grote kans", help: "Geldt alleen als de winst per paar boven de grens hierboven blijft. Standaard $40.", unit: "usd" },
      xg15_max_ref_gap_pct: { label: "Max verschil in startprijs", help: "Verschil tussen de CF-startprijs (Polymarket US) en de Lukka-startprijs (Gemini), in het nadeel van de combinatie. Standaard 0,02%.", unit: "pct" },
      xg15_min_roi: { label: "Minimaal rendement per trade", help: "Winst na kosten ÷ inzet. Standaard 0,5%.", unit: "pct" },
      xg15_stop_before_end_sec: { label: "15 min: niet meer kopen in de laatste", help: "Seconden voor het einde van een 15-minutenronde. Standaard 120 s.", unit: "sec" },
      xg15_5m_entry_after_sec: { label: "5 min: pas kopen na", help: "Seconden na de start van een 5-minutenronde. Standaard 10 s.", unit: "sec" },
      xg15_5m_stop_before_end_sec: { label: "5 min: niet meer kopen in de laatste", help: "Seconden voor het einde van een 5-minutenronde. Standaard 60 s.", unit: "sec" },
    },
  },
  {
    title: "Strategie 6 — Alle markten: Polymarket US ↔ Kalshi (geen sport · alleen paper)",
    note: "Crypto-prijsmarkten en temperatuurmarkten die binnen de gekozen tijd sluiten. Een koppeling telt alleen als bron, meetstation/meetmoment, afronding en voorwaarde exact gelijk zijn. Eigen testsaldo.",
    fields: {
      xus_enabled: { label: "Strategie aan", help: "Prijzen ±elke 2 s, nieuwe koppelingen elke ±4 minuten.", unit: "bool" },
      xus_kill_switch: { label: "Noodstop alle markten (PM US)", help: "Aan = geen nieuwe aankopen (afwikkelen gaat door).", unit: "bool" },
      xus_bankroll: { label: "Testsaldo (start)", help: "Startbedrag van het nep-geld voor dit deel. Standaard $100.", unit: "usd" },
      xus_max_hours: { label: "Alleen markten die sluiten binnen", help: "Standaard 48 uur.", unit: "hours" },
      xus_max_combined: { label: "Paar maximaal (vóór kosten)", help: "Polymarket US-prijs + Kalshi-prijs samen. Standaard 97¢.", unit: "cents" },
      xus_min_net_per_pair: { label: "Minimale winst per paar (na kosten)", help: "Na kosten van beide platforms en de veiligheidsmarge. Standaard 0,5¢.", unit: "cents" },
      xus_min_roi: { label: "Minimaal rendement per trade", help: "Winst na kosten ÷ inzet. Standaard 0,5%.", unit: "pct" },
      xus_safety_margin: { label: "Veiligheidsmarge per paar", help: "Extra buffer bovenop de kosten. Standaard 0,5¢.", unit: "cents" },
      xus_max_usd_per_group: { label: "Max inzet per trade", help: "Totaal van beide kanten incl. kosten. Standaard $20.", unit: "usd" },
      xus_max_open_groups: { label: "Max open trades tegelijk", help: "Geld staat vast tot de markt sluit. Standaard 8.", unit: "int" },
    },
  },
  {
    title: "Strategie 7 — Trap-arbitrage: JA op een lage drempel + NEE op een hoge drempel (alleen paper)",
    note: "Zelfde munt en zelfde afrekenmoment, alleen drempels die in strategie 6 zijn goedgekeurd. Er komt altijd minstens $1 per paar terug; eindigt de koers tussen de drempels, dan $2. Eigen testsaldo.",
    fields: {
      lad_enabled: { label: "Strategie aan", help: "Bekijkt de trap ±elke 2,5 s.", unit: "bool" },
      lad_kill_switch: { label: "Noodstop trap-arbitrage", help: "Aan = geen nieuwe aankopen (afwikkelen gaat door).", unit: "bool" },
      lad_bankroll: { label: "Testsaldo (start)", help: "Standaard $100.", unit: "usd" },
      lad_max_combined: { label: "Paar maximaal (vóór kosten)", help: "JA (laag) + NEE (hoog) samen. Standaard 97¢.", unit: "cents" },
      lad_min_net_per_pair: { label: "Minimale winst per paar (na kosten)", help: "Na kosten van beide kanten en de veiligheidsmarge. Standaard 0,5¢.", unit: "cents" },
      lad_min_roi: { label: "Minimaal rendement per trade", help: "Standaard 0,5%.", unit: "pct" },
      lad_safety_margin: { label: "Veiligheidsmarge per paar", help: "Standaard 0,5¢.", unit: "cents" },
      lad_max_usd_per_trade: { label: "Max inzet per trade", help: "Beide kanten samen incl. kosten. Standaard $20.", unit: "usd" },
      lad_max_open: { label: "Max open trades tegelijk", help: "Standaard 8.", unit: "int" },
      lad_max_hours: { label: "Alleen markten die afrekenen binnen", help: "Standaard 24 uur.", unit: "hours" },
    },
  },
  {
    title: "Strategie 12 (test) — Alle markten Polymarket ↔ Kalshi (geen crypto, geen sport · vervangt strategie 5 · alleen paper)",
    note: "Regels van strategie 6 op alle markten die binnen 48 uur sluiten (nieuws, weer, politiek …): paar ≤ 97¢, ≥ 1¢ winst per paar na kosten, twee prijscontroles, verse orderboeken, beide orders tegelijk, tweede poging ≤ $1,01 of terugverkopen, max 3 aankopen per markt. De AI controleert eerst of beide markten exact dezelfde vraag en regels hebben.",
    fields: {
      xa_enabled: { label: "Strategie aan", help: "Prijzen controleren en nieuwe paren zoeken.", unit: "bool" },
      xa_kill_switch: { label: "Noodstop strategie 12", help: "Aan = geen nieuwe nep-trades.", unit: "bool" },
      xa_bankroll: { label: "Testsaldo (start)", help: "Standaard $100.", unit: "usd" },
      xa_stake_pct: { label: "Inzet per markt", help: "Deel van het testsaldo per markt. Standaard 5%.", unit: "pct" },
      xa_big_stake_pct: { label: "Inzet bij een grote kans", help: "Bij ≥ 5¢ winst per paar. Standaard 10%.", unit: "pct" },
      xa_max_hours_to_close: { label: "Alleen markten die sluiten binnen", help: "Standaard 48 uur.", unit: "hours" },
      xa_allow_edge_case_diff: { label: "Ook paren met andere uitzonderingsregels", help: "Uit (standaard) = alleen paren waarbij de AI ook de regels bij uitstel/afgelasting gelijk vond.", unit: "bool" },
      xa_ai_daily_usd: { label: "AI-budget per dag (koppelcontrole)", help: "Standaard $0,15 per dag (± $4,50 per maand).", unit: "usd" },
    },
  },
  {
    title: "Strategie 13 (test) — Alle markten Polymarket ↔ predict.fun (geen crypto, aandelen of sport · alleen paper)",
    note: "Zelfde regels als strategie 12. Koppelen zonder AI: predict.fun vermeldt bij elke markt zelf de Polymarket-markt; de bot controleert daarnaast of de vraag en de einddatum overeenkomen.",
    fields: {
      xpa_enabled: { label: "Strategie aan", help: "Alle markten die binnen 48 uur sluiten.", unit: "bool" },
      xpa_kill_switch: { label: "Noodstop strategie 13", help: "Aan = geen nieuwe nep-trades (uitslagen worden wel vastgelegd).", unit: "bool" },
      xpa_bankroll: { label: "Testsaldo (start)", help: "Standaard $100.", unit: "usd" },
      xpa_stake_pct: { label: "Inzet per markt", help: "Deel van het testsaldo per markt. Standaard 5%.", unit: "pct" },
      xpa_big_stake_pct: { label: "Inzet bij een grote kans", help: "Bij ≥ 5¢ winst per paar. Standaard 10%.", unit: "pct" },
    },
  },
  {
    title: "Strategie 15 (test) — Bijna zeker: alleen Polymarket, markten die binnen 1 uur aflopen (geen sport · alleen paper)",
    note: "Koopt de kant van 96–98¢. Crypto up/down pas in het laatste stukje (5 min: 60 s · 15 min: 2 min · langer: 5 min). 1 keer per markt.",
    fields: {
      hp_enabled: { label: "Strategie aan", help: "Elke seconde alle markten van het komende uur.", unit: "bool" },
      hp_kill_switch: { label: "Noodstop strategie 15", help: "Aan = geen nieuwe nep-trades (uitslagen en noodrem werken wel).", unit: "bool" },
      hp_bankroll: { label: "Testsaldo (start)", help: "Standaard $200.", unit: "usd" },
      hp_stake_pct: { label: "Inzet per trade", help: "Deel van het actuele testsaldo. Standaard 10%.", unit: "pct" },
      hp_min_price: { label: "Laagste koopprijs", help: "Standaard 96¢.", unit: "cents" },
      hp_max_price: { label: "Hoogste koopprijs", help: "Standaard 98¢.", unit: "cents" },
      hp_stop_price: { label: "Noodrem onder", help: "Verkopen als het bod hieronder zakt. 0 = geen noodrem (standaard).", unit: "cents" },
    },
  },
  {
    title: "Strategie 14 (test) — Alle markten Kalshi ↔ predict.fun (geen crypto, aandelen of sport · alleen paper)",
    note: "Zelfde regels als strategie 12 en 13. Koppelen via een gecontroleerde keten: predict.fun → Polymarket (door predict.fun zelf vermeld) → Kalshi (door de AI van strategie 12 goedgekeurd).",
    fields: {
      xka_enabled: { label: "Strategie aan", help: "Alle markten die binnen 48 uur sluiten.", unit: "bool" },
      xka_kill_switch: { label: "Noodstop strategie 14", help: "Aan = geen nieuwe nep-trades (uitslagen worden wel vastgelegd).", unit: "bool" },
      xka_bankroll: { label: "Testsaldo (start)", help: "Standaard $100.", unit: "usd" },
      xka_stake_pct: { label: "Inzet per markt", help: "Deel van het testsaldo per markt. Standaard 5%.", unit: "pct" },
      xka_big_stake_pct: { label: "Inzet bij een grote kans", help: "Bij ≥ 5¢ winst per paar. Standaard 10%.", unit: "pct" },
    },
  },
  {
    title: "Strategie 4 — Kruis 15 min: Up/Down Polymarket ↔ Kalshi (alleen paper)",
    note: "Koopt UP op Polymarket + NO op Kalshi (of DOWN + YES) voor dezelfde munt en dezelfde 15 minuten. Alleen als het paar onder de grens blijft én er na alle kosten van beide platforms winst overblijft. Vlak voor het kopen worden beide orderboeken opnieuw opgehaald.",
    fields: {
      xc15_enabled: { label: "Strategie aan", help: "Elke 15 minuten, 7 munten (BTC, ETH, SOL, XRP, DOGE, HYPE, BNB).", unit: "bool" },
      xc15_kill_switch: { label: "Noodstop kruis 15 min", help: "Aan = geen nieuwe aankopen (uitslagen worden wel vastgelegd).", unit: "bool" },
      xc15_bankroll: { label: "Testsaldo (start)", help: "Startbedrag van het nep-geld voor deze strategie.", unit: "usd" },
      xc15_max_combined: { label: "Paar maximaal (vóór kosten)", help: "Polymarket-prijs + Kalshi-prijs samen. Standaard 97¢.", unit: "cents" },
      xc15_min_net_per_pair: { label: "Minimale winst per paar (na kosten)", help: "Na kosten van beide platforms en de veiligheidsmarge. Standaard 1¢.", unit: "cents" },
      xc15_safety_margin: { label: "Veiligheidsmarge per paar", help: "Extra buffer bovenop de kosten. Standaard 0,5¢.", unit: "cents" },
      xc15_max_usd_per_round: { label: "Max inzet per munt per ronde", help: "Totaal van beide kanten incl. kosten. Standaard $30.", unit: "usd" },
      xc15_max_ref_gap_pct: { label: "Max verschil in startprijs", help: "Verschil tussen de startprijs van Polymarket en de doelprijs van Kalshi (in het nadeel). Standaard 0,03%.", unit: "pct" },
      xc15_stop_before_end_sec: { label: "Niet meer kopen in de laatste", help: "Seconden voor het einde. Standaard 60 s (dan meten beide platforms de eindprijs).", unit: "sec" },
    },
  },
  {
    title: "Algemeen",
    fields: {
      kill_switch: { label: "Algemene noodstop", help: "Aan = de bot opent nergens meer nieuwe posities.", unit: "bool" },
      telegram_enabled: { label: "Telegram-meldingen", help: "Berichten naar je Telegram-bot.", unit: "bool" },
    },
  },
];
// Alleen strategie 6 · 15 min is actief; de andere strategieën zijn gepauzeerd en staan hier niet meer.
const ACTIVE = GROUPS.filter((g) => g.title.startsWith("Strategie 6 — 15 min") || g.title.startsWith("Strategie 9") || g.title.startsWith("Strategie 10") || g.title.startsWith("Strategie 11") || g.title.startsWith("Strategie 12") || g.title.startsWith("Strategie 13") || g.title.startsWith("Strategie 14") || g.title.startsWith("Strategie 15") || g.title === "Algemeen");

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

      {false && pending.length ? (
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

      {ACTIVE.map((g) => (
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
