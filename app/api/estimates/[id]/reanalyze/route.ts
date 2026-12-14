import { NextRequest, NextResponse } from 'next/server';

import { forbidNonWriter, requireUser } from '@/lib/auth';
import { backgroundJobReceipt } from '@/lib/background-jobs.mjs';
import { dispatchBackgroundTask } from '@/lib/background-dispatch';
import { LOCKED_MESSAGE } from '@/lib/estimator-runner';
import { beginBackgroundJob, resolveAcceptedJob } from '@/lib/jobs';
import { RATE_PRESETS } from '@/lib/ratelimit';
import { createServiceClient } from '@/lib/supabase/server';
import { normalizeTakeoffSource, resolveTakeoffModel } from '@/lib/ai-models';

import {
  assertEstimateStoragePaths,
  verifyEstimateStorageObjects,
} from '@/lib/estimate-upload-validation.mjs';

export const maxDuration = 300;

/**
 * Queue a re-analysis of an existing estimate. Like estimate creation, the
 * response is a job receipt — the takeoff continues after the user navigates.
 */
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const workspaceId = auth.workspaceId!;
  const estimateId = params.id;
  const body = await req.json().catch(() => ({}));
  const { storage_paths, file_names, trades, request_key } = body as {
    storage_paths?: unknown;
    file_names?: unknown;
    trades?: unknown;
    request_key?: unknown;
  };
  const REQUEST_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof request_key !== 'string' || !REQUEST_KEY.test(request_key)) {
    return NextResponse.json({ error: 'A valid request_key UUID is required' }, { status: 400 });
  }
  const requestKey = request_key;
  const requestPayload = { storage_paths, file_names, trades, estimate_id: estimateId };
  const service = createServiceClient();
  const dedupeKey = `estimate_reanalyze_request:${requestKey}`;
  const accepted = await resolveAcceptedJob(service, workspaceId, dedupeKey, requestPayload);
  if (accepted) return accepted;

  const storagePaths = Array.isArray(storage_paths)
    ? storage_paths.filter((p): p is string => typeof p === 'string')
    : [];
  const fileNames = Array.isArray(file_names)
    ? file_names.map((n) => (typeof n === 'string' ? n : ''))
    : [];

  const { data: workspace, error: workspaceError } = await service
    .from('workspaces')
    .select('takeoff_source, ai_models')
    .eq('id', workspaceId)
    .maybeSingle();
  if (workspaceError || !workspace) {
    return NextResponse.json({ error: 'Could not verify the takeoff source' }, { status: 500 });
  }
  const takeoffSource = normalizeTakeoffSource(workspace.takeoff_source);
  const model = resolveTakeoffModel(workspace.takeoff_source, workspace.ai_models);
  if (!model) {
    return NextResponse.json(
      { error: 'This workspace uses Subscription + Upload. Import estimate.app.json from the Claude Code takeoff, or upload a takeoff from ChatGPT, Grok, Claude, or a spreadsheet at /estimates/upload.' },
      { status: 409 },
    );
  }
  const { data: estimate } = await service
    .from('estimates')
    .select('id, name, locked_at, bid_id, updated_at')
    .eq('id', estimateId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (!estimate) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });

  // Refuse up front, matching PATCH. The runner re-checks at write time, since
  // the estimate can be locked while the takeoff is already running.
  if (estimate.locked_at) return NextResponse.json({ error: LOCKED_MESSAGE }, { status: 409 });

  if (storagePaths.length) {
    try {
      assertEstimateStoragePaths(workspaceId, estimate.bid_id, storagePaths);
      await verifyEstimateStorageObjects(service, storagePaths);
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Invalid storage path' },
        { status: 400 },
      );
    }
  }

  // One re-analysis per estimate at a time — a second run would race the first
  // one's merge of new line items into the same row. A repeat of the identical
  // request reconnects; a request carrying different plans or scope is refused
  // rather than adopted, or those uploads would never be analyzed while the UI
  // reported the other run's success.
  const started = await beginBackgroundJob({
    service,
    workspaceId,
    userId: auth.user!.id,
    kind: 'estimate_reanalyze',
    label: estimate.name ?? 'Estimate',
    dedupeKey,
    resourceId: estimateId,
    exclusiveResource: true,
    input: {
      storage_paths: storagePaths,
      file_names: fileNames,
      trades: trades ?? null,
      takeoff_source: takeoffSource,
      model,
      expected_updated_at: estimate.updated_at,
      request_key: requestKey,
      request_payload: requestPayload,
    },
    cleanupPaths: storagePaths,
    requireSameInput: true,
    idempotencyInput: requestPayload,
    reuseTerminal: true,
    conflictMessage:
      'This estimate is already being re-analyzed. Wait for that run to finish, then send these plans again.',
    rateLimit: { route: 'reanalyze', rules: RATE_PRESETS.heavyAI },
  });
  if (started.response) return started.response;

  const job = started.job;
  await dispatchBackgroundTask({
    kind: 'estimate_reanalyze',
    input: {
      jobId: job.id,
      workspaceId,
      estimateId,
      storagePaths,
      fileNames,
      trades,
      model,
      expectedUpdatedAt: estimate.updated_at,
    },
  });

  return NextResponse.json({ job: backgroundJobReceipt(job), reused: false }, { status: 202 });
}
