import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  describeAiHttpError,
  FILE_ON_NOUS_ERROR,
  missingProviderKeyMessage,
  nousChatBody,
  openRouterOnlyReason,
  parseNousModel,
  resolveChatRoute,
  roleAllowsNous,
} from '../lib/ai/providers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function source(relativePath) {
  return readFile(path.join(ROOT, relativePath), 'utf8');
}

test('Nous ids are prefixed in storage and bare on the wire', () => {
  assert.equal(parseNousModel('nous:hermes-4-70b')?.model, 'hermes-4-70b');
  assert.equal(parseNousModel('nous:hermes-4-70b')?.stored, 'nous:hermes-4-70b');
  assert.equal(parseNousModel('nous:anthropic/claude-haiku-4.5')?.model, 'anthropic/claude-haiku-4.5');
  assert.equal(parseNousModel('nous:anthropic/claude-haiku-4.5')?.stored, 'nous:anthropic/claude-haiku-4.5');
  assert.equal(parseNousModel('anthropic/claude-haiku-4.5'), null);
  assert.equal(parseNousModel('nous:'), null);
  assert.equal(parseNousModel('nous:has space'), null);
  assert.equal(parseNousModel('nous:a/b/c'), null);
});

test('text roles can use Nous; plan files and plan search cannot', () => {
  assert.equal(roleAllowsNous('extraction'), true);
  assert.equal(roleAllowsNous('narration'), true);
  assert.equal(roleAllowsNous('proposal'), true);
  assert.equal(roleAllowsNous('estimator'), false);
  assert.equal(roleAllowsNous('plan_finder'), false);
});

test('a text chat for a Nous model stays on Nous Portal', () => {
  const route = resolveChatRoute({
    model: 'nous:hermes-4-70b',
    messages: [{ role: 'user', content: 'Pull the bid due date.' }],
    provider: { require_parameters: true },
  });
  assert.equal(route.provider, 'nous');
  assert.equal(route.model, 'hermes-4-70b');
  assert.equal(route.stripPortalFields, true);

  const catalogModel = resolveChatRoute({
    model: 'nous:google/gemini-3.8-flash',
    messages: [{ role: 'user', content: 'Summarize the award.' }],
  });
  assert.equal(catalogModel.provider, 'nous');
  assert.equal(catalogModel.model, 'google/gemini-3.8-flash');
});

test('plan files and OpenRouter web search stay on OpenRouter', () => {
  const fileRequest = {
    model: 'anthropic/claude-opus-5',
    messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'plans.pdf', file_data: 'https://example.com/a.pdf' } }] }],
  };
  const fileRoute = resolveChatRoute(fileRequest);
  assert.equal(fileRoute.provider, 'openrouter');
  assert.equal(fileRoute.model, 'anthropic/claude-opus-5');
  assert.equal(openRouterOnlyReason(fileRequest), 'file');

  const structuredOnly = openRouterOnlyReason({
    model: 'nous:hermes-4-70b',
    messages: [{ role: 'user', content: 'due date' }],
    provider: { require_parameters: true },
  });
  assert.equal(structuredOnly, null);

  const plugins = openRouterOnlyReason({ plugins: [{ id: 'file-parser' }] });
  assert.equal(plugins, 'plugin');

  const image = openRouterOnlyReason({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/sheet.png' } }] }],
  });
  assert.equal(image, 'file');

  const search = openRouterOnlyReason({
    tools: [{ type: 'openrouter:web_search', parameters: { max_results: 8 } }],
  });
  assert.equal(search, 'plugin');

  const refused = resolveChatRoute({
    model: 'nous:hermes-4-70b',
    messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'plans.pdf', file_data: 'https://example.com/a.pdf' } }] }],
  });
  assert.equal(refused.error, FILE_ON_NOUS_ERROR);
  assert.match(refused.error, /OpenRouter/);
});

test('a missing Nous key and provider 402/429 name the provider', () => {
  assert.match(missingProviderKeyMessage('nous'), /NOUS_API_KEY/);
  assert.match(missingProviderKeyMessage('openrouter'), /OPENROUTER_API_KEY/);
  assert.doesNotMatch(missingProviderKeyMessage('nous'), /OPENROUTER_API_KEY/);

  const nousBalance = describeAiHttpError(402, 'insufficient credits', 'nous');
  assert.match(nousBalance, /Nous Portal/);
  assert.match(nousBalance, /portal\.nousresearch\.com/);
  assert.doesNotMatch(nousBalance, /openrouter\.ai/);

  const nousLimited = describeAiHttpError(429, 'rate limit exceeded', 'nous');
  assert.match(nousLimited, /Nous Portal rate-limited/);
  assert.match(nousLimited, /rate limit exceeded/);

  const openrouterLimited = describeAiHttpError(429, '', 'openrouter');
  assert.match(openrouterLimited, /OpenRouter rate-limited/);
  assert.doesNotMatch(openrouterLimited, /Nous Portal/);
});

test('a Nous chat body drops OpenRouter routing fields and the storage prefix', () => {
  const request = {
    model: 'nous:hermes-4-70b',
    provider: { require_parameters: true },
    plugins: [{ id: 'file-parser' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'due date', cache_control: { type: 'ephemeral' } }] }],
  };
  const body = nousChatBody(request, 'hermes-4-70b');
  assert.equal(body.model, 'hermes-4-70b');
  assert.equal(body.provider, undefined);
  assert.equal(body.plugins, undefined);
  assert.deepEqual(body.messages[0].content[0], { type: 'text', text: 'due date' });
  assert.equal(request.provider.require_parameters, true);
  assert.equal(request.messages[0].content[0].cache_control.type, 'ephemeral');
});

test('the client posts Nous chat completions with the Nous key and strips portal fields', async () => {
  const client = await source('lib/ai/openrouter.ts');
  assert.match(client, /https:\/\/inference-api\.nousresearch\.com\/v1\/chat\/completions/);
  assert.match(client, /process\.env\.NOUS_API_KEY/);
  assert.match(client, /resolveChatRoute/);
  assert.match(client, /nousChatBody/);
  const models = await source('app/api/ai/models/route.ts');
  assert.match(models, /nousModelCatalog/);
  assert.match(models, /roleAllowsNous/);
  assert.match(models, /configured: !!process\.env\.NOUS_API_KEY/);
  const settings = await source('app/api/settings/route.ts');
  assert.match(settings, /is not a Nous Portal model/);
  assert.match(settings, /Nous Portal cannot serve/);
  const ui = await source('app/(app)/settings/SettingsTabs.tsx');
  assert.match(ui, /aria-label=\{`Provider for \$\{spec\.label\}`\}/);
  assert.match(ui, /<option value="nous">Nous Portal<\/option>/);
  assert.match(ui, /NOUS_API_KEY is not set/);
  const docs = await source('lib/ai/providers.mjs');
  assert.match(docs, /flattening a plan set to text would drop the drawings/);
});
