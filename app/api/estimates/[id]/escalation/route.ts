import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { loadSeries, pointsByCategory } from '@/lib/index-data';
import { escalateLineItems } from '@/lib/material-index.mjs';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * Escalation preview for an estimate: how its line prices would move from the
 * date it was priced to the job's proposed start date, given the material
 * indices. Read-only; changes nothing. The window is:
 *   from = when the estimate was priced (estimate.created_at)
 *   to   = the bid's proposed start date
 * If there is no proposed start date, escalation is not applicable.
 */
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const { data: estimate, error } = await supabase
    .from('estimates')
    .select('id,created_at,line_items,bid_id,bids(proposed_start_date,email_received)')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!estimate) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });

  const bid = (estimate as any).bids ?? {};
  const fromDate = (estimate.created_at as string) ?? bid.email_received ?? null;
  const toDate = bid.proposed_start_date ?? null;

  if (!toDate) {
    return NextResponse.json({
      applicable: false,
      reason: 'no_proposed_start_date',
      window: { from: fromDate, to: null },
    });
  }

  const series = await loadSeries(supabase);
  const byCategory = pointsByCategory(series);
  const result = escalateLineItems(estimate.line_items, { fromDate, toDate, pointsByCategory: byCategory });

  return NextResponse.json({
    applicable: true,
    window: { from: fromDate, to: toDate },
    synced: series.some((s) => s.points.length > 0),
    ...result,
  });
}
