-- Kosten per markt vastleggen en totaal betaalde kosten tonen per strategie. Niets wordt verwijderd of herberekend.
alter table public.pm_xc15_rounds add column if not exists k_fee_multiplier numeric;

create or replace view public.pm_updown_stats with (security_invoker = on) as
with cfg as (
  select '5m'::text as tf, btc5_reset_at as reset_at, btc5_bankroll as bankroll from public.pm_settings
  union all select '15m', btc15_reset_at, btc15_bankroll from public.pm_settings
)
select c.tf, c.reset_at, c.bankroll,
  c.bankroll + coalesce(sum(r.pnl) filter (where r.status = 'settled'), 0)::numeric as balance,
  c.bankroll + coalesce(sum(r.pnl) filter (where r.status = 'settled'), 0)
    - coalesce(sum(r.first_cost + r.first_fees + coalesce(r.second_cost, 0) + coalesce(r.second_fees, 0)) filter (where r.status in ('first_filled', 'hedged', 'unhedged')), 0)::numeric as cash_free,
  count(r.id)::int as rounds,
  count(r.id) filter (where r.status = 'skipped')::int as skipped,
  count(r.id) filter (where r.first_side is not null)::int as entered,
  count(r.id) filter (where r.status = 'hedged' or (r.status = 'settled' and r.was_hedged))::int as hedged,
  count(r.id) filter (where r.status = 'unhedged' or (r.status = 'settled' and r.was_hedged = false))::int as unhedged,
  count(r.id) filter (where r.status = 'first_filled')::int as waiting_second,
  count(r.id) filter (where r.status = 'settled')::int as settled,
  coalesce(sum(r.pnl) filter (where r.status = 'settled'), 0)::numeric as pnl,
  coalesce(sum(r.pnl) filter (where r.status = 'settled' and r.was_hedged), 0)::numeric as pnl_hedged,
  coalesce(sum(r.pnl) filter (where r.status = 'settled' and r.was_hedged = false), 0)::numeric as pnl_unhedged,
  count(r.id) filter (where r.status = 'settled' and r.pnl > 0)::int as wins,
  count(r.id) filter (where r.status = 'settled' and r.pnl < 0)::int as losses,
  coalesce(sum(r.first_cost + r.first_fees + coalesce(r.second_cost, 0) + coalesce(r.second_fees, 0)) filter (where r.status = 'settled'), 0)::numeric as invested_settled,
  coalesce(sum(r.first_cost + r.first_fees) filter (where r.status in ('first_filled', 'unhedged')), 0)::numeric as risk_open,
  avg(r.combined_avg) filter (where r.combined_avg is not null)::numeric as avg_combined,
  coalesce(sum(r.first_fees + coalesce(r.second_fees, 0)) filter (where r.first_side is not null), 0)::numeric as fees_paid
from cfg c left join public.pm_btc5_rounds r on r.tf = c.tf and r.start_ts >= c.reset_at
group by c.tf, c.reset_at, c.bankroll;

create or replace view public.pm_xa_stats with (security_invoker = on) as
with st as (select max(xa_reset_at) as reset_at, max(xa_bankroll) as bankroll from public.pm_settings),
g as (select e.* from public.pm_cross_execution e, st where e.created_at >= st.reset_at),
o as (select x.* from public.pm_cross_opportunities x, st where x.first_seen >= st.reset_at)
select (select reset_at from st) as reset_at, (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce((select sum(pnl) from g where execution_status = 'settled'), 0)::numeric as balance,
  (select bankroll from st) + coalesce((select sum(pnl) from g where execution_status = 'settled'), 0)
    - coalesce((select sum(total_cost + total_fees) from g where execution_status not in ('settled', 'failed', 'expired')), 0)::numeric as cash_free,
  (select count(*) from public.pm_cross_markets where matching_status in ('ai_checked', 'approved'))::int as pairs_strict,
  (select count(*) from public.pm_cross_markets where matching_status = 'experimental')::int as pairs_experimental,
  (select count(*) from public.pm_cross_markets where matching_status = 'candidate')::int as candidates,
  (select count(*) from o)::int as opportunities_seen,
  (select count(*) from o where decision = 'approved')::int as opportunities_ok,
  (select count(*) from g)::int as groups,
  (select count(*) from g where execution_status not in ('settled', 'failed', 'expired'))::int as open_groups,
  (select count(*) from g where execution_status = 'settled')::int as settled,
  (select count(*) from g where execution_status = 'settled' and pnl > 0)::int as wins,
  (select count(*) from g where execution_status = 'settled' and pnl < 0)::int as losses,
  coalesce((select sum(pnl) from g where execution_status = 'settled'), 0)::numeric as pnl,
  coalesce((select sum(expected_payout - total_cost - total_fees) from g where execution_status not in ('settled', 'failed', 'expired')), 0)::numeric as expected_open,
  coalesce((select sum(total_cost + total_fees) from g where execution_status = 'settled'), 0)::numeric as invested_settled,
  (select avg(combined_price) from o where decision = 'approved')::numeric as avg_combined,
  (select min(combined_price) from o where first_seen >= now() - interval '24 hours')::numeric as best_combined_24h,
  coalesce((select sum(total_fees) from g), 0)::numeric as fees_paid;
