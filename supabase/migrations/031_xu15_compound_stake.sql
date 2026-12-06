-- Strategie 6 · 15 min: inzet groeit mee met het saldo. Max per munt per ronde = 20% van het huidige saldo
-- (grote kans 40%), zonder plafond. Uit te zetten via xu15_stake_compound; dan gelden weer de vaste bedragen.
alter table public.pm_settings
  add column if not exists xu15_stake_compound boolean not null default true,
  add column if not exists xu15_stake_pct numeric not null default 0.2,
  add column if not exists xu15_big_stake_pct numeric not null default 0.4;
