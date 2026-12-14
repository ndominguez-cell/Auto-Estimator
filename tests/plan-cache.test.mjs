import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (rel) => readFile(path.join(ROOT, rel), 'utf8');

// The takeoff sends a whole plan set to the model. Two things have to hold:
// the Worker must never pull that set into its own memory (an isolate has
// 128MB; a plan set can be several hundred), and the request has to keep a
// stable prefix so providers that cache can reuse the sheets.

test('plan documents are sent before anything that varies between runs', async () => {
  const runner = await source('lib/estimator-runner.ts');

  // Prompt caching is a prefix match: a volatile block placed BEFORE the sheets
  // changes the prefix and nothing after it can ever hit.
  assert.match(runner, /const content: ChatContentPart\[\] = \[\.\.\.plans\.parts, \{ type: 'text', text: instructions \}\];/);
  // Both takeoff paths go through the one helper.
  assert.equal((runner.match(/await runTakeoff\(/g) ?? []).length, 2);
});

test('the system prompt carries nothing that changes between runs', async () => {
  const runner = await source('lib/estimator-runner.ts');
  const systems = runner.match(/role: 'system'[^\n]*/g) ?? [];
  assert.equal(systems.length, 1);
  assert.match(systems[0], /ESTIMATOR_PROTOCOL_PROMPT/);
  assert.doesNotMatch(systems[0], /scopeTrades|buildScopeInstruction/);
});

test('plan files reach the model as signed URLs, never through Worker memory', async () => {
  const estimator = await source('lib/estimator.ts');
  const load = estimator.split('export async function loadPlanDocuments')[1] ?? '';
  assert.ok(load, 'loadPlanDocuments exists');
  assert.doesNotMatch(load, /\.download\(/, 'the loader must not download plan files');
  assert.doesNotMatch(load, /arrayBuffer|Buffer\.from/);
  assert.match(load, /createSignedUrls\(/);
  assert.match(estimator, /type: 'file', file: \{ filename: name, file_data: url \}/);
  assert.match(estimator, /type: 'image_url', image_url: \{ url \}/);
});

test('every sent file counts against the per-analysis budget', async () => {
  const estimator = await source('lib/estimator.ts');
  const load = estimator.split('export async function loadPlanDocuments')[1] ?? '';
  assert.match(load, /totalBytes \+ bytes > MAX_TOTAL_BYTES/);
  assert.match(load, /totalBytes \+= bytes/);
  // Sizes come from Storage metadata, so a file nobody downloaded is still weighed.
  assert.match(estimator, /metadata as \{ size\?: unknown \}/);
});

test('new document rows commit atomically with their recorded size', async () => {
  const runner = await source('lib/estimator-runner.ts');
  assert.match(runner, /file_size: file\?\.bytes \?\? null/);
  assert.match(runner, /ai_file_id: null/);
  assert.match(runner, /commit_estimate_create_job/);
  assert.match(runner, /commit_estimate_reanalysis_job/);
  assert.doesNotMatch(runner, /\.from\('documents'\)\s*\.insert/);
});
