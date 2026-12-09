-- Strategie 14 (TEST): Kalshi ↔ predict.fun, alle markten behalve crypto/aandelen/sport, regels van strategie 6.
--   Koppelen via de keten predict.fun → Polymarket (door predict.fun zelf vermeld, gecontroleerd door strategie 13)
--   → Kalshi (door de AI van strategie 12 gecontroleerd: zelfde vraag, datum, meetbron en regels).
-- Plus: snellere Kalshi-zoekindex (datumfilter met index), zodat strategie 12 geen markten meer hoeft over te slaan.

-- ---------------------------------------------------------------- snellere zoekindex (strategie 12 en 14)
create index if not exists pm_kalshi_markets_end_idx
  on public.pm_kalshi_markets ((coalesce(expected_expiration_time, close_time)));

create or replace function public.pm_kalshi_match(items jsonb, max_hours numeric default 72, per int default 5)
returns table (pm_id text, ticker text, rank real, title text, yes_sub_title text, search_text text, end_ts timestamptz)
language sql stable security definer set search_path = public as $$
  select i->>'id', k.ticker, k.r, k.title, k.yes_sub_title, k.search_text, k.end_ts
  from jsonb_array_elements(items) i
  cross join lateral (
    select m.ticker, m.title, m.yes_sub_title, m.search_text,
           coalesce(m.expected_expiration_time, m.close_time) as end_ts,
           ts_rank(m.fts, to_tsquery('simple', i->>'q')) as r
    from pm_kalshi_markets m
    where coalesce(m.expected_expiration_time, m.close_time)
            between (i->>'end')::timestamptz - make_interval(secs => max_hours * 3600)
                and (i->>'end')::timestamptz + make_interval(secs => max_hours * 3600)
      and m.fts @@ to_tsquery('simple', i->>'q')
    order by r desc
    limit per
  ) k
$$;
revoke execute on function public.pm_kalshi_match(jsonb, numeric, int) from public, anon, authenticated;
grant execute on function public.pm_kalshi_match(jsonb, numeric, int) to service_role;

-- ---------------------------------------------------------------- strategie 14: tabellen
create table if not exists public.pm_xka_pairs (
  id bigserial primary key,
  pf_market_id text not null,
  kalshi_ticker text not null,
  xpa_pair_id bigint references public.pm_xpa_pairs(id) on delete set null,
  cross_market_id bigint references public.pm_cross_markets(id) on delete set null,
  relation text not null check (relation in ('same', 'opposite')),
  pf_question text, pm_question text, k_title text,
  pf_fee_bps numeric, pf_yes_index integer, pf_delay_ms integer,
  k_fee jsonb, end_ts timestamptz, tags text[],
  status text not null default 'active' check (status in ('active', 'rejected', 'closed')),
  note text, best_combined numeric, best_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (pf_market_id, kalshi_ticker)
);
create index if not exists pm_xka_pairs_status_end on public.pm_xka_pairs (status, end_ts);
alter table public.pm_xka_pairs enable row level security;
drop policy if exists pm_xka_pairs_read on public.pm_xka_pairs;
create policy pm_xka_pairs_read on public.pm_xka_pairs for select to anon, authenticated using (true);
grant select on public.pm_xka_pairs to anon, authenticated;

create table if not exists public.pm_xka_groups (
  id bigserial primary key,
  pair_id bigint not null unique references public.pm_xka_pairs(id) on delete cascade,
  status text not null default 'entered' check (status in ('entered', 'settled')),
  mode text not null default 'paper' check (mode = 'paper'),
  fills jsonb not null default '[]'::jsonb,
  pairs numeric, invested numeric, fees numeric, net_expected numeric,
  k_result text check (k_result in ('yes', 'no')), pf_result text check (pf_result in ('yes', 'no', 'tie')), mismatch boolean,
  payout numeric, pnl numeric, settled_at timestamptz, audit jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists pm_xka_groups_status on public.pm_xka_groups (status);
alter table public.pm_xka_groups enable row level security;
drop policy if exists pm_xka_groups_read on public.pm_xka_groups;
create policy pm_xka_groups_read on public.pm_xka_groups for select to anon, authenticated using (true);
grant select on public.pm_xka_groups to anon, authenticated;

alter table public.pm_settings
  add column if not exists xka_enabled boolean not null default true,
  add column if not exists xka_kill_switch boolean not null default false,
  add column if not exists xka_bankroll numeric not null default 100,
  add column if not exists xka_reset_at timestamptz not null default now(),
  add column if not exists xka_stake_pct numeric not null default 0.05,
  add column if not exists xka_big_stake_pct numeric not null default 0.10;

create or replace view public.pm_xka_stats with (security_invoker = on) as
with st as (select max(xka_reset_at) as reset_at, max(xka_bankroll) as bankroll from public.pm_settings),
g as (select x.* from public.pm_xka_groups x, st where x.created_at >= st.reset_at)
select (select reset_at from st) as reset_at, (select bankroll from st) as bankroll,
  (select bankroll from st) + coalesce((select sum(pnl) from g where status = 'settled'), 0)::numeric as balance,
  (select count(*) from public.pm_xka_pairs where status = 'active' and end_ts > now())::int as pairs_active,
  (select count(*) from public.pm_xka_pairs where status = 'rejected')::int as pairs_rejected,
  (select count(*) from public.pm_xpa_pairs where status = 'active' and end_ts > now())::int as pf_watched,
  (select min(best_combined) from public.pm_xka_pairs where status = 'active' and end_ts > now() and best_at > now() - interval '10 minutes')::numeric as best_now,
  (select count(*) from g)::int as traded,
  (select count(*) from g where status = 'entered')::int as open_groups,
  (select count(*) from g where status = 'settled')::int as settled,
  (select count(*) from g where status = 'settled' and pnl > 0)::int as wins,
  (select count(*) from g where status = 'settled' and pnl < 0)::int as losses,
  coalesce((select sum(pnl) from g where status = 'settled'), 0)::numeric as pnl,
  coalesce((select sum(net_expected) from g where status = 'entered'), 0)::numeric as expected_open,
  coalesce((select sum(fees) from g), 0)::numeric as fees_paid,
  (select count(*) from g where mismatch)::int as mismatches;
grant select on public.pm_xka_stats to anon, authenticated, service_role;

-- ---------------------------------------------------------------- live ranglijst (strategie 12, 13, 14): elke 2 s bijgewerkt
create table if not exists public.pm_live_board (
  strategy integer primary key,
  rows jsonb not null default '[]'::jsonb,
  meta jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.pm_live_board enable row level security;
drop policy if exists pm_live_board_read on public.pm_live_board;
create policy pm_live_board_read on public.pm_live_board for select to anon, authenticated using (true);
grant select on public.pm_live_board to anon, authenticated;

-- ---------------------------------------------------------------- taak
select cron.unschedule('pm-xka') where exists (select 1 from cron.job where jobname = 'pm-xka');
select cron.schedule('pm-xka', '* * * * *', $$
  select net.http_post(url := 'https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-xarb?job=xka',
    headers := jsonb_build_object('content-type','application/json','x-cron-token',(select value from public.pm_private where key='cron_token')),
    body := '{}'::jsonb, timeout_milliseconds := 90000);
$$);
