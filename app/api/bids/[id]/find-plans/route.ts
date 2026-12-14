import { NextRequest, NextResponse } from 'next/server';

import { forbidNonWriter, requireUser } from '@/lib/auth';
import { dispatchBackgroundTask } from '@/lib/background-dispatch';
import {
  isPlanSearchJobActive,
  isPlanSearchJobStale,
  planSearchJobReceipt,
} from '@/lib/plan-search-jobs.mjs';
import { enforceRateLimit, RATE_PRESETS } from '@/lib/ratelimit';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 300;

const JOB_FIELDS = [
  'id',
  'bid_id',
  'status',
  'result',
  'usage',
  'error_message',
  'created_at',
  'updated_at',
  'started_at',
  'finished_at',
].join(',');

interface PlanSearchJobRow {
  id: string;
  bid_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  result: Record<string, unknown> | null;
  usage: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

async function latestActiveJob(
  service: ReturnType<typeof createServiceClient>,
  workspaceId: string,
  bidId: string,
) {
  const { data } = await service
    .from('plan_search_jobs')
    .select(JOB_FIELDS)
    .eq('workspace_id', workspaceId)
    .eq('bid_id', bidId)
    .in('status', ['queued', 'running'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data as PlanSearchJobRow | null;
}

// GET returns a requested job, or the latest job for this bid. The UI calls it
// on mount and while polling, so leaving and returning resumes the same receipt.
export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const service = createServiceClient();
  let query = service
    .from('plan_search_jobs')
    .select(JOB_FIELDS)
    .eq('workspace_id', auth.workspaceId)
    .eq('bid_id', params.id);

  const jobId = req.nextUrl.searchParams.get('jobId');
  if (jobId) query = query.eq('id', jobId);
  else query = query.order('created_at', { ascending: false }).limit(1);

  const { data: job, error } = await query.maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!job) return NextResponse.json({ job: null });

  return NextResponse.json({ job: planSearchJobReceipt(job) });
}

// POST creates one durable job or reuses the currently active one. It responds
// before model work begins; the background queue runs the search.
export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const workspaceId = auth.workspaceId!;
  const bidId = params.id;
  const service = createServiceClient();
  const { data: bid } = await service
    .from('bids')
    .select('id')
    .eq('id', bidId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (!bid) return NextResponse.json({ error: 'Bid not found' }, { status: 404 });

  const activeJob = await latestActiveJob(service, workspaceId, bidId);
  if (activeJob && isPlanSearchJobActive(activeJob)) {
    return NextResponse.json(
      { job: planSearchJobReceipt(activeJob), reused: true },
      { status: 202 },
    );
  }

  if (activeJob && isPlanSearchJobStale(activeJob)) {
    const finishedAt = new Date().toISOString();
    await service
      .from('plan_search_jobs')
      .update({
        status: 'failed',
        error_message: 'Background execution expired before completion.',
        finished_at: finishedAt,
        updated_at: finishedAt,
      })
      .eq('id', activeJob.id)
      .eq('workspace_id', workspaceId)
      .in('status', ['queued', 'running']);
  }

  const { data: job, error: insertError } = await service
    .from('plan_search_jobs')
    .insert({
      workspace_id: workspaceId,
      bid_id: bidId,
      requested_by: auth.user!.id,
      status: 'queued',
    })
    .select(JOB_FIELDS)
    .single();

  // A concurrent tab may win the partial unique index. Return that job instead
  // of recording another rate-limit event or launching another paid search.
  if (insertError?.code === '23505') {
    const concurrentJob = await latestActiveJob(service, workspaceId, bidId);
    if (concurrentJob) {
      return NextResponse.json(
        { job: planSearchJobReceipt(concurrentJob), reused: true },
        { status: 202 },
      );
    }
  }
  const createdJob = job as unknown as PlanSearchJobRow | null;
  if (insertError || !createdJob) {
    return NextResponse.json(
      { error: insertError?.message ?? 'Could not create plan-search job' },
      { status: 500 },
    );
  }

  const limited = await enforceRateLimit(service, {
    userId: auth.user!.id,
    workspaceId,
    route: 'find-plans',
    rules: RATE_PRESETS.heavyAI,
  });
  if (limited) {
    const finishedAt = new Date().toISOString();
    await service
      .from('plan_search_jobs')
      .update({
        status: 'failed',
        error_message: 'Rate limit prevented this search from starting.',
        finished_at: finishedAt,
        updated_at: finishedAt,
      })
      .eq('id', createdJob.id)
      .eq('workspace_id', workspaceId);
    return limited;
  }

  await dispatchBackgroundTask({ kind: 'plan_search', input: { jobId: createdJob.id, workspaceId, bidId } });

  return NextResponse.json(
    { job: planSearchJobReceipt(createdJob), reused: false },
    { status: 202 },
  );
}
