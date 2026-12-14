import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/server';
import DiscoveredTable from './DiscoveredTable';
import type { DiscoveredProject } from '@/lib/types';

export const dynamic = 'force-dynamic';

export default async function DiscoveredPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  const { data: membership } = await supabase
    .from('workspace_members')
    .select('workspace_id')
    .eq('user_id', user?.id ?? '')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  const workspaceId = membership?.workspace_id as string | undefined;

  let projects: DiscoveredProject[] = [];
  let lastRun: { id: string; finished_at: string | null; blocked_sources: unknown } | null = null;

  if (workspaceId) {
    const svc = createServiceClient();
    const [{ data: rows }, { data: runs }] = await Promise.all([
      svc.from('discovered_projects')
        .select('*')
        .eq('workspace_id', workspaceId)
        .not('triage_status', 'in', '("ignored","promoted","expired")')
        .order('urgent', { ascending: false })
        .order('fit_score', { ascending: false })
        .order('bid_due_date', { ascending: true, nullsFirst: false })
        .limit(300),
      svc.from('vacuum_runs')
        .select('id, finished_at, blocked_sources')
        .eq('workspace_id', workspaceId)
        .order('started_at', { ascending: false })
        .limit(1),
    ]);
    projects = (rows ?? []) as DiscoveredProject[];
    lastRun = runs?.[0] ?? null;
  }

  return <DiscoveredTable projects={projects} lastRun={lastRun} />;
}
