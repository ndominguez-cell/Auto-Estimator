import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { loadSovContext, computeFromContext } from '@/lib/sov';
import { toNumber } from '@/lib/sov-math';

async function loadApp(supabase: ReturnType<typeof createServiceClient>, id: string, workspaceId: string) {
  const { data } = await supabase
    .from('pay_applications')
    .select('*')
    .eq('id', id)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  return data;
}

// GET /api/applications/[id] — the fully computed G702 + G703 for one period.
export async function GET(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const app = await loadApp(supabase, params.id, auth.workspaceId!);
  if (!app) return NextResponse.json({ error: 'Pay application not found' }, { status: 404 });

  const ctx = await loadSovContext(supabase, app.sov_id, auth.workspaceId!);
  if (!ctx) return NextResponse.json({ error: 'Schedule of values not found' }, { status: 404 });

  const computed = computeFromContext(ctx, params.id);
  if (!computed) return NextResponse.json({ error: 'Could not compute this application' }, { status: 500 });

  return NextResponse.json({
    application: app,
    sov: ctx.sov,
    change_orders: ctx.changeOrders,
    ...computed,
  });
}

// PATCH /api/applications/[id] — enter this period's work, or change status.
export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const app = await loadApp(supabase, params.id, auth.workspaceId!);
  if (!app) return NextResponse.json({ error: 'Pay application not found' }, { status: 404 });

  const body = (await req.json()) as Record<string, unknown>;

  // A submitted certificate has gone to the GC — its figures must not change
  // underneath them. Reopen it to Draft first if a correction is genuinely needed.
  const isDraft = app.status === 'Draft';
  if (!isDraft && Array.isArray(body.entries)) {
    return NextResponse.json(
      { error: `Application ${app.application_no} has been submitted. Reopen it as a draft before editing amounts.` },
      { status: 409 }
    );
  }

  const header: Record<string, unknown> = {};
  for (const field of ['period_from', 'period_to', 'application_date', 'notes']) {
    if (field in body) header[field] = body[field];
  }
  if (typeof body.retainage_pct === 'number') header.retainage_pct = body.retainage_pct;
  if (['Draft', 'Submitted', 'Approved', 'Paid'].includes(String(body.status))) {
    header.status = String(body.status);
    if (body.status === 'Submitted') header.submitted_at = new Date().toISOString();
    if (body.status === 'Paid') header.paid_at = new Date().toISOString();
    if (body.status === 'Draft') { header.submitted_at = null; header.paid_at = null; }
  }

  if (Object.keys(header).length > 0) {
    const { error } = await supabase
      .from('pay_applications')
      .update(header)
      .eq('id', params.id)
      .eq('workspace_id', auth.workspaceId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  }

  if (Array.isArray(body.entries)) {
    // Only columns E and F and this period's retainage release are stored —
    // D, G and retainage released to date are always derived.
    for (const raw of body.entries as Array<Record<string, unknown>>) {
      if (!raw || typeof raw.sov_line_id !== 'string') continue;
      const row = {
        workspace_id: auth.workspaceId,
        pay_app_id: params.id,
        sov_line_id: raw.sov_line_id,
        this_period: Math.max(0, toNumber(raw.this_period)),
        stored_materials: Math.max(0, toNumber(raw.stored_materials)),
        retainage_released: Math.max(0, toNumber(raw.retainage_released)),
      };
      let { error } = await supabase
        .from('pay_app_lines')
        .upsert(row, { onConflict: 'pay_app_id,sov_line_id' });

      // Retainage release shipped after the original SOV tables. If this
      // deployment is pointed at a database that has not run the migration yet,
      // save the rest of the line rather than failing the whole application.
      if (error && /retainage_released/.test(error.message)) {
        const { retainage_released: _omitted, ...withoutRelease } = row;
        ({ error } = await supabase
          .from('pay_app_lines')
          .upsert(withoutRelease, { onConflict: 'pay_app_id,sov_line_id' }));
      }
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    }
  }

  const ctx = await loadSovContext(supabase, app.sov_id, auth.workspaceId!);
  const computed = ctx ? computeFromContext(ctx, params.id) : null;

  return NextResponse.json({
    application: await loadApp(supabase, params.id, auth.workspaceId!),
    ...(computed ?? {}),
  });
}

// DELETE /api/applications/[id] — only a draft may be discarded.
export async function DELETE(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const app = await loadApp(supabase, params.id, auth.workspaceId!);
  if (!app) return NextResponse.json({ error: 'Pay application not found' }, { status: 404 });
  if (app.status !== 'Draft') {
    return NextResponse.json(
      { error: 'Only a draft application can be deleted — later certificates are computed from this one.' },
      { status: 409 }
    );
  }

  const { error } = await supabase
    .from('pay_applications')
    .delete()
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ success: true });
}
