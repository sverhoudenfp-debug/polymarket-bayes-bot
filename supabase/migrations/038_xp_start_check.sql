-- Strategie 10: na afloop worden de startprijzen vergeleken met de officiële waarden. Wijkt er een af, dan wordt die
-- verbeterd en blijft de oude waarde (waarmee de bot rekende) bewaard voor de controle per trade.
alter table public.pm_xp_rounds
  add column if not exists starts_checked_at timestamptz,
  add column if not exists pm_open_wrong numeric,
  add column if not exists k_target_wrong numeric;
