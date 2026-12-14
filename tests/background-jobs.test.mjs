import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  backgroundJobHref,
  backgroundJobReceipt,
  backgroundJobSummary,
  isBackgroundJobActive,
  isBackgroundJobStale,
  planSearchJobAsBackgroundJob,
  sameJobInput,
  staleAfterMsForKind,
} from '../lib/background-jobs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
import { loadJobs, jobService } from './helpers/jobs-runtime.mjs';

test('transient claim error rejects for queue retry, then runs paid work once', async () => {
  const service = jobService({ id: 'job-1', workspace_id: 'ws', status: 'queued' }, { claimError: { message: 'database unavailable' } });
  const { runBackgroundJob } = loadJobs(service);
  let paidCalls = 0;
  const work = async () => { paidCalls++; return {}; };
  await assert.rejects(runBackgroundJob('job-1', 'ws', work), /database unavailable/);
  assert.equal(paidCalls, 0);
  assert.equal(service.row.status, 'queued');
  await runBackgroundJob('job-1', 'ws', work);
  await runBackgroundJob('job-1', 'ws', work);
  assert.equal(paidCalls, 1);
  assert.equal(service.row.status, 'succeeded');
});

test('exclusive reanalysis remains live after seven minutes and through queue wall limit', async () => {
  for (const ageMinutes of [8, 15, 19]) {
    const row = job({ workspace_id: 'ws', kind: 'estimate_reanalyze', resource_id: 'est-1', dedupe_key: 'old', updated_at: new Date(Date.now() - ageMinutes * 60000).toISOString() });
    const service = jobService(row);
    const result = await loadJobs(service).beginBackgroundJob({ service, workspaceId: 'ws', userId: 'user', kind: row.kind, label: 'Reanalysis', dedupeKey: 'new', resourceId: 'est-1', exclusiveResource: true });
    assert.equal(result.response.status, 409);
    assert.equal(service.row.status, 'running');
    assert.equal(service.inserts, 0);
    assert.equal(backgroundJobReceipt(row).status, 'running');
  }
});

test('queued backlog has a separate one-hour TTL', () => {
  for (const kind of ['estimate_create', 'estimate_reanalyze', 'gmail_detect_bids', 'plan_search']) {
    const queued = job({ kind, status: 'queued', updated_at: new Date(NOW_MS - 59 * 60000).toISOString() });
    assert.equal(isBackgroundJobActive(queued, { nowMs: NOW_MS }), true);
    assert.equal(isBackgroundJobActive(queued, { nowMs: NOW_MS + 60000 }), false);
  }
});

import { isPlanSearchJobActive } from '../lib/plan-search-jobs.mjs';

test('plan search uses the shared queue lifetime and backlog policy', () => {
  for (const [status, minutes, expected] of [['running', 19, true], ['running', 20, false], ['queued', 59, true], ['queued', 60, false]]) {
    const row = job({ status, kind: 'plan_search', updated_at: new Date(NOW_MS - minutes * 60000).toISOString() });
    assert.equal(isPlanSearchJobActive(row, { nowMs: NOW_MS }), expected);
    assert.equal(isBackgroundJobActive(row, { nowMs: NOW_MS }), expected);
  }
});

test('stale snapshot cannot expire a newly claimed or refreshed row', async () => {
  for (const initialStatus of ['queued', 'running']) {
    const row = job({ workspace_id: 'ws', kind: 'estimate_reanalyze', resource_id: 'est-1', dedupe_key: 'old', status: initialStatus, updated_at: new Date(Date.now() - 61 * 60000).toISOString() });
    const service = jobService(row, { beforeUpdate(state, changes) {
      if (changes.status === 'failed') Object.assign(state.row, { status: 'running', updated_at: new Date().toISOString() });
    } });
    const result = await loadJobs(service).beginBackgroundJob({ service, workspaceId: 'ws', userId: 'user', kind: row.kind, label: 'Reanalysis', dedupeKey: 'new', resourceId: 'est-1', exclusiveResource: true });
    assert.equal(service.row.status, 'running');
    assert.equal(result.response.status, 409);
    assert.equal(service.inserts, 0);
  }
});

