-- Durable accepted-upload recovery, atomic paid commits, and retry-safe imports.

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

alter table public.background_jobs
  add column if not exists cleanup_paths text[] not null default '{}'::text[],
  add column if not exists upload_cleanup_status text not null default 'not_required',
  add column if not exists upload_cleanup_attempted_at timestamptz,
  add column if not exists upload_cleanup_error text;

alter table public.background_jobs drop constraint if exists background_jobs_upload_cleanup_status_check;
alter table public.background_jobs add constraint background_jobs_upload_cleanup_status_check
  check (upload_cleanup_status in ('not_required', 'armed', 'complete'));
alter table public.background_jobs drop constraint if exists background_jobs_cleanup_paths_bounded_check;

-- Normalize before adding the constraint. jsonb_array_elements receives [] for
-- malformed legacy input; scalar/non-string/empty/oversized entries are ignored,
-- and the bounded result alone decides whether cleanup is armed.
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

-- Client request UUIDs are permanent acceptance identities, not merely active-job
-- dedupe keys. This closes the terminal-transition race on a lost 202 response.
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
     where j.status in ('queued', 'running')
       and j.updated_at < now() - interval '15 minutes'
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
