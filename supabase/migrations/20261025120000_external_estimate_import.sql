-- Idempotency key for estimates uploaded from a spreadsheet, JSON, or chat.
-- Same key + same normalized body replays the existing row. A different body
-- conflicts. Subscription takeoff keeps its own key column.

alter table public.estimates
  add column if not exists external_import_key uuid;

create unique index if not exists estimates_workspace_external_import_key_idx
  on public.estimates (workspace_id, external_import_key)
  where external_import_key is not null;
