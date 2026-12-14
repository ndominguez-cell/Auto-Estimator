-- Durable, workspace-private receipts for every long-running AI feature, so
-- navigating away never owns the lifetime of the work. This generalises the
-- pattern proven by plan_search_jobs to estimate takeoffs, estimate
-- re-analysis, and Gmail bid detection.
--
-- Execution stays service-role-only; members may read status/results for their
-- own workspace so the app can reconnect to a running job from any page.

create table if not exists public.background_jobs (
  id            uuid primary key default uuid_generate_v4(),
  workspace_id  uuid not null references public.workspaces(id) on delete cascade,
  kind          text not null
                  check (kind in ('estimate_create', 'estimate_reanalyze', 'gmail_detect_bids')),
  -- Row this job acts on (estimate id, bid id…). Null for work that creates
  -- its own resource; the id lands in `result` when the job succeeds.
  resource_id   text,
  -- Null means "no deduplication" (two different uploads may run at once).
  -- Non-null keys are unique across live jobs — the server-side cost guard for
  -- double-clicks, duplicate tabs, and re-entry after navigating away.
  dedupe_key    text,
  label         text,
  requested_by  uuid references auth.users(id) on delete set null,
  status        text not null default 'queued'
                  check (status in ('queued', 'running', 'succeeded', 'failed')),
  input         jsonb,
  result        jsonb,
  error_message text,
  started_at    timestamptz,
  finished_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Partial unique index: multiple NULL dedupe_keys coexist, so only work that
-- opts in to deduplication is serialised.
create unique index if not exists background_jobs_one_active_per_key_idx
  on public.background_jobs(workspace_id, dedupe_key)
  where status in ('queued', 'running');

create index if not exists background_jobs_workspace_recent_idx
  on public.background_jobs(workspace_id, created_at desc);
create index if not exists background_jobs_resource_idx
  on public.background_jobs(workspace_id, kind, resource_id, created_at desc);
create index if not exists background_jobs_requested_by_idx
  on public.background_jobs(requested_by);

alter table public.background_jobs enable row level security;

drop policy if exists "background_jobs_member_read" on public.background_jobs;
create policy "background_jobs_member_read" on public.background_jobs
  for select to authenticated
  using (private.is_workspace_member(workspace_id));

revoke all on table public.background_jobs from anon, authenticated;
grant select on table public.background_jobs to authenticated;
grant all on table public.background_jobs to service_role;

comment on table public.background_jobs is
  'Persistent status/result receipts for long-running AI work (estimates, re-analysis, Gmail detection). Never include secrets or unrestricted document contents.';
