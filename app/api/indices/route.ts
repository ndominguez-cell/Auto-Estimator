import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { loadSeries } from '@/lib/index-data';
import { latestPoint, pctChange } from '@/lib/material-index.mjs';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * Material price index series for the Cost Intelligence charts. Read-only,
 * authenticated. Returns each series' points plus a 12-month trend summary.
 */
export async function GET() {
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const supabase = createServiceClient();
  let series;
  try {
    series = await loadSeries(supabase);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to load indices' }, { status: 500 });
  }

  const now = new Date();
  const yearAgo = new Date(now.getTime());
  yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);

  const payload = series.map((s) => {
    const latest = latestPoint(s.points);
    return {
      code: s.code,
      label: s.label,
      category: s.category,
      unit: s.unit,
      source: s.source,
      latest,
      yoyPct: pctChange(s.points, yearAgo.toISOString().slice(0, 10), now.toISOString().slice(0, 10)),
      points: s.points,
    };
  });

  const synced = payload.some((p) => p.latest);
  return NextResponse.json({
    synced,
    indices: payload,
  });
}
