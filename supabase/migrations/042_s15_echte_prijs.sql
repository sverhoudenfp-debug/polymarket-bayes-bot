-- Strategie 15: bod bij het kopen vastleggen (controle "echte marktprijs") en opnieuw beginnen na de eerste,
-- foute trades (gekocht op losse verkooporders in lege orderboeken, 9 dec).
alter table public.pm_hp_positions add column if not exists entry_bid numeric;
update public.pm_settings set hp_reset_at = now();
