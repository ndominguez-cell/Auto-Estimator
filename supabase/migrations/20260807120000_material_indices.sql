-- ============================================================
-- Material price indices (2026-08-07)
-- Public commodity/material price series used to escalate estimate
-- unit prices from bid date to the proposed start date, and to power the
-- Cost Intelligence trend charts.
--
-- These are PUBLIC market data (BLS Producer Price Index, EIA diesel), not
-- workspace-private cost evidence — they are shared reference data readable by
-- every authenticated user and written only by the service role (the refresh
-- route). Nothing tenant-specific lives here; workspace-private cost evidence
-- stays in `cost_observations`.
--
-- Canonical catalog definition lives in lib/material-index.mjs; the seed below
-- must stay in sync with MATERIAL_INDEX_CATALOG there (codes are the join key).
--
-- Safe to re-run (idempotent). Run in: Supabase > SQL Editor > New Query.
-- ============================================================

-- Catalog of tracked series. One row per commodity index we follow.
create table if not exists public.material_indices (
  id                uuid primary key default uuid_generate_v4(),
  code              text not null unique,
  label             text not null,
  category          text not null,          -- escalation category (see lib/material-index.mjs)
  unit              text,                   -- reporting unit of the source series, informational
  source            text not null
                      check (source in ('BLS_PPI', 'EIA', 'manual')),
  source_series_id  text,                   -- e.g. BLS series id or EIA series id
  description       text,
  active            boolean not null default true,
  created_at        timestamptz not null default now()
);

-- Monthly (or as-published) observed values for each series.
create table if not exists public.material_index_points (
  id           uuid primary key default uuid_generate_v4(),
  index_id     uuid not null references public.material_indices(id) on delete cascade,
  period       date not null,               -- first day of the reporting month
  value        numeric(16,4) not null check (value >= 0),
  source_ref   text,                        -- provenance: series id / period key from the source
  ingested_at  timestamptz not null default now(),
  constraint material_index_points_unique unique (index_id, period)
);

create index if not exists material_index_points_series_period_idx
  on public.material_index_points (index_id, period desc);

-- Public market data: any authenticated user may read; only the service role
-- (refresh route) may write. No workspace scoping — these are not tenant data.
alter table public.material_indices      enable row level security;
alter table public.material_index_points enable row level security;

drop policy if exists "material_indices_auth_read" on public.material_indices;
create policy "material_indices_auth_read" on public.material_indices
  for select to authenticated using (true);

drop policy if exists "material_index_points_auth_read" on public.material_index_points;
create policy "material_index_points_auth_read" on public.material_index_points
  for select to authenticated using (true);

revoke all on table public.material_indices      from anon, authenticated;
revoke all on table public.material_index_points from anon, authenticated;
grant select on table public.material_indices      to authenticated;
grant select on table public.material_index_points to authenticated;
grant all    on table public.material_indices      to service_role;
grant all    on table public.material_index_points to service_role;

-- Seed the catalog (values are ingested later by the refresh route; we never
-- seed fabricated price points). Paving/site-work basket — NOT generic
-- building materials. `on conflict (code)` keeps this idempotent and lets the
-- labels/series ids be corrected by re-running.
insert into public.material_indices (code, label, category, unit, source, source_series_id, description)
values
  ('asphalt_liquid',  'Liquid asphalt (paving binder)', 'asphalt',   'index', 'BLS_PPI', 'WPU05820131', 'PPI: asphalt paving mixtures and blocks made in refineries — the largest cost driver on paving work; tracks crude oil.'),
  ('aggregate_base',  'Crushed stone / base aggregate', 'aggregate', 'index', 'BLS_PPI', 'WPU1321',      'PPI: construction sand, gravel, and crushed stone.'),
  ('diesel_fuel',     'On-highway diesel fuel',         'fuel',      'usd_gal', 'EIA',    'EMD_EPD2D_PTE_NUS_DPG', 'EIA: U.S. average on-highway diesel price — drives haul, earthmoving, and equipment cost.'),
  ('concrete_ready',  'Ready-mix concrete',             'concrete',  'index', 'BLS_PPI', 'WPU1332',      'PPI: ready-mix concrete — curb, gutter, and flatwork.'),
  ('steel_rebar',     'Steel reinforcing bar (rebar)',  'steel',     'index', 'BLS_PPI', 'WPU101706',    'PPI: steel mill products, concrete reinforcing bars.')
on conflict (code) do update set
  label            = excluded.label,
  category         = excluded.category,
  unit             = excluded.unit,
  source           = excluded.source,
  source_series_id = excluded.source_series_id,
  description      = excluded.description;
