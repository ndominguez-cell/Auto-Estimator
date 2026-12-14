// Cloudflare Worker entry. HTTP traffic goes to the OpenNext build of the
// Next.js app; cron triggers and queue messages are turned into in-process
// requests to the app's own API routes, so all job logic stays in app/ and lib/.
//
// Excluded from tsconfig: .open-next/worker.js only exists after
// `opennextjs-cloudflare build`, and wrangler bundles this file itself.
import { default as handler } from './.open-next/worker.js';
import { CRON_ROUTES } from './lib/worker-crons.mjs';

interface Env {
  CRON_SECRET?: string;
  [binding: string]: unknown;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface QueueMessage {
  body: unknown;
  ack(): void;
  retry(): void;
}

// Schedules live in lib/worker-crons.mjs. Lookup is exact: controller.cron is
// the expression from wrangler.jsonc, and a miss does not run any route.

// Never leaves the Worker: handler.fetch is called directly, not over the network.
const INTERNAL_ORIGIN = 'https://auto-estimator.internal';

function internalRequest(env: Env, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${env.CRON_SECRET ?? ''}`);
  return new Request(`${INTERNAL_ORIGIN}${path}`, { ...init, headers });
}

const worker = {
  fetch: handler.fetch,

  async scheduled(controller: { cron: string }, env: Env, ctx: ExecutionContext) {
    const path = CRON_ROUTES[controller.cron];
    if (!path) {
      // Triggers live on the Worker, not in the version bundle. A versions
      // upload, or a cron left in the dashboard, keeps invoking a schedule
      // this build no longer routes. Delete it under Workers → Settings →
      // Triggers, or run `wrangler triggers deploy` so the published list
      // matches wrangler.jsonc.
      console.error(`[cron] no route for schedule ${controller.cron}. This trigger is still attached to the Worker and is not in wrangler.jsonc. Delete it in the Cloudflare dashboard (Workers → Settings → Triggers) or run wrangler triggers deploy.`);
      return;
    }
    const res: Response = await handler.fetch(internalRequest(env, path), env, ctx);
    if (!res.ok) throw new Error(`[cron] ${path} returned ${res.status}: ${await res.text()}`);
  },

  async queue(batch: { messages: readonly QueueMessage[] }, env: Env, ctx: ExecutionContext) {
    for (const message of batch.messages) {
      try {
        const res: Response = await handler.fetch(
          internalRequest(env, '/api/jobs/run', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(message.body),
          }),
          env,
          ctx,
        );
        // The runner records its own failures on the job row, so any answer
        // from the app is final; only a 5xx (the task threw) is redelivered.
        // Redelivery is safe: runners claim only a still-queued row.
        if (res.status >= 500) message.retry();
        else message.ack();
      } catch (error) {
        console.error('[queue] task dispatch failed:', error);
        message.retry();
      }
    }
  },
};

export default worker;
