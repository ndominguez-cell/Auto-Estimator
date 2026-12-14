-- Remember which Anthropic Files API object each plan document was uploaded as.
--
-- Before this, every takeoff run re-downloaded each plan from Storage and
-- re-uploaded it to the Files API, minting a fresh file_id each time. Two costs
-- came out of that:
--   * Supabase egress — a 133MB plan set re-downloaded on every re-run, against
--     a 5GB/month quota on the free plan.
--   * Anthropic input tokens — the document blocks differed byte-for-byte every
--     run (new ids), so the prompt cache could never hit and a scope re-run paid
--     full price to re-read the same sheets.
--
-- Holding the id makes the blocks stable, which is what lets the plan documents
-- sit behind a cache_control breakpoint (lib/estimator.ts). Files persist until
-- deleted, so the id stays good; a stale one is detected and re-uploaded.

alter table public.documents
  add column if not exists ai_file_id text,
  add column if not exists ai_file_uploaded_at timestamptz;

comment on column public.documents.ai_file_id is
  'Anthropic Files API id for this document, reused across takeoff runs so the plan blocks stay cacheable. Null until the document has been analyzed at least once.';

create index if not exists documents_ai_file_id_idx
  on public.documents (workspace_id, storage_path)
  where ai_file_id is not null;
