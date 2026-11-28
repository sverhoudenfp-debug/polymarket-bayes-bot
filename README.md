# Polymarket Bayes Bot

Een bot die Polymarket-markten volgt, nieuws leest en met de regel van Bayes uitrekent wat de kans **zou moeten zijn**. Is het verschil met de marktprijs groot genoeg, dan opent hij een trade. In fase 1 is dat alleen nep (paper trading).

```
posterior odds = prior odds × likelihood ratio
```

- **prior**: de huidige marktprijs
- **likelihood ratio**: hoeveel waarschijnlijker het nieuws is als de uitkomst Yes wordt dan als hij No wordt (AI schat P(nieuws | Yes) en P(nieuws | No))
- **posterior**: de nieuwe kans; het verschil met de prijs is de "edge"

## Hoe hij slimmer wordt

1. **Meer bronnen**: Google News, Bing News en Hacker News (Reddit blokkeert serververkeer), met 2-3 zoektermen per markt die de AI eenmalig bedenkt. Bij crypto-markten krijgt hij ook de actuele koers van Coinbase mee.
2. **Twee stappen**: een snelle check (Haiku) van elk bericht. Kansrijke berichten gaan door naar een diepe analyse (Sonnet) met het hele artikel en de andere recente koppen erbij. Zonder diepe analyse handelt hij alleen bij een heel sterk signaal (1,5× de drempel).
3. **Leren (elk uur)**: hij vergelijkt elke inschatting met de marktprijs 6 uur later en met de uiteindelijke afloop. Per categorie (sport, crypto, politiek, ...) leert hij een factor `k`: hoeveel hij de AI moet geloven. Bij verlies in een categorie wordt de drempel strenger, en bij veel verlies gaat de categorie uit.
4. **Lessen (dagelijks)**: Sonnet bekijkt de grootste missers en goede calls en schrijft korte lessen op. Die gaan mee in elke volgende inschatting.

## Budget

Elke AI-aanroep wordt met de echte tokenkosten bijgehouden in `pm_ai_usage`. Bij `daily_ai_budget_usd` (standaard $2) stopt de bot voor die dag. Maximaal `deep_budget_share` (60%) daarvan gaat naar diepe analyses.

## Onderdelen

| Onderdeel | Waar | Wat |
|---|---|---|
| Database | Supabase-project `tradingbot`, tabellen `pm_*` | markten, prijzen, nieuws, inschattingen, trades, logboek |
| Bot | Supabase Edge Function `pm-bot` (`supabase/functions/pm-bot`) | `?job=sync` en `?job=news` elke 5 min, `?job=learn` elk uur (pg_cron) |
| Dashboard | Next.js (deze repo) op Vercel | leest alles alleen-lezen uit Supabase |

## Instellingen

Alles staat in de tabel `pm_settings` (één rij), aan te passen in de Supabase Table Editor:

| Instelling | Standaard | Betekenis |
|---|---|---|
| `mode` | `paper` | `paper` = nep. `live` is nog niet ingebouwd (fase 3) |
| `kill_switch` | `false` | noodstop: er worden geen nieuwe trades geopend |
| `bankroll_usd` | 1000 | nep-startkapitaal |
| `max_stake_usd` | 25 | maximale inzet per trade |
| `max_open_trades` | 10 | maximaal aantal open trades tegelijk |
| `daily_loss_limit_usd` | 100 | stop met openen na zoveel verlies op één dag |
| `min_edge` | 0.08 | minimaal 8 procentpunt verschil (na de spread) |
| `kelly_fraction` | 0.25 | kwart-Kelly voor de inzetgrootte |
| `min_liquidity` / `max_liquidity` | 2.000 / 250.000 | alleen kleine/middelgrote markten |
| `max_days_to_end` | 45 | alleen markten die binnen 45 dagen sluiten |
| `markets_to_watch` | 25 | aantal markten dat gevolgd wordt |
| `news_max_age_hours` | 6 | ouder nieuws wordt genegeerd |
| `ai_model` | `claude-haiku-5-5` | model voor de snelle check |
| `deep_model` | `claude-sonnet-5-5` | model voor de diepe analyse en de lessen |
| `daily_ai_budget_usd` | 2.0 | harde AI-limiet per dag in dollars |
| `deep_budget_share` | 0.6 | maximaal deel van het budget voor diepe analyses |
| `deep_threshold` | 0.6 | diepe analyse vanaf 60% van de drempel |
| `learning_enabled` | true | leren aan of uit |
| `max_ai_calls_per_day` | 400 | (niet meer gebruikt, vervangen door het dollarbudget) |

## Hoe een trade sluit

