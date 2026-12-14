import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  describeAiHttpError,
  FILE_ON_GEMINI_ERROR,
  FILE_ON_NOUS_ERROR,
  GEMINI_DEFAULT_MODEL,
  GEMINI_SUGGESTED,
  geminiChatBody,
  geminiListedCapabilities,
  isGeminiChatModel,
  mergeGeminiCatalog,
  missingProviderKeyMessage,
  normalizeGeminiListedId,
  nousChatBody,
  openRouterOnlyReason,
  parseGeminiModel,
  resolveChatRoute,
  roleAllowsGemini,
} from '../lib/ai/providers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function source(relativePath) {
  return readFile(path.join(ROOT, relativePath), 'utf8');
}

test('Gemini ids are prefixed in storage and bare on the wire', () => {
  assert.equal(parseGeminiModel('gemini:gemini-3.8-flash')?.model, 'gemini-3.8-flash');
  assert.equal(parseGeminiModel('gemini:gemini-3.8-flash')?.stored, 'gemini:gemini-3.8-flash');
  assert.equal(parseGeminiModel('GEMINI:gemini-3.5-flash-lite')?.stored, 'gemini:gemini-3.5-flash-lite');
  assert.equal(parseGeminiModel('gemini:gemma-4-31b-it')?.model, 'gemma-4-31b-it');
  assert.equal(parseGeminiModel('google/gemini-3.8-flash'), null);
  assert.equal(parseGeminiModel('nous:gemini-3.8-flash'), null);
  assert.equal(parseGeminiModel('gemini:'), null);
  assert.equal(parseGeminiModel('gemini:has space'), null);
  assert.equal(parseGeminiModel('gemini:google/gemini-3.8-flash'), null);
  assert.equal(GEMINI_DEFAULT_MODEL, 'gemini-3.8-flash');
  assert.ok(GEMINI_SUGGESTED.includes('gemini-3.8-flash'));
  assert.ok(GEMINI_SUGGESTED.includes('gemini-3.5-flash-lite'));
});

test('the native models/ prefix is stripped and non-chat products are dropped', () => {
  assert.equal(normalizeGeminiListedId('models/gemini-3.8-flash'), 'gemini-3.8-flash');
  assert.equal(normalizeGeminiListedId('gemini-3.6-flash'), 'gemini-3.6-flash');
  assert.equal(normalizeGeminiListedId('models/gemini-embedding-001'), 'gemini-embedding-001');
  assert.equal(normalizeGeminiListedId('not an id'), null);
  assert.equal(normalizeGeminiListedId(null), null);

  assert.equal(isGeminiChatModel('gemini-3.8-flash'), true);
  assert.equal(isGeminiChatModel('gemini-3.5-flash-lite'), true);
  assert.equal(isGeminiChatModel('gemma-4-31b-it'), true);
  assert.equal(isGeminiChatModel('gemini-embedding-001'), false);
  assert.equal(isGeminiChatModel('gemini-3.8-flash-tts'), false);
  assert.equal(isGeminiChatModel('gemini-2.5-flash-image'), false);
  assert.equal(isGeminiChatModel('gemini-3.8-live'), false);
  assert.equal(isGeminiChatModel('veo-3.1'), false);
  assert.equal(isGeminiChatModel('models/gemini-3.8-flash'), false);

  const caps = geminiListedCapabilities('gemini-3.8-flash');
  assert.ok(caps.includes('structured_output'));
  assert.ok(caps.includes('reasoning'));
  assert.equal(caps.includes('file_input'), true);
  assert.equal(caps.includes('image_input'), true);
  assert.equal(geminiListedCapabilities('gemma-4-31b-it').includes('file_input'), false);
  assert.deepEqual(geminiListedCapabilities('gemini-embedding-001'), []);
});

