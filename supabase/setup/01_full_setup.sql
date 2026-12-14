-- ============================================================
-- NGU BID PLATFORM — FULL DATABASE SETUP (run this FIRST)
-- Paste this entire file into: Supabase Dashboard > SQL Editor
--   > New Query > (paste) > Run.
--
-- This builds BOTH layers:
--   1) The reusable multi-tenant CHASSIS (workspaces, members,
--      profiles, auth triggers, row-level security, file storage)
--   2) The construction DOMAIN tables (bids, estimates, etc.) —
--      a reference example you can later swap per business.
--
-- Safe to re-run: every statement is idempotent.
-- Generated 2026-06-13 by combining the two repo migrations.
-- ============================================================

-- ############################################################
-- PART 1 OF 2 — initial_schema (core tables + storage + RLS)
-- ############################################################

-- ============================================================
-- NGU Bid Platform — Full Database Schema + Storage
-- Safe to re-run (idempotent via IF NOT EXISTS / OR REPLACE)
-- Run in: Supabase > SQL Editor > New Query > Run All
-- ============================================================

-- Enable UUID generation
create extension if not exists "uuid-ossp";

-- ============================================================
-- COMPANIES
-- ============================================================
create table if not exists companies (
  id         uuid primary key default uuid_generate_v4(),
  name       text not null,
  type       text check (type in ('GC','Owner','Architect','Engineer','Subcontractor','Other')) default 'GC',
  website    text,
  phone      text,
  email      text,
  address    text,
  city       text,
  state      text default 'TX',
  notes      text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- ============================================================
-- CONTACTS
-- ============================================================
create table if not exists contacts (
  id         uuid primary key default uuid_generate_v4(),
  company_id uuid references companies(id) on delete set null,
  first_name text not null,
  last_name  text,
  title      text,
  email      text,
  phone      text,
  mobile     text,
  notes      text,
  source     text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- ============================================================
-- BIDS
-- ============================================================
create table if not exists bids (
  id                text primary key,
  thread_id         text,
  email_received    date,
  project_name      text not null,
  address           text,
  city              text,
  state             text default 'TX',
  gc_name           text,
  gc_email          text,
  gc_contact_name   text,
  gc_contact_phone  text,
  company_id        uuid references companies(id) on delete set null,
  contact_id        uuid references contacts(id) on delete set null,
  bid_due_date      date,
  bid_due_time      text,
  proposed_start_date date,
  submit_to         text,
  scope             text,
  trades            text[],
  plans_link        text,
  source            text,
  status            text check (status in ('New','Reviewing','Active','Submitted','Won','Lost','Declined','Expired')) default 'New',
  our_bid_amount    numeric(12,2),
  awarded_amount    numeric(12,2),
  notes             text,
  created_at        timestamptz default now(),
  updated_at        timestamptz default now()
);

-- ============================================================
-- BID ACTIVITY LOG
-- ============================================================
create table if not exists bid_activity (
  id         uuid primary key default uuid_generate_v4(),
  bid_id     text references bids(id) on delete cascade,
  user_id    uuid references auth.users(id) on delete set null,
  type       text check (type in ('status_change','note','email_sent','call','file_upload','estimate_created','proposal_sent')) not null,
  content    text,
  metadata   jsonb default '{}',
  created_at timestamptz default now()
);

-- ============================================================
-- DOCUMENTS
-- ============================================================
create table if not exists documents (
  id           uuid primary key default uuid_generate_v4(),
  bid_id       text references bids(id) on delete cascade,
  estimate_id  uuid,
  name         text not null,
  type         text check (type in ('plans','specs','addendum','proposal','estimate','other')) default 'other',
  storage_path text not null,
  file_size    bigint,
  mime_type    text,
  uploaded_by  uuid references auth.users(id) on delete set null,
  created_at   timestamptz default now()
);

-- ============================================================
-- ESTIMATES
-- ============================================================
create table if not exists estimates (
  id           uuid primary key default uuid_generate_v4(),
  bid_id       text references bids(id) on delete cascade,
  name         text not null default 'Estimate',
  status       text check (status in ('Draft','In Review','Approved','Submitted','Archived')) default 'Draft',
  total_amount numeric(12,2),
  markup_pct   numeric(5,2) default 10.0,
  margin_pct   numeric(5,2) default 8.0,
  trades       text[],
  notes        text,
  ai_summary   text,
  line_items   jsonb default '[]',
  created_by   uuid references auth.users(id) on delete set null,
  created_at   timestamptz default now(),
  updated_at   timestamptz default now()
);

-- Add FK from documents to estimates (safe re-run)
do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'fk_estimate' and conrelid = 'documents'::regclass
  ) then
    alter table documents add constraint fk_estimate
      foreign key (estimate_id) references estimates(id) on delete set null;
  end if;
end $$;

-- ============================================================
-- PROPOSALS
-- ============================================================
create table if not exists proposals (
  id              uuid primary key default uuid_generate_v4(),
  bid_id          text references bids(id) on delete cascade,
  estimate_id     uuid references estimates(id) on delete set null,
  subject         text not null,
  body_draft      text,
  body_final      text,
  status          text check (status in ('Draft','Reviewed','Sent','Declined')) default 'Draft',
  sent_at         timestamptz,
  sent_by         uuid references auth.users(id) on delete set null,
  gmail_thread_id text,
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

-- ============================================================
-- CONVERSATIONS
-- ============================================================
create table if not exists conversations (
  id              uuid primary key default uuid_generate_v4(),
  bid_id          text references bids(id) on delete cascade,
  contact_id      uuid references contacts(id) on delete set null,
  gmail_thread_id text,
  subject         text,
  snippet         text,
  direction       text check (direction in ('inbound','outbound')) default 'inbound',
  date            timestamptz,
  created_at      timestamptz default now()
);

-- ============================================================
-- PROFILES (extends auth.users)
-- ============================================================
create table if not exists profiles (
  id                   uuid primary key references auth.users(id) on delete cascade,
  full_name            text,
  title                text,
  avatar_url           text,
  role                 text check (role in ('admin','estimator','viewer')) default 'estimator',
  google_refresh_token text,
  google_access_token  text,
  google_token_expiry  timestamptz,
  gmail_synced_at      timestamptz,
  created_at           timestamptz default now(),
  updated_at           timestamptz default now()
);

-- ============================================================
-- AUTO-CREATE PROFILE ON SIGNUP
-- ============================================================
create or replace function handle_new_user()
returns trigger language plpgsql security definer as $$
begin
  insert into public.profiles (id, full_name, role)
  values (
    new.id,
    new.raw_user_meta_data->>'full_name',
    coalesce(new.raw_user_meta_data->>'role', 'estimator')
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure handle_new_user();

-- ============================================================
-- UPDATED_AT TRIGGERS
-- ============================================================
create or replace function update_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists bids_updated_at      on bids;
create trigger bids_updated_at      before update on bids      for each row execute procedure update_updated_at();
drop trigger if exists estimates_updated_at on estimates;
create trigger estimates_updated_at before update on estimates  for each row execute procedure update_updated_at();
drop trigger if exists proposals_updated_at on proposals;
create trigger proposals_updated_at before update on proposals  for each row execute procedure update_updated_at();
drop trigger if exists companies_updated_at on companies;
create trigger companies_updated_at before update on companies  for each row execute procedure update_updated_at();
drop trigger if exists contacts_updated_at  on contacts;
create trigger contacts_updated_at  before update on contacts   for each row execute procedure update_updated_at();
drop trigger if exists profiles_updated_at  on profiles;
create trigger profiles_updated_at  before update on profiles   for each row execute procedure update_updated_at();

-- ============================================================
-- ROW LEVEL SECURITY
-- ============================================================
alter table bids          enable row level security;
alter table bid_activity  enable row level security;
alter table companies     enable row level security;
alter table contacts      enable row level security;
alter table documents     enable row level security;
alter table estimates     enable row level security;
alter table proposals     enable row level security;
alter table conversations enable row level security;
alter table profiles      enable row level security;

-- Full access for authenticated users (adjust per role as needed)
do $$ begin
  if not exists (select 1 from pg_policies where tablename='bids'          and policyname='auth_full') then
    create policy "auth_full" on bids          for all to authenticated using (true) with check (true); end if;
  if not exists (select 1 from pg_policies where tablename='bid_activity'  and policyname='auth_full') then
    create policy "auth_full" on bid_activity  for all to authenticated using (true) with check (true); end if;
  if not exists (select 1 from pg_policies where tablename='companies'     and policyname='auth_full') then
    create policy "auth_full" on companies     for all to authenticated using (true) with check (true); end if;
  if not exists (select 1 from pg_policies where tablename='contacts'      and policyname='auth_full') then
    create policy "auth_full" on contacts      for all to authenticated using (true) with check (true); end if;
  if not exists (select 1 from pg_policies where tablename='documents'     and policyname='auth_full') then
    create policy "auth_full" on documents     for all to authenticated using (true) with check (true); end if;
  if not exists (select 1 from pg_policies where tablename='estimates'     and policyname='auth_full') then
    create policy "auth_full" on estimates     for all to authenticated using (true) with check (true); end if;
  if not exists (select 1 from pg_policies where tablename='proposals'     and policyname='auth_full') then
    create policy "auth_full" on proposals     for all to authenticated using (true) with check (true); end if;
  if not exists (select 1 from pg_policies where tablename='conversations' and policyname='auth_full') then
    create policy "auth_full" on conversations for all to authenticated using (true) with check (true); end if;
  if not exists (select 1 from pg_policies where tablename='profiles'      and policyname='read_all') then
    create policy "read_all"  on profiles for select to authenticated using (true); end if;
  if not exists (select 1 from pg_policies where tablename='profiles'      and policyname='update_own') then
    create policy "update_own" on profiles for update to authenticated using (auth.uid() = id); end if;
  if not exists (select 1 from pg_policies where tablename='profiles'      and policyname='insert_own') then
    create policy "insert_own" on profiles for insert to authenticated with check (auth.uid() = id); end if;
end $$;

-- ============================================================
-- STORAGE BUCKET: "documents" (private, 100MB max)
-- ============================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'documents',
  'documents',
  false,
  104857600,
  array['application/pdf','image/png','image/jpeg','image/jpg','image/webp','image/gif','image/heic']
)
on conflict (id) do update set file_size_limit = excluded.file_size_limit;

-- Storage RLS is installed after tenant helpers are defined below.

-- ============================================================
-- HELPER FUNCTION: get current user role
-- ============================================================
create or replace function get_user_role()
returns text language sql stable security definer as $$
  select role from public.profiles where id = auth.uid();
$$;


-- ############################################################
-- PART 2 OF 2 — tenant_scoping (workspaces + per-tenant RLS)
-- ############################################################

-- ============================================================
-- Tenant scoping: workspaces + workspace_members + RLS
-- Safe to re-run (idempotent via IF NOT EXISTS / OR REPLACE)
-- Run in: Supabase > SQL Editor > New Query > Run All
--
-- Backfills all existing data into a "NGU Construction" workspace
-- and adds all existing users as members. New self-signups get NO
-- workspace (and therefore no data access) until added to
-- workspace_members — this is intentional.
-- ============================================================

-- ============================================================
-- 1. WORKSPACES + MEMBERS
-- ============================================================
create table if not exists workspaces (
  id         uuid primary key default uuid_generate_v4(),
  name       text not null,
  settings   jsonb default '{}',
  default_markup_pct numeric(5,2) not null default 10.0,
  default_margin_pct numeric(5,2) not null default 8.0,
  default_trades text[] not null default array[
    'Concrete','Earthwork','Asphalt/Paving','Drainage','Utilities',
    'Masonry','Structural Steel','Striping','Sitework'
  ]::text[],
  -- Role -> Claude model id overrides for the AI features; empty = app defaults.
  ai_models  jsonb not null default '{}'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table if not exists workspace_members (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id      uuid not null references profiles(id) on delete cascade,
  role         text not null check (role in ('owner','admin','estimator','viewer')) default 'estimator',
  created_at   timestamptz default now(),
  primary key (workspace_id, user_id)
);

drop trigger if exists workspaces_updated_at on workspaces;
create trigger workspaces_updated_at before update on workspaces
  for each row execute procedure update_updated_at();

-- ============================================================
-- 2. HELPER FUNCTIONS (security definer: avoid RLS recursion)
-- ============================================================
create or replace function is_workspace_member(ws uuid)
returns boolean language sql stable security definer as $$
  select exists (
    select 1 from public.workspace_members
    where workspace_id = ws and user_id = auth.uid()
  );
$$;

create or replace function shares_workspace_with(target uuid)
returns boolean language sql stable security definer as $$
  select exists (
    select 1
    from public.workspace_members a
    join public.workspace_members b on a.workspace_id = b.workspace_id
    where a.user_id = auth.uid() and b.user_id = target
  );
$$;

-- ============================================================
-- 3. ADD workspace_id TO EVERY BUSINESS TABLE
-- ============================================================
alter table companies     add column if not exists workspace_id uuid references workspaces(id) on delete cascade;
alter table contacts      add column if not exists workspace_id uuid references workspaces(id) on delete cascade;
alter table bids          add column if not exists workspace_id uuid references workspaces(id) on delete cascade;
alter table bid_activity  add column if not exists workspace_id uuid references workspaces(id) on delete cascade;
alter table documents     add column if not exists workspace_id uuid references workspaces(id) on delete cascade;
alter table estimates     add column if not exists workspace_id uuid references workspaces(id) on delete cascade;
alter table proposals     add column if not exists workspace_id uuid references workspaces(id) on delete cascade;
alter table conversations add column if not exists workspace_id uuid references workspaces(id) on delete cascade;

-- ============================================================
-- 4. BACKFILL: everything existing belongs to NGU Construction
-- ============================================================
do $$
declare ws uuid;
begin
  select id into ws from workspaces where name = 'NGU Construction' limit 1;
  if ws is null then
    insert into workspaces (name) values ('NGU Construction') returning id into ws;
  end if;

  update companies     set workspace_id = ws where workspace_id is null;
  update contacts      set workspace_id = ws where workspace_id is null;
  update bids          set workspace_id = ws where workspace_id is null;
  update bid_activity  set workspace_id = ws where workspace_id is null;
  update documents     set workspace_id = ws where workspace_id is null;
  update estimates     set workspace_id = ws where workspace_id is null;
  update proposals     set workspace_id = ws where workspace_id is null;
  update conversations set workspace_id = ws where workspace_id is null;

  -- All existing users become members of the NGU workspace,
  -- carrying over their profile role.
  insert into workspace_members (workspace_id, user_id, role)
  select ws, id, coalesce(role, 'estimator') from profiles
  on conflict (workspace_id, user_id) do nothing;
end $$;

-- Enforce NOT NULL now that everything is backfilled
alter table companies     alter column workspace_id set not null;
alter table contacts      alter column workspace_id set not null;
alter table bids          alter column workspace_id set not null;
alter table bid_activity  alter column workspace_id set not null;
alter table documents     alter column workspace_id set not null;
alter table estimates     alter column workspace_id set not null;
alter table proposals     alter column workspace_id set not null;
alter table conversations alter column workspace_id set not null;

-- ============================================================
-- 5. INDEXES (every query is now scoped by workspace_id)
-- ============================================================
create index if not exists companies_workspace_idx     on companies(workspace_id);
create index if not exists contacts_workspace_idx      on contacts(workspace_id);
create index if not exists bids_workspace_idx          on bids(workspace_id);
create index if not exists bid_activity_workspace_idx  on bid_activity(workspace_id);
create index if not exists documents_workspace_idx     on documents(workspace_id);
create index if not exists estimates_workspace_idx     on estimates(workspace_id);
create index if not exists proposals_workspace_idx     on proposals(workspace_id);
create index if not exists conversations_workspace_idx on conversations(workspace_id);
create index if not exists workspace_members_user_idx  on workspace_members(user_id);

-- Upsert targets for gmail/sync (were previously unscoped on name/email)
create unique index if not exists companies_workspace_name_key on companies(workspace_id, name);
create unique index if not exists contacts_workspace_email_key on contacts(workspace_id, email);

-- ============================================================
-- 6. RLS: replace permissive auth_full with workspace scoping
-- ============================================================
alter table workspaces        enable row level security;
alter table workspace_members enable row level security;

-- Members can read their own workspace; writes go through service role only.
drop policy if exists "member_read" on workspaces;
create policy "member_read" on workspaces
  for select to authenticated using (is_workspace_member(id));

drop policy if exists "member_read" on workspace_members;
create policy "member_read" on workspace_members
  for select to authenticated using (is_workspace_member(workspace_id));

-- Business tables: full access for members of the row's workspace.
do $$
declare t text;
begin
  foreach t in array array['companies','contacts','bids','bid_activity','documents','estimates','proposals','conversations']
  loop
    execute format('drop policy if exists "auth_full" on %I', t);
    execute format('drop policy if exists "workspace_member_all" on %I', t);
    execute format(
      'create policy "workspace_member_all" on %I for all to authenticated
         using (is_workspace_member(workspace_id))
         with check (is_workspace_member(workspace_id))', t);
  end loop;
end $$;

-- ============================================================
-- 7. PROFILES: close cross-tenant read + self-role-escalation
-- ============================================================
-- Old "read_all" let any authenticated user read every profile
-- (including Google tokens via select *). Scope to shared workspace.
drop policy if exists "read_all" on profiles;
drop policy if exists "read_same_workspace" on profiles;
create policy "read_same_workspace" on profiles
  for select to authenticated
  using (id = auth.uid() or shares_workspace_with(id));

-- Column-level guard: clients may update their own profile (update_own
-- policy, unchanged) but NOT role or Google token columns. The service
-- role (API routes, OAuth callback) is unaffected.
revoke update on table profiles from authenticated;
grant update (full_name, title, avatar_url) on table profiles to authenticated;

-- ############################################################
-- HYBRID SUBSCRIPTION/API TAKEOFF FEATURE
-- ############################################################

-- Hybrid subscription/API takeoff mode and atomic subscription import.
alter table public.workspaces
  add column if not exists takeoff_source text not null default 'subscription';

alter table public.workspaces drop constraint if exists workspaces_takeoff_source_check;
alter table public.workspaces add constraint workspaces_takeoff_source_check
  check (takeoff_source in ('subscription', 'api', 'api_opus', 'api_sonnet'));

alter table public.estimates
  add column if not exists takeoff jsonb not null default '{}'::jsonb;

-- A discard is a durable ownership decision, not a check followed by a storage
-- delete. Document registration takes the same advisory lock and rejects a
-- claimed path, so no transaction can commit a row after its object is deleted.
create table if not exists public.document_discard_claims (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  storage_path text not null,
  claimed_at timestamptz not null default now(),
  primary key (workspace_id, storage_path),
  check (length(storage_path) between 1 and 500)
);

revoke all on table public.document_discard_claims from public, anon, authenticated;
grant all on table public.document_discard_claims to service_role;

create or replace function public.reject_discarded_document_path()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(new.workspace_id::text || chr(31) || new.storage_path, 0)
  );
  if exists (
    select 1 from public.document_discard_claims c
     where c.workspace_id = new.workspace_id and c.storage_path = new.storage_path
  ) then
    raise exception 'document path is being discarded' using errcode = '55000';
  end if;
  return new;
end;
$$;

drop trigger if exists documents_reject_discarded_path on public.documents;
create trigger documents_reject_discarded_path
before insert or update of workspace_id, storage_path on public.documents
for each row execute function public.reject_discarded_document_path();

create or replace function public.claim_document_discards(
  p_workspace_id uuid,
  p_paths text[]
) returns table(storage_path text)
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_role text;
  v_path text;
  v_service boolean := coalesce(auth.jwt()->>'role', '') = 'service_role';
begin
  if p_workspace_id is null or p_paths is null or cardinality(p_paths) not between 1 and 500 then
    raise exception 'invalid discard request' using errcode = '22023';
  end if;
  if not v_service then
    if v_user is null then raise exception 'authentication required' using errcode = '42501'; end if;
    select wm.role into v_role
      from public.workspace_members wm
     where wm.workspace_id = p_workspace_id and wm.user_id = v_user;
    if v_role is null or v_role not in ('owner', 'admin', 'estimator') then
      raise exception 'writer membership required' using errcode = '42501';
    end if;
  end if;
  if exists (
    select 1 from unnest(p_paths) p(path)
     where p.path is null
        or length(p.path) not between 1 and 500
        or left(p.path, length(p_workspace_id::text) + 1) <> p_workspace_id::text || '/'
  ) then raise exception 'discard path is outside workspace' using errcode = '42501'; end if;

  for v_path in select distinct p.path from unnest(p_paths) p(path) order by p.path loop
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(p_workspace_id::text || chr(31) || v_path, 0)
    );
    if not exists (
      select 1 from public.documents d
       where d.workspace_id = p_workspace_id and d.storage_path = v_path
    ) then
      insert into public.document_discard_claims(workspace_id, storage_path)
      values (p_workspace_id, v_path)
      on conflict do nothing;
    end if;
  end loop;

  return query
    select c.storage_path
      from public.document_discard_claims c
     where c.workspace_id = p_workspace_id
       and c.storage_path = any(p_paths)
       and not exists (
         select 1 from public.documents d
          where d.workspace_id = p_workspace_id and d.storage_path = c.storage_path
       )
     order by c.storage_path;
end;
$$;

revoke execute on function public.claim_document_discards(uuid, text[])
  from public, anon, authenticated, service_role;
grant execute on function public.claim_document_discards(uuid, text[])
  to authenticated, service_role;

create or replace function public.import_subscription_estimate(
  p_workspace_id uuid,
  p_bid_id text,
  p_estimate jsonb,
  p_trades text[],
  p_takeoff jsonb,
  p_documents jsonb
) returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_role text;
  v_takeoff_source text;
  v_estimate_id uuid;
  v_prefix text := p_workspace_id::text || '/bids/' || coalesce(nullif(p_bid_id, ''), 'unfiled') || '/';
  v_subtotal numeric;
  v_markup_amount numeric;
  v_subtotal_with_markup numeric;
  v_expected_total numeric;
  v_valid_trades constant text[] := array[
    'Concrete','Earthwork','Asphalt/Paving','Drainage','Utilities','Sitework','Striping',
    'Demolition','Erosion Control','Retaining Walls','Fencing & Gates','Landscaping & Irrigation',
    'Surveying & Layout','Masonry','Structural Steel','Precast Concrete','Wood Framing',
    'Metal Framing','Roofing','Waterproofing & Insulation','Doors, Frames & Hardware',
    'Glass & Glazing','Exterior Finishes','Drywall & Plaster','Acoustical Ceilings','Flooring',
    'Painting & Coatings','Millwork & Casework','Specialties','Equipment & Appliances',
    'Furnishings','Plumbing','HVAC / Mechanical','Electrical','Fire Protection','Fire Alarm',
    'Low Voltage & Data','Elevators & Conveying','General Conditions','Mobilization','Permits & Fees',
    'Testing & Inspection','Bonds & Insurance','Contingency','Other'
  ]::text[];
begin
  if v_user is null then raise exception 'authentication required' using errcode = '42501'; end if;

  select wm.role into v_role
    from public.workspace_members wm
   where wm.workspace_id = p_workspace_id and wm.user_id = v_user;
  if v_role is null or v_role not in ('owner', 'admin', 'estimator') then
    raise exception 'writer membership required' using errcode = '42501';
  end if;

  select w.takeoff_source into v_takeoff_source
    from public.workspaces w where w.id = p_workspace_id;
  if v_takeoff_source is distinct from 'subscription' then
    raise exception 'workspace is not in subscription takeoff mode' using errcode = '55000';
  end if;

  if p_bid_id is not null and not exists (
    select 1 from public.bids b where b.id = p_bid_id and b.workspace_id = p_workspace_id
  ) then raise exception 'bid not found in workspace' using errcode = '23503'; end if;

  if jsonb_typeof(p_estimate) is distinct from 'object'
     or jsonb_typeof(p_takeoff) is distinct from 'object'
     or jsonb_typeof(p_documents) is distinct from 'array' then
    raise exception 'invalid import payload' using errcode = '22023';
  end if;

  if p_trades is null or cardinality(p_trades) not between 1 and cardinality(v_valid_trades)
     or exists (
       select 1 from unnest(p_trades) trade
        where trade is null or nullif(btrim(trade), '') is null
           or not (trade = any(v_valid_trades))
     )
     or (select count(distinct trade) from unnest(p_trades) trade) <> cardinality(p_trades) then
    raise exception 'invalid trade scope' using errcode = '22023';
  end if;

  if p_takeoff->>'source' is distinct from 'claude-code/ngu-takeoff'
     or not coalesce(
       jsonb_typeof(p_takeoff->'confidence') = 'null'
       or (jsonb_typeof(p_takeoff->'confidence') = 'string'
           and p_takeoff->>'confidence' in ('high', 'medium', 'low')),
       false
     )
     or jsonb_typeof(p_takeoff->'assumptions') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'exclusions') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'missing_documents') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'documents_reviewed') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'documents_skipped') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'adjustments') is distinct from 'array'
     or jsonb_array_length(p_takeoff->'assumptions') > 1000
     or jsonb_array_length(p_takeoff->'exclusions') > 1000
     or jsonb_array_length(p_takeoff->'missing_documents') > 1000
     or jsonb_array_length(p_takeoff->'documents_reviewed') > 1000
     or jsonb_array_length(p_takeoff->'documents_skipped') > 1000
     or jsonb_array_length(p_takeoff->'adjustments') > 5000
     or exists (select 1 from jsonb_array_elements(p_takeoff->'assumptions') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or exists (select 1 from jsonb_array_elements(p_takeoff->'exclusions') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or exists (select 1 from jsonb_array_elements(p_takeoff->'missing_documents') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or exists (select 1 from jsonb_array_elements(p_takeoff->'documents_reviewed') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or exists (select 1 from jsonb_array_elements(p_takeoff->'documents_skipped') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'assumptions') item) <> jsonb_array_length(p_takeoff->'assumptions')
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'exclusions') item) <> jsonb_array_length(p_takeoff->'exclusions')
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'missing_documents') item) <> jsonb_array_length(p_takeoff->'missing_documents')
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'documents_reviewed') item) <> jsonb_array_length(p_takeoff->'documents_reviewed')
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'documents_skipped') item) <> jsonb_array_length(p_takeoff->'documents_skipped')
     or jsonb_typeof(p_takeoff->'analyzed_at') is distinct from 'string'
     or length(p_takeoff->>'analyzed_at') not between 1 and 40
     or exists (
       select 1 from jsonb_array_elements(p_takeoff->'adjustments') a
        where jsonb_typeof(a) is distinct from 'object'
           or a->>'kind' is null or a->>'kind' not in ('allowance', 'total_corrected')
           or nullif(btrim(a->>'trade'), '') is null
           or not ((a->>'trade') = any(v_valid_trades))
           or coalesce(length(btrim(a->>'description')), 0) not between 1 and 1000
           or jsonb_typeof(a->'was') is distinct from 'number'
           or jsonb_typeof(a->'now') is distinct from 'number'
           or (a->>'was')::numeric not between 0 and 9999999999.99
           or (a->>'now')::numeric not between 0 and 9999999999.99
     ) then raise exception 'invalid takeoff schema' using errcode = '22023'; end if;

  -- The cast is intentionally inside the transaction: an invalid timestamp is
  -- a hard validation failure and rolls the entire direct RPC call back.
  perform (p_takeoff->>'analyzed_at')::timestamptz;

  if jsonb_typeof(p_estimate->'line_items') is distinct from 'array'
     or jsonb_array_length(p_estimate->'line_items') not between 1 and 5000
     or jsonb_typeof(p_estimate->'total_amount') is distinct from 'number'
     or jsonb_typeof(p_estimate->'markup_pct') is distinct from 'number'
     or jsonb_typeof(p_estimate->'margin_pct') is distinct from 'number'
     or jsonb_typeof(p_estimate->'name') is distinct from 'string'
     or coalesce(length(btrim(p_estimate->>'name')), 0) not between 1 and 200
     or jsonb_typeof(p_estimate->'ai_summary') is distinct from 'string'
     or coalesce(length(btrim(p_estimate->>'ai_summary')), 0) not between 1 and 20000
     or not (p_estimate ? 'notes')
     or (jsonb_typeof(p_estimate->'notes') not in ('string', 'null'))
     or (jsonb_typeof(p_estimate->'notes') = 'string' and length(p_estimate->>'notes') > 20000)
     or (p_estimate->>'total_amount')::numeric not between 0 and 9999999999.99
     or (p_estimate->>'markup_pct')::numeric not between 0 and 100
     or (p_estimate->>'margin_pct')::numeric not between 0 and 100
     or exists (
       select 1 from jsonb_array_elements(p_estimate->'line_items') li
        where jsonb_typeof(li) is distinct from 'object'
           or coalesce(length(btrim(li->>'description')), 0) not between 1 and 1000
           or coalesce(length(btrim(li->>'unit')), 0) not between 1 and 30
           or nullif(btrim(li->>'trade'), '') is null
           or not ((li->>'trade') = any(p_trades))
           or jsonb_typeof(li->'qty') is distinct from 'number'
           or jsonb_typeof(li->'unit_price') is distinct from 'number'
           or jsonb_typeof(li->'total') is distinct from 'number'
           or (li->>'qty')::numeric not between 0 and 1000000000000
           or (li->>'unit_price')::numeric not between 0 and 9999999999.99
           or (li->>'total')::numeric not between 0 and 9999999999.99
           or round(((li->>'qty')::numeric * (li->>'unit_price')::numeric), 2) <> (li->>'total')::numeric
           or (li ? 'basis' and (jsonb_typeof(li->'basis') is distinct from 'string' or length(li->>'basis') > 4000))
     ) then raise exception 'invalid estimate schema or numeric range' using errcode = '22023'; end if;

  select round(sum((li->>'total')::numeric), 2)
    into v_subtotal from jsonb_array_elements(p_estimate->'line_items') li;
  v_markup_amount := round(v_subtotal * ((p_estimate->>'markup_pct')::numeric / 100), 2);
  v_subtotal_with_markup := round(v_subtotal + v_markup_amount, 2);
  v_expected_total := round(
    v_subtotal_with_markup
      + round(v_subtotal_with_markup * ((p_estimate->>'margin_pct')::numeric / 100), 2),
    2
  );
  if (p_estimate->>'total_amount')::numeric <> v_expected_total then
    raise exception 'estimate total does not match normalized line-item math' using errcode = '22023';
  end if;

  if jsonb_array_length(p_documents) > 100
     or (select count(distinct d->>'storage_path') from jsonb_array_elements(p_documents) d)
          <> jsonb_array_length(p_documents)
     or exists (
       select 1 from jsonb_array_elements(p_documents) d
        where jsonb_typeof(d) is distinct from 'object'
           or jsonb_typeof(d->'name') is distinct from 'string'
           or coalesce(length(btrim(d->>'name')), 0) not between 1 and 255
           or jsonb_typeof(d->'storage_path') is distinct from 'string'
           or coalesce(length(btrim(d->>'storage_path')), 0) not between 1 and 500
           or jsonb_typeof(d->'file_size') is distinct from 'number'
           or (d->>'file_size')::numeric <> trunc((d->>'file_size')::numeric)
           or (d->>'file_size')::bigint not between 1 and 104857600
           or jsonb_typeof(d->'mime_type') is distinct from 'string'
           or d->>'mime_type' not in ('application/pdf','image/png','image/jpeg','image/jpg','image/webp','image/gif','image/heic')
           or left(d->>'storage_path', length(v_prefix)) <> v_prefix
           or d->>'storage_path' in (v_prefix, '')
           or d->>'storage_path' like '%/../%'
           or d->>'storage_path' like '%/./%'
           or not exists (
             select 1 from storage.objects o
              where o.bucket_id = 'documents' and o.name = d->>'storage_path'
                and (o.metadata->>'size')::bigint = (d->>'file_size')::bigint
           )
     ) then raise exception 'unverified or invalid storage object' using errcode = '22023'; end if;

  insert into public.estimates (
    workspace_id, bid_id, name, status, total_amount, markup_pct, margin_pct,
    trades, notes, ai_summary, line_items, takeoff, created_by
  ) values (
    p_workspace_id, p_bid_id, p_estimate->>'name', 'Draft',
    v_expected_total, (p_estimate->>'markup_pct')::numeric,
    (p_estimate->>'margin_pct')::numeric, p_trades,
    nullif(p_estimate->>'notes', ''), p_estimate->>'ai_summary',
    p_estimate->'line_items', p_takeoff, v_user
  ) returning id into v_estimate_id;

  insert into public.documents (
    workspace_id, bid_id, estimate_id, name, type, storage_path, file_size, mime_type, uploaded_by
  )
  select p_workspace_id, p_bid_id, v_estimate_id, d->>'name', 'plans',
         d->>'storage_path', (d->>'file_size')::bigint, d->>'mime_type', v_user
    from jsonb_array_elements(p_documents) d
   order by d->>'storage_path';

  return jsonb_build_object(
    'estimate_id', v_estimate_id,
    'workspace_id', p_workspace_id,
    'trades', to_jsonb(p_trades),
    'line_items', p_estimate->'line_items',
    'takeoff', p_takeoff,
    'document_count', jsonb_array_length(p_documents)
  );
