-- Sneller leren (terugblik) + live agent-activiteit

alter table public.pm_settings
  add column if not exists backtest_target int not null default 600;  -- aantal historische voorbeelden om mee te starten

alter table public.pm_markets
  add column if not exists backfilled_at timestamptz;

alter table public.pm_evaluations
  add column if not exists backtest boolean not null default false;

-- Live logboek van wat de agent doet
create table if not exists public.pm_activity (
  id bigserial primary key,
  job text not null,
  kind text not null,          -- info | search | news | check | deep | trade | learn | backtest | error
  text text not null,
  market_id text,
  url text,
  created_at timestamptz not null default now()
);
create index if not exists pm_activity_time on public.pm_activity (created_at desc);

-- Huidige status (één rij)
create table if not exists public.pm_status (
  id int primary key default 1 check (id = 1),
  busy boolean not null default false,
  job text,
  step text,
  started_at timestamptz,
  updated_at timestamptz not null default now()
);
insert into public.pm_status (id) values (1) on conflict do nothing;

alter table public.pm_activity enable row level security;
alter table public.pm_status   enable row level security;
create policy "pm read activity" on public.pm_activity for select to anon, authenticated using (true);
create policy "pm read status"   on public.pm_status   for select to anon, authenticated using (true);
