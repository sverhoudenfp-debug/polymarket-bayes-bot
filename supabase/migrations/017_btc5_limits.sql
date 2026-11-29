-- BTC 5-min: doel 95¢ (UP + DOWN samen, vóór kosten), noodrem 98,5¢ vanaf 3:00, eerste aankoop alleen tussen 40¢ en 60¢.
-- Keuze eigenaar 29 nov 2026, na 7 ongedekte verliesrondes.
alter table public.pm_settings
  add column if not exists btc5_min_first_price numeric not null default 0.40,
  add column if not exists btc5_target_combined numeric not null default 0.95,
  add column if not exists btc5_fallback_combined numeric not null default 0.985,
  add column if not exists btc5_fallback_after_sec int not null default 180;
alter table public.pm_btc5_rounds
  add column if not exists hedge_mode text check (hedge_mode in ('target', 'fallback')),
  add column if not exists limit_used numeric,
  add column if not exists fallback_price numeric,
  add column if not exists fallback_after_used int;
