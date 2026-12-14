import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { normalizeTrades } from '@/lib/trades';
import { reconcileLineItems, computeEstimateTotals } from '@/lib/estimate-math';

export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const { line_items, markup_pct, margin_pct, status, notes, trades } = await req.json();

  // A locked estimate is the accepted budget — refuse edits that would move the
  // numbers underneath a schedule of values. Unlock it first.
  const { data: current } = await supabase
    .from('estimates')
    .select('locked_at')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();
  if (current?.locked_at) {
    return NextResponse.json(
      { error: 'This estimate is locked as the approved budget. Unlock it before editing.' },
      { status: 409 }
    );
  }

  // The server is the authority on estimate arithmetic: total = qty x unit_price
  // on every line, and priced-but-unquantified scope is counted, not dropped.
  const { items: reconciled } = reconcileLineItems(line_items);
  const markup = typeof markup_pct === 'number' ? markup_pct : 10;
  const margin = typeof margin_pct === 'number' ? margin_pct : 8;
  const total_amount = computeEstimateTotals(reconciled, markup, margin).grandTotal;

  const { data, error } = await supabase
    .from('estimates')
    .update({ line_items: reconciled, markup_pct: markup, margin_pct: margin, status, notes, total_amount })
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // Trade/scope selection (best-effort — the column only exists once the
  // trade-scope migration has been applied).
  let tradesSaved = true;
  if (trades !== undefined) {
    const scope = normalizeTrades(trades);
    const { error: scopeErr } = await supabase
      .from('estimates')
      .update({ trades: scope })
      .eq('id', params.id)
      .eq('workspace_id', auth.workspaceId);
    if (scopeErr) {
      tradesSaved = false;
      console.error('[estimates] trades update failed (run the trade-scope migration):', scopeErr.message);
    }
  }

  return NextResponse.json({ data, trades_saved: tradesSaved });
}
