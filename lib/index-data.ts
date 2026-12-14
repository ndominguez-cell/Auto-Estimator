import type { createServiceClient } from '@/lib/supabase/server';

type ServiceClient = ReturnType<typeof createServiceClient>;

export interface SeriesRow {
  code: string;
  label: string;
  category: string;
  unit: string | null;
  source: string;
  points: Array<{ period: string; value: number }>;
}

/**
 * Load index series with their points (ascending by period). Shared by the
 * charts route, the estimate escalation route, and the AI recommendations
 * assembler so they all read the same series consistently.
 */
export async function loadSeries(supabase: ServiceClient): Promise<SeriesRow[]> {
  const { data: indices, error: indicesError } = await supabase
    .from('material_indices')
    .select('id,code,label,category,unit,source')
    .eq('active', true);
  if (indicesError) throw new Error(indicesError.message);

  const byId = new Map((indices ?? []).map((i: any) => [i.id, i]));

  const { data: points, error: pointsError } = await supabase
    .from('material_index_points')
    .select('index_id,period,value')
    .order('period', { ascending: true });
  if (pointsError) throw new Error(pointsError.message);

  const pointsById = new Map<string, Array<{ period: string; value: number }>>();
  for (const p of points ?? []) {
    const list = pointsById.get(p.index_id) ?? [];
    list.push({ period: p.period as string, value: Number(p.value) });
    pointsById.set(p.index_id, list);
  }

  return (indices ?? []).map((i: any) => ({
    code: i.code,
    label: i.label,
    category: i.category,
    unit: i.unit,
    source: i.source,
    points: pointsById.get(i.id) ?? [],
  }));
}

/** Group series points by escalation category (the shape escalation math wants). */
export function pointsByCategory(series: SeriesRow[]): Record<string, Array<{ period: string; value: number }>> {
  const out: Record<string, Array<{ period: string; value: number }>> = {};
  for (const s of series) {
    // One series per category in the current catalog; if that ever changes,
    // prefer the series with more points.
    const existing = out[s.category];
    if (!existing || s.points.length > existing.length) out[s.category] = s.points;
  }
  return out;
}
