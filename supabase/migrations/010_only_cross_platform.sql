-- Vanaf nu draait alleen nog cross-platform arbitrage (Polymarket ↔ Kalshi).
-- De oude strategieën worden UITGESCHAKELD, niet verwijderd: code, tabellen en historische data blijven bestaan.

-- 1. oude cron-jobs deactiveren (niet verwijderen; terugzetten kan met active := true)
select cron.alter_job(jobid, active := false)
from cron.job where jobname in ('pm-bot-sync','pm-bot-news','pm-bot-fast','pm-bot-learn','pm-bot-backfill','pm-bot-daily');

-- 2. oude strategieën ook in de instellingen uit (voor het geval de functie ooit handmatig wordt aangeroepen)
update public.pm_settings set arb_enabled = false, learning_enabled = false where id = 1;

-- 3. opruimen: alleen logboeken en tijdelijke data, GEEN historische nieuws- of prijsdata meer
create or replace function public.pm_cleanup() returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from pm_activity     where created_at  < now() - interval '3 days';
  delete from pm_runs         where created_at  < now() - interval '14 days';
  delete from pm_ai_usage     where created_at  < now() - interval '90 days';
  delete from pm_cross_prices where observed_at < now() - interval '6 hours';
end $$;

-- 4. API-status per platform (voor het dashboard)
create table if not exists public.pm_api_status (
  platform text primary key check (platform in ('polymarket','kalshi')),
  ok boolean not null,
  error text,
  checked_at timestamptz not null default now(),
  last_ok_at timestamptz
);
alter table public.pm_api_status enable row level security;
create policy "pm read api status" on public.pm_api_status for select to anon, authenticated using (true);

-- 5. cross-platform: open posities elke 2 minuten controleren + eigen dagoverzicht via Telegram
select cron.alter_job((select jobid from cron.job where jobname = 'pm-xarb-settle'), schedule := '1-59/2 * * * *');
select cron.schedule('pm-xarb-daily', '7 14 * * *', $cron$
  select net.http_post(url := 'https://uunjggxjbrtmcfpxcxui.supabase.co/functions/v1/pm-xarb?job=xdaily',
    headers := jsonb_build_object('content-type','application/json','x-cron-token',(select value from public.pm_private where key='cron_token')),
    body := '{}'::jsonb, timeout_milliseconds := 60000);
$cron$);
