-- ============================================================
-- Recovered from the live migration ledger (2026-07-11, applied as
-- "create_auto_leads_table" version 20260711064358).
--
-- Applied to production through the dashboard and never committed. The table
-- belongs to a separate auto-sales POC funnel, not to the bid platform — it is
-- captured here so a rebuild from this directory reproduces production rather
-- than silently diverging from it. The later advisor-hardening migration
-- already guards its auto_leads policy with to_regclass, which is why that
-- file survived the table being absent from the repo.
--
-- If the POC is retired, drop this table in its own reviewed migration; do not
-- delete this file, or the ledger drifts again.
-- ============================================================

-- SA Auto Match: auto_leads table (auto sales POC funnel)
create table if not exists public.auto_leads (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  full_name text not null,
  phone text not null,
  email text,
  vehicle_interest text,
  current_vehicle text,
  has_trade boolean,
  down_payment text,
  payment_target text,
  credit_band text,
  timeframe text,
  consent_sms boolean not null default false,
  source text default 'meta',
  utm jsonb,
  clickup_task_id text,
  status text not null default 'new'
);

create index if not exists auto_leads_created_at_idx on public.auto_leads (created_at desc);

-- Lock it down: RLS on, no public policies.
-- The funnel API route uses the service role key, which bypasses RLS.
alter table public.auto_leads enable row level security;
