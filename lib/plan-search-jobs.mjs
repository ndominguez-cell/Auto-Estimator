import { DEFAULT_STALE_AFTER_MS, isBackgroundJobActive } from './background-jobs.mjs';

export const PLAN_SEARCH_ACTIVE_STATUSES = Object.freeze(['queued', 'running']);
export const PLAN_SEARCH_STALE_AFTER_MS = DEFAULT_STALE_AFTER_MS;

/**
 * A queued/running job is reusable only while its last update is recent.
 * Stale jobs fail visibly and may be replaced, preventing an abandoned
 * serverless invocation from blocking the bid forever.
 */
export function isPlanSearchJobActive(job, options = {}) {
  return isBackgroundJobActive(job && { ...job, kind: 'plan_search' }, options);
}

export function isPlanSearchJobStale(job, options) {
  return !!job
    && PLAN_SEARCH_ACTIVE_STATUSES.includes(job.status)
    && !isPlanSearchJobActive(job, options);
}

export function planSearchJobReceipt(job, { nowMs = Date.now() } = {}) {
  const stale = isPlanSearchJobStale(job, { nowMs });
  return {
    id: job.id,
    bid_id: job.bid_id,
    status: stale ? 'failed' : job.status,
    result: job.result ?? null,
    usage: job.usage ?? null,
    error_message: stale
      ? 'The background search stopped before completion. Start a new search to retry.'
      : job.error_message ?? null,
    created_at: job.created_at,
    started_at: job.started_at ?? null,
    finished_at: job.finished_at ?? null,
  };
}
