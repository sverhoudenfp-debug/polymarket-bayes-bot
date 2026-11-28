# Polymarket Bayes Bot: volledige projectbeschrijving

> Overdrachtsdocument voor een AI-assistent of ontwikkelaar die aan dit project gaat werken.
> Stand van zaken: 28 november 2026 (edge function v12, migraties 001–007).
> Eigenaar: Silvijn (Nederlandstalig, woont in de VS, heeft een Polymarket-account). Communiceer met hem in eenvoudig Nederlands.

---

## 1. Wat het project is

Een autonome bot die **nieuws omzet in kansen** voor voorspellingsmarkten op Polymarket. De werkwijze:

1. Hij volgt een set Polymarket-markten met hun live kansen.
2. Hij zoekt doorlopend nieuws per markt.
3. Een AI schat per nieuwsbericht hoe sterk het bewijs is.
4. Met de regel van Bayes rekent hij een nieuwe kans uit.
5. Wijkt die kans genoeg af van de marktprijs, dan opent hij een trade.
6. Hij leert van zijn eigen resultaten en stelt zichzelf bij.

Het idee komt uit een X-artikel over "Bayesian updating voor prediction markets".

**Huidige status: PAPER TRADING (nep-geld).**
- Er is géén koppeling met een Polymarket-wallet en er wordt geen echt geld gebruikt.
- Echt handelen is fase 3 en nog niet gebouwd. `mode = 'live'` blokkeert trades met de melding "live handelen is nog niet ingebouwd".
- Openstaande vraag vóór live gaan: gebruikt de eigenaar de **Amerikaanse** (CFTC-gereguleerde) Polymarket of de **internationale** versie? Dat bepaalt welke API en welke wallet-koppeling nodig zijn.

Daarnaast zijn er twee functies die los staan van het nieuws:
- **Arbitrage**: rekenfouten tussen gekoppelde markten vinden.
- **Telegram-meldingen**: een bericht bij trades plus een dagelijks overzicht.

---

## 2. Architectuur in één oogopslag

```
                ┌───────────── Supabase (project "tradingbot", id uunjggxjbrtmcfpxcxui) ─────────────┐
 pg_cron ──►    │  Edge Function "pm-bot" (Deno/TypeScript)  ──►  Postgres-tabellen pm_*             │
 (net.http_post │     ?job=sync | news | learn | backfill | fast | daily                             │
  + x-cron-token)│                                                                                   │
                └──────────────┬───────────────────────────────────────────┬─────────────────────────┘
                               │ externe API's                              │ alleen-lezen (anon key, RLS)
          Polymarket Gamma + CLOB, Google News RSS, Bing News RSS,          ▼
          Hacker News (Algolia), Coinbase, Anthropic API, Telegram     Next.js-dashboard op Vercel
                                                                       (GitHub-repo → auto-deploy)
```

- **Code**: GitHub `sverhoudenfp-debug/polymarket-bayes-bot`, branch `main`.
- **Dashboard**: Vercel-project `polymarket-bayes-bot`. Elke push naar `main` wordt automatisch uitgerold naar productie.
- **Database + bot**: Supabase-project "tradingbot" (`uunjggxjbrtmcfpxcxui`). Dit project wordt gedeeld met een ander project van de eigenaar. Daarom krijgen **alle tabellen en objecten van deze bot het voorvoegsel `pm_`**. Raak niets aan zonder dat voorvoegsel.
- **Gratis Supabase-tier**: de database kan in slaap vallen als er niets gebeurt. Door de cron-jobs gebeurt dat in de praktijk niet.

### Mappen en bestanden

