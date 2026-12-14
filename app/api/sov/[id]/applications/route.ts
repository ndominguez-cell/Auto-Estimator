import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { loadSovContext } from '@/lib/sov';

// POST /api/sov/[id]/applications — open the next pay application.
//
// The application number is assigned server-side as max+1: it drives column D
// (work completed on prior applications), so a gap or a duplicate would
// silently misstate every certificate after it.
export async function POST(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const ctx = await loadSovContext(supabase, params.id, auth.workspaceId!);
  if (!ctx) return NextResponse.json({ error: 'Schedule of values not found' }, { status: 404 });

  if (ctx.lines.length === 0) {
    return NextResponse.json({ error: 'Add scheduled values before billing against them' }, { status: 400 });
  }

  const openDraft = ctx.applications.find(a => a.status === 'Draft');
  if (openDraft) {
    return NextResponse.json(
      { error: `Application ${openDraft.application_no} is still a draft. Submit it before starting the next one.`, application_id: openDraft.id },
      { status: 409 }
    );
  }

  const body = await req.json().catch(() => ({}));
  const nextNo = ctx.applications.reduce((max, a) => Math.max(max, a.application_no), 0) + 1;

  const { data: app, error } = await supabase
    .from('pay_applications')
    .insert({
      workspace_id: auth.workspaceId,
      sov_id: params.id,
      application_no: nextNo,
      period_from: typeof body.period_from === 'string' ? body.period_from : null,
      period_to: typeof body.period_to === 'string' ? body.period_to : null,
      retainage_pct: Number(ctx.sov.retainage_pct ?? 10),
      created_by: auth.user.id,
    })
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // Seed a zeroed row per scheduled value so the continuation sheet mirrors the
  // SOV line for line from the moment the application is opened.
  const { error: linesErr } = await supabase.from('pay_app_lines').insert(
    ctx.lines.map(line => ({
      workspace_id: auth.workspaceId,
      pay_app_id: app.id,
      sov_line_id: line.id,
      this_period: 0,
      stored_materials: 0,
    }))
  );
  if (linesErr) return NextResponse.json({ error: linesErr.message }, { status: 500 });

  return NextResponse.json({ application: app }, { status: 201 });
}
