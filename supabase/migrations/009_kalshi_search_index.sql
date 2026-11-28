-- Kalshi heeft tienduizenden open markten. Zoeken naar dezelfde markt doet nu de database (zoekindex),
-- niet de edge function (die heeft maar ~2 s rekentijd). Regelteksten worden niet meer opgeslagen
-- (alleen opgehaald bij de AI-controle), zodat de database klein blijft.
truncate table public.pm_kalshi_markets;
delete from public.pm_private where key in ('kalshi_cursor','kalshi_pass_start');
delete from public.pm_locks where job = 'xsync';
alter table public.pm_kalshi_markets add column if not exists search_text text;   -- genormaliseerde zoekwoorden
alter table public.pm_kalshi_markets add column if not exists fts tsvector
  generated always as (to_tsvector('simple', coalesce(search_text, ''))) stored;
create index if not exists pm_kalshi_markets_fts_idx on public.pm_kalshi_markets using gin (fts);

-- Voor een lijst Polymarket-markten [{id, q (to_tsquery-tekst), end}] de beste Kalshi-kandidaten met een einddatum binnen max_hours
create or replace function public.pm_kalshi_match(items jsonb, max_hours numeric default 72, per int default 5)
returns table (pm_id text, ticker text, rank real, title text, yes_sub_title text, search_text text, end_ts timestamptz)
language sql stable security definer set search_path = public as $$
  select i->>'id', k.ticker, k.r, k.title, k.yes_sub_title, k.search_text, k.end_ts
  from jsonb_array_elements(items) i
  cross join lateral (
    select m.ticker, m.title, m.yes_sub_title, m.search_text,
           coalesce(m.expected_expiration_time, m.close_time) as end_ts,
           ts_rank(m.fts, to_tsquery('simple', i->>'q')) as r
    from pm_kalshi_markets m
    where m.fts @@ to_tsquery('simple', i->>'q')
      and abs(extract(epoch from (coalesce(m.expected_expiration_time, m.close_time) - (i->>'end')::timestamptz))) <= max_hours * 3600
    order by r desc
    limit per
  ) k
$$;
revoke execute on function public.pm_kalshi_match(jsonb, numeric, int) from public, anon, authenticated;
grant execute on function public.pm_kalshi_match(jsonb, numeric, int) to service_role;

-- Optioneel (standaard UIT): in paper-modus koppelingen toestaan die alleen verschillen in uitzonderingsregels
-- (uitstel, afgelasting, forfait). Zulke koppelingen krijgen een duidelijk risicolabel.
alter table public.pm_settings add column if not exists xa_allow_edge_case_diff boolean not null default false;

-- Apart dagplafond voor AI-controles van koppelingen (binnen het totale AI-budget), zodat de nieuwsbot altijd budget houdt.
alter table public.pm_settings add column if not exists xa_ai_daily_usd numeric not null default 0.5;
