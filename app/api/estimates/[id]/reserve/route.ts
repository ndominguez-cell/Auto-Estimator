import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { reserveDrawdown, runReserveModel, ESTIMATE_CLASSES } from '@/lib/reserve.mjs';
import { estimateClassFromQuery, loadEstimateRiskContext, type ScurveShape } from '@/lib/risk-inputs';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * Probabilistic cost reserve for one estimate.
 *
 * Returns the full distribution of final cost and the contingency implied at
 * each confidence level, plus an exact variance decomposition showing where
 * the risk comes from. Read-only — nothing is written; adopting a reserve is a
 * separate, explicit action.
 *
 * Query params:
 *   class     class1..class5   AACE estimate class (default class2, hard bid)
 *   months    1-60             schedule duration for the S-curve (default 6)
 *   shape     linear|even|front|back
 *   draws     2000-200000      Monte Carlo sample size (default 20000)
 *   project   0-0.9            project-wide correlation loading
 *   trade     0-0.9            same-trade correlation loading
 *   regional  0|1              include the regional risk register (default 1)
 *   disable   comma-separated risk ids to exclude
 */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const url = new URL(req.url);
  const shape = (url.searchParams.get('shape') ?? 'even') as ScurveShape;
  const months = parseInt(url.searchParams.get('months') ?? '6', 10) || 6;

  const supabase = createServiceClient();
  const loaded = await loadEstimateRiskContext(supabase, auth.workspaceId!, params.id, { shape, months });
  if ('error' in loaded) return NextResponse.json({ error: loaded.error }, { status: loaded.status });

  const { context } = loaded;
  if (context.baseTotal <= 0) {
    return NextResponse.json({ status: 'no_total', reason: 'This estimate has no priced line items to model.' });
  }

  const estimateClass = estimateClassFromQuery(url.searchParams.get('class'));
  const draws = parseInt(url.searchParams.get('draws') ?? '20000', 10) || 20000;
  const disabled = (url.searchParams.get('disable') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const correlationParam = (key: string, fallback: number) => {
    const raw = url.searchParams.get(key);
    const parsed = raw === null ? NaN : Number(raw);
    return Number.isFinite(parsed) ? Math.min(0.9, Math.max(0, parsed)) : fallback;
  };

  // Narrowed once here: the .mjs model's inferred type is the union of all its
  // early-return shapes, which TypeScript cannot discriminate on `status`.
  const model = runReserveModel({
    estimateId: params.id,
    workspaceId: auth.workspaceId!,
    lineItems: context.lineItems,
    observations: context.observations,
    pointsByCategory: context.indexPointsByCategory,
    scurvePoints: context.scurve?.points ?? [],
    bidDate: context.bidDate ?? undefined,
    startDate: context.startDate ?? undefined,
    estimateClass,
    draws,
    correlation: { project: correlationParam('project', 0.25), trade: correlationParam('trade', 0.3) },
    includeRegionalRisks: url.searchParams.get('regional') !== '0',
    riskSettings: { disabled },
  }) as any;

  if (model.status !== 'ok') return NextResponse.json(model);

  return NextResponse.json({
    ...model,
    drawdown: model.recommended ? reserveDrawdown(context.scurve?.points ?? [], model.recommended.reserve) : [],
    estimateClasses: Object.values(ESTIMATE_CLASSES),
    schedule: {
      shape,
      months,
      startDate: context.startDate,
      hasStartDate: Boolean(context.startDate),
    },
    project: {
      estimateName: context.estimate?.name ?? null,
      projectName: context.bid?.project_name ?? null,
    },
  });
}
