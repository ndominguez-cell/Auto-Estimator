import { NextResponse } from 'next/server';

import {
  backgroundJobReceipt,
  isBackgroundJobActive,
  isBackgroundJobStale,
  sameJobInput,
} from '@/lib/background-jobs.mjs';
import { chargeRateLimit, type RateRule } from '@/lib/ratelimit';
import { createServiceClient } from '@/lib/supabase/server';
import { cleanupAcceptedUploads } from '@/lib/accepted-upload-cleanup';

export type ServiceClient = ReturnType<typeof createServiceClient>;

export type BackgroundJobKind = 'estimate_create' | 'estimate_reanalyze' | 'gmail_detect_bids';
export type BackgroundJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface BackgroundJobRow {
  id: string;
  workspace_id: string;
  kind: BackgroundJobKind;
  resource_id: string | null;
  dedupe_key: string | null;
  label: string | null;
  status: BackgroundJobStatus;
  input: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  cleanup_paths: string[];
  upload_cleanup_status: 'not_required' | 'armed' | 'complete';
  upload_cleanup_attempted_at: string | null;
  upload_cleanup_error: string | null;
}

export const BACKGROUND_JOB_FIELDS = [
  'id',
  'workspace_id',
  'kind',
  'resource_id',
  'dedupe_key',
  'label',
  'status',
  'input',
  'result',
  'error_message',
  'created_at',
  'updated_at',
  'started_at',
  'finished_at',
  'cleanup_paths',
  'upload_cleanup_status',
  'upload_cleanup_attempted_at',
  'upload_cleanup_error',
].join(',');

/**
 * A failure the user should read verbatim (bad input, unreadable plans…) as
 * opposed to an unexpected crash. Both end up on the job row; this exists so a
 * runner can carry the same message the old synchronous route returned.
 */
export class JobFailure extends Error {}

