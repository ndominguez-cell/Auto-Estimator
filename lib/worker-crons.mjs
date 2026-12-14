// Cloudflare cron triggers for Worker `auto-estimator`.
//
// This file is the schedule to edit. `wrangler.jsonc` `triggers.crons` must
// list the same expressions: Cloudflare invokes that list, and worker.ts
// routes `controller.cron` through CRON_ROUTES. A string that exists in only
// one of those places never runs — the Worker logs
// `[cron] no route for schedule ...`. tests/architecture-durability.test.mjs
// fails when the lists drift.
//
// Job recovery is hourly, at minute 0. To run it once a day, change only
// JOB_RECOVERY_CRON (for example to "0 6 * * *") and put that same expression
// in wrangler.jsonc.

/** Top of every hour. Expires stale background jobs and retries bounded cleanup. */
export const JOB_RECOVERY_CRON = '0 * * * *';

/** 06:00 UTC on the 8th of each month. Material index refresh. */
export const INDICES_REFRESH_CRON = '0 6 8 * *';

/** 12:00 UTC daily. Discovered-projects vacuum. */
export const VACUUM_CRON = '0 12 * * *';

/** Cron expression → in-process API route. Keys must match triggers.crons. */
export const CRON_ROUTES = {
  [JOB_RECOVERY_CRON]: '/api/jobs/recover',
  [INDICES_REFRESH_CRON]: '/api/indices/refresh',
  [VACUUM_CRON]: '/api/vacuum/run',
};
