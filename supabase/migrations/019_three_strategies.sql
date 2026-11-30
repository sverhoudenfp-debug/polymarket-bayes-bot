-- Drie losse strategieën, elk met een eigen testsaldo van $1.000 (keuze eigenaar 30 nov 2026):
--   1. Crypto Up/Down 5 min   (tf = '5m')
--   2. Crypto Up/Down 15 min  (tf = '15m', zelfde regels, tijden naar verhouding)
--   3. Polymarket ↔ Kalshi    (geen sport; max 99¢ per paar én netto winst na kosten)
-- Niets wordt verwijderd; oude rondes en trades blijven bewaard (ze vallen vóór het nieuwe reset-moment).

-- strategie 1 + 2 delen dezelfde tabel, met een kolom voor de looptijd
alter table public.pm_btc5_rounds add column if not exists tf text not null default '5m' check (tf in ('5m', '15m'));
alter table public.pm_btc5_rounds drop constraint if exists pm_btc5_rounds_asset_start;
alter table public.pm_btc5_rounds add constraint pm_btc5_rounds_tf_asset_start unique (tf, asset, start_ts);
create index if not exists pm_btc5_rounds_tf_start on public.pm_btc5_rounds (tf, start_ts desc);

alter table public.pm_settings
  add column if not exists btc15_enabled boolean not null default true,
  add column if not exists btc15_kill_switch boolean not null default false,
  add column if not exists btc15_bankroll numeric not null default 1000,
  add column if not exists btc15_reset_at timestamptz not null default now(),
  add column if not exists btc15_entry_window_sec int not null default 180,
  add column if not exists btc15_stop_before_end_sec int not null default 30,
  add column if not exists xa_bankroll numeric not null default 1000,
  add column if not exists xa_reset_at timestamptz not null default now();

update public.pm_settings set
  -- dekregel crypto: direct dekken zodra UP + DOWN ≤ 98,5¢ (lager mag altijd)
  btc5_target_combined = 0.985, btc5_fallback_combined = 0.985,
  -- alle drie opnieuw vanaf $1.000
  btc5_bankroll = 1000, btc5_reset_at = now(), btc15_bankroll = 1000, btc15_reset_at = now(),
  xa_bankroll = 1000, xa_reset_at = now(),
  -- strategie 3 weer aan: max 99¢ per paar, en er moet na kosten winst overblijven
  xa_enabled = true, xa_max_combined = 0.99, xa_min_profit_per_pair = 0.005, xa_min_roi = 0.005;

-- bestaande sportkoppelingen tellen niet meer mee voor strategie 3
update public.pm_cross_markets set matching_status = 'rejected', reject_category = 'different_type',
    matching_reason = 'Sport/esports: strategie 3 handelt geen wedstrijden', updated_at = now()
  where matching_status in ('candidate', 'ai_checked', 'approved', 'experimental')
    and (market_type in ('winner', 'spread', 'total', 'score', 'draw', 'half', 'advance', 'props', 'tournament')
         or kalshi_market_id ~ '(GAME|MATCH|SPREAD|TOTAL)-');

-- totalen per strategie (crypto), elk sinds de eigen reset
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
  avg(r.combined_avg) filter (where r.combined_avg is not null)::numeric as avg_combined
from cfg c left join public.pm_btc5_rounds r on r.tf = c.tf and r.start_ts >= c.reset_at
group by c.tf, c.reset_at, c.bankroll;
grant select on public.pm_updown_stats to anon, authenticated, service_role;

create or replace view public.pm_updown_asset_stats with (security_invoker = on) as
select r.tf, r.asset,
  count(*) filter (where r.first_side is not null)::int as entered,
  count(*) filter (where r.status = 'hedged' or (r.status = 'settled' and r.was_hedged))::int as hedged,
  count(*) filter (where r.status = 'unhedged' or (r.status = 'settled' and r.was_hedged = false))::int as unhedged,
  coalesce(sum(r.pnl) filter (where r.status = 'settled'), 0)::numeric as pnl
from public.pm_btc5_rounds r, public.pm_settings s
where r.start_ts >= case r.tf when '15m' then s.btc15_reset_at else s.btc5_reset_at end
group by r.tf, r.asset;
grant select on public.pm_updown_asset_stats to anon, authenticated, service_role;

-- strategie 3: saldo en totalen sinds de reset (Strict + Experimental samen, met uitsplitsing)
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
  (select min(combined_price) from o where first_seen >= now() - interval '24 hours')::numeric as best_combined_24h;
grant select on public.pm_xa_stats to anon, authenticated, service_role;