```
app/                     Next.js App Router (dashboard)
  page.tsx               hoofdpagina (server component, haalt alles op via REST)
  AgentPanel.tsx         live paneel met robot "BYTE" + activiteitenfeed (client, pollt elke 3 s)
  Robot.tsx              pixel-art SVG-robot met stemmingen
  AutoRefresh.tsx        ververst de pagina elke 30 s
  globals.css            donker "trading terminal"-thema, CRT-effect, ticker
  layout.tsx             lettertypen via @fontsource-variable (Inter, JetBrains Mono)
lib/db.ts                REST-helper q() + TypeScript-types
supabase/migrations/     001–007 SQL-migraties (allemaal al toegepast)
supabase/functions/pm-bot/
  index.ts               router + jobs sync/news/fast/daily + trade-logica
  polymarket.ts          Gamma-API, normaliseren van markten
  sources.ts             nieuwsbronnen + artikeltekst + crypto-koersen
  prompts.ts             AI-systeemprompt + vraag + validatie van het AI-antwoord
  ai.ts                  Anthropic-aanroep, kostenregistratie, dagbudget
  bayes.ts               Bayes-update in odds-vorm, Kelly
  learn.ts               zelflerend systeem (kalibratie + lessen)
  backfill.ts            terugblik op historisch nieuws vs. echte prijsgeschiedenis
  arb.ts                 arbitrage (rekenfouten tussen markten)
  notify.ts              Telegram
  agent.ts               live status + activiteitenlog voor het dashboard
README.md                korte uitleg + instellingen
```

---

## 3. De wiskunde

**Bayes in odds-vorm** (`bayes.ts`):
```
prior        = huidige marktprijs van uitkomst 1 ("YES")
LR (ruw)     = p(bewijs | YES) / p(bewijs | NO)        ← schat de AI
LR (gedempt) = exp(k · ln LR)                            ← k is geleerd per categorie
posterior    = fromOdds( toOdds(prior) · LR_gedempt )
edge         = posterior − prior
```
- LR wordt begrensd op [0.05, 20] en kansen op [0.01, 0.99].
- Is de AI van mening dat het bericht niet relevant is, dan is LR = 1.

**Inzet**: kwart-Kelly.
- `stake = min(max_stake_usd, kelly_fraction · (p − prijs)/(1 − prijs) · bankroll)`.
- De bankroll is `bankroll_usd` plus het totale gerealiseerde resultaat.
- Inzet onder $1 → geen trade.

**Uitstap van nieuws-trades** (gecontroleerd elke sync en in de snelle ronde):
- **Doel**: de verkoopprijs ≥ onze geschatte kans (`target_price`).
- **Stop-loss**: symmetrisch. `stop = entry − (target − entry)`.
- **Tijdslimiet**: 48 uur.
- **Uitslag**: de markt is beslist, dan uitbetaling 1 of 0.

Arbitrage-trades sluiten **alleen** bij de uitslag.

---

## 4. De jobs (pg_cron → edge function)

Elke cron-job doet een `net.http_post` naar `https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-bot?job=…`.
- Header: `x-cron-token`. De waarde staat in `pm_private` onder `key='cron_token'` en de functie controleert hem.
- De functie draait met `verify_jwt=false`. De beveiliging zit dus in dat token.

| Cron-naam | Schema (UTC) | Job | Wat |
|---|---|---|---|
| pm-bot-sync | `*/5 * * * *` | sync | markten + prijzen, koerssprongen, trades sluiten, arbitrage |
| pm-bot-news | `2-59/5 * * * *` | news | nieuws ophalen, AI-screening, diepe analyse, trades openen |
| pm-bot-backfill | `4-59/5 * * * *` | backfill | terugblik op nieuwe markten (historische leervoorbeelden) |
| pm-bot-learn | `*/15 * * * *` | learn | uitslagen, kalibratie, lessen, opruimen |
| pm-bot-fast | `1-59/2 * * * *` | fast | snelle ronde voor bijna-sluitende of net gesprongen markten |
| pm-bot-daily | `7 14 * * *` | daily | Telegram-dagoverzicht (9:07 New Yorkse tijd) |

Er is ook een dagelijkse opruim-functie `pm_cleanup()` die oude prijzen en het nieuws ruimt.

