import { NextResponse } from 'next/server';

import { isBackgroundTask, runBackgroundTask } from '@/lib/background-tasks';

export const dynamic = 'force-dynamic';

/**
 * Runs one background task to completion. Only the Cloudflare queue consumer
 * (worker.ts) calls this, in-process, with the cron secret; it is not a public
 * entry point.
 */
export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.get('authorization');
  if (!secret || authorization !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const task: unknown = await req.json().catch(() => null);
  if (!isBackgroundTask(task)) {
    return NextResponse.json({ error: 'Invalid task' }, { status: 400 });
  }

  await runBackgroundTask(task);
  return new NextResponse(null, { status: 204 });
}
