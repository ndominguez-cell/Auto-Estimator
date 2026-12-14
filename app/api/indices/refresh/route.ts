import { NextResponse } from 'next/server';
import { forbidNonWriter, requireUser } from '@/lib/auth';
import { fetchBlsSeries, fetchEiaDiesel, type IndexPoint } from '@/lib/index-sources';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 120;

const HISTORY_YEARS = 4; // pull a few years so escalation windows and trend charts have context

interface CatalogRow {
  id: string;
  code: string;
  source: string;
  source_series_id: string | null;
}

/**
 * Refresh material price index points from their public sources (BLS / EIA).
 *
 * Auth: an authenticated workspace writer, OR a scheduled request carrying
 * `Authorization: Bearer $CRON_SECRET` (the Worker cron issues GET with this
 * header). The data is global public-market reference data, so no workspace
 * scoping applies to the write itself. POST and GET share one handler so both a
 * manual "Sync now" button and the cron can drive it.
 */
export async function POST(req: Request) {
  return refresh(req);
}

export async function GET(req: Request) {
  return refresh(req);
}

async function refresh(req: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get('authorization');
  const isCron = Boolean(cronSecret) && authHeader === `Bearer ${cronSecret}`;

  if (!isCron) {
    const auth = await requireUser();
    if (auth.error) return auth.error;
    const denied = forbidNonWriter(auth.role);
    if (denied) return denied;
  }

  const supabase = createServiceClient();
  const { data: catalog, error: catalogError } = await supabase
    .from('material_indices')
    .select('id,code,source,source_series_id')
    .eq('active', true);

  if (catalogError) return NextResponse.json({ error: catalogError.message }, { status: 500 });
  const rows = (catalog ?? []) as CatalogRow[];

  const now = new Date();
  const endYear = now.getUTCFullYear();
  const startYear = endYear - HISTORY_YEARS;

  // BLS: batch every BLS-sourced series in one request.
  const blsRows = rows.filter((r) => r.source === 'BLS_PPI' && r.source_series_id);
  const blsResults = await fetchBlsSeries(
    blsRows.map((r) => r.source_series_id as string),
    startYear,
    endYear,
    process.env.BLS_API_KEY
  );

  const series: Array<{ code: string; status: string; count: number; message?: string; pending: { indexId: string; points: IndexPoint[] } }> = [];

  for (const row of blsRows) {
    const result = blsResults[row.source_series_id as string] ?? { status: 'empty', points: [], message: 'no response' };
    series.push({ code: row.code, status: result.status, count: result.points.length, message: result.message, pending: { indexId: row.id, points: result.points } });
  }

  // EIA: one call per diesel series (there is only one today).
  for (const row of rows.filter((r) => r.source === 'EIA')) {
    const result = await fetchEiaDiesel(row.source_series_id ?? 'diesel', startYear, process.env.EIA_API_KEY);
    series.push({ code: row.code, status: result.status, count: result.points.length, message: result.message, pending: { indexId: row.id, points: result.points } });
  }

  // Persist everything that came back, one upsert per series.
  let upserted = 0;
  const errors: Array<{ code: string; error: string }> = [];
  for (const s of series) {
    if (s.pending.points.length === 0) continue;
    const payload = s.pending.points.map((p) => ({
      index_id: s.pending.indexId,
      period: p.period,
      value: p.value,
      source_ref: p.sourceRef,
    }));
    const { error } = await supabase
      .from('material_index_points')
      .upsert(payload, { onConflict: 'index_id,period' });
    if (error) errors.push({ code: s.code, error: error.message });
    else upserted += payload.length;
  }

  return NextResponse.json({
    receipt: {
      contract: 'material-index-refresh-v1',
      status: errors.length ? 'partial' : 'ok',
      trigger: isCron ? 'cron' : 'user',
      window: { startYear, endYear },
      pointsUpserted: upserted,
      series: series.map((s) => ({ code: s.code, source_status: s.status, points: s.count, message: s.message })),
      errors,
    },
  });
}