**Tijdslimiet**:
- Supabase stopt een functie na ongeveer 150 seconden.
- De nieuwsjob gebruikt `DEADLINE_MS = 115000`. Hij stopt met nieuws ophalen bij minder dan 70 s over, met screenen bij minder dan 45 s, en met diepe analyse bij minder dan 30 s.
- De terugblik stopt na 90 s.
- Wat niet af is, gaat mee naar de volgende ronde.

Elke job schrijft één regel naar `pm_runs` (ok/fout + samenvatting). Daarnaast schrijft hij live status naar `pm_status` en losse gebeurtenissen naar `pm_activity`.

### 4.1 sync
1. Haalt van de Gamma-API `/markets?active=true&closed=false&limit=500&order=volume24hr…` op, met filters op liquiditeit en einddatum: tussen nu + 2 uur en nu + `max_days_to_end` dagen.
2. Houdt alleen markten met **precies 2 uitkomsten** en een prijs tussen 4% en 96%. Het zijn de top `markets_to_watch` op 24-uursvolume.
   - Ook markten met **teamnamen** als uitkomst ("Ajax"/"PSV") tellen mee. Uitkomst 1 = intern "YES", uitkomst 2 = "NO". De labels staan in `outcome_yes`/`outcome_no`.
3. Markten met een open trade blijven altijd gevolgd.
4. `savePrices()`:
   - schrijft de markten (upsert) en een prijsregel in `pm_prices`;
   - bewaart `prev_price`;
   - zet `jump_at` als de prijs ≥ `jump_threshold` (5 punten) bewoog sinds de vorige meting.
5. Nieuwe markten krijgen eenmalig via Haiku een categorie (sports, crypto, politics, economy, tech, entertainment of other) en 2–3 zoektermen (`setupMarkets`).
6. Open trades controleren (`reviewTrades`).
7. `checkArb()`: zie hoofdstuk 7.

### 4.2 news
1. Lijst van gevolgde markten:
   - roulerend beginpunt (elke 5 min een ander begin), zodat bij veel markten niet steeds dezelfde voorop staan;
   - markten met een **koerssprong in de laatste 30 min gaan altijd eerst**.
2. Per markt één zoekterm (roulerend) bij:
   - **Google News RSS** (`when:1d`);
   - **Bing News RSS**: levert vaak 0 op, omdat de items ouder zijn dan 6 uur;
   - **Hacker News** via Algolia, alleen bij tech, crypto, economy en other.
   - Reddit blokkeert serververkeer en wordt daarom niet gebruikt.
   - Batches van 10 markten parallel.
3. Opslaan in `pm_news`. Dubbele berichten worden herkend aan `(market_id, title_key)`. `title_key` is de genormaliseerde kop zonder bronnaam.
4. **Screening** met Haiku (`ai_model`):
   - Gaat over berichten jonger dan `news_max_age_hours` (6 uur), die niet ouder zijn dan 30 min vóór de markt gevolgd werd. Maximaal 25 per ronde, 5 parallel.
   - De prompt bevat:
     - de vraag, de resolutiedetails, de einddatum en de huidige prijs;
     - bij teamnamen-markten uitleg welk team YES is;
     - de melding als er net een koerssprong was;
     - bij crypto de live koers van Coinbase;
     - tot 6 geleerde lessen.
   - Antwoord in JSON: `relevant`, `p_e_given_h`, `p_e_given_not_h`, `priced_in`, `reasoning`.
   - Resultaat in `pm_evaluations` (`stage='screen'`).
5. **Diepe analyse** met Sonnet (`deep_model`):
   - Alleen voor relevante, niet-ingeprijsde signalen met `|edge| ≥ min_edge · deep_threshold`.
   - Alleen het sterkste bericht per markt, maximaal 3 per ronde.
   - Hij leest de volledige artikeltekst. Google-links zijn omleidingen en worden overgeslagen.
   - Hij krijgt ook de andere koppen van de laatste 12 uur mee.
   - Resultaat in `pm_evaluations` (`stage='deep'`).
