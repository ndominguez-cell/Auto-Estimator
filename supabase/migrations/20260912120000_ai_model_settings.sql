-- Per-workspace AI model selection (Settings → AI Models).
--
-- One jsonb map of role → model id, e.g.
--   {"estimator": "claude-opus-5", "extraction": "claude-sonnet-5"}
-- Only roles that differ from the app default are stored, so an empty object
-- means "run everything on the shipped defaults". Validation of which models a
-- role may use lives in lib/ai-models.ts, not in a check constraint: model ids
-- change faster than migrations do, and an unknown id already falls back to the
-- default when it is read.

alter table public.workspaces
  add column if not exists ai_models jsonb not null default '{}'::jsonb;

comment on column public.workspaces.ai_models is
  'Role → Claude model id overrides for AI features. Empty means app defaults (lib/ai-models.ts).';
