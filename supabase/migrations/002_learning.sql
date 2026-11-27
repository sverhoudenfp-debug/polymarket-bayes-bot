-- Fase "slimmer": meer bronnen, diepe analyse, leren en een dagbudget in dollars

alter table public.pm_settings
  add column if not exists daily_ai_budget_usd numeric not null default 2.0,
  add column if not exists deep_model text not null default 'claude-sonnet-5-5',
  add column if not exists deep_threshold numeric not null default 0.6,   -- deel van min_edge waarboven de diepe analyse start
  add column if not exists deep_budget_share numeric not null default 0.6, -- max. deel van het budget voor diepe analyses
  add column if not exists learning_enabled boolean not null default true;
update public.pm_settings set markets_to_watch = 40 where id = 1 and markets_to_watch = 25;

alter table public.pm_markets
  add column if not exists category text,
  add column if not exists search_queries text[];

alter table public.pm_news
  add column if not exists source_type text not null default 'google',
  add column if not exists title_key text,
  add column if not exists snippet text;
create unique index if not exists pm_news_market_title on public.pm_news (market_id, title_key);

alter table public.pm_evaluations
  add column if not exists category text,
  add column if not exists stage text not null default 'screen' check (stage in ('screen','deep')),
  add column if not exists raw_lr numeric,      -- wat de AI zei, vóór bijsturing
  add column if not exists k_used numeric,      -- geleerde demping op dat moment
  add column if not exists price_1h numeric,    -- marktprijs 1 uur later
  add column if not exists price_6h numeric,    -- marktprijs 6 uur later
  add column if not exists outcome numeric,     -- 1 = Yes, 0 = No (na afloop)
  add column if not exists cost_usd numeric;

-- AI-kosten per aanroep
create table if not exists public.pm_ai_usage (
  id bigserial primary key,
  model text not null,
  purpose text not null,
  input_tokens int not null,
  output_tokens int not null,
  cost_usd numeric not null,
  created_at timestamptz not null default now()
);
create index if not exists pm_ai_usage_time on public.pm_ai_usage (created_at);

-- Wat de bot per categorie geleerd heeft
create table if not exists public.pm_calibration (
  category text primary key,
  k numeric not null default 1,          -- 1 = AI vertrouwen zoals hij is, <1 = dempen, >1 = versterken
  n int not null default 0,              -- aantal gebruikte voorbeelden
  hit_rate numeric,                      -- hoe vaak de markt de kant op ging die wij voorspelden
  err_bot numeric,                       -- gemiddelde fout van de bot
  err_market numeric,                    -- gemiddelde fout als je gewoon de marktprijs had aangehouden
  min_edge numeric,                      -- geleerde drempel voor deze categorie
  trades_n int not null default 0,
  roi numeric,
  updated_at timestamptz not null default now()
);

-- Lessen die de AI uit eigen fouten trekt
create table if not exists public.pm_lessons (
  id bigserial primary key,
  category text not null,
  lesson text not null,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.pm_ai_usage    enable row level security;
alter table public.pm_calibration enable row level security;
alter table public.pm_lessons     enable row level security;
create policy "pm read ai usage"   on public.pm_ai_usage    for select to anon, authenticated using (true);
create policy "pm read calibration" on public.pm_calibration for select to anon, authenticated using (true);
create policy "pm read lessons"    on public.pm_lessons     for select to anon, authenticated using (true);