6. **Trade openen** (`maybeOpenTrade`):
   - Nodig na diepe analyse: `|edge| ≥ minEdge`. Zonder diepe analyse (budget of tijd op): `|edge| ≥ 1.5 × minEdge`.
   - `minEdge` is de geleerde drempel van de categorie, met als terugval `min_edge`.
   - Controles:
     - noodstop;
     - `mode`;
     - de categorie niet uitgezet;
     - geen open nieuws-trade op dezelfde markt;
     - `max_open_trades`;
     - dagverlieslimiet;
     - edge ná de spread (koop tegen best_ask, of 1 − best_bid voor NO).
   - Daarna komt er een Telegram-melding.

### 4.3 fast (snelle ronde, elke 2 min)
Voor maximaal 15 markten die binnen `fast_hours` (24 uur) sluiten, of die in de laatste 15 min een koerssprong maakten:
1. verse prijzen via `/markets?id=a&id=b…`;
2. `savePrices`;
3. `reviewTrades`;
4. daarna dezelfde nieuwsflow, beperkt tot alleen die markten. Ook het openstaande nieuws wordt dan op `market_id` gefilterd.

### 4.4 backfill (terugblik)
Voor nieuw gevolgde markten (`backfilled_at is null`), 5 per ronde:
1. Prijsgeschiedenis van de afgelopen 4 dagen via de CLOB: `https://clob.polymarket.com/prices-history?market=TOKEN&startTs&endTs&fidelity=10`.
2. Nieuws van de afgelopen 3 dagen: Google `when:3d` en Bing.
3. Tot 10 momenten per markt, verspreid over de periode. Voor elk moment:
   - de prijs vlak vóór het bericht = prior;
   - de prijs 1 uur later en 6 uur later;
   - een AI-inschatting.
4. Opgeslagen als `pm_evaluations` met `backtest=true`, `price_1h`/`price_6h` en `created_at` = publicatietijd.

Zo heeft de bot meteen leervoorbeelden in plaats van dagen te moeten wachten.

### 4.5 learn (elk kwartier)
1. Uitslagen ophalen van verlopen, onbesliste markten: 15 per ronde, roulerend, tot 21 dagen terug.
2. `pm_fill_outcomes()` (SQL) vult `price_1h`, `price_6h` en `outcome` in bij eerdere inschattingen.
3. **Kalibratie per categorie** (`fitK`):
   - Gebruikt de laatste 1000 relevante inschattingen, inclusief terugblik.
   - "Waarheid" met gewichten: echte uitslag (2), anders de prijs na 6 uur (1), anders de prijs na 1 uur (0.5).
   - Zoekt de demping k ∈ [0, 1.5] met de kleinste gewogen kwadratische fout.
   - Minimaal 6 voorbeelden per categorie, getrokken naar het globale beeld: `k = (n·k_cat + 10·k_global)/(n+10)`.
   - Ook de hit rate wordt berekend: hoe vaak de richting goed was.
   - Resultaat in `pm_calibration`. `category='all'` is het globale beeld.
4. **Drempel per categorie** op basis van de ROI van gesloten trades, vanaf 8 trades:
   - ROI < −5% → strenger: 1.5 × `min_edge`, maximaal 0.25;
   - ROI > +5% → soepeler: 0.85 × `min_edge`, minimaal 0.015;
   - ≥ 15 trades en ROI < −15% → categorie uit (`min_edge = 1`).
5. **Lessen** (elke 8 uur, Sonnet):
   - Hij kijkt naar de grootste missers en de beste voorspellingen, en maakt daar tot 8 korte, algemene lessen van.
   - Die gaan naar `pm_lessons`. Alleen de 30 nieuwste blijven actief.
   - Ze gaan mee in elke volgende prompt.
