-- Schedule of values, change orders, and AIA pay applications (Aug 2026)
--
-- The contract chain: the agreed estimate becomes the proposal, the proposal
-- becomes the contract, and the schedule of values included in that contract
-- fixes the budget. After that the contract sum only moves through an approved
-- change order, which is added to the SOV as its own line so the G703
-- continuation sheet always foots to the G702 summary.
--
-- Pay applications mirror the SOV line for line. Column D (work completed on
-- prior applications) is DERIVED from earlier applications rather than stored,
-- so correcting an earlier one flows forward instead of stranding a stale
-- total — see lib/sov-math.ts.

-- 1. Schedule of values ------------------------------------------------------
create table if not exists public.schedule_of_values (
  id                    uuid primary key default uuid_generate_v4(),
  workspace_id          uuid not null references public.workspaces(id) on delete cascade,
  bid_id                text references public.bids(id) on delete set null,
  estimate_id           uuid references public.estimates(id) on delete set null,
  name                  text not null default 'Schedule of Values',
  contract_number       text,
  original_contract_sum numeric(14,2) not null default 0,
  retainage_pct         numeric(5,2)  not null default 10,
  status                text not null default 'Draft'
                          check (status in ('Draft','Executed','Closed')),
  executed_at           timestamptz,
  notes                 text,
  created_by            uuid references auth.users(id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

-- 2. Change orders -----------------------------------------------------------
-- Declared before sov_line_items so the line can reference one.
create table if not exists public.change_orders (
  id           uuid primary key default uuid_generate_v4(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  sov_id       uuid not null references public.schedule_of_values(id) on delete cascade,
  co_number    text not null,
  description  text not null default '',
  amount       numeric(14,2) not null default 0,
  status       text not null default 'Pending'
                 check (status in ('Pending','Approved','Rejected')),
  approved_at  timestamptz,
  created_by   uuid references auth.users(id) on delete set null,
  created_at   timestamptz not null default now(),
  unique (sov_id, co_number)
);

-- 3. SOV line items ----------------------------------------------------------
create table if not exists public.sov_line_items (
  id              uuid primary key default uuid_generate_v4(),
  workspace_id    uuid not null references public.workspaces(id) on delete cascade,
  sov_id          uuid not null references public.schedule_of_values(id) on delete cascade,
  item_no         text not null default '',
  section         text,                    -- phase / section grouping on the G703
  description     text not null default '',
  scheduled_value numeric(14,2) not null default 0,
  -- Set when this line exists because a change order was approved.
  change_order_id uuid references public.change_orders(id) on delete cascade,
  sort_order      integer not null default 0,
  created_at      timestamptz not null default now()
);

-- 4. Pay applications --------------------------------------------------------
create table if not exists public.pay_applications (
  id               uuid primary key default uuid_generate_v4(),
  workspace_id     uuid not null references public.workspaces(id) on delete cascade,
  sov_id           uuid not null references public.schedule_of_values(id) on delete cascade,
  application_no   integer not null,
  period_from      date,
  period_to        date,
  application_date date not null default current_date,
  retainage_pct    numeric(5,2) not null default 10,
  status           text not null default 'Draft'
                     check (status in ('Draft','Submitted','Approved','Paid')),
  submitted_at     timestamptz,
  paid_at          timestamptz,
  notes            text,
  created_by       uuid references auth.users(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (sov_id, application_no)
);

-- 5. Pay application lines ---------------------------------------------------
-- Only columns E and F are stored. D and G are derived (lib/sov-math.ts).
create table if not exists public.pay_app_lines (
  id               uuid primary key default uuid_generate_v4(),
  workspace_id     uuid not null references public.workspaces(id) on delete cascade,
  pay_app_id       uuid not null references public.pay_applications(id) on delete cascade,
  sov_line_id      uuid not null references public.sov_line_items(id) on delete cascade,
  this_period      numeric(14,2) not null default 0,  -- column E
  stored_materials numeric(14,2) not null default 0,  -- column F
  unique (pay_app_id, sov_line_id)
);

-- 6. Indexes -----------------------------------------------------------------
create index if not exists sov_workspace_idx        on public.schedule_of_values (workspace_id, created_at desc);
create index if not exists sov_bid_idx              on public.schedule_of_values (bid_id);
create index if not exists sov_line_items_sov_idx   on public.sov_line_items (sov_id, sort_order);
create index if not exists change_orders_sov_idx    on public.change_orders (sov_id);
create index if not exists pay_applications_sov_idx on public.pay_applications (sov_id, application_no);
create index if not exists pay_app_lines_app_idx    on public.pay_app_lines (pay_app_id);

-- 7. Row level security ------------------------------------------------------
-- Same contract as every other business table: a row is visible to members of
-- its workspace and to nobody else.
alter table public.schedule_of_values enable row level security;
alter table public.sov_line_items     enable row level security;
alter table public.change_orders      enable row level security;
alter table public.pay_applications   enable row level security;
alter table public.pay_app_lines      enable row level security;

do $$
declare t text;
begin
  foreach t in array array[
    'schedule_of_values','sov_line_items','change_orders','pay_applications','pay_app_lines'
  ] loop
    execute format('drop policy if exists workspace_member_all on public.%I', t);
    execute format($f$
      create policy workspace_member_all on public.%I
        for all
        using (private.is_workspace_member(workspace_id))
        with check (private.is_workspace_member(workspace_id))
    $f$, t);
  end loop;
end $$;

-- 8. updated_at triggers -----------------------------------------------------
drop trigger if exists schedule_of_values_updated_at on public.schedule_of_values;
create trigger schedule_of_values_updated_at before update on public.schedule_of_values
  for each row execute procedure public.update_updated_at();

drop trigger if exists pay_applications_updated_at on public.pay_applications;
create trigger pay_applications_updated_at before update on public.pay_applications
  for each row execute procedure public.update_updated_at();

comment on table public.schedule_of_values is
  'Contract billing breakdown seeded from the locked estimate; fixes the budget.';
comment on column public.pay_app_lines.this_period is
  'AIA G703 column E. Column D is derived from earlier applications, never stored.';

-- 9. Printed-form header fields ---------------------------------------------
-- Snapshotted on the SOV so a reissued application still prints what the
-- contract said at the time. Mirrors the "Exhibit A" subcontractor form.
alter table public.schedule_of_values
  add column if not exists contract_date date,
  add column if not exists contract_for  text,
  add column if not exists gc_name       text,
  add column if not exists gc_address    text;

comment on column public.schedule_of_values.contract_for is
  'Scope line printed as "Contract for:" on the pay application (e.g. Concrete Scope).';
comment on column public.schedule_of_values.gc_address is
  'The "TO:" block on the printed application — who the invoice is billed to.';
