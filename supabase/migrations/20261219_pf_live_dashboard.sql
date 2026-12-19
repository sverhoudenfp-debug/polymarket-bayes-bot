-- Dashboard van Bot 3 live. Afgeschermd: de tabellen zijn voor niemand direct leesbaar; lezen en schrijven kan alleen
-- via de twee functies, elk met een eigen code. Hier staan alleen de hashes; de codes zelf staan op de server.
create table if not exists public.pf_live_keys (kind text primary key check (kind in ('read','write')), hash text not null);
create table if not exists public.pf_live_docs (kind text primary key check (kind in ('now','full')), doc jsonb not null, at timestamptz not null default now());
alter table public.pf_live_keys enable row level security;
alter table public.pf_live_docs enable row level security;
revoke all on public.pf_live_keys, public.pf_live_docs from anon, authenticated;

create or replace function public.pf_live_put(p_code text, p_kind text, p_doc jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.pf_live_keys k where k.kind = 'write' and k.hash = encode(sha256(convert_to(p_code, 'UTF8')), 'hex')) then return false; end if;
  if length(p_doc::text) > 1500000 then raise exception 'te groot'; end if;
  insert into public.pf_live_docs(kind, doc, at) values (p_kind, p_doc, now())
    on conflict (kind) do update set doc = excluded.doc, at = excluded.at;
  return true;
end $$;

-- "full" gaat alleen mee als de bezoeker die versie nog niet heeft (scheelt dataverkeer).
create or replace function public.pf_live_get(p_code text, p_rev text default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare n public.pf_live_docs; f public.pf_live_docs;
begin
  if not exists (select 1 from public.pf_live_keys k where k.kind = 'read' and k.hash = encode(sha256(convert_to(p_code, 'UTF8')), 'hex')) then
    return jsonb_build_object('ok', false);
  end if;
  select * into n from public.pf_live_docs where kind = 'now';
  select * into f from public.pf_live_docs where kind = 'full';
  return jsonb_build_object('ok', true, 'age', extract(epoch from now() - n.at), 'now', n.doc,
    'full', case when f.doc->>'rev' is distinct from p_rev then f.doc end);
end $$;

revoke all on function public.pf_live_put(text, text, jsonb), public.pf_live_get(text, text) from public;
grant execute on function public.pf_live_put(text, text, jsonb), public.pf_live_get(text, text) to anon, authenticated;
