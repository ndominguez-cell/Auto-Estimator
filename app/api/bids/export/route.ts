import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { createServiceClient } from '@/lib/supabase/server';
import { getDaysLeft } from '@/lib/utils';
import { toCsv } from '@/lib/csv.mjs';

const TERMINAL = new Set(['Won', 'Lost', 'Declined']);

function effectiveStatus(status: string, due: string | null) {
  if (TERMINAL.has(status)) return status;
  const days = getDaysLeft(due);
  if (days !== null && days < 0) return 'Expired';
  return status;
}

export async function GET() {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  const { data, error } = await supabase
    .from('bids')
    .select('id, project_name, city, state, gc_name, bid_due_date, proposed_start_date, trades, our_bid_amount, status, source, archived_at')
    .eq('workspace_id', auth.workspaceId)
    .is('archived_at', null)
    .order('bid_due_date', { ascending: true, nullsFirst: false });

  if (error) {
    console.error('[bids export]', error.message);
    return NextResponse.json({ error: 'Could not export bids.' }, { status: 500 });
  }

  const rows = (data ?? []).map((bid) => [
    bid.id,
    bid.project_name,
    [bid.city, bid.state].filter(Boolean).join(', '),
    bid.gc_name ?? '',
    bid.bid_due_date ?? '',
    bid.proposed_start_date ?? '',
    Array.isArray(bid.trades) ? bid.trades.join('; ') : '',
    bid.our_bid_amount ?? '',
    effectiveStatus(bid.status, bid.bid_due_date),
    bid.source ?? '',
  ]);

  const csv = toCsv(
    ['Bid ID', 'Project', 'Location', 'GC', 'Bid due', 'Start', 'Trades', 'Our bid', 'Status', 'Source'],
    rows,
  );

  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="ngu-bids.csv"',
      'Cache-Control': 'no-store',
    },
  });
}
