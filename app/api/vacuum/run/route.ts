import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { runVacuum } from '@/lib/vacuum/run';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const NGU_WORKSPACE = process.env.NGU_VACUUM_WORKSPACE_ID ?? null;

/**
 * POST /api/vacuum/run          — signed-in user, scoped to their workspace
 * GET  /api/vacuum/run          — cron entrypoint (worker.ts scheduled handler).
 *                                  Needs `Authorization: Bearer $CRON_SECRET` or
 *                                  `x-vacuum-secret: $NGU_VACUUM_SECRET`.
 *
 * ?dry=1 parses and scores without writing. Use it whenever a portal changes
 * its markup: a source reporting rawCount 0 means the parser broke, which is
 * very different from that portal having no open bids.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const dry = new URL(req.url).searchParams.get('dry') === '1';
  try {
    const summary = await runVacuum({ workspaceId: auth.workspaceId!, dryRun: dry });
    return NextResponse.json({ data: summary });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'vacuum failed' },
      { status: 500 },
    );
  }
}

function secretMatches(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  // Secrets come from headers only: query strings leak into access logs. There
  // is deliberately no `x-vercel-cron` shortcut — any caller can set a header.
  const bearer = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
  const authorized =
    secretMatches(bearer, process.env.CRON_SECRET) ||
    secretMatches(req.headers.get('x-vacuum-secret'), process.env.NGU_VACUUM_SECRET);
  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!NGU_WORKSPACE) {
    return NextResponse.json(
      { error: 'Set NGU_VACUUM_WORKSPACE_ID so the cron knows which workspace to write to' },
      { status: 500 },
    );
  }

  try {
    const summary = await runVacuum({
      workspaceId: NGU_WORKSPACE,
      dryRun: url.searchParams.get('dry') === '1',
    });
    return NextResponse.json({ data: summary });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : 'vacuum failed' },
      { status: 500 },
    );
  }
}
