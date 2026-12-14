/**
 * Pure helpers shared by the background-job API routes, the UI, and the tests.
 *
 * Kept as .mjs (like lib/plan-search-jobs.mjs) so `node --test` can import the
 * exact code the app runs instead of a hand-copied twin.
 */

export const BACKGROUND_JOB_KINDS = Object.freeze([
  'estimate_create',
  'estimate_reanalyze',
  'gmail_detect_bids',
]);

export const BACKGROUND_JOB_ACTIVE_STATUSES = Object.freeze(['queued', 'running']);

// Queue consumers can run for 15 minutes (HTTP route maxDuration is not the
// execution budget). Allow five minutes of headroom before declaring death.
export const DEFAULT_STALE_AFTER_MS = 20 * 60 * 1000;
// Backlog is not execution: tolerate one hour before offering manual recovery.
export const QUEUED_JOB_STALE_AFTER_MS = 60 * 60 * 1000;
export const BACKGROUND_JOB_STALE_AFTER_MS = Object.freeze({
  estimate_create: DEFAULT_STALE_AFTER_MS,
  estimate_reanalyze: DEFAULT_STALE_AFTER_MS,
  gmail_detect_bids: DEFAULT_STALE_AFTER_MS,
  plan_search: DEFAULT_STALE_AFTER_MS,
});

export function staleAfterMsForKind(kind) {
  return BACKGROUND_JOB_STALE_AFTER_MS[kind] ?? DEFAULT_STALE_AFTER_MS;
}

export function isBackgroundJobActive(job, { nowMs = Date.now(), staleAfterMs } = {}) {
  if (!job || !BACKGROUND_JOB_ACTIVE_STATUSES.includes(job.status)) return false;
  const touchedAt = new Date(job.updated_at ?? job.created_at).getTime();
  if (!Number.isFinite(touchedAt)) return false;
  return nowMs - touchedAt < (staleAfterMs ?? (job.status === 'queued'
    ? QUEUED_JOB_STALE_AFTER_MS
    : staleAfterMsForKind(job.kind)));
}

export function isBackgroundJobStale(job, options) {
  return !!job
    && BACKGROUND_JOB_ACTIVE_STATUSES.includes(job.status)
    && !isBackgroundJobActive(job, options);
}

/**
 * Stable serialization for comparing a new request against a live job's input.
 * Postgres jsonb does not preserve key order, so JSON.stringify on a row read
 * back from the database is not comparable to one built in memory.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sameJobInput(a, b) {
  return canonicalJson(a ?? null) === canonicalJson(b ?? null);
}

const KIND_LABELS = {
  estimate_create: 'AI takeoff',
  estimate_reanalyze: 'Re-analyzing estimate',
  gmail_detect_bids: 'Gmail bid scan',
  plan_search: 'Plan search',
};

export function backgroundJobKindLabel(kind) {
  return KIND_LABELS[kind] ?? 'Background task';
}

/**
 * Where the tray should send the user once a job is worth opening. Estimate
 * creation only learns its id from the result, so read the result first.
 */
export function backgroundJobHref(job) {
  if (!job) return null;
  const resultId = job.result && typeof job.result === 'object' ? job.result.estimate_id : null;
  switch (job.kind) {
    case 'estimate_create':
      return resultId ? `/estimates/${resultId}` : '/estimates';
    case 'estimate_reanalyze':
      return job.resource_id ? `/estimates/${job.resource_id}` : '/estimates';
    case 'gmail_detect_bids':
      return '/bids';
    case 'plan_search':
      return job.resource_id ? `/bids/${job.resource_id}` : '/bids';
    default:
      return null;
  }
}

/** One-line status text for the tray. */
export function backgroundJobSummary(job) {
  if (!job) return '';
  if (job.status === 'failed') return job.error_message || 'Failed';
  if (job.status === 'queued') return 'Queued…';
  if (job.status === 'running') return 'Running in the background…';

  const result = job.result && typeof job.result === 'object' ? job.result : {};
  switch (job.kind) {
    case 'estimate_create':
    case 'estimate_reanalyze': {
      const count = Number(result.line_item_count);
      return Number.isFinite(count) && count > 0
        ? `Ready · ${count} line item${count === 1 ? '' : 's'}`
        : 'Ready';
    }
    case 'gmail_detect_bids':
      return typeof result.message === 'string' && result.message
        ? result.message
        : 'Scan complete';
    case 'plan_search':
      return typeof result.result === 'string' ? result.result : 'Search complete';
    default:
      return 'Done';
  }
}

/**
 * The client-facing shape. Stale active rows are reported as failures so the
 * UI stops spinning on an invocation that will never report back.
 */
export function backgroundJobReceipt(job, { nowMs = Date.now() } = {}) {
  const stale = isBackgroundJobStale(job, { nowMs });
  const receipt = {
    id: job.id,
    kind: job.kind,
    resource_id: job.resource_id ?? null,
    label: job.label ?? backgroundJobKindLabel(job.kind),
    status: stale ? 'failed' : job.status,
    result: stale ? null : job.result ?? null,
    error_message: stale
      ? 'This task stopped before completion. Start it again to retry.'
      : job.error_message ?? null,
    created_at: job.created_at,
    started_at: job.started_at ?? null,
    finished_at: job.finished_at ?? null,
  };
  return { ...receipt, href: backgroundJobHref(receipt), summary: backgroundJobSummary(receipt) };
}

/**
 * plan_search_jobs predates this table and keeps its own route. Map its rows
 * into the same receipt shape so the tray shows every running task in one
 * place rather than hiding the one feature that already worked.
 */
export function planSearchJobAsBackgroundJob(row) {
  return {
    id: row.id,
    kind: 'plan_search',
    resource_id: row.bid_id ?? null,
    label: 'Plan search',
    status: row.status,
    result: row.result ?? null,
    error_message: row.error_message ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at ?? row.created_at,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
  };
}
