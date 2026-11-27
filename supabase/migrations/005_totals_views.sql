-- Totalen als views, zodat niets wordt afgekapt door de limiet van 1000 rijen per verzoek

-- AI-kosten vandaag (UTC) als één rij (gebruikt door de bot voor het $-budget én door het dashboard)
create or replace view public.pm_ai_today with (security_invoker = on) as
select coalesce(sum(cost_usd), 0)::numeric as spent,
       coalesce(sum(cost_usd) filter (where purpose = 'deep'), 0)::numeric as deep_spent,
       count(*)::int as calls,
       (count(*) filter (where purpose = 'deep'))::int as deep_calls
from public.pm_ai_usage
where created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc';

-- Prijzen per kwartier van de afgelopen 24 uur per markt (voor de mini-grafiekjes)
create or replace view public.pm_spark with (security_invoker = on) as
select market_id, array_agg(p order by h) as prices
from (
  select market_id, to_timestamp(floor(extract(epoch from captured_at) / 900) * 900) as h, avg(yes_price)::numeric(6,4) as p
  from public.pm_prices
  where captured_at > now() - interval '24 hours'
  group by 1, 2
) x group by market_id;

-- Trechter van vandaag
create or replace view public.pm_funnel_today with (security_invoker = on) as
select
  (select count(*) from public.pm_news where fetched_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')::int as news,
  (select count(*) from public.pm_evaluations where not backtest and stage = 'screen' and created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')::int as checked,
  (select count(*) from public.pm_evaluations where not backtest and stage = 'screen' and relevant and created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')::int as relevant,
  (select count(*) from public.pm_evaluations where not backtest and stage = 'deep' and created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')::int as deep,
  (select count(*) from public.pm_trades where opened_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc')::int as trades,
  (select count(*) from public.pm_evaluations where relevant and (price_1h is not null or price_6h is not null or outcome is not null))::int as learn_total,
  (select count(*) from public.pm_evaluations where backtest and relevant and (price_1h is not null or price_6h is not null or outcome is not null))::int as learn_backtest;

grant select on public.pm_ai_today, public.pm_spark, public.pm_funnel_today to anon, authenticated, service_role;
