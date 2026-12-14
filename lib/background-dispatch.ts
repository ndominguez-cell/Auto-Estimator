import { getCloudflareContext } from '@opennextjs/cloudflare';
import { after } from 'next/server';

import { cleanupAcceptedUploads } from '@/lib/accepted-upload-cleanup';
import { runBackgroundTask, type BackgroundTask } from '@/lib/background-tasks';
import { createServiceClient } from '@/lib/supabase/server';

interface TaskQueue {
  send(task: BackgroundTask): Promise<unknown>;
}

const UNQUEUED_MESSAGE = 'This job could not be started. Please try again.';

function backgroundQueue(): TaskQueue | undefined {
  try {
    return (getCloudflareContext().env as { BACKGROUND_JOBS?: TaskQueue }).BACKGROUND_JOBS;
  } catch {
    return undefined; // not running on Cloudflare (next dev, tests)
  }
}

/**
 * Fails a job whose task never reached the queue, so the next attempt starts a
 * fresh job instead of reusing one nothing will ever run. Only a still-queued
 * row is touched; a failed row with armed upload cleanup is also swept by
 * /api/jobs/recover.
 */
async function failUnqueuedTask(task: BackgroundTask): Promise<void> {
  const service = createServiceClient();
  const { jobId, workspaceId } = task.input;
  const now = new Date().toISOString();
  const table = task.kind === 'plan_search' ? 'plan_search_jobs' : 'background_jobs';
  const { data: failed } = await service
    .from(table)
    .update({ status: 'failed', error_message: UNQUEUED_MESSAGE, finished_at: now, updated_at: now })
    .eq('id', jobId)
    .eq('workspace_id', workspaceId)
    .eq('status', 'queued')
    .select('id')
    .maybeSingle();
  if (failed && table === 'background_jobs') {
    await cleanupAcceptedUploads(service, jobId).catch((error) =>
      console.error(`[background] upload cleanup for unqueued job ${jobId} failed:`, error),
    );
  }
}

/**
 * Hands a task off so the request can return 202 right away.
 *
 * On Cloudflare the task goes to the BACKGROUND_JOBS queue: a Worker's
 * waitUntil is cut off 30s after the response, while a queue consumer gets up
 * to 15 minutes — takeoffs and Gmail scans need minutes. If the send fails the
 * job is marked failed rather than run after the response, where it would be
 * killed mid-run and left `running`. Anywhere else (local dev) it runs after the
 * response in-process.
 */
export async function dispatchBackgroundTask(task: BackgroundTask): Promise<void> {
  const queue = backgroundQueue();
  if (!queue) {
    after(() => runBackgroundTask(task));
    return;
  }
  try {
    await queue.send(task);
  } catch (error) {
    console.error(`[background] queue send failed for ${task.kind} job ${task.input.jobId}:`, error);
    await failUnqueuedTask(task);
  }
}
