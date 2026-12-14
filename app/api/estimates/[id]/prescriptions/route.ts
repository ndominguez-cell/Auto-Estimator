import { NextResponse } from 'next/server';
import { forbidNonWriter, requireUser } from '@/lib/auth';
import { optimizeBid } from '@/lib/bid-optimizer.mjs';
import { chatJson } from '@/lib/ai/openrouter';
import { workspaceAiModel } from '@/lib/ai-model-settings';
import { buildPrescriptions, PRESCRIPTIONS_SCHEMA, PRESCRIPTIONS_SYSTEM_PROMPT } from '@/lib/prescriptions.mjs';
import { enforceRateLimit, RATE_PRESETS } from '@/lib/ratelimit';
import { runReserveModel } from '@/lib/reserve.mjs';
import {
  estimateClassFromQuery,
  financeFromQuery,
  loadBidHistory,
  loadEstimateRiskContext,
  type ScurveShape,
} from '@/lib/risk-inputs';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 60;

/**
 * Actions worth taking on this bid, each priced by the models.
 *
 * GET  — the deterministic packet only. Free, fast, no AI call. This is what
 *        the page loads on open, so the numbers are always there even if the
 *        AI narration is never requested.
 * POST — the same packet, plus an AI brief that prioritises and explains it.
 *        The model may only cite figures from the packet; it computes nothing.
 *
 * Splitting the two matters: the dollar figures are the product, and they must
 * not depend on a model call succeeding, being in budget, or being trusted.
 */

async function assemble(req: Request, estimateId: string, workspaceId: string) {
  const url = new URL(req.url);
  const shape = (url.searchParams.get('shape') ?? 'front') as ScurveShape;
  const months = parseInt(url.searchParams.get('months') ?? '6', 10) || 6;

  const supabase = createServiceClient();
  const loaded = await loadEstimateRiskContext(supabase, workspaceId, estimateId, { shape, months });
  if ('error' in loaded) return { error: loaded.error, status: loaded.status } as const;

  const { context } = loaded;
  if (context.baseTotal <= 0) {
    return { empty: { status: 'no_total', reason: 'This estimate has no priced line items to model.' } } as const;
  }

  const finance = financeFromQuery(url);
  const scurvePoints = context.scurve?.points ?? [];

  const reserveInput = {
    estimateId,
    workspaceId,
    lineItems: context.lineItems,
    observations: context.observations,
    pointsByCategory: context.indexPointsByCategory,
    scurvePoints,
    bidDate: context.bidDate ?? undefined,
    startDate: context.startDate ?? undefined,
    estimateClass: estimateClassFromQuery(url.searchParams.get('class')),
    draws: parseInt(url.searchParams.get('draws') ?? '20000', 10) || 20000,
  };

  const baselineReserve = runReserveModel(reserveInput) as any;
  if (baselineReserve.status !== 'ok') return { empty: baselineReserve } as const;

  let history: Awaited<ReturnType<typeof loadBidHistory>> = [];
  try {
    history = await loadBidHistory(supabase, workspaceId);
  } catch {
    // The cost-side levers do not need bid history; carry on without it rather
    // than failing the whole request.
    history = [];
  }

  const markupRaw = Number(url.searchParams.get('markup'));
  const markup = Number.isFinite(markupRaw) ? Math.min(1, Math.max(0, markupRaw)) : 0.12;
  const priceParam = Number(url.searchParams.get('price'));
  const referenceBid = Number(context.estimate?.total_amount) > 0
    ? Number(context.estimate.total_amount)
    : context.baseTotal * (1 + markup);
  const currentPrice = Number.isFinite(priceParam) && priceParam > 0 ? priceParam : referenceBid;

  const optimizer = optimizeBid({
    referenceBid,
    costQuantileGrid: baselineReserve.distribution.quantileGrid,
    expectedCost: baselineReserve.distribution.mean,
    history: history.map((h) => ({ ...h, referenceBid: h.referenceBid ?? undefined })),
    scurvePoints,
    startDate: context.startDate ?? undefined,
    discountRate: finance.discountRate,
    retainagePct: finance.retainagePct,
    paymentLagDays: finance.paymentLagDays,
    retentionReleaseDays: finance.retentionReleaseDays,
  });

  const packet = buildPrescriptions({
    reserveInput,
    baselineReserve,
    optimizer,
    scurvePoints,
    startDate: context.startDate,
    scheduleMonths: months,
    scheduleShape: shape,
    currentPrice,
    finance,
  }) as any;

  return {
    packet,
    meta: {
      projectName: context.bid?.project_name ?? null,
      estimateName: context.estimate?.name ?? null,
      historyCount: history.length,
      evidenceGrade: baselineReserve.quality?.grade ?? null,
      hasStartDate: Boolean(context.startDate),
    },
  } as const;
}

