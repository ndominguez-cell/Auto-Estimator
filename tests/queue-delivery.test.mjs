import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { CRON_ROUTES } from '../lib/worker-crons.mjs';
import { loadJobs, jobService } from './helpers/jobs-runtime.mjs';

// Execute the real Worker, API route, task router and runners. Replace only
// framework/network boundaries; unexpected imports fail closed.
function loadModule(relativePath, dependencies) {
  const code = ts.transpileModule(readFileSync(new URL(relativePath, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('require', 'exports', 'process', code)((id) => {
    if (!Object.hasOwn(dependencies, id)) throw new Error(`Unexpected dependency ${id}`);
    return dependencies[id];
  }, exports, { env: { CRON_SECRET: 'test-only-queue-auth' } });
  return exports;
}

function deliveryHarness(kind, { status = 'queued', claimError = null, work } = {}) {
  const service = jobService({ id: 'job-1', workspace_id: 'ws', bid_id: 'bid-1', status }, { claimError });
  const from = service.from;
  service.from = (table) => {
    if (table !== 'bids') return from(table);
    const query = {
      select() { return query; }, eq() { return query; },
      async single() { return { data: { id: 'bid-1', workspace_id: 'ws', plans_link: null }, error: null }; },
    };
    return query;
  };
  let paidCalls = 0;
  const paidWork = async () => {
    paidCalls++;
    return work ? work(service) : {};
  };
  const jobs = loadJobs(service);
  const planSearch = loadModule('../lib/plan-search-runner.ts', {
    '@/lib/ai/upload-hint.mjs': { withUploadHint: value => value },
    '@/lib/ai-model-settings': { workspaceAiModel: async () => 'test-model' },
    '@/lib/plan-finder': { findPlansForBid: async () => {
      await paidWork();
      return { report: { plans_url: null, confidence: 'low' }, usage: {} };
    } },
    '@/lib/supabase/server': { createServiceClient: () => service },
    '@/lib/validation': { safeHttpUrl: () => null },
  });
  const tasks = loadModule('../lib/background-tasks.ts', {
    '@/lib/estimator-runner': { runEstimateCreate: paidWork, runEstimateReanalyze: paidWork },
    '@/lib/gmail-detect': { runGmailDetectBids: paidWork },
    '@/lib/jobs': jobs,
    '@/lib/plan-search-runner': planSearch,
    '@/lib/supabase/server': { createServiceClient: () => service },
  });
  class NextResponse extends Response {
    static json(body, init) { return Response.json(body, init); }
  }
  const route = loadModule('../app/api/jobs/run/route.ts', {
    'next/server': { NextResponse },
    '@/lib/background-tasks': tasks,
  });
  const worker = loadModule('../worker.ts', {
    './.open-next/worker.js': { default: { fetch: async request => {
      assert.equal(new URL(request.url).pathname, '/api/jobs/run');
      return route.POST(request);
    } } },
    './lib/worker-crons.mjs': { CRON_ROUTES },
  }).default;
  async function deliver(secret = 'test-only-queue-auth') {
    const outcome = { ack: 0, retry: 0 };
    await worker.queue({ messages: [{
      body: { kind, input: { jobId: 'job-1', workspaceId: 'ws', bidId: 'bid-1', userId: 'user-1' } },
      ack() { outcome.ack++; }, retry() { outcome.retry++; },
    }] }, { CRON_SECRET: secret }, {});
    return outcome;
  }
  return { service, deliver, paidCalls: () => paidCalls };
}

test('plan-search claim database failure retries delivery before any paid work', async t => {
  t.mock.method(console, 'error', () => {});
  const harness = deliveryHarness('plan_search', { claimError: { message: 'database unavailable' } });
  assert.deepEqual(await harness.deliver(), { ack: 0, retry: 1 });
  assert.equal(harness.service.row.status, 'queued');
  assert.equal(harness.paidCalls(), 0);
  assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
  assert.equal(harness.service.row.status, 'succeeded');
  assert.equal(harness.paidCalls(), 1);
  assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
  assert.equal(harness.paidCalls(), 1);
});

for (const kind of ['estimate_create', 'estimate_reanalyze', 'gmail_detect_bids']) {
  test(`${kind}: transient claim error reaches Worker retry without executing paid work`, async t => {
    t.mock.method(console, 'error', () => {});
    const harness = deliveryHarness(kind, { claimError: { message: 'database unavailable' } });
    assert.deepEqual(await harness.deliver(), { ack: 0, retry: 1 });
    assert.equal(harness.service.row.status, 'queued');
    assert.equal(harness.paidCalls(), 0);
    assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
    assert.equal(harness.service.row.status, 'succeeded');
    assert.equal(harness.paidCalls(), 1);
    assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
    assert.equal(harness.paidCalls(), 1);
  });
}

for (const kind of ['estimate_create', 'estimate_reanalyze', 'gmail_detect_bids', 'plan_search']) {
  test(`${kind}: a running job is acknowledged without repeating paid work`, async () => {
    const harness = deliveryHarness(kind, { status: 'running' });
    assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
    assert.equal(harness.service.row.status, 'running');
    assert.equal(harness.paidCalls(), 0);
  });

  test(`${kind}: a recorded work failure is terminal, not an automatic paid retry`, async t => {
    t.mock.method(console, 'error', () => {});
    const harness = deliveryHarness(kind, { work: async () => { throw new Error('provider refused request'); } });
    assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
    assert.equal(harness.service.row.status, 'failed');
    assert.match(harness.service.row.error_message, /provider refused request/);
    assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
    assert.equal(harness.paidCalls(), 1);
  });
}

for (const kind of ['estimate_create', 'estimate_reanalyze']) {
  test(`${kind}: a lost paid-commit response cannot overwrite success or repeat paid work`, async t => {
    t.mock.method(console, 'error', () => {});
    const harness = deliveryHarness(kind, { work: async service => {
      // Boundary fault injection: the server committed, but its response was
      // lost. This tests the runner's status fence, not an actual SQL commit.
      Object.assign(service.row, { status: 'succeeded', result: { estimate_id: 'est-1' } });
      throw new Error('commit response lost');
    } });
    assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
    assert.equal(harness.service.row.status, 'succeeded');
    assert.deepEqual(harness.service.row.result, { estimate_id: 'est-1' });
    assert.deepEqual(await harness.deliver(), { ack: 1, retry: 0 });
    assert.equal(harness.paidCalls(), 1);
  });
}
