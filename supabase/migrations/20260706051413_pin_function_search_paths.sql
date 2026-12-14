-- ============================================================
-- Recovered from the live migration ledger (2026-07-06, applied as
-- "advisor_hardening" version 20260706051413).
--
-- This ran against production through the dashboard and was never committed,
-- so a rebuild from this directory produced a database missing its effects:
-- safe_uuid kept an unpinned search_path, and the SECURITY DEFINER helpers
-- stayed callable over /rest/v1/rpc by anon. Both are security-relevant, so
-- the file is reconstructed verbatim from schema_migrations.statements rather
-- than dropped.
--
-- Keep the 20260706051413 version: it is the ledger's own stamp, and it
-- places the file in true chronological order relative to the migrations
-- that later move these helpers into the private schema.
-- ============================================================

-- Pin search_path on all functions (advisor lint 0011)
alter function public.safe_uuid(text) set search_path = public;
alter function public.get_user_role() set search_path = public;
alter function public.is_workspace_member(uuid) set search_path = public;
alter function public.shares_workspace_with(uuid) set search_path = public;
alter function public.update_updated_at() set search_path = public;
alter function public.handle_new_user() set search_path = public;

-- Lock down SECURITY DEFINER functions exposed over /rest/v1/rpc
-- handle_new_user: only the auth trigger needs it
revoke execute on function public.handle_new_user() from anon, authenticated, public;

-- Membership helpers: needed by RLS policy predicates for authenticated,
-- but anon has no business calling them
revoke execute on function public.is_workspace_member(uuid) from anon, public;
revoke execute on function public.shares_workspace_with(uuid) from anon, public;
revoke execute on function public.get_user_role() from anon, public;
revoke execute on function public.safe_uuid(text) from anon, public;
