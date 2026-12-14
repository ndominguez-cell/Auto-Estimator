-- Document library (Aug 2026)
--
-- Plans, specs and addenda were uploaded, analyzed, and then effectively lost:
-- nothing in the app ever listed them, and deleting a bid cascaded the document
-- rows away while leaving the files orphaned in the storage bucket.
--
-- This turns `documents` into a durable container:
--   * bid_id becomes ON DELETE SET NULL, so deleting a bid (or its estimates)
--     keeps the paperwork. estimate_id was already SET NULL.
--   * project_name snapshots the bid's name so a document still says which job
--     it belongs to after that bid is gone.
--   * archived_at lets a document be hidden from the library without
--     destroying the file.

-- 1. Keep documents when their bid is deleted -------------------------------
alter table public.documents
  drop constraint if exists documents_bid_id_fkey;

alter table public.documents
  add constraint documents_bid_id_fkey
  foreign key (bid_id) references public.bids(id) on delete set null;

-- 2. Project snapshot + archive flag ----------------------------------------
alter table public.documents
  add column if not exists project_name text,
  add column if not exists archived_at  timestamptz;

-- Backfill from the bids that still exist.
update public.documents d
   set project_name = b.project_name
  from public.bids b
 where d.bid_id = b.id
   and d.project_name is null;

-- 3. Keep the snapshot current ----------------------------------------------
-- Stamped in the database rather than at each call site so no upload path can
-- forget it. search_path is pinned per the function-hardening convention.
create or replace function public.stamp_document_project_name()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.bid_id is not null then
    select b.project_name into new.project_name
      from public.bids b
     where b.id = new.bid_id;
  end if;
  return new;
end;
$$;

-- A SECURITY DEFINER function in `public` is exposed at /rest/v1/rpc/, so the
-- advisor flags it as callable by anon/authenticated. It is only ever meant to
-- run as a trigger — revoke the API grant (matches the advisor-hardening
-- convention already applied to the other definer functions).
revoke execute on function public.stamp_document_project_name() from public, anon, authenticated;

drop trigger if exists documents_stamp_project_name on public.documents;
create trigger documents_stamp_project_name
  before insert or update of bid_id on public.documents
  for each row execute procedure public.stamp_document_project_name();

-- 4. Index for the library listing ------------------------------------------
create index if not exists documents_workspace_created_idx
  on public.documents (workspace_id, created_at desc);

comment on column public.documents.project_name is
  'Snapshot of the originating bid''s project name; survives deletion of that bid.';
comment on column public.documents.archived_at is
  'When set, the document is hidden from the library but the file is retained.';
