import { NextResponse } from 'next/server';
import { forbidNonWriter, requireUser } from '@/lib/auth';
import { buildImportedObservations, parseCostCsv } from '@/lib/cost-import.mjs';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 60;

/**
 * Import informal cost history (spreadsheet/email) into cost_observations so the
 * variance bands and parametric model have evidence to learn from.
 *
 * Body: { sourceRef: string, rows?: ImportRow[], csv?: string }
 * Either `rows` (already-parsed objects) or `csv` (raw CSV text) must be given.
 * Idempotent per sourceRef: re-importing the same file overwrites its rows.
 */
export async function POST(req: Request) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  let payload: any;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const sourceRef = typeof payload?.sourceRef === 'string' ? payload.sourceRef.trim() : '';
  const rows = Array.isArray(payload?.rows)
    ? payload.rows
    : typeof payload?.csv === 'string'
      ? parseCostCsv(payload.csv).rows
      : null;

  if (!sourceRef) return NextResponse.json({ error: 'sourceRef is required' }, { status: 400 });
  if (!rows) return NextResponse.json({ error: 'Provide either rows[] or csv' }, { status: 400 });

  const built = buildImportedObservations({
    workspaceId: auth.workspaceId!,
    createdBy: auth.user!.id,
    sourceRef,
    rows,
  });

  if (built.V > 0) {
    return NextResponse.json({
      error: 'Every imported row must be valid before evidence is saved',
      receipt: { contract: 'cost-evidence-import-v1', status: 'blocked', V: built.V, rowCount: built.rowCount, issues: built.issues },
    }, { status: 422 });
  }

  const supabase = createServiceClient();
  const { error: upsertError } = await supabase
    .from('cost_observations')
    .upsert(built.rows, { onConflict: 'workspace_id,observation_kind,source_name,source_ref,source_line_ref' });

  if (upsertError) return NextResponse.json({ error: upsertError.message }, { status: 500 });

  return NextResponse.json({
    receipt: {
      contract: 'cost-evidence-import-v1',
      status: 'imported',
      V: 0,
      sourceRef,
      imported: built.rows.length,
    },
  });
}
