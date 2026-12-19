-- Overzicht van de versies met nepgeld op /live. Zelfde afscherming als de rest (pf_live_put / pf_live_get met code).
alter table public.pf_live_docs drop constraint if exists pf_live_docs_kind_check;
alter table public.pf_live_docs add constraint pf_live_docs_kind_check check (kind in ('now','full','lab'));
create or replace function public.pf_live_get(p_code text, p_rev text default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare n public.pf_live_docs; f public.pf_live_docs; l public.pf_live_docs;
begin
  if not exists (select 1 from public.pf_live_keys k where k.kind = 'read' and k.hash = encode(sha256(convert_to(p_code, 'UTF8')), 'hex')) then
    return jsonb_build_object('ok', false);
  end if;
  select * into n from public.pf_live_docs where kind = 'now';
  select * into f from public.pf_live_docs where kind = 'full';
  select * into l from public.pf_live_docs where kind = 'lab';
  return jsonb_build_object('ok', true, 'age', extract(epoch from now() - n.at), 'now', n.doc,
    'full', case when f.doc->>'rev' is distinct from p_rev then f.doc end, 'lab', l.doc);
end $$;
