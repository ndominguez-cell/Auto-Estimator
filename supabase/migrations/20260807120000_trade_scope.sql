-- Trade / scope selection for estimating (Aug 2026)
--
-- Estimating used to be hard-locked to the trades NGU self-performs. This opens
-- it up to the full project:
--   * workspaces.default_trades — the workspace's "main" trades, set in
--     Settings → Estimating. Every new estimate starts from this list.
--   * estimates.trades          — the scope actually used for one estimate:
--     the workspace default plus anything added on in the estimating window.
--     NULL means "fall back to the workspace default".

alter table public.workspaces
  add column if not exists default_trades text[] not null default array[
    'Concrete',
    'Earthwork',
    'Asphalt/Paving',
    'Drainage',
    'Utilities',
    'Masonry',
    'Structural Steel',
    'Striping',
    'Sitework'
  ]::text[];

alter table public.estimates
  add column if not exists trades text[];

comment on column public.workspaces.default_trades is
  'Default trade/scope list applied to new estimates (Settings → Estimating).';
comment on column public.estimates.trades is
  'Trade/scope this estimate was priced against; NULL falls back to workspaces.default_trades.';
