import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';

// POST /api/bids/[id]/archive — hide an expired or unwanted project from the
// working list without destroying it. Everything (estimates, proposals,
// documents, history) is retained; only the bid list filters it out.
export async function POST(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  return setArchived(params.id, true);
}

// DELETE /api/bids/[id]/archive — restore it to the working list.
export async function DELETE(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  return setArchived(params.id, false);
}

async function setArchived(id: string, archived: boolean) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from('bids')
    .update({ archived_at: archived ? new Date().toISOString() : null })
    .eq('id', id)
    .eq('workspace_id', auth.workspaceId)
    .select('id, archived_at')
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ error: 'Project not found in this workspace' }, { status: 404 });

  return NextResponse.json({ success: true, archived_at: data.archived_at });
}
