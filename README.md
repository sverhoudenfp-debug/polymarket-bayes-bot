# Polymarket Bayes Bot

Een bot die Polymarket-markten volgt, nieuws leest en met de regel van Bayes uitrekent wat de kans **zou moeten zijn**. Is het verschil met de marktprijs groot genoeg, dan opent hij een trade. In fase 1 is dat alleen nep (paper trading).

```
posterior odds = prior odds × likelihood ratio
```

- **prior**: de huidige marktprijs
- **likelihood ratio**: hoeveel waarschijnlijker het nieuws is als de uitkomst Yes wordt dan als hij No wordt (AI schat P(nieuws | Yes) en P(nieuws | No))
- **posterior**: de nieuwe kans; het verschil met de prijs is de "edge"

## Onderdelen

| Onderdeel | Waar | Wat |
|---|---|---|
| Database | Supabase-project `tradingbot`, tabellen `pm_*` | markten, prijzen, nieuws, inschattingen, trades, logboek |
| Bot | Supabase Edge Function `pm-bot` (`supabase/functions/pm-bot`) | `?job=sync` elke 10 min, `?job=news` elke 5 min (pg_cron) |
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
| `ai_model` | `claude-haiku-5-5` | model voor de inschattingen |
| `max_ai_calls_per_day` | 400 | kostenplafond voor AI |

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
