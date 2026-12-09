-- Strategie 15 (TEST): "Bijna zeker" — alleen Polymarket, paper, testsaldo $200.
-- Koopt de kant van 96–98¢ in markten die binnen 1 uur aflopen (geen sport); crypto up/down pas in het laatste stukje.
-- 10% van het testsaldo per trade, 1 keer per markt, noodrem onder 70¢.

create table if not exists public.pm_hp_positions (
  id bigserial primary key,
  market_id text not null unique,                -- 1 keer per markt
  condition_id text, token_id text not null, outcome text not null,
  question text, slug text, kind text not null check (kind in ('crypto5', 'crypto15', 'crypto_long', 'other')),
  end_ts timestamptz not null, fee jsonb,
  mode text not null default 'paper' check (mode = 'paper'),
  entered_at timestamptz not null default now(),
  shares numeric not null, avg numeric not null, cost numeric not null, fees numeric not null, levels jsonb not null default '[]'::jsonb,
  book_age_ms integer, stake_budget numeric, balance_at numeric, limits jsonb, sport_checked boolean,
  status text not null default 'open' check (status in ('open', 'stopped', 'settled')),
  exit_at timestamptz, exit_bid numeric, exit_shares numeric, exit_proceeds numeric, exit_fees numeric, exit_levels jsonb, stop_seen jsonb,
  won boolean, payout numeric, pnl numeric, settled_at timestamptz, audit jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists pm_hp_positions_status on public.pm_hp_positions (status, end_ts);
alter table public.pm_hp_positions enable row level security;
drop policy if exists pm_hp_positions_read on public.pm_hp_positions;
create policy pm_hp_positions_read on public.pm_hp_positions for select to anon, authenticated using (true);
grant select on public.pm_hp_positions to anon, authenticated;

alter table public.pm_settings
  add column if not exists hp_enabled boolean not null default true,
  add column if not exists hp_kill_switch boolean not null default false,
  add column if not exists hp_bankroll numeric not null default 200,
  add column if not exists hp_reset_at timestamptz not null default now(),
  add column if not exists hp_stake_pct numeric not null default 0.10,
  add column if not exists hp_min_price numeric not null default 0.96,
  add column if not exists hp_max_price numeric not null default 0.98,
  add column if not exists hp_stop_price numeric not null default 0.70;

create or replace view public.pm_hp_stats with (security_invoker = on) as
with st as (select max(hp_reset_at) as reset_at, max(hp_bankroll) as bankroll from public.pm_settings),
p as (select x.* from public.pm_hp_positions x, st where x.created_at >= st.reset_at)
select (select reset_at from st) as reset_at, (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce((select sum(pnl) from p where status <> 'open'), 0)::numeric as balance,
  (select count(*) from p)::int as traded,
  (select count(*) from p where status = 'open')::int as open_n,
  coalesce((select sum(cost + fees) from p where status = 'open'), 0)::numeric as open_cost,
  (select count(*) from p where status = 'settled' and won)::int as wins,
  (select count(*) from p where (status = 'settled' and not won) or status = 'stopped')::int as losses,
  (select count(*) from p where status = 'stopped')::int as stopped,
  coalesce((select sum(pnl) from p where status <> 'open'), 0)::numeric as pnl,
  coalesce((select sum(fees) + coalesce(sum(exit_fees), 0) from p), 0)::numeric as fees_paid,
  -- winstpercentage dat nodig is om quitte te spelen = gemiddelde betaalde prijs per aandeel (incl. kosten)
  (select case when sum(shares) > 0 then sum(cost + fees) / sum(shares) end from p)::numeric as breakeven;
grant select on public.pm_hp_stats to anon, authenticated, service_role;

select cron.unschedule('pm-hp') where exists (select 1 from cron.job where jobname = 'pm-hp');
select cron.schedule('pm-hp', '* * * * *', $$
  select net.http_post(url := 'https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-xarb?job=hp',
    headers := jsonb_build_object('content-type','application/json','x-cron-token',(select value from public.pm_private where key='cron_token')),
    body := '{}'::jsonb, timeout_milliseconds := 90000);
$$);