6. Logboek `pm_activity` ouder dan 3 dagen wordt verwijderd.

Stand op 28 november: ~42 leervoorbeelden, goede richting ~73%. k: all 0.70, crypto 1.15, tech 0.36, politics 0.49, sports 0.41.

### 4.6 daily
Telegram-overzicht van de laatste 24 uur:
- trades geopend en gesloten (aantal arbitrage);
- resultaat en winrate;
- open posities;
- nep-kapitaal;
- leerstand;
- AI-kosten (via `pm_ai_spent_since()`);
- nieuwste les.

---

## 5. AI-kosten en budget

- Modellen: `claude-haiku-5-5` (screening, setup, terugblik) en `claude-sonnet-5-5` (diepe analyse, lessen).
- Prijzen in `ai.ts` per miljoen tokens: Haiku $0.10/$0.50, Sonnet $2/$10. Onbekende modellen worden voorzichtig als duur gerekend.
- Elke aanroep schrijft tokens en kosten naar `pm_ai_usage`.
- **Harde dagelijkse limiet**: `daily_ai_budget_usd` = $2.
  - Diepe analyse mag maximaal `deep_budget_share` (60%) daarvan gebruiken.
  - Het budget wordt aan het begin van elke run gelezen uit de view `pm_ai_today`. Een opgetelde view, omdat PostgREST bij losse rijen afkapt op 1000.
  - Kan het budget niet gelezen worden, dan wordt er niets uitgegeven.
- Werkelijk verbruik tot nu toe: ongeveer $0.25–1 per dag.

---

## 6. Database (alle tabellen met voorvoegsel `pm_`)

| Tabel / view | Inhoud |
|---|---|
| `pm_settings` | één rij (id=1) met alle instellingen, zie §8 |
| `pm_markets` | gevolgde en bekende markten: prijs, bid/ask, categorie, zoektermen, outcome-labels, `neg_risk`, `prev_price`, `jump_at`, `watching`, `resolved_outcome`, `backfilled_at`, `first_seen_at` |
| `pm_prices` | prijsgeschiedenis (elke sync en snelle ronde) |
| `pm_news` | nieuwsberichten per markt, uniek op `(market_id, title_key)`, `evaluated`-vlag |
| `pm_evaluations` | elke AI-inschatting: prior, raw_lr, k_used, LR, posterior, edge, stage, backtest, price_1h/6h, outcome, acted |
| `pm_trades` | trades (`mode`, `strategy` 'news'/'arb', `group_id`, side, entry, target, stake, shares, status open/won/lost, pnl, exit_reason) |
| `pm_arb` | gevonden rekenfouten (key, kind sum/ladder, edge, legs jsonb, acted) |
| `pm_calibration` | geleerde k, hit rate, fouten, drempel en ROI per categorie |
| `pm_lessons` | geleerde lessen (actief/inactief) |
| `pm_ai_usage` | elke AI-aanroep met kosten |
| `pm_runs` | logboek per job-run |
| `pm_activity` | live activiteitenfeed (soort: info, search, news, check, deep, trade, learn, backtest, error, arb, jump) |
| `pm_status` | één rij: wat doet de agent nu (busy, job, step) |
| `pm_private` | geheime waarden: `cron_token`, `telegram_chat_id`. **Geen** leesrechten voor anon |
| view `pm_ai_today` | AI-kosten vandaag (totaal + diep) |
| view `pm_funnel_today` | trechter vandaag: nieuws → gecheckt → relevant → diep → trades, plus leervoorbeelden |
| view `pm_spark` | prijzen per 15 min (sparklines) |
| view `pm_trade_stats` | totalen: gerealiseerd (ook apart voor arb/nieuws), gesloten, wins, open |
| fn `pm_fill_outcomes()` | vult later-prijzen en uitslagen in bij inschattingen |
| fn `pm_cleanup()` | dagelijks opruimen |
| fn `pm_ai_spent_since(ts)` | AI-kosten sinds een tijdstip (alleen service_role) |

