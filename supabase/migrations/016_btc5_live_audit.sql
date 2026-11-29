-- BTC 5-min: bewijs per aankoop (orderboekniveaus), regelcontrole per ronde en live koersgeschiedenis voor het dashboard.
alter table public.pm_btc5_rounds
  add column if not exists target_price numeric,
  add column if not exists first_levels jsonb,
  add column if not exists second_levels jsonb,
  add column if not exists book_first jsonb,
  add column if not exists book_second jsonb,
  add column if not exists min_net_used numeric,
  add column if not exists safety_used numeric,
  add column if not exists resolution text,
  add column if not exists audit jsonb;

create table if not exists public.pm_btc5_ticks (
  id bigserial primary key,
  slug text not null,
  ts timestamptz not null default now(),
  phase text,
  up_ask numeric, down_ask numeric, up_bid numeric, down_bid numeric
);
create index if not exists pm_btc5_ticks_slug_ts on public.pm_btc5_ticks (slug, ts);
create index if not exists pm_btc5_ticks_ts on public.pm_btc5_ticks (ts);
alter table public.pm_btc5_ticks enable row level security;
create policy "pm read btc5 ticks" on public.pm_btc5_ticks for select to anon, authenticated using (true);
