import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { reconcileLineItems, computeEstimateTotals } from '@/lib/estimate-math';

// POST /api/estimates/[id]/lock — lock the estimate in as the accepted budget.
//
// Once a proposal is accepted the estimate stops being a working document and
// becomes the baseline a schedule of values is built from, so we snapshot the
// grand total at this moment: unlocking and re-editing later cannot rewrite
// what the budget was.
export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const { data: estimate, error: fetchErr } = await supabase
    .from('estimates')
    .select('id, line_items, markup_pct, margin_pct, locked_at')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();

  if (fetchErr || !estimate) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });
  if (estimate.locked_at) {
    return NextResponse.json({ error: 'This estimate is already locked' }, { status: 409 });
  }

  const { items } = reconcileLineItems(estimate.line_items);
  if (items.length === 0) {
    return NextResponse.json({ error: 'Add line items before locking a budget' }, { status: 400 });
  }

  const { grandTotal } = computeEstimateTotals(
    items,
    Number(estimate.markup_pct ?? 10),
    Number(estimate.margin_pct ?? 8)
  );
  const lockedAt = new Date().toISOString();

  const { error } = await supabase
    .from('estimates')
    .update({
      locked_at: lockedAt,
      locked_by: auth.user.id,
      locked_total: grandTotal,
      line_items: items,
      total_amount: grandTotal,
      status: 'Approved',
    })
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ locked_at: lockedAt, locked_total: grandTotal });
}

// DELETE /api/estimates/[id]/lock — reopen the budget for editing.
// The locked_total snapshot is deliberately retained so the original baseline
// stays on the record even after the estimate is changed.
export async function DELETE(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from('estimates')
    .update({ locked_at: null, locked_by: null })
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .select('locked_total')
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });

  return NextResponse.json({ locked_at: null, locked_total: data.locked_total ?? null });
}
