# Queue job lifecycle and recovery

Queue consumers have a **15-minute wall-clock execution limit**, not the older HTTP route `maxDuration = 300` budget. Background-job receipts, resource reuse, and SQL recovery therefore consider a running job stale only after **20 minutes since `updated_at`** (15 minutes plus five minutes of headroom). A claim refreshes `updated_at`; there is no execution heartbeat. The plan-search helper/tray shares these windows, but its separate table and recovery route are otherwise unchanged.

## Backlog policy

Queued jobs have a separate **60-minute inactivity threshold**. Queue delay does not consume the running execution window. This is an explicit product tradeoff: prolonged backlog may be offered for manual recovery rather than keeping the UI blocked indefinitely. It is an expiration-eligibility threshold, not a queue retention setting or a hard message deadline: a consumer can still claim a queued row before recovery actually expires it. A successful claim resets the running clock. The UI can show a stale receipt before the database sweep runs; refresh may show running if a late delivery won that race.

The hourly `0 * * * *` cron is unchanged. It expires up to 20 rows and cleans up up to 20 failed jobs per invocation; large recovery backlogs can take multiple sweeps. Do not lower the running threshold below the queue execution limit. Monitor queue age and recovery backlog before changing the queued threshold.

## Delivery retry is not paid execution retry

- A Supabase claim error rejects the runner (including plan search), allowing the internal route/queue error path to retry delivery. An empty successful claim means another delivery already claimed or finished the job and is a no-op.
- Only `queued -> running` claims may execute paid work. Duplicate deliveries do not reclaim running rows, even when old.
- A consumer that dies after claiming may leave a running row forever unless recovery expires it. Redelivery does **not** automatically repeat potentially billed work. Recovery records failure and cleans accepted uploads; it does not resume/requeue execution.
- Retrying failed work is an explicit user action/new request, potentially with another paid charge. Accepted request keys remain idempotent and return the original receipt.
- On-demand expiration compares both the observed status and `updated_at`. A changed snapshot yields a conflict instead of expiring a new claim or launching another run. SQL expiration locks selected rows with `FOR UPDATE SKIP LOCKED`; paid commits and cleanup retain their existing job-row locks/status fences.
- On the rate-limit refusal path the row exists before the limiter charges. If the queued row cannot be verifiably expired (a consumer claimed it, it already finished, or the write failed), the response reports the truth instead of a 429: a live job returns its reused receipt (202), a terminal job returns its reused receipt (200), and an unconfirmable state returns 500. A 429 is only returned when the expiration of our own queued snapshot succeeded.

## Migration and local verification

Apply `supabase/migrations/20261125120000_queue_job_lifecycle.sql` through the normal separately approved migration process before relying on the new running safety window. An old deployed SQL function still expires at 15 minutes. Fresh setup contains the same function. No cron or remote migration is performed by these changes.

`npm test` runs the JavaScript/TypeScript behavioral regressions. `tests/queue-delivery.test.mjs` executes the actual Worker consumer, internal API route, task router and runners with framework/network boundary fakes. It covers transient claim failures, duplicate/running deliveries, terminal work failures, and the generic runner's status fence after a lost atomic-commit response. It is not a deployed Cloudflare Queue test or proof of real PostgreSQL transaction behavior.

The optional SQL runtime test uses PGlite (PostgreSQL in WASM) installed **outside the repository**, with no remote database access:

```sh
npm install --prefix "$TMPDIR/queue-lifecycle-sql" --no-package-lock --no-audit --no-fund @electric-sql/pglite
PGLITE_MODULE="$TMPDIR/queue-lifecycle-sql/node_modules/@electric-sql/pglite/dist/index.js" npm test
```

Without `PGLITE_MODULE`, the SQL runtime test is explicitly skipped. It executes the actual expiration function against local rows at the 20/60-minute boundaries and checks fresh-setup parity. It does not simulate concurrent PostgreSQL sessions or the full Supabase schema/RLS environment.
