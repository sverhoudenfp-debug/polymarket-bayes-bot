-- Strategie 8: naast de 15-minutenrondes ook de 5-minutenrondes (zelfde 4 munten op Polymarket US en Gemini).
-- Eén gezamenlijk testsaldo. Bestaande rondes blijven staan (tf = 15).
alter table public.pm_xg15_rounds add column if not exists tf int not null default 15 check (tf in (5, 15));
alter table public.pm_xg15_rounds drop constraint if exists pm_xg15_rounds_asset_start;
alter table public.pm_xg15_rounds add constraint pm_xg15_rounds_asset_start_tf unique (asset, start_ts, tf);
create index if not exists pm_xg15_rounds_tf_start on public.pm_xg15_rounds (tf, start_ts desc);

alter table public.pm_settings
  add column if not exists xg15_timeframes int[] not null default array[15, 5],
  add column if not exists xg15_5m_entry_after_sec int not null default 10,
  add column if not exists xg15_5m_stop_before_end_sec int not null default 60;
