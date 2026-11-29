-- Institution matching for the incident report widget (30 Nov 2026).
-- Already applied to the live database (migrations institution_matching_v1..v3); kept here as the record.
-- Rollback: rollback/institution-matching-2026-11-30.sql

create extension if not exists pg_trgm with schema extensions;
create extension if not exists unaccent with schema extensions;

-- Normalise a name for matching: accents, "&", "(UK)/(USA)", "via ...", punctuation, leading "The".
create or replace function public.inst_norm(p text)
returns text language sql immutable parallel safe set search_path = '' as $$
  select btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    lower(extensions.unaccent('extensions.unaccent'::regdictionary, coalesce(p,''))),
    '&', ' and ', 'g'),
    '\(\s*(uk|usa|us|uae|u\.s\.a?\.?|u\.k\.?)\s*\)', ' ', 'g'),
    '\s+via\s+.*$', ''),
    '[^a-z0-9]+', ' ', 'g'),
    '^\s*the\s+', ''),
    '\s+', ' ', 'g'))
$$;

-- Pathway / provider-branded record (ranked below the plain university unless the pasted text names the provider).
create or replace function public.inst_is_pathway(p text)
returns boolean language sql immutable parallel safe set search_path = '' as $$
  select coalesce(p,'') ~* '(\mvia\M|^\s*into\M|study\s*group|navitas|kaplan|oncampus|^\s*ceg\M|shorelight|international study cent|wellspring)'
$$;

create index if not exists institutions_name_norm_trgm
  on public.institutions using gist (public.inst_norm(name) extensions.gist_trgm_ops);

