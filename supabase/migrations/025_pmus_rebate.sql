-- Strategie 6: tijdelijke korting van Polymarket US voor bots (70% op de kosten t/m 31-12-2026, daarna automatisch vol tarief)
-- en een lager minimum: 0,5¢ winst per paar en 0,5% rendement (15 min én alle markten).
alter table public.pm_settings
  add column if not exists xu15_pm_rebate numeric not null default 0.7,
  add column if not exists xu15_pm_rebate_until timestamptz not null default '2027-01-01 05:00:00+00';

update public.pm_settings set
  xu15_min_net_per_pair = 0.005, xu15_min_roi = 0.005,
  xus_min_net_per_pair = 0.005, xus_min_roi = 0.005;