end;
$$;

revoke execute on function public.import_subscription_estimate(uuid, text, jsonb, text[], jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.import_subscription_estimate(uuid, text, jsonb, text[], jsonb, jsonb)
  to authenticated;

-- Workspace-scoped Storage RLS (matches the final security migration).
create or replace function public.safe_uuid(t text)
returns uuid language plpgsql immutable set search_path = '' as $$
begin
  return t::uuid;
exception when others then
  return null;
end;
$$;

drop policy if exists "docs_upload" on storage.objects;
drop policy if exists "docs_read" on storage.objects;
drop policy if exists "docs_delete" on storage.objects;
drop policy if exists "docs_workspace_member" on storage.objects;

create policy "docs_workspace_member" on storage.objects
  for all to authenticated
  using (
    bucket_id = 'documents'
    and is_workspace_member(safe_uuid((storage.foldername(name))[1]))
  )
  with check (
    bucket_id = 'documents'
    and is_workspace_member(safe_uuid((storage.foldername(name))[1]))
  );

-- ============================================================
-- DURABLE PAID ESTIMATE JOBS, RECOVERY, AND IDEMPOTENT IMPORTS
-- ============================================================
-- The durable-job read policy below uses a private helper so it cannot be
-- exposed as a PostgREST RPC. Define and grant it before creating the policy.
create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated, service_role;

create or replace function private.is_workspace_member(ws uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.workspace_members
     where workspace_id = ws
       and user_id = (select auth.uid())
  );
$$;
revoke all on function private.is_workspace_member(uuid) from public, anon;
grant execute on function private.is_workspace_member(uuid) to authenticated, service_role;

-- "unfiled" is the reserved storage segment for documents without a bid. A
-- real bid with that id would share its object prefix with unattached uploads.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'bids_id_not_reserved_unfiled'
       and conrelid = 'public.bids'::regclass
  ) then
    alter table public.bids add constraint bids_id_not_reserved_unfiled
      check (lower(id) <> 'unfiled') not valid;
  end if;
