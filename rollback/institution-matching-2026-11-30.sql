-- Rollback for supabase/migrations/20261130_institution_matching.sql.
-- Revert the widget PR first (index.html + api/db.js), then run this.
-- Note: dropping institution_aliases deletes every learned alias.

drop function if exists public.confirm_institution_alias(text, uuid);
drop function if exists public.match_institutions(text[], uuid);
drop table if exists public.institution_aliases;
drop index if exists public.institutions_name_norm_gist;
alter table public.institutions drop column if exists name_norm;
drop function if exists public.inst_is_pathway(text);
drop function if exists public.inst_norm(text);
-- Extensions left installed (harmless); to remove:
-- drop extension if exists unaccent; drop extension if exists pg_trgm;
