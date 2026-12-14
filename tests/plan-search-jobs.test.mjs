import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  isPlanSearchJobActive,
  isPlanSearchJobStale,
  planSearchJobReceipt,
} from '../lib/plan-search-jobs.mjs';

const NOW_MS = Date.parse('2026-07-27T18:00:00.000Z');

function job(status, updatedAt = '2026-07-27T17:59:00.000Z') {
  return {
    id: 'job-1',
    bid_id: 'bid-1',
    status,
    result: null,
    usage: null,
    error_message: null,
    created_at: updatedAt,
    updated_at: updatedAt,
    started_at: null,
    finished_at: null,
  };
}

test('only fresh queued/running jobs are reusable', () => {
  assert.equal(isPlanSearchJobActive(job('queued'), { nowMs: NOW_MS }), true);
  assert.equal(isPlanSearchJobActive(job('running'), { nowMs: NOW_MS }), true);
  assert.equal(isPlanSearchJobActive(job('succeeded'), { nowMs: NOW_MS }), false);
  assert.equal(
    isPlanSearchJobActive(job('running', '2026-07-27T17:40:00.000Z'), { nowMs: NOW_MS }),
    false,
  );
});

test('stale active jobs become visible failures and may be retried', () => {
  const staleJob = job('running', '2026-07-27T17:40:00.000Z');
  assert.equal(isPlanSearchJobStale(staleJob, { nowMs: NOW_MS }), true);

  const receipt = planSearchJobReceipt(staleJob, { nowMs: NOW_MS });
  assert.equal(receipt.status, 'failed');
  assert.match(receipt.error_message, /stopped before completion/i);
});

test('migration makes search receipts workspace-private and deduplicates live work', async () => {
  const migration = await readFile(
    new URL('../supabase/migrations/20260727120000_plan_search_jobs.sql', import.meta.url),
    'utf8',
  );

  assert.match(migration, /workspace_id\s+uuid not null/);
  assert.match(migration, /where status in \('queued', 'running'\)/);
  assert.match(migration, /private\.is_workspace_member\(workspace_id\)/);
  assert.match(migration, /grant select on table public\.plan_search_jobs to authenticated/);
  assert.match(migration, /grant all on table public\.plan_search_jobs to service_role/);
});

test('route reuses jobs before charging rate limit and atomically claims paid work', async () => {
  const route = await readFile(
    new URL('../app/api/bids/[id]/find-plans/route.ts', import.meta.url),
    'utf8',
  );

  assert.match(route, /export async function GET/);
  assert.match(route, /searchParams\.get\('jobId'\)/);
  assert.match(route, /dispatchBackgroundTask\(\{ kind: 'plan_search'/);
  assert.match(route, /\.eq\('workspace_id', workspaceId\)/);

  // The paid work runs in the queued task, which claims only a still-queued row.
  const runner = await readFile(new URL('../lib/plan-search-runner.ts', import.meta.url), 'utf8');
  assert.match(runner, /\.eq\('status', 'queued'\)/);
  assert.match(route, /insertError\?\.code === '23505'/);

  const reuseCheck = route.indexOf('isPlanSearchJobActive(activeJob)');
  const rateLimit = route.indexOf('enforceRateLimit(service');
  assert.ok(reuseCheck >= 0 && rateLimit > reuseCheck);
});

test('bid UI reconnects on mount, polls one job, and explains navigation safety', async () => {
  const component = await readFile(
    new URL('../app/(app)/bids/[id]/FindPlansButton.tsx', import.meta.url),
    'utf8',
  );

  assert.match(component, /loadLatestJob/);
  assert.match(component, /find-plans\?jobId=/);
  assert.match(component, /method: 'POST'/);
  assert.match(component, /You can leave this page/);
  assert.match(component, /instead of\s+starting another model run/);
});
