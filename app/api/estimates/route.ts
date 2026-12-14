
import { NextRequest, NextResponse } from 'next/server';

import { forbidNonWriter, requireUser } from '@/lib/auth';
import { backgroundJobReceipt } from '@/lib/background-jobs.mjs';
import { dispatchBackgroundTask } from '@/lib/background-dispatch';
import { beginBackgroundJob, resolveAcceptedJob } from '@/lib/jobs';
import { RATE_PRESETS } from '@/lib/ratelimit';
import { createServiceClient } from '@/lib/supabase/server';
import { normalizeTakeoffSource, resolveTakeoffModel } from '@/lib/ai-models';

import {
  assertEstimateStoragePaths,
  isReadablePlanName,
  missingDocumentIds,
  selectExistingBidDocuments,
  verifyEstimateStorageObjects,
} from '@/lib/estimate-upload-validation.mjs';

// Reading full plan sets with a high-capability model can take a while. The
// browser no longer waits on it — this is the ceiling for the background run.
export const maxDuration = 300;

/**
 * Queue an AI takeoff. Responds with a job receipt before any model work
 * begins, so the user can navigate anywhere in the app while it runs; the
 * receipt is polled from /api/jobs.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const workspaceId = auth.workspaceId!;
  const service = createServiceClient();
  const body = await req.json().catch(() => ({}));
  const { storage_paths, file_names, bid_id, name, trades, request_key, existing_document_ids } = body as {
    storage_paths?: unknown;
    file_names?: unknown;
    bid_id?: unknown;
    name?: unknown;
    trades?: unknown;
    request_key?: unknown;
    existing_document_ids?: unknown;
  };
  const REQUEST_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof request_key !== 'string' || !REQUEST_KEY.test(request_key)) {
    return NextResponse.json({ error: 'A valid request_key UUID is required' }, { status: 400 });
  }
  const requestKey = request_key;
  // Only present when the user reused documents already on the bid, so a plain
  // upload keeps exactly the request identity it always had.
  const requestPayload = {
    storage_paths, file_names, bid_id, name, trades,
    ...(existing_document_ids === undefined ? {} : { existing_document_ids }),
  };
  const dedupeKey = `estimate_create_request:${requestKey}`;
  const accepted = await resolveAcceptedJob(service, workspaceId, dedupeKey, requestPayload);
  if (accepted) return accepted;

  const { data: workspace, error: workspaceError } = await service.from('workspaces').select('takeoff_source, ai_models')
    .eq('id', workspaceId).maybeSingle();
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

  const storagePaths = Array.isArray(storage_paths)
    ? storage_paths.filter((p): p is string => typeof p === 'string')
    : [];
  const DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const existingIds = existing_document_ids === undefined ? [] : existing_document_ids;
  if (!Array.isArray(existingIds)
      || existingIds.length > 100
      || existingIds.some((id) => typeof id !== 'string' || !DOCUMENT_ID.test(id))
      || new Set(existingIds).size !== existingIds.length) {
    return NextResponse.json({ error: 'existing_document_ids must be a list of up to 100 distinct document ids' }, { status: 400 });
  }
  if (!storagePaths.length && !existingIds.length) {
    return NextResponse.json({ error: 'No files provided' }, { status: 400 });
  }
  const fileNames = Array.isArray(file_names)
    ? file_names.map((n) => (typeof n === 'string' ? n : ''))
    : [];

  const estimateName =
    typeof name === 'string' && name.trim()
      ? name.trim()
      : `Estimate – ${new Date().toLocaleDateString()}`;
  const bidId = typeof bid_id === 'string' && bid_id.trim() ? bid_id.trim() : null;

  if (bidId) {
    const { data: bid, error: bidError } = await service
      .from('bids')
      .select('id')
      .eq('id', bidId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (bidError || !bid) {
      return NextResponse.json({ error: 'Bid not found in this workspace' }, { status: 400 });
    }
  }

  // Documents already on this bid. They are read by the takeoff and linked to
  // the new estimate, but they are NOT this request's uploads: they never go
  // into cleanupPaths, so a failed run cannot delete the bid's own library.
  let existingDocuments: Array<{ id: string; path: string; name: string }> = [];
  if (existingIds.length) {
    if (!bidId) {
      return NextResponse.json({ error: 'Choose a bid to reuse its documents' }, { status: 400 });
    }
    const { data: rows, error: rowsError } = await service
      .from('documents')
      .select('id, name, storage_path')
      .eq('workspace_id', workspaceId)
      .eq('bid_id', bidId)
      .is('archived_at', null)
      .in('id', existingIds as string[]);
    if (rowsError) {
      return NextResponse.json({ error: 'Could not load the selected documents' }, { status: 500 });
    }
    if (missingDocumentIds(rows, existingIds).length) {
      return NextResponse.json({ error: 'A selected document is no longer on this bid. Refresh and choose again.' }, { status: 400 });
    }
    existingDocuments = selectExistingBidDocuments(rows, existingIds);
    const unreadable = existingDocuments.find((doc) => !isReadablePlanName(doc.name));
    if (unreadable) {
      return NextResponse.json({ error: `${unreadable.name} is not a PDF or image, so the takeoff cannot read it.` }, { status: 400 });
    }
  }
  const existingPaths = existingDocuments.map((doc) => doc.path);

  try {
    assertEstimateStoragePaths(workspaceId, bidId, storagePaths);
    await verifyEstimateStorageObjects(service, storagePaths);
    if (existingPaths.length) {
      assertEstimateStoragePaths(workspaceId, bidId, [...storagePaths, ...existingPaths]);
      await verifyEstimateStorageObjects(service, existingPaths);
    }
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Invalid storage path' },
      { status: 400 },
    );
  }

  // The browser persists this key with the immutable body. A retry therefore
  // resolves the same accepted job even when its 202 response was lost.
  const started = await beginBackgroundJob({
    service,
    workspaceId,
    userId: auth.user!.id,
    kind: 'estimate_create',
    label: estimateName,
    dedupeKey,
    resourceId: bidId,
    input: {
      storage_paths: storagePaths,
      file_names: fileNames,
      bid_id: bidId,
      trades: trades ?? null,
      existing_documents: existingDocuments.map(({ path, name }) => ({ path, name })),
      takeoff_source: takeoffSource,
      model,
      request_key: requestKey,
      request_payload: requestPayload,
    },
    cleanupPaths: storagePaths,
    requireSameInput: true,
    idempotencyInput: requestPayload,
    reuseTerminal: true,
    rateLimit: { route: 'estimates', rules: RATE_PRESETS.heavyAI },
  });
  if (started.response) return started.response;

  const job = started.job;
  await dispatchBackgroundTask({
    kind: 'estimate_create',
    input: {
      jobId: job.id,
      workspaceId,
      storagePaths,
      fileNames,
      existingDocuments: existingDocuments.map(({ path, name }) => ({ path, name })),
      bidId,
      name: estimateName,
      trades,
      model,
    },
  });

  return NextResponse.json({ job: backgroundJobReceipt(job), reused: false }, { status: 202 });
}