end;
$$;
alter table public.bids validate constraint bids_id_not_reserved_unfiled;

alter table public.documents
  add column if not exists ai_file_id text,
  add column if not exists ai_file_uploaded_at timestamptz;
alter table public.estimates
  add column if not exists locked_at timestamptz;

create table if not exists public.background_jobs (
  id uuid primary key default uuid_generate_v4(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  kind text not null check (kind in ('estimate_create', 'estimate_reanalyze', 'gmail_detect_bids')),
  resource_id text,
  dedupe_key text,
  label text,
  requested_by uuid references auth.users(id) on delete set null,
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  input jsonb,
  result jsonb,
  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists background_jobs_one_active_per_key_idx
  on public.background_jobs(workspace_id, dedupe_key) where status in ('queued', 'running');
alter table public.background_jobs enable row level security;
drop policy if exists "background_jobs_member_read" on public.background_jobs;
create policy "background_jobs_member_read" on public.background_jobs for select to authenticated
  using (private.is_workspace_member(workspace_id));
revoke all on table public.background_jobs from anon, authenticated;
grant select on table public.background_jobs to authenticated;
grant all on table public.background_jobs to service_role;

-- Durable accepted-upload recovery, atomic paid commits, and retry-safe imports.

alter table public.background_jobs
  add column if not exists cleanup_paths text[] not null default '{}'::text[],
  add column if not exists upload_cleanup_status text not null default 'not_required',
  add column if not exists upload_cleanup_attempted_at timestamptz,
  add column if not exists upload_cleanup_error text;

alter table public.background_jobs drop constraint if exists background_jobs_upload_cleanup_status_check;
alter table public.background_jobs add constraint background_jobs_upload_cleanup_status_check
  check (upload_cleanup_status in ('not_required', 'armed', 'complete'));
alter table public.background_jobs drop constraint if exists background_jobs_cleanup_paths_bounded_check;

-- Normalize legacy inputs before the constraint is installed.
with normalized as (
  select j.id,
         coalesce(array(
           select distinct value #>> '{}'
             from jsonb_array_elements(
               case when jsonb_typeof(j.input->'storage_paths') = 'array'
                    then j.input->'storage_paths' else '[]'::jsonb end
             ) value
            where jsonb_typeof(value) = 'string'
              and length(value #>> '{}') between 1 and 500
            order by value #>> '{}'
            limit 500
         ), '{}'::text[]) as v_cleanup_paths
    from public.background_jobs j
   where j.kind in ('estimate_create', 'estimate_reanalyze')
     and j.status <> 'succeeded'
)
update public.background_jobs j
   set cleanup_paths = v_cleanup_paths,
       upload_cleanup_status = case when cardinality(v_cleanup_paths) > 0 then 'armed' else 'not_required' end
  from normalized n
 where j.id = n.id;

alter table public.background_jobs add constraint background_jobs_cleanup_paths_bounded_check
  check (cardinality(cleanup_paths) <= 500 and not (upload_cleanup_status = 'armed' and cardinality(cleanup_paths) = 0));

create index if not exists background_jobs_failed_upload_cleanup_idx
  on public.background_jobs(upload_cleanup_attempted_at nulls first, created_at)
  where status = 'failed' and upload_cleanup_status = 'armed';

create unique index if not exists background_jobs_paid_request_identity_idx
  on public.background_jobs(workspace_id, dedupe_key)
  where dedupe_key like 'estimate_create_request:%'
     or dedupe_key like 'estimate_reanalyze_request:%';

-- Request UUIDs provide durable replay identity, while this resource index is
-- the independent cost guard: different tabs must not buy two reanalyses of
-- the same estimate at once.
create unique index if not exists background_jobs_one_active_reanalysis_per_resource_idx
  on public.background_jobs(workspace_id, resource_id)
  where kind = 'estimate_reanalyze' and resource_id is not null and status in ('queued', 'running');

alter table public.estimates
  add column if not exists subscription_import_key uuid,
  add column if not exists subscription_import_hash text;
alter table public.estimates drop constraint if exists estimates_subscription_import_pair_check;
alter table public.estimates add constraint estimates_subscription_import_pair_check check (
  (subscription_import_key is null) = (subscription_import_hash is null)
  and (subscription_import_hash is null or length(subscription_import_hash) = 32)
);
create unique index if not exists estimates_workspace_subscription_import_key_idx
  on public.estimates(workspace_id, subscription_import_key)
  where subscription_import_key is not null;

alter table public.estimates
  add column if not exists external_import_key uuid;
create unique index if not exists estimates_workspace_external_import_key_idx
  on public.estimates(workspace_id, external_import_key)
  where external_import_key is not null;

create or replace function public.expire_stale_background_jobs(
  p_limit integer default 50
) returns setof public.background_jobs
language plpgsql
security definer set search_path = ''
as $$
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if p_limit not between 1 and 100 then raise exception 'invalid limit' using errcode = '22023'; end if;
  return query
  with stale as (
    select j.id
      from public.background_jobs j
     where (j.status = 'running' and j.updated_at <= now() - interval '20 minutes')
        or (j.status = 'queued' and j.updated_at <= now() - interval '60 minutes')
     order by j.updated_at
     for update skip locked
     limit p_limit
  )
  update public.background_jobs j
     set status = 'failed',
         error_message = 'Background execution expired before completion.',
         finished_at = now(), updated_at = now()
    from stale
   where j.id = stale.id and j.status in ('queued', 'running')
  returning j.*;
end;
$$;

create or replace function public.lease_failed_upload_cleanup_jobs(
  p_limit integer default 10,
  p_lease_seconds integer default 300,
  p_job_id uuid default null
) returns setof public.background_jobs
language plpgsql
security definer set search_path = ''
as $$
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if p_limit not between 1 and 50 or p_lease_seconds not between 30 and 3600 then
    raise exception 'invalid lease request' using errcode = '22023';
  end if;
  return query
  with candidates as (
    select j.id
      from public.background_jobs j
     where j.status = 'failed'
       and j.upload_cleanup_status = 'armed'
       and (p_job_id is null or j.id = p_job_id)
       and (j.upload_cleanup_attempted_at is null
         or j.upload_cleanup_attempted_at < now() - make_interval(secs => p_lease_seconds))
     order by j.upload_cleanup_attempted_at nulls first, j.created_at
     for update skip locked
     limit p_limit
  )
  update public.background_jobs j
     set upload_cleanup_attempted_at = now(), upload_cleanup_error = null
    from candidates
   where j.id = candidates.id
  returning j.*;
end;
$$;

revoke execute on function public.expire_stale_background_jobs(integer) from public, anon, authenticated;
grant execute on function public.expire_stale_background_jobs(integer) to service_role;
revoke execute on function public.lease_failed_upload_cleanup_jobs(integer, integer, uuid) from public, anon, authenticated;
grant execute on function public.lease_failed_upload_cleanup_jobs(integer, integer, uuid) to service_role;

-- Validate every paid commit field before either business table can be changed.
create or replace function public.validate_paid_estimate_commit(
  p_workspace_id uuid, p_bid_id text, p_estimate jsonb, p_trades text[],
  p_takeoff jsonb, p_documents jsonb, p_result jsonb
) returns numeric
language plpgsql
security definer set search_path = ''
as $$
declare
  v_valid_trades constant text[] := array[
    'Concrete','Earthwork','Asphalt/Paving','Drainage','Utilities','Sitework','Striping',
    'Demolition','Erosion Control','Retaining Walls','Fencing & Gates','Landscaping & Irrigation',
    'Surveying & Layout','Masonry','Structural Steel','Precast Concrete','Wood Framing',
    'Metal Framing','Roofing','Waterproofing & Insulation','Doors, Frames & Hardware',
    'Glass & Glazing','Exterior Finishes','Drywall & Plaster','Acoustical Ceilings','Flooring',
    'Painting & Coatings','Millwork & Casework','Specialties','Equipment & Appliances',
    'Furnishings','Plumbing','HVAC / Mechanical','Electrical','Fire Protection','Fire Alarm',
    'Low Voltage & Data','Elevators & Conveying','General Conditions','Mobilization','Permits & Fees',
    'Testing & Inspection','Bonds & Insurance','Contingency','Other'
  ]::text[];
  v_prefix text := p_workspace_id::text || '/bids/' || coalesce(nullif(p_bid_id, ''), 'unfiled') || '/';
  v_subtotal numeric;
  v_expected_total numeric;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then raise exception 'service role required' using errcode = '42501'; end if;
  if p_workspace_id is null
     or jsonb_typeof(p_estimate) is distinct from 'object'
     or jsonb_typeof(p_takeoff) is distinct from 'object'
     or jsonb_typeof(p_documents) is distinct from 'array'
     or jsonb_typeof(p_result) is distinct from 'object' then
    raise exception 'invalid commit payload' using errcode = '22023';
  end if;
  if p_trades is null or cardinality(p_trades) not between 1 and cardinality(v_valid_trades)
     or exists (select 1 from unnest(p_trades) trade where trade is null or nullif(btrim(trade), '') is null or not (trade = any(v_valid_trades)))
     or (select count(distinct trade) from unnest(p_trades) trade) <> cardinality(p_trades) then
    raise exception 'invalid trade scope' using errcode = '22023';
  end if;
  if jsonb_typeof(p_estimate->'name') is distinct from 'string'
     or length(btrim(p_estimate->>'name')) not between 1 and 200
     or jsonb_typeof(p_estimate->'line_items') is distinct from 'array'
     or jsonb_array_length(p_estimate->'line_items') not between 1 and 5000
     or jsonb_typeof(p_estimate->'total_amount') is distinct from 'number'
     or jsonb_typeof(p_estimate->'markup_pct') is distinct from 'number'
     or jsonb_typeof(p_estimate->'margin_pct') is distinct from 'number'
     or (p_estimate->>'total_amount')::numeric not between 0 and 9999999999.99
     or (p_estimate->>'markup_pct')::numeric not between 0 and 100
     or (p_estimate->>'margin_pct')::numeric not between 0 and 100
     or not (p_estimate ? 'ai_summary')
     or jsonb_typeof(p_estimate->'ai_summary') not in ('string', 'null')
     or (jsonb_typeof(p_estimate->'ai_summary') = 'string' and length(p_estimate->>'ai_summary') > 20000)
     or exists (
       select 1 from jsonb_array_elements(p_estimate->'line_items') li
        where jsonb_typeof(li) is distinct from 'object'
           or jsonb_typeof(li->'trade') is distinct from 'string'
           or not ((li->>'trade') = any(p_trades))
           or jsonb_typeof(li->'description') is distinct from 'string'
           or length(btrim(li->>'description')) not between 1 and 1000
           or jsonb_typeof(li->'unit') is distinct from 'string'
           or length(btrim(li->>'unit')) not between 1 and 30
           or jsonb_typeof(li->'qty') is distinct from 'number'
           or jsonb_typeof(li->'unit_price') is distinct from 'number'
           or jsonb_typeof(li->'total') is distinct from 'number'
           or (li->>'qty')::numeric not between 0 and 1000000000000
           or (li->>'unit_price')::numeric not between 0 and 9999999999.99
           or (li->>'total')::numeric not between 0 and 9999999999.99
           or round(((li->>'qty')::numeric * (li->>'unit_price')::numeric), 2) <> (li->>'total')::numeric
           or (li ? 'basis' and jsonb_typeof(li->'basis') not in ('string', 'null'))
           or (jsonb_typeof(li->'basis') = 'string' and length(li->>'basis') > 4000)
     ) then raise exception 'invalid estimate schema or numeric range' using errcode = '22023'; end if;
  select round(sum((li->>'total')::numeric), 2) into v_subtotal
    from jsonb_array_elements(p_estimate->'line_items') li;
  v_expected_total := round(
    round(v_subtotal + round(v_subtotal * ((p_estimate->>'markup_pct')::numeric / 100), 2), 2)
      + round(round(v_subtotal + round(v_subtotal * ((p_estimate->>'markup_pct')::numeric / 100), 2), 2)
          * ((p_estimate->>'margin_pct')::numeric / 100), 2), 2);
  if (p_estimate->>'total_amount')::numeric <> v_expected_total then
    raise exception 'estimate total does not match normalized line-item math' using errcode = '22023';
  end if;
  if not coalesce(jsonb_typeof(p_takeoff->'confidence') = 'null'
       or (jsonb_typeof(p_takeoff->'confidence') = 'string' and p_takeoff->>'confidence' in ('high','medium','low')), false)
     or jsonb_typeof(p_takeoff->'assumptions') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'exclusions') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'missing_documents') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'documents_reviewed') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'documents_skipped') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'adjustments') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'analyzed_at') is distinct from 'string'
     or length(p_takeoff->>'analyzed_at') not between 1 and 40
     or (p_takeoff ? 'source' and (jsonb_typeof(p_takeoff->'source') is distinct from 'string' or length(p_takeoff->>'source') not between 1 and 100))
     or exists (
       select 1 from jsonb_each(p_takeoff) field(key, value)
        where key in ('assumptions','exclusions','missing_documents','documents_reviewed','documents_skipped')
          and (jsonb_array_length(value) > 1000 or exists (
            select 1 from jsonb_array_elements(value) item
             where jsonb_typeof(item) is distinct from 'string' or length(btrim(item #>> '{}')) not between 1 and 2000
          ))
     )
     or jsonb_array_length(p_takeoff->'adjustments') > 5000
     or exists (select 1 from jsonb_array_elements(p_takeoff->'adjustments') a
       where jsonb_typeof(a) is distinct from 'object'
          or a->>'kind' is null or a->>'kind' not in ('allowance','total_corrected')
          or jsonb_typeof(a->'trade') is distinct from 'string'
          or not ((a->>'trade') = any(v_valid_trades))
          or jsonb_typeof(a->'description') is distinct from 'string'
          or length(btrim(a->>'description')) not between 1 and 1000
          or jsonb_typeof(a->'was') is distinct from 'number'
          or jsonb_typeof(a->'now') is distinct from 'number'
          or (a->>'was')::numeric not between 0 and 9999999999.99
          or (a->>'now')::numeric not between 0 and 9999999999.99) then
    raise exception 'invalid takeoff schema' using errcode = '22023';
  end if;
  perform (p_takeoff->>'analyzed_at')::timestamptz;
  if jsonb_array_length(p_documents) > 500
     or (select count(distinct d->>'storage_path') from jsonb_array_elements(p_documents) d) <> jsonb_array_length(p_documents)
     or exists (select 1 from jsonb_array_elements(p_documents) d
       where jsonb_typeof(d) is distinct from 'object'
          or jsonb_typeof(d->'name') is distinct from 'string' or length(btrim(d->>'name')) not between 1 and 255
          or jsonb_typeof(d->'storage_path') is distinct from 'string' or length(btrim(d->>'storage_path')) not between 1 and 500
          or left(d->>'storage_path', length(v_prefix)) <> v_prefix or d->>'storage_path' in (v_prefix, '')
          or d->>'storage_path' like '%/../%' or d->>'storage_path' like '%/./%'
          or not (d ? 'mime_type') or jsonb_typeof(d->'mime_type') not in ('string','null')
          or (jsonb_typeof(d->'mime_type') = 'string' and (length(d->>'mime_type') > 100 or d->>'mime_type' not in ('application/pdf','image/png','image/jpeg','image/jpg','image/webp','image/gif','image/heic')))
          or not (d ? 'file_size') or jsonb_typeof(d->'file_size') not in ('number','null')
          or (jsonb_typeof(d->'file_size') = 'number' and ((d->>'file_size')::numeric <> trunc((d->>'file_size')::numeric) or (d->>'file_size')::bigint not between 1 and 104857600))
          or not (d ? 'ai_file_id') or jsonb_typeof(d->'ai_file_id') not in ('string','null')
          or (jsonb_typeof(d->'ai_file_id') = 'string' and length(d->>'ai_file_id') not between 1 and 255)
          or not exists (select 1 from storage.objects o where o.bucket_id = 'documents' and o.name = d->>'storage_path'
            and (jsonb_typeof(d->'file_size') = 'null' or (o.metadata->>'size')::bigint = (d->>'file_size')::bigint))
     ) then raise exception 'unverified or invalid storage object' using errcode = '22023'; end if;
  if jsonb_typeof(p_result->'line_item_count') is distinct from 'number'
     or (p_result->>'line_item_count')::numeric <> jsonb_array_length(p_estimate->'line_items')
     or jsonb_typeof(p_result->'total_amount') is distinct from 'number'
     or (p_result->>'total_amount')::numeric <> v_expected_total
     or jsonb_typeof(p_result->'trades') is distinct from 'array'
     or p_result->'trades' <> to_jsonb(p_trades)
     or jsonb_typeof(p_result->'documents_reviewed') is distinct from 'array'
     or jsonb_typeof(p_result->'documents_skipped') is distinct from 'array' then
    raise exception 'invalid commit result' using errcode = '22023';
  end if;
  return v_expected_total;
end;
$$;
revoke execute on function public.validate_paid_estimate_commit(uuid, text, jsonb, text[], jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.validate_paid_estimate_commit(uuid, text, jsonb, text[], jsonb, jsonb, jsonb) to service_role;

-- Common validations remain inside each paid commit so all business writes and
-- the terminal receipt are one transaction. Both functions lock the exact job
-- before inspecting it; replay returns the stored result.
create or replace function public.commit_estimate_create_job(
  p_job_id uuid,
  p_workspace_id uuid,
  p_bid_id text,
  p_estimate jsonb,
  p_trades text[],
  p_takeoff jsonb,
  p_documents jsonb,
  p_result jsonb
) returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_job public.background_jobs%rowtype;
  v_estimate_id uuid;
  v_doc_paths text[];
  v_prefix text := p_workspace_id::text || '/bids/' || coalesce(nullif(p_bid_id, ''), 'unfiled') || '/';
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then raise exception 'service role required' using errcode = '42501'; end if;
  select * into v_job from public.background_jobs where id = p_job_id for update;
  if not found or v_job.workspace_id <> p_workspace_id or v_job.kind <> 'estimate_create' then raise exception 'invalid estimate create job' using errcode = '22023'; end if;
  if v_job.status = 'succeeded' then return v_job.result; end if;
  if v_job.status <> 'running' then raise exception 'estimate create job is not running' using errcode = '55000'; end if;
  perform public.validate_paid_estimate_commit(p_workspace_id, p_bid_id, p_estimate, p_trades, p_takeoff, p_documents, p_result);
  select coalesce(array_agg(d->>'storage_path' order by d->>'storage_path'), '{}'::text[]) into v_doc_paths from jsonb_array_elements(p_documents) d;
  if v_doc_paths <> array(select unnest(v_job.cleanup_paths) order by 1) then raise exception 'document paths do not match accepted uploads' using errcode = '22023'; end if;
  if not exists (select 1 from public.workspaces w where w.id = p_workspace_id) then raise exception 'workspace not found' using errcode = '23503'; end if;
  if p_bid_id is not null and not exists (select 1 from public.bids b where b.id = p_bid_id and b.workspace_id = p_workspace_id) then raise exception 'bid not found in workspace' using errcode = '23503'; end if;
  if exists (
    select 1 from jsonb_array_elements(p_documents) d
     where left(d->>'storage_path', length(v_prefix)) <> v_prefix
        or d->>'storage_path' like '%/../%' or d->>'storage_path' like '%/./%'
        or exists (select 1 from public.document_discard_claims c where c.workspace_id = p_workspace_id and c.storage_path = d->>'storage_path')
        or not exists (select 1 from storage.objects o where o.bucket_id = 'documents' and o.name = d->>'storage_path')
  ) then raise exception 'unverified or discarded storage object' using errcode = '22023'; end if;

  insert into public.estimates(workspace_id, bid_id, name, status, total_amount, markup_pct, margin_pct, trades, ai_summary, line_items, takeoff)
  values (p_workspace_id, p_bid_id, p_estimate->>'name', 'Draft', (p_estimate->>'total_amount')::numeric,
    (p_estimate->>'markup_pct')::numeric, (p_estimate->>'margin_pct')::numeric, p_trades,
    nullif(p_estimate->>'ai_summary', ''), p_estimate->'line_items', p_takeoff)
  returning id into v_estimate_id;

  insert into public.documents(workspace_id, bid_id, estimate_id, name, type, storage_path, file_size, mime_type, ai_file_id, ai_file_uploaded_at)
  select p_workspace_id, p_bid_id, v_estimate_id, d->>'name', 'plans', d->>'storage_path',
         nullif(d->>'file_size', '')::bigint, nullif(d->>'mime_type', ''), nullif(d->>'ai_file_id', ''),
         case when nullif(d->>'ai_file_id', '') is null then null else now() end
    from jsonb_array_elements(p_documents) d
   order by d->>'storage_path';

  p_result := coalesce(p_result, '{}'::jsonb) || jsonb_build_object('estimate_id', v_estimate_id, 'estimate_name', p_estimate->>'name');
  update public.background_jobs
     set status = 'succeeded', result = p_result, error_message = null, finished_at = now(), updated_at = now(),
         upload_cleanup_status = 'complete', upload_cleanup_error = null
   where id = p_job_id and status = 'running';
  return p_result;
end;
$$;

create or replace function public.commit_estimate_reanalysis_job(
  p_job_id uuid,
  p_workspace_id uuid,
  p_estimate_id uuid,
  p_expected_updated_at timestamptz,
  p_estimate jsonb,
  p_trades text[],
  p_takeoff jsonb,
  p_documents jsonb,
  p_result jsonb
) returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_job public.background_jobs%rowtype;
  v_estimate public.estimates%rowtype;
  v_doc_paths text[];
  v_prefix text;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'service_role' then raise exception 'service role required' using errcode = '42501'; end if;
  select * into v_job from public.background_jobs where id = p_job_id for update;
  if not found or v_job.workspace_id <> p_workspace_id or v_job.kind <> 'estimate_reanalyze' or v_job.resource_id <> p_estimate_id::text then raise exception 'invalid estimate reanalysis job' using errcode = '22023'; end if;
  if v_job.status = 'succeeded' then return v_job.result; end if;
  if v_job.status <> 'running' then raise exception 'estimate reanalysis job is not running' using errcode = '55000'; end if;
  select * into v_estimate from public.estimates e where e.id = p_estimate_id and e.workspace_id = p_workspace_id for update;
  if not found then raise exception 'estimate not found' using errcode = 'P0002'; end if;
  if v_estimate.locked_at is not null then raise exception 'estimate is locked' using errcode = '55000'; end if;
  if v_estimate.updated_at is distinct from p_expected_updated_at then raise exception 'estimate changed while reanalysis was running' using errcode = '40001'; end if;
  perform public.validate_paid_estimate_commit(p_workspace_id, v_estimate.bid_id, p_estimate, p_trades, p_takeoff, p_documents, p_result);
  select coalesce(array_agg(d->>'storage_path' order by d->>'storage_path'), '{}'::text[]) into v_doc_paths from jsonb_array_elements(p_documents) d;
  if v_doc_paths <> array(select unnest(v_job.cleanup_paths) order by 1) then raise exception 'document paths do not match accepted uploads' using errcode = '22023'; end if;
  v_prefix := p_workspace_id::text || '/bids/' || coalesce(nullif(v_estimate.bid_id, ''), 'unfiled') || '/';
  if exists (
    select 1 from jsonb_array_elements(p_documents) d
     where left(d->>'storage_path', length(v_prefix)) <> v_prefix
        or d->>'storage_path' like '%/../%' or d->>'storage_path' like '%/./%'
        or exists (select 1 from public.document_discard_claims c where c.workspace_id = p_workspace_id and c.storage_path = d->>'storage_path')
        or not exists (select 1 from storage.objects o where o.bucket_id = 'documents' and o.name = d->>'storage_path')
  ) then raise exception 'unverified or discarded storage object' using errcode = '22023'; end if;

  update public.estimates e
     set line_items = p_estimate->'line_items', total_amount = (p_estimate->>'total_amount')::numeric,
         markup_pct = (p_estimate->>'markup_pct')::numeric, margin_pct = (p_estimate->>'margin_pct')::numeric,
         ai_summary = coalesce(nullif(p_estimate->>'ai_summary', ''), v_estimate.ai_summary), trades = p_trades, takeoff = p_takeoff
   where e.id = p_estimate_id and e.workspace_id = p_workspace_id and e.locked_at is null and e.updated_at = p_expected_updated_at;
  if not found then raise exception 'estimate changed while reanalysis was running' using errcode = '40001'; end if;

  insert into public.documents(workspace_id, bid_id, estimate_id, name, type, storage_path, file_size, mime_type, ai_file_id, ai_file_uploaded_at)
  select p_workspace_id, v_estimate.bid_id, p_estimate_id, d->>'name', 'plans', d->>'storage_path',
         nullif(d->>'file_size', '')::bigint, nullif(d->>'mime_type', ''), nullif(d->>'ai_file_id', ''),
         case when nullif(d->>'ai_file_id', '') is null then null else now() end
    from jsonb_array_elements(p_documents) d
   order by d->>'storage_path';

  update public.background_jobs
     set status = 'succeeded', result = p_result, error_message = null, finished_at = now(), updated_at = now(),
         upload_cleanup_status = case when cardinality(cleanup_paths) > 0 then 'complete' else 'not_required' end,
         upload_cleanup_error = null
   where id = p_job_id and status = 'running';
  return p_result;
end;
$$;

revoke execute on function public.commit_estimate_create_job(uuid, uuid, text, jsonb, text[], jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.commit_estimate_create_job(uuid, uuid, text, jsonb, text[], jsonb, jsonb, jsonb) to service_role;
revoke execute on function public.commit_estimate_reanalysis_job(uuid, uuid, uuid, timestamptz, jsonb, text[], jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.commit_estimate_reanalysis_job(uuid, uuid, uuid, timestamptz, jsonb, text[], jsonb, jsonb, jsonb) to service_role;


-- Remove the non-idempotent overload before exposing the required-key signature.
revoke execute on function public.import_subscription_estimate(uuid, text, jsonb, text[], jsonb, jsonb)
  from public, anon, authenticated, service_role;
drop function if exists public.import_subscription_estimate(uuid, text, jsonb, text[], jsonb, jsonb);

create or replace function public.import_subscription_estimate(
  p_workspace_id uuid,
  p_idempotency_key uuid,
  p_bid_id text,
  p_estimate jsonb,
  p_trades text[],
  p_takeoff jsonb,
  p_documents jsonb
) returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_role text;
  v_takeoff_source text;
  v_estimate_id uuid;
  v_existing_hash text;
  v_import_hash text;
  v_prefix text := p_workspace_id::text || '/bids/' || coalesce(nullif(p_bid_id, ''), 'unfiled') || '/';
  v_subtotal numeric;
  v_markup_amount numeric;
  v_subtotal_with_markup numeric;
  v_expected_total numeric;
  v_valid_trades constant text[] := array[
    'Concrete','Earthwork','Asphalt/Paving','Drainage','Utilities','Sitework','Striping',
    'Demolition','Erosion Control','Retaining Walls','Fencing & Gates','Landscaping & Irrigation',
    'Surveying & Layout','Masonry','Structural Steel','Precast Concrete','Wood Framing',
    'Metal Framing','Roofing','Waterproofing & Insulation','Doors, Frames & Hardware',
    'Glass & Glazing','Exterior Finishes','Drywall & Plaster','Acoustical Ceilings','Flooring',
    'Painting & Coatings','Millwork & Casework','Specialties','Equipment & Appliances',
    'Furnishings','Plumbing','HVAC / Mechanical','Electrical','Fire Protection','Fire Alarm',
    'Low Voltage & Data','Elevators & Conveying','General Conditions','Mobilization','Permits & Fees',
    'Testing & Inspection','Bonds & Insurance','Contingency','Other'
  ]::text[];
begin
  if v_user is null then raise exception 'authentication required' using errcode = '42501'; end if;
  if p_idempotency_key is null then raise exception 'idempotency key is required' using errcode = '22023'; end if;

  select wm.role into v_role
    from public.workspace_members wm
   where wm.workspace_id = p_workspace_id and wm.user_id = v_user;
  if v_role is null or v_role not in ('owner', 'admin', 'estimator') then
    raise exception 'writer membership required' using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_workspace_id::text || chr(31) || p_idempotency_key::text, 0)
  );
  select md5(jsonb_build_object(
    'bid_id', p_bid_id,
    'estimate', p_estimate - 'created_by' - 'workspace_id' - 'bid_id',
    'trades', to_jsonb(p_trades),
    'takeoff', p_takeoff,
    'documents', (select coalesce(jsonb_agg((d - 'uploaded_by' - 'workspace_id' - 'bid_id' - 'estimate_id') order by d->>'storage_path'), '[]'::jsonb) from jsonb_array_elements(p_documents) d)
  )::text) into v_import_hash;
  select e.id, e.subscription_import_hash into v_estimate_id, v_existing_hash
    from public.estimates e
   where e.workspace_id = p_workspace_id and e.subscription_import_key = p_idempotency_key;
  if found then
    if v_existing_hash = v_import_hash then
      return jsonb_build_object('estimate_id', v_estimate_id, 'workspace_id', p_workspace_id, 'reused', true);
    end if;
    raise exception 'idempotency key was already used with different input' using errcode = '23505';
  end if;

  select w.takeoff_source into v_takeoff_source
    from public.workspaces w where w.id = p_workspace_id;
  if v_takeoff_source is distinct from 'subscription' then
    raise exception 'workspace is not in subscription takeoff mode' using errcode = '55000';
  end if;

  if p_bid_id is not null and not exists (
    select 1 from public.bids b where b.id = p_bid_id and b.workspace_id = p_workspace_id
  ) then raise exception 'bid not found in workspace' using errcode = '23503'; end if;

  if jsonb_typeof(p_estimate) is distinct from 'object'
     or jsonb_typeof(p_takeoff) is distinct from 'object'
     or jsonb_typeof(p_documents) is distinct from 'array' then
    raise exception 'invalid import payload' using errcode = '22023';
  end if;

  if p_trades is null or cardinality(p_trades) not between 1 and cardinality(v_valid_trades)
     or exists (
       select 1 from unnest(p_trades) trade
        where trade is null or nullif(btrim(trade), '') is null
           or not (trade = any(v_valid_trades))
     )
     or (select count(distinct trade) from unnest(p_trades) trade) <> cardinality(p_trades) then
    raise exception 'invalid trade scope' using errcode = '22023';
  end if;

  if p_takeoff->>'source' is distinct from 'claude-code/ngu-takeoff'
     or not coalesce(
       jsonb_typeof(p_takeoff->'confidence') = 'null'
       or (jsonb_typeof(p_takeoff->'confidence') = 'string'
           and p_takeoff->>'confidence' in ('high', 'medium', 'low')),
       false
     )
     or jsonb_typeof(p_takeoff->'assumptions') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'exclusions') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'missing_documents') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'documents_reviewed') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'documents_skipped') is distinct from 'array'
     or jsonb_typeof(p_takeoff->'adjustments') is distinct from 'array'
     or jsonb_array_length(p_takeoff->'assumptions') > 1000
     or jsonb_array_length(p_takeoff->'exclusions') > 1000
     or jsonb_array_length(p_takeoff->'missing_documents') > 1000
     or jsonb_array_length(p_takeoff->'documents_reviewed') > 1000
     or jsonb_array_length(p_takeoff->'documents_skipped') > 1000
     or jsonb_array_length(p_takeoff->'adjustments') > 5000
     or exists (select 1 from jsonb_array_elements(p_takeoff->'assumptions') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or exists (select 1 from jsonb_array_elements(p_takeoff->'exclusions') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or exists (select 1 from jsonb_array_elements(p_takeoff->'missing_documents') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or exists (select 1 from jsonb_array_elements(p_takeoff->'documents_reviewed') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or exists (select 1 from jsonb_array_elements(p_takeoff->'documents_skipped') item where jsonb_typeof(item) is distinct from 'string' or coalesce(length(btrim(item #>> '{}')), 0) not between 1 and 2000)
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'assumptions') item) <> jsonb_array_length(p_takeoff->'assumptions')
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'exclusions') item) <> jsonb_array_length(p_takeoff->'exclusions')
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'missing_documents') item) <> jsonb_array_length(p_takeoff->'missing_documents')
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'documents_reviewed') item) <> jsonb_array_length(p_takeoff->'documents_reviewed')
     or (select count(distinct item #>> '{}') from jsonb_array_elements(p_takeoff->'documents_skipped') item) <> jsonb_array_length(p_takeoff->'documents_skipped')
     or jsonb_typeof(p_takeoff->'analyzed_at') is distinct from 'string'
     or length(p_takeoff->>'analyzed_at') not between 1 and 40
     or exists (
       select 1 from jsonb_array_elements(p_takeoff->'adjustments') a
        where jsonb_typeof(a) is distinct from 'object'
           or a->>'kind' is null or a->>'kind' not in ('allowance', 'total_corrected')
           or nullif(btrim(a->>'trade'), '') is null
           or not ((a->>'trade') = any(v_valid_trades))
           or coalesce(length(btrim(a->>'description')), 0) not between 1 and 1000
           or jsonb_typeof(a->'was') is distinct from 'number'
           or jsonb_typeof(a->'now') is distinct from 'number'
           or (a->>'was')::numeric not between 0 and 9999999999.99
           or (a->>'now')::numeric not between 0 and 9999999999.99
     ) then raise exception 'invalid takeoff schema' using errcode = '22023'; end if;

  -- The cast is intentionally inside the transaction: an invalid timestamp is
  -- a hard validation failure and rolls the entire direct RPC call back.
  perform (p_takeoff->>'analyzed_at')::timestamptz;

  if jsonb_typeof(p_estimate->'line_items') is distinct from 'array'
     or jsonb_array_length(p_estimate->'line_items') not between 1 and 5000
     or jsonb_typeof(p_estimate->'total_amount') is distinct from 'number'
     or jsonb_typeof(p_estimate->'markup_pct') is distinct from 'number'
     or jsonb_typeof(p_estimate->'margin_pct') is distinct from 'number'
     or jsonb_typeof(p_estimate->'name') is distinct from 'string'
     or coalesce(length(btrim(p_estimate->>'name')), 0) not between 1 and 200
     or jsonb_typeof(p_estimate->'ai_summary') is distinct from 'string'
     or coalesce(length(btrim(p_estimate->>'ai_summary')), 0) not between 1 and 20000
     or not (p_estimate ? 'notes')
     or (jsonb_typeof(p_estimate->'notes') not in ('string', 'null'))
     or (jsonb_typeof(p_estimate->'notes') = 'string' and length(p_estimate->>'notes') > 20000)
     or (p_estimate->>'total_amount')::numeric not between 0 and 9999999999.99
     or (p_estimate->>'markup_pct')::numeric not between 0 and 100
     or (p_estimate->>'margin_pct')::numeric not between 0 and 100
     or exists (
       select 1 from jsonb_array_elements(p_estimate->'line_items') li
        where jsonb_typeof(li) is distinct from 'object'
           or coalesce(length(btrim(li->>'description')), 0) not between 1 and 1000
           or coalesce(length(btrim(li->>'unit')), 0) not between 1 and 30
           or nullif(btrim(li->>'trade'), '') is null
           or not ((li->>'trade') = any(p_trades))
           or jsonb_typeof(li->'qty') is distinct from 'number'
           or jsonb_typeof(li->'unit_price') is distinct from 'number'
           or jsonb_typeof(li->'total') is distinct from 'number'
           or (li->>'qty')::numeric not between 0 and 1000000000000
           or (li->>'unit_price')::numeric not between 0 and 9999999999.99
           or (li->>'total')::numeric not between 0 and 9999999999.99
           or round(((li->>'qty')::numeric * (li->>'unit_price')::numeric), 2) <> (li->>'total')::numeric
           or (li ? 'basis' and (jsonb_typeof(li->'basis') is distinct from 'string' or length(li->>'basis') > 4000))
     ) then raise exception 'invalid estimate schema or numeric range' using errcode = '22023'; end if;

  select round(sum((li->>'total')::numeric), 2)
    into v_subtotal from jsonb_array_elements(p_estimate->'line_items') li;
  v_markup_amount := round(v_subtotal * ((p_estimate->>'markup_pct')::numeric / 100), 2);
  v_subtotal_with_markup := round(v_subtotal + v_markup_amount, 2);
  v_expected_total := round(
    v_subtotal_with_markup
      + round(v_subtotal_with_markup * ((p_estimate->>'margin_pct')::numeric / 100), 2),
    2
  );
  if (p_estimate->>'total_amount')::numeric <> v_expected_total then
    raise exception 'estimate total does not match normalized line-item math' using errcode = '22023';
  end if;

  if jsonb_array_length(p_documents) > 100
     or (select count(distinct d->>'storage_path') from jsonb_array_elements(p_documents) d)
          <> jsonb_array_length(p_documents)
     or exists (
       select 1 from jsonb_array_elements(p_documents) d
        where jsonb_typeof(d) is distinct from 'object'
           or jsonb_typeof(d->'name') is distinct from 'string'
           or coalesce(length(btrim(d->>'name')), 0) not between 1 and 255
           or jsonb_typeof(d->'storage_path') is distinct from 'string'
           or coalesce(length(btrim(d->>'storage_path')), 0) not between 1 and 500
           or jsonb_typeof(d->'file_size') is distinct from 'number'
           or (d->>'file_size')::numeric <> trunc((d->>'file_size')::numeric)
           or (d->>'file_size')::bigint not between 1 and 104857600
           or jsonb_typeof(d->'mime_type') is distinct from 'string'
           or d->>'mime_type' not in ('application/pdf','image/png','image/jpeg','image/jpg','image/webp','image/gif','image/heic')
           or left(d->>'storage_path', length(v_prefix)) <> v_prefix
           or d->>'storage_path' in (v_prefix, '')
           or d->>'storage_path' like '%/../%'
           or d->>'storage_path' like '%/./%'
           or not exists (
             select 1 from storage.objects o
              where o.bucket_id = 'documents' and o.name = d->>'storage_path'
                and (o.metadata->>'size')::bigint = (d->>'file_size')::bigint
           )
     ) then raise exception 'unverified or invalid storage object' using errcode = '22023'; end if;

  insert into public.estimates (
    workspace_id, bid_id, name, status, total_amount, markup_pct, margin_pct,
    trades, notes, ai_summary, line_items, takeoff, created_by, subscription_import_key, subscription_import_hash
  ) values (
    p_workspace_id, p_bid_id, p_estimate->>'name', 'Draft',
    v_expected_total, (p_estimate->>'markup_pct')::numeric,
    (p_estimate->>'margin_pct')::numeric, p_trades,
    nullif(p_estimate->>'notes', ''), p_estimate->>'ai_summary',
    p_estimate->'line_items', p_takeoff, v_user, p_idempotency_key, v_import_hash
  ) returning id into v_estimate_id;

  insert into public.documents (
    workspace_id, bid_id, estimate_id, name, type, storage_path, file_size, mime_type, uploaded_by
  )
  select p_workspace_id, p_bid_id, v_estimate_id, d->>'name', 'plans',
         d->>'storage_path', (d->>'file_size')::bigint, d->>'mime_type', v_user
    from jsonb_array_elements(p_documents) d
   order by d->>'storage_path';

  return jsonb_build_object(
    'estimate_id', v_estimate_id,
    'workspace_id', p_workspace_id,
    'trades', to_jsonb(p_trades),
    'line_items', p_estimate->'line_items',
    'takeoff', p_takeoff,
    'document_count', jsonb_array_length(p_documents),
    'reused', false
  );
end;
$$;

revoke execute on function public.import_subscription_estimate(uuid, uuid, text, jsonb, text[], jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.import_subscription_estimate(uuid, uuid, text, jsonb, text[], jsonb, jsonb)
  to authenticated;
