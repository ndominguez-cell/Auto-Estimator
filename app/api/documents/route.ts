import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { isDocumentType, guessDocumentType, mimeForFilename } from '@/lib/documents';

// GET /api/documents — the workspace document library.
// Filters: ?bid_id=&estimate_id=&type=&q=&archived=1
export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const { searchParams } = new URL(req.url);
  const supabase = createServiceClient();

  let query = supabase
    .from('documents')
    .select('id, name, type, storage_path, mime_type, file_size, bid_id, estimate_id, proposal_id, project_name, archived_at, created_at')
    .eq('workspace_id', auth.workspaceId)
    .order('created_at', { ascending: false })
    .limit(500);

  const bidId = searchParams.get('bid_id');
  if (bidId) query = query.eq('bid_id', bidId);

  const estimateId = searchParams.get('estimate_id');
  if (estimateId) query = query.eq('estimate_id', estimateId);

  const proposalId = searchParams.get('proposal_id');
  if (proposalId) query = query.eq('proposal_id', proposalId);

  const type = searchParams.get('type');
  if (type && isDocumentType(type)) query = query.eq('type', type);

  const q = searchParams.get('q');
  if (q?.trim()) {
    // Escape PostgREST's or() delimiters before interpolating user input.
    const safe = q.trim().replace(/[,()\\]/g, ' ').slice(0, 100);
    query = query.or(`name.ilike.%${safe}%,project_name.ilike.%${safe}%`);
  }

  if (searchParams.get('archived') !== '1') query = query.is('archived_at', null);

  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ documents: data ?? [] });
}

// POST /api/documents — register a file that was just uploaded to storage.
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const body = await req.json();
  const { storage_path, name, bid_id, estimate_id, file_size } = body as Record<string, unknown>;

  if (typeof storage_path !== 'string' || !storage_path.trim()) {
    return NextResponse.json({ error: 'storage_path is required' }, { status: 400 });
  }
  // The bucket is namespaced by workspace; never let a row point outside it.
  if (!storage_path.startsWith(`${auth.workspaceId}/`)) {
    return NextResponse.json({ error: 'Invalid storage path' }, { status: 400 });
  }

  const filename = typeof name === 'string' && name.trim()
    ? name.trim().slice(0, 300)
    : storage_path.split('/').pop() ?? 'document';

  const type = isDocumentType(body.type) ? body.type : guessDocumentType(filename);

  const supabase = createServiceClient();

  // Only attach to a bid/estimate that belongs to this workspace.
  let bidId: string | null = null;
  if (typeof bid_id === 'string' && bid_id.trim()) {
    const { data: bid } = await supabase
      .from('bids').select('id').eq('id', bid_id).eq('workspace_id', auth.workspaceId).maybeSingle();
    if (!bid) return NextResponse.json({ error: 'Bid not found in this workspace' }, { status: 400 });
    bidId = bid.id;
  }

  let estimateId: string | null = null;
  if (typeof estimate_id === 'string' && estimate_id.trim()) {
    const { data: est } = await supabase
      .from('estimates').select('id').eq('id', estimate_id).eq('workspace_id', auth.workspaceId).maybeSingle();
    if (!est) return NextResponse.json({ error: 'Estimate not found in this workspace' }, { status: 400 });
    estimateId = est.id;
  }

  const { data, error } = await supabase
    .from('documents')
    .insert({
      workspace_id: auth.workspaceId,
      bid_id: bidId,
      estimate_id: estimateId,
      name: filename,
      type,
      storage_path,
      mime_type: mimeForFilename(filename),
      file_size: typeof file_size === 'number' && file_size > 0 ? Math.round(file_size) : null,
      uploaded_by: auth.user.id,
    })
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ document: data }, { status: 201 });
}