-- Learned aliases: pasted text -> confirmed institution.
create table if not exists public.institution_aliases (
  id uuid primary key default gen_random_uuid(),
  alias_norm text not null unique,
  alias_raw text,
  institution_id uuid not null references public.institutions(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.institution_aliases enable row level security;
grant select, insert, update, delete on public.institution_aliases to anon, authenticated;
grant all on public.institution_aliases to service_role;

-- Bulk matcher. confidence: alias | exact | likely | ambiguous | none.
create or replace function public.match_institutions(p_names text[], p_agent_id uuid default null)
returns table (
  ord int, input text, confidence text, score numeric,
  institution_id uuid, institution_name text, country text, status text, is_client boolean,
  is_authorised boolean, duplicate_records int, alternatives jsonb
)
language plpgsql stable set search_path = public, extensions as $$
declare
  v_canon uuid;
  v_family uuid[];
begin
  if p_agent_id is not null then
    select coalesce(canonical_agent_id, id) into v_canon from agents where id = p_agent_id;
    select array_agg(a.id) into v_family from agents a
    where a.id = v_canon or a.canonical_agent_id = v_canon or a.id = p_agent_id;
  end if;

  return query
  with inp as (
    select o::int as ord, btrim(n) as raw, inst_norm(n) as nm, inst_is_pathway(n) as in_pw
    from unnest(p_names) with ordinality as t(n, o)
    where btrim(coalesce(n,'')) <> ''
  ),
  pool as (
    select i.ord, k.id from inp i
    cross join lateral (select s.id from institutions s order by inst_norm(s.name) <-> i.nm limit 10) k
    union
    select i.ord, k.id from inp i
    cross join lateral (select s.id from institutions s order by i.nm <<-> inst_norm(s.name) limit 10) k
    union
    select i.ord, k.id from inp i
    cross join lateral (select s.id from institutions s order by inst_norm(s.name) <<-> i.nm limit 5) k
    union
    select i.ord, al.institution_id from inp i join institution_aliases al on al.alias_norm = i.nm
  ),
  scored as (
    select p.ord, s.id as iid, s.name, inst_norm(s.name) as cnorm, inst_is_pathway(s.name) as cpw,
      s.country as ctry, s.status as st, s.is_client as cl, s.contact_email as em,
      exists (select 1 from institution_aliases al where al.alias_norm = i.nm and al.institution_id = s.id) as is_alias,
      round((
        case when inst_norm(s.name) = i.nm then 1.0
             else greatest(similarity(inst_norm(s.name), i.nm),
                           0.95 * word_similarity(i.nm, inst_norm(s.name)),
                           0.90 * word_similarity(inst_norm(s.name), i.nm)) end
        - case when inst_is_pathway(s.name) and not i.in_pw then 0.15 else 0 end
      )::numeric, 3) as sc
    from pool p join inp i on i.ord = p.ord join institutions s on s.id = p.id
  ),
  ranked as (
    select sc.*, row_number() over (partition by sc.ord order by sc.is_alias desc, sc.sc desc,
      sc.cl desc, (sc.em is not null) desc, (sc.ctry is not null) desc, length(sc.name)) as rn
    from scored sc
  ),
  top as (select * from ranked where rn = 1),
  rival as (
    select r.ord, max(r.sc) as rsc
    from ranked r join top t on t.ord = r.ord
    where r.rn > 1 and r.cnorm <> t.cnorm
    group by r.ord
  ),
  dups as (
    select r.ord, count(*)::int as n
    from ranked r join top t on t.ord = r.ord
    where r.rn > 1 and r.cnorm = t.cnorm and r.cpw = t.cpw
    group by r.ord
  ),
  alts as (
    select r.ord, jsonb_agg(jsonb_build_object('id', r.iid, 'name', r.name, 'score', r.sc) order by r.rn) as j
    from ranked r where r.rn between 2 and 4 group by r.ord
  )
  select i.ord, i.raw,
    case
      when t.is_alias then 'alias'
      when t.sc >= 1.0 then 'exact'
      when t.sc >= 0.6 and t.sc - coalesce(rv.rsc, 0) >= 0.1 then 'likely'
      when t.sc >= 0.35 then 'ambiguous'
      else 'none'
    end,
    t.sc,
    case when t.is_alias or t.sc >= 0.35 then t.iid end,
    case when t.is_alias or t.sc >= 0.35 then t.name end,
    t.ctry, t.st, t.cl,
    case when v_family is null or t.iid is null or not (t.is_alias or t.sc >= 0.35) then null
      else exists (select 1 from institution_agent_links l
                   where l.institution_id = t.iid and l.agent_id = any(v_family) and l.link_type = 'authorised') end,
    coalesce(d.n, 0),
    coalesce(a.j, '[]'::jsonb)
  from inp i
  left join top t on t.ord = i.ord
  left join rival rv on rv.ord = i.ord
  left join dups d on d.ord = i.ord
  left join alts a on a.ord = i.ord
  order by i.ord;
end $$;

-- Save a confirmed match so the same pasted text is exact next time.
create or replace function public.confirm_institution_alias(p_raw text, p_institution_id uuid)
returns void language sql volatile set search_path = public as $$
  insert into institution_aliases (alias_norm, alias_raw, institution_id)
  values (inst_norm(p_raw), p_raw, p_institution_id)
  on conflict (alias_norm) do update set institution_id = excluded.institution_id, alias_raw = excluded.alias_raw;
$$;

-- Server-only (called through api/db.js with the service role key).
revoke execute on function public.match_institutions(text[], uuid) from public, anon, authenticated;
revoke execute on function public.confirm_institution_alias(text, uuid) from public, anon, authenticated;
grant execute on function public.match_institutions(text[], uuid) to service_role;
grant execute on function public.confirm_institution_alias(text, uuid) to service_role;

-- v4 (performance): store the normalised name so it isn't recomputed per search,
-- and index it. The widget also sends names in batches of 40 (8-second statement limit).
-- match_institutions was re-created to read s.name_norm and to add a `%` (similarity >= 0.3)
-- candidate lookup in place of the unindexed reverse word-similarity scan; see the live definition.
alter table public.institutions add column if not exists name_norm text generated always as (public.inst_norm(name)) stored;
create index if not exists institutions_name_norm_gist on public.institutions using gist (name_norm extensions.gist_trgm_ops);
drop index if exists public.institutions_name_norm_trgm;

-- v5 (candidate details): match_institutions now also returns `candidates` (top 5 per name) with
-- country, status, is_client, has_email, domain (website, else contact-email domain), pathway flag,
-- linked agent and incident counts, and whether the agent is authorised there. Ties are broken by
-- usage (agents + incidents). Live definition: select pg_get_functiondef('public.match_institutions(text[],uuid)'::regprocedure);
