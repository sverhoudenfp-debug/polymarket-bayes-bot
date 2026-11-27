-- Polymarket Bayes Bot — alle tabellen beginnen met pm_ zodat ze los staan van de tradingbot

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Instellingen (één rij)
create table if not exists public.pm_settings (
  id int primary key default 1 check (id = 1),
  mode text not null default 'paper' check (mode in ('paper','live')),
  kill_switch boolean not null default false,      -- noodstop: niets meer openen
  bankroll_usd numeric not null default 1000,      -- nep-startkapitaal
  max_stake_usd numeric not null default 25,       -- max per trade
  max_open_trades int not null default 10,
  daily_loss_limit_usd numeric not null default 100,
  min_edge numeric not null default 0.08,          -- min. verschil tussen onze kans en de prijs
  kelly_fraction numeric not null default 0.25,    -- kwart-Kelly
  min_liquidity numeric not null default 2000,
  max_liquidity numeric not null default 250000,   -- kleine/middelgrote markten
  max_days_to_end int not null default 45,
  markets_to_watch int not null default 25,
  news_max_age_hours int not null default 6,
  ai_model text not null default 'claude-haiku-5-5',
  max_ai_calls_per_day int not null default 400,   -- kostenplafond AI
  updated_at timestamptz not null default now()
);
insert into public.pm_settings (id) values (1) on conflict do nothing;

-- Markten die de bot volgt
create table if not exists public.pm_markets (
  id text primary key,                 -- Polymarket market id
  slug text,
  event_slug text,
  question text not null,
  description text,
  search_query text,                   -- zoekterm voor nieuws
  end_date timestamptz,
  liquidity numeric,
  volume numeric,
  yes_token_id text,
  no_token_id text,
  yes_price numeric,                   -- huidige kans op "Yes"
  best_bid numeric,
  best_ask numeric,
  watching boolean not null default true,
  closed boolean not null default false,
  resolved_outcome text check (resolved_outcome in ('yes','no')),
  first_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Prijsgeschiedenis
create table if not exists public.pm_prices (
  id bigserial primary key,
  market_id text not null references public.pm_markets(id) on delete cascade,
  yes_price numeric not null,
  captured_at timestamptz not null default now()
);
create index if not exists pm_prices_market_time on public.pm_prices (market_id, captured_at desc);

-- Nieuwsberichten
create table if not exists public.pm_news (
  id bigserial primary key,
  market_id text not null references public.pm_markets(id) on delete cascade,
  title text not null,
  url text not null,
  source text,
  published_at timestamptz,
  fetched_at timestamptz not null default now(),
  evaluated boolean not null default false,
  unique (market_id, url)
);
create index if not exists pm_news_pending on public.pm_news (evaluated, fetched_at);

-- Bayes-inschattingen
create table if not exists public.pm_evaluations (
  id bigserial primary key,
  market_id text not null references public.pm_markets(id) on delete cascade,
  news_id bigint references public.pm_news(id) on delete set null,
  relevant boolean not null,
  priced_in boolean not null default false,
  prior numeric not null,              -- marktprijs op moment van nieuws
  likelihood_ratio numeric not null,   -- sterkte van het bewijs
  posterior numeric not null,          -- onze nieuwe kans
  edge numeric not null,               -- posterior - prior
  reasoning text,
  model text,
  acted boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists pm_eval_market_time on public.pm_evaluations (market_id, created_at desc);

-- Trades (paper of live)
create table if not exists public.pm_trades (
  id bigserial primary key,
  market_id text not null references public.pm_markets(id) on delete cascade,
  evaluation_id bigint references public.pm_evaluations(id) on delete set null,
  mode text not null default 'paper' check (mode in ('paper','live')),
  side text not null check (side in ('yes','no')),
  entry_price numeric not null,        -- prijs per share van de gekozen kant
  target_price numeric not null,       -- onze verwachte "eerlijke" prijs
  stake_usd numeric not null,
  shares numeric not null,
  status text not null default 'open' check (status in ('open','won','lost','closed')),
  exit_price numeric,
  pnl_usd numeric,
  exit_reason text,
  opened_at timestamptz not null default now(),
  closed_at timestamptz
);
create index if not exists pm_trades_status on public.pm_trades (status);
create index if not exists pm_trades_market on public.pm_trades (market_id);
create index if not exists pm_eval_news on public.pm_evaluations (news_id);

-- Logboek van runs
create table if not exists public.pm_runs (
  id bigserial primary key,
  job text not null,
  ok boolean not null,
  message text,
  created_at timestamptz not null default now()
);

-- Privé-tabel voor het cron-wachtwoord (geen policies = alleen service role)
create table if not exists public.pm_private (
  key text primary key,
  value text not null
);
insert into public.pm_private (key, value)
values ('cron_token', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict do nothing;

-- Beveiliging: alles dicht, dashboard mag alleen lezen
alter table public.pm_settings    enable row level security;
alter table public.pm_markets     enable row level security;
alter table public.pm_prices      enable row level security;
alter table public.pm_news        enable row level security;
alter table public.pm_evaluations enable row level security;
alter table public.pm_trades      enable row level security;
alter table public.pm_runs        enable row level security;
alter table public.pm_private     enable row level security;

create policy "pm read settings"    on public.pm_settings    for select to anon, authenticated using (true);
create policy "pm read markets"     on public.pm_markets     for select to anon, authenticated using (true);
create policy "pm read prices"      on public.pm_prices      for select to anon, authenticated using (true);
create policy "pm read news"        on public.pm_news        for select to anon, authenticated using (true);
create policy "pm read evaluations" on public.pm_evaluations for select to anon, authenticated using (true);
create policy "pm read trades"      on public.pm_trades      for select to anon, authenticated using (true);
create policy "pm read runs"        on public.pm_runs        for select to anon, authenticated using (true);
