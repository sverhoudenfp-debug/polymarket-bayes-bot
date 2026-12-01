-- Strategie 6 · deel 2: alle markten (geen sport, ≤ 48 uur) Polymarket US ↔ Kalshi (alleen paper, eigen $100).
-- Strategie 1 en 2 (Up/Down 5 en 15 min) zijn gestopt: cron pm-btc5 is uitgezet, alle gegevens blijven bewaard.
-- Grafiek 15 min: koers per seconde (CF Benchmarks-index) bij elke prijscontrole.

alter table public.pm_xc15_ticks add column if not exists spot numeric;
alter table public.pm_xu15_ticks add column if not exists spot numeric;

-- gekoppelde markten (regels per markt nagelopen, geen AI)
create table if not exists public.pm_us_pairs (
  id bigserial primary key,
  us_slug text not null, k_ticker text not null, k_event text, kind text, asset text, label text,
  us_question text, k_title text, us_end timestamptz, k_close timestamptz,
  relation text check (relation in ('same', 'opposite')),
  checks jsonb, status text not null default 'active' check (status in ('active', 'rejected', 'expired')), reject_reason text,
  best_combined numeric, price_at timestamptz, quotes jsonb, note text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  constraint pm_us_pairs_uniq unique (us_slug, k_ticker)
);
create index if not exists pm_us_pairs_status_end on public.pm_us_pairs (status, us_end);
alter table public.pm_us_pairs enable row level security;
drop policy if exists pm_us_pairs_read on public.pm_us_pairs;
create policy pm_us_pairs_read on public.pm_us_pairs for select to anon, authenticated using (true);
grant select on public.pm_us_pairs to anon, authenticated;

-- welke Kalshi-events al zijn nagelopen (zodat elke ronde andere aan de beurt zijn)
create table if not exists public.pm_us_kevents (
  event_ticker text primary key, synced_at timestamptz not null default now(), matched int, us_markets int
);
alter table public.pm_us_kevents enable row level security;

-- overzicht van de laatste koppelronde (voor het dashboard)
create table if not exists public.pm_us_info (id int primary key, info jsonb, updated_at timestamptz not null default now());
alter table public.pm_us_info enable row level security;
drop policy if exists pm_us_info_read on public.pm_us_info;
create policy pm_us_info_read on public.pm_us_info for select to anon, authenticated using (true);
grant select on public.pm_us_info to anon, authenticated;

-- nep-arbitrages (één rij per groep, met orderboekbewijs in `fill`)
create table if not exists public.pm_us_groups (
  id bigserial primary key,
  pair_id bigint references public.pm_us_pairs(id),
  status text not null default 'open' check (status in ('open', 'settled')),
  mode text not null default 'paper' check (mode = 'paper'),
  fill jsonb not null, pairs numeric, invested numeric, fees numeric, net_expected numeric,
  us_theta numeric, k_mult numeric, us_slug text, k_ticker text, label text, us_end timestamptz,
  us_result text check (us_result in ('yes', 'no')), k_result text check (k_result in ('yes', 'no')),
  payout numeric, pnl numeric, mismatch boolean, audit jsonb, note text,
  created_at timestamptz not null default now(), settled_at timestamptz
);
create index if not exists pm_us_groups_created on public.pm_us_groups (created_at desc);
create index if not exists pm_us_groups_status on public.pm_us_groups (status);
alter table public.pm_us_groups enable row level security;
drop policy if exists pm_us_groups_read on public.pm_us_groups;
create policy pm_us_groups_read on public.pm_us_groups for select to anon, authenticated using (true);
grant select on public.pm_us_groups to anon, authenticated;

alter table public.pm_settings
  add column if not exists xus_enabled boolean not null default true,
  add column if not exists xus_kill_switch boolean not null default false,
  add column if not exists xus_bankroll numeric not null default 100,
  add column if not exists xus_reset_at timestamptz not null default now(),
  add column if not exists xus_max_combined numeric not null default 0.97,
  add column if not exists xus_min_net_per_pair numeric not null default 0.01,
  add column if not exists xus_min_roi numeric not null default 0.01,
  add column if not exists xus_safety_margin numeric not null default 0.005,
  add column if not exists xus_max_usd_per_group numeric not null default 20,
  add column if not exists xus_max_open_groups int not null default 8,
  add column if not exists xus_max_groups_per_pair int not null default 2,
  add column if not exists xus_max_hours numeric not null default 48,
  add column if not exists xus_stop_before_sec int not null default 60;

create or replace view public.pm_xus_stats with (security_invoker = on) as
with st as (select max(xus_reset_at) as reset_at, max(xus_bankroll) as bankroll from public.pm_settings),
g as (select x.* from public.pm_us_groups x, st where x.created_at >= st.reset_at)
select (select reset_at from st) as reset_at, (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce((select sum(pnl) from g where status = 'settled'), 0)::numeric as balance,
  (select bankroll from st) + coalesce((select sum(pnl) from g where status = 'settled'), 0)
    - coalesce((select sum(invested) from g where status = 'open'), 0)::numeric as cash_free,
  (select count(*) from g)::int as groups,
  (select count(*) from g where status = 'open')::int as open_groups,
  (select count(*) from g where status = 'settled')::int as settled,
  (select count(*) from g where status = 'settled' and pnl > 0)::int as wins,
  (select count(*) from g where status = 'settled' and pnl < 0)::int as losses,
  coalesce((select sum(pnl) from g where status = 'settled'), 0)::numeric as pnl,
  coalesce((select sum(net_expected) from g where status = 'open'), 0)::numeric as expected_open,
  coalesce((select sum(fees) from g), 0)::numeric as fees_paid,
  coalesce((select sum(pairs) from g), 0)::numeric as pairs,
  (select sum(invested) / nullif(sum(pairs), 0) from g)::numeric as avg_all_in,
  (select count(*) from g where mismatch)::int as mismatches,
  (select count(*) from public.pm_us_pairs where status = 'active' and us_end > now())::int as pairs_active,
  (select count(*) from public.pm_us_pairs where status = 'rejected')::int as pairs_rejected,
  (select min(best_combined) from public.pm_us_pairs where status = 'active' and us_end > now() and price_at > now() - interval '5 minutes')::numeric as best_now;
grant select on public.pm_xus_stats to anon, authenticated, service_role;

select cron.unschedule('pm-btc5') where exists (select 1 from cron.job where jobname = 'pm-btc5');
select cron.unschedule('pm-xus') where exists (select 1 from cron.job where jobname = 'pm-xus');
select cron.schedule('pm-xus', '* * * * *', $$
  select net.http_post(url := 'https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-xarb?job=xus',
    headers := jsonb_build_object('content-type','application/json','x-cron-token',(select value from public.pm_private where key='cron_token')),
    body := '{}'::jsonb, timeout_milliseconds := 90000);
$$);
