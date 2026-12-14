import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';
import { buildDocumentPath } from '@/lib/documents';
import { projectUsedBytes } from '@/lib/storage-usage';
import { checkUpload, MAX_FILE_BYTES, MAX_PROJECT_BYTES } from '@/lib/upload-limits.mjs';

// POST /api/documents/presign — signed upload URL for a library upload.
// Mirrors /api/estimates/presign but does not require a bid.
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const { filename, bidId, size } = await req.json();
  if (typeof filename !== 'string' || !filename.trim()) {
    return NextResponse.json({ error: 'filename is required' }, { status: 400 });
  }

  // The size is required: it is what the project ceiling is checked against,
  // and an optional field would be a bypass rather than a limit.
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
    return NextResponse.json({ error: 'size (bytes) is required' }, { status: 400 });
  }

  const serviceClient = createServiceClient();

  // An unvalidated bid id is a new storage folder, and therefore a fresh
  // 1000MB allowance, for any string a client cares to send — the cap only
  // means something if the project it meters is real. Matches the same check
  // POST /api/documents already makes before attaching a document to a bid.
  let bid: string | null = null;
  if (typeof bidId === 'string' && bidId.trim()) {
    const { data: found } = await serviceClient
      .from('bids')
      .select('id')
      .eq('id', bidId)
      .eq('workspace_id', auth.workspaceId)
      .maybeSingle();
    if (!found) return NextResponse.json({ error: 'Bid not found in this workspace' }, { status: 400 });
    bid = found.id;
  }

  // 100MB per file, 1,000MB per project — enforced before an upload URL
  // exists, so the browser cannot talk its way past the ceiling. A storage
  // listing that fails is not treated as a full project; the bucket's own
  // per-file limit still holds.
  const usage = await projectUsedBytes(serviceClient, auth.workspaceId!, bid);

  // A listing that errored tells us nothing, so it must not block real work —
  // the per-file limit and the bucket's own ceiling still apply. A listing that
  // was TRUNCATED is different: the total is a lower bound, so treating it as
  // room to spare is how a cap silently stops holding.
  const scope = bid ? 'This project' : 'Your unfiled documents';
  const verdict = usage.failed
    ? checkUpload({ fileBytes: size, usedBytes: 0, fileName: filename, scope })
    : checkUpload({ fileBytes: size, usedBytes: usage.bytes, fileName: filename, scope });

  if (!verdict.ok) {
    return NextResponse.json(
      {
        error: verdict.message,
        reason: verdict.reason,
        usedBytes: usage.bytes,
        maxFileBytes: MAX_FILE_BYTES,
        maxProjectBytes: MAX_PROJECT_BYTES,
      },
      { status: 413 },
    );
  }

  if (!usage.complete && !usage.failed) {
    return NextResponse.json(
      {
        error:
          `${scope} holds too many files to measure against its size limit. ` +
          'Delete documents you no longer need, or split the work across projects.',
        reason: 'project',
      },
      { status: 413 },
    );
  }

  const path = buildDocumentPath(auth.workspaceId!, bid, filename);

  const { data, error } = await serviceClient.storage.from('documents').createSignedUploadUrl(path);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ signedUrl: data.signedUrl, path, token: data.token });
}