- **doel bereikt**: de prijs heeft onze berekende kans gehaald
- **stop-loss**: de prijs is evenveel gedaald als we omhoog verwachtten
- **tijdslimiet**: na 48 uur
- **markt beslist**: uitbetaling 1 of 0

## Geheimen

- `ANTHROPIC_API_KEY`: Edge Function secret in Supabase
- Dashboard-env op Vercel: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` (openbare, alleen-lezen sleutel)

## Fases

1. **Paper trading**: nu
2. **Afrekenen**: na een paar weken kijken of de bot beter scoort dan de markt
3. **Live**: pas daarna, met kleine bedragen, harde limieten en de noodstop

## Sneller leren en live meekijken

- **Terugblik** (`?job=backfill`, elke 10 min): voor elke nieuwe markt haalt de bot het nieuws van de afgelopen 3 dagen op plus de echte prijsgeschiedenis (Polymarket CLOB). Per bericht rekent hij na wat hij toen voorspeld zou hebben en wat de prijs 1 en 6 uur later echt deed. Zo heeft hij binnen een uur honderden leervoorbeelden.
- **Leren** draait elk kwartier, gebruikt ook de prijs na 1 uur als (lichter wegend) signaal, en heeft per categorie al genoeg aan 6 voorbeelden (bij weinig data getrokken richting het algemene beeld).
- **Agent-paneel** op het dashboard: `pm_status` (wat hij nu doet) en `pm_activity` (logboek van elke stap), ververst elke 3 seconden.

## Nieuw (v10)

- **Teamnamen**: ook markten met uitkomsten zoals "Ajax / PSV" worden gevolgd (eerste uitkomst = intern YES).
- **Rekenfouten (arbitrage)**: elke sync controleert gekoppelde markten. Kloppen de kansen samen niet (`sum`) of is een strengere drempel duurder dan een ruimere (`ladder`), dan opent hij nep-posities die gegarandeerd winst geven bij de uitslag. Instellingen: `arb_enabled`, `arb_margin` (3%), `arb_stake_usd` ($20), `arb_max_open` (5).
- **Koerssprongen**: beweegt een prijs ≥ `jump_threshold` (5 punten) tussen twee metingen, dan zoekt de snelle ronde direct naar de oorzaak.
- **Snelle ronde** (`?job=fast`, elke 2 min): verse prijzen + nieuws voor markten die binnen `fast_hours` (24u) sluiten of net sprongen.
- **Telegram** (`?job=daily`, 14:07 UTC): melding bij elke trade en rekenfout, plus dagoverzicht. Zet secret `TELEGRAM_BOT_TOKEN` en stuur je bot één bericht; de chat wordt automatisch gevonden.

## Cross-platform arbitrage (Polymarket ↔ Kalshi) — v13

Aparte edge function **`pm-xarb`** (staat los van `pm-bot`, kan de nieuwsbot niet vertragen).
De broncode staat in `supabase/functions/pm-xarb/`. Uitgerold wordt een klein startbestand dat de code
op een **vaste commit** uit deze (openbare) repo laadt:
`import "https://raw.githubusercontent.com/sverhoudenfp-debug/polymarket-bayes-bot/<commit>/supabase/functions/pm-xarb/index.ts"`.
Nieuwe versie uitrollen = pushen en de commit-hash in dat startbestand aanpassen.

| Job | Schema | Wat |
|---|---|---|
| `xsync` | elke 10 min (`3-59/10`) | Kalshi-markten (4 pagina's per ronde, hervatbaar), kosten per series, kandidaten zoeken (zoekindex in Postgres), AI-contractcontrole |
| `xscan` | elke 2 min | verse orderboeken van gekoppelde markten, kansen berekenen, beslissen, nep-uitvoering |
| `xsettle` | elk kwartier (`11-59/15`) | afwikkelen na de uitslag, verlopen kansen/koppelingen, opruimen |
| `settings` | POST | instellingen + koppelingen goedkeuren vanaf `/instellingen` (wachtwoord = secret `DASHBOARD_PASSWORD`) |

Belangrijkste regels (allemaal instelbaar, `xa_*` in `pm_settings`): max gecombineerde prijs $0,97, min netto ROI 1,5%,
min $0,02 per paar, gelijke aantallen aan beide kanten, echte kosten (Polymarket `feeSchedule` uit de Gamma-API,
Kalshi `fee_type`/`fee_multiplier` per series), onbekende kosten = geen trade, volledige orderboekdiepte, veiligheidsmarge,
max slippage, max ouderdom prijzen, max verschil in einddatum, aparte noodstop. Koppelingen: tekst + database-zoekindex →
AI legt contracten naast elkaar → alleen jij kunt "goedkeuren". Tests: `npx tsx tests/xmath.test.ts`.
