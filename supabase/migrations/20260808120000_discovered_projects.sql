-- ============================================================
-- Project Vacuum — discovery staging
--
-- discovered_projects is MACHINE-OWNED. The vacuum upserts into it on
-- (workspace_id, dedupe_key). Rows are promoted into public.bids by an
-- explicit human action; a row here is a candidate, never a committed pursuit.
--
-- Writes are service-role only. Members can read and triage.
-- ============================================================

create table if not exists public.discovered_projects (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,

  dedupe_key text not null,
  solicitation_number text,

  project_name text not null,
  owner_name text,
  owner_type text check (owner_type in (
    'city','county','state','federal','school','utility','district',
    'transit','authority','private','developer','gc','unknown')),
  address text,
  city text,
  state text default 'TX',
  county text,

  scope_summary text,
  trades text[],
  scope_families text[],
  est_value numeric(14,2),
  est_value_basis text check (est_value_basis in (
    'stated','engineer_estimate','bond_list','inferred','unknown')),

  bid_due_date date,
  bid_due_time text,
  bid_date_source text check (bid_date_source in (
    'portal','addendum','aggregator','document','unknown')),
  prebid_at timestamptz,
  prebid_mandatory boolean,
  anticipated_letting text,

  primary_source text not null,
  primary_source_url text not null,
  source_urls text[] not null default '{}',
  source_tier text check (source_tier in (
    'owner_portal','state_portal','aggregator','plan_room','gc','news',
    'social','permit','funding','meeting','entitlement','award')),
  docs_url text,
  docs_access text check (docs_access in (
    'open','free_registration','paid','login_required','none_found')),

  role text check (role in ('prime','sub','supplier','teaming','unknown')),
  stage text not null default 'bidding' check (stage in (
    'funding','planning','design','pre_bid','bidding','awarded','construction','dead')),

  fit_score int check (fit_score between 0 and 100),
  fit_breakdown jsonb,
  urgent boolean not null default false,
  confidence text not null default 'medium' check (confidence in ('high','medium','low')),
  needs_verification boolean not null default false,

  contact_name text,
  contact_email text,
  contact_phone text,
  awarded_prime text,
  engineer_of_record text,

  triage_status text not null default 'new' check (triage_status in (
    'new','reviewed','pursuing','promoted','ignored','expired')),
  promoted_bid_id text references public.bids(id) on delete set null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  run_id text,
  notes text,
  raw jsonb,

  constraint discovered_projects_workspace_dedupe_key unique (workspace_id, dedupe_key)
);

comment on table public.discovered_projects is
  'Machine-owned staging for the project-vacuum sweep. Idempotent on (workspace_id, dedupe_key). Never treat a row here as a committed pursuit — promotion into public.bids is an explicit human action.';

create index if not exists discovered_projects_triage_idx
  on public.discovered_projects (workspace_id, triage_status, fit_score desc);
create index if not exists discovered_projects_due_idx
  on public.discovered_projects (workspace_id, bid_due_date) where stage = 'bidding';
create index if not exists discovered_projects_stage_idx
  on public.discovered_projects (workspace_id, stage, last_seen_at desc);


create table if not exists public.vacuum_runs (
  id text primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  depth text check (depth in ('quick','standard','deep')),
  scope_filter jsonb,
  geo_filter jsonb,
  sources_attempted int,
  sources_succeeded int,
  blocked_sources jsonb,
  new_count int,
  updated_count int,
  urgent_count int,
  notes text
);

comment on table public.vacuum_runs is
  'One row per vacuum run. blocked_sources records every source that failed and why, so a run that found nothing is distinguishable from a run that could not see.';


-- keep last_seen_at honest on every upsert
create or replace function public.touch_discovered_project()
returns trigger language plpgsql as $$
begin
  new.last_seen_at = now();
  return new;
end;
$$;

drop trigger if exists discovered_projects_touch on public.discovered_projects;
create trigger discovered_projects_touch
  before update on public.discovered_projects
  for each row execute function public.touch_discovered_project();


-- ============================================================
-- RLS: members read + triage; only the service role inserts.
-- ============================================================
alter table public.discovered_projects enable row level security;
alter table public.vacuum_runs        enable row level security;

do $$ begin
  if not exists (select 1 from pg_policies
                 where tablename='discovered_projects' and policyname='dp_select_members') then
    create policy dp_select_members on public.discovered_projects for select to authenticated
      using (exists (select 1 from public.workspace_members wm
                     where wm.workspace_id = discovered_projects.workspace_id
                       and wm.user_id = auth.uid()));
  end if;

  if not exists (select 1 from pg_policies
                 where tablename='discovered_projects' and policyname='dp_update_members') then
    create policy dp_update_members on public.discovered_projects for update to authenticated
      using (exists (select 1 from public.workspace_members wm
                     where wm.workspace_id = discovered_projects.workspace_id
                       and wm.user_id = auth.uid()))
      with check (exists (select 1 from public.workspace_members wm
                          where wm.workspace_id = discovered_projects.workspace_id
                            and wm.user_id = auth.uid()));
  end if;

  if not exists (select 1 from pg_policies
                 where tablename='vacuum_runs' and policyname='vr_select_members') then
    create policy vr_select_members on public.vacuum_runs for select to authenticated
      using (exists (select 1 from public.workspace_members wm
                     where wm.workspace_id = vacuum_runs.workspace_id
                       and wm.user_id = auth.uid()));
  end if;
end $$;

-- No INSERT/DELETE policy by design: only the service-role key writes new rows.
