import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CRON_ROUTES, JOB_RECOVERY_CRON } from '../lib/worker-crons.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (relativePath) => readFile(path.join(ROOT, relativePath), 'utf8');
const compactSql = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').trim();
const MIGRATION = 'supabase/migrations/20260922120000_estimate_commit_recovery.sql';

test('accepted paid uploads are durably armed in the acceptance insert', async () => {
  const jobs = await source('lib/jobs.ts');
  assert.match(jobs, /cleanupPaths\?: string\[\]/);
  assert.match(jobs, /cleanup_paths: cleanupPaths/);
  assert.match(jobs, /upload_cleanup_status: cleanupPaths\.length \? 'armed' : 'not_required'/);
  for (const routePath of ['app/api/estimates/route.ts', 'app/api/estimates/[id]/reanalyze/route.ts']) {
    const route = await source(routePath);
    assert.match(route, /cleanupPaths: storagePaths/);
  }
});

test('durable cleanup schema backfills accepted work and exposes fenced service-only leases', async () => {
  const sql = compactSql(await source(MIGRATION));
  assert.match(sql, /cleanup_paths text\[\] not null default '\{\}'::text\[\]/);
  assert.match(sql, /upload_cleanup_status text not null default 'not_required'/);
  assert.match(sql, /upload_cleanup_attempted_at timestamptz/);
  assert.match(sql, /upload_cleanup_error text/);
  assert.match(sql, /where status = 'failed' and upload_cleanup_status = 'armed'/);
  assert.match(sql, /kind in \('estimate_create', 'estimate_reanalyze'\)/);
  assert.match(sql, /input->'storage_paths'/);
  assert.match(sql, /create or replace function public\.expire_stale_background_jobs/);
  assert.match(sql, /create or replace function public\.lease_failed_upload_cleanup_jobs/);
  assert.match(sql, /for update skip locked/);
  assert.match(sql, /upload_cleanup_attempted_at < now\(\) -/);
  assert.match(sql, /auth\.jwt\(\)->>'role'.*service_role/);
  assert.doesNotMatch(sql, /grant execute on function public\.(expire_stale_background_jobs|lease_failed_upload_cleanup_jobs)[^;]+authenticated/);
});

test('job cleanup leases by job, preserves registered documents, and records retryable failures', async () => {
  const cleanup = await source('lib/accepted-upload-cleanup.ts');
  assert.match(cleanup, /lease_failed_upload_cleanup_jobs/);
  assert.match(cleanup, /claim_document_discards/);
  assert.match(cleanup, /\.remove\(claimed\)/);
  assert.match(cleanup, /upload_cleanup_status: 'complete'/);
  assert.match(cleanup, /upload_cleanup_status: 'armed'/);
  assert.match(cleanup, /upload_cleanup_error/);
  assert.match(cleanup, /\.eq\('upload_cleanup_status', 'armed'\)/);
  assert.match(cleanup, /\.eq\('upload_cleanup_attempted_at', lease\.upload_cleanup_attempted_at\)/);
});

