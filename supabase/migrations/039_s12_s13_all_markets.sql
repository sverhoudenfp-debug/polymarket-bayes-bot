-- Strategie 12 (vervangt 5): alle markten Polymarket ↔ Kalshi (geen crypto/sport) met de regels van strategie 6.
--   Hergebruikt de koppel-pijplijn van strategie 5 (pm_cross_*), met een nieuw testsaldo van $100.
-- Strategie 13: alle markten Polymarket ↔ predict.fun (geen crypto/aandelen/sport), koppelen via predict.fun zelf.

-- ---------------------------------------------------------------- strategie 12: instellingen
alter table public.pm_settings
  add column if not exists xa_stake_pct numeric not null default 0.05,
  add column if not exists xa_big_stake_pct numeric not null default 0.10,
  add column if not exists xa_big_net_per_pair numeric not null default 0.05,
  add column if not exists xa_max_fills_per_pair integer not null default 3,
  add column if not exists xa_internal boolean not null default false;
update public.pm_settings set
  xa_enabled = true, xa_kill_switch = false, xa_bankroll = 100, xa_reset_at = now(),
  xa_max_combined = 0.97, xa_min_profit_per_pair = 0.01, xa_min_roi = 0.01, xa_safety_margin = 0.005, xa_max_slippage = 0.03,
  xa_min_pairs = 1, xa_max_hours_to_close = 48, xa_paper_allow_ai_checked = true, xa_allow_edge_case_diff = false,
  xa_max_open_groups = 40, xa_max_total_usd = 1000000, xa_max_platform_usd = 1000000, xa_daily_loss_limit_usd = 100000,
  xa_ai_daily_usd = 0.15;

