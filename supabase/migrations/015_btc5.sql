-- BTC 5-minuten Up/Down strategie (alleen Polymarket, alleen paper).
-- Cross-platform arbitrage gaat uit (keuze eigenaar 29 nov 2026); alle data, trades en de open groep blijven bewaard
-- en worden nog gewoon afgewikkeld.

alter table public.pm_settings
  add column if not exists btc5_enabled boolean not null default true,
  add column if not exists btc5_kill_switch boolean not null default false,
  add column if not exists btc5_stake_usd numeric not null default 10,
  add column if not exists btc5_min_net_per_pair numeric not null default 0.02,
  add column if not exists btc5_safety_margin numeric not null default 0.005,
  add column if not exists btc5_first_side text not null default 'cheapest' check (btc5_first_side in ('cheapest', 'up', 'down', 'alternate')),
  add column if not exists btc5_max_first_price numeric not null default 0.6,
  add column if not exists btc5_entry_window_sec int not null default 60,
  add column if not exists btc5_stop_before_end_sec int not null default 10;
update public.pm_settings set xa_enabled = false;

create table if not exists public.pm_btc5_rounds (
  id bigserial primary key,
  slug text not null unique,
  start_ts timestamptz not null unique,
  end_ts timestamptz not null,
  market_id text,
  question text,
  mode text not null default 'paper' check (mode = 'paper'),           -- deze strategie kan in de database nooit live zijn
  status text not null check (status in ('waiting', 'first_filled', 'hedged', 'unhedged', 'skipped', 'settled')),
  fee_rate numeric,
  first_side text check (first_side in ('up', 'down')),
  first_shares numeric, first_avg numeric, first_cost numeric, first_fees numeric, first_at timestamptz,
  second_side text check (second_side in ('up', 'down')),
  second_shares numeric, second_avg numeric, second_cost numeric, second_fees numeric, second_at timestamptz,
  combined_avg numeric, net_expected numeric,
  best_opp_seen numeric,                                                 -- laagste prijs van de andere kant tijdens de ronde
  was_hedged boolean, winner text check (winner in ('up', 'down')), payout numeric, pnl numeric, settled_at timestamptz,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- regel 1 en 3: tweede kant is altijd de andere kant van dezelfde markt, met exact evenveel aandelen
  constraint pm_btc5_equal_shares check (second_shares is null or second_shares = first_shares),
  constraint pm_btc5_opposite check (second_side is null or second_side <> first_side)
);
create index if not exists pm_btc5_rounds_status on public.pm_btc5_rounds (status, end_ts);
alter table public.pm_btc5_rounds enable row level security;
create policy "pm read btc5 rounds" on public.pm_btc5_rounds for select to anon, authenticated using (true);

create or replace view public.pm_btc5_stats with (security_invoker = on) as
select
  count(*)::int as rounds,
  count(*) filter (where status = 'skipped')::int as skipped,
  count(*) filter (where first_side is not null)::int as entered,
  count(*) filter (where status = 'hedged' or (status = 'settled' and was_hedged))::int as hedged,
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
from public.pm_btc5_rounds;
grant select on public.pm_btc5_stats to anon, authenticated, service_role;

-- elke minuut; de taak loopt zelf ±55 seconden en controleert de prijzen elke ±2 seconden
select cron.schedule('pm-btc5', '* * * * *', $$
  select net.http_post(url := 'https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-xarb?job=btc5',
    headers := jsonb_build_object('content-type','application/json','x-cron-token',(select value from public.pm_private where key='cron_token')),
    body := '{}'::jsonb, timeout_milliseconds := 90000);
$$);
