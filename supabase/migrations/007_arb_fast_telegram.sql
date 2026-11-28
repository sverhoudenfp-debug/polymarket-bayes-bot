-- Teamnamen-markten, arbitrage tussen markten, koerssprongen, snelle ronde en Telegram

alter table public.pm_settings
  add column if not exists arb_enabled boolean not null default true,
  add column if not exists arb_margin numeric not null default 0.03,        -- min. gegarandeerde winst per $1
  add column if not exists arb_stake_usd numeric not null default 20,       -- inzet per arbitrage-kans
  add column if not exists arb_max_open int not null default 5,             -- max. open arbitrage-posities
  add column if not exists jump_threshold numeric not null default 0.05,    -- koerssprong vanaf 5 punten
  add column if not exists fast_hours int not null default 24,              -- snelle ronde voor markten die binnen 24u sluiten
  add column if not exists telegram_enabled boolean not null default true,
  add column if not exists daily_report_hour_utc int not null default 14;   -- 14:00 UTC = 09:00 New York

alter table public.pm_markets
  add column if not exists outcome_yes text,      -- label van de eerste uitkomst ("Yes" of bv. een teamnaam)
  add column if not exists outcome_no text,
  add column if not exists neg_risk boolean not null default false,
  add column if not exists prev_price numeric,     -- prijs bij de vorige meting
  add column if not exists jump_at timestamptz;    -- laatste koerssprong

alter table public.pm_trades
  add column if not exists strategy text not null default 'news' check (strategy in ('news','arb')),
  add column if not exists group_id text;          -- trades die samen één arbitrage vormen

create index if not exists pm_trades_group on public.pm_trades (group_id);

-- Gevonden rekenfouten tussen markten
create table if not exists public.pm_arb (
  key text primary key,                 -- unieke sleutel per kans
  event_slug text,
  kind text not null,                   -- 'sum' (uitkomsten tellen niet op tot 100%) | 'ladder' (drempels kloppen niet)
  description text not null,
  edge numeric not null,                -- gegarandeerde winst per $1 inzet
  legs jsonb not null,
  acted boolean not null default false,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
create index if not exists pm_arb_seen on public.pm_arb (last_seen desc);
alter table public.pm_arb enable row level security;
create policy "pm read arb" on public.pm_arb for select to anon, authenticated using (true);

-- Trade-totalen apart per strategie
create or replace view public.pm_trade_stats with (security_invoker = on) as
select
  coalesce(sum(pnl_usd) filter (where status <> 'open'), 0)::numeric as realized,
  (count(*) filter (where status <> 'open'))::int as closed,
  (count(*) filter (where status <> 'open' and pnl_usd > 0))::int as wins,
  (count(*) filter (where status = 'open'))::int as open,
  coalesce(sum(pnl_usd) filter (where status <> 'open' and strategy = 'arb'), 0)::numeric as realized_arb,
  coalesce(sum(pnl_usd) filter (where status <> 'open' and strategy = 'news'), 0)::numeric as realized_news
from public.pm_trades;
grant select on public.pm_trade_stats to anon, authenticated, service_role;

-- AI-kosten sinds een moment (voor het dagoverzicht)
create or replace function public.pm_ai_spent_since(since timestamptz) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(sum(cost_usd), 0) from pm_ai_usage where created_at >= since;
$$;
revoke execute on function public.pm_ai_spent_since(timestamptz) from public, anon, authenticated;
grant execute on function public.pm_ai_spent_since(timestamptz) to service_role;