-- ---------------------------------------------------------------- strategie 13: tabellen
create table if not exists public.pm_xpa_pairs (
  id bigserial primary key,
  pf_market_id text not null unique,
  pf_category text, pf_question text, pf_fee_bps numeric, pf_yes_index integer, pf_delay_ms integer,
  pm_condition_id text, pm_market_id text, pm_slug text, pm_question text, pm_yes_token text, pm_no_token text,
  pm_fee jsonb, pm_min_order numeric,
  end_ts timestamptz, tags text[],
  status text not null default 'active' check (status in ('active', 'rejected', 'closed')),
  note text, best_combined numeric, best_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists pm_xpa_pairs_status_end on public.pm_xpa_pairs (status, end_ts);
alter table public.pm_xpa_pairs enable row level security;
drop policy if exists pm_xpa_pairs_read on public.pm_xpa_pairs;
create policy pm_xpa_pairs_read on public.pm_xpa_pairs for select to anon, authenticated using (true);
grant select on public.pm_xpa_pairs to anon, authenticated;

create table if not exists public.pm_xpa_groups (
  id bigserial primary key,
  pair_id bigint not null unique references public.pm_xpa_pairs(id) on delete cascade,
  status text not null default 'entered' check (status in ('entered', 'settled')),
  mode text not null default 'paper' check (mode = 'paper'),
  fills jsonb not null default '[]'::jsonb,
  pairs numeric, invested numeric, fees numeric, net_expected numeric,
  pm_result text check (pm_result in ('yes', 'no')), pf_result text check (pf_result in ('yes', 'no', 'tie')), mismatch boolean,
  payout numeric, pnl numeric, settled_at timestamptz, audit jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists pm_xpa_groups_status on public.pm_xpa_groups (status);
alter table public.pm_xpa_groups enable row level security;
drop policy if exists pm_xpa_groups_read on public.pm_xpa_groups;
create policy pm_xpa_groups_read on public.pm_xpa_groups for select to anon, authenticated using (true);
grant select on public.pm_xpa_groups to anon, authenticated;

alter table public.pm_settings
  add column if not exists xpa_enabled boolean not null default true,
  add column if not exists xpa_kill_switch boolean not null default false,
  add column if not exists xpa_bankroll numeric not null default 100,
  add column if not exists xpa_reset_at timestamptz not null default now(),
  add column if not exists xpa_stake_pct numeric not null default 0.05,
  add column if not exists xpa_big_stake_pct numeric not null default 0.10;

-- ---------------------------------------------------------------- overzichten voor het dashboard
create or replace view public.pm_xpa_stats with (security_invoker = on) as
with st as (select max(xpa_reset_at) as reset_at, max(xpa_bankroll) as bankroll from public.pm_settings),
g as (select x.* from public.pm_xpa_groups x, st where x.created_at >= st.reset_at)
select (select reset_at from st) as reset_at, (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce((select sum(pnl) from g where status = 'settled'), 0)::numeric as balance,
  (select count(*) from public.pm_xpa_pairs where status = 'active' and end_ts > now())::int as pairs_active,
  (select count(*) from public.pm_xpa_pairs where status = 'rejected')::int as pairs_rejected,
  (select min(best_combined) from public.pm_xpa_pairs where status = 'active' and end_ts > now() and best_at > now() - interval '10 minutes')::numeric as best_now,
  (select count(*) from g)::int as traded,
  (select count(*) from g where status = 'entered')::int as open_groups,
  (select count(*) from g where status = 'settled')::int as settled,
  (select count(*) from g where status = 'settled' and pnl > 0)::int as wins,
  (select count(*) from g where status = 'settled' and pnl < 0)::int as losses,
  coalesce((select sum(pnl) from g where status = 'settled'), 0)::numeric as pnl,
  coalesce((select sum(net_expected) from g where status = 'entered'), 0)::numeric as expected_open,
  coalesce((select sum(fees) from g), 0)::numeric as fees_paid,
  (select count(*) from g where mismatch)::int as mismatches;
grant select on public.pm_xpa_stats to anon, authenticated, service_role;

create or replace view public.pm_xa12_stats with (security_invoker = on) as
with st as (select max(xa_reset_at) as reset_at, max(xa_bankroll) as bankroll from public.pm_settings),
g as (select x.* from public.pm_cross_execution x, st where x.created_at >= st.reset_at and x.track = 'strict')
select (select reset_at from st) as reset_at, (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce((select sum(pnl) from g where execution_status = 'settled'), 0)::numeric as balance,
  (select count(*) from public.pm_cross_markets where matching_status in ('ai_checked', 'approved') and pm_end > now() and pm_end < now() + interval '48 hours')::int as pairs_active,
  (select count(*) from public.pm_cross_markets where matching_status = 'candidate' and pm_end > now())::int as pairs_queue,
  (select min(best_combined) from public.pm_cross_markets where matching_status in ('ai_checked', 'approved') and pm_end > now() and price_at > now() - interval '10 minutes')::numeric as best_now,
  (select count(*) from g where execution_status not in ('failed', 'expired'))::int as traded,
  (select count(*) from g where execution_status in ('hedged', 'partially_filled', 'unhedged'))::int as open_groups,
  (select count(*) from g where execution_status = 'settled')::int as settled,
  (select count(*) from g where execution_status = 'settled' and pnl > 0)::int as wins,
  (select count(*) from g where execution_status = 'settled' and pnl < 0)::int as losses,
  coalesce((select sum(pnl) from g where execution_status = 'settled'), 0)::numeric as pnl,
  coalesce((select sum(total_fees) from g), 0)::numeric as fees_paid,
  (select count(*) from g where outcome_mismatch)::int as mismatches,
  coalesce((select sum(cost_usd) from public.pm_ai_usage, st where purpose in ('match', 'match_screen') and created_at >= st.reset_at), 0)::numeric as ai_cost;
grant select on public.pm_xa12_stats to anon, authenticated, service_role;

-- ---------------------------------------------------------------- taken
select cron.alter_job(jobid, active := true) from cron.job where jobname in ('pm-xarb-sync', 'pm-xarb-scan', 'pm-xarb-settle');
select cron.unschedule('pm-xpa') where exists (select 1 from cron.job where jobname = 'pm-xpa');
select cron.schedule('pm-xpa', '* * * * *', $$
  select net.http_post(url := 'https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-xarb?job=xpa',
    headers := jsonb_build_object('content-type','application/json','x-cron-token',(select value from public.pm_private where key='cron_token')),
    body := '{}'::jsonb, timeout_milliseconds := 90000);
$$);
