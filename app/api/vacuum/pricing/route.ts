import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { ingestTxdotBidTabs } from '@/lib/vacuum/txdot';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/**
 * POST /api/vacuum/pricing?dry=1&months=24
 * Pulls TxDOT low-bid unit prices for the San Antonio + Austin districts
 * into cost_observations as 'public_bid_price' evidence.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const url = new URL(req.url);
  const months = Number(url.searchParams.get('months') ?? 24);
  const since = new Date(Date.now() - months * 30 * 86_400_000).toISOString().slice(0, 10);

  try {
    const summary = await ingestTxdotBidTabs({
      workspaceId: auth.workspaceId!,
      since,
      dryRun: url.searchParams.get('dry') === '1',
    });
    return NextResponse.json({ data: summary });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'ingest failed' },
      { status: 500 },
    );
  }
}