test('duplicate delivery while running and crash-after-claim redelivery never replay paid work', async () => {
  const service = jobService({ id: 'job-1', workspace_id: 'ws', status: 'queued' });
  const { runBackgroundJob } = loadJobs(service);
  let calls = 0;
  let finish;
  const first = runBackgroundJob('job-1', 'ws', () => { calls++; return new Promise(resolve => { finish = resolve; }); });
  await new Promise(resolve => setImmediate(resolve));
  await runBackgroundJob('job-1', 'ws', async () => { calls++; return {}; });
  assert.equal(calls, 1);
  // A dead consumer leaves precisely this durable running row. A fresh module
  // (no in-memory execution state) must not reclaim it, even after expiry.
  service.row.updated_at = new Date(Date.now() - 30 * 60000).toISOString();
  await loadJobs(service).runBackgroundJob('job-1', 'ws', async () => { calls++; return {}; });
  assert.equal(calls, 1);
  finish({});
  await first;
});

const NOW_MS = Date.parse('2026-08-08T18:00:00.000Z');

async function source(relativePath) {
  return readFile(path.join(ROOT, relativePath), 'utf8');
}

function job(overrides = {}) {
  const touchedAt = overrides.updated_at ?? '2026-08-08T17:59:00.000Z';
  return {
    id: 'job-1',
    kind: 'estimate_create',
    resource_id: null,
    label: 'Base Bid Estimate',
    status: 'running',
    result: null,
    error_message: null,
    created_at: touchedAt,
    updated_at: touchedAt,
    started_at: null,
    finished_at: null,
    ...overrides,
  };
}

test('only fresh queued/running jobs are reusable', () => {
  assert.equal(isBackgroundJobActive(job({ status: 'queued' }), { nowMs: NOW_MS }), true);
  assert.equal(isBackgroundJobActive(job({ status: 'running' }), { nowMs: NOW_MS }), true);
  assert.equal(isBackgroundJobActive(job({ status: 'succeeded' }), { nowMs: NOW_MS }), false);
  assert.equal(isBackgroundJobActive(job({ status: 'failed' }), { nowMs: NOW_MS }), false);
});

test('no stale window expires work its own route is still allowed to be doing', async () => {
  // Nothing heartbeats a running row, so a window shorter than the route's
  // maxDuration reports live work as failed — and the retry then expires the
  // real row and starts a second, concurrent run.
  const routes = {
    estimate_create: 'app/api/estimates/route.ts',
    estimate_reanalyze: 'app/api/estimates/[id]/reanalyze/route.ts',
    gmail_detect_bids: 'app/api/gmail/detect-bids/route.ts',
  };

  for (const [kind, rel] of Object.entries(routes)) {
    const code = await source(rel);
    const maxDuration = Number(code.match(/export const maxDuration = (\d+)/)?.[1]);
    assert.ok(Number.isFinite(maxDuration), `${rel} must declare maxDuration`);
    assert.ok(
      staleAfterMsForKind(kind) > maxDuration * 1000,
      `${kind} goes stale after ${staleAfterMsForKind(kind) / 1000}s but ${rel} may run for ${maxDuration}s`,
    );
  }

  // A five-minute-old run is still live for every kind, since all three routes
  // are allowed 300 seconds.
  assert.equal(
    isBackgroundJobActive(job({ kind: 'gmail_detect_bids', updated_at: '2026-08-08T17:55:00.000Z' }), { nowMs: NOW_MS }),
    true,
  );
});

test('a live job is only adopted when it is doing the same work', () => {
  const input = { storage_paths: ['a', 'b'], trades: ['Concrete'] };
  // jsonb does not preserve key order, so the comparison must be canonical.
  assert.equal(sameJobInput(input, { trades: ['Concrete'], storage_paths: ['a', 'b'] }), true);
  assert.equal(sameJobInput(input, { storage_paths: ['a'], trades: ['Concrete'] }), false);
  assert.equal(sameJobInput(input, { storage_paths: ['b', 'a'], trades: ['Concrete'] }), false);
  assert.equal(sameJobInput(null, undefined), true);
});

test('uploading new plans mid-run is refused, never silently folded into the running job', async () => {
  const jobs = await source('lib/jobs.ts');
  assert.match(jobs, /requireSameInput && !sameJobInput/);
  assert.match(jobs, /status: 409/);
  // Both reuse paths — the pre-insert check and the unique-index loser — must
  // apply it, or a concurrent tab still adopts a job doing different work.
  assert.equal((jobs.match(/requireSameInput && !sameJobInput/g) ?? []).length, 2);

  const route = await source('app/api/estimates/[id]/reanalyze/route.ts');
  assert.match(route, /requireSameInput: true/);
  assert.match(route, /conflictMessage:/);
});

