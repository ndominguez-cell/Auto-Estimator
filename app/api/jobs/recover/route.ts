import { NextResponse } from 'next/server';

import { recoverFailedUploadJobs } from '@/lib/accepted-upload-cleanup';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 300;
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.get('authorization');
  if (!secret || authorization !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const recovered = await recoverFailedUploadJobs(createServiceClient(), 20);
    return NextResponse.json(recovered);
  } catch (error) {
    console.error('[jobs/recover] recovery failed:', error);
    return NextResponse.json({ error: 'Background job recovery failed' }, { status: 500 });
  }
}
