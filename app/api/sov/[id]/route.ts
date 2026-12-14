import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { loadSovContext } from '@/lib/sov';
import { sovBalance, toNumber } from '@/lib/sov-math';

// GET /api/sov/[id] — the schedule with its lines, change orders, applications
// and a reconciliation check that it still foots to the contract sum.
export async function GET(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const ctx = await loadSovContext(supabase, params.id, auth.workspaceId!);
  if (!ctx) return NextResponse.json({ error: 'Schedule of values not found' }, { status: 404 });

  return NextResponse.json({
    sov: ctx.sov,
    lines: ctx.lines,
    change_orders: ctx.changeOrders,
    applications: ctx.applications.map(({ input, ...a }) => ({ ...a, entry_count: input.entries.length })),
    balance: sovBalance(ctx.lines, Number(ctx.sov.original_contract_sum), ctx.changeOrders),
  });
}

// PATCH /api/sov/[id] — header fields and the whole line set in one write.
export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const body = (await req.json()) as Record<string, unknown>;

  const { data: sov } = await supabase
    .from('schedule_of_values')
    .select('id, status')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();
  if (!sov) return NextResponse.json({ error: 'Schedule of values not found' }, { status: 404 });

  // Once executed the SOV is contractual: the breakdown only moves by change
  // order, so scheduled values are frozen.
  const lockedForEditing = sov.status !== 'Draft';
  if (lockedForEditing && Array.isArray(body.lines)) {
    return NextResponse.json(
      { error: 'This schedule of values is executed. Use a change order to alter the contract.' },
      { status: 409 }
    );
  }

  const header: Record<string, unknown> = {};
  for (const field of ['name', 'contract_number', 'contract_for', 'contract_date', 'gc_name', 'gc_address', 'notes']) {
    if (field in body) header[field] = body[field];
  }
  if (typeof body.retainage_pct === 'number') header.retainage_pct = body.retainage_pct;
  if (typeof body.original_contract_sum === 'number') header.original_contract_sum = body.original_contract_sum;
  if (body.status === 'Draft' || body.status === 'Executed' || body.status === 'Closed') {
    header.status = body.status;
    if (body.status === 'Executed') header.executed_at = new Date().toISOString();
  }

  if (Object.keys(header).length > 0) {
    const { error } = await supabase
      .from('schedule_of_values')
      .update(header)
      .eq('id', params.id)
      .eq('workspace_id', auth.workspaceId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // Replace the line set wholesale — the grid edits them as a block. Change
  // order lines are preserved: they belong to the CO, not the editor.
  if (Array.isArray(body.lines)) {
    await supabase
      .from('sov_line_items')
      .delete()
      .eq('sov_id', params.id)
      .eq('workspace_id', auth.workspaceId)
      .is('change_order_id', null);

    const rows = (body.lines as Array<Record<string, unknown>>)
      .filter(l => l && typeof l === 'object' && !l.change_order_id)
      .map((l, i) => ({
        workspace_id: auth.workspaceId,
        sov_id: params.id,
        item_no: String(l.item_no ?? '').slice(0, 40),
        section: l.section ? String(l.section).slice(0, 120) : null,
        description: String(l.description ?? '').slice(0, 500),
        scheduled_value: toNumber(l.scheduled_value),
        sort_order: i,
      }));

    if (rows.length) {
      const { error } = await supabase.from('sov_line_items').insert(rows);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    }
  }

  const ctx = await loadSovContext(supabase, params.id, auth.workspaceId!);
  return NextResponse.json({
    sov: ctx?.sov,
    lines: ctx?.lines ?? [],
    balance: ctx ? sovBalance(ctx.lines, Number(ctx.sov.original_contract_sum), ctx.changeOrders) : null,
  });
}

// DELETE /api/sov/[id] — remove a draft schedule and everything under it.
export async function DELETE(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const { data: apps } = await supabase
    .from('pay_applications')
    .select('id')
    .eq('sov_id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .neq('status', 'Draft');
  if (apps?.length) {
    return NextResponse.json(
      { error: 'This schedule has submitted pay applications and cannot be deleted.' },
      { status: 409 }
    );
  }

  const { error } = await supabase
    .from('schedule_of_values')
    .delete()
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ success: true });
}
