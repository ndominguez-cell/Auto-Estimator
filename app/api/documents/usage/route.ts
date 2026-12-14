import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser } from '@/lib/auth';
import { projectUsedBytes } from '@/lib/storage-usage';
import { MAX_FILE_BYTES, MAX_PROJECT_BYTES } from '@/lib/upload-limits.mjs';

// GET /api/documents/usage?bid_id=… — how full one project's document folder is.
// Read-only; feeds the meter on the documents panel so a user sees the ceiling
// coming instead of meeting it as a failed upload halfway through a batch.
export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const bidId = new URL(req.url).searchParams.get('bid_id');
  const usage = await projectUsedBytes(createServiceClient(), auth.workspaceId!, bidId);

  return NextResponse.json({
    usedBytes: usage.failed ? null : usage.bytes,
    complete: usage.complete,
    maxProjectBytes: MAX_PROJECT_BYTES,
    maxFileBytes: MAX_FILE_BYTES,
  });
}
