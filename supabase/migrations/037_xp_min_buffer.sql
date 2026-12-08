-- Strategie 10: startprijs-regel met buffer. Een combinatie mag alleen als de startprijzen minstens xp_min_buffer_pct
-- (standaard 0,02% van de prijs, ± $9,50 bij BTC) in het voordeel van die combinatie uit elkaar liggen.
-- Elke ronde legt vast met welke buffer hij werd beoordeeld (min_buffer_pct), zodat de controle per trade klopt.
alter table public.pm_settings add column if not exists xp_min_buffer_pct numeric not null default 0.0002;
alter table public.pm_xp_rounds add column if not exists min_buffer_pct numeric;
