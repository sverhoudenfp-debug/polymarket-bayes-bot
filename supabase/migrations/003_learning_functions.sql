-- Dubbele berichten herkennen op kop (title_key) in plaats van op link
alter table public.pm_news drop constraint if exists pm_news_market_id_url_key;

-- Oude inschattingen aanvullen
update public.pm_evaluations set raw_lr = likelihood_ratio, k_used = 1 where raw_lr is null;

-- Vult de marktprijs 1 en 6 uur na elke inschatting in, en de afloop zodra die bekend is
create or replace function public.pm_fill_outcomes() returns void
language plpgsql security definer set search_path = public as $$
begin
  update pm_evaluations e set price_1h = (
    select p.yes_price from pm_prices p
    where p.market_id = e.market_id and p.captured_at >= e.created_at + interval '1 hour'
      and p.captured_at < e.created_at + interval '3 hours'
    order by p.captured_at limit 1)
  where e.price_1h is null and e.created_at < now() - interval '1 hour' and e.created_at > now() - interval '3 days';

  update pm_evaluations e set price_6h = (
    select p.yes_price from pm_prices p
    where p.market_id = e.market_id and p.captured_at >= e.created_at + interval '6 hours'
      and p.captured_at < e.created_at + interval '9 hours'
    order by p.captured_at limit 1)
  where e.price_6h is null and e.created_at < now() - interval '6 hours' and e.created_at > now() - interval '3 days';

  update pm_evaluations e set outcome = case m.resolved_outcome when 'yes' then 1 else 0 end
  from pm_markets m
  where m.id = e.market_id and m.resolved_outcome is not null and e.outcome is null;
end $$;

revoke execute on function public.pm_fill_outcomes() from public, anon, authenticated;
grant execute on function public.pm_fill_outcomes() to service_role;

create index if not exists pm_eval_learn on public.pm_evaluations (relevant, created_at);