test('a Gmail scan is deduplicated per user, since each scans its own mailbox', async () => {
  const route = await source('app/api/gmail/detect-bids/route.ts');
  assert.match(route, /dedupeKey: `gmail_detect_bids:\$\{userId\}`/);

  // The runner reads whichever mailbox the caller connected.
  const runner = await source('lib/gmail-detect.ts');
  assert.match(runner, /getValidAccessToken\(userId\)/);
});

test('an abandoned run fails visibly instead of pinning the resource forever', () => {
  const abandoned = job({ updated_at: '2026-08-08T17:40:00.000Z' });
  assert.equal(isBackgroundJobStale(abandoned, { nowMs: NOW_MS }), true);

  const receipt = backgroundJobReceipt(abandoned, { nowMs: NOW_MS });
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.result, null);
  assert.match(receipt.error_message, /stopped before completion/i);
});

test('receipts carry where to go and what happened', () => {
  const created = backgroundJobReceipt(
    job({ status: 'succeeded', result: { estimate_id: 'est-9', line_item_count: 12 } }),
    { nowMs: NOW_MS },
  );
  assert.equal(created.href, '/estimates/est-9');
  assert.match(created.summary, /12 line items/);

  const reanalyze = backgroundJobReceipt(
    job({ kind: 'estimate_reanalyze', resource_id: 'est-3', status: 'running' }),
    { nowMs: NOW_MS },
  );
  assert.equal(reanalyze.href, '/estimates/est-3');
  assert.match(reanalyze.summary, /background/i);

  const scan = backgroundJobReceipt(
    job({ kind: 'gmail_detect_bids', status: 'succeeded', result: { message: 'Created 2 new bids' } }),
    { nowMs: NOW_MS },
  );
  assert.equal(scan.href, '/bids');
  assert.equal(scan.summary, 'Created 2 new bids');

  // A takeoff that has not produced an id yet must not link to /estimates/undefined.
  assert.equal(backgroundJobHref(job({ status: 'running' })), '/estimates');
  assert.equal(backgroundJobSummary(job({ status: 'failed', error_message: 'nope' })), 'nope');
});

test('plan searches appear in the same tray as the newer jobs', () => {
  const receipt = backgroundJobReceipt(
    planSearchJobAsBackgroundJob({
      id: 'ps-1',
      bid_id: 'BID-2026-004',
      status: 'running',
      result: null,
      error_message: null,
      created_at: '2026-08-08T17:59:00.000Z',
      updated_at: '2026-08-08T17:59:00.000Z',
    }),
    { nowMs: NOW_MS },
  );

  assert.equal(receipt.kind, 'plan_search');
  assert.equal(receipt.href, '/bids/BID-2026-004');
  assert.equal(receipt.status, 'running');
});

test('migration keeps receipts workspace-private and deduplicates live work', async () => {
  const migration = await source('supabase/migrations/20260808120000_background_jobs.sql');

  assert.match(migration, /workspace_id\s+uuid not null/);
  assert.match(migration, /where status in \('queued', 'running'\)/);
  assert.match(migration, /private\.is_workspace_member\(workspace_id\)/);
  assert.match(migration, /grant select on table public\.background_jobs to authenticated/);
  assert.match(migration, /grant all on table public\.background_jobs to service_role/);
  // Execution is service-role only: members may read, never write.
  assert.doesNotMatch(migration, /for (insert|update|delete) to authenticated/);
});

test('the job helper reuses live work before charging the rate limit, and claims atomically', async () => {
  const jobs = await source('lib/jobs.ts');

  const reuse = jobs.indexOf('isBackgroundJobActive(existing)');
  const rateLimit = jobs.indexOf('chargeRateLimit(service');
  assert.ok(reuse >= 0 && rateLimit > reuse, 'reuse must be decided before the limiter runs');

  assert.match(jobs, /error\?\.code === '23505'/, 'a concurrent tab must adopt the winning job');
  assert.match(jobs, /\.eq\('status', 'queued'\)/, 'only a queued row may be claimed');
  assert.match(jobs, /\.eq\('workspace_id', workspaceId\)/);
});

