import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { buildScurve, SCURVE_SHAPES } from '@/lib/scurve.mjs';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * Monthly cash-flow forecast for an estimate's total, as an S-curve.
 * Query params:
 *   shape  = linear | even | front | back   (default even)
 *   months = duration in months             (default 6)
 * A planning projection only — it does not compare against actuals.
 */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const { data: estimate, error } = await supabase
    .from('estimates')
    .select('id,total_amount,line_items,bids(proposed_start_date)')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!estimate) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });

  const url = new URL(req.url);
  const shapeParam = url.searchParams.get('shape') ?? 'even';
  const shape = (shapeParam in SCURVE_SHAPES ? shapeParam : 'even') as 'linear' | 'even' | 'front' | 'back';
  const months = Math.min(60, Math.max(1, parseInt(url.searchParams.get('months') ?? '6', 10) || 6));

  const lineTotal = Array.isArray(estimate.line_items)
    ? estimate.line_items.reduce((s: number, l: any) => s + (Number(l?.total) || 0), 0)
    : 0;
  const total = Number(estimate.total_amount) || lineTotal;

  if (!total) {
    return NextResponse.json({ status: 'no_total', reason: 'Estimate has no total to forecast' });
  }

  const start = (estimate as any).bids?.proposed_start_date ?? null;
  const curve = buildScurve({ total, start, durationMonths: months, shape });

  return NextResponse.json({
    ...curve,
    start,
    shapes: Object.entries(SCURVE_SHAPES).map(([key, v]) => ({ key, label: v.label })),
  });
}
