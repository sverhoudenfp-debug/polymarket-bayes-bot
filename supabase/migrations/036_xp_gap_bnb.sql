-- Strategie 10: extra regel — niet kopen als de startprijzen van Polymarket en predict.fun te ver uit elkaar liggen
-- (standaard 0,008% van de prijs, ± $3,80 bij BTC). Plus BNB (15 en 5 min) erbij.
alter table public.pm_settings add column if not exists xp_max_gap_pct numeric not null default 0.00008;
update public.pm_settings set xp_assets = array_append(xp_assets, 'bnb') where not ('bnb' = any(xp_assets));
