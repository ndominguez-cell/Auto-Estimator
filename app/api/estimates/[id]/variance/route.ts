import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { loadObservations } from '@/lib/cost-evidence';
import { detectEstimateVariance } from '@/lib/cost-variance.mjs';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * Variance check for an estimate: flag line prices that sit outside the
 * workspace's own historical unit-cost band. Read-only. Lines with too little
 * history are reported as 'no_baseline', never guessed.
 */
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const { data: estimate, error } = await supabase
    .from('estimates')
    .select('id,created_at,line_items')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!estimate) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });

  let observations;
  try {
    observations = await loadObservations(supabase, auth.workspaceId!);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to load cost evidence' }, { status: 500 });
  }

  const result = detectEstimateVariance(observations as Parameters<typeof detectEstimateVariance>[0], estimate.line_items, {
    workspaceId: auth.workspaceId!,
    asOf: (estimate.created_at as string) ?? undefined,
  });

  return NextResponse.json({
    evidenceCount: observations.length,
    ...result,
  });
}