export async function findActiveJob(
  service: ServiceClient,
  workspaceId: string,
  dedupeKey: string,
): Promise<BackgroundJobRow | null> {
  const { data } = await service
    .from('background_jobs')
    .select(BACKGROUND_JOB_FIELDS)
    .eq('workspace_id', workspaceId)
    .eq('dedupe_key', dedupeKey)
    .in('status', ['queued', 'running'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as unknown as BackgroundJobRow) ?? null;
}

export async function findActiveResourceJob(
  service: ServiceClient,
  workspaceId: string,
  kind: BackgroundJobKind,
  resourceId: string,
): Promise<BackgroundJobRow | null> {
  const { data } = await service
    .from('background_jobs')
    .select(BACKGROUND_JOB_FIELDS)
    .eq('workspace_id', workspaceId)
    .eq('kind', kind)
    .eq('resource_id', resourceId)
    .in('status', ['queued', 'running'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as unknown as BackgroundJobRow) ?? null;
}

export async function findJobByDedupeKey(
  service: ServiceClient,
  workspaceId: string,
  dedupeKey: string,
): Promise<BackgroundJobRow | null> {
  const { data } = await service
    .from('background_jobs')
    .select(BACKGROUND_JOB_FIELDS)
    .eq('workspace_id', workspaceId)
    .eq('dedupe_key', dedupeKey)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as unknown as BackgroundJobRow) ?? null;
}

export async function resolveAcceptedJob(
  service: ServiceClient,
  workspaceId: string,
  dedupeKey: string,
  idempotencyInput: Record<string, unknown>,
): Promise<NextResponse | null> {
  const existing = await findJobByDedupeKey(service, workspaceId, dedupeKey);
  if (!existing) return null;
  const acceptedInput = (existing.input?.request_payload as Record<string, unknown> | undefined) ?? null;
  if (!sameJobInput(acceptedInput, idempotencyInput)) {
    return NextResponse.json({ error: 'This request key was already used with different input.' }, { status: 409 });
  }
  return NextResponse.json({ job: backgroundJobReceipt(existing), reused: true }, { status: 200 });
}

export async function findJobById(
  service: ServiceClient,
  workspaceId: string,
  jobId: string,
): Promise<BackgroundJobRow | null> {
  const { data } = await service
    .from('background_jobs')
    .select(BACKGROUND_JOB_FIELDS)
    .eq('id', jobId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  return (data as unknown as BackgroundJobRow) ?? null;
}

async function expireJob(service: ServiceClient, job: BackgroundJobRow, message: string) {
  const finishedAt = new Date().toISOString();
  const { data, error } = await service
    .from('background_jobs')
    .update({
      status: 'failed',
      error_message: message,
      finished_at: finishedAt,
      updated_at: finishedAt,
    })
    .eq('id', job.id)
    .eq('workspace_id', job.workspace_id)
    .eq('status', job.status)
    .eq('updated_at', job.updated_at)
    .select('id')
    .maybeSingle();
  if (error) throw new Error(`Background job expiration failed: ${error.message}`);
  return !!data;
}

interface BeginJobArgs {
  service: ServiceClient;
  workspaceId: string;
  userId: string;
  kind: BackgroundJobKind;
  label: string;
  /** Null disables deduplication — concurrent runs of this kind are allowed. */
  dedupeKey: string | null;
  resourceId?: string | null;
  input?: Record<string, unknown> | null;
  cleanupPaths?: string[];
  rateLimit?: { route: string; rules: RateRule[] };
  /**
   * Reuse a live job only when it is doing the same work. Set this wherever
   * adopting a job with different input would silently drop the new request —
   * e.g. uploading plans while a scope re-run is already going.
   */
  requireSameInput?: boolean;
  /** Compare this immutable client payload rather than server-derived input. */
  idempotencyInput?: Record<string, unknown> | null;
  /** Resolve accepted terminal jobs instead of ever launching this key again. */
  reuseTerminal?: boolean;
  /** 409 message when a live job exists but its input differs. */
  conflictMessage?: string;
  /** Enforce one live job of this kind per resource, independent of request key. */
  exclusiveResource?: boolean;
}

type BeginJobOutcome =
  | { response: NextResponse; job: null }
  | { response: null; job: BackgroundJobRow; rateLimitChargeId: string | null };

/**
 * Create one durable job, or hand back the live one for the same dedupe key.
 *
 * Ordering matters: reuse is decided before the rate limiter runs, so a user
 * who returns to a page mid-run reconnects instead of burning a request; and
 * the row exists before the limiter so a 429 is recorded as a visible failure
 * rather than a silent no-op.
 */
export async function beginBackgroundJob(args: BeginJobArgs): Promise<BeginJobOutcome> {
  const { service, workspaceId, userId, kind, label, dedupeKey } = args;
  const cleanupPaths = Array.from(new Set(args.cleanupPaths ?? [])).sort();
  if (cleanupPaths.length > 500 || cleanupPaths.some(path => !path || path.length > 500)) {
    return { response: NextResponse.json({ error: 'Invalid cleanup path set' }, { status: 400 }), job: null };
  }

  if (dedupeKey) {
    const existing = args.reuseTerminal
      ? await findJobByDedupeKey(service, workspaceId, dedupeKey)
      : await findActiveJob(service, workspaceId, dedupeKey);
    if (existing && (args.reuseTerminal || isBackgroundJobActive(existing))) {
      // Adopting a job that is doing DIFFERENT work would report success for a
      // request that never ran. Say so instead of silently dropping it.
      const existingComparison = args.idempotencyInput
        ? (existing.input?.request_payload as Record<string, unknown> | null | undefined) ?? null
        : existing.input;
      if (args.requireSameInput && !sameJobInput(existingComparison, args.idempotencyInput ?? args.input ?? null)) {
        return {
          response: NextResponse.json(
            {
              error:
                args.conflictMessage ??
                'A different run is already in progress for this item. Wait for it to finish, then try again.',
            },
            { status: 409 },
          ),
          job: null,
        };
      }
      return {
        response: NextResponse.json(
          { job: backgroundJobReceipt(existing), reused: true },
          { status: 202 },
        ),
        job: null,
      };
    }
    if (!args.reuseTerminal && existing && isBackgroundJobStale(existing)) {
      if (!await expireJob(service, existing, 'Background execution expired before completion.')) {
        // The snapshot changed (for example, a queue consumer claimed it).
        // Fail closed instead of starting another paid run from stale evidence.
        return { response: NextResponse.json({ error: 'Task state changed. Refresh before trying again.' }, { status: 409 }), job: null };
      }
    }
  }

  if (args.exclusiveResource && args.resourceId) {
    const activeResourceJob = await findActiveResourceJob(service, workspaceId, kind, args.resourceId);
    if (activeResourceJob && isBackgroundJobStale(activeResourceJob)) {
      if (!await expireJob(service, activeResourceJob, 'Background execution expired before completion.')) {
        // The snapshot changed (for example, a queue consumer claimed it).
        // Fail closed instead of starting another paid run from stale evidence.
        return { response: NextResponse.json({ error: 'Task state changed. Refresh before trying again.' }, { status: 409 }), job: null };
      }
    } else if (activeResourceJob && activeResourceJob.dedupe_key !== dedupeKey) {
      return {
        response: NextResponse.json(
          {
            error:
              args.conflictMessage ??
              'A different run is already in progress for this item. Wait for it to finish, then try again.',
          },
          { status: 409 },
        ),
        job: null,
      };
    }
  }

  const { data, error } = await service
    .from('background_jobs')
    .insert({
      workspace_id: workspaceId,
      kind,
      resource_id: args.resourceId ?? null,
      dedupe_key: dedupeKey,
      label,
      requested_by: userId,
      status: 'queued',
      input: args.input ?? null,
      cleanup_paths: cleanupPaths,
      upload_cleanup_status: cleanupPaths.length ? 'armed' : 'not_required',
    })
    .select(BACKGROUND_JOB_FIELDS)
    .single();

  // A concurrent tab may win the partial unique index. Return that job rather
  // than launching a second paid model run.
  if (error?.code === '23505' && dedupeKey) {
    let concurrent = args.reuseTerminal
      ? await findJobByDedupeKey(service, workspaceId, dedupeKey)
      : await findActiveJob(service, workspaceId, dedupeKey);
    if (!concurrent && args.exclusiveResource && args.resourceId) {
      concurrent = await findActiveResourceJob(service, workspaceId, kind, args.resourceId);
    }
    if (concurrent) {
      if (args.exclusiveResource && concurrent.dedupe_key !== dedupeKey) {
        return {
          response: NextResponse.json(
            {
              error:
                args.conflictMessage ??
                'A different run is already in progress for this item. Wait for it to finish, then try again.',
            },
            { status: 409 },
          ),
          job: null,
        };
      }
      const concurrentComparison = args.idempotencyInput
        ? (concurrent.input?.request_payload as Record<string, unknown> | null | undefined) ?? null
        : concurrent.input;
      if (args.requireSameInput && !sameJobInput(concurrentComparison, args.idempotencyInput ?? args.input ?? null)) {
        return {
          response: NextResponse.json(
            {
              error:
                args.conflictMessage ??
                'A different run is already in progress for this item. Wait for it to finish, then try again.',
            },
            { status: 409 },
          ),
          job: null,
        };
      }
      return {
        response: NextResponse.json(
          { job: backgroundJobReceipt(concurrent), reused: true },
          { status: 202 },
        ),
        job: null,
      };
    }
  }

  const job = (data as unknown as BackgroundJobRow) ?? null;
  if (error || !job) {
    return {
      response: NextResponse.json(
        { error: error?.message ?? 'Could not queue this task' },
        { status: 500 },
      ),
      job: null,
    };
  }

  let rateLimitChargeId: string | null = null;
  if (args.rateLimit) {
    const charged = await chargeRateLimit(service, {
      userId,
      workspaceId,
      route: args.rateLimit.route,
      rules: args.rateLimit.rules,
    });
    if (charged.response) {
      const expired = await expireJobSafely(service, job, 'Rate limit prevented this task from starting.');
      if (expired === true) return { response: charged.response, job: null };
      // Either the expiration write raced with another actor (false) or it
      // failed outright (null). The row is no longer verifiably ours to
      // reject: a consumer may have claimed it and be doing paid work.
      // Re-read the exact job instead of answering 429 over live execution.
      if (expired === false) {
        const current = await findJobById(service, workspaceId, job.id);
        if (current) {
          const status = isBackgroundJobActive(current) ? 202 : 200;
          return {
            response: NextResponse.json(
              { job: backgroundJobReceipt(current), reused: true },
              { status },
            ),
            job: null,
          };
        }
      }
      // Expiration failed, or the row vanished: the task's real state cannot
      // be reported, so say that instead of falsely rejecting a live run.
      return {
        response: NextResponse.json(
          { error: 'Could not confirm this task after the request was rate limited. Check the task list before trying again.' },
          { status: 500 },
        ),
        job: null,
      };
    }
    rateLimitChargeId = charged.chargeId;
  }

  return { response: null, job, rateLimitChargeId };
}

/**
 * expireJob without letting a database error escape the refusal path: true =
 * expired, false = snapshot changed under us, null = the write itself failed.
 */
async function expireJobSafely(service: ServiceClient, job: BackgroundJobRow, message: string): Promise<boolean | null> {
  try {
    return await expireJob(service, job, message);
  } catch {
    return null;
  }
}

/**
 * Claim + run + record. Queue redelivery can invoke this more than once, but
 * only a queued row may be claimed. Never reclaim running work: after a crash
 * it may already have incurred a paid charge; recovery fails it instead.
 */
export async function runBackgroundJob(
  jobId: string,
  workspaceId: string,
  work: () => Promise<Record<string, unknown>>,
): Promise<void> {
  const service = createServiceClient();
  const startedAt = new Date().toISOString();

  const { data: claimed, error: claimError } = await service
    .from('background_jobs')
    .update({ status: 'running', started_at: startedAt, updated_at: startedAt })
    .eq('id', jobId)
    .eq('workspace_id', workspaceId)
    .eq('status', 'queued')
    .select('id')
    .maybeSingle();

  // A database failure is not a lost claim. Reject before the work catch so
  // the queue retries delivery without treating paid execution as retryable.
  if (claimError) throw new Error(`Background job claim failed: ${claimError.message}`);
  if (!claimed) return;

  try {
    const result = await work();
    const finishedAt = new Date().toISOString();
    await service
      .from('background_jobs')
      .update({
        status: 'succeeded',
        result,
        error_message: null,
        finished_at: finishedAt,
        updated_at: finishedAt,
      })
      .eq('id', jobId)
      .eq('workspace_id', workspaceId)
      .eq('status', 'running');
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Task failed';
    console.error(`[background-job:${jobId}] failed:`, message, error);
    const finishedAt = new Date().toISOString();
    const { data: failed } = await service
      .from('background_jobs')
      .update({
        status: 'failed',
        error_message: message.slice(0, 2000),
        finished_at: finishedAt,
        updated_at: finishedAt,
      })
      .eq('id', jobId)
      .eq('workspace_id', workspaceId)
      .eq('status', 'running')
      .select('id')
      .maybeSingle();
    // Only the invocation that won the running -> failed transition owns the
    // fast cleanup attempt. A commit RPC may already have atomically succeeded.
    if (failed) {
      try {
        await cleanupAcceptedUploads(service, jobId);
      } catch (cleanupError) {
        console.error(`[background-job:${jobId}] upload cleanup failed:`, cleanupError);
      }
    }
  }
}
