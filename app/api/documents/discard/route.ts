import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser, forbidNonWriter } from '@/lib/auth';

// POST /api/documents/discard — remove files an aborted upload left behind.
//
// The estimating flows upload a whole selection before handing the paths to the
// background takeoff, so a failure partway through (a 413 on the next file, a
// dropped connection) used to strand everything already uploaded: no document
// row is ever written for it, so it is invisible in the library, cannot be
// deleted through the UI, and counts against the project's size limit forever.
//
// Only ever deletes objects that are (a) inside the caller's workspace prefix
// and (b) not referenced by any documents row — a registered file is somebody's
// plan set, never garbage to collect.
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const { paths } = await req.json();
  if (!Array.isArray(paths) || paths.length === 0) {
    return NextResponse.json({ discarded: 0 });
  }

  const prefix = `${auth.workspaceId}/`;
  const mine = paths
    .filter((p): p is string => typeof p === 'string' && p.startsWith(prefix))
    .slice(0, 500);
  if (!mine.length) return NextResponse.json({ discarded: 0 });

  const supabase = createServiceClient();

  // Claim and reference-check in one transaction. The documents trigger takes
  // the same per-path lock, so registration either commits first (and wins) or
  // sees the durable tombstone and cannot point at an object we are deleting.
  const { data: rows, error: claimError } = await supabase.rpc('claim_document_discards', {
    p_workspace_id: auth.workspaceId,
    p_paths: mine,
  });
  if (claimError) return NextResponse.json({ error: claimError.message }, { status: 500 });
  const remove = (rows ?? []).map((row: { storage_path: string }) => row.storage_path);
  if (!remove.length) return NextResponse.json({ discarded: 0 });

  const { error } = await supabase.storage.from('documents').remove(remove);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ discarded: remove.length });
}
