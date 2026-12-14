import { withUploadHint } from '@/lib/ai/upload-hint.mjs';
import { workspaceAiModel } from '@/lib/ai-model-settings';
import { findPlansForBid, type PlanFinderBid } from '@/lib/plan-finder';
import { createServiceClient } from '@/lib/supabase/server';
import { safeHttpUrl } from '@/lib/validation';

export interface PlanSearchJobInput {
  jobId: string;
  workspaceId: string;
  bidId: string;
}

export async function runPlanSearchJob({ jobId, workspaceId, bidId }: PlanSearchJobInput) {
  const service = createServiceClient();
  const startedAt = new Date().toISOString();

  // Claim only a queued job. A task may be delivered more than once (queue
  // redelivery, retries), but exactly one invocation may perform the paid model work.
  const { data: claimed, error: claimError } = await service
    .from('plan_search_jobs')
    .update({ status: 'running', started_at: startedAt, updated_at: startedAt })
    .eq('id', jobId)
    .eq('workspace_id', workspaceId)
    .eq('bid_id', bidId)
    .eq('status', 'queued')
    .select('id')
    .maybeSingle();

  // Keep database failures outside the work catch: delivery may be retried
  // before a claim, but already-running paid work must never be reclaimed.
  if (claimError) throw new Error(`Plan search job claim failed: ${claimError.message}`);
  if (!claimed) return;

  try {
    const { data: bid, error: bidError } = await service
      .from('bids')
      .select('*')
      .eq('id', bidId)
      .eq('workspace_id', workspaceId)
      .single();
    if (bidError || !bid) throw new Error('Bid not found');

    const model = await workspaceAiModel(service, workspaceId, 'plan_finder');
    const { report: rawReport, usage } = await findPlansForBid(bid as PlanFinderBid, model);
    const safeUrl = safeHttpUrl(rawReport.plans_url);
    const report = { ...rawReport, plans_url: safeUrl };

    if (safeUrl && !bid.plans_link && report.confidence === 'high') {
      const { error: saveError } = await service
        .from('bids')
        .update({ plans_link: safeUrl, updated_at: new Date().toISOString() })
        .eq('id', bidId)
        .eq('workspace_id', workspaceId);
      if (!saveError) report.auto_saved = true;
    }

    const finishedAt = new Date().toISOString();
    await service
      .from('plan_search_jobs')
      .update({
        status: 'succeeded',
        result: report,
        usage,
        error_message: null,
        finished_at: finishedAt,
        updated_at: finishedAt,
      })
      .eq('id', jobId)
      .eq('workspace_id', workspaceId)
      .eq('bid_id', bidId);
  } catch (error: unknown) {
    const message = withUploadHint(error instanceof Error ? error.message : 'Plan search failed');
    const finishedAt = new Date().toISOString();
    console.error('[find-plans-job] error:', message, error);
    await service
      .from('plan_search_jobs')
      .update({
        status: 'failed',
        error_message: message.slice(0, 2000),
        finished_at: finishedAt,
        updated_at: finishedAt,
      })
      .eq('id', jobId)
      .eq('workspace_id', workspaceId)
      .eq('bid_id', bidId);
  }
}
