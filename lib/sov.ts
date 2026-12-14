import { createServiceClient } from '@/lib/supabase/server';
import { computePayApplication, type PayAppInput, type SovLine } from '@/lib/sov-math';

/**
 * Server-side loader for everything a schedule of values needs to be computed:
 * its lines, its change orders, and every application (so column D and line 7
 * can be derived rather than stored).
 */
export async function loadSovContext(
  supabase: ReturnType<typeof createServiceClient>,
  sovId: string,
  workspaceId: string
) {
  const { data: sov } = await supabase
    .from('schedule_of_values')
    .select('*')
    .eq('id', sovId)
    .eq('workspace_id', workspaceId)
    .maybeSingle();
  if (!sov) return null;

  const [{ data: lines }, { data: changeOrders }, { data: apps }] = await Promise.all([
    supabase.from('sov_line_items').select('*').eq('sov_id', sovId).order('sort_order'),
    supabase.from('change_orders').select('*').eq('sov_id', sovId).order('co_number'),
    supabase.from('pay_applications').select('*').eq('sov_id', sovId).order('application_no'),
  ]);

  const appIds = (apps ?? []).map(a => a.id);
  const { data: allLines } = appIds.length
    ? await supabase.from('pay_app_lines').select('*').in('pay_app_id', appIds)
    : { data: [] as Array<Record<string, unknown>> };

  const entriesByApp = new Map<string, PayAppInput['entries']>();
  for (const row of (allLines ?? []) as Array<{
    pay_app_id: string; sov_line_id: string; this_period: number; stored_materials: number;
    retainage_released?: number | null;
  }>) {
    const list = entriesByApp.get(row.pay_app_id) ?? [];
    list.push({
      sov_line_id: row.sov_line_id,
      this_period: Number(row.this_period),
      stored_materials: Number(row.stored_materials),
      retainage_released: Number(row.retainage_released ?? 0),
    });
    entriesByApp.set(row.pay_app_id, list);
  }

  const applications = (apps ?? []).map(a => ({
    ...a,
    input: {
      application_no: a.application_no,
      retainage_pct: Number(a.retainage_pct),
      entries: entriesByApp.get(a.id) ?? [],
    } as PayAppInput,
  }));

  return {
    sov,
    lines: (lines ?? []) as unknown as SovLine[],
    changeOrders: (changeOrders ?? []) as Array<{ id: string; amount: number; status: string; co_number: string; description: string; approved_at: string | null }>,
    applications,
  };
}

/** Compute one application from a loaded context. */
export function computeFromContext(
  ctx: NonNullable<Awaited<ReturnType<typeof loadSovContext>>>,
  applicationId: string
) {
  const target = ctx.applications.find(a => a.id === applicationId);
  if (!target) return null;

  return computePayApplication(
    ctx.lines,
    target.input,
    ctx.applications.filter(a => a.id !== applicationId).map(a => a.input),
    ctx.changeOrders,
    Number(ctx.sov.original_contract_sum)
  );
}
