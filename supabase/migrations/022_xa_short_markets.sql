-- Strategie 5: alleen markten die binnen 48 uur sluiten (instelbaar).
alter table public.pm_settings add column if not exists xa_max_hours_to_close numeric not null default 48;
