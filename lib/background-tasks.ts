import {
  runEstimateCreate,
  runEstimateReanalyze,
  type EstimateCreateInput,
  type EstimateReanalyzeInput,
} from '@/lib/estimator-runner';
import { runGmailDetectBids } from '@/lib/gmail-detect';
import { runBackgroundJob } from '@/lib/jobs';
import { runPlanSearchJob, type PlanSearchJobInput } from '@/lib/plan-search-runner';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * Work that outlives the request that accepted it. Each task is plain JSON so it
 * can travel through a Cloudflare Queue; the job row it names is already
 * persisted, and every runner claims only a `queued` row, so a redelivered task
 * is a no-op.
 */
export type BackgroundTask =
  | { kind: 'plan_search'; input: PlanSearchJobInput }
  | { kind: 'estimate_create'; input: EstimateCreateInput }
  | { kind: 'estimate_reanalyze'; input: EstimateReanalyzeInput }
  | { kind: 'gmail_detect_bids'; input: { jobId: string; workspaceId: string; userId: string; rateLimitChargeId?: string | null } };

export const BACKGROUND_TASK_KINDS: ReadonlyArray<BackgroundTask['kind']> = [
  'plan_search',
  'estimate_create',
  'estimate_reanalyze',
  'gmail_detect_bids',
];

export function isBackgroundTask(value: unknown): value is BackgroundTask {
  if (!value || typeof value !== 'object') return false;
  const { kind, input } = value as { kind?: unknown; input?: unknown };
  return (
    typeof kind === 'string' &&
    (BACKGROUND_TASK_KINDS as readonly string[]).includes(kind) &&
    !!input &&
    typeof input === 'object' &&
    typeof (input as { jobId?: unknown }).jobId === 'string' &&
    typeof (input as { workspaceId?: unknown }).workspaceId === 'string'
  );
}

export async function runBackgroundTask(task: BackgroundTask): Promise<void> {
  switch (task.kind) {
    case 'plan_search':
      return runPlanSearchJob(task.input);
    case 'estimate_create':
      return runBackgroundJob(task.input.jobId, task.input.workspaceId, () =>
        runEstimateCreate(createServiceClient(), task.input),
      );
    case 'estimate_reanalyze':
      return runBackgroundJob(task.input.jobId, task.input.workspaceId, () =>
        runEstimateReanalyze(createServiceClient(), task.input),
      );
    case 'gmail_detect_bids': {
      const { jobId, workspaceId, userId, rateLimitChargeId } = task.input;
      return runBackgroundJob(jobId, workspaceId, () =>
        runGmailDetectBids(createServiceClient(), { workspaceId, userId, rateLimitChargeId, jobId }),
      );
    }
  }
}
