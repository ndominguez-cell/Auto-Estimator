import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { requireUser } from '@/lib/auth';

export const dynamic = 'force-dynamic';

/**
 * POST /api/vacuum/promote  { id: "<discovered_projects.id>" }
 *
 * Copies a discovered project into public.bids as a real pursuit. This is the
 * only path from machine-owned staging into the curated table, and it is
 * deliberately a human action.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;
  if (auth.role === 'viewer') {
    return NextResponse.json({ error: 'Viewers cannot promote bids' }, { status: 403 });
  }

  const { id } = await req.json();
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 });

  const supabase = createServiceClient();

  const { data: dp, error: readErr } = await supabase
    .from('discovered_projects')
    .select('*')
    .eq('id', id)
    .eq('workspace_id', auth.workspaceId)   // never trust an id alone
    .maybeSingle();

  if (readErr) return NextResponse.json({ error: readErr.message }, { status: 500 });
  if (!dp) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  if (dp.promoted_bid_id) {
    return NextResponse.json({ data: { bid_id: dp.promoted_bid_id, already: true } });
  }

  // Match the existing BID-YYYY-NNN id convention.
  const year = new Date().getFullYear();
  const { count } = await supabase
    .from('bids')
    .select('id', { count: 'exact', head: true })
    .eq('workspace_id', auth.workspaceId)
    .like('id', `BID-${year}-%`);
  const bidId = `BID-${year}-${String((count ?? 0) + 1).padStart(3, '0')}`;

  const discoveredOn = (dp.first_seen_at as string)?.slice(0, 10) ?? '';
  const provenance = `Discovered ${discoveredOn} via ${dp.primary_source} — ${dp.primary_source_url}`;

  const { data: bid, error: insErr } = await supabase
    .from('bids')
    .insert({
      id: bidId,
      workspace_id: auth.workspaceId,
      project_name: dp.project_name,
      address: dp.address,
      city: dp.city,
      state: dp.state ?? 'TX',
      bid_due_date: dp.bid_due_date,
      bid_due_time: dp.bid_due_time,
      scope: dp.scope_summary,
      trades: dp.trades ?? [],
      plans_link: dp.docs_url,
      submit_to: dp.owner_name,
      source: 'Vacuum',
      status: 'New',
      notes: [dp.notes, provenance].filter(Boolean).join('\n\n'),
    })
    .select()
    .single();

  if (insErr) return NextResponse.json({ error: insErr.message }, { status: 400 });

  await supabase
    .from('discovered_projects')
    .update({ triage_status: 'promoted', promoted_bid_id: bidId })
    .eq('id', id)
    .eq('workspace_id', auth.workspaceId);

  await supabase.from('bid_activity').insert({
    bid_id: bidId,
    user_id: auth.user!.id,
    type: 'note',
    content: `Promoted from Project Vacuum (fit score ${dp.fit_score}). ${provenance}`,
    metadata: { discovered_project_id: id, fit_breakdown: dp.fit_breakdown },
  });

  return NextResponse.json({ data: { bid_id: bidId, bid } }, { status: 201 });
}

/** PATCH — triage without promoting: reviewed / pursuing / ignored. */
export async function PATCH(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const { id, triage_status } = await req.json();
  const allowed = ['new', 'reviewed', 'pursuing', 'ignored'];
  if (!id || !allowed.includes(triage_status)) {
    return NextResponse.json({ error: 'id and a valid triage_status are required' }, { status: 400 });
  }

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from('discovered_projects')
    .update({ triage_status })
    .eq('id', id)
    .eq('workspace_id', auth.workspaceId)
    .select()
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json({ data });
}