function parseJsonc(text) {
  return JSON.parse(text.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n'));
}

test('recovery endpoint fails closed and the hourly cron invokes it', async () => {
  const route = await source('app/api/jobs/recover/route.ts');
  assert.match(route, /export const maxDuration = 300/);
  assert.match(route, /process\.env\.CRON_SECRET/);
  assert.match(route, /if \(!secret \|\| authorization !== `Bearer \$\{secret\}`\)/);
  assert.match(route, /recoverFailedUploadJobs/);
  const cleanup = await source('lib/accepted-upload-cleanup.ts');
  assert.match(cleanup, /expire_stale_background_jobs/);

  assert.equal(JOB_RECOVERY_CRON, '0 * * * *');
  assert.equal(CRON_ROUTES[JOB_RECOVERY_CRON], '/api/jobs/recover');
  // The other triggers stay on their existing schedules.
  assert.equal(CRON_ROUTES['0 6 8 * *'], '/api/indices/refresh');
  assert.equal(CRON_ROUTES['0 12 * * *'], '/api/vacuum/run');

  const wranglerText = await source('wrangler.jsonc');
  const worker = await source('worker.ts');
  await assert.rejects(() => source('vercel.json'), /ENOENT/);
  const wrangler = parseJsonc(wranglerText);
  const routed = Object.keys(CRON_ROUTES).sort();
  assert.deepEqual([...wrangler.triggers.crons].sort(), routed);
  assert.match(worker, /import \{ CRON_ROUTES \} from '\.\/lib\/worker-crons\.mjs'/);
  assert.match(worker, /CRON_ROUTES\[controller\.cron\]/);
  assert.match(worker, /\[cron\] no route for schedule/);
  assert.doesNotMatch(wranglerText, /\*\/5 \* \* \* \*/);
  assert.doesNotMatch(worker, /\*\/5 \* \* \* \*/);
});

test('paid final writes use atomic service-only RPCs with replay and optimistic fencing', async () => {
  const sql = compactSql(await source(MIGRATION));
  for (const name of ['commit_estimate_create_job', 'commit_estimate_reanalysis_job']) {
    assert.match(sql, new RegExp(`create or replace function public\\.${name}`));
    assert.match(sql, new RegExp(`revoke execute on function public\\.${name}[^;]+from public, anon, authenticated`));
    assert.match(sql, new RegExp(`grant execute on function public\\.${name}[^;]+to service_role`));
  }
  assert.match(sql, /select \* into v_job from public\.background_jobs.*for update/);
  assert.match(sql, /v_job\.status = 'succeeded'/);
  assert.match(sql, /array\(select unnest\(v_job\.cleanup_paths\) order by 1\)/);
  assert.match(sql, /insert into public\.estimates/);
  assert.match(sql, /insert into public\.documents/);
  assert.match(sql, /upload_cleanup_status = 'complete'/);
  assert.match(sql, /e\.updated_at is distinct from p_expected_updated_at/);
  assert.match(sql, /e\.locked_at is not null/);
});

test('paid runner commits once through RPC and a generic catch cannot overwrite success', async () => {
  const runner = await source('lib/estimator-runner.ts');
  assert.match(runner, /jobId: string/);
  assert.match(runner, /\.rpc\('commit_estimate_create_job'/);
  assert.match(runner, /\.rpc\('commit_estimate_reanalysis_job'/);
  assert.match(runner, /p_estimate:\s*\{\s*name: existing\.name,/);
  assert.doesNotMatch(runner, /\.from\('estimates'\)\s*\.insert/);
  assert.doesNotMatch(runner, /\.from\('documents'\)\.insert/);
  const jobs = await source('lib/jobs.ts');
  assert.match(jobs, /\.eq\('status', 'running'\)[\s\S]*?\.select\('id'\)/);
  assert.match(jobs, /if \(failed\)[\s\S]*cleanupAcceptedUploads/);
  assert.doesNotMatch(jobs, /onFailure\?:/);
});

test('subscription import has workspace-scoped idempotency and checks replay before mutable preconditions', async () => {
  const sql = compactSql(await source(MIGRATION));
  assert.match(sql, /subscription_import_key uuid/);
  assert.match(sql, /subscription_import_hash text/);
  assert.match(sql, /unique.*\(workspace_id, subscription_import_key\).*where subscription_import_key is not null/);
  assert.match(sql, /p_idempotency_key uuid/);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /md5\(/);
  const existing = sql.indexOf('where e.workspace_id = p_workspace_id and e.subscription_import_key = p_idempotency_key');
  const sourceGate = sql.lastIndexOf("takeoff_source is distinct from 'subscription'");
  assert.ok(existing >= 0 && sourceGate > existing, 'idempotency replay must precede mutable source checks');
  assert.match(sql, /'reused', true/);
  assert.match(sql, /idempotency key was already used with different input/);
});

test('subscription route and UI preserve one immutable retry payload until definitive completion', async () => {
  const route = await source('app/api/estimates/import/route.ts');
  assert.match(route, /idempotency_key/);
  assert.match(route, /UUID/i);
  assert.match(route, /p_idempotency_key: idempotencyKey/);
  assert.match(route, /reused \? 200 : 201/);
  assert.match(route, /DEFINITIVE_IMPORT_ERROR_CODES/);
  assert.match(route, /definitive \? 400 : 500/);
  const ui = await source('app/(app)/estimates/new/page.tsx');
  assert.match(ui, /crypto\.randomUUID\(\)/);
  assert.match(ui, /subscriptionImportRef/);
  assert.match(ui, /idempotency_key/);
  assert.match(ui, /response\.status\s*>=\s*500/);
  assert.match(ui, /definitive/);
});

test('paid create and reanalysis use client identities and never discard an ambiguous acceptance', async () => {
  for (const routePath of ['app/api/estimates/route.ts', 'app/api/estimates/[id]/reanalyze/route.ts']) {
    const route = await source(routePath);
    assert.match(route, /request_key/);
    assert.match(route, /valid.*request.*key|REQUEST_KEY/i);
    assert.match(route, /estimate_(create|reanalyze)_request:\$\{requestKey\}/);
    assert.match(route, /dedupeKey,/);
    assert.match(route, /requireSameInput: true/);
    assert.ok(route.indexOf('const accepted = await resolveAcceptedJob') < route.lastIndexOf("select('takeoff_source"));
  }
  for (const uiPath of ['app/(app)/estimates/new/page.tsx', 'app/(app)/estimates/[id]/EstimateUploadButton.tsx']) {
    const ui = await source(uiPath);
    assert.match(ui, /saveRetryRequest\(sessionStorage/);
    assert.match(ui, /loadRetryRequest\(sessionStorage/);
    assert.match(ui, /request_key/);
    assert.match(ui, /shouldAbandonRequest/);
  }
  const newEstimate = await source('app/(app)/estimates/new/page.tsx');
  assert.doesNotMatch(newEstimate, /catch \(err: unknown\) \{\s*await discardUploads\(storagePaths\)/);
  const editor = await source('app/(app)/estimates/[id]/EstimateEditor.tsx');
  assert.match(editor, /request_key/);
  assert.match(editor, /saveRetryRequest\(sessionStorage/);
  assert.match(editor, /loadRetryRequest\(sessionStorage/);
});

test('paid reanalysis is exclusive per estimate even across different request keys', async () => {
  const route = await source('app/api/estimates/[id]/reanalyze/route.ts');
  assert.match(route, /exclusiveResource: true/);

  const jobs = await source('lib/jobs.ts');
  assert.match(jobs, /findActiveResourceJob/);
  assert.match(jobs, /args\.exclusiveResource/);
  assert.match(jobs, /concurrent\.dedupe_key !== dedupeKey/);

  for (const rel of [MIGRATION, 'supabase/setup/01_full_setup.sql']) {
    const sql = compactSql(await source(rel));
    assert.match(sql, /background_jobs_one_active_reanalysis_per_resource_idx/);
    assert.match(sql, /on public\.background_jobs\(workspace_id, resource_id\)/);
    assert.match(sql, /where kind = 'estimate_reanalyze' and resource_id is not null and status in \('queued', 'running'\)/);
  }
});

test('subscription retry survives reload and is scoped to its selected project', async () => {
  const ui = await source('app/(app)/estimates/new/page.tsx');
  assert.match(ui, /subscription:[^`]*\$\{bidIdInput \|\| 'unfiled'\}/);
  assert.match(ui, /saveRetryRequest\(sessionStorage/);
  assert.match(ui, /loadRetryRequest\(sessionStorage/);
  assert.match(ui, /clearRetryRequest\(sessionStorage/);
  assert.match(ui, /resetSubscriptionImport/);
});

test('malformed successful responses preserve durable replay identity', async () => {
  const ui = await source('app/(app)/estimates/new/page.tsx');
  const validate = ui.indexOf('isValidRequestId(data.estimate_id)');
  const clear = ui.indexOf('clearRetryRequest(sessionStorage, subscriptionScope)', validate);
  assert.ok(validate >= 0 && clear > validate, 'estimate id must be validated before clearing import retry state');

  const durable = await source('lib/durable-request.mjs');
  assert.match(durable, /status >= 400 && status < 500/);
  assert.doesNotMatch(durable, /status >= 200 && status < 500/);
});

test('paid commit SQL validates complete payloads fail-closed in migration and setup', async () => {
  for (const rel of [MIGRATION, 'supabase/setup/01_full_setup.sql']) {
    const sql = compactSql(await source(rel));
    assert.match(sql, /create or replace function public\.validate_paid_estimate_commit/);
    assert.match(sql, /jsonb_typeof\(p_result\) is distinct from 'object'/);
    assert.match(sql, /jsonb_typeof\(p_estimate->'line_items'\) is distinct from 'array'/);
    assert.match(sql, /jsonb_typeof\(p_estimate->'total_amount'\) is distinct from 'number'/);
    assert.match(sql, /count\(distinct trade\).*<> cardinality\(p_trades\)/);
    assert.match(sql, /not \(trade = any\(v_valid_trades\)\)/);
    assert.match(sql, /round\(\(\(li->>'qty'\)::numeric \* \(li->>'unit_price'\)::numeric\), 2\)/);
    assert.match(sql, /estimate total does not match normalized line-item math/);
    assert.match(sql, /jsonb_typeof\(p_takeoff->'assumptions'\) is distinct from 'array'/);
    assert.match(sql, /a->>'kind' is null or a->>'kind' not in \('allowance',\s*'total_corrected'\)/);
    assert.match(sql, /count\(distinct d->>'storage_path'\).*<> jsonb_array_length\(p_documents\)/);
    assert.match(sql, /metadata->>'size'/);
    assert.match(sql, /perform public\.validate_paid_estimate_commit/);
    assert.match(sql, /ai_summary = coalesce\(nullif\(p_estimate->>'ai_summary', ''\), v_estimate\.ai_summary\)/);
  }
});

test('legacy cleanup backfill filters safely before arming and constraints are added afterward', async () => {
  const sql = compactSql(await source(MIGRATION));
  const backfill = sql.indexOf('update public.background_jobs j set cleanup_paths');
  const boundedConstraint = sql.indexOf('add constraint background_jobs_cleanup_paths_bounded_check');
  assert.ok(backfill >= 0 && boundedConstraint > backfill, 'backfill must precede the bounded constraint');
  assert.match(sql, /jsonb_array_elements\(.*storage_paths.*\).*jsonb_typeof\(value\) = 'string'/);
  assert.match(sql, /limit 500/);
  assert.match(sql, /cardinality\(v_cleanup_paths\) > 0 then 'armed'/);
});

test('all multi-document inserts acquire registration locks in sorted path order', async () => {
  for (const rel of [MIGRATION, 'supabase/setup/01_full_setup.sql']) {
    const sql = compactSql(await source(rel));
    const sortedInsert = /from jsonb_array_elements\(p_documents\) d order by d->>'storage_path'/g;
    assert.ok((sql.match(sortedInsert) ?? []).length >= 3, `${rel}: create, reanalysis and import inserts sorted`);
    assert.match(sql, /count\(distinct d->>'storage_path'\).*<> jsonb_array_length\(p_documents\)/);
  }
  const importMigration = compactSql(await source('supabase/migrations/20260921120000_subscription_takeoff_import.sql'));
  assert.match(importMigration, /from jsonb_array_elements\(p_documents\) d order by d->>'storage_path'/);
});

test('fresh setup mirrors durable jobs, commit RPCs, and idempotent import signature', async () => {
  const setup = compactSql(await source('supabase/setup/01_full_setup.sql'));
  assert.match(setup, /create table if not exists public\.background_jobs/);
  assert.match(setup, /cleanup_paths text\[\]/);
  assert.match(setup, /create or replace function public\.commit_estimate_create_job/);
  assert.match(setup, /create or replace function public\.commit_estimate_reanalysis_job/);
  assert.match(setup, /p_idempotency_key uuid/);
  assert.match(setup, /subscription_import_key uuid/);
});
