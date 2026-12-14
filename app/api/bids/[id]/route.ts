import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { pickBidFields, validateBidRefs } from '@/lib/bids';

export async function GET(_: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from('bids')
    .select('*, estimates(*), proposals(*)')
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 404 });
  return NextResponse.json({ data });
}

export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const body = (await req.json()) as Record<string, unknown>;

  // Allowlist writable fields — never spread the raw body (would allow changing
  // the primary key, created_at, or a cross-tenant company_id/contact_id).
  const fields = pickBidFields(body);
  const refErr = await validateBidRefs(supabase, auth.workspaceId!, body, fields);
  if (refErr) return NextResponse.json({ error: refErr }, { status: 400 });

  const { data, error } = await supabase
    .from('bids')
    .update({ ...fields, workspace_id: auth.workspaceId, updated_at: new Date().toISOString() })
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .select()
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ data });
}

export async function DELETE(_: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();

  // Estimates, proposals, conversations, activity and plan-search jobs cascade
  // away with the bid. Documents and cost observations are ON DELETE SET NULL,
  // so the project's plans and specs survive in the document library.
  const { data, error } = await supabase
    .from('bids')
    .delete()
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .select('id');
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  if (!data?.length) {
    return NextResponse.json({ error: 'Project not found in this workspace' }, { status: 404 });
  }
  return NextResponse.json({ success: true, deleted: data[0].id });
}