**Beveiliging**:
- RLS staat aan.
- Het dashboard gebruikt de publieke anon-sleutel met alleen leesrechten op de nodige tabellen en views.
- De edge function gebruikt de service-role-sleutel.

---

## 7. Arbitrage (`arb.ts`)

Elke sync bekijkt hij de "events" (groepen gekoppelde markten) van de gevolgde markten. Dat zijn er tot 40, opgehaald via `/events?slug=`. Er zijn twee soorten rekenfouten:

1. **sum**: bij een negRisk-event (uitkomsten sluiten elkaar uit) moeten de kansen samen 100% zijn.
   - Kosten alle JA's samen minder dan $1, dan is winst gegarandeerd.
   - Of andersom: alle NEE's kosten minder dan (n − 1).
2. **ladder**: drempelvragen met dezelfde opzet en dezelfde einddatum, bijvoorbeeld "BTC boven $60k" en "boven $55k".
   - Is de strengere vraag duurder dan de ruimere, dan koopt hij JA op de ruimere en NEE op de strengere. Eén van beide betaalt altijd uit.

Voorwaarde is dat de gegarandeerde marge ≥ `arb_margin` (3%) is, gerekend met bid/ask.
- Nieuwe kansen worden gelogd in `pm_arb`.
- Hij opent nep-posities voor alle poten (`strategy='arb'`, zelfde `group_id`).
  - Inzet `arb_stake_usd`.
  - Maximaal `arb_max_open` groepen tegelijk.
  - Elke kans maar één keer.
- Daarna komt er een Telegram-melding.

---

## 8. Instellingen (`pm_settings`, huidige waarden)

| Instelling | Waarde | Betekenis |
|---|---|---|
| mode | paper | 'live' is nog niet gebouwd |
| kill_switch | false | noodstop: geen nieuwe trades |
| bankroll_usd | 1000 | start-nepkapitaal |
| max_stake_usd | 10 | max inzet per nieuws-trade |
| max_open_trades | 40 | max open nieuws-trades |
| daily_loss_limit_usd | 100 | stopt met openen na dit dagverlies |
| min_edge | 0.02 | standaarddrempel (2 punten). **"Leer-modus"**: bewust laag om veel nep-trades te verzamelen. Voor echt geld weer verhogen naar ~0.05 |
| kelly_fraction | 0.25 | kwart-Kelly |
| min_liquidity / max_liquidity | 1000 / 1 000 000 | marktfilter |
| max_days_to_end | 10 | alleen markten die binnen 10 dagen sluiten |
| markets_to_watch | 80 | maximum (in de praktijk ~46 door de filters) |
| news_max_age_hours | 6 | ouder nieuws wordt genegeerd |
| ai_model / deep_model | claude-haiku-5-5 / claude-sonnet-5-5 | |
| deep_threshold | 0.6 | diepe analyse vanaf 60% van de drempel |
| deep_budget_share | 0.6 | max deel van het budget voor diepe analyse |
| daily_ai_budget_usd | 2 | harde dagelijkse AI-limiet |
| learning_enabled | true | leren en terugblik aan/uit |
| arb_enabled / arb_margin / arb_stake_usd / arb_max_open | true / 0.03 / 20 / 5 | arbitrage |
| jump_threshold | 0.05 | koerssprong vanaf 5 punten |
| fast_hours | 24 | snelle ronde voor markten die binnen 24 uur sluiten |
| telegram_enabled | true | meldingen aan/uit |

Instellingen wijzigen kan direct in de tabel. Ze gelden vanaf de volgende run, zonder nieuwe uitrol.

---

## 9. Geheimen (Supabase → Edge Functions → Secrets)

- `ANTHROPIC_API_KEY`: voor de AI.
- `TELEGRAM_BOT_TOKEN`: de Telegram-bot.
  - De chat-id wordt automatisch gevonden via `getUpdates`, zodra de eigenaar de bot één bericht stuurt.
  - Daarna wordt hij opgeslagen in `pm_private`.
