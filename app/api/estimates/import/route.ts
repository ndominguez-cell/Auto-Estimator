import { NextRequest, NextResponse } from 'next/server';
import { forbidNonWriter, requireUser } from '@/lib/auth';
import { createClient, createServiceClient } from '@/lib/supabase/server';
import {
  IMPORT_MAX_BODY_BYTES,
  normalizeSubscriptionImport,
} from '@/lib/subscription-import.mjs';

export const maxDuration = 30;

class BodyTooLarge extends Error {}

// These SQLSTATEs are raised by the import RPC before a successful commit and
// are therefore safe to present as definitive client/domain rejections. Any
// unknown PostgREST/Supabase error remains ambiguous and must retain the
// idempotency key for replay.
const DEFINITIVE_IMPORT_ERROR_CODES = new Set(['22023', '23503', '42501', '55000']);

async function readBoundedJson(req: NextRequest): Promise<unknown> {
  const length = Number(req.headers.get('content-length'));
  if (Number.isFinite(length) && length > IMPORT_MAX_BODY_BYTES) throw new BodyTooLarge();
  const reader = req.body?.getReader();
  if (!reader) throw new SyntaxError('empty body');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > IMPORT_MAX_BODY_BYTES) {
        await reader.cancel();
        throw new BodyTooLarge();
      }
      chunks.push(value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch (error) {
    try { await reader.cancel(); } catch { /* already closed */ }
    throw error;
  }
}

type ImportDocument = {
  storage_path: string;
  name: string;
  mime_type: string;
  file_size: number;
};


function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

function semanticallyEqual(a: unknown, b: unknown) {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await readBoundedJson(req);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return NextResponse.json({ error: 'Request body is too large' }, { status: 413 });
    }
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Import body must be an object' }, { status: 400 });
  }
  const raw = body as Record<string, unknown>;
  const bidId = typeof raw.bid_id === 'string' && raw.bid_id.trim() ? raw.bid_id.trim() : null;
  const documents = raw.documents;
  const idempotencyKey = raw.idempotency_key;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) {
    return NextResponse.json({ error: 'A valid idempotency_key UUID is required' }, { status: 400 });
  }

  const service = createServiceClient();

  let normalized: ReturnType<typeof normalizeSubscriptionImport>;
  try {
    normalized = normalizeSubscriptionImport({
      estimate: raw.estimate,
      workspaceId: auth.workspaceId!,
      userId: auth.user!.id,
      bidId,
      documents,
    });

  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Invalid subscription takeoff' },
      { status: 400 },
    );
  }

  // Use the caller's authenticated client. The function rechecks auth.uid(),
  // workspace membership and writer role inside the same transaction.
  const supabase = await createClient();
  const { data: imported, error } = await supabase.rpc('import_subscription_estimate', {
    p_workspace_id: auth.workspaceId,
    p_idempotency_key: idempotencyKey,
    p_bid_id: bidId,
    p_estimate: normalized.estimate,
    p_trades: normalized.trades,
    p_takeoff: normalized.takeoff,
    p_documents: normalized.documents,
  });
  if (error) {
    const conflict = error.code === '23505' || /idempotency key/i.test(error.message);
    const definitive = DEFINITIVE_IMPORT_ERROR_CODES.has(error.code ?? '');
    return NextResponse.json(
      { error: error.message },
      { status: conflict ? 409 : definitive ? 400 : 500 },
    );
  }

  const estimateId = imported?.estimate_id;
  if (typeof estimateId !== 'string') {
    return NextResponse.json({ error: 'Import completed without an estimate id' }, { status: 500 });
  }

  // Read back the exact target. JSONB comparisons are canonical/semantic, not
  // JSON.stringify key-order comparisons.
  const [{ data: estimate }, { data: savedDocuments }] = await Promise.all([
    service.from('estimates').select('id, workspace_id, trades, line_items, takeoff')
      .eq('id', estimateId).eq('workspace_id', auth.workspaceId).maybeSingle(),
    service.from('documents').select('storage_path').eq('estimate_id', estimateId)
      .eq('workspace_id', auth.workspaceId),
  ]);
  const savedPaths = (savedDocuments ?? []).map(row => row.storage_path).sort();
  const expectedPaths = normalized.documents.map((doc: ImportDocument) => doc.storage_path).sort();
  if (!estimate || !semanticallyEqual(estimate.trades, normalized.trades)
      || !semanticallyEqual(estimate.line_items, normalized.estimate.line_items)
      || !semanticallyEqual(estimate.takeoff, normalized.takeoff)
      || !semanticallyEqual(savedPaths, expectedPaths)) {
    return NextResponse.json({ error: 'Imported estimate could not be verified' }, { status: 500 });
  }

  const reused = imported?.reused === true;
  return NextResponse.json({ estimate_id: estimateId, status: 'Draft', reused }, { status: reused ? 200 : 201 });
}
