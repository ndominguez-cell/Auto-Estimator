import { NextResponse } from 'next/server';

import { requireUser } from '@/lib/auth';
import { backgroundJobReceipt } from '@/lib/background-jobs.mjs';
import { BACKGROUND_JOB_FIELDS, type BackgroundJobRow } from '@/lib/jobs';
import { createServiceClient } from '@/lib/supabase/server';

/** A single job receipt, for a page that is following one specific task. */
export async function GET(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const service = createServiceClient();
  const { data, error } = await service
    .from('background_jobs')
    .select(BACKGROUND_JOB_FIELDS)
    .eq('workspace_id', auth.workspaceId!)
    .eq('id', params.id)
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ job: null }, { status: 404 });

  return NextResponse.json({ job: backgroundJobReceipt(data as unknown as BackgroundJobRow) });
}
