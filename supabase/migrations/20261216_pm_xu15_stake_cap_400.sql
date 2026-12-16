-- Strategie 6: plafond van $400 per munt per ronde (16 dec 2026). Toegepast via apply_migration.
-- Zet elke minuut het inzetpercentage zo dat saldo x percentage nooit boven $400 komt (onder $2.000 saldo: 20% / 40%).
create or replace function public.pm_xu15_stake_cap(cap numeric default 400) returns void
language plpgsql security definer set search_path = public as $$
declare bal numeric;
begin
  select balance into bal from public.pm_xu15_stats;
  if bal is null or bal <= 0 then return; end if;
  update public.pm_settings
     set xu15_stake_pct = round(least(0.2, cap / bal), 6),
         xu15_big_stake_pct = round(least(0.4, cap / bal), 6)
   where id = 1
     and (xu15_stake_pct is distinct from round(least(0.2, cap / bal), 6)
          or xu15_big_stake_pct is distinct from round(least(0.4, cap / bal), 6));
end $$;
revoke all on function public.pm_xu15_stake_cap(numeric) from public, anon, authenticated;
select cron.schedule('pm-xu15-stake-cap', '* * * * *', $$ select public.pm_xu15_stake_cap(400); $$);