test('accepted paid takeoffs snapshot their source and model for the entire background run', async () => {
  for (const rel of ['app/api/estimates/route.ts', 'app/api/estimates/[id]/reanalyze/route.ts']) {
    const route = await source(rel);
    assert.match(route, /takeoff_source: takeoffSource/, `${rel} must persist accepted source`);
    assert.match(route, /model/, `${rel} must persist accepted model`);
    assert.match(route, /model,/, `${rel} must pass the accepted model to its runner`);
  }
  const runner = await source('lib/estimator-runner.ts');
  assert.match(runner, /input\.model/);
  assert.match(runner, /acceptedModel/);
});

test('failed accepted jobs use durable leased cleanup without deleting registered files', async () => {
  const jobs = await source('lib/jobs.ts');
  const createRoute = await source('app/api/estimates/route.ts');
  const cleanup = await source('lib/accepted-upload-cleanup.ts');
  assert.match(jobs, /if \(failed\)[\s\S]*cleanupAcceptedUploads/);
  assert.match(jobs, /\.eq\('status', 'running'\)[\s\S]*\.select\('id'\)/);
  assert.match(jobs, /catch \(cleanupError/);
  assert.match(createRoute, /cleanupPaths: storagePaths/);
  assert.match(cleanup, /lease_failed_upload_cleanup_jobs/);
  assert.match(cleanup, /claim_document_discards/);
  assert.match(cleanup, /\.remove\(claimed\)/);
});

test('every long-running route queues work instead of holding the request open', async () => {
  const routes = [
    'app/api/estimates/route.ts',
    'app/api/estimates/[id]/reanalyze/route.ts',
    'app/api/gmail/detect-bids/route.ts',
    'app/api/bids/[id]/find-plans/route.ts',
  ];

  for (const rel of routes) {
    const code = await source(rel);
    assert.match(code, /dispatchBackgroundTask\(/, `${rel} must hand the work to the background queue`);
    assert.match(code, /status: 202/, `${rel} must answer with a job receipt`);
    assert.match(code, /requireUser\(\)/, `${rel} must authenticate`);
    assert.doesNotMatch(
      code,
      /anthropic\.(beta\.)?messages\.create/,
      `${rel} must not run the model inside the request`,
    );
  }
});

test('a locked or concurrently edited budget cannot be rewritten by in-flight re-analysis', async () => {
  const route = await source('app/api/estimates/[id]/reanalyze/route.ts');
  assert.match(route, /estimate\.locked_at/, 'queueing must refuse a locked estimate');
  assert.match(route, /status: 409/);

  const runner = await source('lib/estimator-runner.ts');
  assert.match(runner, /existing\.locked_at/, 'the runner must refuse a locked estimate at start');
  assert.match(runner, /commit_estimate_reanalysis_job/);
  const migration = await source('supabase/migrations/20260922120000_estimate_commit_recovery.sql');
  assert.match(migration, /v_estimate\.locked_at is not null/);
  assert.match(migration, /v_estimate\.updated_at is distinct from p_expected_updated_at/);
});

test('the jobs API exposes running work plus what just finished, scoped to the workspace', async () => {
  const list = await source('app/api/jobs/route.ts');

  assert.match(list, /requireUser\(\)/);
  assert.match(list, /\.eq\('workspace_id', workspaceId\)/);
  assert.match(list, /\.in\('status', \['queued', 'running'\]\)/);
  assert.match(list, /plan_search_jobs/, 'plan searches belong in the same list');

  const single = await source('app/api/jobs/[id]/route.ts');
  assert.match(single, /\.eq\('workspace_id', auth\.workspaceId!\)/);
});

test('the app shell polls jobs once for the whole app and surfaces them in the topbar', async () => {
  const provider = await source('components/jobs/BackgroundJobsProvider.tsx');
  const shell = await source('components/layout/AppShell.tsx');
  const topbar = await source('components/layout/Topbar.tsx');

  assert.match(provider, /fetch\('\/api\/jobs'/);
  assert.match(provider, /router\.refresh\(\)/, 'finished work must refresh server-rendered data');
  assert.match(shell, /<BackgroundJobsProvider>/);
  assert.match(topbar, /<BackgroundTasksTray \/>/);
});

test('the estimating UI starts jobs, reconnects to them, and says navigation is safe', async () => {
  const newEstimate = await source('app/(app)/estimates/new/page.tsx');
  assert.match(newEstimate, /startJob\(/);
  assert.match(newEstimate, /running in the background/i);
  assert.doesNotMatch(newEstimate, /fetch\('\/api\/estimates'/, 'the page must not block on the takeoff');
  // Reloading mid-run must resume watching, not drop back to the upload form.
  assert.match(newEstimate, /job\.kind === 'estimate_create' && isJobActive\(job\)/);
  assert.match(newEstimate, /setStep\('processing'\)/);

  for (const rel of [
    'app/(app)/estimates/[id]/EstimateEditor.tsx',
    'app/(app)/estimates/[id]/EstimateUploadButton.tsx',
    'app/(app)/bids/GmailImportButton.tsx',
  ]) {
    const code = await source(rel);
    assert.match(code, /startJob\(/, `${rel} must queue the work`);
    assert.match(code, /isJobActive\(/, `${rel} must reconnect to a job already running`);
  }
});

// --- Rate-limit refusal path: the row exists before the limiter, so a 429
// must only be returned when the queue row is verifiably still the one we
// created and untouched. If a concurrent claim or terminal update landed in
// between, the response must tell the truth about that work. ---

function rateRefusal() {
  return {
    response: { body: { error: 'Too many tasks right now. Please wait.' }, status: 429, headers: { 'Retry-After': '8' } },
    chargeId: null,
  };
}

function rateLimitedBegin(jobs, service) {
  return jobs.beginBackgroundJob({
    service,
    workspaceId: 'ws',
    userId: 'user-1',
    kind: 'estimate_create',
    label: 'Base Bid Estimate',
    dedupeKey: null,
    rateLimit: { route: 'estimates', rules: [] },
  });
}

test('rate-limit refusal that successfully expires the queued job still returns 429', async () => {
  const service = jobService({}, {});
  const jobs = loadJobs(service, { rateCharge: async () => rateRefusal() });
  const result = await rateLimitedBegin(jobs, service);
  assert.equal(result.response.status, 429);
  assert.equal(result.job, null);
  assert.equal(service.row.status, 'failed');
  assert.match(service.row.error_message, /Rate limit prevented this task from starting\./);
});

test('a concurrent claim between insert and rate-limit expire returns 202 reused running, not 429', async () => {
  const service = jobService({}, { afterInsert(state) {
    // A queue consumer won the row between our insert and the expire write.
    Object.assign(state.row, { status: 'running', started_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  } });
  const jobs = loadJobs(service, { rateCharge: async () => rateRefusal() });
  const result = await rateLimitedBegin(jobs, service);
  assert.equal(result.response.status, 202);
  assert.equal(result.response.body.reused, true);
  assert.equal(result.response.body.job.status, 'running');
  // The paid run must be left alive, not failed out behind the refusal.
  assert.equal(service.row.status, 'running');
});

test('a rate-limit refusal whose job already finished returns that receipt, not 429', async () => {
  const service = jobService({}, { afterInsert(state) {
    Object.assign(state.row, { status: 'succeeded', result: { estimate_id: 'est-9' }, finished_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  } });
  const jobs = loadJobs(service, { rateCharge: async () => rateRefusal() });
  const result = await rateLimitedBegin(jobs, service);
  assert.equal(result.response.status, 200);
  assert.equal(result.response.body.reused, true);
  assert.equal(result.response.body.job.status, 'succeeded');
  assert.equal(service.row.status, 'succeeded');
});

test('a rate-limit expire database error returns a truthful 500, never a 429 rejection', async () => {
  const service = jobService({}, { expireError: { message: 'database unavailable' } });
  const jobs = loadJobs(service, { rateCharge: async () => rateRefusal() });
  const result = await rateLimitedBegin(jobs, service);
  assert.equal(result.response.status, 500);
  assert.equal(result.response.body.error ? true : undefined, true);
  assert.doesNotMatch(String(result.response.body.error), /too many/i, 'state ambiguity must not be reported as rate limiting');
});

test('a rate-limit expire losing the row entirely reports a 500, not a false 429', async () => {
  const service = jobService({}, { afterInsert(state) { state.row = null; } });
  const jobs = loadJobs(service, { rateCharge: async () => rateRefusal() });
  const result = await rateLimitedBegin(jobs, service);
  assert.equal(result.response.status, 500);
});
