-- Hybrid subscription/API takeoff mode and atomic subscription import.
alter table public.workspaces
  add column if not exists takeoff_source text not null default 'subscription';

alter table public.workspaces drop constraint if exists workspaces_takeoff_source_check;
alter table public.workspaces add constraint workspaces_takeoff_source_check
  check (takeoff_source in ('subscription', 'api_opus', 'api_sonnet'));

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
