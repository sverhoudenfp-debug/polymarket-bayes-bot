-- Twee gescheiden strategieën:
--   strict       = contractvoorwaarden volledig gelijk, echte (gegarandeerde) arbitrage
--   experimental = alleen de uitstel-/afgelastingsregels verschillen; ALTIJD paper, met risicolabel, apart bijgehouden
-- Niets wordt verwijderd; bestaande rijen worden 'strict'.

-- koppelingen: nieuwe status voor paren die alleen in uitzonderingsregels verschillen
alter table public.pm_cross_markets drop constraint if exists pm_cross_markets_matching_status_check;
alter table public.pm_cross_markets add constraint pm_cross_markets_matching_status_check
  check (matching_status in ('candidate', 'ai_checked', 'approved', 'experimental', 'rejected', 'expired'));

-- spoor (track) op kansen, groepen en losse trades
alter table public.pm_cross_opportunities add column if not exists track text not null default 'strict' check (track in ('strict', 'experimental'));
alter table public.pm_cross_execution
  add column if not exists track text not null default 'strict' check (track in ('strict', 'experimental')),
  add column if not exists risk_label text,
  add column if not exists outcome_mismatch boolean not null default false;
alter table public.pm_cross_trades add column if not exists track text not null default 'strict' check (track in ('strict', 'experimental'));
-- harde database-regel: een experimentele groep kan nooit live zijn en nooit zonder risicolabel
alter table public.pm_cross_execution add constraint pm_cross_execution_experimental_paper
  check (track = 'strict' or (mode = 'paper' and risk_label is not null));
create index if not exists pm_cross_execution_track on public.pm_cross_execution (track, execution_status);

-- de experimentele strategie aanzetten (keuze van de eigenaar, 28 nov 2026) — alleen paper
update public.pm_settings set xa_allow_edge_case_diff = true;

-- eerder afgewezen paren waarbij ALLEEN de uitzonderingsregels verschilden → experimenteel (geen nieuwe AI nodig)
update public.pm_cross_markets set matching_status = 'experimental',
    contract_validation = contract_validation || '{"lenient": true}'::jsonb,
    matching_reason = '⚠ RISICO: uitzonderingsregels verschillen. ' || coalesce(matching_reason, ''),
    reject_category = null, updated_at = now()
  where matching_status = 'rejected' and pm_end > now() and relation is not null
    and contract_validation->'checks'->'edge_cases'->>'ok' = 'false'
    and contract_validation->'checks'->'event'->>'ok' = 'true'
    and contract_validation->'checks'->'outcome'->>'ok' = 'true'
    and contract_validation->'checks'->'deadline'->>'ok' = 'true'
    and contract_validation->'checks'->'measurement'->>'ok' = 'true'
    and contract_validation->'checks'->'source'->>'ok' = 'true'
    and coalesce((contract_validation->>'insufficient_info')::boolean, false) = false
    and coalesce(matching_confidence, 0) >= (select coalesce(max(xa_match_min_confidence), 0.9) from public.pm_settings);

-- het bestaande overzicht telt voortaan alleen de strikte strategie
create or replace view public.pm_cross_stats with (security_invoker = on) as
select
  (select count(*) from pm_cross_opportunities where track = 'strict')::int as opportunities,
  (select count(*) from pm_cross_opportunities where track = 'strict' and decision = 'approved')::int as approved,
  (select count(*) from pm_cross_opportunities where track = 'strict' and decision = 'approved' and status <> 'acted')::int as missed,
  (select count(*) from pm_cross_execution where track = 'strict')::int as groups,
  (select count(*) from pm_cross_execution where track = 'strict' and execution_status in ('hedged','settled') and unhedged_shares = 0)::int as success,
  (select count(*) from pm_cross_execution where track = 'strict' and execution_status in ('failed','partially_filled','unhedged'))::int as failed,
  (select count(*) from pm_cross_execution where track = 'strict' and execution_status not in ('settled','failed','expired'))::int as open_groups,
  (select coalesce(sum(expected_payout - total_cost), 0) from pm_cross_execution where track = 'strict' and execution_status not in ('failed','expired'))::numeric as gross_expected,
  (select coalesce(sum(expected_payout - total_cost - total_fees), 0) from pm_cross_execution where track = 'strict' and execution_status not in ('failed','expired'))::numeric as net_expected,
  (select coalesce(sum(pnl), 0) from pm_cross_execution where track = 'strict' and execution_status = 'settled')::numeric as net_realized,
  (select coalesce(sum(total_cost + total_fees), 0) from pm_cross_execution where track = 'strict' and execution_status = 'settled')::numeric as invested_settled,
  (select count(*) from pm_cross_markets where matching_status in ('ai_checked','approved'))::int as matched,
  (select count(*) from pm_cross_markets where matching_status = 'candidate')::int as candidates,
  (select count(*) from pm_kalshi_markets)::int as kalshi_markets;
grant select on public.pm_cross_stats to anon, authenticated, service_role;

-- vergelijking strict vs experimental (dashboard)
create or replace view public.pm_cross_track_stats with (security_invoker = on) as
select t.track,
  (select count(*) from pm_cross_markets m where m.matching_status = case when t.track = 'strict' then 'ai_checked' else 'experimental' end
     or (t.track = 'strict' and m.matching_status = 'approved'))::int as pairs,
  (select count(*) from pm_cross_opportunities o where o.track = t.track)::int as opportunities,
  (select count(*) from pm_cross_opportunities o where o.track = t.track and o.decision = 'approved')::int as approved,
  (select count(*) from pm_cross_execution e where e.track = t.track)::int as groups,
  (select count(*) from pm_cross_execution e where e.track = t.track and e.execution_status not in ('settled','failed','expired'))::int as open_groups,
  (select count(*) from pm_cross_execution e where e.track = t.track and e.execution_status = 'settled')::int as settled,
  (select count(*) from pm_cross_execution e where e.track = t.track and e.execution_status = 'settled' and e.pnl > 0)::int as wins,
  (select count(*) from pm_cross_execution e where e.track = t.track and e.execution_status = 'settled' and e.pnl < 0)::int as losses,
  (select coalesce(sum(e.pnl) filter (where e.pnl > 0), 0) from pm_cross_execution e where e.track = t.track and e.execution_status = 'settled')::numeric as profit,
  (select coalesce(-sum(e.pnl) filter (where e.pnl < 0), 0) from pm_cross_execution e where e.track = t.track and e.execution_status = 'settled')::numeric as loss,
  (select coalesce(sum(e.pnl), 0) from pm_cross_execution e where e.track = t.track and e.execution_status = 'settled')::numeric as net_realized,
  (select coalesce(sum(e.total_cost + e.total_fees), 0) from pm_cross_execution e where e.track = t.track and e.execution_status = 'settled')::numeric as invested_settled,
  (select coalesce(sum(e.expected_payout - e.total_cost - e.total_fees), 0) from pm_cross_execution e where e.track = t.track and e.execution_status not in ('settled','failed','expired'))::numeric as net_expected_open,
  (select count(*) from pm_cross_execution e where e.track = t.track and e.outcome_mismatch)::int as mismatches
from (values ('strict'), ('experimental')) as t(track);
grant select on public.pm_cross_track_stats to anon, authenticated, service_role;
