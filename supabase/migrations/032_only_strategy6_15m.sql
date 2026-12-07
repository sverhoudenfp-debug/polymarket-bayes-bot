-- Alleen strategie 6 · 15 min Up/Down blijft draaien. De andere strategieën worden gepauzeerd (cron inactief),
-- niets verwijderd: tabellen, trades en instellingen blijven bewaard en kunnen later weer aan.
do $$
declare j text;
begin
  foreach j in array array['pm-lad','pm-xarb-daily','pm-xarb-scan','pm-xarb-settle','pm-xarb-sync','pm-xc15','pm-xg15','pm-xus'] loop
    if exists (select 1 from cron.job where jobname = j) then
      perform cron.alter_job(job_id := (select jobid from cron.job where jobname = j), active := false);
    end if;
  end loop;
end $$;
