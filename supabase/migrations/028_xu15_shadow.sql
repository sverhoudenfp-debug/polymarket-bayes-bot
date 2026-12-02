-- Strategie 6 (15 min): schaduwteller. Noteert gaten die de bot maar 1 keer zag (en dus niet kocht) en rekent uit
-- wat kopen had opgeleverd: A = tegen de prijs bij het zien (optimistisch), B = tegen de orderboeken ±1 s later (realistisch).
-- Raakt het testsaldo niet aan.
create table if not exists public.pm_xu15_shadow (
  id bigserial primary key,
  round_id bigint not null references public.pm_xu15_rounds(id) on delete cascade,
  asset text not null,
  start_ts timestamptz not null,
  seen_at timestamptz not null,
  check_at timestamptz not null,
  gap_ms int,
  combo text not null,
  pm_side text not null,
  k_side text not null,
  seen_combined numeric,
  seen_net_per_pair numeric,
  pm_book_age_ms int,
  a_pairs numeric, a_cost numeric, a_net numeric,
  b_pairs numeric, b_cost numeric, b_net numeric,
  outcome text,           -- vol | deels | weg
  b_note text,
  pm_winner text, k_result text,
  a_pnl numeric, b_pnl numeric,
  settled_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists pm_xu15_shadow_seen on public.pm_xu15_shadow (seen_at desc);
create index if not exists pm_xu15_shadow_open on public.pm_xu15_shadow (settled_at) where settled_at is null;
alter table public.pm_xu15_shadow enable row level security;
drop policy if exists pm_xu15_shadow_read on public.pm_xu15_shadow;
create policy pm_xu15_shadow_read on public.pm_xu15_shadow for select to anon, authenticated using (true);
grant select on public.pm_xu15_shadow to anon, authenticated;

create or replace view public.pm_xu15_shadow_stats with (security_invoker = true) as
select
  count(*)::int as seen,
  count(*) filter (where outcome = 'vol')::int as full_ok,
  count(*) filter (where outcome = 'deels')::int as partial,
  count(*) filter (where outcome = 'weg')::int as gone,
  count(*) filter (where settled_at is not null)::int as settled,
  coalesce(sum(a_pnl), 0) as a_pnl,
  coalesce(sum(b_pnl), 0) as b_pnl,
  coalesce(sum(a_net) filter (where settled_at is null), 0) as a_open,
  coalesce(sum(b_net) filter (where settled_at is null), 0) as b_open,
  coalesce(sum(a_cost) filter (where a_pairs > 0), 0) as a_invested,
  min(seen_at) as since
from public.pm_xu15_shadow;
grant select on public.pm_xu15_shadow_stats to anon, authenticated, service_role;