- `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`: standaard aanwezig.
- Vercel-omgevingsvariabelen: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`.

**Regel**: geheimen worden nooit in de chat of in de code gezet. De eigenaar vult ze zelf in, in het Supabase-dashboard.

---

## 10. Dashboard (Next.js op Vercel)

Een donker "trading terminal"-ontwerp met CRT-effect. De pagina ververst elke 30 s; het agent-paneel elke 3 s. Onderdelen:
- **Koersticker** met alle gevolgde markten.
- **Kerncijfers**: nep-kapitaal, gerealiseerd (incl. arb), open W/V, winrate, aantal markten, AI-kosten vandaag, leervoorbeelden.
- **Kapitaalgrafiek** en **"Wat de bot geleerd heeft"**: k per categorie als balk.
- **Nieuwstrechter vandaag**.
- **Open trades**: met teamnamen in plaats van YES/NO waar dat van toepassing is, en een "arb"-label.
- **Rekenfouten tussen markten** (`pm_arb`).
- **Live inschattingen**: nieuws → bewijs → nieuwe kans (zonder terugblik-items).
- **Lessen**, **gesloten trades**, **gevolgde markten** (sparkline, teamnaam, "sprong"-label) en **systeemlog**.
- **Agent-paneel "BYTE"**:
  - een pixel-art robot met stemmingen: idle, search, check, deep, trade, learn, backtest, error;
  - een tekstballon met typ-effect;
  - aftellers tot de volgende snelle ronde, nieuws, prijzen, terugblik en leren;
  - een live activiteitenfeed.

Technisch:
- Next.js 16 / React 19. Een oudere versie werd door Vercel geweigerd wegens een kwetsbaarheid.
- Lettertypen via `@fontsource-variable`, niet via Google Fonts.
- Data via de PostgREST REST-API met de anon-sleutel (`lib/db.ts`).

---

## 11. Uitrollen en werken aan het project

- **Dashboard**: push naar `main` → Vercel bouwt automatisch. Test lokaal met `npm run build`.
- **Bot**: `supabase functions deploy pm-bot --no-verify-jwt`, of via de Supabase MCP-tool `deploy_edge_function`. Daarbij gaan **alle 11 bestanden** mee; de entrypoint is `index.ts`.
- **Database**: nieuwe migratie als `supabase/migrations/00X_….sql`, toegepast op het remote project.
- **Controleren of alles draait**: `select job, ok, message, created_at from pm_runs order by created_at desc limit 20;`
- **Bekende valkuilen**:
  - PostgREST geeft maximaal 1000 rijen terug. Gebruik views of RPC's voor totalen.
  - De functie heeft een tijdslimiet van ~150 s. Houd de deadline-checks intact.
  - Google News kan bij heel veel verzoeken gaan blokkeren. Daarom wordt er één zoekterm per markt per ronde gebruikt, roulerend.
  - Het Supabase-project wordt gedeeld: alleen `pm_`-objecten aanpassen.

---

## 11b. Cross-platform arbitrage (Polymarket ↔ Kalshi)

- **Aparte edge function `pm-xarb`** (code in `supabase/functions/pm-xarb/`): `index.ts` (router, locks), `kalshi.ts` (openbare Kalshi-API:
  `/markets`, `/markets/orderbooks`, `/markets/{t}/orderbook`, `/series/{s}`), `text.ts` (tekst normaliseren), `xmatch.ts` (kandidaten via
  Postgres-zoekindex `pm_kalshi_match()` + AI-contractcontrole met Sonnet), `xmath.ts` (pure rekenkern: kosten, orderboekdiepte, beslisregels,
  IOC-simulatie; getest in `tests/xmath.test.ts`), `cross_arb.ts` (sync, scan, nep-uitvoering met state machine, afwikkeling), `settings.ts`
  (wachtwoord-endpoint). `agent.ts`/`ai.ts`/`notify.ts`/`polymarket.ts` zijn kopieën uit pm-bot.
- **Uitrollen**: het uitgerolde startbestand importeert de code van een vaste commit uit de openbare GitHub-repo (te groot om in één keer te uploaden).
- **Supabase-limiet**: ~2 s rekentijd per aanroep → Kalshi (±58.000 open markten) wordt in stukjes van 4 pagina's per ronde gelezen; alleen markten
  met prijzen aan beide kanten en handel in 24 uur, zonder regelteksten (die worden pas bij de AI-controle live opgehaald).
- **Kosten**: Polymarket `feeSchedule {rate, exponent, takerOnly}` per markt (fee = C × rate × p × (1−p), 5 decimalen); Kalshi
  `fee_type` quadratic* → roundUp(0.07 × M × C × P × (1−P)) op centen; flat/onbekend → afwijzen.
- **Koppelingen**: status candidate → ai_checked (AI: alle 6 punten ok, zekerheid ≥ 90%, geen verschillen) → approved (alleen de eigenaar, via
  `/instellingen`). Optioneel (standaard uit) `xa_allow_edge_case_diff`: in paper ook als alleen uitstel/afgelasting-regels verschillen (risicolabel).
- **Uitvoering (paper)**: detected → validated → ready → leg_a_pending → leg_a_filled → (vertraging, vers orderboek) → leg_b_pending →
  hedged / partially_filled (rest kant A teruggedraaid) / unhedged (open risico) / failed → settled. Dunste kant eerst; tweede poging op break-even;
  unieke index voorkomt twee lopende groepen per kans; `pm_try_lock` voorkomt dubbele runs.
- **Tabellen**: `pm_kalshi_markets`, `pm_kalshi_series`, `pm_cross_markets`, `pm_cross_prices` (6 uur bewaard), `pm_cross_opportunities`,
  `pm_cross_execution`, `pm_cross_trades`, `pm_locks`, view `pm_cross_stats`. Migraties 008 en 009.
- **AI-budget**: koppelcontroles ± $0,01 per stuk, eigen dagplafond `xa_ai_daily_usd` ($0,50) binnen het totale budget van $2.

## 12. Geschiedenis (belangrijkste stappen)

1. Basis: markten volgen, nieuws, Haiku-inschatting, Bayes, paper trades, dashboard.
2. Zelflerend: kalibratie per categorie, lessen, meer nieuwsbronnen, $2-dagbudget, diepe analyse met Sonnet.
3. Sneller leren: terugblik op 3 dagen historisch nieuws tegen de echte prijsgeschiedenis.
4. Dashboard: terminal-stijl, live agent-feed, later de grote upgrade met robot BYTE.
5. Audit: views voor totalen (1000-rijenlimiet), tijdslimieten, opruimen, diverse bugfixes.
6. Losser: drempel 8 → 5 punten, meer kortlopende markten.
7. Vijf uitbreidingen: teamnamen-markten, arbitrage, koerssprongen, snelle ronde (2 min), Telegram.
8. Leer-modus: drempel 2 punten, max $10 per trade, 40 open trades, meer markten; doel is veel nep-trades om snel te leren.
9. Cross-platform arbitrage met Kalshi (aparte functie pm-xarb), beveiligde instellingenpagina.

## 13. Mogelijke volgende stappen

- **Live handelen (fase 3)**:
  - eerst de vraag beantwoorden of het om Polymarket US of internationaal gaat;
  - daarna de wallet- en API-koppeling bouwen;
  - drempels voor echt geld terug omhoog, met kleine bedragen beginnen.
- Telegram eventueel beperken tot alleen het dagoverzicht als het te veel berichten worden.
- Meer nieuwsbronnen (bijvoorbeeld sport-API's voor opstellingen en blessures).
- Een evaluatie na een week leer-modus: welke categorieën winnen en welke verliezen.
