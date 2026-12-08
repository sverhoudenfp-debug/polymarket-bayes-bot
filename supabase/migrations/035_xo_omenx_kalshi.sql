-- Strategie 11 (TEST): OmenX ↔ Kalshi 15 min Up/Down, paper. pm_* = OmenX (pm_slug = marketId, pm_market_id = eventId,
-- pm_fee_rate = taker 0,004, pm_open_price = OmenX-startprijs), k_* = Kalshi. ANDERE prijsbron (Chainlink vs CF Benchmarks):
-- bewust zonder startprijscontrole, uitslag-verschillen worden bijgehouden.
-- Vervangt het OmenX-meekijken: de cron pm-omx stopt; de verzamelde gegevens (pm_omx_ticks) blijven bewaard.
create table if not exists public.pm_xo_rounds (
  id bigserial primary key,
  asset text not null,
  start_ts timestamptz not null,
  end_ts timestamptz not null,
  pm_slug text, pm_market_id text, pm_fee_rate numeric, pm_open_price numeric, k_fee_multiplier numeric,
  k_ticker text, k_target numeric, k_open timestamptz, k_close timestamptz,
  status text not null default 'watching' check (status in ('watching', 'entered', 'settled', 'no_trade')),
  mode text not null default 'paper' check (mode = 'paper'),
  fills jsonb not null default '[]'::jsonb,
  pairs numeric, invested numeric, fees numeric, net_expected numeric, first_entry_at timestamptz,
  best_combined_seen numeric, max_gap_pct numeric,
  pm_winner text check (pm_winner in ('up', 'down')), k_result text check (k_result in ('yes', 'no')), mismatch boolean,
  payout numeric, pnl numeric, settled_at timestamptz,
  note text, audit jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  constraint pm_xo_rounds_asset_start unique (asset, start_ts)
);
create index if not exists pm_xo_rounds_start on public.pm_xo_rounds (start_ts desc);
create index if not exists pm_xo_rounds_status on public.pm_xo_rounds (status);
alter table public.pm_xo_rounds enable row level security;
drop policy if exists pm_xo_rounds_read on public.pm_xo_rounds;
create policy pm_xo_rounds_read on public.pm_xo_rounds for select to anon, authenticated using (true);
grant select on public.pm_xo_rounds to anon, authenticated;

create table if not exists public.pm_xo_ticks (
  id bigserial primary key,
  round_id bigint not null references public.pm_xo_rounds(id) on delete cascade,
  ts timestamptz not null default now(),
  pm_up_ask numeric, pm_down_ask numeric, k_yes_ask numeric, k_no_ask numeric, c_up_no numeric, c_down_yes numeric, spot numeric
);
create index if not exists pm_xo_ticks_round on public.pm_xo_ticks (round_id, id);
create index if not exists pm_xo_ticks_ts on public.pm_xo_ticks (ts);
alter table public.pm_xo_ticks enable row level security;
drop policy if exists pm_xo_ticks_read on public.pm_xo_ticks;
create policy pm_xo_ticks_read on public.pm_xo_ticks for select to anon, authenticated using (true);
grant select on public.pm_xo_ticks to anon, authenticated;

alter table public.pm_settings
  add column if not exists xo_enabled boolean not null default true,
  add column if not exists xo_kill_switch boolean not null default false,
  add column if not exists xo_bankroll numeric not null default 100,
  add column if not exists xo_reset_at timestamptz not null default now(),
  add column if not exists xo_assets text[] not null default array['btc','eth','sol'];

create or replace view public.pm_xo_stats with (security_invoker = on) as
with st as (select max(xo_reset_at) as reset_at, max(xo_bankroll) as bankroll from public.pm_settings),
r as (select x.* from public.pm_xo_rounds x, st where x.start_ts >= st.reset_at)
select (select reset_at from st) as reset_at, (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce((select sum(pnl) from r where status = 'settled'), 0)
    - coalesce((select sum(invested) from r where status = 'entered'), 0)::numeric as cash_free,
  (select bankroll from st) + coalesce((select sum(pnl) from r where status = 'settled'), 0)::numeric as balance,
  (select count(*) from r)::int as rounds,
  (select count(*) from r where status in ('entered', 'settled'))::int as traded,
  (select count(*) from r where status = 'entered')::int as open_rounds,
  (select count(*) from r where status = 'settled')::int as settled,
  (select count(*) from r where status = 'settled' and pnl > 0)::int as wins,
  (select count(*) from r where status = 'settled' and pnl < 0)::int as losses,
  coalesce((select sum(pnl) from r where status = 'settled'), 0)::numeric as pnl,
  coalesce((select sum(net_expected) from r where status = 'entered'), 0)::numeric as expected_open,
  coalesce((select sum(invested) from r where status = 'settled'), 0)::numeric as invested_settled,
  coalesce((select sum(fees) from r where status in ('entered', 'settled')), 0)::numeric as fees_paid,
  coalesce((select sum(pairs) from r where status in ('entered', 'settled')), 0)::numeric as pairs,
  (select sum(invested) / nullif(sum(pairs), 0) from r where status in ('entered', 'settled'))::numeric as avg_all_in,
  (select min(best_combined_seen) from r)::numeric as best_combined,
  (select count(*) from public.pm_xo_rounds where pm_winner is not null and k_result is not null)::int as compared,
  (select count(*) from public.pm_xo_rounds where mismatch)::int as mismatches,
  (select count(*) from r where status = 'settled' and mismatch)::int as mismatches_traded;
grant select on public.pm_xo_stats to anon, authenticated, service_role;

create or replace view public.pm_xo_asset_stats with (security_invoker = on) as
select r.asset,
  count(*) filter (where r.status in ('entered', 'settled'))::int as traded,
  coalesce(sum(r.pnl) filter (where r.status = 'settled'), 0)::numeric as pnl,
  min(r.best_combined_seen)::numeric as best_combined,
  count(*) filter (where r.mismatch)::int as mismatches,
  count(*) filter (where r.pm_winner is not null and r.k_result is not null)::int as compared
from public.pm_xo_rounds r, public.pm_settings s
where r.start_ts >= s.xo_reset_at
group by r.asset;
grant select on public.pm_xo_asset_stats to anon, authenticated, service_role;

select cron.unschedule('pm-xo') where exists (select 1 from cron.job where jobname = 'pm-xo');
select cron.schedule('pm-xo', '* * * * *', $$
  select net.http_post(url := 'https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-xarb?job=xo',
    headers := jsonb_build_object('content-type','application/json','x-cron-token',(select value from public.pm_private where key='cron_token')),
    body := '{}'::jsonb, timeout_milliseconds := 90000);
$$);

-- OmenX meekijken stopt (vervangen door strategie 11); tabel pm_omx_ticks blijft bestaan.
select cron.unschedule('pm-omx') where exists (select 1 from cron.job where jobname = 'pm-omx');
