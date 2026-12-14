-- AI calls moved from the Anthropic API to OpenRouter, and the paid takeoff
-- now runs on whatever model the workspace picks for AI Takeoff
-- (workspaces.ai_models->>'estimator') instead of two fixed Claude tiers.
--
-- 'api' replaces 'api_opus' / 'api_sonnet'. The legacy values stay allowed so
-- an app version from before this migration can still write them during a
-- rollout; lib/ai-models.ts reads all three as 'api'.

alter table public.workspaces drop constraint if exists workspaces_takeoff_source_check;
alter table public.workspaces add constraint workspaces_takeoff_source_check
  check (takeoff_source in ('subscription', 'api', 'api_opus', 'api_sonnet'));

-- A workspace that chose the cheaper Sonnet tier keeps Sonnet, now expressed
-- as an AI Takeoff model override, unless it already picked a takeoff model.
update public.workspaces
   set ai_models = coalesce(ai_models, '{}'::jsonb) || '{"estimator": "anthropic/claude-sonnet-5"}'::jsonb
 where takeoff_source = 'api_sonnet'
   and not (coalesce(ai_models, '{}'::jsonb) ? 'estimator');

update public.workspaces
   set takeoff_source = 'api'
 where takeoff_source in ('api_opus', 'api_sonnet');

comment on column public.workspaces.ai_models is
  'Role -> OpenRouter model slug overrides for AI features (legacy claude-* ids are mapped on read). Empty means app defaults (lib/ai-models.ts).';
