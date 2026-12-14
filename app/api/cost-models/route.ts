import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { fitAllCers } from '@/lib/cer.mjs';
import { loadObservations } from '@/lib/cost-evidence';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * The parametric cost models (CERs) the workspace's own history currently
 * supports. Only groups with enough data and an adequate fit are returned, so
 * this doubles as an honest "what the model has learned" view.
 */
export async function GET() {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  let observations;
  try {
    observations = await loadObservations(supabase, auth.workspaceId!);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to load cost evidence' }, { status: 500 });
  }

  const models = fitAllCers(observations);
  return NextResponse.json({
    evidenceCount: observations.length,
    modelCount: models.length,
    models,
  });
}