test('pinned Gemini models stay first and keep their free-tier name', () => {
  const pinned = [
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash (free tier)', contextLength: 100, capabilities: ['structured_output'] },
  ];
  const merged = mergeGeminiCatalog(pinned, [
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', contextLength: 1048576 },
    { id: 'gemini-3-pro', name: 'Gemini 3 Pro', contextLength: 1048576 },
  ]);
  assert.equal(merged[0].id, 'gemini-3.8-flash');
  assert.equal(merged[0].name, 'Gemini 3.8 Flash (free tier)');
  assert.equal(merged[0].contextLength, 1048576);
  assert.deepEqual(merged[0].capabilities, ['structured_output']);
  assert.equal(merged[1].id, 'gemini-3-pro');
});

test('Gemini can run text roles, small-set takeoff, and plan search', () => {
  assert.equal(roleAllowsGemini('extraction'), true);
  assert.equal(roleAllowsGemini('narration'), true);
  assert.equal(roleAllowsGemini('proposal'), true);
  assert.equal(roleAllowsGemini('estimator'), true);
  assert.equal(roleAllowsGemini('plan_finder'), true);
});

test('a text chat for a Gemini model stays on the Gemini API', () => {
  const route = resolveChatRoute({
    model: 'gemini:gemini-3.8-flash',
    messages: [{ role: 'user', content: 'Pull the bid due date.' }],
    provider: { require_parameters: true },
  });
  assert.equal(route.provider, 'gemini');
  assert.equal(route.model, 'gemini-3.8-flash');
  assert.equal(route.stripPortalFields, true);
  assert.equal(route.error, undefined);
});

test('an OpenRouter Gemini slug is not the Gemini provider', () => {
  const route = resolveChatRoute({
    model: 'google/gemini-3.8-flash',
    messages: [{ role: 'user', content: 'Summarize the award.' }],
  });
  assert.equal(route.provider, 'openrouter');
  assert.equal(route.model, 'google/gemini-3.8-flash');
  assert.equal(route.stripPortalFields, false);
});

test('plan files and OpenRouter web search stay off Gemini', () => {
  const fileRequest = {
    model: 'gemini:gemini-3.8-flash',
    messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'plans.pdf', file_data: 'https://example.com/a.pdf' } }] }],
  };
  assert.equal(openRouterOnlyReason(fileRequest), 'file');
  const refused = resolveChatRoute(fileRequest);
  assert.equal(refused.error, FILE_ON_GEMINI_ERROR);
  assert.match(refused.error, /OpenRouter/);
  assert.notEqual(refused.error, FILE_ON_NOUS_ERROR);

  const image = resolveChatRoute({
    model: 'gemini:gemini-3.8-flash',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/sheet.png' } }] }],
  });
  assert.equal(image.error, FILE_ON_GEMINI_ERROR);

  const search = resolveChatRoute({
    model: 'gemini:gemini-3.8-flash',
    messages: [{ role: 'user', content: 'Find the plans.' }],
    tools: [{ type: 'openrouter:web_search', parameters: { max_results: 8 } }],
  });
  assert.equal(search.error, FILE_ON_GEMINI_ERROR);

  const nousStillNous = resolveChatRoute({
    model: 'nous:hermes-4-70b',
    messages: [{ role: 'user', content: 'due date' }],
  });
  assert.equal(nousStillNous.provider, 'nous');
  assert.equal(nousStillNous.model, 'hermes-4-70b');
});

test('a missing Gemini key and a 429 name the quota', () => {
  const missing = missingProviderKeyMessage('gemini');
  assert.match(missing, /GEMINI_API_KEY/);
  assert.match(missing, /extraction/);
  assert.doesNotMatch(missing, /OPENROUTER_API_KEY/);
  assert.match(missingProviderKeyMessage('openrouter'), /OPENROUTER_API_KEY/);

  const limited = describeAiHttpError(429, 'You exceeded your current quota, please check your plan and billing details.', 'gemini');
  assert.match(limited, /Google Gemini rate-limited/);
  assert.match(limited, /HTTP 429/);
  assert.match(limited, /quota/);
  assert.match(limited, /You exceeded your current quota/);
  assert.match(limited, /aistudio\.google\.com/);
  assert.doesNotMatch(limited, /openrouter\.ai/);
  assert.doesNotMatch(limited, /Nous Portal/);

  const exhausted = describeAiHttpError(429, 'RESOURCE_EXHAUSTED', 'gemini');
  assert.match(exhausted, /HTTP 429/);
  assert.match(exhausted, /RESOURCE_EXHAUSTED/);

  const openrouterLimited = describeAiHttpError(429, '', 'openrouter');
  assert.match(openrouterLimited, /OpenRouter rate-limited/);
  assert.doesNotMatch(openrouterLimited, /Google Gemini/);
});

