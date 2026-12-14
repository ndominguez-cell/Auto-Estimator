import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AI_ROLES,
  DEFAULT_AI_MODELS,
  DEMO_ECONOMY_AI_MODELS,
  aiModelOverrides,
  isAllowedAiModel,
  normalizeAiModels,
  normalizeTakeoffSource,
  resolveTakeoffModel,
  toModelSlug,
} from '../lib/ai-models.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function source(relativePath) {
  return readFile(path.join(ROOT, relativePath), 'utf8');
}

function compactSql(sql) {
  return sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
}

test('every role has an OpenRouter-slug default it also suggests', () => {
  assert.deepEqual(AI_ROLES.map(r => r.role).sort(), ['estimator', 'extraction', 'narration', 'plan_finder', 'proposal']);
  for (const spec of AI_ROLES) {
    assert.equal(toModelSlug(spec.defaultModel), spec.defaultModel, `${spec.role} default must be a slug`);
    for (const id of spec.suggested) assert.equal(toModelSlug(id), id, `${spec.role} suggests a non-slug ${id}`);
  }
});

test('roles declare what their call site needs from a model', () => {
  const needs = Object.fromEntries(AI_ROLES.map(r => [r.role, r.requires]));
  // The takeoff sends PDFs and images, a JSON schema and reasoning.
  assert.deepEqual([...needs.estimator].sort(), ['file_input', 'image_input', 'reasoning', 'structured_output']);
  assert.ok(needs.narration.includes('structured_output'));
  // Plan search runs a tool loop (web search + web fetch).
  assert.ok(needs.plan_finder.includes('tools'));
  assert.deepEqual(needs.extraction, []);
});

test('legacy Anthropic ids map to their OpenRouter slugs', () => {
  assert.equal(toModelSlug('claude-opus-4-8'), 'anthropic/claude-opus-4.8');
  assert.equal(toModelSlug('claude-haiku-4-5'), 'anthropic/claude-haiku-4.5');
  assert.equal(toModelSlug('claude-opus-5'), 'anthropic/claude-opus-5');
  assert.equal(toModelSlug('openai/gpt-6-sol'), 'openai/gpt-6-sol');
  assert.equal(toModelSlug('nous:hermes-4-70b'), 'nous:hermes-4-70b');
  assert.equal(toModelSlug('nous:google/gemini-3.8-flash'), 'nous:google/gemini-3.8-flash');
  assert.equal(toModelSlug('nous:a/b/c'), null);
  assert.equal(toModelSlug('gemini:gemini-3.8-flash'), 'gemini:gemini-3.8-flash');
  assert.equal(toModelSlug('GEMINI:gemini-3.5-flash-lite'), 'gemini:gemini-3.5-flash-lite');
  assert.equal(toModelSlug('gemini:'), null);
  assert.equal(toModelSlug('google/gemini-3.8-flash'), 'google/gemini-3.8-flash');
  assert.equal(toModelSlug('not a model'), null);
  assert.equal(toModelSlug(42), null);
});

test('an unknown or malformed model falls back to the role default rather than reaching the API', () => {
  const resolved = normalizeAiModels({ estimator: 'claude-opus-4-7', narration: ['x'], proposal: 'nope', bogus: 'a/b' });
  assert.equal(resolved.estimator, 'anthropic/claude-opus-4.7');
  assert.equal(resolved.narration, DEFAULT_AI_MODELS.narration);
  assert.equal(resolved.proposal, DEFAULT_AI_MODELS.proposal);
  assert.deepEqual(normalizeAiModels(null), DEFAULT_AI_MODELS);
  assert.deepEqual(normalizeAiModels([]), DEFAULT_AI_MODELS);
  assert.equal(isAllowedAiModel('estimator', 'google/gemini-4-argon'), true);
  assert.equal(isAllowedAiModel('estimator', 'drop table'), false);
  assert.equal(isAllowedAiModel('estimator', 'nous:hermes-4-70b'), false);
  assert.equal(isAllowedAiModel('extraction', 'nous:hermes-4-70b'), true);
  assert.equal(normalizeAiModels({ estimator: 'nous:hermes-4-70b', extraction: 'nous:hermes-4-70b' }).estimator, DEFAULT_AI_MODELS.estimator);
  assert.equal(normalizeAiModels({ extraction: 'nous:hermes-4-70b' }).extraction, 'nous:hermes-4-70b');
  assert.equal(isAllowedAiModel('estimator', 'gemini:gemini-3.8-flash'), true);
  assert.equal(isAllowedAiModel('plan_finder', 'gemini:gemini-3.8-flash'), true);
  assert.equal(isAllowedAiModel('estimator', 'nous:hermes-4-70b'), false);
  assert.equal(isAllowedAiModel('plan_finder', 'nous:hermes-4-70b'), false);
  assert.equal(isAllowedAiModel('extraction', 'gemini:gemini-3.8-flash'), true);
  assert.equal(isAllowedAiModel('narration', 'gemini:gemini-3.5-flash-lite'), true);
  assert.equal(isAllowedAiModel('proposal', 'gemini:gemini-3.8-flash'), true);
  assert.equal(normalizeAiModels({ estimator: 'gemini:gemini-3.8-flash', extraction: 'gemini:gemini-3.5-flash-lite' }).estimator, 'gemini:gemini-3.8-flash');
  assert.equal(normalizeAiModels({ extraction: 'gemini:gemini-3.5-flash-lite' }).extraction, 'gemini:gemini-3.5-flash-lite');
});

