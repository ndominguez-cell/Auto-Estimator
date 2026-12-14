import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { isDocumentType } from '@/lib/documents';

async function loadDocument(id: string, workspaceId: string) {
  const supabase = createServiceClient();
  const { data } = await supabase
    .from('documents')
    .select('id, name, storage_path, workspace_id')
    .eq('id', id)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  return { supabase, doc: data };
}

// GET /api/documents/[id] — redirect to a short-lived signed download URL.
// The bucket is private, so this is the only way to open a stored plan.
export async function GET(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const { supabase, doc } = await loadDocument(params.id, auth.workspaceId!);
  if (!doc) return NextResponse.json({ error: 'Document not found' }, { status: 404 });

  const download = new URL(req.url).searchParams.get('download') === '1';
  const { data, error } = await supabase.storage
    .from('documents')
    .createSignedUrl(doc.storage_path, 300, download ? { download: doc.name } : undefined);

  if (error || !data) {
    return NextResponse.json(
      { error: 'The stored file could not be opened — it may have been removed from storage.' },
      { status: 404 }
    );
  }

  return NextResponse.redirect(data.signedUrl);
}

// PATCH /api/documents/[id] — rename, re-file under another type, or archive.
export async function PATCH(req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const body = (await req.json()) as Record<string, unknown>;
  const update: Record<string, unknown> = {};

  if (typeof body.name === 'string' && body.name.trim()) update.name = body.name.trim().slice(0, 300);
  if (isDocumentType(body.type)) update.type = body.type;
  if (typeof body.archived === 'boolean') update.archived_at = body.archived ? new Date().toISOString() : null;

  // Attach/detach from a proposal so the file is emailed with it. Null detaches.
  if ('proposal_id' in body) {
    const pid = body.proposal_id;
    if (pid === null) {
      update.proposal_id = null;
    } else if (typeof pid === 'string' && pid.trim()) {
      const { data: proposal } = await createServiceClient()
        .from('proposals').select('id').eq('id', pid).eq('workspace_id', auth.workspaceId).maybeSingle();
      if (!proposal) return NextResponse.json({ error: 'Proposal not found in this workspace' }, { status: 400 });
      update.proposal_id = proposal.id;
    }
  }

  if (Object.keys(update).length === 0) {
    return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
  }

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from('documents')
    .update(update)
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId)
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ document: data });
}

// DELETE /api/documents/[id] — remove the row AND the stored file.
// Deliberately explicit: nothing else in the app destroys a plan set.
export async function DELETE(_req: NextRequest, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const { supabase, doc } = await loadDocument(params.id, auth.workspaceId!);
  if (!doc) return NextResponse.json({ error: 'Document not found' }, { status: 404 });

  const { error: storageErr } = await supabase.storage.from('documents').remove([doc.storage_path]);
  if (storageErr) console.error('[documents] storage remove failed:', storageErr.message);

  const { error } = await supabase
    .from('documents')
    .delete()
    .eq('id', params.id)
    .eq('workspace_id', auth.workspaceId);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ success: true });
}