test('a Gemini chat body drops OpenRouter fields and maps reasoning effort', () => {
  const request = {
    model: 'gemini:gemini-3.8-flash',
    provider: { require_parameters: true },
    plugins: [{ id: 'file-parser' }],
    reasoning: { effort: 'medium', exclude: true },
    response_format: { type: 'json_schema', json_schema: { name: 'recommendations', strict: false, schema: { type: 'object' } } },
    messages: [{ role: 'system', content: [{ type: 'text', text: 'Narrate the packet.', cache_control: { type: 'ephemeral' } }] }],
  };
  const body = geminiChatBody(request, 'gemini-3.8-flash');
  assert.equal(body.model, 'gemini-3.8-flash');
  assert.equal(body.provider, undefined);
  assert.equal(body.plugins, undefined);
  assert.equal(body.reasoning, undefined);
  assert.equal(body.reasoning_effort, 'medium');
  assert.equal(body.response_format.type, 'json_schema');
  assert.deepEqual(body.messages[0].content[0], { type: 'text', text: 'Narrate the packet.' });
  assert.equal(request.provider.require_parameters, true);
  assert.equal(request.reasoning.exclude, true);
  assert.equal(request.messages[0].content[0].cache_control.type, 'ephemeral');

  assert.equal(geminiChatBody({ reasoning: { effort: 'none' } }, 'gemini-3.8-flash').reasoning_effort, undefined);
  assert.equal(geminiChatBody({ reasoning: { effort: 'xhigh' } }, 'gemini-3.8-flash').reasoning_effort, 'high');

  const nous = nousChatBody({ reasoning: { effort: 'medium', exclude: true }, messages: [] }, 'hermes-4-70b');
  assert.deepEqual(nous.reasoning, { effort: 'medium', exclude: true });
  assert.equal(nous.reasoning_effort, undefined);
});

test('the client posts Gemini chat completions with the Gemini key', async () => {
  const client = await source('lib/ai/openrouter.ts');
  assert.match(client, /https:\/\/generativelanguage\.googleapis\.com\/v1beta\/openai\/chat\/completions/);
  assert.match(client, /process\.env\.GEMINI_API_KEY/);
  assert.match(client, /geminiChatBody/);
  assert.match(client, /resolveChatRoute/);
  assert.doesNotMatch(client, /api\.openai\.com/);

  const models = await source('app/api/ai/models/route.ts');
  assert.match(models, /geminiModelCatalog/);
  assert.match(models, /roleAllowsGemini/);
  assert.match(models, /configured: !!process\.env\.GEMINI_API_KEY/);

  const settings = await source('app/api/settings/route.ts');
  assert.match(settings, /is not a Google Gemini model/);
  assert.match(settings, /roleAllowsGemini/);

  const ui = await source('app/(app)/settings/SettingsTabs.tsx');
  assert.match(ui, /<option value="gemini">Google Gemini<\/option>/);
  assert.match(ui, /GEMINI_API_KEY is not set/);
  assert.match(ui, /GEMINI_DEFAULT_MODEL/);

  const page = await source('app/(app)/settings/page.tsx');
  assert.match(page, /process\.env\.GEMINI_API_KEY/);
  assert.match(page, /Google Gemini/);

  const catalog = await source('lib/ai-catalog.ts');
  assert.match(catalog, /x-goog-api-key/);
  assert.match(catalog, /generativelanguage\.googleapis\.com\/v1beta\/models/);

  const deploy = await source('DEPLOY.md');
  assert.match(deploy, /GEMINI_API_KEY/);
  assert.match(deploy, /wrangler secret put GEMINI_API_KEY/);
});
