-- Strategie 6 (15 min): grote kans → hogere inzet. Vanaf 5¢ winst per paar (na kosten) mag de inzet per munt per ronde tot $40.
alter table public.pm_settings
  add column if not exists xu15_big_net_per_pair numeric not null default 0.05,
  add column if not exists xu15_big_max_usd_per_round numeric not null default 40;