test('only overrides are persisted, so a default that changes is picked up', () => {
  assert.deepEqual(aiModelOverrides(DEFAULT_AI_MODELS), {});
  assert.deepEqual(aiModelOverrides({ ...DEFAULT_AI_MODELS, proposal: 'openai/gpt-6-luna' }), { proposal: 'openai/gpt-6-luna' });
});

test('takeoff source: subscription by default, api runs the AI Takeoff model', () => {
  assert.equal(normalizeTakeoffSource(undefined), 'subscription');
  assert.equal(normalizeTakeoffSource('api'), 'api');
  // Pre-OpenRouter values still read as automatic runs.
  assert.equal(normalizeTakeoffSource('api_opus'), 'api');
  assert.equal(normalizeTakeoffSource('api_sonnet'), 'api');

  assert.equal(resolveTakeoffModel('subscription', {}), null);
  assert.equal(resolveTakeoffModel('api', {}), DEFAULT_AI_MODELS.estimator);
  assert.equal(resolveTakeoffModel('api', { estimator: 'openai/gpt-6.1-sol' }), 'openai/gpt-6.1-sol');
  assert.equal(resolveTakeoffModel('api', { estimator: 'gemini:gemini-3.8-flash' }), 'gemini:gemini-3.8-flash');
  // A workspace that chose the cheaper Sonnet tier keeps it until it picks a model.
  assert.equal(resolveTakeoffModel('api_sonnet', {}), 'anthropic/claude-sonnet-5');
  assert.equal(resolveTakeoffModel('api_sonnet', { estimator: 'google/gemini-4-argon' }), 'google/gemini-4-argon');
});

test('demo economy keeps the takeoff on a top model and uses Haiku for low-risk prose', () => {
  assert.match(DEMO_ECONOMY_AI_MODELS.estimator, /opus/);
  assert.match(DEMO_ECONOMY_AI_MODELS.extraction, /haiku/);
  assert.match(DEMO_ECONOMY_AI_MODELS.proposal, /haiku/);
});

test('the settings API validates a model against the live catalog for its role', async () => {
  const route = await source('app/api/settings/route.ts');
  assert.match(route, /ai_models: normalizeAiModels\(models\?\.ai_models\)/);
  assert.match(route, /isAllowedAiModel\(spec\.role, id\)/);
  assert.match(route, /missingCapabilities\(spec\.role, model\)/);
  assert.match(route, /Unknown AI feature/);
  assert.match(route, /const models = aiModelOverrides\(normalizeAiModels\(body\.ai_models\)\);/);
  assert.match(route, /updates\.ai_models = models/);
  assert.match(route, /\.update\(updates\)/);
  assert.match(route, /\.select\('id'\)/);
});

