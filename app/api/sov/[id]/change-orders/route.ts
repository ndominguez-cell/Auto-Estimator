import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { toNumber, money } from '@/lib/sov-math';

// POST /api/sov/[id]/change-orders — raise a change order against the contract.
//
// An approved change order is the only thing that moves the contract sum, so
// approving one also writes its own SOV line: that keeps the G703 continuation
// sheet footing to the G702 summary instead of drifting apart.
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const { data: sov } = await supabase
    .from('schedule_of_values')
    .select('id')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .maybeSingle();
  if (!sov) return NextResponse.json({ error: 'Schedule of values not found' }, { status: 404 });

  const body = (await req.json()) as Record<string, unknown>;
  const amount = money(toNumber(body.amount));
  const coNumber = String(body.co_number ?? '').trim();
  if (!coNumber) return NextResponse.json({ error: 'A change order number is required' }, { status: 400 });

  const status = ['Pending', 'Approved', 'Rejected'].includes(String(body.status))
    ? String(body.status)
    : 'Pending';

  const { data: co, error } = await supabase
    .from('change_orders')
    .insert({
      workspace_id: auth.workspaceId,
      sov_id: params.id,
      co_number: coNumber.slice(0, 40),
      description: String(body.description ?? '').slice(0, 500),
      amount,
      status,
      approved_at: status === 'Approved' ? new Date().toISOString() : null,
      created_by: auth.user.id,
    })
    .select()
    .single();

  if (error) {
    const duplicate = error.message.includes('duplicate key');
    return NextResponse.json(
      { error: duplicate ? `Change order ${coNumber} already exists on this contract` : error.message },
      { status: duplicate ? 409 : 500 }
    );
  }

  if (status === 'Approved') await syncChangeOrderLine(supabase, auth.workspaceId!, params.id, co);

  return NextResponse.json({ change_order: co }, { status: 201 });
}

// PATCH /api/sov/[id]/change-orders?co=<id> — update or approve one.
export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const coId = new URL(req.url).searchParams.get('co');
  if (!coId) return NextResponse.json({ error: 'co query parameter is required' }, { status: 400 });

  const body = (await req.json()) as Record<string, unknown>;
  const update: Record<string, unknown> = {};
  if (typeof body.description === 'string') update.description = body.description.slice(0, 500);
  if (body.amount !== undefined) update.amount = money(toNumber(body.amount));
  if (['Pending', 'Approved', 'Rejected'].includes(String(body.status))) {
    update.status = String(body.status);
    update.approved_at = body.status === 'Approved' ? new Date().toISOString() : null;
  }
  if (Object.keys(update).length === 0) {
    return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
  }

  const supabase = createServiceClient();
  const { data: co, error } = await supabase
    .from('change_orders')
    .update(update)
    .eq('id', coId)
    .eq('sov_id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  if (co.status === 'Approved') {
    await syncChangeOrderLine(supabase, auth.workspaceId!, params.id, co);
  } else {
    // No longer approved: its scheduled value leaves the contract with it.
    await supabase
      .from('sov_line_items')
      .delete()
      .eq('change_order_id', co.id)
      .eq('workspace_id', auth.workspaceId);
  }

  return NextResponse.json({ change_order: co });
}

// DELETE /api/sov/[id]/change-orders?co=<id>
export async function DELETE(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const coId = new URL(req.url).searchParams.get('co');
  if (!coId) return NextResponse.json({ error: 'co query parameter is required' }, { status: 400 });

  const supabase = createServiceClient();
  const { error } = await supabase
    .from('change_orders')
    .delete()
    .eq('id', coId)
    .eq('sov_id', params.id)
    .eq('workspace_id', auth.workspaceId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ success: true });
}

/** Keep the approved change order's SOV line in step with its amount. */
async function syncChangeOrderLine(
  supabase: ReturnType<typeof createServiceClient>,
  workspaceId: string,
  sovId: string,
  co: { id: string; co_number: string; description: string; amount: number }
) {
  const { data: existing } = await supabase
    .from('sov_line_items')
    .select('id')
    .eq('change_order_id', co.id)
    .eq('workspace_id', workspaceId)
    .maybeSingle();

  const payload = {
    item_no: co.co_number,
    section: 'Change Orders',
    description: co.description || `Change order ${co.co_number}`,
    scheduled_value: co.amount,
  };

  if (existing) {
    await supabase.from('sov_line_items').update(payload).eq('id', existing.id);
    return;
  }

  const { count } = await supabase
    .from('sov_line_items')
    .select('id', { count: 'exact', head: true })
    .eq('sov_id', sovId);

  await supabase.from('sov_line_items').insert({
    ...payload,
    workspace_id: workspaceId,
    sov_id: sovId,
    change_order_id: co.id,
    sort_order: (count ?? 0) + 1000,
  });
}
