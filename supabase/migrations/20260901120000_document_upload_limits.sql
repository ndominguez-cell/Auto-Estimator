-- Document upload ceilings: 100 MB per file, 1,000 MB per project.
--
-- The per-file number is the only one storage can enforce on its own, so it
-- lives on the bucket. The original bucket insert used `on conflict do
-- nothing`, which means a project created before this migration keeps whatever
-- limit it was made with — set it explicitly here so every environment agrees
-- with lib/upload-limits.mjs (MAX_FILE_BYTES).
--
-- The 1,000 MB per-project ceiling is measured over the
-- {workspace_id}/bids/{bid_id}/ storage folder and enforced in the presign
-- routes (app/api/documents/presign, app/api/estimates/presign); Postgres has
-- no view of storage object sizes at insert time to enforce it here.
--
-- NOTE: Supabase also applies a project-wide upload size limit on top of the
-- bucket's. If uploads still fail at a smaller size, raise it in
-- Storage → Settings ("Upload file size limit") — a bucket cannot exceed it.

-- An upsert, not a bare UPDATE: on a project where the bucket row does not
-- exist yet, an UPDATE touches nothing and reports success, so the migration
-- would claim a limit it never set and every upload would fail later with an
-- opaque storage error. This matches the setup script's own insert.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'documents',
  'documents',
  false,
  104857600,  -- 100 MB
  array['application/pdf','image/png','image/jpeg','image/jpg','image/webp','image/gif','image/heic']
)
on conflict (id) do update set file_size_limit = excluded.file_size_limit;
