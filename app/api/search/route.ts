import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { createServiceClient } from '@/lib/supabase/server';
import { searchPattern } from '@/lib/search-query.mjs';

type Hit = { href: string; title: string; subtitle: string; kind: string };

function place(city: string | null | undefined, state: string | null | undefined) {
  return [city, state].filter(Boolean).join(', ');
}

export async function GET(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const pattern = searchPattern(req.nextUrl.searchParams.get('q'));
  if (!pattern) return NextResponse.json({ results: [] });

  const supabase = createServiceClient();
  const workspaceId = auth.workspaceId!;
  const [byProject, byGc, estimates, companies] = await Promise.all([
    supabase
      .from('bids')
      .select('id, project_name, gc_name, city, state, status')
      .eq('workspace_id', workspaceId)
      .ilike('project_name', pattern)
      .limit(6),
    supabase
      .from('bids')
      .select('id, project_name, gc_name, city, state, status')
      .eq('workspace_id', workspaceId)
      .ilike('gc_name', pattern)
      .limit(6),
    supabase
      .from('estimates')
      .select('id, name')
      .eq('workspace_id', workspaceId)
      .ilike('name', pattern)
      .limit(4),
    supabase
      .from('companies')
      .select('id, name, city, state')
      .eq('workspace_id', workspaceId)
      .ilike('name', pattern)
      .limit(4),
  ]);

  const failed = [byProject, byGc, estimates, companies].find((result) => result.error);
  if (failed?.error) {
    console.error('[search]', failed.error.message);
    return NextResponse.json({ error: 'Search is unavailable right now.' }, { status: 500 });
  }

  const bids = new Map<string, Hit>();
  for (const row of [...(byProject.data ?? []), ...(byGc.data ?? [])]) {
    bids.set(row.id, {
      href: `/bids/${encodeURIComponent(row.id)}`,
      title: row.project_name,
      subtitle: [row.gc_name, place(row.city, row.state), row.status].filter(Boolean).join(' · '),
      kind: 'Bid',
    });
  }

  const results: Hit[] = [...bids.values()];
  for (const row of estimates.data ?? []) {
    results.push({
      href: `/estimates/${row.id}`,
      title: row.name,
      subtitle: 'Estimate',
      kind: 'Estimate',
    });
  }
  for (const row of companies.data ?? []) {
    results.push({
      href: '/crm',
      title: row.name,
      subtitle: place(row.city, row.state) || 'Company',
      kind: 'Company',
    });
  }

  return NextResponse.json({ results: results.slice(0, 8) });
}
