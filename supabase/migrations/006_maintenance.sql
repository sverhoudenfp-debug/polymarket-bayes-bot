-- Onderhoud: indexen, trade-totalen en het dagelijks opruimen van oude data

create index if not exists pm_news_pending_pub on public.pm_news (evaluated, published_at desc);
create index if not exists pm_news_market_pub on public.pm_news (market_id, published_at desc);
create index if not exists pm_prices_time on public.pm_prices (captured_at);
create index if not exists pm_eval_today on public.pm_evaluations (backtest, stage, created_at);
create index if not exists pm_markets_watching on public.pm_markets (watching) where watching;
create index if not exists pm_trades_opened on public.pm_trades (opened_at);

-- Totalen van alle trades (niet afgekapt op 1000 rijen)
create or replace view public.pm_trade_stats with (security_invoker = on) as
select
  coalesce(sum(pnl_usd) filter (where status <> 'open'), 0)::numeric as realized,
  (count(*) filter (where status <> 'open'))::int as closed,
  (count(*) filter (where status <> 'open' and pnl_usd > 0))::int as wins,
  (count(*) filter (where status = 'open'))::int as open
from public.pm_trades;
grant select on public.pm_trade_stats to anon, authenticated, service_role;

-- Oude data opruimen zodat de gratis database niet volloopt (dagelijks)
create or replace function public.pm_cleanup() returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from pm_prices   where captured_at < now() - interval '14 days';
  delete from pm_activity where created_at  < now() - interval '3 days';
  delete from pm_runs     where created_at  < now() - interval '14 days';
  delete from pm_ai_usage where created_at  < now() - interval '90 days';
  delete from pm_news     where fetched_at  < now() - interval '30 days';
end $$;
revoke execute on function public.pm_cleanup() from public, anon, authenticated;

select cron.schedule('pm-cleanup', '37 9 * * *', $$ select public.pm_cleanup(); $$);
