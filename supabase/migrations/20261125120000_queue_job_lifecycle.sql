-- Queue execution can last 15 minutes; allow five minutes of headroom.
-- Queued backlog has a separate one-hour inactivity TTL. Recovery fails rows;
-- it never requeues or automatically repeats paid execution.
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

revoke execute on function public.expire_stale_background_jobs(integer) from public, anon, authenticated;
grant execute on function public.expire_stale_background_jobs(integer) to service_role;
