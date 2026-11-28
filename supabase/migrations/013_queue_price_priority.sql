-- Wachtrij slimmer: AI-controles eerst voor paren met de laagste gecombineerde prijs (dichtst bij een echte kans).
-- Alleen voor de volgorde; aan de handelsregels verandert niets.
alter table public.pm_cross_markets
  add column if not exists best_combined numeric,
  add column if not exists price_at timestamptz;
create index if not exists pm_cross_markets_price_queue on public.pm_cross_markets (stage, best_combined) where matching_status = 'candidate';
-- alle wachtende paren opnieuw door de (verbeterde) poort: andere sport, ander meetmoment, andere bandbreedte
update public.pm_cross_markets set stage = null where matching_status = 'candidate' and stage = 'gated';
-- paren waarvan de Kalshi-kant al voorbij is
update public.pm_cross_markets set matching_status = 'expired', updated_at = now()
  where matching_status = 'candidate' and kalshi_close < now() - interval '1 hour';

-- Kalshi-series waarvan de kostenstructuur nog ontbreekt; eerst die van gekoppelde/wachtende paren.
-- (Eerder werden alleen de eerste 5000 marktrijen bekeken, waardoor ±25.000 markten nooit kosteninfo kregen
--  en een geldige kans zou worden afgewezen op "onbekende kosten".)
create or replace view public.pm_kalshi_missing_series with (security_invoker = on) as
select k.series_ticker, bool_or(c.id is not null) as needed_by_pair, count(*)::int as markets
from public.pm_kalshi_markets k
left join public.pm_cross_markets c on c.kalshi_market_id = k.ticker and c.matching_status in ('candidate', 'ai_checked', 'approved', 'experimental')
where k.series_ticker is not null and not exists (select 1 from public.pm_kalshi_series s where s.ticker = k.series_ticker)
group by k.series_ticker;
grant select on public.pm_kalshi_missing_series to service_role;
