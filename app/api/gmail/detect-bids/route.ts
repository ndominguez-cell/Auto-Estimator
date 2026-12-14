import { NextResponse } from 'next/server';
import { AI_NOT_CONFIGURED, isAiConfigured } from '@/lib/ai/openrouter';

import { forbidNonWriter, requireUser } from '@/lib/auth';
import { backgroundJobReceipt } from '@/lib/background-jobs.mjs';
import { dispatchBackgroundTask } from '@/lib/background-dispatch';
import { beginBackgroundJob } from '@/lib/jobs';
import { RATE_PRESETS } from '@/lib/ratelimit';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 300;

/**
 * Queue a Gmail bid scan. The PROJECTS TO BID label is read first, on its own
 * cap, then up to 60 keyword matches. Each message gets an extraction call,
 * which outlives a page visit, so the response is a job receipt and the scan
 * keeps running while the user works elsewhere.
 */
export async function POST() {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  if (!isAiConfigured()) {
    return NextResponse.json({ error: AI_NOT_CONFIGURED }, { status: 500 });
  }

  const workspaceId = auth.workspaceId!;
  const userId = auth.user!.id;
  const service = createServiceClient();

  // One scan per user at a time: repeat scans of the SAME inbox race each other
  // to create the same bids. Keyed per user, not per workspace — the scan reads
  // whichever mailbox the caller connected, so two teammates scanning their own
  // inboxes is genuinely different work and must not be collapsed into one.
  const started = await beginBackgroundJob({
    service,
    workspaceId,
    userId,
    kind: 'gmail_detect_bids',
    label: 'Gmail bid scan',
    dedupeKey: `gmail_detect_bids:${userId}`,
    rateLimit: { route: 'gmail-detect', rules: RATE_PRESETS.gmailScan },
  });
  if (started.response) return started.response;

  const job = started.job;
  await dispatchBackgroundTask({
    kind: 'gmail_detect_bids',
    input: { jobId: job.id, workspaceId, userId, rateLimitChargeId: started.rateLimitChargeId },
  });

  return NextResponse.json({ job: backgroundJobReceipt(job), reused: false }, { status: 202 });
}
