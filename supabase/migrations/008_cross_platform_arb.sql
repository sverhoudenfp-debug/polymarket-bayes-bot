-- Cross-platform arbitrage tussen Polymarket (polymarket.com) en Kalshi.
-- Alleen nieuwe pm_-objecten en extra kolommen; niets wordt verwijderd.

-- ---------------------------------------------------------------- instellingen (allemaal los aanpasbaar)
alter table public.pm_settings
  add column if not exists xa_enabled boolean not null default false,          -- strategie aan/uit
  add column if not exists xa_kill_switch boolean not null default false,      -- aparte noodstop voor cross-platform
  add column if not exists xa_max_combined numeric not null default 0.97,      -- max gecombineerde aankoopprijs per paar
  add column if not exists xa_min_roi numeric not null default 0.015,          -- min netto ROI (1,5%)
  add column if not exists xa_min_profit_per_pair numeric not null default 0.02, -- min netto winst per aandelenpaar ($)
  add column if not exists xa_safety_margin numeric not null default 0.005,    -- extra veiligheidsmarge per paar ($) bovenop de kosten
  add column if not exists xa_max_slippage numeric not null default 0.02,      -- max verschil gemiddelde prijs vs beste prijs (per paar)
  add column if not exists xa_min_pairs numeric not null default 10,           -- min uitvoerbare aandelenparen (liquiditeit)
  add column if not exists xa_max_group_usd numeric not null default 100,      -- max investering per arbitragegroep
  add column if not exists xa_max_open_groups int not null default 5,
  add column if not exists xa_max_total_usd numeric not null default 500,      -- max totaal kapitaal in open groepen
  add column if not exists xa_max_platform_usd numeric not null default 300,   -- max blootstelling per platform
  add column if not exists xa_daily_loss_limit_usd numeric not null default 50,
  add column if not exists xa_max_price_age_sec int not null default 60,       -- max ouderdom orderboekdata
  add column if not exists xa_match_min_confidence numeric not null default 0.9,
  add column if not exists xa_max_days numeric not null default 30,            -- alleen markten die binnen X dagen sluiten
  add column if not exists xa_max_deadline_diff_hours numeric not null default 24, -- max verschil in einddatum tussen platforms
  add column if not exists xa_paper_allow_ai_checked boolean not null default true, -- paper mag ook op AI-gecontroleerde (nog niet handmatig goedgekeurde) koppelingen
  add column if not exists xa_sim_delay_ms int not null default 1500,          -- gesimuleerde vertraging tussen kant A en kant B
  add column if not exists xa_ai_checks_per_run int not null default 6;        -- max AI-controles van koppelingen per ronde

-- ---------------------------------------------------------------- Kalshi-markten (cache)
create table if not exists public.pm_kalshi_markets (
  ticker text primary key,
  event_ticker text,
  series_ticker text,
  title text,
  yes_sub_title text,
  no_sub_title text,
  rules_primary text,
  rules_secondary text,
  close_time timestamptz,
  expected_expiration_time timestamptz,
  status text,
  result text,
  yes_bid numeric, yes_ask numeric, no_bid numeric, no_ask numeric,
  volume_24h numeric,
  tick_step numeric,
  fee_type text,
  fee_multiplier numeric,
  settlement_sources jsonb,
  updated_at timestamptz not null default now()
);
create index if not exists pm_kalshi_markets_close_idx on public.pm_kalshi_markets (close_time);
create index if not exists pm_kalshi_markets_series_idx on public.pm_kalshi_markets (series_ticker);

