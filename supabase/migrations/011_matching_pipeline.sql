-- Slimmere koppeling Polymarket ↔ Kalshi: pijplijn met stappen, vaste afwijscategorieën en statistieken.
alter table public.pm_cross_markets
  add column if not exists stage text,               -- null (nieuw) → gated → screened → validate (of gate/screen bij afwijzing)
  add column if not exists reject_category text,     -- vaste categorie bij afwijzing (zie dashboard)
  add column if not exists market_type text,         -- winner, spread, total, tournament, crypto_above, econ, …
  add column if not exists ai_cost numeric not null default 0;
create index if not exists pm_cross_markets_queue on public.pm_cross_markets (stage, matching_score desc) where matching_status = 'candidate';

alter table public.pm_settings
  add column if not exists xa_screens_per_run int not null default 15,   -- snelle AI-checks (Haiku) per ronde
  add column if not exists xa_pm_window int not null default 300;        -- extra Polymarket-markten per ronde (roulerend)

-- statistieken van de laatste ronde en cumulatief (dashboard: Market discovery & matching)
create table if not exists public.pm_xa_discovery (
  id int primary key default 1 check (id = 1),
  last jsonb not null default '{}',
  total jsonb not null default '{}',
  updated_at timestamptz not null default now()
);
insert into public.pm_xa_discovery (id) values (1) on conflict do nothing;
alter table public.pm_xa_discovery enable row level security;
create policy "pm read xa discovery" on public.pm_xa_discovery for select to anon, authenticated using (true);

-- afwijsredenen tellen
create or replace view public.pm_cross_reject_stats with (security_invoker = on) as
select coalesce(reject_category, 'onbekend') as category, count(*)::int as n
from public.pm_cross_markets where matching_status = 'rejected' group by 1;
grant select on public.pm_cross_reject_stats to anon, authenticated, service_role;

-- oude afwijzingen een categorie geven
update public.pm_cross_markets set reject_category = case
    when matching_reason like 'Einddatums verschillen%' then 'different_deadline'
    when contract_validation->'checks'->'event'->>'ok' = 'false' then 'different_event'
    when contract_validation->'checks'->'outcome'->>'ok' = 'false' then 'no_complementary'
    when contract_validation->'checks'->'deadline'->>'ok' = 'false' then 'different_deadline'
    when contract_validation->'checks'->'measurement'->>'ok' = 'false' then 'different_measurement'
    when contract_validation->'checks'->'source'->>'ok' = 'false' then 'different_source'
    when contract_validation->'checks'->'edge_cases'->>'ok' = 'false' then 'different_rules'
    else 'not_equivalent' end
  where matching_status = 'rejected' and reject_category is null;

-- opnieuw in de wachtrij (nieuwe pijplijn beslist):
--  a) afgewezen alleen op de grove datumregel (zonder AI) — o.a. toernooiwinnaars met 26 uur verschil in sluitingstijd
update public.pm_cross_markets set matching_status = 'candidate', stage = null, checked_at = null, matching_reason = null, reject_category = null
  where matching_status = 'rejected' and matching_confidence is null and matching_reason like 'Einddatums verschillen%' and pm_end > now();
--  b) afgewezen om uitzonderingsregels (uitstel/afgelasting): opnieuw beoordelen met de nieuwe, gescheiden contractcontrole
update public.pm_cross_markets set matching_status = 'candidate', stage = null, checked_at = null, reject_category = null
  where matching_status = 'rejected' and matching_reason ~* '(postpon|cancel|forfeit)' and pm_end > now();
--  c) alle wachtende kandidaten (gemaakt met de oude voorselectie) door de nieuwe poort
update public.pm_cross_markets set stage = null where matching_status = 'candidate';

-- stand van de koppelingen per status en stap (dashboard)
create or replace view public.pm_cross_match_stats with (security_invoker = on) as
select matching_status as status, coalesce(stage, 'new') as stage, count(*)::int as n, coalesce(sum(ai_cost), 0)::numeric as ai_cost
from public.pm_cross_markets group by 1, 2;
grant select on public.pm_cross_match_stats to anon, authenticated, service_role;

-- AI-kosten van het koppelen (alleen bedragen, voor gemiddelden en dagverbruik)
create or replace view public.pm_match_ai with (security_invoker = on) as
select purpose, count(*)::int as n, coalesce(sum(cost_usd), 0)::numeric as cost,
       count(*) filter (where created_at >= date_trunc('day', now()))::int as n_today,
       coalesce(sum(cost_usd) filter (where created_at >= date_trunc('day', now())), 0)::numeric as cost_today
from public.pm_ai_usage where purpose in ('match', 'match_screen') group by purpose;
grant select on public.pm_match_ai to anon, authenticated, service_role;