export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;

  const result = await assemble(req, params.id, auth.workspaceId!);
  if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
  if ('empty' in result) return NextResponse.json(result.empty);

  return NextResponse.json({ ...result.packet, meta: result.meta, brief: null });
}

export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const auth = await requireUser();
  if (auth.error) return auth.error;
  const denied = forbidNonWriter(auth.role);
  if (denied) return denied;

  const supabase = createServiceClient();
  const limited = await enforceRateLimit(supabase, {
    userId: auth.user!.id,
    workspaceId: auth.workspaceId,
    route: 'estimate-prescriptions',
    rules: RATE_PRESETS.lightAI,
  });
  if (limited) return limited;

  const result = await assemble(req, params.id, auth.workspaceId!);
  if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status });
  if ('empty' in result) return NextResponse.json(result.empty);

  const { packet, meta } = result;

  // Nothing to brief on — do not spend a model call inventing urgency.
  if (!packet.prescriptions?.length) {
    return NextResponse.json({
      ...packet,
      meta,
      brief: { headline: 'Nothing on this bid clears a threshold worth acting on.', actions: [] },
    });
  }

  let brief: any = null;
  try {
    const { data } = await chatJson<any>({
      model: await workspaceAiModel(supabase, auth.workspaceId, 'narration'),
      // Reasoning shares this budget on most providers; leave room for the answer.
      max_tokens: 16000,
      reasoning: { effort: 'medium', exclude: true },
      schema: PRESCRIPTIONS_SCHEMA,
      schemaName: 'prescriptions',
      messages: [
        { role: 'system', content: [{ type: 'text', text: PRESCRIPTIONS_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }] },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                `Brief the estimator on this bid. Every figure you cite must come from the packet.\n\n` +
                `PROJECT: ${meta.projectName ?? 'unnamed'} — cost evidence grade: ${meta.evidenceGrade}, ` +
                `${meta.historyCount} decided bids on record.\n\n` +
                `PRESCRIPTION PACKET:\n${JSON.stringify(packet)}`,
            },
          ],
        },
      ],
    });
    brief = data;
  } catch (err) {
    // The deterministic numbers are the product; the narration is a
    // convenience. Return the packet with the failure noted rather than 502ing
    // and losing figures that were computed successfully.
    return NextResponse.json({
      ...packet,
      meta,
      brief: null,
      briefError: err instanceof Error ? err.message : 'The briefing model returned an unreadable result.',
    });
  }

  // Defence in depth: drop any action whose dollar figure does not match a
  // computed prescription. The prompt forbids inventing numbers; this makes it
  // impossible for one to reach the UI regardless.
  const byId = new Map(packet.prescriptions.map((p: any) => [p.id, p]));
  const verified: any[] = [];
  const rejected: any[] = [];
  for (const action of brief?.actions ?? []) {
    const source: any = byId.get(action.id);
    if (!source) {
      rejected.push({ ...action, reason: 'no matching computed prescription' });
      continue;
    }
    const computed = source.netImpact ?? source.impact;
    if (!Number.isFinite(action.value_usd) || Math.abs(action.value_usd - computed) > Math.max(1, computed * 0.02)) {
      // Keep the action, but restore the computed figure.
      verified.push({ ...action, value_usd: computed, value_kind: source.kind, corrected: true });
      continue;
    }
    verified.push({ ...action, value_kind: source.kind });
  }

  return NextResponse.json({
    ...packet,
    meta,
    brief: { ...brief, actions: verified },
    briefRejected: rejected,
  });
}