-- Kalshi-series (kostenstructuur en bronnen)
create table if not exists public.pm_kalshi_series (
  ticker text primary key,
  title text,
  category text,
  fee_type text,
  fee_multiplier numeric,
  settlement_sources jsonb,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- gekoppelde markten
create table if not exists public.pm_cross_markets (
  id bigserial primary key,
  polymarket_market_id text not null,
  kalshi_market_id text not null,
  -- 'same': Polymarket-uitkomst 1 ("YES") is hetzelfde als Kalshi YES; 'opposite': hetzelfde als Kalshi NO
  relation text check (relation in ('same','opposite')),
  matching_status text not null default 'candidate'
    check (matching_status in ('candidate','ai_checked','approved','rejected','expired')),
  matching_confidence numeric,
  matching_score numeric,              -- tekst-overeenkomst (voorselectie, geen AI)
  matching_reason text,
  contract_validation jsonb,           -- per punt: gebeurtenis, uitkomst, deadline, meetmethode, bron, uitzonderingen
  pm_question text,
  kalshi_title text,
  pm_end timestamptz,
  kalshi_close timestamptz,
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (polymarket_market_id, kalshi_market_id)
);
create index if not exists pm_cross_markets_status on public.pm_cross_markets (matching_status);

-- ---------------------------------------------------------------- prijzen per platform (orderboek-snapshots)
create table if not exists public.pm_cross_prices (
  id bigserial primary key,
  cross_market_id bigint not null references public.pm_cross_markets(id) on delete cascade,
  platform text not null check (platform in ('polymarket','kalshi')),
  yes_bid numeric, yes_ask numeric, no_bid numeric, no_ask numeric,
  orderbook_data jsonb,
  liquidity numeric,                   -- aantal aandelen aan de ask-kant binnen 5 cent van de beste prijs
  observed_at timestamptz not null default now()
);
create index if not exists pm_cross_prices_market on public.pm_cross_prices (cross_market_id, observed_at desc);

-- ---------------------------------------------------------------- kansen (één rij per koppeling + strategie, wordt bijgewerkt)
create table if not exists public.pm_cross_opportunities (
  id bigserial primary key,
  key text not null unique,            -- cross_market_id|strategy  → voorkomt dubbele kansen
  cross_market_id bigint references public.pm_cross_markets(id) on delete cascade,
  strategy text not null,              -- pm_yes_k_no | pm_no_k_yes | pm_yes_k_yes | pm_no_k_no | pm_internal | kalshi_internal
  polymarket_side text,
  kalshi_side text,
  polymarket_price numeric,            -- gemiddelde uitvoerbare prijs
  kalshi_price numeric,
  best_polymarket_price numeric,
  best_kalshi_price numeric,
  combined_price numeric,              -- gemiddelde prijs per paar (zonder kosten)
  max_combined numeric,
  executable_quantity numeric,         -- aantal aandelenparen
  total_cost numeric,
  fees_polymarket numeric,
  fees_kalshi numeric,
  estimated_fees numeric,
  slippage numeric,                    -- per paar
  safety_margin numeric,               -- totaal
  gross_profit numeric,
  net_profit numeric,
  net_profit_per_pair numeric,
  net_roi numeric,
  liquidity_polymarket numeric,
  liquidity_kalshi numeric,
  decision text not null default 'rejected' check (decision in ('approved','rejected')),
  reasons text[] not null default '{}',
  status text not null default 'seen' check (status in ('seen','acted','expired')),
  price_age_sec numeric,
  times_seen int not null default 1,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
create index if not exists pm_cross_opp_seen on public.pm_cross_opportunities (last_seen desc);
create index if not exists pm_cross_opp_market on public.pm_cross_opportunities (cross_market_id);

-- ---------------------------------------------------------------- uitvoering (state machine per groep)
create table if not exists public.pm_cross_execution (
  group_id text primary key,
  opportunity_id bigint references public.pm_cross_opportunities(id) on delete set null,
  cross_market_id bigint references public.pm_cross_markets(id) on delete set null,
  mode text not null default 'paper' check (mode in ('paper','live')),
  execution_status text not null default 'detected' check (execution_status in
    ('detected','validated','ready','leg_a_pending','leg_a_filled','leg_b_pending','hedged',
     'partially_filled','unhedged','failed','expired','settled')),
  leg_a_platform text, leg_b_platform text,
  leg_a_status text, leg_b_status text,
  planned_pairs numeric,
  hedged_pairs numeric,
  unhedged_shares numeric not null default 0,
  unhedged_platform text,
  total_cost numeric,
  total_fees numeric,
  expected_payout numeric,
  pnl numeric,
  error_message text,
  retry_count int not null default 0,
  log jsonb not null default '[]',     -- elke statusovergang met tijd
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  settled_at timestamptz
);
create index if not exists pm_cross_exec_status on public.pm_cross_execution (execution_status);
-- per kans maximaal één lopende groep tegelijk (dubbele-trade-preventie)
create unique index if not exists pm_cross_exec_one_active on public.pm_cross_execution (opportunity_id)
  where execution_status not in ('settled','failed','expired');

-- ---------------------------------------------------------------- posities per platform
create table if not exists public.pm_cross_trades (
  id bigserial primary key,
  group_id text not null references public.pm_cross_execution(group_id) on delete cascade,
  opportunity_id bigint references public.pm_cross_opportunities(id) on delete set null,
  leg text not null check (leg in ('a','b','unwind')),
  platform text not null check (platform in ('polymarket','kalshi')),
  market_id text not null,
  side text not null check (side in ('yes','no')),
  action text not null default 'buy' check (action in ('buy','sell')),
  entry_price numeric,                 -- gemiddelde vulprijs
  limit_price numeric,
  requested_shares numeric,
  shares numeric not null default 0,   -- daadwerkelijk gevuld
  stake numeric not null default 0,
  fees numeric not null default 0,
  fill_status text not null default 'pending' check (fill_status in ('pending','filled','partial','failed')),
  payout numeric,
  pnl numeric,
  status text not null default 'open' check (status in ('open','settled','closed')),
  created_at timestamptz not null default now(),
  settled_at timestamptz,
  unique (group_id, leg)
);
create index if not exists pm_cross_trades_status on public.pm_cross_trades (status);

-- ---------------------------------------------------------------- locks (voorkomt dat dezelfde job twee keer tegelijk draait)
create table if not exists public.pm_locks (
  job text primary key,
  until timestamptz not null
);
create or replace function public.pm_try_lock(p_job text, p_seconds int) returns boolean
language plpgsql security definer set search_path = public as $$
declare ok boolean;
begin
  insert into pm_locks (job, until) values (p_job, now() + make_interval(secs => p_seconds))
  on conflict (job) do update set until = excluded.until where pm_locks.until < now()
  returning true into ok;
  return coalesce(ok, false);
end $$;
create or replace function public.pm_unlock(p_job text) returns void
language sql security definer set search_path = public as $$ delete from pm_locks where job = p_job; $$;
revoke execute on function public.pm_try_lock(text, int) from public, anon, authenticated;
revoke execute on function public.pm_unlock(text) from public, anon, authenticated;
grant execute on function public.pm_try_lock(text, int) to service_role;
grant execute on function public.pm_unlock(text) to service_role;

-- ---------------------------------------------------------------- prestaties
create or replace view public.pm_cross_stats with (security_invoker = on) as
select
  (select count(*) from pm_cross_opportunities)::int as opportunities,
  (select count(*) from pm_cross_opportunities where decision = 'approved')::int as approved,
  (select count(*) from pm_cross_opportunities where decision = 'approved' and status <> 'acted')::int as missed,
  (select count(*) from pm_cross_execution)::int as groups,
  (select count(*) from pm_cross_execution where execution_status in ('hedged','settled') and unhedged_shares = 0)::int as success,
  (select count(*) from pm_cross_execution where execution_status in ('failed','partially_filled','unhedged'))::int as failed,
  (select count(*) from pm_cross_execution where execution_status not in ('settled','failed','expired'))::int as open_groups,
  (select coalesce(sum(expected_payout - total_cost), 0) from pm_cross_execution where execution_status not in ('failed','expired'))::numeric as gross_expected,
  (select coalesce(sum(expected_payout - total_cost - total_fees), 0) from pm_cross_execution where execution_status not in ('failed','expired'))::numeric as net_expected,
  (select coalesce(sum(pnl), 0) from pm_cross_execution where execution_status = 'settled')::numeric as net_realized,
  (select coalesce(sum(total_cost + total_fees), 0) from pm_cross_execution where execution_status = 'settled')::numeric as invested_settled,
  (select count(*) from pm_cross_markets where matching_status in ('ai_checked','approved'))::int as matched,
  (select count(*) from pm_cross_markets where matching_status = 'candidate')::int as candidates,
  (select count(*) from pm_kalshi_markets)::int as kalshi_markets;
grant select on public.pm_cross_stats to anon, authenticated, service_role;

-- ---------------------------------------------------------------- beveiliging: dashboard mag alleen lezen
alter table public.pm_kalshi_markets      enable row level security;
alter table public.pm_kalshi_series       enable row level security;
alter table public.pm_cross_markets       enable row level security;
alter table public.pm_cross_prices        enable row level security;
alter table public.pm_cross_opportunities enable row level security;
alter table public.pm_cross_execution     enable row level security;
alter table public.pm_cross_trades        enable row level security;
alter table public.pm_locks               enable row level security;
create policy "pm read kalshi markets" on public.pm_kalshi_markets      for select to anon, authenticated using (true);
create policy "pm read kalshi series"  on public.pm_kalshi_series       for select to anon, authenticated using (true);
create policy "pm read cross markets"  on public.pm_cross_markets       for select to anon, authenticated using (true);
create policy "pm read cross prices"   on public.pm_cross_prices        for select to anon, authenticated using (true);
create policy "pm read cross opps"     on public.pm_cross_opportunities for select to anon, authenticated using (true);
create policy "pm read cross exec"     on public.pm_cross_execution     for select to anon, authenticated using (true);
create policy "pm read cross trades"   on public.pm_cross_trades        for select to anon, authenticated using (true);
-- pm_locks: geen leesregel (alleen de bot)
