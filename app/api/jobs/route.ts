import { NextRequest, NextResponse } from 'next/server';

import { requireUser } from '@/lib/auth';
import {
  backgroundJobReceipt,
  planSearchJobAsBackgroundJob,
} from '@/lib/background-jobs.mjs';
import { BACKGROUND_JOB_FIELDS, type BackgroundJobRow } from '@/lib/jobs';
import { createServiceClient } from '@/lib/supabase/server';

// How far back finished work stays visible in the task tray.
const RECENT_WINDOW_MS = 30 * 60 * 1000;
const MAX_ROWS = 25;

const PLAN_SEARCH_FIELDS = [
  'id',
  'bid_id',
  'status',
  'result',
  'error_message',
  'created_at',
  'updated_at',
  'started_at',
  'finished_at',
].join(',');

interface Receipt {
  id: string;
  kind: string;
  status: string;
  created_at: string;
}

/**
 * Every long-running task for the caller's workspace: whatever is still
 * running, plus whatever finished recently. This is what lets the UI show
 * progress on any page and reconnect after a reload instead of losing the run.
 *
 * plan_search_jobs keeps its own table and route; it is folded in here so the
 * tray reflects all background work in one list.
 */
export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const workspaceId = auth.workspaceId!;
  const service = createServiceClient();
  const cutoff = new Date(Date.now() - RECENT_WINDOW_MS).toISOString();
  const kindFilter = req.nextUrl.searchParams.get('kind');
  const activeOnly = req.nextUrl.searchParams.get('active') === '1';

  let recentQuery = service
    .from('background_jobs')
    .select(BACKGROUND_JOB_FIELDS)
    .eq('workspace_id', workspaceId)
    .gte('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(MAX_ROWS);
  if (kindFilter) recentQuery = recentQuery.eq('kind', kindFilter);

  let activeQuery = service
    .from('background_jobs')
    .select(BACKGROUND_JOB_FIELDS)
    .eq('workspace_id', workspaceId)
    .in('status', ['queued', 'running'])
    .order('created_at', { ascending: false })
    .limit(MAX_ROWS);
  if (kindFilter) activeQuery = activeQuery.eq('kind', kindFilter);

  const includePlanSearch = !kindFilter || kindFilter === 'plan_search';
  const [recent, active, planSearch] = await Promise.all([
    recentQuery,
    activeQuery,
    includePlanSearch
      ? service
          .from('plan_search_jobs')
          .select(PLAN_SEARCH_FIELDS)
          .eq('workspace_id', workspaceId)
          .gte('created_at', cutoff)
          .order('created_at', { ascending: false })
          .limit(MAX_ROWS)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (recent.error) return NextResponse.json({ error: recent.error.message }, { status: 500 });

  const rows = new Map<string, BackgroundJobRow>();
  for (const row of [
    ...((active.data ?? []) as unknown as BackgroundJobRow[]),
    ...((recent.data ?? []) as unknown as BackgroundJobRow[]),
  ]) {
    rows.set(row.id, row);
  }

  const receipts: Receipt[] = Array.from(rows.values()).map((row) => backgroundJobReceipt(row));
  for (const row of (planSearch.data ?? []) as unknown as Record<string, unknown>[]) {
    receipts.push(backgroundJobReceipt(planSearchJobAsBackgroundJob(row)));
  }

  const jobs = receipts
    .filter((job) => (activeOnly ? job.status === 'queued' || job.status === 'running' : true))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, MAX_ROWS);

  return NextResponse.json({ jobs });
}
