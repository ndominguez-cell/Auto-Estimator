import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { reconcileLineItems } from '@/lib/estimate-math';
import { sovLinesFromEstimate, money } from '@/lib/sov-math';

// GET /api/sov — schedules of values in this workspace.
export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const bidId = new URL(req.url).searchParams.get('bid_id');

  let query = supabase
    .from('schedule_of_values')
    .select('*, bids(project_name, gc_name)')
    .eq('workspace_id', auth.workspaceId)
    .order('created_at', { ascending: false });
  if (bidId) query = query.eq('bid_id', bidId);

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ schedules: data ?? [] });
}

// POST /api/sov — create a schedule of values from a locked estimate.
//
// The SOV is the contract's billing breakdown, so it may only be cut from an
// estimate that has been locked in as the accepted budget — otherwise the
// baseline could still move underneath the billing.
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const body = await req.json();
  const { estimate_id, group_by_trade = true, contract_for, contract_date, contract_number } = body as Record<string, unknown>;

  if (typeof estimate_id !== 'string' || !estimate_id) {
    return NextResponse.json({ error: 'estimate_id is required' }, { status: 400 });
  }

  const supabase = createServiceClient();
  const { data: estimate } = await supabase
    .from('estimates')
    .select('id, name, bid_id, line_items, locked_at, locked_total, bids(project_name, gc_name, address, city, state)')
    .eq('id', estimate_id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();

  if (!estimate) return NextResponse.json({ error: 'Estimate not found' }, { status: 404 });
  if (!estimate.locked_at) {
    return NextResponse.json(
      { error: 'Lock this estimate as the approved budget before creating a schedule of values.' },
      { status: 409 }
    );
  }

  const { data: existing } = await supabase
    .from('schedule_of_values')
    .select('id')
    .eq('estimate_id', estimate_id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();
  if (existing) {
    return NextResponse.json(
      { error: 'This estimate already has a schedule of values.', sov_id: existing.id },
      { status: 409 }
    );
  }

  // The scheduled values come from the reconciled line items, so the SOV foots
  // to exactly the number that was locked.
  const { items } = reconcileLineItems(estimate.line_items);
  const seeded = sovLinesFromEstimate(items, { groupByTrade: group_by_trade !== false });
  if (seeded.length === 0) {
    return NextResponse.json({ error: 'This estimate has no line items to schedule' }, { status: 400 });
  }

  const contractSum = money(
    estimate.locked_total != null
      ? Number(estimate.locked_total)
      : seeded.reduce((s, l) => s + l.scheduled_value, 0)
  );

  const bid = estimate.bids as unknown as {
    project_name?: string; gc_name?: string; address?: string; city?: string; state?: string;
  } | null;

  const { data: sov, error: sovErr } = await supabase
    .from('schedule_of_values')
    .insert({
      workspace_id: auth.workspaceId,
      bid_id: estimate.bid_id,
      estimate_id: estimate.id,
      name: `Schedule of Values — ${bid?.project_name ?? estimate.name}`,
      original_contract_sum: contractSum,
      contract_number: typeof contract_number === 'string' ? contract_number : null,
      contract_for: typeof contract_for === 'string' ? contract_for : null,
      contract_date: typeof contract_date === 'string' ? contract_date : null,
      gc_name: bid?.gc_name ?? null,
      gc_address: [bid?.address, [bid?.city, bid?.state].filter(Boolean).join(', ')]
        .filter(Boolean).join('\n') || null,
      created_by: auth.user.id,
    })
    .select()
    .single();

  if (sovErr) return NextResponse.json({ error: sovErr.message }, { status: 500 });

  const { error: linesErr } = await supabase.from('sov_line_items').insert(
    seeded.map((line, i) => ({
      workspace_id: auth.workspaceId,
      sov_id: sov.id,
      item_no: line.item_no,
      section: line.section,
      description: line.description,
      scheduled_value: line.scheduled_value,
      sort_order: i,
    }))
  );
  if (linesErr) return NextResponse.json({ error: linesErr.message }, { status: 500 });

  return NextResponse.json({ sov }, { status: 201 });
}
