-- 5-min Up/Down voor BTC, ETH, SOL en XRP tegelijk; testsaldo $1.000 met reset-moment (oude rondes blijven bewaard).
alter table public.pm_btc5_rounds add column if not exists asset text not null default 'btc' check (asset in ('btc', 'eth', 'sol', 'xrp'));
alter table public.pm_btc5_rounds drop constraint if exists pm_btc5_rounds_start_ts_key;
alter table public.pm_btc5_rounds add constraint pm_btc5_rounds_asset_start unique (asset, start_ts);
create index if not exists pm_btc5_rounds_start on public.pm_btc5_rounds (start_ts desc);

alter table public.pm_settings
  add column if not exists btc5_assets text[] not null default '{btc,eth,sol,xrp}',
  add column if not exists btc5_bankroll numeric not null default 1000,
  add column if not exists btc5_reset_at timestamptz not null default now();
-- reset op verzoek van de eigenaar (29 nov 2026): telt vanaf nu opnieuw vanaf $1.000
update public.pm_settings set btc5_bankroll = 1000, btc5_reset_at = now();

-- totalen sinds de laatste reset (incl. saldo)
drop view if exists public.pm_btc5_stats;
create view public.pm_btc5_stats with (security_invoker = on) as
with st as (select coalesce(max(btc5_reset_at), '1970-01-01') as reset_at, coalesce(max(btc5_bankroll), 1000) as bankroll from public.pm_settings),
r as (select x.* from public.pm_btc5_rounds x, st where x.start_ts >= st.reset_at)
select
  (select reset_at from st) as reset_at,
  (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce(sum(pnl) filter (where status = 'settled'), 0)::numeric as balance,
  (select bankroll from st) + coalesce(sum(pnl) filter (where status = 'settled'), 0)
    - coalesce(sum(first_cost + first_fees + coalesce(second_cost, 0) + coalesce(second_fees, 0)) filter (where status in ('first_filled', 'hedged', 'unhedged')), 0)::numeric as cash_free,
  count(*)::int as rounds,
  count(*) filter (where status = 'skipped')::int as skipped,
  count(*) filter (where first_side is not null)::int as entered,
  count(*) filter (where status = 'hedged' or (status = 'settled' and was_hedged))::int as hedged,
  count(*) filter (where hedge_mode = 'fallback')::int as fallback,
  count(*) filter (where status = 'unhedged' or (status = 'settled' and was_hedged = false))::int as unhedged,
  count(*) filter (where status = 'first_filled')::int as waiting_second,
  count(*) filter (where status = 'settled')::int as settled,
  coalesce(sum(pnl) filter (where status = 'settled'), 0)::numeric as pnl,
  coalesce(sum(pnl) filter (where status = 'settled' and was_hedged), 0)::numeric as pnl_hedged,
  coalesce(sum(pnl) filter (where status = 'settled' and was_hedged = false), 0)::numeric as pnl_unhedged,
  count(*) filter (where status = 'settled' and pnl > 0)::int as wins,
  count(*) filter (where status = 'settled' and pnl < 0)::int as losses,
  coalesce(sum(first_cost + first_fees + coalesce(second_cost, 0) + coalesce(second_fees, 0)) filter (where status = 'settled'), 0)::numeric as invested_settled,
  coalesce(sum(net_expected) filter (where status = 'hedged'), 0)::numeric as expected_open,
  coalesce(sum(first_cost + first_fees) filter (where status in ('first_filled', 'unhedged')), 0)::numeric as risk_open,
  avg(combined_avg) filter (where combined_avg is not null)::numeric as avg_combined,
  count(*) filter (where start_ts >= now() - interval '24 hours')::int as rounds_24h,
  count(*) filter (where start_ts >= now() - interval '24 hours' and (status = 'hedged' or (status = 'settled' and was_hedged)))::int as hedged_24h,
  coalesce(sum(pnl) filter (where status = 'settled' and settled_at >= now() - interval '24 hours'), 0)::numeric as pnl_24h
from r;
grant select on public.pm_btc5_stats to anon, authenticated, service_role;

create or replace view public.pm_btc5_asset_stats with (security_invoker = on) as
select x.asset,
  count(*) filter (where first_side is not null)::int as entered,
  count(*) filter (where status = 'hedged' or (status = 'settled' and was_hedged))::int as hedged,
  count(*) filter (where status = 'unhedged' or (status = 'settled' and was_hedged = false))::int as unhedged,
  coalesce(sum(pnl) filter (where status = 'settled'), 0)::numeric as pnl
from public.pm_btc5_rounds x, (select coalesce(max(btc5_reset_at), '1970-01-01') as reset_at from public.pm_settings) st
where x.start_ts >= st.reset_at group by x.asset;
grant select on public.pm_btc5_asset_stats to anon, authenticated, service_role;
