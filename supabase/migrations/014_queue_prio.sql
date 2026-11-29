-- Volgorde van de AI-wachtrij: realistische prijsverschillen eerst; extreem lage combinaties (vrijwel altijd verkeerde paren) achteraan.
alter table public.pm_cross_markets add column if not exists queue_prio numeric;
update public.pm_cross_markets set queue_prio = case when best_combined is null then 9 when best_combined < 0.6 then 2 + best_combined else best_combined end
  where matching_status = 'candidate';
create index if not exists pm_cross_markets_prio_queue on public.pm_cross_markets (stage, queue_prio) where matching_status = 'candidate';