test('every AI call site resolves its model instead of hardcoding an id', async () => {
  const files = {
    'lib/estimator-runner.ts': /const model = await estimatorModel\(service, workspaceId, input\.model\);/,
    'lib/plan-search-runner.ts': /workspaceAiModel\(service, workspaceId, 'plan_finder'\)/,
    'app/api/bids/import/route.ts': /workspaceAiModel\(supabase, workspaceId, 'extraction'\)/,
    'lib/gmail-detect.ts': /workspaceAiModel\(service, workspaceId, 'extraction'\)/,
    'app/api/proposals/draft/route.ts': /workspaceAiModel\(supabase, auth\.workspaceId, 'proposal'\)/,
    'app/api/estimates/[id]/recommendations/route.ts': /workspaceAiModel\(supabase, auth\.workspaceId, 'narration'\)/,
    'app/api/estimates/[id]/prescriptions/route.ts': /workspaceAiModel\(supabase, auth\.workspaceId, 'narration'\)/,
  };
  for (const [file, pattern] of Object.entries(files)) {
    const src = await source(file);
    assert.match(src, pattern, `${file} should resolve its model at the correct boundary`);
    assert.ok(!/model: '(claude-|anthropic\/|openai\/|google\/)/.test(src), `${file} still hardcodes a model id`);
  }
});

test('no code path talks to Anthropic directly any more', async () => {
  const pkg = JSON.parse(await source('package.json'));
  assert.equal(pkg.dependencies?.['@anthropic-ai/sdk'], undefined);
  for (const file of [
    'lib/ai/openrouter.ts', 'lib/estimator.ts', 'lib/estimator-runner.ts', 'lib/plan-finder.ts', 'lib/bid-extract.ts', 'lib/gmail-detect.ts',
    'app/api/gmail/sync/route.ts', 'app/api/proposals/draft/route.ts',
    'app/api/estimates/[id]/recommendations/route.ts', 'app/api/estimates/[id]/prescriptions/route.ts',
  ]) {
    const src = await source(file);
    assert.doesNotMatch(src, /@anthropic-ai\/sdk|ANTHROPIC_API_KEY/, file);
  }
});

test('the CRM contact sync makes no model call at all', async () => {
  // It used to run the extraction model once per email to read a contact the
  // bid scan had already extracted. The sender comes from the From header now.
  const src = await source('app/api/gmail/sync/route.ts');
  assert.doesNotMatch(src, /workspaceAiModel|ai\/openrouter|chat\(/);
  assert.match(src, /parseFromHeader\(fromHeader\)/);
});

test('the scan resolves the model once, not once per message', async () => {
  // A 60-message Gmail scan reading the workspace row 60 times is 60 round
  // trips for a value that cannot change mid-run.
  for (const file of ['lib/gmail-detect.ts']) {
    const src = await source(file);
    const resolved = src.match(/workspaceAiModel\(/g) ?? [];
    assert.equal(resolved.length, 1, `${file} should resolve the extraction model once`);
    assert.match(src, /extractionModel/);
  }
});

test('the migrations carry the ai_models column and the api takeoff source', async () => {
  const migration = compactSql(await source('supabase/migrations/20260912120000_ai_model_settings.sql'));
  assert.match(
    migration,
    /alter table public\.workspaces add column if not exists ai_models jsonb not null default '\{\}'::jsonb/,
  );
  const setup = compactSql(await source('supabase/setup/01_full_setup.sql'));
  assert.match(setup, /ai_models\s+jsonb not null default '\{\}'::jsonb/);

  const openrouter = compactSql(await source('supabase/migrations/20261015120000_openrouter_takeoff_source.sql'));
  assert.match(openrouter, /check \(takeoff_source in \('subscription', 'api', 'api_opus', 'api_sonnet'\)\)/);
});

test('Settings renders a catalog-backed dropdown per AI feature with a reset to default', async () => {
  const ui = await source('app/(app)/settings/SettingsTabs.tsx');
  assert.match(ui, /AI_ROLES\.map\(spec => \{/);
  assert.match(ui, /fetch\('\/api\/ai\/models'\)/);
  assert.match(ui, /setAiModels\(prev => \(\{ \.\.\.prev, \[spec\.role\]: e\.target\.value \}\)\)/);
  assert.match(ui, /setAiModels\(prev => \(\{ \.\.\.prev, \[spec\.role\]: spec\.defaultModel \}\)\)/);
  assert.match(ui, /ai_models: aiModels,/);
  // Colors come from CSS variables, never Tailwind color classes (dark mode).
  const aiCard = ui.slice(ui.indexOf('{/* AI Models */}'), ui.indexOf('{/* Unit Defaults */}'));
  assert.ok(!/(bg|text|border)-(slate|gray|zinc|blue|red|green|amber|navy)-\d/.test(aiCard));
  assert.ok(!/#[0-9a-fA-F]{6}/.test(aiCard));
});

test('settings PATCH is optional-field safe and never calls a failed partial save success', async () => {
  const route = await source('app/api/settings/route.ts');
  assert.match(route, /body\.default_markup_pct !== undefined/);
  assert.match(route, /body\.default_margin_pct !== undefined/);
  assert.match(route, /body\.takeoff_source !== undefined/);
  assert.match(route, /normalizeTakeoffSource/);
  assert.match(route, /\.update\(updates\)/);
  assert.match(route, /\.select\('id'\)/);
  assert.doesNotMatch(route, /Best-effort/);
  assert.doesNotMatch(route, /success: true[\s\S]*warning/);
});

test('Settings exposes AI Cost & Quality and a one-click Demo Economy preset', async () => {
  const ui = await source('app/(app)/settings/SettingsTabs.tsx');
  assert.match(ui, /AI Cost &amp; Quality/);
  assert.match(ui, /Demo Economy/);
  assert.match(ui, /setTakeoffSource\('subscription'\)/);
  assert.match(ui, /DEMO_ECONOMY_AI_MODELS/);
  assert.match(ui, /takeoff_source: takeoffSource/);
  const request = ui.indexOf("body: JSON.stringify({ takeoff_source: 'subscription'");
  const persisted = ui.indexOf("setTakeoffSource('subscription')", request);
  assert.ok(request >= 0 && persisted > request, 'preset state changes only after persistence succeeds');
});
