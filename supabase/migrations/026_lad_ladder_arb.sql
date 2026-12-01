-- Strategie 7: trap-arbitrage (JA op een lagere drempel + NEE op een hogere drempel, zelfde munt en afrekenmoment).
-- Alleen paper, eigen $100. Gebruikt de goedgekeurde drempelkoppelingen uit strategie 6 (pm_us_pairs).

create table if not exists public.pm_lad_trades (
  id bigserial primary key,
  asset text not null, settle_at timestamptz not null, combo text not null,
  a_strike numeric, b_strike numeric, a_plat text check (a_plat in ('us', 'k')), b_plat text check (b_plat in ('us', 'k')),
  a_market text, b_market text,
  status text not null default 'open' check (status in ('open', 'settled')),
  mode text not null default 'paper' check (mode = 'paper'),
  fill jsonb not null, pairs numeric, invested numeric, fees numeric, net_expected numeric,
  us_theta numeric, k_mult numeric, rules_ok boolean,
  a_result text check (a_result in ('yes', 'no')), b_result text check (b_result in ('yes', 'no')),
  payout numeric, pnl numeric, bonus boolean, mismatch boolean, audit jsonb, note text,
  created_at timestamptz not null default now(), settled_at timestamptz
);
create index if not exists pm_lad_trades_created on public.pm_lad_trades (created_at desc);
create index if not exists pm_lad_trades_status on public.pm_lad_trades (status);
alter table public.pm_lad_trades enable row level security;
drop policy if exists pm_lad_trades_read on public.pm_lad_trades;
create policy pm_lad_trades_read on public.pm_lad_trades for select to anon, authenticated using (true);
grant select on public.pm_lad_trades to anon, authenticated;

-- beste combinatie per munt + afrekenmoment, live (voor het dashboard)
create table if not exists public.pm_lad_scan (
  id text primary key, asset text, settle_at timestamptz, rungs int, best_combined numeric, best_net numeric, best jsonb,
  updated_at timestamptz not null default now()
);
alter table public.pm_lad_scan enable row level security;
drop policy if exists pm_lad_scan_read on public.pm_lad_scan;
create policy pm_lad_scan_read on public.pm_lad_scan for select to anon, authenticated using (true);
grant select on public.pm_lad_scan to anon, authenticated;

alter table public.pm_settings
  add column if not exists lad_enabled boolean not null default true,
  add column if not exists lad_kill_switch boolean not null default false,
  add column if not exists lad_bankroll numeric not null default 100,
  add column if not exists lad_reset_at timestamptz not null default now(),
  add column if not exists lad_max_combined numeric not null default 0.97,
  add column if not exists lad_min_net_per_pair numeric not null default 0.005,
  add column if not exists lad_min_roi numeric not null default 0.005,
  add column if not exists lad_safety_margin numeric not null default 0.005,
  add column if not exists lad_max_usd_per_trade numeric not null default 20,
  add column if not exists lad_max_open int not null default 8,
  add column if not exists lad_max_per_combo int not null default 2,
  add column if not exists lad_max_hours numeric not null default 24,
  add column if not exists lad_stop_before_sec int not null default 60;

create or replace view public.pm_lad_stats with (security_invoker = on) as
with st as (select max(lad_reset_at) as reset_at, max(lad_bankroll) as bankroll from public.pm_settings),
g as (select x.* from public.pm_lad_trades x, st where x.created_at >= st.reset_at)
select (select reset_at from st) as reset_at, (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce((select sum(pnl) from g where status = 'settled'), 0)::numeric as balance,
  (select bankroll from st) + coalesce((select sum(pnl) from g where status = 'settled'), 0)
    - coalesce((select sum(invested) from g where status = 'open'), 0)::numeric as cash_free,
  (select count(*) from g)::int as trades,
  (select count(*) from g where status = 'open')::int as open_trades,
  (select count(*) from g where status = 'settled')::int as settled,
  (select count(*) from g where status = 'settled' and pnl > 0)::int as wins,
  (select count(*) from g where status = 'settled' and pnl < 0)::int as losses,
  (select count(*) from g where bonus)::int as bonuses,
  coalesce((select sum(pnl) from g where status = 'settled'), 0)::numeric as pnl,
  coalesce((select sum(net_expected) from g where status = 'open'), 0)::numeric as expected_open,
  coalesce((select sum(fees) from g), 0)::numeric as fees_paid,
  coalesce((select sum(pairs) from g), 0)::numeric as pairs,
  (select count(*) from g where mismatch)::int as mismatches,
  (select min(best_combined) from public.pm_lad_scan where updated_at > now() - interval '2 minutes')::numeric as best_now,
  (select count(*) from public.pm_lad_scan where updated_at > now() - interval '2 minutes')::int as groups_live;
grant select on public.pm_lad_stats to anon, authenticated, service_role;

select cron.unschedule('pm-lad') where exists (select 1 from cron.job where jobname = 'pm-lad');
select cron.schedule('pm-lad', '* * * * *', $$
  select net.http_post(url := 'https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-xarb?job=lad',
    headers := jsonb_build_object('content-type','application/json','x-cron-token',(select value from public.pm_private where key='cron_token')),
    body := '{}'::jsonb, timeout_milliseconds := 90000);
$$);
