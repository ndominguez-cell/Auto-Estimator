import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { optimizeBid } from '@/lib/bid-optimizer.mjs';
import { buildProjectCashFlows, computeWacc, valuateProject } from '@/lib/dcf.mjs';
import { runReserveModel } from '@/lib/reserve.mjs';
import { estimateClassFromQuery, financeFromQuery, loadBidHistory, loadEstimateRiskContext, type ScurveShape } from '@/lib/risk-inputs';
import { createServiceClient } from '@/lib/supabase/server';

/**
 * The bid decision surface: what to bid, what it wins, and what it earns.
 *
 * Fuses the three models into one answer —
 *   cost distribution   (Monte Carlo reserve)
 *   win probability     (censored MLE on the workspace's own bid history)
 *   cash value          (DCF over the S-curve with retainage and payment lag)
 *
 * Read-only.
 *
 * Query params:
 *   price                 a specific bid price to evaluate alongside the optimum
 *   markup                markup over base cost defining the reference bid (default 0.12)
 *   months, shape, class, draws   as per the reserve route
 *   discountRate, retainagePct, paymentLagDays, retentionReleaseDays
 */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const url = new URL(req.url);
  const shape = (url.searchParams.get('shape') ?? 'front') as ScurveShape;
  const months = parseInt(url.searchParams.get('months') ?? '6', 10) || 6;

  const supabase = createServiceClient();
  const loaded = await loadEstimateRiskContext(supabase, auth.workspaceId!, params.id, { shape, months });
  if ('error' in loaded) return NextResponse.json({ error: loaded.error }, { status: loaded.status });

  const { context } = loaded;
  if (context.baseTotal <= 0) {
    return NextResponse.json({ status: 'no_total', reason: 'This estimate has no priced line items to model.' });
  }

  const finance = financeFromQuery(url);
  const scurvePoints = context.scurve?.points ?? [];

  // ---- 1. cost distribution ----
  // The pure model lives in a .mjs module, so its return type is inferred from
  // JSDoc as a union of every early-return shape. Narrow it once here, after
  // the status check, rather than sprinkling non-null assertions downstream.
  const reserve = runReserveModel({
    estimateId: params.id,
    workspaceId: auth.workspaceId!,
    lineItems: context.lineItems,
    observations: context.observations,
    pointsByCategory: context.indexPointsByCategory,
    scurvePoints,
    bidDate: context.bidDate ?? undefined,
    startDate: context.startDate ?? undefined,
    estimateClass: estimateClassFromQuery(url.searchParams.get('class')),
    draws: parseInt(url.searchParams.get('draws') ?? '20000', 10) || 20000,
  }) as any;
  if (reserve.status !== 'ok') return NextResponse.json(reserve);

  // ---- 2. bid history ----
  let history;
  try {
    history = await loadBidHistory(supabase, auth.workspaceId!);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to load bid history' }, { status: 500 });
  }

  // ---- 3. reference bid: what we would normally charge for this job ----
  const markupRaw = Number(url.searchParams.get('markup'));
  const markup = Number.isFinite(markupRaw) ? Math.min(1, Math.max(0, markupRaw)) : 0.12;
  const referenceBid = Number(context.estimate?.total_amount) > 0
    ? Number(context.estimate.total_amount)
    : context.baseTotal * (1 + markup);

  const optimizer = optimizeBid({
    referenceBid,
    costQuantileGrid: reserve.distribution.quantileGrid,
    expectedCost: reserve.distribution.mean,
    // The optimizer treats a missing cost basis as absent; the loader uses
    // null for it, so normalise before handing it over.
    history: history.map((h) => ({ ...h, referenceBid: h.referenceBid ?? undefined })),
    scurvePoints,
    startDate: context.startDate ?? undefined,
    discountRate: finance.discountRate,
    retainagePct: finance.retainagePct,
    paymentLagDays: finance.paymentLagDays,
    retentionReleaseDays: finance.retentionReleaseDays,
  });

  // ---- 4. full cash-flow valuation at the chosen price ----
  const priceParam = Number(url.searchParams.get('price'));
  const evaluatedPrice = Number.isFinite(priceParam) && priceParam > 0 ? priceParam : referenceBid;

  let valuation: any = { status: 'not_applicable', reason: 'no_start_date' };
  let cashFlows: any = null;
  if (context.startDate && scurvePoints.length) {
    cashFlows = buildProjectCashFlows({
      scurvePoints,
      total: evaluatedPrice,
      costTotal: reserve.distribution.mean,
      start: context.startDate,
      retainagePct: finance.retainagePct,
      paymentLagDays: finance.paymentLagDays,
      retentionReleaseDays: finance.retentionReleaseDays,
    });
    if (cashFlows.status === 'ok') {
      valuation = valuateProject(cashFlows, { discountRate: finance.discountRate });
    }
  }

  return NextResponse.json({
    status: 'ok',
    estimateId: params.id,
    project: {
      estimateName: context.estimate?.name ?? null,
      projectName: context.bid?.project_name ?? null,
      bidId: context.estimate?.bid_id ?? null,
    },
    baseCost: reserve.baseTotal,
    cost: {
      expected: reserve.distribution.mean,
      p50: reserve.distribution.percentiles.p50,
      p80: reserve.distribution.percentiles.p80,
      p90: reserve.distribution.percentiles.p90,
      coefficientOfVariation: reserve.distribution.coefficientOfVariation,
      quality: reserve.quality,
    },
    referenceBid,
    markup,
    optimizer,
    evaluated: {
      price: evaluatedPrice,
      valuation,
      schedule: cashFlows?.schedule ?? [],
      peakCashExposure: cashFlows?.peakCashExposure ?? null,
      retainageHeld: cashFlows?.retainageHeld ?? null,
    },
    finance,
    wacc: computeWacc({
      equityValue: 1,
      debtValue: 0,
      costOfEquity: finance.discountRate,
      inflationRate: 0.025,
    }),
    historyCount: history.length,
    linkedHistoryCount: history.filter((h) => h.referenceBid !== null).length,
    schedule: { shape, months, startDate: context.startDate, hasStartDate: Boolean(context.startDate) },
  });
}
