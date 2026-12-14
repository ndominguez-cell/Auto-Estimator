-- Durable, workspace-private receipts for long-running public plan searches.
-- Execution remains service-role-only; members may read status/results for
-- their own workspace so navigation never owns the lifetime of the job.

create table if not exists public.plan_search_jobs (
  id            uuid primary key default uuid_generate_v4(),
  workspace_id  uuid not null references public.workspaces(id) on delete cascade,
  bid_id        text not null references public.bids(id) on delete cascade,
  requested_by  uuid references auth.users(id) on delete set null,
  status        text not null default 'queued'
                  check (status in ('queued', 'running', 'succeeded', 'failed')),
  result        jsonb,
  usage         jsonb,
  error_message text,
  started_at    timestamptz,
  finished_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Exactly one live search per bid/workspace. This is the server-side cost
-- guard when users double-click, open multiple tabs, or return after leaving.
create unique index if not exists plan_search_jobs_one_active_per_bid_idx
  on public.plan_search_jobs(workspace_id, bid_id)
  where status in ('queued', 'running');

create index if not exists plan_search_jobs_bid_history_idx
  on public.plan_search_jobs(workspace_id, bid_id, created_at desc);
create index if not exists plan_search_jobs_requested_by_idx
  on public.plan_search_jobs(requested_by);

alter table public.plan_search_jobs enable row level security;

drop policy if exists "plan_search_jobs_member_read" on public.plan_search_jobs;
create policy "plan_search_jobs_member_read" on public.plan_search_jobs
  for select to authenticated
  using (private.is_workspace_member(workspace_id));

revoke all on table public.plan_search_jobs from anon, authenticated;
grant select on table public.plan_search_jobs to authenticated;
grant all on table public.plan_search_jobs to service_role;

comment on table public.plan_search_jobs is
  'Persistent plan-search status, result, and usage receipts. Never include secrets or unrestricted document contents.';
